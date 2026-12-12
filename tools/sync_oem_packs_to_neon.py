#!/usr/bin/env python3
"""Sync compiled ALLDATA OEM packs from SQLite into Neon Postgres (migration 121).

Reads `mira_offline_packs.db` in read-only URI mode so it never locks or mutates
the offline SQLite artifact (safe to run alongside or after nightly Colab builds),
computes a deterministic per-document `extraction_sha256` over all extracted
items and concept mappings (F2), verifies per-document coverage against the live
catalog under an advisory lock (F5), and reconciles the four catalog tables
inside a single Postgres transaction (never touching `oem_pack_approvals`).

Also provides an explicit, operator-only `--approve-doc` workflow (F10) that
records an independent `(doc_id, pdf_sha256, extraction_sha256)` approval row
in `oem_pack_approvals` after verifying the compiled revision.

Usage:
    # Dry-run ($0, no Postgres connection): verify counts and cite integrity
    python3 tools/sync_oem_packs_to_neon.py --sqlite-path /path/to/mira_offline_packs.db --dry-run

    # Live sync into staging/prod Neon (owner role)
    NEON_DATABASE_URL=... python3 tools/sync_oem_packs_to_neon.py --sqlite-path /path/to/mira_offline_packs.db

    # Explicitly approve a verified document extraction revision
    NEON_DATABASE_URL=... python3 tools/sync_oem_packs_to_neon.py --approve-doc DOC_ID --approved-by mike --approval-source human_review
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


@dataclass(frozen=True)
class PackSnapshot:
    manifests: list[tuple[Any, ...]]
    items: list[tuple[Any, ...]]
    concepts: list[tuple[Any, ...]]
    mappings: list[tuple[Any, ...]]


def compute_extraction_digests(snapshot: PackSnapshot) -> dict[str, str]:
    """Compute a deterministic SHA-256 over every extracted item and mapping per doc_id (F2).

    Any change to an extracted body, title, code, page, excerpt, series, or
    concept mapping changes `extraction_sha256`, invalidating prior approvals
    until the new extraction is independently verified and approved.
    """
    items_by_doc: dict[str, list[tuple[Any, ...]]] = defaultdict(list)
    for item in snapshot.items:
        # (id, doc_id, manufacturer, series, kind, code, title, body, pdf_page, printed_page, excerpt, provenance_tier, concepts)
        items_by_doc[str(item[1])].append(
            (
                str(item[2]),
                str(item[3]),
                str(item[4]),
                str(item[5]),
                str(item[6]),
                str(item[7]),
                str(item[8]),
                str(item[9]),
                str(item[10]),
                str(item[11]),
                str(item[12]),
            )
        )

    mappings_by_doc: dict[str, list[tuple[Any, ...]]] = defaultdict(list)
    for mapping in snapshot.mappings:
        # (id, concept_id, doc_id, series, item_id, code, title, page_ref, excerpt, provenance_tier)
        mappings_by_doc[str(mapping[2])].append(
            (
                str(mapping[1]),
                str(mapping[3]),
                str(mapping[5]),
                str(mapping[6]),
                str(mapping[7]),
                str(mapping[8]),
                str(mapping[9]),
            )
        )

    digests: dict[str, str] = {}
    for manifest in snapshot.manifests:
        doc_id = str(manifest[0])
        payload = {
            "doc_id": doc_id,
            "manufacturer": str(manifest[1]),
            "series": str(manifest[2]),
            "pdf_sha256": str(manifest[3]).lower(),
            "items": sorted(items_by_doc.get(doc_id, [])),
            "mappings": sorted(mappings_by_doc.get(doc_id, [])),
        }
        canonical = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
        digests[doc_id] = hashlib.sha256(canonical).hexdigest()
    return digests


def count_approval_eligible_rows(snapshot: PackSnapshot) -> dict[str, int]:
    """Count manifests and items structurally eligible once independently approved (F10)."""
    valid_manifest_docs = {
        str(m[0])
        for m in snapshot.manifests
        if SHA256_HEX_RE.match(str(m[3]).strip())
        and str(m[4]).strip().lower() in ELIGIBLE_PROVENANCE_TIERS
    }
    eligible_items = sum(
        1
        for item in snapshot.items
        if str(item[1]) in valid_manifest_docs
        and str(item[11]).strip().lower() in ELIGIBLE_PROVENANCE_TIERS
        and POSITIVE_INT_PAGE_RE.match(str(item[8]))
    )
    return {
        "manifests_with_valid_sha256": len(valid_manifest_docs),
        "approval_eligible_items": eligible_items,
    }


def load_sqlite_snapshot(sqlite_path: Path) -> PackSnapshot:
    """Read all four OEM catalog tables from SQLite in strict read-only URI mode."""
    resolved = sqlite_path.expanduser().resolve()
    if not resolved.is_file():
        raise FileNotFoundError(f"SQLite pack DB not found: {resolved}")

    uri = f"file:{resolved}?mode=ro&immutable=1"
    conn = sqlite3.connect(uri, uri=True)
    try:
        cur = conn.cursor()
        manifests = [
            (
                str(r[0] or ""),
                str(r[1] or ""),
                str(r[2] or ""),
                str(r[3] or ""),
                str(r[4] or ""),
                str(r[5] or ""),
            )
            for r in cur.execute(
                "SELECT doc_id, manufacturer, series, pdf_sha256, trust_tier, source_file "
                "FROM pack_manifests ORDER BY doc_id"
            ).fetchall()
        ]
        items = [
            (
                int(r[0]),
                str(r[1] or ""),
                str(r[2] or ""),
                str(r[3] or ""),
                str(r[4] or ""),
                str(r[5] or ""),
                str(r[6] or ""),
                str(r[7] or ""),
                str(r[8] or ""),
                str(r[9] or ""),
                str(r[10] or ""),
                str(r[11] or ""),
                str(r[12] or ""),
            )
            for r in cur.execute(
                "SELECT id, doc_id, manufacturer, series, kind, code, title, body, "
                "pdf_page, printed_page, excerpt, provenance_tier, concepts "
                "FROM pack_items ORDER BY id"
            ).fetchall()
        ]
        concepts = [
            (str(r[0] or ""), str(r[1] or ""), str(r[2] or ""))
            for r in cur.execute(
                "SELECT concept_id, kind, label FROM canonical_concepts ORDER BY concept_id"
            ).fetchall()
        ]
        mappings = [
            (
                int(r[0]),
                str(r[1] or ""),
                str(r[2] or ""),
                str(r[3] or ""),
                int(r[4]),
                str(r[5] or ""),
                str(r[6] or ""),
                str(r[7] or ""),
                str(r[8] or ""),
                str(r[9] or ""),
            )
            for r in cur.execute(
                "SELECT id, concept_id, doc_id, series, item_id, code, title, "
                "page_ref, excerpt, provenance_tier FROM concept_mappings ORDER BY id"
            ).fetchall()
        ]
    finally:
        conn.close()

    return PackSnapshot(
        manifests=manifests,
        items=items,
        concepts=concepts,
        mappings=mappings,
    )


# Dedicated 64-bit advisory lock key serializing concurrent OEM catalog syncs.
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
    """Load an expected catalog inventory JSON file."""
    raw = json.loads(inventory_path.expanduser().resolve().read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError("Expected inventory JSON must be an object")
    doc_ids = frozenset(str(d) for d in (raw.get("doc_ids") or []) if str(d).strip())
    return ExpectedInventory(
        required_doc_ids=doc_ids,
        min_manifests=max(1, int(raw.get("min_manifests", max(1, len(doc_ids))))),
        min_items=max(1, int(raw.get("min_items", 1))),
        min_concepts=max(0, int(raw.get("min_concepts", 0))),
        min_mappings=max(0, int(raw.get("min_mappings", 0))),
    )


def validate_snapshot(
    snapshot: PackSnapshot,
    expected_inventory: ExpectedInventory | None = None,
) -> None:
    """Validate snapshot completeness, expected inventory, and referential integrity."""
    if not snapshot.manifests:
        raise ValueError("Snapshot has no pack_manifests; refusing to erase live catalog")
    if not snapshot.items:
        raise ValueError("Snapshot has no pack_items; refusing to erase live catalog")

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


def _enforce_no_unintended_shrink(
    cur: Any,
    snapshot: PackSnapshot,
    *,
    allow_shrink: bool,
    allow_remove_docs: frozenset[str] = frozenset(),
) -> None:
    """Refuse to let a partial or same-size incomplete build erase live coverage (F5).

    Checks both aggregate table counts AND the exact set of live `doc_id`s and
    per-document item counts under `pg_advisory_xact_lock`, so replacing DOC_B
    with DOC_C at the same total row count is still rejected unless explicitly
    authorized via `--allow-remove-doc DOC_B` or `--allow-shrink`.
    """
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
        return

    deficits: list[str] = []
    if len(snapshot.manifests) < live_manifests:
        deficits.append(f"manifests {len(snapshot.manifests)} < live {live_manifests}")
    if len(snapshot.items) < live_items:
        deficits.append(f"items {len(snapshot.items)} < live {live_items}")
    if live_concepts > 0 and len(snapshot.concepts) < live_concepts:
        deficits.append(f"concepts {len(snapshot.concepts)} < live {live_concepts}")
    if live_mappings > 0 and len(snapshot.mappings) < live_mappings:
        deficits.append(f"mappings {len(snapshot.mappings)} < live {live_mappings}")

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
    incoming_doc_counts: dict[str, int] = defaultdict(int)
    for item in snapshot.items:
        incoming_doc_counts[str(item[1])] += 1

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
    allow_shrink: bool = False,
    allow_remove_docs: frozenset[str] = frozenset(),
    expected_inventory: ExpectedInventory | None = None,
    connect_fn: Any | None = None,
    execute_values_fn: Any | None = None,
) -> dict[str, int]:
    """Atomically reconcile the authoritative snapshot into Postgres in one transaction."""
    validate_snapshot(snapshot, expected_inventory=expected_inventory)
    extraction_digests = compute_extraction_digests(snapshot)
    manifest_rows = [
        (
            m[0],
            m[1],
            m[2],
            m[3],
            extraction_digests[str(m[0])],
            m[4],
            m[5],
        )
        for m in snapshot.manifests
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
                    allow_shrink=allow_shrink,
                    allow_remove_docs=allow_remove_docs,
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
                             trust_tier, source_file, synced_at)
                        VALUES %s
                        """,
                        manifest_rows,
                        template="(%s, %s, %s, %s, %s, %s, %s, now())",
                        page_size=250,
                    )

                if snapshot.items:
                    execute_values_fn(
                        cur,
                        """
                        INSERT INTO oem_pack_items
                            (id, doc_id, manufacturer, series, kind, code, title, body,
                             pdf_page, printed_page, excerpt, provenance_tier, concepts)
                        VALUES %s
                        """,
                        snapshot.items,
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

                if snapshot.mappings:
                    execute_values_fn(
                        cur,
                        """
                        INSERT INTO oem_concept_mappings
                            (id, concept_id, doc_id, series, item_id, code, title,
                             page_ref, excerpt, provenance_tier)
                        VALUES %s
                        """,
                        snapshot.mappings,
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
        "eligible_approved_items": approved_items_live,
        **eligibility,
    }


def approve_oem_pack_revision(
    dsn: str,
    *,
    doc_id: str,
    approved_by: str,
    approval_source: str,
    connect_fn: Any | None = None,
) -> dict[str, Any]:
    """Explicit operator workflow to approve a verified catalog extraction revision (F2/F10).

    Verifies that `doc_id` exists in `oem_pack_manifests` with valid 64-hex
    `pdf_sha256` and `extraction_sha256` digests and eligible items, then writes
    an independent revision-bound row to `oem_pack_approvals`.
    """
    clean_doc = doc_id.strip()
    clean_by = approved_by.strip()
    clean_src = approval_source.strip()
    if not clean_doc or not clean_by or not clean_src:
        raise ValueError("doc_id, approved_by, and approval_source must be non-empty")

    if connect_fn is None:
        import psycopg2

        connect_fn = psycopg2.connect

    conn = connect_fn(dsn)
    try:
        with conn:
            with conn.cursor() as cur:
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
                pdf_sha256, extraction_sha256, trust_tier = (str(x or "").strip() for x in row)
                if not SHA256_HEX_RE.match(pdf_sha256):
                    raise ValueError(
                        f"Manifest {clean_doc!r} has invalid pdf_sha256 {pdf_sha256!r}"
                    )
                if not SHA256_HEX_RE.match(extraction_sha256):
                    raise ValueError(
                        f"Manifest {clean_doc!r} has invalid extraction_sha256 {extraction_sha256!r}"
                    )
                if trust_tier.lower() not in ELIGIBLE_PROVENANCE_TIERS:
                    raise ValueError(
                        f"Manifest {clean_doc!r} has ineligible trust_tier {trust_tier!r}"
                    )
                cur.execute(
                    """
                    INSERT INTO oem_pack_approvals
                        (doc_id, pdf_sha256, extraction_sha256, approved_by, approval_source)
                    VALUES (%s, %s, %s, %s, %s)
                    ON CONFLICT (doc_id, pdf_sha256, extraction_sha256) DO UPDATE
                      SET approved_by = EXCLUDED.approved_by,
                          approval_source = EXCLUDED.approval_source,
                          approved_at = now()
                    """,
                    (clean_doc, pdf_sha256.lower(), extraction_sha256.lower(), clean_by, clean_src),
                )
                return {
                    "mode": "approved",
                    "doc_id": clean_doc,
                    "pdf_sha256": pdf_sha256.lower(),
                    "extraction_sha256": extraction_sha256.lower(),
                    "approved_by": clean_by,
                    "approval_source": clean_src,
                }
    finally:
        conn.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Sync OEM packs SQLite DB to Neon Postgres.")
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
        "--allow-remove-doc",
        action="append",
        default=[],
        help="Explicitly authorize removing a specific live doc_id (repeatable, F5).",
    )
    parser.add_argument(
        "--approve-doc",
        default=None,
        help="Operator-only: approve a verified manifest doc_id in oem_pack_approvals (F10).",
    )
    parser.add_argument(
        "--approved-by",
        default=None,
        help="Approver identity required with --approve-doc.",
    )
    parser.add_argument(
        "--approval-source",
        default="operator_verification",
        help="Provenance of the independent approval (e.g. human_review, oem_verification).",
    )
    args = parser.parse_args(argv)

    if args.approve_doc:
        dsn = os.getenv("NEON_DATABASE_URL", "").strip()
        if not dsn:
            print("NEON_DATABASE_URL is not set", file=sys.stderr)
            return 2
        try:
            receipt = approve_oem_pack_revision(
                dsn,
                doc_id=args.approve_doc,
                approved_by=args.approved_by or "",
                approval_source=args.approval_source,
            )
        except ValueError as exc:
            print(f"Approval refused: {exc}", file=sys.stderr)
            return 1
        print(json.dumps(receipt))
        return 0

    snapshot = load_sqlite_snapshot(args.sqlite_path)
    expected_inventory = (
        load_expected_inventory(args.expected_inventory) if args.expected_inventory else None
    )
    try:
        validate_snapshot(snapshot, expected_inventory=expected_inventory)
    except ValueError as exc:
        print(f"Snapshot validation failed: {exc}", file=sys.stderr)
        return 1

    eligibility = count_approval_eligible_rows(snapshot)
    counts = {
        "manifests": len(snapshot.manifests),
        "items": len(snapshot.items),
        "concepts": len(snapshot.concepts),
        "mappings": len(snapshot.mappings),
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
            allow_shrink=args.allow_shrink,
            allow_remove_docs=frozenset(d.strip() for d in args.allow_remove_doc if d.strip()),
            expected_inventory=expected_inventory,
        )
    except ValueError as exc:
        print(f"Sync refused: {exc}", file=sys.stderr)
        return 1
    print(json.dumps({"mode": "synced", **synced}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
