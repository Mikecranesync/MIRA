"""Deterministic clean-room SQLite fixture builder for MIRA Voice standalone G1.

Builds ``oem_fixture.db`` and ``fixture_manifest.json`` strictly from the
rights-cleared public entries in ``oem_summaries_public.json`` (BD-1 / D7 / AT-07).
Zero external network calls, zero proprietary FactoryLM DB imports, and zero
wall-clock timestamps inside hashed payloads.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sqlite3
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

EXPECTED_ENTRY_COUNT = 20
SCHEMA_VERSION = "1.0.0"
RIGHTS_POLICY = "D7_ORIGINAL_SUMMARY_PLUS_OFFICIAL_LINK"

REQUIRED_ENTRY_FIELDS: tuple[str, ...] = (
    "entry_id",
    "manufacturer",
    "model",
    "fault_code",
    "record_type",
    "publication_id",
    "revision",
    "page_number",
    "official_public_url",
    "original_cited_summary",
    "safety_notes",
    "non_claims",
)

ALLOWED_RECORD_TYPES: frozenset[str] = frozenset(
    {"FAULT", "ALARM", "SAFETY_PROCEDURE", "MISMATCH_CONTROL"}
)

OFFICIAL_OEM_HOST_SUFFIXES: tuple[str, ...] = (
    "literature.rockwellautomation.com",
    "library.e.abb.com",
    "support.industry.siemens.com",
    "download.schneider-electric.com",
    "www.yaskawa.com",
    "files.danfoss.com",
    "assets.omron.eu",
    "download.sew-eurodrive.com",
    "www.ifm.com",
)

FORBIDDEN_RUNTIME_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"oem_pack_store", re.IGNORECASE),
    re.compile(r"kg_sqlite_store", re.IGNORECASE),
    re.compile(r"\.planning[/\\]", re.IGNORECASE),
)

DEFAULT_JSON_PATH = Path(__file__).resolve().parent / "oem_summaries_public.json"
DEFAULT_DB_PATH = Path(__file__).resolve().parent / "oem_fixture.db"
DEFAULT_MANIFEST_PATH = Path(__file__).resolve().parent / "fixture_manifest.json"


class FixtureValidationError(ValueError):
    """Raised when public OEM fixture entries violate BD-1 / D7 / AT-07 contracts."""


def _canonical_json_bytes(obj: Any) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode(
        "utf-8"
    )


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def is_official_oem_url(url: str, expected_page: int) -> bool:
    """Return True iff *url* is an HTTPS official OEM link with matching #page=N."""
    parsed = urlparse(url)
    if parsed.scheme != "https":
        return False
    host = (parsed.hostname or "").lower()
    if host not in OFFICIAL_OEM_HOST_SUFFIXES:
        return False
    return parsed.fragment == f"page={expected_page}"


def compute_entry_sha256(entry: dict[str, Any]) -> str:
    """Compute a deterministic SHA-256 digest for a single normalized entry."""
    normalized = {field: entry[field] for field in REQUIRED_ENTRY_FIELDS}
    return _sha256_bytes(_canonical_json_bytes(normalized))


def verify_fixture_entries(entries: list[dict[str, Any]]) -> None:
    """Validate all 20 public OEM fixture entries against AT-07, D7, and F4 rules."""
    if not isinstance(entries, list):
        raise FixtureValidationError("entries must be a JSON array")
    if len(entries) != EXPECTED_ENTRY_COUNT:
        raise FixtureValidationError(
            f"expected exactly {EXPECTED_ENTRY_COUNT} entries, got {len(entries)}"
        )

    seen_ids: set[str] = set()
    by_id: dict[str, dict[str, Any]] = {}

    for idx, entry in enumerate(entries):
        if not isinstance(entry, dict):
            raise FixtureValidationError(f"entry[{idx}] must be an object")

        missing = [f for f in REQUIRED_ENTRY_FIELDS if f not in entry]
        if missing:
            raise FixtureValidationError(f"entry[{idx}] missing required fields: {missing}")

        entry_id = entry["entry_id"]
        if not isinstance(entry_id, str) or not entry_id.strip():
            raise FixtureValidationError(f"entry[{idx}] entry_id must be a non-empty string")
        if entry_id in seen_ids:
            raise FixtureValidationError(f"duplicate entry_id: {entry_id}")
        seen_ids.add(entry_id)
        by_id[entry_id] = entry

        page = entry["page_number"]
        if isinstance(page, bool) or not isinstance(page, int) or page <= 0:
            raise FixtureValidationError(f"{entry_id}: page_number must be a positive integer")

        record_type = entry["record_type"]
        if record_type not in ALLOWED_RECORD_TYPES:
            raise FixtureValidationError(f"{entry_id}: invalid record_type {record_type!r}")

        for field in REQUIRED_ENTRY_FIELDS:
            if field == "page_number":
                continue
            val = entry[field]
            if not isinstance(val, str) or not val.strip():
                raise FixtureValidationError(f"{entry_id}: field {field!r} must be non-empty str")
            for pattern in FORBIDDEN_RUNTIME_PATTERNS:
                if pattern.search(val):
                    raise FixtureValidationError(
                        f"{entry_id}: forbidden term matched in {field!r}: {pattern.pattern}"
                    )

        url = entry["official_public_url"]
        if not is_official_oem_url(url, page):
            raise FixtureValidationError(
                f"{entry_id}: official_public_url must be HTTPS on an official OEM host "
                f"ending with #page={page}, got {url!r}"
            )

    _verify_canonical_entries(by_id)


def _verify_canonical_entries(by_id: dict[str, dict[str, Any]]) -> None:
    """Enforce Draft 10 §10.1 / AT-07 / F4 canonical citation and anti-swap checks."""
    # 1. Rockwell PowerFlex 525 520-PC001 p. 2 mismatch control
    pf525 = by_id.get("rockwell-pf525-f0001-mismatch")
    if pf525 is None:
        raise FixtureValidationError("missing canonical entry 'rockwell-pf525-f0001-mismatch'")
    if (
        pf525["publication_id"] != "520-PC001"
        or pf525["page_number"] != 2
        or pf525["record_type"] != "MISMATCH_CONTROL"
        or pf525["fault_code"] != "F0001"
    ):
        raise FixtureValidationError(
            "rockwell-pf525-f0001-mismatch must bind 520-PC001 p. 2 MISMATCH_CONTROL for F0001"
        )

    # 2. ABB ACS150 Rev D F0001 FAULT on p. 130 (325% nominal threshold, never measured)
    abb_f0001 = by_id.get("abb-acs150-f0001")
    if abb_f0001 is None:
        raise FixtureValidationError("missing canonical entry 'abb-acs150-f0001'")
    if (
        abb_f0001["publication_id"] != "3AFE68576032"
        or abb_f0001["revision"] != "Rev D"
        or abb_f0001["fault_code"] != "F0001"
        or abb_f0001["record_type"] != "FAULT"
        or abb_f0001["page_number"] != 130
    ):
        raise FixtureValidationError(
            "abb-acs150-f0001 must bind 3AFE68576032 Rev D p. 130 FAULT F0001 (anti-swap check)"
        )
    f0001_summary_lower = abb_f0001["original_cited_summary"].lower()
    f0001_non_claims_lower = abb_f0001["non_claims"].lower()
    if "325%" not in f0001_summary_lower or "nominal" not in f0001_summary_lower:
        raise FixtureValidationError(
            "abb-acs150-f0001 summary must state the 325% drive nominal current trip threshold"
        )
    if "measured" in f0001_summary_lower:
        raise FixtureValidationError(
            "abb-acs150-f0001 summary must NOT present 325% as a measured current reading"
        )
    if "never a measured" not in f0001_non_claims_lower:
        raise FixtureValidationError(
            "abb-acs150-f0001 non_claims must state 325% is never a measured current reading"
        )

    # 3. ABB ACS150 Rev D A2001 ALARM on p. 128 (anti-swap with F0001 / p. 130)
    abb_a2001 = by_id.get("abb-acs150-a2001")
    if abb_a2001 is None:
        raise FixtureValidationError("missing canonical entry 'abb-acs150-a2001'")
    if (
        abb_a2001["publication_id"] != "3AFE68576032"
        or abb_a2001["revision"] != "Rev D"
        or abb_a2001["fault_code"] != "A2001"
        or abb_a2001["record_type"] != "ALARM"
        or abb_a2001["page_number"] != 128
    ):
        raise FixtureValidationError(
            "abb-acs150-a2001 must bind 3AFE68576032 Rev D p. 128 ALARM A2001 (anti-swap check)"
        )

    # 4. ABB ACS150 Rev D p. 11 electrical safety (5 F4 clauses, zero 115-230 V claim)
    abb_p11 = by_id.get("abb-acs150-safety-p11")
    if abb_p11 is None:
        raise FixtureValidationError("missing canonical entry 'abb-acs150-safety-p11'")
    if (
        abb_p11["publication_id"] != "3AFE68576032"
        or abb_p11["revision"] != "Rev D"
        or abb_p11["fault_code"] != "SAFETY_ELECTRICAL"
        or abb_p11["record_type"] != "SAFETY_PROCEDURE"
        or abb_p11["page_number"] != 11
    ):
        raise FixtureValidationError(
            "abb-acs150-safety-p11 must bind 3AFE68576032 Rev D p. 11 SAFETY_PROCEDURE"
        )
    p11_summary_lower = abb_p11["original_cited_summary"].lower()
    required_f4_tokens = (
        "qualified electrician",
        "disconnect",
        "5 minutes",
        "1 mohm",
        "u1/v1/w1",
        "brk+/brk-",
        "externally supplied control circuits",
    )
    for token in required_f4_tokens:
        if token not in p11_summary_lower:
            raise FixtureValidationError(
                f"abb-acs150-safety-p11 missing mandatory F4 safety clause token: {token!r}"
            )
    if re.search(r"115\s*[-–]\s*230\s*v", p11_summary_lower):
        raise FixtureValidationError(
            "abb-acs150-safety-p11 must NOT claim a 115-230 V range (prohibited by F4)"
        )


def load_public_summaries(json_path: Path = DEFAULT_JSON_PATH) -> tuple[dict[str, Any], bytes]:
    """Load, parse, and validate ``oem_summaries_public.json``."""
    raw_bytes = json_path.read_bytes()
    doc = json.loads(raw_bytes.decode("utf-8"))
    if not isinstance(doc, dict):
        raise FixtureValidationError("top-level JSON document must be an object")
    if doc.get("schema_version") != SCHEMA_VERSION:
        raise FixtureValidationError(
            f"unexpected schema_version: {doc.get('schema_version')!r} != {SCHEMA_VERSION!r}"
        )
    if doc.get("rights_policy") != RIGHTS_POLICY:
        raise FixtureValidationError(
            f"unexpected rights_policy: {doc.get('rights_policy')!r} != {RIGHTS_POLICY!r}"
        )
    entries = doc.get("entries")
    verify_fixture_entries(entries)
    if doc.get("entry_count") != len(entries):
        raise FixtureValidationError(
            f"top-level entry_count ({doc.get('entry_count')}) != len(entries) ({len(entries)})"
        )
    return doc, raw_bytes


def build_manifest_dict(doc: dict[str, Any], source_bytes: bytes) -> dict[str, Any]:
    """Build the deterministic manifest dictionary including ``fixture_manifest_sha256``."""
    sorted_entries = sorted(doc["entries"], key=lambda item: item["entry_id"])
    manifest_entries = [
        {
            "entry_id": item["entry_id"],
            "manufacturer": item["manufacturer"],
            "model": item["model"],
            "fault_code": item["fault_code"],
            "record_type": item["record_type"],
            "publication_id": item["publication_id"],
            "revision": item["revision"],
            "page_number": item["page_number"],
            "official_public_url": item["official_public_url"],
            "entry_sha256": compute_entry_sha256(item),
        }
        for item in sorted_entries
    ]

    core_payload = {
        "schema_version": doc["schema_version"],
        "edition": doc["edition"],
        "rights_policy": doc["rights_policy"],
        "entry_count": len(manifest_entries),
        "entries": manifest_entries,
    }
    fixture_manifest_sha256 = _sha256_bytes(_canonical_json_bytes(core_payload))
    source_json_sha256 = _sha256_bytes(source_bytes)

    return {
        "schema_version": doc["schema_version"],
        "edition": doc["edition"],
        "rights_policy": doc["rights_policy"],
        "entry_count": len(manifest_entries),
        "source_json_sha256": source_json_sha256,
        "fixture_manifest_sha256": fixture_manifest_sha256,
        "entries": manifest_entries,
    }


def build_fixture_db(
    json_path: Path = DEFAULT_JSON_PATH,
    db_path: Path = DEFAULT_DB_PATH,
    manifest_path: Path | None = DEFAULT_MANIFEST_PATH,
) -> dict[str, Any]:
    """Build deterministic ``oem_fixture.db`` and optionally write ``fixture_manifest.json``."""
    doc, raw_bytes = load_public_summaries(json_path)
    manifest = build_manifest_dict(doc, raw_bytes)
    sorted_entries = sorted(doc["entries"], key=lambda item: item["entry_id"])

    db_path.parent.mkdir(parents=True, exist_ok=True)
    if db_path.exists():
        db_path.unlink()

    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute("PRAGMA journal_mode = DELETE;")
        conn.execute("PRAGMA synchronous = FULL;")
        conn.execute(
            """
            CREATE TABLE oem_entries (
                entry_id TEXT PRIMARY KEY,
                manufacturer TEXT NOT NULL,
                model TEXT NOT NULL,
                fault_code TEXT NOT NULL,
                record_type TEXT NOT NULL,
                publication_id TEXT NOT NULL,
                revision TEXT NOT NULL,
                page_number INTEGER NOT NULL,
                official_public_url TEXT NOT NULL,
                original_cited_summary TEXT NOT NULL,
                safety_notes TEXT NOT NULL,
                non_claims TEXT NOT NULL,
                entry_sha256 TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE INDEX idx_oem_entries_lookup
            ON oem_entries (manufacturer, model, fault_code)
            """
        )
        conn.execute(
            """
            CREATE TABLE fixture_metadata (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
            """
        )

        rows = [
            (
                item["entry_id"],
                item["manufacturer"],
                item["model"],
                item["fault_code"],
                item["record_type"],
                item["publication_id"],
                item["revision"],
                item["page_number"],
                item["official_public_url"],
                item["original_cited_summary"],
                item["safety_notes"],
                item["non_claims"],
                compute_entry_sha256(item),
            )
            for item in sorted_entries
        ]
        conn.executemany(
            """
            INSERT INTO oem_entries (
                entry_id,
                manufacturer,
                model,
                fault_code,
                record_type,
                publication_id,
                revision,
                page_number,
                official_public_url,
                original_cited_summary,
                safety_notes,
                non_claims,
                entry_sha256
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            rows,
        )

        metadata_rows = [
            ("edition", str(manifest["edition"])),
            ("entry_count", str(manifest["entry_count"])),
            ("fixture_manifest_sha256", str(manifest["fixture_manifest_sha256"])),
            ("rights_policy", str(manifest["rights_policy"])),
            ("schema_version", str(manifest["schema_version"])),
            ("source_json_sha256", str(manifest["source_json_sha256"])),
        ]
        conn.executemany(
            "INSERT INTO fixture_metadata (key, value) VALUES (?, ?)",
            metadata_rows,
        )
        conn.commit()
    finally:
        conn.close()

    if manifest_path is not None:
        manifest_path.parent.mkdir(parents=True, exist_ok=True)
        manifest_path.write_text(
            json.dumps(manifest, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )

    return manifest


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Build deterministic clean-room oem_fixture.db and fixture_manifest.json"
    )
    parser.add_argument(
        "--source",
        type=Path,
        default=DEFAULT_JSON_PATH,
        help="Path to oem_summaries_public.json",
    )
    parser.add_argument(
        "--db-out",
        type=Path,
        default=DEFAULT_DB_PATH,
        help="Output path for deterministic SQLite fixture database",
    )
    parser.add_argument(
        "--manifest-out",
        type=Path,
        default=DEFAULT_MANIFEST_PATH,
        help="Output path for fixture_manifest.json",
    )
    parser.add_argument(
        "--check-manifest",
        action="store_true",
        help="Verify committed fixture_manifest.json matches source without writing files",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.check_manifest:
        doc, raw_bytes = load_public_summaries(args.source)
        expected = build_manifest_dict(doc, raw_bytes)
        actual = json.loads(args.manifest_out.read_text(encoding="utf-8"))
        if actual != expected:
            raise FixtureValidationError(
                "fixture_manifest.json is out of sync with oem_summaries_public.json"
            )
        print(
            f"OK entry_count={expected['entry_count']} "
            f"fixture_manifest_sha256={expected['fixture_manifest_sha256']}"
        )
        return 0

    manifest = build_fixture_db(
        json_path=args.source,
        db_path=args.db_out,
        manifest_path=args.manifest_out,
    )
    print(
        f"BUILT db={args.db_out} entry_count={manifest['entry_count']} "
        f"fixture_manifest_sha256={manifest['fixture_manifest_sha256']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
