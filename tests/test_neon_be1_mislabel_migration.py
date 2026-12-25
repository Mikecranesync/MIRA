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
