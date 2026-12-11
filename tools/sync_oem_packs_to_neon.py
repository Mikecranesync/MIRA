#!/usr/bin/env python3
"""Sync compiled ALLDATA OEM packs from SQLite into Neon Postgres (migration 121).

Reads `mira_offline_packs.db` in read-only URI mode so it never locks or mutates
the offline SQLite artifact (safe to run alongside or after nightly Colab builds),
then upserts manifests, items, canonical concepts, and concept mappings inside a
single Postgres transaction.

Usage:
    # Dry-run ($0, no Postgres connection): verify counts and cite integrity
    python3 tools/sync_oem_packs_to_neon.py --sqlite-path /path/to/mira_offline_packs.db --dry-run

    # Live sync into staging/prod Neon (owner role)
    NEON_DATABASE_URL=... python3 tools/sync_oem_packs_to_neon.py --sqlite-path /path/to/mira_offline_packs.db
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class PackSnapshot:
    manifests: list[tuple[Any, ...]]
    items: list[tuple[Any, ...]]
    concepts: list[tuple[Any, ...]]
    mappings: list[tuple[Any, ...]]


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
) -> None:
    """Refuse to let a partial/incomplete build shrink a live published catalog (F5)."""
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
    if deficits:
        raise ValueError(
            "Refusing to replace live OEM catalog with a smaller/incomplete snapshot "
            f"({'; '.join(deficits)}). Pass --allow-shrink to authorize an intentional reduction."
        )


def sync_snapshot_to_postgres(
    snapshot: PackSnapshot,
    dsn: str,
    *,
    allow_shrink: bool = False,
    expected_inventory: ExpectedInventory | None = None,
    connect_fn: Any | None = None,
    execute_values_fn: Any | None = None,
) -> dict[str, int]:
    """Atomically reconcile the authoritative snapshot into Postgres in one transaction.

    Validates all references and expected inventory before opening a write
    transaction, acquires a transaction-scoped advisory lock so concurrent
    publishers never interleave, verifies the snapshot does not shrink the live
    catalog without explicit `--allow-shrink` authorization (F5), then replaces
    only the four catalog tables (never `oem_pack_approvals`).
    """
    validate_snapshot(snapshot, expected_inventory=expected_inventory)

    if connect_fn is None or execute_values_fn is None:
        import psycopg2
        from psycopg2.extras import execute_values

        connect_fn = connect_fn or psycopg2.connect
        execute_values_fn = execute_values_fn or execute_values

    conn = connect_fn(dsn)
    try:
        with conn:
            with conn.cursor() as cur:
                cur.execute("SELECT pg_advisory_xact_lock(%s)", (OEM_PACK_SYNC_LOCK_KEY,))
                _enforce_no_unintended_shrink(cur, snapshot, allow_shrink=allow_shrink)
                cur.execute("DELETE FROM oem_concept_mappings")
                cur.execute("DELETE FROM oem_canonical_concepts")
                cur.execute("DELETE FROM oem_pack_items")
                cur.execute("DELETE FROM oem_pack_manifests")

                if snapshot.manifests:
                    execute_values_fn(
                        cur,
                        """
                        INSERT INTO oem_pack_manifests
                            (doc_id, manufacturer, series, pdf_sha256, trust_tier, source_file, synced_at)
                        VALUES %s
                        """,
                        snapshot.manifests,
                        template="(%s, %s, %s, %s, %s, %s, now())",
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
    finally:
        conn.close()

    return {
        "manifests": len(snapshot.manifests),
        "items": len(snapshot.items),
        "concepts": len(snapshot.concepts),
        "mappings": len(snapshot.mappings),
    }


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
        help="Optional JSON inventory specifying required doc_ids and minimum table counts (F5).",
    )
    parser.add_argument(
        "--allow-shrink",
        action="store_true",
        help="Explicitly authorize replacing the live catalog with fewer rows than currently published (F5).",
    )
    args = parser.parse_args(argv)

    snapshot = load_sqlite_snapshot(args.sqlite_path)
    expected_inventory = (
        load_expected_inventory(args.expected_inventory) if args.expected_inventory else None
    )
    try:
        validate_snapshot(snapshot, expected_inventory=expected_inventory)
    except ValueError as exc:
        print(f"Snapshot validation failed: {exc}", file=sys.stderr)
        return 1

    counts = {
        "manifests": len(snapshot.manifests),
        "items": len(snapshot.items),
        "concepts": len(snapshot.concepts),
        "mappings": len(snapshot.mappings),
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
            expected_inventory=expected_inventory,
        )
    except ValueError as exc:
        print(f"Sync refused: {exc}", file=sys.stderr)
        return 1
    print(json.dumps({"mode": "synced", **synced}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
