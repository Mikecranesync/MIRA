"""W9 AT-07 shipping package parity, determinism, and negative mutation tests.

Verifies Draft 10 §§10.1, 10.4, 11.2 (AT-07), and 12.1 (W9):
- Exactly 20 verified, original, rights-cleared public industrial OEM entries.
- 20/20 parity between ``oem_summaries_public.json``, built ``oem_fixture.db``,
  and committed ``fixture_manifest.json``.
- Deterministic ``fixture_manifest_sha256`` across repeated clean-room builds.
- Negative mutation tests proving changed printed page numbers, ``F0001``/``A2001``
  swaps, ``115-230 V`` injections, measured-current misstatements, and count drift
  all fail cleanly.
- Governance documentation completeness (``PRE_EXISTING_COMPONENTS.md`` and
  ``RIGHTS_AND_ATTRIBUTION.md``).
"""

from __future__ import annotations

import copy
import json
import sqlite3
import sys
from pathlib import Path

import pytest

PACKAGE_ROOT = Path(__file__).resolve().parent.parent
FIXTURES_DIR = PACKAGE_ROOT / "fixtures"
if str(FIXTURES_DIR) not in sys.path:
    sys.path.insert(0, str(FIXTURES_DIR))

import build_fixture_db as builder  # noqa: E402


def test_at07_shipping_package_20_of_20_parity_and_determinism(tmp_path: Path) -> None:
    doc, raw_bytes = builder.load_public_summaries(builder.DEFAULT_JSON_PATH)
    assert len(doc["entries"]) == 20

    db_a = tmp_path / "run_a" / "oem_fixture.db"
    db_b = tmp_path / "run_b" / "oem_fixture.db"
    manifest_a_path = tmp_path / "run_a" / "fixture_manifest.json"
    manifest_b_path = tmp_path / "run_b" / "fixture_manifest.json"

    manifest_a = builder.build_fixture_db(builder.DEFAULT_JSON_PATH, db_a, manifest_a_path)
    manifest_b = builder.build_fixture_db(builder.DEFAULT_JSON_PATH, db_b, manifest_b_path)

    assert manifest_a == manifest_b
    assert manifest_a["entry_count"] == 20
    assert manifest_a["fixture_manifest_sha256"] == manifest_b["fixture_manifest_sha256"]
    assert manifest_a_path.read_text(encoding="utf-8") == manifest_b_path.read_text(
        encoding="utf-8"
    )

    committed_manifest = json.loads(builder.DEFAULT_MANIFEST_PATH.read_text(encoding="utf-8"))
    assert committed_manifest == manifest_a
    assert committed_manifest == builder.build_manifest_dict(doc, raw_bytes)

    # Verify 20/20 SQLite table parity against JSON source
    conn = sqlite3.connect(str(db_a))
    conn.row_factory = sqlite3.Row
    try:
        rows = conn.execute("SELECT * FROM oem_entries ORDER BY entry_id ASC").fetchall()
        meta = dict(conn.execute("SELECT key, value FROM fixture_metadata").fetchall())
    finally:
        conn.close()

    assert len(rows) == 20
    assert meta["entry_count"] == "20"
    assert meta["fixture_manifest_sha256"] == committed_manifest["fixture_manifest_sha256"]

    source_by_id = {entry["entry_id"]: entry for entry in doc["entries"]}
    for row in rows:
        src = source_by_id[row["entry_id"]]
        for field in builder.REQUIRED_ENTRY_FIELDS:
            assert row[field] == src[field], f"mismatch on {row['entry_id']}.{field}"
        assert row["entry_sha256"] == builder.compute_entry_sha256(src)


def test_canonical_entries_cover_rockwell_pf525_and_abb_rev_d_and_acs580_acs880() -> None:
    doc, _ = builder.load_public_summaries(builder.DEFAULT_JSON_PATH)
    by_id = {entry["entry_id"]: entry for entry in doc["entries"]}

    pf525 = by_id["rockwell-pf525-f0001-mismatch"]
    assert pf525["publication_id"] == "520-PC001"
    assert pf525["page_number"] == 2
    assert pf525["official_public_url"].endswith("#page=2")

    abb_f0001 = by_id["abb-acs150-f0001"]
    assert abb_f0001["publication_id"] == "3AFE68576032"
    assert abb_f0001["revision"] == "Rev D"
    assert abb_f0001["fault_code"] == "F0001"
    assert abb_f0001["record_type"] == "FAULT"
    assert abb_f0001["page_number"] == 130
    assert "325%" in abb_f0001["original_cited_summary"]
    assert "never a measured" in abb_f0001["non_claims"].lower()

    abb_a2001 = by_id["abb-acs150-a2001"]
    assert abb_a2001["fault_code"] == "A2001"
    assert abb_a2001["record_type"] == "ALARM"
    assert abb_a2001["page_number"] == 128

    abb_p11 = by_id["abb-acs150-safety-p11"]
    assert abb_p11["page_number"] == 11
    assert abb_p11["record_type"] == "SAFETY_PROCEDURE"

    assert "abb-acs580-2310" in by_id
    assert "abb-acs880-3210" in by_id


def test_negative_mutation_changed_page_number_fails_cleanly() -> None:
    doc, _ = builder.load_public_summaries(builder.DEFAULT_JSON_PATH)
    committed_manifest = json.loads(builder.DEFAULT_MANIFEST_PATH.read_text(encoding="utf-8"))

    # Case 1: Mutate canonical ABB F0001 page 130 -> 129 (even if URL fragment also changed)
    mutated = copy.deepcopy(doc["entries"])
    for item in mutated:
        if item["entry_id"] == "abb-acs150-f0001":
            item["page_number"] = 129
            item["official_public_url"] = item["official_public_url"].replace(
                "#page=130", "#page=129"
            )
    with pytest.raises(builder.FixtureValidationError, match="p. 130"):
        builder.verify_fixture_entries(mutated)

    # Case 2: Mutate any non-canonical entry's page number without updating URL -> validation fails
    mutated_other = copy.deepcopy(doc["entries"])
    for item in mutated_other:
        if item["entry_id"] == "siemens-g120-f30001":
            item["page_number"] = 511
    with pytest.raises(builder.FixtureValidationError, match="#page=511"):
        builder.verify_fixture_entries(mutated_other)

    # Case 3: Mutate a non-canonical entry's page AND URL -> manifest SHA-256 parity breaks
    mutated_both = copy.deepcopy(doc)
    for item in mutated_both["entries"]:
        if item["entry_id"] == "siemens-g120-f30001":
            item["page_number"] = 511
            item["official_public_url"] = item["official_public_url"].replace(
                "#page=512", "#page=511"
            )
    mutated_manifest = builder.build_manifest_dict(
        mutated_both, json.dumps(mutated_both).encode("utf-8")
    )
    assert (
        mutated_manifest["fixture_manifest_sha256"] != committed_manifest["fixture_manifest_sha256"]
    )


def test_negative_mutation_f0001_a2001_swap_fails_cleanly() -> None:
    doc, _ = builder.load_public_summaries(builder.DEFAULT_JSON_PATH)

    # Swap fault_code and record_type between F0001 (p. 130) and A2001 (p. 128)
    swapped = copy.deepcopy(doc["entries"])
    for item in swapped:
        if item["entry_id"] == "abb-acs150-f0001":
            item["fault_code"] = "A2001"
            item["record_type"] = "ALARM"
        elif item["entry_id"] == "abb-acs150-a2001":
            item["fault_code"] = "F0001"
            item["record_type"] = "FAULT"

    with pytest.raises(builder.FixtureValidationError, match="anti-swap"):
        builder.verify_fixture_entries(swapped)

    # Swap page numbers 130 <-> 128 between F0001 and A2001
    swapped_pages = copy.deepcopy(doc["entries"])
    for item in swapped_pages:
        if item["entry_id"] == "abb-acs150-f0001":
            item["page_number"] = 128
            item["official_public_url"] = item["official_public_url"].replace(
                "#page=130", "#page=128"
            )
        elif item["entry_id"] == "abb-acs150-a2001":
            item["page_number"] = 130
            item["official_public_url"] = item["official_public_url"].replace(
                "#page=128", "#page=130"
            )

    with pytest.raises(builder.FixtureValidationError, match="anti-swap"):
        builder.verify_fixture_entries(swapped_pages)


def test_negative_mutation_f4_safety_and_count_invariants_fail_cleanly() -> None:
    doc, _ = builder.load_public_summaries(builder.DEFAULT_JSON_PATH)

    # Inject prohibited 115-230 V range into ABB p. 11
    bad_voltage = copy.deepcopy(doc["entries"])
    for item in bad_voltage:
        if item["entry_id"] == "abb-acs150-safety-p11":
            item["original_cited_summary"] += " Nominal supply is 115-230 V."
    with pytest.raises(builder.FixtureValidationError, match="115-230 V"):
        builder.verify_fixture_entries(bad_voltage)

    # Misstate 325% as a measured current reading
    bad_measured = copy.deepcopy(doc["entries"])
    for item in bad_measured:
        if item["entry_id"] == "abb-acs150-f0001":
            item["original_cited_summary"] += " This indicates a measured 325% current."
    with pytest.raises(builder.FixtureValidationError, match="measured"):
        builder.verify_fixture_entries(bad_measured)

    # Drop an entry (19 != 20)
    with pytest.raises(builder.FixtureValidationError, match="expected exactly 20"):
        builder.verify_fixture_entries(doc["entries"][:-1])


def test_governance_docs_present_and_cover_required_ledgers() -> None:
    pre_existing = (PACKAGE_ROOT / "PRE_EXISTING_COMPONENTS.md").read_text(encoding="utf-8")
    rights = (PACKAGE_ROOT / "RIGHTS_AND_ATTRIBUTION.md").read_text(encoding="utf-8")
    committed_manifest = json.loads(builder.DEFAULT_MANIFEST_PATH.read_text(encoding="utf-8"))

    for token in ("mira-safety-guard", "MIT License", "oem_pack_store", "kg_sqlite_store", "D5"):
        assert token in pre_existing, f"PRE_EXISTING_COMPONENTS.md missing {token!r}"

    for token in (
        "D7",
        "TJ-6",
        "TJ-9",
        "MIT",
        "Apache-2.0",
        "Devpost Rules §§4–5",
        committed_manifest["fixture_manifest_sha256"],
    ):
        assert token in rights, f"RIGHTS_AND_ATTRIBUTION.md missing {token!r}"
