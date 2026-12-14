#!/usr/bin/env python3
"""Sync compiled public ALLDATA OEM packs from SQLite into Neon Postgres (migrations 121-123).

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
import math
import os
import re
import runpy
import sqlite3
import sys
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

CANONICAL_APPROVAL_SOURCE = "canonical_drive_pack_registry:extraction-bound-v1"
SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$", re.IGNORECASE)
MAX_BUILD_GENERATION = (1 << 63) - 1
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
    {"doc_ids", "min_manifests", "min_items", "min_concepts", "min_mappings", "min_items_by_doc"}
)
MAX_FACTS_DEPTH = 4
MAX_FACTS_KEYS = 40
MAX_FACTS_KEY_LENGTH = 64
MAX_FACTS_LIST_LENGTH = 25
MAX_FACTS_STRING_LENGTH = 200
FORBIDDEN_PROSE_KEYS = frozenset(
    {
        "body",
        "excerpt",
        "verbatim_excerpt",
        "raw_text",
        "prose",
        "source_excerpt",
        "target_excerpt",
        "raw_body",
        "full_text",
        "source_file",
        "file_path",
        "pdf_path",
        "local_path",
        "source_path",
        "host_path",
        "disk_path",
        "absolute_path",
    }
)
FORBIDDEN_PROSE_COMPACT_KEYS = frozenset(k.replace("_", "") for k in FORBIDDEN_PROSE_KEYS)
PROTO_POLLUTION_KEYS = frozenset(
    {"__proto__", "constructor", "prototype", "tostring", "valueof", "hasownproperty"}
)
_ACRONYM_SPLIT_RE = re.compile(r"([A-Z]+)([A-Z][a-z])")
_CAMEL_TO_SNAKE_RE = re.compile(r"([a-z0-9])([A-Z])")
_KEY_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")
_WS_RE = re.compile(r"\s+")
_HOST_PATH_RE = re.compile(
    r"""(?:^|[\s"'(=:\[{])(?:/(?:Users|home|tmp|private|var|opt|etc|root|Volumes|content/drive)/|[A-Za-z]:[/\\]|file://)""",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class PackSnapshot:
    manifests: list[tuple[Any, ...]]
    items: list[tuple[Any, ...]]
    concepts: list[tuple[Any, ...]]
    mappings: list[tuple[Any, ...]]
    build_generation: int | None = None


def _canonical_sha(raw: Any) -> str:
    return str(raw or "").strip().lower()


def _canonical_tier(raw: Any) -> str:
    return str(raw or "").strip().lower()


def _strip_nul(text: str) -> str:
    return text.replace("\x00", "")


def _normalize_fact_key(key: str) -> str:
    cleaned = _strip_nul(key).strip()
    split_acronyms = _ACRONYM_SPLIT_RE.sub(r"\1_\2", cleaned)
    split_camel = _CAMEL_TO_SNAKE_RE.sub(r"\1_\2", split_acronyms)
    return _KEY_NON_ALNUM_RE.sub("_", split_camel.lower()).strip("_")


def _is_forbidden_fact_key(key: str) -> bool:
    cleaned = _strip_nul(key).strip()
    if not cleaned or len(cleaned) > MAX_FACTS_KEY_LENGTH:
        return True
    if cleaned.lower() in PROTO_POLLUTION_KEYS:
        return True
    normalized = _normalize_fact_key(cleaned)
    if not normalized or normalized in PROTO_POLLUTION_KEYS:
        return True
    if normalized in FORBIDDEN_PROSE_KEYS:
        return True
    return normalized.replace("_", "") in FORBIDDEN_PROSE_COMPACT_KEYS


def _reject_non_finite_json(token: str) -> Any:
    raise ValueError(f"Non-finite JSON constant in structured_facts: {token}")


def _sanitize_fact_value(value: Any, depth: int) -> tuple[bool, Any]:
    if value is None or isinstance(value, bool):
        return True, value
    if isinstance(value, int):
        return True, value
    if isinstance(value, float):
        return (True, value) if math.isfinite(value) else (False, None)
    if isinstance(value, str):
        collapsed = _WS_RE.sub(" ", _strip_nul(value)).strip()
        if _HOST_PATH_RE.search(collapsed):
            return False, None
        return True, collapsed[:MAX_FACTS_STRING_LENGTH]
    if depth >= MAX_FACTS_DEPTH:
        return False, None
    if isinstance(value, list):
        out_list: list[Any] = []
        for elem in value:
            if len(out_list) >= MAX_FACTS_LIST_LENGTH:
                break
            ok, sanitized = _sanitize_fact_value(elem, depth + 1)
            if ok:
                out_list.append(sanitized)
        return True, out_list
    if isinstance(value, dict):
        out_dict: dict[str, Any] = {}
        for k, v in value.items():
            if len(out_dict) >= MAX_FACTS_KEYS:
                break
            if not isinstance(k, str) or _is_forbidden_fact_key(k):
                continue
            ok, sanitized = _sanitize_fact_value(v, depth + 1)
            if ok:
                out_dict[_strip_nul(k).strip()] = sanitized
        return True, out_dict
    return False, None


def sanitize_clean_room_facts(raw: Any) -> dict[str, Any]:
    """Strip forbidden OEM prose/path keys, host path values, and NUL bytes; cap sizes."""
    if raw is None:
        return {}
    parsed: Any = raw
    if isinstance(raw, str):
        trimmed = _strip_nul(raw).strip()
        if not trimmed:
            return {}
        try:
            parsed = json.loads(trimmed, parse_constant=_reject_non_finite_json)
        except json.JSONDecodeError as exc:
            raise ValueError(f"Invalid structured_facts JSON: {exc}") from exc
    if not isinstance(parsed, dict):
        raise ValueError("structured_facts must be a JSON object")
    _, sanitized = _sanitize_fact_value(parsed, 0)
    return sanitized if isinstance(sanitized, dict) else {}


def _canonical_structured_facts(raw: Any) -> str:
    sanitized = sanitize_clean_room_facts(raw)
    if not sanitized:
        return "{}"
    return json.dumps(sanitized, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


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


def _load_canonical_registry() -> dict[str, Any]:
    registry = Path(__file__).resolve().parent / "drive-pack-extract" / "registry" / "registry.py"
    return runpy.run_path(str(registry))["load_registry"]()


def _public_source_descriptor(entry: dict[str, Any]) -> dict[str, str] | None:
    """Resolve the independently curated locator, never an extractor-local filename."""
    labels = set(entry["source_classification"])
    if not {"official", "downloadable_pdf"} <= labels or labels & {
        "unofficial",
        "requires_login",
        "metadata_only",
        "update_advisory_only",
    }:
        return None
    url = str(entry.get("source_url") or "").strip()
    title = str(entry.get("manual_title") or "").strip()
    publication = str(entry.get("publication") or "").strip()
    revision = str(entry.get("revision") or "").strip()
    try:
        address = urlsplit(url)
        usable_url = (
            address.scheme == "https"
            and address.hostname
            and "." in address.hostname
            and address.username is None
            and address.password is None
            and not any(character.isspace() for character in url)
        )
    except ValueError:
        return None
    if not usable_url or not title or not (publication or revision):
        return None
    return {
        "kind": "public_oem_source",
        "title": title,
        "publication": publication,
        "revision": revision,
        "url": url,
    }


def _verified_public_sources(
    snapshot: PackSnapshot, registry: dict[str, Any] | None
) -> dict[str, dict[str, str]]:
    """Allowlist only exact revisions reviewed for public OEM distribution."""
    registry = _load_canonical_registry() if registry is None else registry
    digests = compute_extraction_digests(snapshot)
    manifests = {m[0]: m for m in snapshot.manifests if is_public_oem_manifest(m)}
    verified: dict[str, dict[str, str]] = {}
    for entry in registry["manuals"]:
        binding = entry.get("oem_catalog")
        if not isinstance(binding, dict) or binding.get("visibility") != "public_oem":
            continue
        if entry.get("pack_trust_status") != "trusted":
            continue
        approval = entry.get("approval")
        if isinstance(approval, dict) and approval.get("revoked_at") is not None:
            continue
        doc = binding.get("doc_id")
        manifest = manifests.get(doc)
        if (
            manifest is None
            or _canonical_sha(entry.get("pdf_sha256")) != _canonical_sha(manifest[3])
            or _canonical_sha(binding.get("extraction_sha256")) != digests[doc]
        ):
            continue
        descriptor = _public_source_descriptor(entry)
        if descriptor is not None:
            if doc in verified:
                raise ValueError(f"Ambiguous verified public OEM source for {doc!r}")
            verified[doc] = descriptor
    return verified


def filter_public_oem_snapshot(
    snapshot: PackSnapshot, *, registry: dict[str, Any] | None = None
) -> tuple[PackSnapshot, dict[str, int]]:
    """Strip non-public / tenant-scoped manifests and cascade-remove dependent rows (F9/F14).

    Also canonicalizes `pdf_sha256`, `trust_tier`, and `provenance_tier`
    whitespace/casing so Python eligibility, SQL joins, and approvals agree (F14).
    """
    public_sources = _verified_public_sources(snapshot, registry)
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
        if canon_m[0] in public_sources:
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
                _canonical_structured_facts(item[13] if len(item) > 13 else None),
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
        if str(c[0] or "").strip() in referenced_concepts
    ]

    filtered = PackSnapshot(
        manifests=kept_manifests,
        items=kept_items,
        concepts=kept_concepts,
        mappings=kept_mappings,
        build_generation=snapshot.build_generation,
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
        structured_facts_json = _canonical_structured_facts(item[13] if len(item) > 13 else None)
        base_canonical_item: tuple[Any, ...] = (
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
        # Preserve exact v1 extraction digests when structured_facts is absent/empty,
        # while binding non-empty v2 structured_facts into extraction_sha256.
        canonical_item = (
            (*base_canonical_item, structured_facts_json)
            if structured_facts_json != "{}"
            else base_canonical_item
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
        build_generation = None
        if cur.execute(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'pack_metadata'"
        ).fetchone():
            generations = cur.execute(
                "SELECT value FROM pack_metadata WHERE key = ? LIMIT 2", ("build_generation",)
            ).fetchall()
            if generations:
                value = str(generations[0][0])
                if (
                    len(generations) != 1
                    or not re.fullmatch(r"[1-9][0-9]{0,18}", value)
                    or int(value) > MAX_BUILD_GENERATION
                ):
                    raise ValueError(
                        "Invalid build_generation metadata: expected one positive BIGINT"
                    )
                build_generation = int(value)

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
        item_columns = {
            str(col[1]).strip().lower()
            for col in cur.execute("PRAGMA table_info(pack_items)").fetchall()
        }
        has_structured_facts = "structured_facts" in item_columns
        item_select_sql = (
            "SELECT id, doc_id, manufacturer, series, kind, code, title, body, "
            "pdf_page, printed_page, excerpt, provenance_tier, concepts, structured_facts "
            "FROM pack_items ORDER BY id"
            if has_structured_facts
            else "SELECT id, doc_id, manufacturer, series, kind, code, title, body, "
            "pdf_page, printed_page, excerpt, provenance_tier, concepts "
            "FROM pack_items ORDER BY id"
        )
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
                _canonical_structured_facts(r[13] if has_structured_facts else None),
            )
            for r in cur.execute(item_select_sql).fetchall()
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
        build_generation=build_generation,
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
    min_items_by_doc: dict[str, int] = field(default_factory=dict)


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
    per_doc = raw.get("min_items_by_doc", {})
    if not isinstance(per_doc, dict) or any(
        doc not in doc_ids or type(count) is not int or count < 0 for doc, count in per_doc.items()
    ):
        raise ValueError("min_items_by_doc must map required doc_ids to non-negative integers")
    return ExpectedInventory(
        required_doc_ids=doc_ids,
        min_manifests=min_manifests,
        min_items=int(raw["min_items"]),
        min_concepts=max(0, int(raw.get("min_concepts", 0))),
        min_mappings=max(0, int(raw.get("min_mappings", 0))),
        min_items_by_doc=per_doc,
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
        item_counts = Counter(item[1] for item in snapshot.items)
        missing_evidence = []
        for doc in sorted(expected_inventory.required_doc_ids):
            minimum = expected_inventory.min_items_by_doc.get(doc, 1)
            if item_counts[doc] < minimum:
                missing_evidence.append(f"{doc} ({item_counts[doc]} < {minimum})")
        if missing_evidence:
            raise ValueError(
                f"Required documents have too few evidence items: {', '.join(missing_evidence[:10])}"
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
    allow_shrink: bool,
    allow_remove_docs: frozenset[str] = frozenset(),
    expected_inventory: ExpectedInventory | None = None,
) -> None:
    """Guard against unintended catalog and mapping loss."""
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
            raise ValueError("First publication to an empty catalog requires --expected-inventory.")
        return

    if allow_shrink:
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
    allowed_removed_docs = (allow_remove_docs & set(live_doc_counts)) - incoming_doc_ids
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
    item_key_by_id: dict[int, tuple[str, ...]] = {}
    for item in snapshot.items:
        doc_id = str(item[1])
        kind = str(item[4]).strip().lower()
        code = str(item[5]).strip().lower()
        title = str(item[6]).strip().lower()
        incoming_doc_counts[doc_id] += 1
        item_key_by_id[int(item[0])] = (
            kind,
            code,
            title,
            str(item[8]).strip(),
            str(item[9]).strip(),
            str(item[7]),
        )
        if code or title:
            incoming_entry_counts[(doc_id, kind, code, title)] += 1

    removed_docs = sorted((set(live_doc_counts) - incoming_doc_ids) - allow_remove_docs)
    if removed_docs:
        deficits.append(f"removed doc_id(s): {', '.join(removed_docs[:10])}")

    shrunk_docs = sorted(
        doc_id
        for doc_id, live_cnt in live_doc_counts.items()
        if doc_id in incoming_doc_ids and incoming_doc_counts.get(doc_id, 0) < live_cnt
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
        if doc not in incoming_doc_ids:
            continue
        if incoming_entry_counts.get((doc, kind, code, title), 0) < live_entry_cnt:
            label = f"{doc}:{kind}:{code}:{title}" if title else f"{doc}:{kind}:{code}"
            dropped_cov.append(label)
    dropped_cov.sort()
    if dropped_cov:
        deficits.append(f"dropped evidence key(s): {', '.join(dropped_cov[:10])}")

    # F11: Verify retained documents do not silently lose cross-vendor concept mappings.
    incoming_mapping_counts = Counter(
        (str(m[2]), str(m[1]).strip().lower(), *item_key_by_id[int(m[4])])
        for m in snapshot.mappings
    )
    cur.execute(
        """
        SELECT m.doc_id, lower(btrim(m.concept_id)),
               lower(i.kind), lower(btrim(i.code)), lower(btrim(i.title)),
               btrim(i.pdf_page), btrim(i.printed_page), i.body
        FROM oem_concept_mappings m
        JOIN oem_pack_items i ON i.id = m.item_id
        """
    )
    live_mapping_counts = Counter(
        (
            str(row[0]),
            *(str(value).strip().lower() for value in row[1:5]),
            str(row[5]).strip(),
            str(row[6]).strip(),
            str(row[7]),
        )
        for row in cur.fetchall()
        if str(row[0]) in incoming_doc_ids
    )
    dropped_mappings = [
        f"{key[0]}:{key[1]}:{key[3]}"
        for key, count in live_mapping_counts.items()
        if incoming_mapping_counts[key] < count
    ]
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
    build_generation: int | None = None,
    allow_shrink: bool = False,
    allow_rollback: bool = False,
    allow_remove_docs: frozenset[str] = frozenset(),
    expected_inventory: ExpectedInventory | None = None,
    registry: dict[str, Any] | None = None,
    connect_fn: Any | None = None,
    execute_values_fn: Any | None = None,
) -> dict[str, int]:
    """Atomically reconcile a public OEM snapshot into Postgres in one transaction."""
    source_generation = snapshot.build_generation
    if type(source_generation) is not int or not 1 <= source_generation <= MAX_BUILD_GENERATION:
        raise ValueError("Publishing requires valid SQLite pack build_generation metadata")
    if build_generation is not None and build_generation != source_generation:
        raise ValueError("Requested build_generation does not match SQLite pack metadata")
    validate_snapshot(snapshot, expected_inventory=expected_inventory)
    public_sources = _verified_public_sources(snapshot, registry)
    unverified_docs = sorted({m[0] for m in snapshot.manifests} - public_sources.keys())
    if unverified_docs:
        raise ValueError(
            f"Missing verified public OEM source for {', '.join(unverified_docs[:10])}"
        )
    extraction_digests = compute_extraction_digests(snapshot)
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
            _canonical_structured_facts(i[13] if len(i) > 13 else None),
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
                cur.execute("SELECT COALESCE(MAX(build_generation), 0) FROM oem_pack_manifests")
                gen_row = cur.fetchone()
                live_max_gen = int(gen_row[0] or 0) if gen_row else 0
                if not allow_rollback and source_generation <= live_max_gen:
                    raise ValueError(
                        f"Refusing stale build_generation {source_generation} <= live {live_max_gen}. "
                        "Pass --allow-rollback to authorize an intentional generation rollback."
                    )
                # Preserve the publication high-water mark across authorized rollbacks.
                publication_high_water = max(source_generation, live_max_gen)
                _enforce_no_unintended_shrink(
                    cur,
                    snapshot,
                    allow_shrink=allow_shrink,
                    allow_remove_docs=allow_remove_docs,
                    expected_inventory=expected_inventory,
                )
                manifest_rows = [
                    (
                        str(m[0]).strip(),
                        str(m[1]).strip(),
                        str(m[2]).strip(),
                        _canonical_sha(m[3]),
                        extraction_digests[str(m[0])],
                        publication_high_water,
                        _canonical_tier(m[4]),
                        json.dumps(public_sources[m[0]], sort_keys=True, separators=(",", ":")),
                    )
                    for m in snapshot.manifests
                ]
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
                             pdf_page, printed_page, excerpt, provenance_tier, concepts,
                             structured_facts)
                        VALUES %s
                        """,
                        canonical_items,
                        template="(%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb)",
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
                      AND a.approval_source = %s
                    WHERE lower(p.trust_tier) = ANY(%s)
                      AND p.pdf_sha256 ~* '^[0-9a-f]{64}$'
                      AND p.extraction_sha256 ~* '^[0-9a-f]{64}$'
                      AND lower(i.provenance_tier) = ANY(%s)
                      AND i.pdf_page ~ '^\\s*[1-9][0-9]*\\s*$'
                    """,
                    (
                        CANONICAL_APPROVAL_SOURCE,
                        sorted(ELIGIBLE_PROVENANCE_TIERS),
                        sorted(ELIGIBLE_PROVENANCE_TIERS),
                    ),
                )
                count_row = cur.fetchone()
                approved_items_live = int(count_row[0] or 0) if count_row else 0
    finally:
        conn.close()

    eligibility = count_approval_eligible_rows(snapshot)
    items_with_structured_facts = sum(1 for item in canonical_items if item[13] != "{}")
    return {
        "manifests": len(snapshot.manifests),
        "items": len(snapshot.items),
        "items_with_structured_facts": items_with_structured_facts,
        "concepts": len(snapshot.concepts),
        "mappings": len(snapshot.mappings),
        "build_generation": source_generation,
        "publication_high_water": publication_high_water,
        "eligible_approved_items": approved_items_live,
        **eligibility,
    }


def _canonical_approval(
    doc_id: str, extraction_sha256: str, registry: dict[str, Any] | None
) -> tuple[str, str, str, datetime, datetime | None]:
    """Resolve a single current, revision-bound decision from the drive-pack registry."""
    registry = _load_canonical_registry() if registry is None else registry
    matches = []
    for entry in registry["manuals"]:
        binding = entry.get("oem_catalog")
        if (
            isinstance(binding, dict)
            and binding.get("visibility") == "public_oem"
            and binding.get("doc_id") == doc_id
            and _canonical_sha(binding.get("extraction_sha256")) == extraction_sha256
            and _public_source_descriptor(entry) is not None
        ):
            matches.append(entry)
    if len(matches) != 1:
        raise ValueError(
            f"Expected one canonical approval record for {doc_id!r} and the exact extraction"
        )
    entry = matches[0]
    approval = entry.get("approval")
    if not isinstance(approval, dict):
        raise ValueError(f"Missing canonical approval for {doc_id!r}")
    actor = str(approval.get("approved_by") or "").strip()
    pdf_sha256 = _canonical_sha(entry.get("pdf_sha256"))
    pack_id = entry.get("pack_id")
    version = entry.get("pack_version")
    if (
        not actor
        or not SHA256_HEX_RE.fullmatch(pdf_sha256)
        or not isinstance(pack_id, str)
        or not re.fullmatch(r"[a-zA-Z0-9_-]+", pack_id)
        or type(version) is not int
        or version < 1
    ):
        raise ValueError(f"Incomplete canonical approval identity for {doc_id!r}")
    try:
        approved_at = datetime.fromisoformat(str(approval.get("approved_at") or ""))
        revoked_at = (
            datetime.fromisoformat(str(approval["revoked_at"]))
            if approval.get("revoked_at")
            else None
        )
    except ValueError as exc:
        raise ValueError(f"Invalid canonical decision timestamp for {doc_id!r}") from exc
    if approved_at.utcoffset() is None or (
        revoked_at is not None and (revoked_at.utcoffset() is None or revoked_at <= approved_at)
    ):
        raise ValueError(f"Invalid canonical decision order or timezone for {doc_id!r}")
    if revoked_at is None and entry.get("pack_trust_status") != "trusted":
        raise ValueError(f"Canonical approval for {doc_id!r} is not currently trusted")
    return pdf_sha256, f"drive-pack:{pack_id}@v{version}", actor, approved_at, revoked_at


def _project_approval_decision(
    dsn: str,
    *,
    doc_id: str,
    extraction_sha256: str,
    requested_approval: tuple[str, str, str] | None,
    registry: dict[str, Any] | None,
    connect_fn: Any | None,
) -> dict[str, Any]:
    doc_id = doc_id.strip()
    extraction_sha256 = _canonical_sha(extraction_sha256)
    if not doc_id or not SHA256_HEX_RE.fullmatch(extraction_sha256):
        raise ValueError("doc_id and a 64-hex extraction SHA-256 are required")
    if connect_fn is None:
        import psycopg2

        connect_fn = psycopg2.connect

    conn = connect_fn(dsn)
    try:
        with conn:
            with conn.cursor() as cur:
                cur.execute("SELECT pg_advisory_xact_lock(%s)", (OEM_PACK_SYNC_LOCK_KEY,))
                pdf, ref, approver, approved_at, revoked_at = _canonical_approval(
                    doc_id, extraction_sha256, registry
                )
                if requested_approval is not None:
                    if revoked_at is not None or requested_approval != (pdf, ref, approver):
                        raise ValueError(
                            "Requested approval does not match the current canonical decision"
                        )
                    cur.execute(
                        """
                        SELECT pdf_sha256, extraction_sha256, trust_tier
                        FROM oem_pack_manifests WHERE doc_id = %s
                        """,
                        (doc_id,),
                    )
                    row = cur.fetchone()
                    if (
                        not row
                        or (_canonical_sha(row[0]), _canonical_sha(row[1]))
                        != (pdf, extraction_sha256)
                        or _canonical_tier(row[2]) not in ELIGIBLE_PROVENANCE_TIERS
                    ):
                        raise ValueError("Published revision does not match the canonical approval")
                elif revoked_at is None:
                    raise ValueError(
                        "The current canonical decision does not revoke this extraction"
                    )

                # Retain revocations even when the extraction is no longer active.
                # Compare canonical decision times, never retry or job invocation time.
                cur.execute(
                    """
                    INSERT INTO oem_pack_approvals
                        (doc_id, pdf_sha256, extraction_sha256, canonical_pack_ref,
                         approved_by, approval_source, approved_at, revoked_at)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                    ON CONFLICT (doc_id, pdf_sha256, extraction_sha256) DO UPDATE
                      SET canonical_pack_ref = EXCLUDED.canonical_pack_ref,
                          approved_by = EXCLUDED.approved_by,
                          approval_source = EXCLUDED.approval_source,
                          approved_at = EXCLUDED.approved_at,
                          revoked_at = EXCLUDED.revoked_at
                    WHERE GREATEST(oem_pack_approvals.approved_at, oem_pack_approvals.revoked_at)
                          < GREATEST(EXCLUDED.approved_at, EXCLUDED.revoked_at)
                    """,
                    (
                        doc_id,
                        pdf,
                        extraction_sha256,
                        ref,
                        approver,
                        CANONICAL_APPROVAL_SOURCE,
                        approved_at,
                        revoked_at,
                    ),
                )
                if cur.rowcount != 1:
                    raise ValueError("Canonical decision is already projected or superseded")
                return {
                    "mode": "revoked" if revoked_at else "approved",
                    "doc_id": doc_id,
                    "pdf_sha256": pdf,
                    "extraction_sha256": extraction_sha256,
                    "canonical_pack_ref": ref,
                    "approved_by": approver,
                    "approval_source": CANONICAL_APPROVAL_SOURCE,
                }
    finally:
        conn.close()


def approve_oem_pack_revision(
    dsn: str,
    *,
    doc_id: str,
    expected_pdf_sha256: str,
    expected_extraction_sha256: str,
    canonical_pack_ref: str,
    approved_by: str,
    approval_source: str,
    registry: dict[str, Any] | None = None,
    connect_fn: Any | None = None,
) -> dict[str, Any]:
    """Project only the current canonical drive-pack decision."""
    if approval_source != "canonical_drive_pack_registry":
        raise ValueError("Unsupported canonical approval source")
    return _project_approval_decision(
        dsn,
        doc_id=doc_id,
        extraction_sha256=expected_extraction_sha256,
        requested_approval=(
            _canonical_sha(expected_pdf_sha256),
            canonical_pack_ref.strip(),
            approved_by.strip(),
        ),
        registry=registry,
        connect_fn=connect_fn,
    )


def revoke_oem_pack_revision(
    dsn: str,
    *,
    doc_id: str,
    expected_extraction_sha256: str,
    registry: dict[str, Any] | None = None,
    connect_fn: Any | None = None,
) -> dict[str, Any]:
    """Project canonical revocation without allowing an older decision to resurrect it."""
    return _project_approval_decision(
        dsn,
        doc_id=doc_id,
        extraction_sha256=expected_extraction_sha256,
        requested_approval=None,
        registry=registry,
        connect_fn=connect_fn,
    )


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
        help="Optional assertion that the SQLite pack embeds this build generation.",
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

    try:
        raw_snapshot = load_sqlite_snapshot(args.sqlite_path)
        snapshot, exclusion_counts = filter_public_oem_snapshot(raw_snapshot)
        expected_inventory = (
            load_expected_inventory(args.expected_inventory) if args.expected_inventory else None
        )
        validate_snapshot(snapshot, expected_inventory=expected_inventory)
    except ValueError as exc:
        print(f"Snapshot validation failed: {exc}", file=sys.stderr)
        return 1

    build_gen = snapshot.build_generation
    if args.build_generation is not None and args.build_generation != build_gen:
        print("Requested build_generation does not match SQLite pack metadata", file=sys.stderr)
        return 1
    eligibility = count_approval_eligible_rows(snapshot)
    items_with_structured_facts = sum(
        1
        for item in snapshot.items
        if _canonical_structured_facts(item[13] if len(item) > 13 else None) != "{}"
    )
    counts = {
        "manifests": len(snapshot.manifests),
        "items": len(snapshot.items),
        "items_with_structured_facts": items_with_structured_facts,
        "concepts": len(snapshot.concepts),
        "mappings": len(snapshot.mappings),
        "build_generation": build_gen,
        **exclusion_counts,
        **eligibility,
    }

    if args.dry_run:
        print(json.dumps({"mode": "dry_run", "sqlite_path": str(args.sqlite_path), **counts}))
        return 0

    if build_gen is None:
        print("Publishing requires SQLite pack build_generation metadata", file=sys.stderr)
        return 1
    dsn = os.getenv("NEON_DATABASE_URL", "").strip()
    if not dsn:
        print("NEON_DATABASE_URL is not set", file=sys.stderr)
        return 2

    try:
        synced = sync_snapshot_to_postgres(
            snapshot,
            dsn,
            build_generation=args.build_generation,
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
