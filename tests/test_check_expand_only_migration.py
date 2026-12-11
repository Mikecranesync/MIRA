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
            ('ALTER TABLE "inventory"."asset;s" DROP COLUMN "legacy,code";', "drop-column"),
            ('ALTER TABLE "Assets" DROP CONSTRAINT "MixedCase";', "drop-constraint-unpaired"),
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
            ("DELETE FROM inventory.assets;", "change-existing-data"),
            ("UPDATE assets SET code = 'demo';", "change-existing-data"),
            ("UPDATE assets * SET code = 'demo';", "change-existing-data"),
            (
                "WITH sample AS (DELETE FROM assets RETURNING id) SELECT id FROM sample;",
                "change-existing-data",
            ),
            ("INSERT INTO assets (code) VALUES ('demo');", "change-existing-data"),
            ("COPY assets FROM STDIN;", "change-existing-data"),
            (
                "ALTER TABLE assets ENABLE ROW LEVEL SECURITY;",
                "change-existing-access",
            ),
            (
                "ALTER POLICY can_write ON assets WITH CHECK (false);",
                "change-existing-access",
            ),
            ("DROP POLICY IF EXISTS can_write ON assets;", "change-existing-access"),
            (
                "CREATE TABLE IF NOT EXISTS assets (tag TEXT); "
                "CREATE POLICY can_write ON assets WITH CHECK (false);",
                "change-existing-access",
            ),
            (
                "CREATE TABLE inventory.assets (id INT); INSERT INTO service.assets VALUES (1);",
                "change-existing-data",
            ),
            (
                "CREATE TABLE assets (id INT); SET search_path = service; "
                "INSERT INTO assets VALUES (1);",
                "change-existing-data",
            ),
            ("ALTER TABLE assets ADD UNIQUE (tag);", "add-write-constraint"),
            (
                "ALTER TABLE assets ADD CONSTRAINT condition_check CHECK (tag <> '') NOT VALID;",
                "add-write-constraint",
            ),
            ("ALTER TABLE assets ADD COLUMN code TEXT UNIQUE;", "add-write-constraint"),
            ('CREATE UNIQUE INDEX "lookup" ON "inventory"."assets" (tag);', "create-unique-index"),
            (
                "ALTER TABLE assets ADD COLUMN required TEXT DEFAULT (NULL::TEXT) NOT NULL;",
                "add-column-not-null-no-default",
            ),
            (
                "ALTER TABLE assets ADD COLUMN required TEXT NOT NULL DEFAULT NULL;",
                "add-column-not-null-no-default",
            ),
            (
                "ALTER TABLE assets ADD COLUMN required TEXT NOT NULL DEFAULT nullif(tag, tag);",
                "add-column-not-null-no-default",
            ),
            ("DO 'BEGIN ALTER TABLE assets DROP COLUMN tag; END';", "drop-column"),
            ("DO $$BEGIN EXECUTE format('SELECT %L', 'test'); END$$;", "opaque-procedural-sql"),
            ("DO $$BEGIN NULL; END$$ LANGUAGE plpython3u;", "opaque-procedural-sql"),
        ],
    )
    def test_blocks_destructive_contract_ddl(self, sql: str, expected_rule: str) -> None:
        assert expected_rule in _rules(sql)

    @pytest.mark.parametrize(
        ("action", "rule"),
        [
            ("SET NOT NULL", "alter-column-set-not-null"),
            ("DROP DEFAULT", "alter-column-drop-default"),
            ("TYPE INTEGER", "alter-column-type"),
        ],
    )
    def test_unicode_identifier_with_explicit_escape(self, action: str, rule: str) -> None:
        sql = f"""ALTER TABLE assets ALTER COLUMN U&"le!0067acy" UESCAPE '!' {action};"""
        assert _rules(sql) == [rule]

    def test_allows_seed_and_policy_on_proven_new_relation(self) -> None:
        sql = """
        CREATE TABLE "inventory"."New Assets" (tag TEXT);
        INSERT INTO inventory."New Assets" VALUES ('demo');
        ALTER TABLE inventory."New Assets" ENABLE ROW LEVEL SECURITY;
        CREATE POLICY can_read ON inventory."New Assets" FOR SELECT USING (true);
        """
        assert _rules(sql) == []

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
        DROP TRIGGER IF EXISTS trg_touch ON oem_pack_items;
        GRANT SELECT ON oem_pack_manifests TO factorylm_app;
        COMMIT;
        """
        assert _rules(sql) == []

    def test_requires_contract_for_check_replacement_without_prior_definition(self) -> None:
        sql = """
        BEGIN;
        ALTER TABLE notebook_domain_events DROP CONSTRAINT IF EXISTS notebook_domain_events_event_type_check;
        ALTER TABLE notebook_domain_events ADD CONSTRAINT notebook_domain_events_event_type_check
          CHECK (event_type IN ('fix_recorded', 'observation_recorded', 'job_finished'));
        COMMIT;
        """
        assert _rules(sql) == ["drop-constraint-unpaired", "add-write-constraint"]

    def test_rejects_drop_constraint_when_readded_on_different_table(self) -> None:
        sql = """
        ALTER TABLE alpha.assets DROP CONSTRAINT IF EXISTS status_check;
        ALTER TABLE beta.assets ADD CONSTRAINT status_check CHECK (status IN ('a', 'b'));
        """
        assert _rules(sql) == ["drop-constraint-unpaired", "add-write-constraint"]

    def test_quoted_keywords_and_notice_text_are_data(self) -> None:
        sql = """
        CREATE TABLE "TRUNCATE; DROP TABLE assets" ("UNIQUE, CHECK" TEXT UNIQUE);
        DO 'BEGIN RAISE NOTICE ''EXECUTE DROP TABLE''; END';
        ALTER TABLE "DROP TABLE" ADD "UNIQUE" TEXT NOT NULL DEFAULT 'NULL';
        """
        assert _rules(sql) == []


class TestCompatLedgerIntegration:
    @pytest.mark.parametrize("ledger_text", [None, "bad entry\n", "duplicate"])
    def test_rejects_invalid_ledger_before_checking_files(
        self, tmp_path: Path, ledger_text: str | None
    ) -> None:
        sql = tmp_path / "migration.sql"
        sql.write_text("CREATE TABLE recent (id INTEGER);", encoding="utf-8")
        ledger = tmp_path / "compat.txt"
        if ledger_text == "duplicate":
            sha = hashlib.sha256(sql.read_bytes()).hexdigest()
            ledger_text = f"expand {sha} migration.sql\ncontract {sha} migration.sql\n"
        if ledger_text is not None:
            ledger.write_text(ledger_text, encoding="utf-8")
        assert main(["--repo-root", str(tmp_path), "--compat-file", str(ledger), str(sql)]) == 2

    @pytest.mark.parametrize("label", [None, "unreviewed", "expand", "contract"])
    def test_manual_replay_requires_reviewed_exact_migration(
        self, tmp_path: Path, label: str | None
    ) -> None:
        sql = tmp_path / "migration.sql"
        sql.write_text("CREATE TABLE recent (id INTEGER);", encoding="utf-8")
        ledger = tmp_path / "compat.txt"
        sha = hashlib.sha256(sql.read_bytes()).hexdigest()
        ledger.write_text(f"{label} {sha} migration.sql\n" if label else "", encoding="utf-8")
        rc = main(
            [
                "--repo-root",
                str(tmp_path),
                "--compat-file",
                str(ledger),
                "--require-reviewed",
                str(sql),
            ]
        )
        assert rc == (0 if label in {"expand", "contract"} else 1)

    def test_rejects_stale_expand_hash_even_for_additive_sql(self, tmp_path: Path) -> None:
        sql = tmp_path / "migration.sql"
        sql.write_text("CREATE TABLE recent (id INTEGER);", encoding="utf-8")
        ledger = tmp_path / "compat.txt"
        ledger.write_text(f"expand {'0' * 64} migration.sql\n", encoding="utf-8")
        assert main(["--repo-root", str(tmp_path), "--compat-file", str(ledger), str(sql)]) == 1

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

    @pytest.mark.parametrize("changed", ["bytes", "path"])
    def test_historical_exception_cannot_be_reused_for_another_revision(
        self, tmp_path: Path, changed: str
    ) -> None:
        old_path = Path("mira-hub/db/migrations/106_guided_procedure_sessions_one_running.sql")
        data = (REPO_ROOT / old_path).read_bytes()
        rel = old_path
        if changed == "bytes":
            data += b"-- changed migration\n"
        else:
            rel = old_path.with_name("206_guided_procedure_sessions_one_running.sql")
        path = tmp_path / rel
        path.parent.mkdir(parents=True)
        path.write_bytes(data)
        ledger = tmp_path / "compat.txt"
        sha = hashlib.sha256(data).hexdigest()
        ledger.write_text(f"expand {sha} {rel}\n", encoding="utf-8")
        assert main(["--repo-root", str(tmp_path), "--compat-file", str(ledger), str(path)]) == 1

    def test_all_existing_expand_migrations_in_repo_ledger_pass(self) -> None:
        rc = main(["--repo-root", str(REPO_ROOT), "--verify-expand-ledger"])
        assert rc == 0
