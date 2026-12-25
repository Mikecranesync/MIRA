"""Unit & offline behavioral tests for the audited Neon BE1 Magnetek migration pack.

Zero live DB connections: exercises the static SQL audit, in-memory SQLite
simulation (forward + idempotency + unique collision guard + collateral immunity
+ lossless rollback + rollback idempotency), and dry-run-first CLI safety latches.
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


def test_sql_files_pass_static_safety_and_idempotency_audit() -> None:
    mod = _load_verifier()
    report = mod.audit_sql_files()
    assert report.ok, f"SQL audit failed: {report.errors}"
    assert len(report.digests) == 2
    assert mod.FORWARD_SQL_PATH.name in report.digests
    assert mod.ROLLBACK_SQL_PATH.name in report.digests
    assert all(len(digest) == 64 for digest in report.digests.values())


def test_sqlite_behavioral_simulation_verifies_be1_idempotency_and_rollback() -> None:
    mod = _load_verifier()
    report = mod.run_sqlite_simulation()
    assert report.ok, f"SQLite simulation failed: {report.errors}"
    passed_names = {c["name"] for c in report.checks if c["passed"]}
    assert {
        "sim.forward_pass_counts",
        "sim.be1_item_relabeled",
        "sim.be1_fault_code_relabeled",
        "sim.unrelated_gs10_untouched",
        "sim.unrelated_flex_untouched",
        "sim.forward_idempotent_zero_updates",
        "sim.rollback_pass_counts",
        "sim.kb_lossless_rollback",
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
    assert "postgres_verification" not in payload


def test_cli_refuses_live_apply_without_explicit_safety_latch() -> None:
    mod = _load_verifier()
    with pytest.raises(SystemExit) as exc:
        mod.main(["--apply", "--database-url", "postgres://example.invalid/db"])
    assert exc.value.code == 2


def test_cli_refuses_dry_run_without_database_url() -> None:
    mod = _load_verifier()
    with pytest.raises(SystemExit) as exc:
        mod.main(["--dry-run"])
    assert exc.value.code == 2
