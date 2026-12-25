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


def test_cli_validates_batch_size_bounds() -> None:
    mod = _load_verifier()
    assert mod.DEFAULT_BATCH_SIZE == 50
    for bad in ("0", "-5", "501"):
        with pytest.raises(SystemExit) as exc:
            mod.main(["--offline-audit", "--batch-size", bad])
        assert exc.value.code == 2


def test_iter_batches_and_small_tables_sql_extraction() -> None:
    mod = _load_verifier()
    assert list(mod._iter_batches([1, 2, 3, 4, 5], 2)) == [[1, 2], [3, 4], [5]]
    assert list(mod._iter_batches([], 100)) == []

    fwd_small = mod._extract_small_tables_sql(mod.FORWARD_SQL_PATH.read_text(encoding="utf-8"))
    rb_small = mod._extract_small_tables_sql(mod.ROLLBACK_SQL_PATH.read_text(encoding="utf-8"))
    for snippet in (fwd_small, rb_small):
        assert "UPDATE oem_pack_manifests" in snippet
        assert "UPDATE fault_codes" in snippet
        assert "UPDATE knowledge_entries" not in snippet


def test_postgres_dry_run_batches_kb_updates_and_always_rolls_back() -> None:
    mod = _load_verifier()
    kb_ids = [f"ke-{i}" for i in range(5)]

    class FakeCursor:
        def __init__(self, state: dict[str, object]) -> None:
            self._state = state
            self._rows: list[tuple[object, ...]] = []
            self.rowcount = 0

        def __enter__(self) -> FakeCursor:
            return self

        def __exit__(self, *args: object) -> None:
            return None

        def execute(self, sql: str, params: tuple[object, ...] | None = None) -> None:
            norm = " ".join(sql.split())
            self.rowcount = 0
            if "SELECT to_regclass" in norm:
                self._rows = [(True,)]
            elif "FROM oem_pack_manifests" in norm or "FROM oem_pack_items" in norm:
                self._rows = []
            elif "FROM oem_concept_mappings" in norm:
                self._rows = []
            elif "FROM fault_codes" in norm and "upper(code) = 'BE1'" in norm:
                mfr, model = (
                    ("Magnetek", "IMPULSE G+/VG+ Series 4")
                    if self._state["small_applied"]
                    else ("AutomationDirect", "drives g vg 4 manual")
                )
                self._rows = [("BE1", mfr, model, 354)]
            elif "FROM fault_codes" in norm:
                mfr, model = (
                    ("Magnetek", "IMPULSE G+/VG+ Series 4")
                    if self._state["small_applied"]
                    else ("AutomationDirect", "drives g vg 4 manual")
                )
                self._rows = [(mfr, model, 30)]
            elif "GROUP BY 1, 2 ORDER BY 1, 2" in norm and "model_number" in norm:
                relabeled = len(self._state["kb_relabeled"])
                remaining = len(kb_ids) - relabeled
                rows: list[tuple[object, ...]] = []
                if remaining:
                    rows.append(("AutomationDirect", "drives g vg 4 manual", remaining))
                if relabeled:
                    rows.append(("Magnetek", "IMPULSE G+/VG+ Series 4", relabeled))
                self._rows = rows
            elif (
                "SELECT ke.id" in norm
                and "ke.is_private = false" in norm
                and "relabel_migration', '') <>" in norm
            ):
                self._rows = [(i,) for i in kb_ids if i not in self._state["kb_relabeled"]]
            elif (
                "SELECT ke.id" in norm
                and "ke.is_private = false" in norm
                and "relabel_migration', '') =" in norm
            ):
                self._rows = [(i,) for i in kb_ids if i in self._state["kb_relabeled"]]
            elif "UPDATE knowledge_entries ke SET manufacturer = %s" in norm:
                assert params is not None
                batch = list(params[4])
                assert len(batch) <= 2
                self._state["forward_batch_sizes"].append(len(batch))
                for row_id in batch:
                    self._state["kb_relabeled"].add(row_id)
                self.rowcount = len(batch)
            elif "UPDATE knowledge_entries ke SET manufacturer = coalesce" in norm:
                assert params is not None
                batch = list(params[2])
                assert len(batch) <= 2
                self._state["rollback_batch_sizes"].append(len(batch))
                for row_id in batch:
                    self._state["kb_relabeled"].discard(row_id)
                self.rowcount = len(batch)
            elif "small tables updated" in norm:
                self._state["small_applied"] = True
            elif "small tables reverted" in norm:
                self._state["small_applied"] = False

        def fetchone(self) -> tuple[object, ...]:
            return self._rows[0]

        def fetchall(self) -> list[tuple[object, ...]]:
            return list(self._rows)

    class FakeConn:
        def __init__(self, state: dict[str, object]) -> None:
            self.autocommit = True
            self._state = state
            self.commits = 0
            self.rollbacks = 0

        def __enter__(self) -> FakeConn:
            return self

        def __exit__(self, *args: object) -> None:
            return None

        def cursor(self) -> FakeCursor:
            return FakeCursor(self._state)

        def commit(self) -> None:
            self.commits += 1

        def rollback(self) -> None:
            self.rollbacks += 1

    state: dict[str, object] = {
        "small_applied": False,
        "kb_relabeled": set(),
        "forward_batch_sizes": [],
        "rollback_batch_sizes": [],
    }
    conns: list[FakeConn] = []

    def fake_connect(_url: str) -> FakeConn:
        conn = FakeConn(state)
        conns.append(conn)
        return conn

    res = mod.run_postgres_verification(
        "postgres://example.invalid/stg",
        apply=False,
        batch_size=2,
        connect_fn=fake_connect,
    )
    assert res["mode"] == "dry_run_rolled_back"
    assert res["committed"] is False
    assert res["forward_idempotent"] is True
    assert res["rollback_matches_pre"] is True
    assert res["kb_batches"]["forward_pass_1"]["batches_run"] == 3
    assert res["kb_batches"]["forward_pass_1"]["rows_updated"] == 5
    assert res["kb_batches"]["forward_pass_2_idempotency"]["batches_run"] == 0
    assert res["kb_batches"]["forward_pass_2_idempotency"]["rows_updated"] == 0
    assert res["kb_batches"]["rollback_verification"]["batches_run"] == 3
    assert res["kb_batches"]["rollback_verification"]["rows_updated"] == 5
    assert state["forward_batch_sizes"] == [2, 2, 1]
    assert state["rollback_batch_sizes"] == [2, 2, 1]
    assert len(conns) == 1
    assert conns[0].commits == 0
    assert conns[0].rollbacks == 1
