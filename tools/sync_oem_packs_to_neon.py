#!/usr/bin/env python3
"""Sync compiled public ALLDATA OEM packs from SQLite into Neon Postgres (migrations 121-122).

Reads `mira_offline_packs.db` inside a single read-only SQLite transaction (F2),
enforces a strict public-OEM publication boundary that strips/blocks any
tenant-scoped exports such as `neon_shop_kb_guides` / `kb_chunks` (F9),
canonicalizes hashes and tiers (F14), computes a deterministic per-document
`extraction_sha256` over all extracted items, mapping targets, and referenced
concepts (F1), enforces monotonic `build_generation` (F10) and per-entry item &
mapping coverage under `pg_advisory_xact_lock` (F3/F5/F11/F13), and reconciles
the four catalog tables atomically (never deleting `oem_pack_approvals`).

Also provides operator-only `--approve-doc` / `--revoke-doc` commands (F2/F10/F12)
that project canonical drive-pack/evidence approvals bound to exact
`(doc_id, pdf_sha256, extraction_sha256, canonical_pack_ref)` with revocation
semantics under the same publication advisory lock (F6).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sqlite3
import sys
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Any

SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$", re.IGNORECASE)
POSITIVE_INT_PAGE_RE = re.compile(r"^\s*[1-9][0-9]*\s*$")
ELIGIBLE_PROVENANCE_TIERS = frozenset(
    {
        "verified",
        "colab_verified",
        "approved",
        "human_approved",
        "manual_cited",
        "candidate_manual_cited",
    }
)
# F9: Substrings that mark tenant-scoped or internal shop-KB exports which MUST
# NEVER enter the shared public catalog readable by factorylm_app.
TENANT_EXPORT_DENY_MARKERS = (
    "neon_shop_kb",
    "kb_chunks",
    "shop_kb",
    "tenant_",
    "private_upload",
    "customer_kb",
)
ALLOWED_INVENTORY_KEYS = frozenset(
    {"doc_ids", "min_manifests", "min_items", "min_concepts", "min_mappings"}
)


@dataclass(frozen=True)
class PackSnapshot:
    manifests: list[tuple[Any, ...]]
    items: list[tuple[Any, ...]]
    concepts: list[tuple[Any, ...]]
    mappings: list[tuple[Any, ...]]


def _canonical_sha(raw: Any) -> str:
    return str(raw or "").strip().lower()


def _canonical_tier(raw: Any) -> str:
    return str(raw or "").strip().lower()


def is_public_oem_manifest(manifest: tuple[Any, ...]) -> bool:
    """Return True iff a manifest has provable public OEM PDF provenance (F9).

    Excludes any tenant-scoped or shop-KB export (`neon_shop_kb_guides`,
    `kb_chunks`, etc.) and any manifest lacking a canonical 64-hex PDF SHA-256
    or eligible provenance tier.
    """
    doc_id = str(manifest[0] or "").strip().lower()
    pdf_sha256 = _canonical_sha(manifest[3])
    trust_tier = _canonical_tier(manifest[4])
    source_file = str(manifest[5] or "").strip().lower()

    if not doc_id:
        return False
    if any(marker in doc_id or marker in source_file for marker in TENANT_EXPORT_DENY_MARKERS):
        return False
    if not SHA256_HEX_RE.match(pdf_sha256):
        return False
    if trust_tier not in ELIGIBLE_PROVENANCE_TIERS:
        return False
    return True


def filter_public_oem_snapshot(snapshot: PackSnapshot) -> tuple[PackSnapshot, dict[str, int]]:
    """Strip non-public / tenant-scoped manifests and cascade-remove dependent rows (F9/F14).

    Also canonicalizes `pdf_sha256`, `trust_tier`, and `provenance_tier`
    whitespace/casing so Python eligibility, SQL joins, and approvals agree (F14).
    """
    kept_manifests: list[tuple[Any, ...]] = []
    excluded_manifests = 0
    for m in snapshot.manifests:
        canon_m = (
            str(m[0] or "").strip(),
            str(m[1] or "").strip(),
            str(m[2] or "").strip(),
            _canonical_sha(m[3]),
            _canonical_tier(m[4]),
            str(m[5] or "").strip(),
        )
        if is_public_oem_manifest(canon_m):
            kept_manifests.append(canon_m)
        else:
            excluded_manifests += 1

    kept_doc_ids = {m[0] for m in kept_manifests}
    kept_items: list[tuple[Any, ...]] = []
    excluded_items = 0
    for item in snapshot.items:
        doc_id = str(item[1] or "").strip()
        if doc_id not in kept_doc_ids:
            excluded_items += 1
            continue
        kept_items.append(
            (
                int(item[0]),
                doc_id,
                str(item[2] or "").strip(),
                str(item[3] or "").strip(),
                str(item[4] or "").strip(),
                str(item[5] or "").strip(),
                str(item[6] or "").strip(),
                str(item[7] or ""),
                str(item[8] or "").strip(),
                str(item[9] or "").strip(),
                str(item[10] or ""),
                _canonical_tier(item[11]),
                str(item[12] or ""),
            )
        )

    kept_item_ids = {int(i[0]) for i in kept_items}
    kept_mappings: list[tuple[Any, ...]] = []
    for mapping in snapshot.mappings:
        doc_id = str(mapping[2] or "").strip()
        if doc_id not in kept_doc_ids or int(mapping[4]) not in kept_item_ids:
            continue
        kept_mappings.append(
            (
                int(mapping[0]),
                str(mapping[1] or "").strip(),
                doc_id,
                str(mapping[3] or "").strip(),
                int(mapping[4]),
                str(mapping[5] or "").strip(),
                str(mapping[6] or "").strip(),
                str(mapping[7] or "").strip(),
                str(mapping[8] or ""),
                _canonical_tier(mapping[9]),
            )
        )

    referenced_concepts = {m[1] for m in kept_mappings}
    kept_concepts = [
        (str(c[0] or "").strip(), str(c[1] or "").strip(), str(c[2] or "").strip())
        for c in snapshot.concepts
        if not referenced_concepts or str(c[0] or "").strip() in referenced_concepts
    ]

    filtered = PackSnapshot(
        manifests=kept_manifests,
        items=kept_items,
        concepts=kept_concepts,
        mappings=kept_mappings,
    )
    return filtered, {
        "excluded_non_public_manifests": excluded_manifests,
        "excluded_non_public_items": excluded_items,
    }


def compute_extraction_digests(snapshot: PackSnapshot) -> dict[str, str]:
    """Compute a deterministic SHA-256 over every extracted item, mapping target,
    and referenced concept definition per doc_id (F1/F2).

    Stable across arbitrary integer row renumbering, while any change to an
    extracted item, a mapping's target item, or a referenced canonical concept
    definition changes `extraction_sha256` and invalidates prior approvals.
    """
    items_by_doc: dict[str, list[tuple[Any, ...]]] = defaultdict(list)
    item_content_by_id: dict[int, tuple[Any, ...]] = {}
    for item in snapshot.items:
        canonical_item = (
            str(item[2]),
            str(item[3]),
            str(item[4]),
            str(item[5]),
            str(item[6]),
            str(item[7]),
            str(item[8]),
            str(item[9]),
            str(item[10]),
            _canonical_tier(item[11]),
            str(item[12]),
        )
        items_by_doc[str(item[1])].append(canonical_item)
        item_content_by_id[int(item[0])] = canonical_item

    concepts_by_id: dict[str, tuple[str, str, str]] = {
        str(c[0]): (str(c[0]), str(c[1]), str(c[2])) for c in snapshot.concepts
    }

    mappings_by_doc: dict[str, list[tuple[Any, ...]]] = defaultdict(list)
    for mapping in snapshot.mappings:
        concept_id = str(mapping[1])
        target_item_id = int(mapping[4])
        mappings_by_doc[str(mapping[2])].append(
            (
                concept_id,
                concepts_by_id.get(concept_id, (concept_id, "", "")),
                str(mapping[3]),
                item_content_by_id.get(target_item_id, ()),
                str(mapping[5]),
                str(mapping[6]),
                str(mapping[7]),
                str(mapping[8]),
                _canonical_tier(mapping[9]),
            )
        )

    digests: dict[str, str] = {}
    for manifest in snapshot.manifests:
        doc_id = str(manifest[0])
        payload = {
            "doc_id": doc_id,
            "manufacturer": str(manifest[1]),
            "series": str(manifest[2]),
            "pdf_sha256": _canonical_sha(manifest[3]),
            "items": sorted(items_by_doc.get(doc_id, [])),
            "mappings": sorted(mappings_by_doc.get(doc_id, [])),
        }
        canonical = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
        digests[doc_id] = hashlib.sha256(canonical).hexdigest()
    return digests


def count_approval_eligible_rows(snapshot: PackSnapshot) -> dict[str, int]:
    """Count manifests and items structurally eligible once canonically approved (F10)."""
    valid_manifest_docs = {str(m[0]) for m in snapshot.manifests if is_public_oem_manifest(m)}
    eligible_items = sum(
        1
        for item in snapshot.items
        if str(item[1]) in valid_manifest_docs
        and _canonical_tier(item[11]) in ELIGIBLE_PROVENANCE_TIERS
        and POSITIVE_INT_PAGE_RE.match(str(item[8]))
    )
    return {
        "manifests_with_valid_sha256": len(valid_manifest_docs),
        "approval_eligible_items": eligible_items,
    }


def load_sqlite_snapshot(sqlite_path: Path) -> PackSnapshot:
    """Read all four OEM catalog tables from SQLite inside one read-only transaction (F2/F14)."""
    resolved = sqlite_path.expanduser().resolve()
    if not resolved.is_file():
        raise FileNotFoundError(f"SQLite pack DB not found: {resolved}")

    uri = f"file:{resolved}?mode=ro"
    conn = sqlite3.connect(uri, uri=True, isolation_level=None)
    try:
        cur = conn.cursor()
        cur.execute("BEGIN DEFERRED")
        manifests = [
            (
                str(r[0] or "").strip(),
                str(r[1] or "").strip(),
                str(r[2] or "").strip(),
                _canonical_sha(r[3]),
                _canonical_tier(r[4]),
                str(r[5] or "").strip(),
            )
            for r in cur.execute(
                "SELECT doc_id, manufacturer, series, pdf_sha256, trust_tier, source_file "
                "FROM pack_manifests ORDER BY doc_id"
            ).fetchall()
        ]
        items = [
            (
                int(r[0]),
                str(r[1] or "").strip(),
                str(r[2] or "").strip(),
                str(r[3] or "").strip(),
                str(r[4] or "").strip(),
                str(r[5] or "").strip(),
                str(r[6] or "").strip(),
                str(r[7] or ""),
                str(r[8] or "").strip(),
                str(r[9] or "").strip(),
                str(r[10] or ""),
                _canonical_tier(r[11]),
                str(r[12] or ""),
            )
            for r in cur.execute(
                "SELECT id, doc_id, manufacturer, series, kind, code, title, body, "
                "pdf_page, printed_page, excerpt, provenance_tier, concepts "
                "FROM pack_items ORDER BY id"
            ).fetchall()
        ]
        concepts = [
            (str(r[0] or "").strip(), str(r[1] or "").strip(), str(r[2] or "").strip())
            for r in cur.execute(
                "SELECT concept_id, kind, label FROM canonical_concepts ORDER BY concept_id"
            ).fetchall()
        ]
        mappings = [
            (
                int(r[0]),
                str(r[1] or "").strip(),
                str(r[2] or "").strip(),
                str(r[3] or "").strip(),
                int(r[4]),
                str(r[5] or "").strip(),
                str(r[6] or "").strip(),
                str(r[7] or "").strip(),
                str(r[8] or ""),
                _canonical_tier(r[9]),
            )
            for r in cur.execute(
                "SELECT id, concept_id, doc_id, series, item_id, code, title, "
                "page_ref, excerpt, provenance_tier FROM concept_mappings ORDER BY id"
            ).fetchall()
        ]
    finally:
        try:
            conn.execute("COMMIT")
        except sqlite3.Error:
            pass
        conn.close()

    return PackSnapshot(
        manifests=manifests,
        items=items,
        concepts=concepts,
        mappings=mappings,
    )


# Dedicated 64-bit advisory lock key serializing concurrent OEM catalog syncs & approvals.
OEM_PACK_SYNC_LOCK_KEY = 6476_121_20261210


@dataclass(frozen=True)
class ExpectedInventory:
    """Expected catalog completeness bounds verified before publication (F5)."""

    required_doc_ids: frozenset[str] = frozenset()
    min_manifests: int = 1
    min_items: int = 1
    min_concepts: int = 0
    min_mappings: int = 0


def load_expected_inventory(inventory_path: Path) -> ExpectedInventory:
    """Load and strictly validate an expected catalog inventory JSON file (F5)."""
    raw = json.loads(inventory_path.expanduser().resolve().read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError("Expected inventory JSON must be an object")
    unknown_keys = sorted(set(raw.keys()) - ALLOWED_INVENTORY_KEYS)
    if unknown_keys:
        raise ValueError(f"Unknown key(s) in expected inventory JSON: {', '.join(unknown_keys)}")
    if "doc_ids" not in raw or not isinstance(raw["doc_ids"], list):
        raise ValueError("Expected inventory JSON must provide a non-empty 'doc_ids' list")
    doc_ids = frozenset(str(d).strip() for d in raw["doc_ids"] if str(d).strip())
    if not doc_ids:
        raise ValueError("Expected inventory JSON 'doc_ids' must contain at least one doc_id")
    if "min_items" not in raw or int(raw["min_items"]) < 1:
        raise ValueError("Expected inventory JSON must provide 'min_items' >= 1")
    min_manifests = int(raw.get("min_manifests", len(doc_ids)))
    if min_manifests < len(doc_ids):
        raise ValueError("Expected inventory 'min_manifests' cannot be less than len(doc_ids)")
    return ExpectedInventory(
        required_doc_ids=doc_ids,
        min_manifests=min_manifests,
        min_items=int(raw["min_items"]),
        min_concepts=max(0, int(raw.get("min_concepts", 0))),
        min_mappings=max(0, int(raw.get("min_mappings", 0))),
    )


def validate_snapshot(
    snapshot: PackSnapshot,
    expected_inventory: ExpectedInventory | None = None,
) -> None:
    """Validate public OEM provenance (F9), expected inventory (F5), and referential integrity (F1)."""
    if not snapshot.manifests:
        raise ValueError("Snapshot has no pack_manifests; refusing to erase live catalog")
    if not snapshot.items:
        raise ValueError("Snapshot has no pack_items; refusing to erase live catalog")

    for manifest in snapshot.manifests:
        if not is_public_oem_manifest(manifest):
            raise ValueError(
                f"Refusing non-public or tenant-scoped manifest {manifest[0]!r} "
                f"(source={manifest[5]!r}, sha={manifest[3]!r}, tier={manifest[4]!r})"
            )

    manifest_ids = {m[0] for m in snapshot.manifests}
    item_ids = {i[0] for i in snapshot.items}
    concept_ids = {c[0] for c in snapshot.concepts}

    if expected_inventory is not None:
        if len(snapshot.manifests) < expected_inventory.min_manifests:
            raise ValueError(
                f"Snapshot has {len(snapshot.manifests)} manifests, below expected minimum "
                f"{expected_inventory.min_manifests}"
            )
        if len(snapshot.items) < expected_inventory.min_items:
            raise ValueError(
                f"Snapshot has {len(snapshot.items)} items, below expected minimum "
                f"{expected_inventory.min_items}"
            )
        if len(snapshot.concepts) < expected_inventory.min_concepts:
            raise ValueError(
                f"Snapshot has {len(snapshot.concepts)} concepts, below expected minimum "
                f"{expected_inventory.min_concepts}"
            )
        if len(snapshot.mappings) < expected_inventory.min_mappings:
            raise ValueError(
                f"Snapshot has {len(snapshot.mappings)} mappings, below expected minimum "
                f"{expected_inventory.min_mappings}"
            )
        missing_docs = sorted(expected_inventory.required_doc_ids - manifest_ids)
        if missing_docs:
            raise ValueError(
                f"Snapshot is missing expected doc_id(s): {', '.join(missing_docs[:10])}"
            )

    for item in snapshot.items:
        if item[1] not in manifest_ids:
            raise ValueError(f"pack_item {item[0]} references missing doc_id {item[1]!r}")

    item_doc_by_id = {int(i[0]): str(i[1]) for i in snapshot.items}
    for mapping in snapshot.mappings:
        if mapping[1] not in concept_ids:
            raise ValueError(
                f"concept_mapping {mapping[0]} references missing concept_id {mapping[1]!r}"
            )
        if mapping[2] not in manifest_ids:
            raise ValueError(
                f"concept_mapping {mapping[0]} references missing doc_id {mapping[2]!r}"
            )
        if mapping[4] not in item_ids:
            raise ValueError(
                f"concept_mapping {mapping[0]} references missing item_id {mapping[4]!r}"
            )
        if item_doc_by_id[int(mapping[4])] != str(mapping[2]):
            raise ValueError(
                f"concept_mapping {mapping[0]} targets item_id {mapping[4]} in doc_id "
                f"{item_doc_by_id[int(mapping[4])]!r}, not {mapping[2]!r}"
            )


def _enforce_no_unintended_shrink(
    cur: Any,
    snapshot: PackSnapshot,
    *,
    build_generation: int,
    allow_shrink: bool,
    allow_rollback: bool = False,
    allow_remove_docs: frozenset[str] = frozenset(),
    expected_inventory: ExpectedInventory | None = None,
) -> None:
    """Guard against stale generations (F10) and unintended catalog/mapping loss (F3/F5/F11/F13)."""
    cur.execute("SELECT COALESCE(MAX(build_generation), 0) FROM oem_pack_manifests")
    gen_row = cur.fetchone()
    live_max_gen = int(gen_row[0] or 0) if gen_row else 0
    if live_max_gen > 0 and not allow_rollback and build_generation <= live_max_gen:
        raise ValueError(
            f"Refusing stale build_generation {build_generation} <= live {live_max_gen}. "
            "Pass --allow-rollback to authorize an intentional generation rollback."
        )

    if allow_shrink:
        return

    cur.execute(
        """
        SELECT
            (SELECT COUNT(*) FROM oem_pack_manifests),
            (SELECT COUNT(*) FROM oem_pack_items),
            (SELECT COUNT(*) FROM oem_canonical_concepts),
            (SELECT COUNT(*) FROM oem_concept_mappings)
        """
    )
    row = cur.fetchone()
    if not row:
        return
    live_manifests, live_items, live_concepts, live_mappings = (int(x or 0) for x in row)
    if live_manifests == 0 and live_items == 0:
        if expected_inventory is None:
            raise ValueError(
                "First publication to an empty catalog requires --expected-inventory "
                "(or explicit --allow-shrink)."
            )
        return

    cur.execute(
        """
        SELECT m.doc_id, COUNT(i.id) AS item_count
        FROM oem_pack_manifests m
        LEFT JOIN oem_pack_items i ON i.doc_id = m.doc_id
        GROUP BY m.doc_id
        ORDER BY m.doc_id
        """
    )
    live_doc_rows = cur.fetchall() if hasattr(cur, "fetchall") else []
    live_doc_counts = {str(r[0]): int(r[1] or 0) for r in (live_doc_rows or [])}
    incoming_doc_ids = {str(m[0]) for m in snapshot.manifests}

    # F13: Subtract live rows belonging to explicitly removed documents from
    # aggregate baselines so `--allow-remove-doc DOC_B` works without disabling
    # coverage checks for retained documents.
    allowed_removed_docs = allow_remove_docs & set(live_doc_counts)
    removed_manifest_baseline = len(allowed_removed_docs)
    removed_item_baseline = sum(live_doc_counts[d] for d in allowed_removed_docs)

    deficits: list[str] = []
    if len(snapshot.manifests) < max(0, live_manifests - removed_manifest_baseline):
        deficits.append(
            f"manifests {len(snapshot.manifests)} < baseline "
            f"{live_manifests - removed_manifest_baseline}"
        )
    if len(snapshot.items) < max(0, live_items - removed_item_baseline):
        deficits.append(
            f"items {len(snapshot.items)} < baseline {live_items - removed_item_baseline}"
        )

    incoming_doc_counts: dict[str, int] = defaultdict(int)
    incoming_entry_counts: dict[tuple[str, str, str, str], int] = defaultdict(int)
    item_key_by_id: dict[int, tuple[str, str, str]] = {}
    for item in snapshot.items:
        doc_id = str(item[1])
        kind = str(item[4]).strip().lower()
        code = str(item[5]).strip().lower()
        title = str(item[6]).strip().lower()
        incoming_doc_counts[doc_id] += 1
        item_key_by_id[int(item[0])] = (kind, code, title)
        if code or title:
            incoming_entry_counts[(doc_id, kind, code, title)] += 1

    removed_docs = sorted((set(live_doc_counts) - incoming_doc_ids) - allow_remove_docs)
    if removed_docs:
        deficits.append(f"removed doc_id(s): {', '.join(removed_docs[:10])}")

    shrunk_docs = sorted(
        doc_id
        for doc_id, live_cnt in live_doc_counts.items()
        if doc_id in incoming_doc_ids
        and doc_id not in allow_remove_docs
        and incoming_doc_counts.get(doc_id, 0) < live_cnt
    )
    if shrunk_docs:
        deficits.append(f"reduced item count for doc_id(s): {', '.join(shrunk_docs[:10])}")

    cur.execute(
        """
        SELECT doc_id, lower(kind), lower(btrim(code)), lower(btrim(title)), COUNT(*)
        FROM oem_pack_items
        WHERE btrim(code) <> '' OR btrim(title) <> ''
        GROUP BY doc_id, lower(kind), lower(btrim(code)), lower(btrim(title))
        """
    )
    live_cov_rows = cur.fetchall() if hasattr(cur, "fetchall") else []
    dropped_cov: list[str] = []
    for r in live_cov_rows or []:
        if len(r) < 3:
            continue
        doc = str(r[0])
        kind = str(r[1]).strip().lower()
        code = str(r[2]).strip().lower()
        title = str(r[3]).strip().lower() if len(r) >= 4 else ""
        live_entry_cnt = int(r[4] or 1) if len(r) >= 5 else 1
        if doc not in incoming_doc_ids or doc in allow_remove_docs:
            continue
        if incoming_entry_counts.get((doc, kind, code, title), 0) < live_entry_cnt:
            label = f"{doc}:{kind}:{code}:{title}" if title else f"{doc}:{kind}:{code}"
            dropped_cov.append(label)
    dropped_cov.sort()
    if dropped_cov:
        deficits.append(f"dropped evidence key(s): {', '.join(dropped_cov[:10])}")

    # F11: Verify retained documents do not silently lose cross-vendor concept mappings.
    incoming_mapping_keys = {
        (
            str(m[2]),
            str(m[1]).strip().lower(),
            *item_key_by_id.get(
                int(m[4]), ("", str(m[5]).strip().lower(), str(m[6]).strip().lower())
            ),
        )
        for m in snapshot.mappings
    }
    cur.execute(
        """
        SELECT m.doc_id, lower(btrim(m.concept_id)),
               lower(i.kind), lower(btrim(i.code)), lower(btrim(i.title))
        FROM oem_concept_mappings m
        JOIN oem_pack_items i ON i.id = m.item_id
        """
    )
    live_map_rows = cur.fetchall() if hasattr(cur, "fetchall") else []
    dropped_mappings: list[str] = []
    for r in live_map_rows or []:
        if len(r) < 5:
            continue
        doc = str(r[0])
        if doc not in incoming_doc_ids or doc in allow_remove_docs:
            continue
        key = (
            doc,
            str(r[1]).strip().lower(),
            str(r[2]).strip().lower(),
            str(r[3]).strip().lower(),
            str(r[4]).strip().lower(),
        )
        if key not in incoming_mapping_keys:
            dropped_mappings.append(f"{doc}:{key[1]}:{key[3]}")
    dropped_mappings.sort()
    if dropped_mappings:
        deficits.append(f"dropped concept mapping(s): {', '.join(dropped_mappings[:10])}")

    if deficits:
        raise ValueError(
            "Refusing to replace live OEM catalog with an incomplete or shrinking snapshot "
            f"({'; '.join(deficits)}). Pass --allow-remove-doc <doc_id> or --allow-shrink "
            "to authorize an intentional reduction."
        )


def sync_snapshot_to_postgres(
    snapshot: PackSnapshot,
    dsn: str,
    *,
    build_generation: int = 1,
    allow_shrink: bool = False,
    allow_rollback: bool = False,
    allow_remove_docs: frozenset[str] = frozenset(),
    expected_inventory: ExpectedInventory | None = None,
    connect_fn: Any | None = None,
    execute_values_fn: Any | None = None,
) -> dict[str, int]:
    """Atomically reconcile a public OEM snapshot into Postgres in one transaction."""
    if build_generation < 1:
        raise ValueError("build_generation must be a positive integer")
    validate_snapshot(snapshot, expected_inventory=expected_inventory)
    extraction_digests = compute_extraction_digests(snapshot)
    manifest_rows = [
        (
            str(m[0]).strip(),
            str(m[1]).strip(),
            str(m[2]).strip(),
            _canonical_sha(m[3]),
            extraction_digests[str(m[0])],
            int(build_generation),
            _canonical_tier(m[4]),
            str(m[5]).strip(),
        )
        for m in snapshot.manifests
    ]
    canonical_items = [
        (
            int(i[0]),
            str(i[1]).strip(),
            str(i[2]).strip(),
            str(i[3]).strip(),
            str(i[4]).strip(),
            str(i[5]).strip(),
            str(i[6]).strip(),
            str(i[7]),
            str(i[8]).strip(),
            str(i[9]).strip(),
            str(i[10]),
            _canonical_tier(i[11]),
            str(i[12]),
        )
        for i in snapshot.items
    ]
    canonical_mappings = [
        (
            int(m[0]),
            str(m[1]).strip(),
            str(m[2]).strip(),
            str(m[3]).strip(),
            int(m[4]),
            str(m[5]).strip(),
            str(m[6]).strip(),
            str(m[7]).strip(),
            str(m[8]),
            _canonical_tier(m[9]),
        )
        for m in snapshot.mappings
    ]

    if connect_fn is None or execute_values_fn is None:
        import psycopg2
        from psycopg2.extras import execute_values

        connect_fn = connect_fn or psycopg2.connect
        execute_values_fn = execute_values_fn or execute_values

    approved_items_live = 0
    conn = connect_fn(dsn)
    try:
        with conn:
            with conn.cursor() as cur:
                cur.execute("SELECT pg_advisory_xact_lock(%s)", (OEM_PACK_SYNC_LOCK_KEY,))
                _enforce_no_unintended_shrink(
                    cur,
                    snapshot,
                    build_generation=build_generation,
                    allow_shrink=allow_shrink,
                    allow_rollback=allow_rollback,
                    allow_remove_docs=allow_remove_docs,
                    expected_inventory=expected_inventory,
                )
                cur.execute("DELETE FROM oem_concept_mappings")
                cur.execute("DELETE FROM oem_canonical_concepts")
                cur.execute("DELETE FROM oem_pack_items")
                cur.execute("DELETE FROM oem_pack_manifests")

                if manifest_rows:
                    execute_values_fn(
                        cur,
                        """
                        INSERT INTO oem_pack_manifests
                            (doc_id, manufacturer, series, pdf_sha256, extraction_sha256,
                             build_generation, trust_tier, source_file, synced_at)
                        VALUES %s
                        """,
                        manifest_rows,
                        template="(%s, %s, %s, %s, %s, %s, %s, %s, now())",
                        page_size=250,
                    )

                if canonical_items:
                    execute_values_fn(
                        cur,
                        """
                        INSERT INTO oem_pack_items
                            (id, doc_id, manufacturer, series, kind, code, title, body,
                             pdf_page, printed_page, excerpt, provenance_tier, concepts)
                        VALUES %s
                        """,
                        canonical_items,
                        page_size=500,
                    )

                if snapshot.concepts:
                    execute_values_fn(
                        cur,
                        """
                        INSERT INTO oem_canonical_concepts (concept_id, kind, label)
                        VALUES %s
                        """,
                        snapshot.concepts,
                        page_size=250,
                    )

                if canonical_mappings:
                    execute_values_fn(
                        cur,
                        """
                        INSERT INTO oem_concept_mappings
                            (id, concept_id, doc_id, series, item_id, code, title,
                             page_ref, excerpt, provenance_tier)
                        VALUES %s
                        """,
                        canonical_mappings,
                        page_size=500,
                    )

                cur.execute(
                    """
                    SELECT COUNT(*)
                    FROM oem_pack_items i
                    JOIN oem_pack_manifests p ON p.doc_id = i.doc_id
                    JOIN oem_pack_approvals a
                      ON a.doc_id = p.doc_id
                      AND lower(a.pdf_sha256) = lower(p.pdf_sha256)
                      AND lower(a.extraction_sha256) = lower(p.extraction_sha256)
                      AND a.revoked_at IS NULL
                      AND btrim(a.canonical_pack_ref) <> ''
                      AND btrim(a.approved_by) <> ''
                      AND btrim(a.approval_source) <> ''
                    WHERE lower(p.trust_tier) = ANY(%s)
                      AND p.pdf_sha256 ~* '^[0-9a-f]{64}$'
                      AND p.extraction_sha256 ~* '^[0-9a-f]{64}$'
                      AND lower(i.provenance_tier) = ANY(%s)
                      AND i.pdf_page ~ '^\\s*[1-9][0-9]*\\s*$'
                    """,
                    (sorted(ELIGIBLE_PROVENANCE_TIERS), sorted(ELIGIBLE_PROVENANCE_TIERS)),
                )
                count_row = cur.fetchone()
                approved_items_live = int(count_row[0] or 0) if count_row else 0
    finally:
        conn.close()

    eligibility = count_approval_eligible_rows(snapshot)
    return {
        "manifests": len(snapshot.manifests),
        "items": len(snapshot.items),
        "concepts": len(snapshot.concepts),
        "mappings": len(snapshot.mappings),
        "build_generation": int(build_generation),
        "eligible_approved_items": approved_items_live,
        **eligibility,
    }


def approve_oem_pack_revision(
    dsn: str,
    *,
    doc_id: str,
    expected_pdf_sha256: str,
    expected_extraction_sha256: str,
    canonical_pack_ref: str,
    approved_by: str,
    approval_source: str,
    connect_fn: Any | None = None,
) -> dict[str, Any]:
    """Project a canonical drive-pack/evidence approval into `oem_pack_approvals` (F2/F6/F12)."""
    clean_doc = doc_id.strip()
    clean_pdf = _canonical_sha(expected_pdf_sha256)
    clean_ext = _canonical_sha(expected_extraction_sha256)
    clean_ref = canonical_pack_ref.strip()
    clean_by = approved_by.strip()
    clean_src = approval_source.strip()
    if not clean_doc or not clean_ref or not clean_by or not clean_src:
        raise ValueError(
            "doc_id, canonical_pack_ref, approved_by, and approval_source must be non-empty"
        )
    if not SHA256_HEX_RE.match(clean_pdf):
        raise ValueError(f"expected_pdf_sha256 must be a 64-hex SHA-256 digest: {clean_pdf!r}")
    if not SHA256_HEX_RE.match(clean_ext):
        raise ValueError(
            f"expected_extraction_sha256 must be a 64-hex SHA-256 digest: {clean_ext!r}"
        )

    if connect_fn is None:
        import psycopg2

        connect_fn = psycopg2.connect

    conn = connect_fn(dsn)
    try:
        with conn:
            with conn.cursor() as cur:
                cur.execute("SELECT pg_advisory_xact_lock(%s)", (OEM_PACK_SYNC_LOCK_KEY,))
                cur.execute(
                    """
                    SELECT pdf_sha256, extraction_sha256, trust_tier
                    FROM oem_pack_manifests
                    WHERE doc_id = %s
                    """,
                    (clean_doc,),
                )
                row = cur.fetchone()
                if not row:
                    raise ValueError(
                        f"Manifest doc_id {clean_doc!r} not found in oem_pack_manifests"
                    )
                pdf_sha256, extraction_sha256, trust_tier = (
                    _canonical_sha(row[0]),
                    _canonical_sha(row[1]),
                    _canonical_tier(row[2]),
                )
                if pdf_sha256 != clean_pdf:
                    raise ValueError(
                        f"Manifest {clean_doc!r} pdf_sha256 mismatch: published={pdf_sha256!r} "
                        f"expected={clean_pdf!r}"
                    )
                if extraction_sha256 != clean_ext:
                    raise ValueError(
                        f"Manifest {clean_doc!r} extraction_sha256 mismatch: "
                        f"published={extraction_sha256!r} expected={clean_ext!r}"
                    )
                if trust_tier not in ELIGIBLE_PROVENANCE_TIERS:
                    raise ValueError(
                        f"Manifest {clean_doc!r} has ineligible trust_tier {trust_tier!r}"
                    )
                cur.execute(
                    """
                    INSERT INTO oem_pack_approvals
                        (doc_id, pdf_sha256, extraction_sha256, canonical_pack_ref,
                         approved_by, approval_source, revoked_at)
                    VALUES (%s, %s, %s, %s, %s, %s, NULL)
                    ON CONFLICT (doc_id, pdf_sha256, extraction_sha256) DO UPDATE
                      SET canonical_pack_ref = EXCLUDED.canonical_pack_ref,
                          approved_by = EXCLUDED.approved_by,
                          approval_source = EXCLUDED.approval_source,
                          approved_at = now(),
                          revoked_at = NULL
                    """,
                    (clean_doc, clean_pdf, clean_ext, clean_ref, clean_by, clean_src),
                )
                return {
                    "mode": "approved",
                    "doc_id": clean_doc,
                    "pdf_sha256": clean_pdf,
                    "extraction_sha256": clean_ext,
                    "canonical_pack_ref": clean_ref,
                    "approved_by": clean_by,
                    "approval_source": clean_src,
                }
    finally:
        conn.close()


def revoke_oem_pack_revision(
    dsn: str,
    *,
    doc_id: str,
    expected_extraction_sha256: str,
    connect_fn: Any | None = None,
) -> dict[str, Any]:
    """Revoke a projected approval when the canonical approval is revoked (F12)."""
    clean_doc = doc_id.strip()
    clean_ext = _canonical_sha(expected_extraction_sha256)
    if not clean_doc or not SHA256_HEX_RE.match(clean_ext):
        raise ValueError("doc_id and 64-hex expected_extraction_sha256 are required")

    if connect_fn is None:
        import psycopg2

        connect_fn = psycopg2.connect

    conn = connect_fn(dsn)
    try:
        with conn:
            with conn.cursor() as cur:
                cur.execute("SELECT pg_advisory_xact_lock(%s)", (OEM_PACK_SYNC_LOCK_KEY,))
                cur.execute(
                    """
                    UPDATE oem_pack_approvals
                    SET revoked_at = now()
                    WHERE doc_id = %s AND lower(extraction_sha256) = %s AND revoked_at IS NULL
                    """,
                    (clean_doc, clean_ext),
                )
                return {
                    "mode": "revoked",
                    "doc_id": clean_doc,
                    "extraction_sha256": clean_ext,
                }
    finally:
        conn.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Sync public OEM packs SQLite DB to Neon Postgres."
    )
    parser.add_argument(
        "--sqlite-path",
        type=Path,
        default=Path(
            os.getenv(
                "MIRA_OFFLINE_PACKS_DB",
                "/Users/charlienode/factorylm/tools/colab/results/mira_offline_packs.db",
            )
        ),
        help="Path to compiled mira_offline_packs.db",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Read SQLite and print counts without connecting to Postgres.",
    )
    parser.add_argument(
        "--build-generation",
        type=int,
        default=None,
        help="Monotonic build generation number (defaults to SQLite mtime_ns, F10).",
    )
    parser.add_argument(
        "--expected-inventory",
        type=Path,
        default=None,
        help="JSON inventory specifying required doc_ids and minimum table counts (F5).",
    )
    parser.add_argument(
        "--allow-shrink",
        action="store_true",
        help="Explicitly authorize replacing the live catalog with fewer rows than currently published (F5).",
    )
    parser.add_argument(
        "--allow-rollback",
        action="store_true",
        help="Explicitly authorize publishing an older build_generation (F10).",
    )
    parser.add_argument(
        "--allow-remove-doc",
        action="append",
        default=[],
        help="Explicitly authorize removing a specific live doc_id (repeatable, F5/F13).",
    )
    parser.add_argument(
        "--approve-doc",
        default=None,
        help="Operator-only: project a canonical approval into oem_pack_approvals (F10/F12).",
    )
    parser.add_argument(
        "--revoke-doc",
        default=None,
        help="Operator-only: revoke a projected approval in oem_pack_approvals (F12).",
    )
    parser.add_argument(
        "--expected-pdf-sha256",
        default=None,
        help="Expected 64-hex PDF SHA-256 from canonical review receipt (required with --approve-doc, F2).",
    )
    parser.add_argument(
        "--expected-extraction-sha256",
        default=None,
        help="Expected 64-hex extraction SHA-256 (required with --approve-doc / --revoke-doc, F2).",
    )
    parser.add_argument(
        "--canonical-pack-ref",
        default=None,
        help="Canonical drive-pack / evidence approval reference (required with --approve-doc, F12).",
    )
    parser.add_argument(
        "--approved-by",
        default=None,
        help="Approver identity required with --approve-doc.",
    )
    parser.add_argument(
        "--approval-source",
        default="canonical_drive_pack_registry",
        help="Provenance of the canonical approval.",
    )
    args = parser.parse_args(argv)

    if args.approve_doc or args.revoke_doc:
        if args.dry_run:
            print(
                "Error: --dry-run cannot be combined with --approve-doc/--revoke-doc",
                file=sys.stderr,
            )
            return 2
        dsn = os.getenv("NEON_DATABASE_URL", "").strip()
        if not dsn:
            print("NEON_DATABASE_URL is not set", file=sys.stderr)
            return 2
        try:
            if args.revoke_doc:
                receipt = revoke_oem_pack_revision(
                    dsn,
                    doc_id=args.revoke_doc,
                    expected_extraction_sha256=args.expected_extraction_sha256 or "",
                )
            else:
                receipt = approve_oem_pack_revision(
                    dsn,
                    doc_id=args.approve_doc,
                    expected_pdf_sha256=args.expected_pdf_sha256 or "",
                    expected_extraction_sha256=args.expected_extraction_sha256 or "",
                    canonical_pack_ref=args.canonical_pack_ref or "",
                    approved_by=args.approved_by or "",
                    approval_source=args.approval_source,
                )
        except ValueError as exc:
            print(f"Approval operation refused: {exc}", file=sys.stderr)
            return 1
        print(json.dumps(receipt))
        return 0

    raw_snapshot = load_sqlite_snapshot(args.sqlite_path)
    snapshot, exclusion_counts = filter_public_oem_snapshot(raw_snapshot)
    expected_inventory = (
        load_expected_inventory(args.expected_inventory) if args.expected_inventory else None
    )
    try:
        validate_snapshot(snapshot, expected_inventory=expected_inventory)
    except ValueError as exc:
        print(f"Snapshot validation failed: {exc}", file=sys.stderr)
        return 1

    build_gen = (
        int(args.build_generation)
        if args.build_generation is not None
        else max(1, int(args.sqlite_path.expanduser().resolve().stat().st_mtime_ns))
    )
    eligibility = count_approval_eligible_rows(snapshot)
    counts = {
        "manifests": len(snapshot.manifests),
        "items": len(snapshot.items),
        "concepts": len(snapshot.concepts),
        "mappings": len(snapshot.mappings),
        "build_generation": build_gen,
        **exclusion_counts,
        **eligibility,
    }

    if args.dry_run:
        print(json.dumps({"mode": "dry_run", "sqlite_path": str(args.sqlite_path), **counts}))
        return 0

    dsn = os.getenv("NEON_DATABASE_URL", "").strip()
    if not dsn:
        print("NEON_DATABASE_URL is not set", file=sys.stderr)
        return 2

    try:
        synced = sync_snapshot_to_postgres(
            snapshot,
            dsn,
            build_generation=build_gen,
            allow_shrink=args.allow_shrink,
            allow_rollback=args.allow_rollback,
            allow_remove_docs=frozenset(d.strip() for d in args.allow_remove_doc if d.strip()),
            expected_inventory=expected_inventory,
        )
    except ValueError as exc:
        print(f"Sync refused: {exc}", file=sys.stderr)
        return 1
    print(json.dumps({"mode": "synced", **exclusion_counts, **synced}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
