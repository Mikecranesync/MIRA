"""Offline unit & safety-latch tests for the Neon BE1 Magnetek migration pack.

Zero live DB connections: exercises the static SQL audit, SQLite torture simulation
(NULLs, empty strings, mixed-case labels, SQL NULL metadata vs {} vs absent title vs
JSON null title, pre-existing relabel_* metadata, already-correct rows, UNIQUE
collisions, private/unrelated rows, multi-batching, bit-for-bit lossless rollback),
target-environment guards, and CLI safety latches.
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
VERIFIER_PATH = REPO_ROOT / "scripts/migrations/verify_neon_be1_magnetek_mislabel.py"


def _load_verifier():
    spec = importlib.util.spec_from_file_location(
        "verify_neon_be1_magnetek_mislabel", VERIFIER_PATH
    )
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_sql_files_pass_static_safety_lossless_journal_and_idempotency_audit() -> None:
    mod = _load_verifier()
    report = mod.audit_sql_files()
    assert report.ok, f"SQL audit failed: {report.errors}"
    assert len(report.digests) == 2
    assert mod.FORWARD_SQL_PATH.name in report.digests
    assert mod.ROLLBACK_SQL_PATH.name in report.digests
    assert all(len(digest) == 64 for digest in report.digests.values())


def test_sqlite_torture_simulation_verifies_lossless_bit_for_bit_rollback() -> None:
    mod = _load_verifier()
    report = mod.run_sqlite_simulation()
    assert report.ok, f"SQLite simulation failed: {report.errors}"
    passed_names = {c["name"] for c in report.checks if c["passed"]}
    assert {
        "sim.forward_pass_counts",
        "sim.preexisting_metadata_preserved_on_apply",
        "sim.already_correct_private_and_collision_untouched",
        "sim.forward_idempotent_zero_updates",
        "sim.rollback_pass_counts",
        "sim.full_table_bit_for_bit_lossless_rollback",
        "sim.rollback_idempotent_zero_updates",
    }.issubset(passed_names)


def test_cli_default_is_offline_audit_and_emits_valid_json(
    capsys: pytest.CaptureFixture[str],
) -> None:
    mod = _load_verifier()
    rc = mod.main(["--offline-audit", "--json"])
    assert rc == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["sql_audit"]["ok"] is True
    assert payload["sqlite_simulation"]["ok"] is True
    assert "postgres_operation" not in payload


def test_cli_enforces_safety_latches_and_target_env_requirements() -> None:
    mod = _load_verifier()
    assert mod.DEFAULT_BATCH_SIZE == 50

    bad_invocations = [
        # Missing --i-understand-live-mutation
        [
            "--apply",
            "--target-env",
            "disposable-test",
            "--database-url",
            "postgresql://127.0.0.1:5432/testdb",
        ],
        [
            "--rollback",
            "--target-env",
            "disposable-test",
            "--database-url",
            "postgresql://127.0.0.1:5432/testdb",
        ],
        # Missing --database-url
        ["--dry-run", "--target-env", "disposable-test"],
        ["--inspect", "--target-env", "disposable-test"],
        ["--rollback-dry-run", "--target-env", "disposable-test"],
        # Missing --target-env
        ["--dry-run", "--database-url", "postgresql://127.0.0.1:5432/testdb"],
        # Production target-env is not permitted at all
        [
            "--dry-run",
            "--target-env",
            "prod",
            "--database-url",
            "postgresql://ep-polished-hall.neon.tech/neondb",
        ],
        # Staging requires --expected-host
        [
            "--dry-run",
            "--target-env",
            "staging",
            "--database-url",
            "postgresql://ep-polished-hall.neon.tech/neondb",
        ],
        # Staging --apply requires --backup-file
        [
            "--apply",
            "--i-understand-live-mutation",
            "--target-env",
            "staging",
            "--expected-host",
            "ep-polished-hall.neon.tech",
            "--database-url",
            "postgresql://ep-polished-hall.neon.tech/neondb",
        ],
        # Invalid batch sizes
        ["--offline-audit", "--batch-size", "0"],
        ["--offline-audit", "--batch-size", "-5"],
        ["--offline-audit", "--batch-size", "501"],
    ]
    for argv in bad_invocations:
        with pytest.raises(SystemExit) as exc:
            mod.main(argv)
        assert exc.value.code == 2, f"Expected exit code 2 for {argv}"


def test_target_url_guard_blocks_production_mismatch_and_remote_disposable() -> None:
    mod = _load_verifier()

    # Rejects production denylist host under any target_env
    with pytest.raises(mod.TargetVerificationError, match="production denylist"):
        mod.validate_target_url_pre_connect(
            "postgresql://u:p@ep-purple-hall-1234.us-east-1.aws.neon.tech/neondb",
            mod.TargetSpec(
                target_env="staging",
                expected_host="ep-purple-hall-1234.us-east-1.aws.neon.tech",
            ),
        )

    # Rejects host mismatch on staging
    with pytest.raises(mod.TargetVerificationError, match="target host mismatch"):
        mod.validate_target_url_pre_connect(
            "postgresql://u:p@ep-other-host.us-east-1.aws.neon.tech/neondb",
            mod.TargetSpec(
                target_env="staging",
                expected_host="ep-polished-hall-ahcqtcxe-pooler.c-3.us-east-1.aws.neon.tech",
            ),
        )

    # Rejects loopback host on staging
    with pytest.raises(mod.TargetVerificationError, match="loopback"):
        mod.validate_target_url_pre_connect(
            "postgresql://postgres@127.0.0.1:5432/neondb",
            mod.TargetSpec(target_env="staging", expected_host="127.0.0.1"),
        )

    # Rejects remote host on disposable-test
    with pytest.raises(mod.TargetVerificationError, match="loopback"):
        mod.validate_target_url_pre_connect(
            "postgresql://u:p@ep-polished-hall-ahcqtcxe-pooler.c-3.us-east-1.aws.neon.tech/neondb",
            mod.TargetSpec(target_env="disposable-test"),
        )

    # Accepts exact staging match & loopback disposable-test
    assert (
        mod.validate_target_url_pre_connect(
            "postgresql://u:p@ep-polished-hall-ahcqtcxe-pooler.c-3.us-east-1.aws.neon.tech/neondb?sslmode=require",
            mod.TargetSpec(
                target_env="staging",
                expected_host="ep-polished-hall-ahcqtcxe-pooler.c-3.us-east-1.aws.neon.tech",
            ),
        )
        == "ep-polished-hall-ahcqtcxe-pooler.c-3.us-east-1.aws.neon.tech"
    )
    assert (
        mod.validate_target_url_pre_connect(
            "postgresql://postgres@127.0.0.1:5432/testdb",
            mod.TargetSpec(target_env="disposable-test", expected_host="127.0.0.1"),
        )
        == "127.0.0.1"
    )


def test_iter_batches_and_small_tables_sql_extraction() -> None:
    mod = _load_verifier()
    assert list(mod._iter_batches([1, 2, 3, 4, 5], 2)) == [[1, 2], [3, 4], [5]]
    assert list(mod._iter_batches([], 50)) == []

    fwd_small = mod._extract_small_tables_sql(mod.FORWARD_SQL_PATH.read_text(encoding="utf-8"))
    rb_small = mod._extract_small_tables_sql(mod.ROLLBACK_SQL_PATH.read_text(encoding="utf-8"))
    for snippet in (fwd_small, rb_small):
        assert "UPDATE oem_pack_manifests" in snippet
        assert "UPDATE fault_codes" in snippet
        assert "UPDATE knowledge_entries" not in snippet


def test_backup_exclusive_write_and_integrity_verification_offline(tmp_path: Path) -> None:
    mod = _load_verifier()
    target_info = {
        "url_host": "ep-polished-hall-ahcqtcxe-pooler.c-3.us-east-1.aws.neon.tech",
        "database": "neondb",
        "neon_project_id": "divine-heart-77277150",
        "neon_branch_id": "br-small-term-ahtkz61d",
    }
    rows = {tbl: [] for tbl in mod.REQUIRED_TABLES}
    rows["fault_codes"] = [{"id": "fc-1", "code": "BE1", "manufacturer": "AutomationDirect"}]
    valid_payload = {
        "schema": "factorylm.be1-relabel-backup/1",
        "migration_tag": mod.MIGRATION_TAG,
        "capture_state": "unapplied",
        "captured_at_utc": "2026-12-25T00:00:00Z",
        "target": target_info,
        "row_counts": {tbl: len(rows[tbl]) for tbl in mod.REQUIRED_TABLES},
        "rows_sha256": mod._sha256_obj(rows),
        "journal_before_images_sha256": None,
        "rows": rows,
    }
    valid_payload["backup_integrity_sha256"] = mod._compute_backup_integrity_sha256(valid_payload)

    bk = tmp_path / "backup_excl.json"
    raw, digest = mod._write_exclusive_json(bk, valid_payload)
    assert bk.is_file()
    assert mod.sha256_file(bk) == digest

    # Refuses to overwrite existing file
    with pytest.raises(mod.TargetVerificationError, match="refusing to overwrite"):
        mod._write_exclusive_json(bk, {"overwrite": True})
    assert bk.read_bytes() == raw

    # Valid unapplied backup passes integrity check without modifying bytes
    verified = mod.verify_existing_backup_file(bk, target_info=target_info)
    assert verified["status"] == "preserved_existing_verified"
    assert verified["written"] is False
    assert verified["file_sha256"] == digest
    assert verified["backup_integrity_sha256"] == valid_payload["backup_integrity_sha256"]

    # Corrupt JSON fails closed
    corrupt = tmp_path / "corrupt.json"
    corrupt.write_text("{not-json", encoding="utf-8")
    with pytest.raises(mod.TargetVerificationError, match="unreadable or corrupt JSON"):
        mod.verify_existing_backup_file(corrupt, target_info=target_info)

    # Missing backup_integrity_sha256 fails closed
    no_manifest = tmp_path / "no_manifest.json"
    doc_no_manifest = json.loads(raw.decode("utf-8"))
    doc_no_manifest.pop("backup_integrity_sha256")
    no_manifest.write_text(json.dumps(doc_no_manifest), encoding="utf-8")
    with pytest.raises(mod.TargetVerificationError, match="backup_integrity_sha256"):
        mod.verify_existing_backup_file(no_manifest, target_info=target_info)

    # Tampered row payload fails rows_sha256 check
    tampered = tmp_path / "tampered.json"
    bad_rows = json.loads(raw.decode("utf-8"))
    bad_rows["rows"]["fault_codes"][0]["manufacturer"] = "Tampered"
    tampered.write_text(json.dumps(bad_rows), encoding="utf-8")
    with pytest.raises(mod.TargetVerificationError, match="backup integrity failure"):
        mod.verify_existing_backup_file(tampered, target_info=target_info)

    # Valid partial_resume backup requires full 5-table non-empty journal + journal digest + manifest digest
    journal_map = {tbl: {} for tbl in mod.REQUIRED_TABLES}
    journal_map["fault_codes"]["fc-1"] = {
        "manufacturer": "AutomationDirect",
        "equipment_model": "drives g vg 4 manual",
    }
    valid_partial = json.loads(raw.decode("utf-8"))
    valid_partial["capture_state"] = "partial_resume"
    valid_partial["active_journal_before_images"] = journal_map
    valid_partial["journal_before_images_sha256"] = mod._sha256_obj(journal_map)
    valid_partial["backup_integrity_sha256"] = mod._compute_backup_integrity_sha256(valid_partial)
    partial_ok = tmp_path / "partial_ok.json"
    partial_ok.write_text(json.dumps(valid_partial), encoding="utf-8")
    verified_partial = mod.verify_existing_backup_file(
        partial_ok, target_info=target_info, live_journal=journal_map
    )
    assert verified_partial["capture_state"] == "partial_resume"
    assert (
        verified_partial["journal_before_images_sha256"]
        == valid_partial["journal_before_images_sha256"]
    )

    # partial_resume MISSING active_journal_before_images fails closed
    partial_missing_j = tmp_path / "partial_missing_journal.json"
    d_missing = dict(valid_partial)
    d_missing.pop("active_journal_before_images")
    partial_missing_j.write_text(json.dumps(d_missing), encoding="utf-8")
    with pytest.raises(
        mod.TargetVerificationError, match="missing required active_journal_before_images"
    ):
        mod.verify_existing_backup_file(partial_missing_j, target_info=target_info)

    # partial_resume with EMPTY active_journal_before_images fails closed (even with recomputed digests)
    partial_empty_j = tmp_path / "partial_empty_journal.json"
    empty_j = {tbl: {} for tbl in mod.REQUIRED_TABLES}
    d_empty = dict(valid_partial)
    d_empty["active_journal_before_images"] = empty_j
    d_empty["journal_before_images_sha256"] = mod._sha256_obj(empty_j)
    d_empty["backup_integrity_sha256"] = mod._compute_backup_integrity_sha256(d_empty)
    partial_empty_j.write_text(json.dumps(d_empty), encoding="utf-8")
    with pytest.raises(mod.TargetVerificationError, match="zero active journal before-images"):
        mod.verify_existing_backup_file(partial_empty_j, target_info=target_info)

    # partial_resume MISSING journal_before_images_sha256 fails closed
    partial_missing_sha = tmp_path / "partial_missing_jsha.json"
    d_missing_sha = dict(valid_partial)
    d_missing_sha["journal_before_images_sha256"] = None
    partial_missing_sha.write_text(json.dumps(d_missing_sha), encoding="utf-8")
    with pytest.raises(
        mod.TargetVerificationError, match="missing valid journal_before_images_sha256"
    ):
        mod.verify_existing_backup_file(partial_missing_sha, target_info=target_info)

    # partial_resume TAMPERED journal fails journal_before_images_sha256 check
    partial_tampered_j = tmp_path / "partial_tampered.json"
    d_tampered = json.loads(json.dumps(valid_partial))
    d_tampered["active_journal_before_images"]["fault_codes"]["fc-1"]["manufacturer"] = "FORGED"
    partial_tampered_j.write_text(json.dumps(d_tampered), encoding="utf-8")
    with pytest.raises(mod.TargetVerificationError, match="journal_before_images_sha256"):
        mod.verify_existing_backup_file(partial_tampered_j, target_info=target_info)

    # partial_resume forged with recomputed digests still fails live_journal cross-check
    d_forged = json.loads(json.dumps(d_tampered))
    d_forged["journal_before_images_sha256"] = mod._sha256_obj(
        d_forged["active_journal_before_images"]
    )
    d_forged["backup_integrity_sha256"] = mod._compute_backup_integrity_sha256(d_forged)
    partial_forged = tmp_path / "partial_forged.json"
    partial_forged.write_text(json.dumps(d_forged), encoding="utf-8")
    with pytest.raises(mod.TargetVerificationError, match="partial_resume backup journal mismatch"):
        mod.verify_existing_backup_file(
            partial_forged, target_info=target_info, live_journal=journal_map
        )

    # Downgrade attack (rewriting partial_resume -> unapplied and stripping journal) fails backup_integrity_sha256
    downgraded = tmp_path / "partial_downgraded.json"
    d_down = json.loads(json.dumps(valid_partial))
    d_down["capture_state"] = "unapplied"
    d_down.pop("active_journal_before_images")
    d_down["journal_before_images_sha256"] = None
    downgraded.write_text(json.dumps(d_down), encoding="utf-8")
    with pytest.raises(mod.TargetVerificationError, match="backup_integrity_sha256"):
        mod.verify_existing_backup_file(downgraded, target_info=target_info)

    # Wrong target project fails closed
    wrong_proj = dict(target_info, neon_project_id="other-project")
    with pytest.raises(mod.TargetVerificationError, match="backup target mismatch"):
        mod.verify_existing_backup_file(bk, target_info=wrong_proj)
