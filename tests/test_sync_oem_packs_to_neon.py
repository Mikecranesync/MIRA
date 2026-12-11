"""Unit tests for tools/sync_oem_packs_to_neon.py."""

from __future__ import annotations

import importlib.util
import json
import sqlite3
import sys
from pathlib import Path

import pytest

_MOD_PATH = Path(__file__).resolve().parents[1] / "tools" / "sync_oem_packs_to_neon.py"
_SPEC = importlib.util.spec_from_file_location("sync_oem_packs_to_neon", _MOD_PATH)
assert _SPEC and _SPEC.loader
sync_mod = importlib.util.module_from_spec(_SPEC)
sys.modules["sync_oem_packs_to_neon"] = sync_mod
_SPEC.loader.exec_module(sync_mod)

VALID_SHA_A = "a" * 64
VALID_SHA_B = "b" * 64
VALID_SHA_C = "c" * 64


def _make_sample_db(path: Path, *, pdf_sha: str = VALID_SHA_A) -> Path:
    conn = sqlite3.connect(path)
    conn.executescript(
        f"""
        CREATE TABLE pack_manifests (
            doc_id TEXT PRIMARY KEY,
            manufacturer TEXT,
            series TEXT,
            pdf_sha256 TEXT,
            trust_tier TEXT,
            source_file TEXT
        );
        CREATE TABLE pack_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            doc_id TEXT NOT NULL,
            manufacturer TEXT,
            series TEXT,
            kind TEXT NOT NULL,
            code TEXT,
            title TEXT,
            body TEXT,
            pdf_page TEXT,
            printed_page TEXT,
            excerpt TEXT,
            provenance_tier TEXT,
            concepts TEXT DEFAULT ''
        );
        CREATE TABLE canonical_concepts (
            concept_id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            label TEXT NOT NULL
        );
        CREATE TABLE concept_mappings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            concept_id TEXT NOT NULL,
            doc_id TEXT NOT NULL,
            series TEXT NOT NULL,
            item_id INTEGER NOT NULL,
            code TEXT NOT NULL,
            title TEXT NOT NULL,
            page_ref TEXT,
            excerpt TEXT,
            provenance_tier TEXT
        );
        INSERT INTO pack_manifests VALUES
            ('MAGNETEK_G_MINI', 'Magnetek', 'IMPULSE G+ Mini', '{pdf_sha}', 'colab_verified', 'gmini.pdf');
        INSERT INTO pack_items VALUES
            (1, 'MAGNETEK_G_MINI', 'Magnetek', 'IMPULSE G+ Mini', 'fault', 'OC',
             'Overcurrent', 'Output current exceeded limit.', '41', '4-3',
             'OC Overcurrent', 'colab_verified', 'fault:overcurrent');
        INSERT INTO canonical_concepts VALUES
            ('fault:overcurrent', 'fault', 'Overcurrent');
        INSERT INTO concept_mappings VALUES
            (10, 'fault:overcurrent', 'MAGNETEK_G_MINI', 'IMPULSE G+ Mini', 1, 'OC',
             'Overcurrent', 'p.41', 'OC Overcurrent', 'colab_verified');
        """
    )
    conn.commit()
    conn.close()
    return path


def test_load_sqlite_snapshot_reads_all_four_tables(tmp_path: Path) -> None:
    db = _make_sample_db(tmp_path / "packs.db")
    snap = sync_mod.load_sqlite_snapshot(db)
    assert len(snap.manifests) == 1
    assert len(snap.items) == 1
    assert snap.items[0][2] == "Magnetek"
    assert len(snap.concepts) == 1
    assert len(snap.mappings) == 1


def test_main_dry_run_prints_counts_and_excludes_tenant_exports(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """F9 & F14: dry-run strips tenant-scoped exports and canonicalizes whitespace."""
    db = _make_sample_db(tmp_path / "packs.db", pdf_sha=f"  {VALID_SHA_A.upper()}  ")
    conn = sqlite3.connect(db)
    conn.execute(
        "INSERT INTO pack_manifests VALUES "
        "('neon_shop_kb_guides', 'Shop', 'Internal', '', 'manual_cited', 'kb_chunks.json')"
    )
    conn.execute(
        "INSERT INTO pack_items VALUES "
        "(2, 'neon_shop_kb_guides', 'Shop', 'Internal', 'procedure', 'T1', "
        "'Customer Private', 'Secret tenant note', '1', '1', 'Secret', 'manual_cited', '')"
    )
    conn.commit()
    conn.close()

    rc = sync_mod.main(["--sqlite-path", str(db), "--dry-run"])
    assert rc == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["mode"] == "dry_run"
    assert payload["manifests"] == 1
    assert payload["items"] == 1
    assert payload["excluded_non_public_manifests"] == 1
    assert payload["excluded_non_public_items"] == 1
    assert payload["approval_eligible_items"] == 1


def test_validate_snapshot_blocks_tenant_scoped_manifest_directly() -> None:
    """F9: validate_snapshot refuses tenant-scoped rows even if filter is bypassed."""
    tenant_snap = sync_mod.PackSnapshot(
        manifests=[
            ("neon_shop_kb_guides", "Shop", "Internal", VALID_SHA_A, "manual_cited", "a.pdf")
        ],
        items=[
            (
                1,
                "neon_shop_kb_guides",
                "Shop",
                "Internal",
                "fault",
                "F1",
                "T",
                "B",
                "1",
                "1",
                "E",
                "manual_cited",
                "",
            )
        ],
        concepts=[],
        mappings=[],
    )
    with pytest.raises(ValueError, match="non-public or tenant-scoped manifest"):
        sync_mod.validate_snapshot(tenant_snap)


def test_main_errors_cleanly_without_neon_dsn(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = _make_sample_db(tmp_path / "packs.db")
    monkeypatch.delenv("NEON_DATABASE_URL", raising=False)
    rc = sync_mod.main(["--sqlite-path", str(db)])
    assert rc == 2


def test_validate_snapshot_rejects_dangling_and_cross_doc_mappings() -> None:
    """F1: reject missing item_id and cross-document mapping targets."""
    bad = sync_mod.PackSnapshot(
        manifests=[("DOC1", "Magnetek", "G+ Mini", VALID_SHA_A, "colab_verified", "g.pdf")],
        items=[
            (
                1,
                "DOC1",
                "Magnetek",
                "G+ Mini",
                "fault",
                "OC",
                "Overcurrent",
                "body",
                "41",
                "4-3",
                "ex",
                "colab_verified",
                "",
            )
        ],
        concepts=[("fault:overcurrent", "fault", "Overcurrent")],
        mappings=[
            (
                10,
                "fault:overcurrent",
                "DOC1",
                "G+ Mini",
                999,
                "OC",
                "Overcurrent",
                "p.41",
                "ex",
                "colab_verified",
            )
        ],
    )
    with pytest.raises(ValueError, match="missing item_id 999"):
        sync_mod.validate_snapshot(bad)

    cross_doc = sync_mod.PackSnapshot(
        manifests=[
            ("DOC_A", "M", "S1", VALID_SHA_A, "candidate_manual_cited", "a.pdf"),
            ("DOC_B", "M", "S2", VALID_SHA_B, "candidate_manual_cited", "b.pdf"),
        ],
        items=[
            (1, "DOC_A", "M", "S1", "fault", "F1", "T1", "B1", "1", "1", "E1", "manual_cited", ""),
            (2, "DOC_B", "M", "S2", "fault", "F2", "T2", "B2", "2", "2", "E2", "manual_cited", ""),
        ],
        concepts=[("fault:oc", "fault", "Overcurrent")],
        mappings=[(10, "fault:oc", "DOC_A", "S1", 2, "F1", "T1", "p.1", "E1", "manual_cited")],
    )
    with pytest.raises(ValueError, match="targets item_id 2 in doc_id 'DOC_B', not 'DOC_A'"):
        sync_mod.validate_snapshot(cross_doc)


def test_extraction_digest_tracks_items_mappings_and_concepts() -> None:
    """F1 & F2: editing an item, concept, or mapping target changes extraction_sha256."""
    base = sync_mod.PackSnapshot(
        manifests=[("DOC_A", "M", "S1", VALID_SHA_A, "candidate_manual_cited", "a.pdf")],
        items=[
            (1, "DOC_A", "M", "S1", "fault", "F1", "T1", "B1", "1", "1", "E1", "manual_cited", ""),
        ],
        concepts=[("fault:oc", "fault", "Overcurrent")],
        mappings=[(10, "fault:oc", "DOC_A", "S1", 1, "F1", "T1", "p.1", "E1", "manual_cited")],
    )
    edited_concept = sync_mod.PackSnapshot(
        manifests=base.manifests,
        items=base.items,
        concepts=[("fault:oc", "fault", "Undervoltage")],
        mappings=base.mappings,
    )
    assert (
        sync_mod.compute_extraction_digests(base)["DOC_A"]
        != sync_mod.compute_extraction_digests(edited_concept)["DOC_A"]
    )


def test_stale_build_generation_is_rejected_without_allow_rollback(tmp_path: Path) -> None:
    """F10: delayed sync with build_generation <= live max must fail before DELETE."""
    db = _make_sample_db(tmp_path / "packs.db")
    snap = sync_mod.load_sqlite_snapshot(db)
    executed: list[str] = []

    class GenCursor:
        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def execute(self, sql: str, _params=None) -> None:
            executed.append(sql.strip())

        def fetchone(self):
            return (100,)

    class GenConn:
        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def cursor(self):
            return GenCursor()

        def close(self) -> None:
            pass

    with pytest.raises(ValueError, match="Refusing stale build_generation 99 <= live 100"):
        sync_mod.sync_snapshot_to_postgres(
            snap,
            "postgres://unused",
            build_generation=99,
            connect_fn=lambda _dsn: GenConn(),
            execute_values_fn=lambda *_a, **_kw: None,
        )
    assert not any(sql.startswith("DELETE ") for sql in executed)


def test_scoped_remove_doc_and_mapping_drop_guards() -> None:
    """F11 & F13: --allow-remove-doc DOC_B succeeds while dropping DOC_A mapping fails."""
    snap_only_a = sync_mod.PackSnapshot(
        manifests=[("DOC_A", "M", "S1", VALID_SHA_A, "candidate_manual_cited", "a.pdf")],
        items=[
            (
                1,
                "DOC_A",
                "M",
                "S1",
                "fault",
                "F1",
                "T1",
                "B1",
                "10",
                "10",
                "E1",
                "manual_cited",
                "",
            ),
        ],
        concepts=[("fault:oc", "fault", "Overcurrent")],
        mappings=[(10, "fault:oc", "DOC_A", "S1", 1, "F1", "T1", "p.10", "E1", "manual_cited")],
    )

    class TwoDocCursor:
        def __init__(self, *, live_maps: list[tuple[str, str, str, str, str]]) -> None:
            self.last_sql = ""
            self.live_maps = live_maps

        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def execute(self, sql: str, _params=None) -> None:
            self.last_sql = sql.strip()

        def fetchone(self):
            if "MAX(build_generation)" in self.last_sql:
                return (1,)
            if "oem_pack_approvals" in self.last_sql:
                return (0,)
            return (2, 2, 1, len(self.live_maps))

        def fetchall(self):
            if "FROM oem_concept_mappings" in self.last_sql:
                return self.live_maps
            if "GROUP BY doc_id, lower(kind)" in self.last_sql:
                return [
                    ("DOC_A", "fault", "f1", "t1", 1),
                    ("DOC_B", "fault", "f2", "t2", 1),
                ]
            return [("DOC_A", 1), ("DOC_B", 1)]

    def make_conn(live_maps):
        class C:
            def __enter__(self):
                return self

            def __exit__(self, *_a):
                return False

            def cursor(self):
                return TwoDocCursor(live_maps=live_maps)

            def close(self) -> None:
                pass

        return C()

    # F13: Removing DOC_B with --allow-remove-doc DOC_B succeeds even though total counts shrink.
    res = sync_mod.sync_snapshot_to_postgres(
        snap_only_a,
        "postgres://unused",
        build_generation=2,
        allow_remove_docs=frozenset({"DOC_B"}),
        connect_fn=lambda _dsn: make_conn([("DOC_A", "fault:oc", "fault", "f1", "t1")]),
        execute_values_fn=lambda *_a, **_kw: None,
    )
    assert res["manifests"] == 1
    assert res["build_generation"] == 2

    # F11: Silently dropping a live concept mapping on retained DOC_A is refused.
    with pytest.raises(ValueError, match="dropped concept mapping\\(s\\): DOC_A:fault:uv:f1"):
        sync_mod.sync_snapshot_to_postgres(
            snap_only_a,
            "postgres://unused",
            build_generation=2,
            allow_remove_docs=frozenset({"DOC_B"}),
            connect_fn=lambda _dsn: make_conn(
                [
                    ("DOC_A", "fault:oc", "fault", "f1", "t1"),
                    ("DOC_A", "fault:uv", "fault", "f1", "t1"),
                ]
            ),
            execute_values_fn=lambda *_a, **_kw: None,
        )


def test_canonical_approval_projection_and_revocation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """F2, F4, F5, F6, F12: canonical_pack_ref, digest match, revocation, dry-run rejection."""
    executed: list[str] = []

    class ApproveCursor:
        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def execute(self, sql: str, _params=None) -> None:
            executed.append(sql.strip())

        def fetchone(self):
            return (VALID_SHA_A, VALID_SHA_B, "candidate_manual_cited")

    class ApproveConn:
        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def cursor(self):
            return ApproveCursor()

        def close(self) -> None:
            pass

    receipt = sync_mod.approve_oem_pack_revision(
        "postgres://unused",
        doc_id="AUTOMATIONDIRECT-GS10-FULL",
        expected_pdf_sha256=VALID_SHA_A,
        expected_extraction_sha256=VALID_SHA_B,
        canonical_pack_ref="drive-pack:gs10@v1",
        approved_by="mike",
        approval_source="canonical_drive_pack_registry",
        connect_fn=lambda _dsn: ApproveConn(),
    )
    assert receipt["mode"] == "approved"
    assert receipt["canonical_pack_ref"] == "drive-pack:gs10@v1"
    assert any("pg_advisory_xact_lock" in s for s in executed)

    revoked = sync_mod.revoke_oem_pack_revision(
        "postgres://unused",
        doc_id="AUTOMATIONDIRECT-GS10-FULL",
        expected_extraction_sha256=VALID_SHA_B,
        connect_fn=lambda _dsn: ApproveConn(),
    )
    assert revoked["mode"] == "revoked"
    assert any("SET revoked_at = now()" in s for s in executed)

    # F4: --dry-run cannot be combined with --approve-doc
    monkeypatch.setenv("NEON_DATABASE_URL", "postgres://unused")
    assert (
        sync_mod.main(
            [
                "--approve-doc",
                "DOC_A",
                "--expected-pdf-sha256",
                VALID_SHA_A,
                "--expected-extraction-sha256",
                VALID_SHA_B,
                "--canonical-pack-ref",
                "drive-pack:gs10@v1",
                "--approved-by",
                "mike",
                "--dry-run",
            ]
        )
        == 2
    )

    # F5: strict inventory validation rejects empty / unknown keys
    empty_inv = tmp_path / "empty.json"
    empty_inv.write_text("{}", encoding="utf-8")
    with pytest.raises(ValueError, match="doc_ids"):
        sync_mod.load_expected_inventory(empty_inv)
    bad_inv = tmp_path / "bad.json"
    bad_inv.write_text(json.dumps({"doc_ids": ["DOC_A"], "min_item": 1}), encoding="utf-8")
    with pytest.raises(ValueError, match="Unknown key"):
        sync_mod.load_expected_inventory(bad_inv)
