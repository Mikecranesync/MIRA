"""Unit and repo-ledger tests for tools/ci/check_expand_only_migration.py."""

from __future__ import annotations

import hashlib
import importlib.util
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
_SCRIPT = REPO_ROOT / "tools" / "ci" / "check_expand_only_migration.py"
_SPEC = importlib.util.spec_from_file_location("check_expand_only_migration", _SCRIPT)
assert _SPEC is not None and _SPEC.loader is not None
_MOD = importlib.util.module_from_spec(_SPEC)
sys.modules[_SPEC.name] = _MOD
_SPEC.loader.exec_module(_MOD)

check_migration_file = _MOD.check_migration_file
check_sql_expand_only = _MOD.check_sql_expand_only
load_compat_ledger = _MOD.load_compat_ledger
main = _MOD.main
strip_sql_non_code = _MOD.strip_sql_non_code


def _rules(sql: str) -> list[str]:
    return [v.rule for v in check_sql_expand_only(sql, "mira-hub/db/migrations/999_test.sql")]


class TestSqlStripping:
    def test_ignores_commented_rollback_block_and_string_literals(self) -> None:
        sql = """
        -- ROLLBACK-BEGIN
        --   DROP TABLE IF EXISTS oem_pack_manifests;
        --   ALTER TABLE users DROP COLUMN legacy_id;
        -- ROLLBACK-END
        /* Outer comment
           /* Nested comment with TRUNCATE foo; and DROP SCHEMA public; */
           still commented: DROP TABLE bar;
        */
        BEGIN;
        CREATE TABLE IF NOT EXISTS oem_pack_manifests (
          doc_id TEXT PRIMARY KEY,
          note TEXT NOT NULL DEFAULT 'Never DROP TABLE or TRUNCATE in expand phase'
        );
        COMMENT ON TABLE oem_pack_manifests IS $doc$Do not DROP TABLE oem_pack_manifests.$doc$;
        COMMIT;
        """
        assert _rules(sql) == []

    def test_preserves_line_numbers_across_multiline_comments_and_strings(self) -> None:
        sql = "/* line 1\nline 2\nline 3 */\nCREATE TABLE IF NOT EXISTS ok (id INT);\nDROP TABLE bad;\n"
        violations = check_sql_expand_only(sql, "test.sql")
        assert len(violations) == 1
        assert violations[0].rule == "drop-table"
        assert violations[0].line == 5

    def test_inspects_ddl_inside_do_dollar_block(self) -> None:
        sql = """
        DO $$
        BEGIN
          IF EXISTS (SELECT 1 FROM pg_tables WHERE tablename = 'old_tbl') THEN
            DROP TABLE old_tbl;
          END IF;
        END $$;
        """
        assert _rules(sql) == ["drop-table"]

    def test_inspects_ddl_inside_tagged_do_block_and_ignores_single_quoted_strings_within(
        self,
    ) -> None:
        sql = """
        DO LANGUAGE plpgsql $body$
        BEGIN
          RAISE NOTICE 'Never DROP TABLE inside a notice';
          ALTER TABLE items DROP COLUMN obsolete_col;
        END $body$;
        """
        assert _rules(sql) == ["drop-column"]

    def test_strip_handles_escaped_quotes_without_desync(self) -> None:
        sql = "SELECT E'it\\'s not a DROP TABLE';\nDROP VIEW v_old;\n"
        stripped = strip_sql_non_code(sql)
        assert "DROP TABLE" not in stripped
        assert _rules(sql) == ["drop-view"]


class TestExpandOnlyRules:
    @pytest.mark.parametrize(
        ("sql", "expected_rule"),
        [
            ("DROP TABLE IF EXISTS legacy_jobs;", "drop-table"),
            ("DROP SCHEMA legacy CASCADE;", "drop-schema"),
            ("DROP VIEW v_legacy;", "drop-view"),
            ("DROP MATERIALIZED VIEW mv_legacy;", "drop-view"),
            ("DROP TYPE status_enum;", "drop-type"),
            ("TRUNCATE TABLE audit_log;", "truncate-table"),
            ("TRUNCATE audit_log;", "truncate-table"),
            ("ALTER TABLE assets RENAME TO equipment_assets;", "rename-object"),
            ("ALTER TABLE assets RENAME COLUMN tag TO asset_tag;", "rename-object"),
            ("ALTER INDEX idx_old RENAME TO idx_new;", "rename-object"),
            ("ALTER TABLE assets DROP COLUMN legacy_code;", "drop-column"),
            ("ALTER TABLE assets DROP IF EXISTS legacy_code;", "drop-column"),
            ("ALTER TABLE assets ALTER COLUMN power_kw TYPE NUMERIC(10,2);", "alter-column-type"),
            ("ALTER TABLE assets ALTER COLUMN power_kw SET DATA TYPE BIGINT;", "alter-column-type"),
            ("ALTER TABLE assets ALTER COLUMN serial SET NOT NULL;", "alter-column-set-not-null"),
            ("ALTER TABLE assets ALTER COLUMN status DROP DEFAULT;", "alter-column-drop-default"),
            (
                "ALTER TABLE assets ADD COLUMN must_have TEXT NOT NULL;",
                "add-column-not-null-no-default",
            ),
            (
                "ALTER TABLE assets ADD COLUMN IF NOT EXISTS ok TEXT NOT NULL DEFAULT '', "
                "ADD COLUMN IF NOT EXISTS bad INTEGER NOT NULL;",
                "add-column-not-null-no-default",
            ),
            (
                "ALTER TABLE assets DROP CONSTRAINT IF EXISTS assets_tenant_fk;",
                "drop-constraint-unpaired",
            ),
        ],
    )
    def test_blocks_destructive_contract_ddl(self, sql: str, expected_rule: str) -> None:
        assert expected_rule in _rules(sql)

    def test_allows_strictly_additive_expand_migration_including_migration_121_shape(self) -> None:
        sql = """
        -- ROLLBACK-BEGIN
        --   DROP TABLE IF EXISTS oem_pack_items;
        --   DROP TABLE IF EXISTS oem_pack_manifests;
        -- ROLLBACK-END
        BEGIN;
        SET LOCAL lock_timeout = '5s';

        CREATE TABLE IF NOT EXISTS oem_pack_manifests (
          doc_id TEXT PRIMARY KEY,
          manufacturer TEXT NOT NULL DEFAULT ''
        );

        CREATE TABLE IF NOT EXISTS oem_pack_items (
          id BIGINT PRIMARY KEY,
          doc_id TEXT NOT NULL REFERENCES oem_pack_manifests(doc_id) ON DELETE CASCADE,
          search_tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', doc_id)) STORED
        );

        ALTER TABLE existing_tbl
          ADD COLUMN IF NOT EXISTS extra_note TEXT NULL,
          ADD COLUMN IF NOT EXISTS rev INTEGER NOT NULL DEFAULT 0;

        CREATE INDEX IF NOT EXISTS idx_oem_pack_items_doc ON oem_pack_items (doc_id);
        DROP POLICY IF EXISTS p_read ON oem_pack_items;
        CREATE POLICY p_read ON oem_pack_items FOR SELECT USING (true);
        DROP TRIGGER IF EXISTS trg_touch ON oem_pack_items;
        GRANT SELECT ON oem_pack_manifests TO factorylm_app;
        COMMIT;
        """
        assert _rules(sql) == []

    def test_allows_idempotent_paired_check_constraint_widening(self) -> None:
        sql = """
        BEGIN;
        ALTER TABLE notebook_domain_events DROP CONSTRAINT IF EXISTS notebook_domain_events_event_type_check;
        ALTER TABLE notebook_domain_events ADD CONSTRAINT notebook_domain_events_event_type_check
          CHECK (event_type IN ('fix_recorded', 'observation_recorded', 'job_finished'));
        COMMIT;
        """
        assert _rules(sql) == []

    def test_rejects_drop_constraint_when_readded_on_different_table(self) -> None:
        sql = """
        ALTER TABLE table_a DROP CONSTRAINT IF EXISTS status_check;
        ALTER TABLE table_b ADD CONSTRAINT status_check CHECK (status IN ('a', 'b'));
        """
        assert _rules(sql) == ["drop-constraint-unpaired"]


class TestCompatLedgerIntegration:
    def test_explicit_contract_label_with_matching_sha_allows_destructive_ddl(
        self, tmp_path: Path
    ) -> None:
        mig_dir = tmp_path / "mira-hub/db/migrations"
        mig_dir.mkdir(parents=True)
        sql_file = mig_dir / "200_drop_old_col.sql"
        sql_bytes = b"ALTER TABLE assets DROP COLUMN old_col;\n"
        sql_file.write_bytes(sql_bytes)
        sha = hashlib.sha256(sql_bytes).hexdigest()

        compat_file = tmp_path / "tools/migration_compat.txt"
        compat_file.parent.mkdir(parents=True)
        compat_file.write_text(
            f"contract {sha} mira-hub/db/migrations/200_drop_old_col.sql\n",
            encoding="utf-8",
        )

        compat = load_compat_ledger(compat_file)
        status, violations = check_migration_file(sql_file, compat, tmp_path)
        assert status == "contract-allowed"
        assert violations == []
        assert (
            main(["--repo-root", str(tmp_path), "--compat-file", str(compat_file), str(sql_file)])
            == 0
        )

    def test_contract_label_with_stale_sha_fails_closed(self, tmp_path: Path) -> None:
        mig_dir = tmp_path / "mira-hub/db/migrations"
        mig_dir.mkdir(parents=True)
        sql_file = mig_dir / "200_drop_old_col.sql"
        sql_file.write_text("ALTER TABLE assets DROP COLUMN old_col;\n", encoding="utf-8")

        compat_file = tmp_path / "tools/migration_compat.txt"
        compat_file.parent.mkdir(parents=True)
        compat_file.write_text(
            f"contract {'0' * 64} mira-hub/db/migrations/200_drop_old_col.sql\n",
            encoding="utf-8",
        )

        compat = load_compat_ledger(compat_file)
        status, violations = check_migration_file(sql_file, compat, tmp_path)
        assert status == "failed"
        assert [v.rule for v in violations] == ["contract-sha-mismatch"]

    def test_expand_label_with_destructive_ddl_fails_closed(self, tmp_path: Path) -> None:
        mig_dir = tmp_path / "mira-hub/db/migrations"
        mig_dir.mkdir(parents=True)
        sql_file = mig_dir / "201_sneaky_drop.sql"
        sql_bytes = b"ALTER TABLE assets DROP COLUMN secret_drop;\n"
        sql_file.write_bytes(sql_bytes)
        sha = hashlib.sha256(sql_bytes).hexdigest()

        compat_file = tmp_path / "tools/migration_compat.txt"
        compat_file.parent.mkdir(parents=True)
        compat_file.write_text(
            f"expand {sha} mira-hub/db/migrations/201_sneaky_drop.sql\n",
            encoding="utf-8",
        )

        rc = main(
            [
                "--repo-root",
                str(tmp_path),
                "--compat-file",
                str(compat_file),
                "--verify-expand-ledger",
            ]
        )
        assert rc == 1

    def test_all_existing_expand_migrations_in_repo_ledger_pass(self) -> None:
        rc = main(["--repo-root", str(REPO_ROOT), "--verify-expand-ledger"])
        assert rc == 0
