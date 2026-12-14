"""Unit tests for tools/sync_oem_packs_to_neon.py."""

from __future__ import annotations

import importlib.util
import json
import sqlite3
import sys
from dataclasses import replace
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


def _catalog_registry(snapshot, *, scope: str = "public_oem", pack_trust_status: str = "trusted"):
    digests = sync_mod.compute_extraction_digests(snapshot)
    return {
        "manuals": [
            {
                "manual_id": manifest[0].lower(),
                "manual_title": "OEM installation manual",
                "publication": "OEM-111",
                "revision": "B",
                "pdf_sha256": manifest[3],
                "source_url": "https://manuals.example.org/oem-111.pdf",
                "source_classification": ["official", "downloadable_pdf"],
                "pack_id": manifest[0].lower(),
                "pack_version": 1,
                "pack_trust_status": pack_trust_status,
                "oem_catalog": {
                    "doc_id": manifest[0],
                    "visibility": scope,
                    "extraction_sha256": digests[manifest[0]],
                },
            }
            for manifest in snapshot.manifests
        ]
    }


@pytest.mark.parametrize(
    "record",
    ["missing", "tenant", "changed-extraction", "requires-login", "quarantined", "beta", "revoked"],
)
def test_publication_requires_exact_curated_public_oem_record(tmp_path: Path, record: str) -> None:
    snapshot = sync_mod.load_sqlite_snapshot(_make_sample_db(tmp_path / "pack.db"))
    registry = _catalog_registry(snapshot, scope="tenant" if record == "tenant" else "public_oem")
    if record == "missing":
        registry["manuals"].clear()
    elif record == "changed-extraction":
        registry["manuals"][0]["oem_catalog"]["extraction_sha256"] = VALID_SHA_C
    elif record == "requires-login":
        registry["manuals"][0]["source_classification"].append("requires_login")
    elif record in ("quarantined", "beta"):
        registry["manuals"][0]["pack_trust_status"] = record
    elif record == "revoked":
        registry["manuals"][0]["approval"] = {
            "approved_by": "mike@factorylm.com",
            "approved_at": "2026-12-12T02:00:00+00:00",
            "revoked_at": "2026-12-13T19:30:00+00:00",
        }

    filtered, _ = sync_mod.filter_public_oem_snapshot(snapshot, registry=registry)
    assert not (filtered.manifests or filtered.items or filtered.mappings or filtered.concepts)
    with pytest.raises(ValueError, match="verified public OEM"):
        sync_mod.sync_snapshot_to_postgres(
            replace(snapshot, build_generation=7),
            "postgres://unused",
            registry=registry,
            connect_fn=lambda _dsn: pytest.fail("must refuse before opening Postgres"),
            execute_values_fn=lambda *_a, **_kw: pytest.fail("must not publish"),
        )


def test_load_sqlite_snapshot_reads_all_four_tables(tmp_path: Path) -> None:
    db = _make_sample_db(tmp_path / "packs.db")
    snap = sync_mod.load_sqlite_snapshot(db)
    assert len(snap.manifests) == 1
    assert len(snap.items) == 1
    assert snap.items[0][2] == "Magnetek"
    assert len(snap.concepts) == 1
    assert len(snap.mappings) == 1


def test_main_dry_run_prints_counts_and_excludes_tenant_exports(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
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

    registry = _catalog_registry(sync_mod.load_sqlite_snapshot(db))
    # Even a curated-looking record cannot allow a known tenant export.
    monkeypatch.setattr(sync_mod, "_load_canonical_registry", lambda: registry)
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
    db = _set_build_generation(_make_sample_db(tmp_path / "packs.db"), "1")
    monkeypatch.delenv("NEON_DATABASE_URL", raising=False)
    registry = _catalog_registry(sync_mod.load_sqlite_snapshot(db))
    monkeypatch.setattr(sync_mod, "_load_canonical_registry", lambda: registry)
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


def _set_build_generation(path: Path, *values: str) -> Path:
    with sqlite3.connect(path) as conn:
        conn.execute("CREATE TABLE pack_metadata (key TEXT, value TEXT)")
        conn.executemany(
            "INSERT INTO pack_metadata VALUES ('build_generation', ?)", [(v,) for v in values]
        )
    return path


class _GenerationStore:
    def __init__(self) -> None:
        self.manifests = []
        self.query = ""
        self.replacements = 0

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def cursor(self):
        return self

    def close(self) -> None:
        pass

    def execute(self, sql: str, _params=None) -> None:
        self.query = sql.strip()
        if self.query == "DELETE FROM oem_pack_manifests":
            self.replacements += 1
            self.manifests = []

    def fetchone(self):
        if "MAX(build_generation)" in self.query:
            return (max((row[5] for row in self.manifests), default=0),)
        if (
            "FROM oem_pack_approvals" not in self.query
            and "COUNT(*) FROM oem_pack_manifests" in self.query
        ):
            size = len(self.manifests)
            return (size, size, size, size)
        return (0,)

    def execute_values(self, _cur, sql: str, rows, **_kwargs) -> None:
        if "INSERT INTO oem_pack_manifests" in sql:
            self.manifests = rows


def test_f10_legacy_pack_is_inventory_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    db = _make_sample_db(tmp_path / "legacy.db")
    registry = _catalog_registry(sync_mod.load_sqlite_snapshot(db))
    monkeypatch.setattr(sync_mod, "_load_canonical_registry", lambda: registry)
    monkeypatch.setenv("NEON_DATABASE_URL", "postgres://unused")
    monkeypatch.setattr(
        sync_mod,
        "sync_snapshot_to_postgres",
        lambda *_a, **_kw: pytest.fail("legacy pack tried to sync"),
    )

    assert sync_mod.main(["--sqlite-path", str(db), "--dry-run"]) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["manifests"] == 1
    assert report["build_generation"] is None

    assert sync_mod.main(["--sqlite-path", str(db)]) == 1
    assert "build_generation metadata" in capsys.readouterr().err


@pytest.mark.parametrize("values", [("0",), ("1.2",), ("9223372036854775808",), ("1", "2")])
def test_f10_invalid_build_generation_metadata_is_rejected(
    tmp_path: Path, values: tuple[str, ...]
) -> None:
    db = _set_build_generation(_make_sample_db(tmp_path / "packs.db"), *values)
    with pytest.raises(ValueError, match="build_generation"):
        sync_mod.load_sqlite_snapshot(db)


def test_f10_user_generation_is_only_a_comparator(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    db = _set_build_generation(_make_sample_db(tmp_path / "packs.db"), "7")
    registry = _catalog_registry(sync_mod.load_sqlite_snapshot(db))
    monkeypatch.setattr(sync_mod, "_load_canonical_registry", lambda: registry)
    monkeypatch.setenv("NEON_DATABASE_URL", "postgres://unused")
    store = _GenerationStore()
    original_sync = sync_mod.sync_snapshot_to_postgres

    def fake_publish(snapshot, dsn, **kwargs):
        kwargs["expected_inventory"] = sync_mod.ExpectedInventory()
        return original_sync(
            snapshot,
            dsn,
            **kwargs,
            connect_fn=lambda _dsn: store,
            execute_values_fn=store.execute_values,
        )

    monkeypatch.setattr(sync_mod, "sync_snapshot_to_postgres", fake_publish)
    args = ["--sqlite-path", str(db), "--allow-shrink", "--build-generation"]
    assert sync_mod.main([*args, "8"]) == 1
    assert "does not match SQLite" in capsys.readouterr().err
    assert store.replacements == 0
    assert sync_mod.main([*args, "7"]) == 0
    assert store.manifests[0][5] == 7


def test_f10_path_replacement_does_not_relabel_snapshot_or_lower_watermark(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    old_db = _set_build_generation(_make_sample_db(tmp_path / "pack.db", pdf_sha=VALID_SHA_A), "1")
    intermediate_db = _set_build_generation(
        _make_sample_db(tmp_path / "intermediate.db", pdf_sha=VALID_SHA_B), "2"
    )
    newest_db = _set_build_generation(
        _make_sample_db(tmp_path / "newest.db", pdf_sha=VALID_SHA_C), "3"
    )
    old_snapshot = sync_mod.load_sqlite_snapshot(old_db)
    intermediate = sync_mod.load_sqlite_snapshot(intermediate_db)
    store = _GenerationStore()
    live_sync = sync_mod.sync_snapshot_to_postgres
    live_load = sync_mod.load_sqlite_snapshot

    def fake_publish(snapshot, dsn, **kwargs):
        kwargs["expected_inventory"] = sync_mod.ExpectedInventory()
        return live_sync(
            snapshot,
            dsn,
            **kwargs,
            connect_fn=lambda _dsn: store,
            execute_values_fn=store.execute_values,
        )

    def replace_after_read(path: Path):
        delayed = live_load(path)
        fake_publish(intermediate, "postgres://unused", allow_shrink=True)
        newest_db.replace(path)
        return delayed

    latest = sync_mod.load_sqlite_snapshot(newest_db)
    registry = {
        "manuals": [
            manual
            for pack in [old_snapshot, intermediate, latest]
            for manual in _catalog_registry(pack)["manuals"]
        ]
    }
    monkeypatch.setattr(sync_mod, "_load_canonical_registry", lambda: registry)
    monkeypatch.setenv("NEON_DATABASE_URL", "postgres://unused")
    monkeypatch.setattr(sync_mod, "sync_snapshot_to_postgres", fake_publish)
    monkeypatch.setattr(sync_mod, "load_sqlite_snapshot", replace_after_read)
    args = ["--sqlite-path", str(old_db), "--allow-shrink"]
    assert sync_mod.main(args) == 1
    assert "Refusing stale build_generation 1 <= live 2" in capsys.readouterr().err
    assert store.replacements == 1
    assert store.manifests[0][3] == VALID_SHA_B

    monkeypatch.setattr(sync_mod, "load_sqlite_snapshot", live_load)
    assert sync_mod.main(args) == 0
    assert store.manifests[0][3] == VALID_SHA_C
    assert store.manifests[0][5] == 3

    receipt = fake_publish(
        old_snapshot, "postgres://unused", allow_shrink=True, allow_rollback=True
    )
    assert receipt["build_generation"] == 1
    assert receipt["publication_high_water"] == 3
    assert store.manifests[0][3] == VALID_SHA_A
    assert (
        store.manifests[0][4]
        == sync_mod.compute_extraction_digests(old_snapshot)["MAGNETEK_G_MINI"]
    )
    assert store.manifests[0][5] == 3

    with pytest.raises(ValueError, match="Refusing stale build_generation 2 <= live 3"):
        fake_publish(intermediate, "postgres://unused", allow_shrink=True)
    assert store.replacements == 3


def test_stale_build_generation_is_rejected_without_allow_rollback(tmp_path: Path) -> None:
    """F10: delayed sync with build_generation <= live max must fail before DELETE."""
    db = _set_build_generation(_make_sample_db(tmp_path / "packs.db"), "99")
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
            registry=_catalog_registry(snap),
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

    snap_only_a = replace(snap_only_a, build_generation=2)

    class TwoDocCursor:
        def __init__(self, *, live_maps: list[tuple[str, ...]]) -> None:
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
        registry=_catalog_registry(snap_only_a),
        allow_remove_docs=frozenset({"DOC_B"}),
        connect_fn=lambda _dsn: make_conn(
            [("DOC_A", "fault:oc", "fault", "f1", "t1", "10", "10", "B1")]
        ),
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
            registry=_catalog_registry(snap_only_a),
            allow_remove_docs=frozenset({"DOC_B"}),
            connect_fn=lambda _dsn: make_conn(
                [
                    ("DOC_A", "fault:oc", "fault", "f1", "t1", "10", "10", "B1"),
                    ("DOC_A", "fault:uv", "fault", "f1", "t1", "10", "10", "B1"),
                ]
            ),
            execute_values_fn=lambda *_a, **_kw: None,
        )


def _approved_registry(*, approved_at="2026-12-12T02:00:00Z", revoked_at=None):
    snapshot = sync_mod.PackSnapshot(
        manifests=[
            (
                "AUTOMATIONDIRECT-GS10-FULL",
                "AutomationDirect",
                "GS10",
                VALID_SHA_A,
                "verified",
                "gs10.pdf",
            )
        ],
        items=[],
        concepts=[],
        mappings=[],
    )
    registry = _catalog_registry(snapshot)
    entry = registry["manuals"][0]
    entry["pack_id"] = "gs10"
    entry["pack_trust_status"] = "rejected" if revoked_at else "trusted"
    entry["oem_catalog"]["extraction_sha256"] = VALID_SHA_B
    entry["approval"] = {
        "approved_by": "mike",
        "approved_at": approved_at,
        "revoked_at": revoked_at,
    }
    return registry


def test_canonical_approval_projection_and_revocation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verify canonical identity and compare the durable decision watermark."""
    executed: list[str] = []
    projected = None

    class ApproveCursor:
        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def execute(self, sql: str, params=None) -> None:
            nonlocal projected
            executed.append(sql.strip())
            if "INSERT INTO oem_pack_approvals" in sql:
                assert (
                    "GREATEST(oem_pack_approvals.approved_at, oem_pack_approvals.revoked_at)" in sql
                )
                assert "< GREATEST(EXCLUDED.approved_at, EXCLUDED.revoked_at)" in sql
                assert params[5] == "canonical_drive_pack_registry:extraction-bound-v1"
                approved_at, revoked_at = params[-2:]
                decision = revoked_at or approved_at
                self.rowcount = int(projected is None or projected < decision)
                if self.rowcount:
                    projected = decision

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

    def approve(registry, *, ref="drive-pack:gs10@v1", by="mike"):
        return sync_mod.approve_oem_pack_revision(
            "postgres://unused",
            doc_id="AUTOMATIONDIRECT-GS10-FULL",
            expected_pdf_sha256=VALID_SHA_A,
            expected_extraction_sha256=VALID_SHA_B,
            canonical_pack_ref=ref,
            approved_by=by,
            approval_source="canonical_drive_pack_registry",
            registry=registry,
            connect_fn=lambda _dsn: ApproveConn(),
        )

    for registry, ref, by in [
        ({"manuals": []}, "drive-pack:gs10@v1", "mike"),
        (_approved_registry(), "drive-pack:wrong@v1", "mike"),
        (_approved_registry(), "drive-pack:gs10@v1", "someone-else"),
        (_approved_registry(revoked_at="2026-12-12T03:00:00Z"), "drive-pack:gs10@v1", "mike"),
    ]:
        with pytest.raises(ValueError, match="canonical"):
            approve(registry, ref=ref, by=by)
    assert not any("INSERT INTO" in sql for sql in executed)

    receipt = approve(_approved_registry())
    assert receipt["mode"] == "approved"
    assert receipt["canonical_pack_ref"] == "drive-pack:gs10@v1"
    assert any("pg_advisory_xact_lock" in s for s in executed)

    revoked = sync_mod.revoke_oem_pack_revision(
        "postgres://unused",
        doc_id="AUTOMATIONDIRECT-GS10-FULL",
        expected_extraction_sha256=VALID_SHA_B,
        registry=_approved_registry(revoked_at="2026-12-12T03:00:00Z"),
        connect_fn=lambda _dsn: ApproveConn(),
    )
    assert revoked["mode"] == "revoked"
    with pytest.raises(ValueError, match="superseded"):
        approve(_approved_registry())
    assert approve(_approved_registry(approved_at="2026-12-12T04:00:00Z"))["mode"] == "approved"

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


def test_expected_inventory_requires_evidence_per_document(tmp_path: Path) -> None:
    snapshot = sync_mod.load_sqlite_snapshot(_make_sample_db(tmp_path / "pack.db"))
    missing = ("DOC_WITHOUT_EVIDENCE", "Magnetek", "Mini", VALID_SHA_B, "verified", "missing.pdf")
    snapshot = replace(snapshot, manifests=[*snapshot.manifests, missing])
    inventory = tmp_path / "inventory.json"
    inventory.write_text(
        json.dumps({"doc_ids": ["MAGNETEK_G_MINI", missing[0]], "min_items": 1}),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="DOC_WITHOUT_EVIDENCE"):
        sync_mod.validate_snapshot(snapshot, sync_mod.load_expected_inventory(inventory))
    inventory.write_text(
        json.dumps(
            {
                "doc_ids": ["MAGNETEK_G_MINI", missing[0]],
                "min_items": 1,
                "min_items_by_doc": {missing[0]: 0},
            }
        ),
        encoding="utf-8",
    )
    sync_mod.validate_snapshot(snapshot, sync_mod.load_expected_inventory(inventory))


@pytest.mark.parametrize("case", ["retained-removal", "lost-association", "unchanged-renumbered"])
def test_retained_evidence_and_mapping_targets_survive_publication(
    tmp_path: Path, case: str
) -> None:
    snapshot = sync_mod.load_sqlite_snapshot(_make_sample_db(tmp_path / "pack.db"))
    original = snapshot.items[0]
    second = (*original[:7], "Distinct OEM passage", "42", "4-4", *original[10:])
    mapping = snapshot.mappings[0]
    renumbered = (2, *original[1:])
    other = (3, *second[1:])
    first_map = (*mapping[:4], 2, *mapping[5:])
    other_map = (11, *mapping[1:4], 3, *mapping[5:])
    incoming = replace(snapshot, items=[renumbered, other], mappings=[first_map, other_map])
    if case == "retained-removal":
        incoming = replace(incoming, items=[renumbered], mappings=[first_map])
    elif case == "lost-association":
        incoming = replace(incoming, mappings=[first_map])

    class Cursor:
        statement = ""

        def execute(self, sql, _params=None):
            self.statement = sql

        def fetchone(self):
            return (1,) if "MAX(build_generation)" in self.statement else (1, 2, 1, 2)

        def fetchall(self):
            if "GROUP BY m.doc_id" in self.statement:
                return [(original[1], 2)]
            if "FROM oem_concept_mappings m" in self.statement:
                keys = []
                for item in [original, second]:
                    row = (item[1], mapping[1], *item[4:7])
                    if "i.pdf_page" in self.statement:
                        row = (*row, item[8], item[9], item[7])
                    keys.append(row)
                return keys
            return [(original[1], *original[4:7], 2)]

    def check() -> None:
        sync_mod._enforce_no_unintended_shrink(
            Cursor(),
            incoming,
            allow_shrink=False,
            allow_remove_docs=frozenset({original[1]})
            if case == "retained-removal"
            else frozenset(),
        )

    if case == "retained-removal":
        with pytest.raises(ValueError, match="reduced item count"):
            check()
    elif case == "lost-association":
        with pytest.raises(ValueError, match="dropped concept mapping"):
            check()
    else:
        check()


def _make_v2_sample_db(path: Path, *, structured_facts: str = '{"trip_pct": 200}') -> Path:
    db = _make_sample_db(path)
    with sqlite3.connect(db) as conn:
        conn.execute("ALTER TABLE pack_items ADD COLUMN structured_facts TEXT DEFAULT '{}'")
        conn.execute("UPDATE pack_items SET structured_facts = ? WHERE id = 1", (structured_facts,))
    return db


def test_v2_structured_facts_load_sanitize_digest_and_sync(tmp_path: Path) -> None:
    """V2 structured_facts sync cleanly, sanitize forbidden prose keys, and bind extraction_sha256."""
    v1_snap = sync_mod.load_sqlite_snapshot(_make_sample_db(tmp_path / "v1.db"))
    v2_empty_snap = sync_mod.load_sqlite_snapshot(
        _make_v2_sample_db(tmp_path / "v2_empty.db", structured_facts="{}")
    )
    # Empty structured_facts preserves exact v1 extraction digest (no approval churn on legacy packs).
    assert (
        sync_mod.compute_extraction_digests(v1_snap)["MAGNETEK_G_MINI"]
        == sync_mod.compute_extraction_digests(v2_empty_snap)["MAGNETEK_G_MINI"]
    )

    raw_facts = json.dumps(
        {
            "fault_class": "overcurrent",
            "trip_pct": 200,
            "body": "forbidden body",
            "excerpt": "forbidden excerpt",
            "verbatim_excerpt": "forbidden verbatim",
            "raw_text": "forbidden raw",
            "prose": "forbidden prose",
            "nested": {"reset_mode": "manual", "verbatimExcerpt": "strip nested"},
            "long_note": "a" * 300,
        }
    )
    v2_db = _set_build_generation(
        _make_v2_sample_db(tmp_path / "v2.db", structured_facts=raw_facts),
        "5",
    )
    v2_snap = sync_mod.load_sqlite_snapshot(v2_db)
    loaded_facts = json.loads(v2_snap.items[0][13])
    assert loaded_facts["fault_class"] == "overcurrent"
    assert loaded_facts["trip_pct"] == 200
    assert loaded_facts["nested"] == {"reset_mode": "manual"}
    assert len(loaded_facts["long_note"]) == sync_mod.MAX_FACTS_STRING_LENGTH
    for forbidden in ("body", "excerpt", "verbatim_excerpt", "raw_text", "prose"):
        assert forbidden not in loaded_facts

    # Non-empty structured_facts MUST bind into extraction_sha256.
    assert (
        sync_mod.compute_extraction_digests(v2_snap)["MAGNETEK_G_MINI"]
        != sync_mod.compute_extraction_digests(v1_snap)["MAGNETEK_G_MINI"]
    )

    # Modifying structured_facts changes extraction_sha256 and invalidates prior approval.
    v2_modified = replace(
        v2_snap,
        items=[
            (*v2_snap.items[0][:13], json.dumps({"fault_class": "overcurrent", "trip_pct": 250}))
        ],
    )
    assert (
        sync_mod.compute_extraction_digests(v2_snap)["MAGNETEK_G_MINI"]
        != sync_mod.compute_extraction_digests(v2_modified)["MAGNETEK_G_MINI"]
    )

    # Sync passes structured_facts with ::jsonb template and reports count.
    captured: list[tuple[str, list[tuple], str | None]] = []

    def capture_values(cur, sql: str, rows, **kwargs) -> None:
        captured.append((sql, list(rows), kwargs.get("template")))
        store.execute_values(cur, sql, rows, **kwargs)

    store = _GenerationStore()
    receipt = sync_mod.sync_snapshot_to_postgres(
        v2_snap,
        "postgres://unused",
        registry=_catalog_registry(v2_snap),
        expected_inventory=sync_mod.ExpectedInventory(),
        connect_fn=lambda _dsn: store,
        execute_values_fn=capture_values,
    )
    assert receipt["items_with_structured_facts"] == 1
    item_inserts = [entry for entry in captured if "INSERT INTO oem_pack_items" in entry[0]]
    assert len(item_inserts) == 1
    insert_sql, insert_rows, insert_template = item_inserts[0]
    assert "structured_facts" in insert_sql
    assert insert_template and "%s::jsonb" in insert_template
    assert json.loads(insert_rows[0][13])["fault_class"] == "overcurrent"


def test_v2_malformed_structured_facts_fails_closed(tmp_path: Path) -> None:
    bad_json_db = _make_v2_sample_db(tmp_path / "bad.db", structured_facts="{not json")
    with pytest.raises(ValueError, match="Invalid structured_facts JSON"):
        sync_mod.load_sqlite_snapshot(bad_json_db)

    non_obj_db = _make_v2_sample_db(tmp_path / "arr.db", structured_facts='["not", "an", "object"]')
    with pytest.raises(ValueError, match="must be a JSON object"):
        sync_mod.load_sqlite_snapshot(non_obj_db)

    nan_db = _make_v2_sample_db(tmp_path / "nan.db", structured_facts='{"trip_pct": NaN}')
    with pytest.raises(ValueError, match="Non-finite JSON constant"):
        sync_mod.load_sqlite_snapshot(nan_db)

    inf_db = _make_v2_sample_db(tmp_path / "inf.db", structured_facts='{"trip_pct": Infinity}')
    with pytest.raises(ValueError, match="Non-finite JSON constant"):
        sync_mod.load_sqlite_snapshot(inf_db)


def test_v2_sanitizer_blocks_host_paths_key_bypasses_and_nul_bytes() -> None:
    """P0-1, P0-2, P2-2: strip host paths, path keys, obfuscated prose keys, and NUL bytes."""
    raw = {
        "rated_v": "480\x00V",
        "source_file": "/Users/charlienode/manual.pdf",
        "file_path": "/tmp/a.pdf",
        "pdf_path": "C:\\Users\\tech\\drive.pdf",
        "local_path": "/home/ops/drive.pdf",
        "source_path": "/private/tmp/a.db",
        "host_path": "/opt/mira/x.pdf",
        "disk_path": "/Volumes/Disk/m.pdf",
        "absolute_path": "/etc/passwd",
        # Host paths smuggled inside arbitrary keys and lists
        "note_users": "copied from /Users/mike/gs20.pdf",
        "note_tmp": "/tmp/pack.pdf",
        "note_home": "/home/runner/pack.pdf",
        "note_win": "C:\\Users\\admin\\vfd.pdf",
        "note_win_slash": "C:/Users/x/vfd.pdf",
        "note_colon_unix": "path:/Users/x/manual.pdf",
        "note_colab": "/content/drive/MyDrive/x/pack.db",
        "note_uri": "file:///Users/mike/gs20.pdf",
        "terminal_pin": "X2:14",
        "public_doc_url": "https://example.com/manual.pdf",
        # Obfuscated prose/path key bypass variants
        "raw__text": "double underscore",
        "verbatim__excerpt": "double underscore verbatim",
        "raw_-text": "mixed separators",
        "raw.text": "dot separator",
        "RAWText": "uppercase acronym",
        "PDFPath": "/Users/leak.pdf",
        "raw\x00_text": "nul split",
        "Constructor": "proto",
        "toString": "proto",
        "refs": [
            "Table 4-1",
            "/Users/mike/leak.pdf",
            "/tmp/leak.pdf",
            "C:\\Users\\leak\\a.pdf",
            "C:/Users/x",
            "path:/Users/x",
            "/content/drive/MyDrive/x",
            "file:///etc/hosts",
            "480V\x00 3ph",
        ],
        "nested_list": [
            {
                "keep": 1,
                "raw__text": "nested bypass",
                "verbatim__excerpt": "nested verbatim",
                "raw.text": "nested dot",
                "RAWText": "nested acronym",
                "local__path": "/tmp/nested.pdf",
            }
        ],
    }
    sanitized = sync_mod.sanitize_clean_room_facts(raw)
    assert sanitized == {
        "rated_v": "480V",
        "terminal_pin": "X2:14",
        "public_doc_url": "https://example.com/manual.pdf",
        "refs": ["Table 4-1", "480V 3ph"],
        "nested_list": [{"keep": 1}],
    }


def test_real_registry_demag_other_revocation_satisfies_revoke_doc() -> None:
    """Verify the shipped sources.json quarantines/revokes DEMAG_OTHER cleanly for --revoke-doc."""
    registry = sync_mod._load_canonical_registry()
    demag = next(
        (e for e in registry["manuals"] if e.get("manual_id") == "oem_catalog_demag_other"),
        None,
    )
    assert demag is not None
    assert demag["pack_trust_status"] == "quarantined"
    extraction_sha = demag["oem_catalog"]["extraction_sha256"]
    pdf_sha = demag["pdf_sha256"]

    class RevokeCursor:
        rowcount = 1

        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def execute(self, _sql: str, _params=None) -> None:
            pass

    class RevokeConn:
        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def cursor(self):
            return RevokeCursor()

        def close(self) -> None:
            pass

    receipt = sync_mod.revoke_oem_pack_revision(
        "postgres://unused",
        doc_id="DEMAG_OTHER",
        expected_extraction_sha256=extraction_sha,
        registry=registry,
        connect_fn=lambda _dsn: RevokeConn(),
    )
    assert receipt["mode"] == "revoked"
    assert receipt["doc_id"] == "DEMAG_OTHER"
    assert receipt["canonical_pack_ref"] == "drive-pack:demag_other@v1"

    with pytest.raises(ValueError, match="canonical"):
        sync_mod.approve_oem_pack_revision(
            "postgres://unused",
            doc_id="DEMAG_OTHER",
            expected_pdf_sha256=pdf_sha,
            expected_extraction_sha256=extraction_sha,
            canonical_pack_ref="drive-pack:demag_other@v1",
            approved_by="mike@factorylm.com",
            approval_source="canonical_drive_pack_registry",
            registry=registry,
            connect_fn=lambda _dsn: RevokeConn(),
        )


def test_p1_2_demag_other_excluded_by_filter_public_oem_snapshot_while_revoke_doc_passes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """P1-2: Quarantined/revoked DEMAG_OTHER is stripped from public snapshots even with matching digests, while --revoke-doc still works."""
    import copy

    real_registry = sync_mod._load_canonical_registry()
    demag_real = next(
        e
        for e in real_registry["manuals"]
        if (e.get("oem_catalog") or {}).get("doc_id") == "DEMAG_OTHER"
    )
    mag_real = next(
        e
        for e in real_registry["manuals"]
        if (e.get("oem_catalog") or {}).get("doc_id") == "MAGNETEK_IMPULSE_G_MINI"
    )
    assert demag_real["pack_trust_status"] == "quarantined"
    assert demag_real["approval"]["revoked_at"] is not None
    assert mag_real["pack_trust_status"] == "trusted"

    db_path = tmp_path / "with_demag.db"
    conn = sqlite3.connect(db_path)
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
            ('MAGNETEK_IMPULSE_G_MINI', 'Magnetek', 'Impulse G+ Mini', '{mag_real["pdf_sha256"]}', 'colab_verified', 'gmini.pdf'),
            ('DEMAG_OTHER', 'Demag', 'Demag crane/hoist', '{demag_real["pdf_sha256"]}', 'colab_verified', 'demag.pdf');
        INSERT INTO pack_items VALUES
            (1, 'MAGNETEK_IMPULSE_G_MINI', 'Magnetek', 'Impulse G+ Mini', 'fault', 'OC',
             'Overcurrent', 'Output current exceeded limit.', '41', '4-3',
             'OC Overcurrent', 'colab_verified', 'fault:overcurrent'),
            (2, 'DEMAG_OTHER', 'Demag', 'Demag crane/hoist', 'fault', 'E01',
             'Hoist brake fault', 'Unverified hoist fault.', '12', '12',
             'E01 Hoist brake', 'colab_verified', 'fault:hoist_brake');
        INSERT INTO canonical_concepts VALUES
            ('fault:overcurrent', 'fault', 'Overcurrent'),
            ('fault:hoist_brake', 'fault', 'Hoist Brake');
        INSERT INTO concept_mappings VALUES
            (10, 'fault:overcurrent', 'MAGNETEK_IMPULSE_G_MINI', 'Impulse G+ Mini', 1, 'OC',
             'Overcurrent', 'p.41', 'OC Overcurrent', 'colab_verified'),
            (11, 'fault:hoist_brake', 'DEMAG_OTHER', 'Demag crane/hoist', 2, 'E01',
             'Hoist brake fault', 'p.12', 'E01 Hoist brake', 'colab_verified');
        """
    )
    conn.commit()
    conn.close()

    snapshot = sync_mod.load_sqlite_snapshot(db_path)
    digests = sync_mod.compute_extraction_digests(snapshot)

    # Bind exact fixture extraction digests while preserving real trust/revocation metadata.
    registry = copy.deepcopy(real_registry)
    for entry in registry["manuals"]:
        doc_id = (entry.get("oem_catalog") or {}).get("doc_id")
        if doc_id in digests:
            entry["oem_catalog"]["extraction_sha256"] = digests[doc_id]

    filtered, counts = sync_mod.filter_public_oem_snapshot(snapshot, registry=registry)
    assert [m[0] for m in filtered.manifests] == ["MAGNETEK_IMPULSE_G_MINI"]
    assert all(i[1] != "DEMAG_OTHER" for i in filtered.items)
    assert all(m[2] != "DEMAG_OTHER" for m in filtered.mappings)
    assert [c[0] for c in filtered.concepts] == ["fault:overcurrent"]
    assert counts["excluded_non_public_manifests"] == 1
    assert counts["excluded_non_public_items"] == 1

    # Even if a registry entry were mistakenly left 'trusted', a non-null revoked_at still excludes it.
    revoked_but_trusted = copy.deepcopy(registry)
    for entry in revoked_but_trusted["manuals"]:
        if (entry.get("oem_catalog") or {}).get("doc_id") == "DEMAG_OTHER":
            entry["pack_trust_status"] = "trusted"
    filtered_revoked, _ = sync_mod.filter_public_oem_snapshot(
        snapshot, registry=revoked_but_trusted
    )
    assert [m[0] for m in filtered_revoked.manifests] == ["MAGNETEK_IMPULSE_G_MINI"]

    # CLI `--revoke-doc DEMAG_OTHER` still works cleanly against the real registry!
    class RevokeCursor:
        rowcount = 1

        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def execute(self, _sql: str, _params=None) -> None:
            pass

    class RevokeConn:
        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def cursor(self):
            return RevokeCursor()

        def close(self) -> None:
            pass

    monkeypatch.setenv("NEON_DATABASE_URL", "postgres://unused")
    orig_revoke = sync_mod.revoke_oem_pack_revision
    monkeypatch.setattr(
        sync_mod,
        "revoke_oem_pack_revision",
        lambda dsn, **kw: orig_revoke(dsn, **kw, connect_fn=lambda _d: RevokeConn()),
    )
    rc = sync_mod.main(
        [
            "--revoke-doc",
            "DEMAG_OTHER",
            "--expected-extraction-sha256",
            demag_real["oem_catalog"]["extraction_sha256"],
        ]
    )
    assert rc == 0
    out = json.loads(capsys.readouterr().out)
    assert out["mode"] == "revoked"
    assert out["doc_id"] == "DEMAG_OTHER"
