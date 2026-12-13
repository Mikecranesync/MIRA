"""Exercise pilot provisioning against a fresh, Unix-socket-only PostgreSQL."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from uuid import UUID

import pytest

ROOT = Path(__file__).resolve().parents[2]
CLI = ROOT / "tools/pilot_provision.py"
DATABASE = "mira_pilot_test"
DB_USER = "pilot_test_admin"
EXISTING_EMAIL = "existing@example.test"
EXISTING_TENANT = UUID("488cd23f-f2d7-4064-9240-e71d4b3822fb")
EXISTING_FILE = UUID("fcbba791-5c38-4844-8cdd-741bc11efa66")


def pdf_bytes() -> bytes:
    """Build a one-page PDF with a real page tree, xref, and trailer."""
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] >>",
    ]
    data = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, obj in enumerate(objects, 1):
        offsets.append(len(data))
        data.extend(f"{number} 0 obj\n".encode() + obj + b"\nendobj\n")
    startxref = len(data)
    data.extend(b"xref\n0 4\n0000000000 65535 f \n")
    for offset in offsets:
        data.extend(f"{offset:010d} 00000 n \n".encode())
    data.extend(f"trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n{startxref}\n%%EOF\n".encode())
    return bytes(data)


@pytest.fixture
def pgdata(monkeypatch):
    psycopg = pytest.importorskip("psycopg")
    pg_config = shutil.which("pg_config")
    if pg_config:
        bin_dir = Path(
            subprocess.check_output([pg_config, "--bindir"], text=True, timeout=5).strip()
        )
    else:
        initdb = shutil.which("initdb")
        if not initdb:
            pytest.skip("native PostgreSQL binaries are required")
        bin_dir = Path(initdb).parent
    if not all((bin_dir / name).is_file() for name in ("initdb", "pg_ctl")):
        pytest.skip("native PostgreSQL server binaries are required")
    if os.geteuid() == 0:
        pytest.skip("PostgreSQL initdb requires a non-root user")

    for key in tuple(os.environ):
        if key.startswith("PG"):
            monkeypatch.delenv(key)

    def pg_run(program, *args):
        result = subprocess.run(
            [bin_dir / program, *args], capture_output=True, text=True, timeout=25
        )
        assert result.returncode == 0, result.stdout + result.stderr

    # Use a short path so both Linux and macOS fit the Unix socket path limit.
    with tempfile.TemporaryDirectory(prefix="mira-n07-", dir="/tmp") as directory:
        private_dir = Path(directory)
        data_dir = private_dir / "data"
        socket_dir = private_dir / "socket"
        socket_dir.mkdir(mode=0o700)
        pg_run(
            "initdb",
            "-D",
            data_dir,
            "-U",
            DB_USER,
            "--no-locale",
            "-E",
            "UTF8",
            "--auth-local=trust",
            "--auth-host=reject",
        )
        with (data_dir / "postgresql.conf").open("a") as config:
            config.write(
                f"\nlisten_addresses = ''\nunix_socket_directories = '{socket_dir}'\n"
                "unix_socket_permissions = 0700\n"
            )

        def connect(database=DATABASE):
            return psycopg.connect(
                host=str(socket_dir),
                dbname=database,
                user=DB_USER,
                port=5432,
                connect_timeout=5,
                autocommit=True,
            )

        try:
            pg_run("pg_ctl", "-D", data_dir, "-l", private_dir / "postgres.log", "-w", "start")
            with connect("postgres") as conn:
                conn.execute("CREATE DATABASE mira_pilot_test")
            with connect() as conn:
                conn.execute("CREATE ROLE factorylm_app NOLOGIN NOSUPERUSER NOBYPASSRLS")
                auth = ROOT / "mira-core/mira-ingest/db/migrations/008_hub_users_tenants.sql"
                # Reuse the canonical auth schema without its named production seed.
                schema, seed_marker, _ = auth.read_text().partition(
                    "-- Preserve Mike's existing data continuity"
                )
                assert seed_marker, "update the test's auth-schema boundary"
                conn.execute(schema + "COMMIT;")
                hub_db = ROOT / "mira-hub/db"
                conn.execute((hub_db / "integration-fixtures/000_base_cmms_rls.sql").read_text())
                # The Hub owner signup only supplies id, name, and contact_email.
                conn.execute("ALTER TABLE tenants ALTER COLUMN slug DROP NOT NULL")
                # Dependencies of unrelated branches of the Files migration.
                conn.execute("CREATE TABLE kg_entities (id uuid PRIMARY KEY)")
                conn.execute(
                    """CREATE TABLE equipment_notebook_sources (
                        tenant_id uuid, notebook_id uuid, doc_id uuid, source_role text,
                        added_by text, created_at timestamptz
                    )"""
                )
                for migration in (
                    "027_namespace_direct_uploads.sql",
                    "059_namespace_filing_cabinet.sql",
                    "075_workspace_file_links.sql",
                ):
                    conn.execute((hub_db / "migrations" / migration).read_text())
                conn.execute(
                    """INSERT INTO tenants (id, name, slug, contact_email)
                       VALUES (%s, 'Existing tenant', 'existing', %s)""",
                    (EXISTING_TENANT, EXISTING_EMAIL),
                )
                conn.execute(
                    """INSERT INTO hub_tenants (id, name, owner_user_id)
                       VALUES (%s, 'Existing tenant', 'existing-owner')""",
                    (str(EXISTING_TENANT),),
                )
                conn.execute(
                    """INSERT INTO hub_users (id, email, tenant_id)
                       VALUES ('existing-owner', %s, %s)""",
                    (EXISTING_EMAIL, str(EXISTING_TENANT)),
                )
                # Identical bytes across tenants should still occupy independent rows.
                content = pdf_bytes()
                conn.execute(
                    """INSERT INTO namespace_direct_uploads
                       (id, tenant_id, filename, mime_type, size_bytes, content, content_sha256)
                       VALUES (%s, %s, 'existing.pdf', 'application/pdf', %s, %s, %s)""",
                    (
                        EXISTING_FILE,
                        EXISTING_TENANT,
                        len(content),
                        content,
                        hashlib.sha256(content).hexdigest(),
                    ),
                )
            yield data_dir, connect
        finally:
            if (data_dir / "postmaster.pid").exists():
                pg_run("pg_ctl", "-D", data_dir, "-m", "immediate", "-w", "stop")


def provision(data_dir, pdf_dir, *, database=DATABASE, env=None):
    return subprocess.run(
        [
            sys.executable,
            str(CLI),
            "--pgdata",
            str(data_dir),
            "--database",
            database,
            "--db-user",
            DB_USER,
            "--pilot-key",
            "pilot-one",
            "--owner-email",
            "owner@example.test",
            "--pdf-dir",
            str(pdf_dir),
        ],
        capture_output=True,
        text=True,
        timeout=15,
        env=env,
    )


def test_provisions_private_files_and_is_idempotent(pgdata, tmp_path):
    data_dir, connect = pgdata
    content = pdf_bytes()
    (tmp_path / "pilot.pdf").write_bytes(content)
    result = provision(data_dir, tmp_path)
    assert result.returncode == 0, result.stderr
    receipt = json.loads(result.stdout)
    tenant_id = UUID(receipt["tenant_id"])
    assert receipt["status"] == "ready"
    assert receipt["file_count"] == 1
    assert receipt["files_added"] == 1
    assert receipt["isolation"]["status"] == "passed"
    assert receipt["isolation"]["existing_tenants"] == 1
    assert receipt["isolation"]["tenants_with_files"] == 1

    with connect() as conn:
        assert conn.execute(
            """SELECT u.email, u.role, t.id, o.contact_email
               FROM hub_tenants t JOIN hub_users u ON u.id = t.owner_user_id
               JOIN tenants o ON o.id::text = t.id WHERE t.id = %s AND u.tenant_id = t.id""",
            (str(tenant_id),),
        ).fetchone() == ("owner@example.test", "owner", str(tenant_id), "owner@example.test")
        assert conn.execute(
            "SELECT tenant_id FROM tenant_audit_log WHERE id = %s",
            (UUID(receipt["audit_id"]),),
        ).fetchone() == (tenant_id,)

    for scope, expected_name in ((tenant_id, "pilot.pdf"), (EXISTING_TENANT, "existing.pdf")):
        with connect() as conn:
            conn.execute("SET ROLE factorylm_app")
            assert conn.execute("SELECT id FROM namespace_direct_uploads").fetchall() == []
            conn.execute("SELECT set_config('app.tenant_id', %s, false)", (str(scope),))
            assert conn.execute(
                "SELECT tenant_id, filename, content, content_sha256 FROM namespace_direct_uploads"
            ).fetchall() == [(scope, expected_name, content, hashlib.sha256(content).hexdigest())]

    result = provision(data_dir, tmp_path)
    assert result.returncode == 0, result.stderr
    retry = json.loads(result.stdout)
    assert retry["tenant_id"] == receipt["tenant_id"]
    assert retry["file_count"] == 1
    assert retry["files_added"] == 0
    with connect() as conn:
        assert conn.execute("SELECT count(*) FROM namespace_direct_uploads").fetchone() == (2,)
        assert conn.execute(
            """SELECT t.id, t.name, u.email, f.filename, f.content FROM hub_tenants t
               JOIN hub_users u ON u.id = t.owner_user_id
               JOIN namespace_direct_uploads f ON f.tenant_id::text = t.id
               WHERE f.id = %s""",
            (EXISTING_FILE,),
        ).fetchone() == (
            str(EXISTING_TENANT),
            "Existing tenant",
            EXISTING_EMAIL,
            "existing.pdf",
            content,
        )


def test_rejects_connection_override(pgdata, tmp_path):
    data_dir, connect = pgdata
    (tmp_path / "pilot.pdf").write_bytes(pdf_bytes())
    result = provision(data_dir, tmp_path, env={**os.environ, "PGHOSTADDR": "127.0.0.1"})
    assert result.returncode != 0
    assert "Clear PGHOSTADDR" in result.stderr
    assert not result.stdout
    with connect() as conn:
        assert conn.execute("SELECT count(*) FROM tenants").fetchone() == (1,)
        assert conn.execute("SELECT count(*) FROM tenant_audit_log").fetchone() == (0,)


def test_rejects_database_outside_pilot_namespace(tmp_path):
    result = provision(tmp_path / "missing-pgdata", tmp_path, database="postgres")
    assert result.returncode == 2
    assert "--database must be named mira_pilot_<name>" in result.stderr


def test_rolls_back_all_pilot_rows_when_audit_insert_fails(pgdata, tmp_path):
    data_dir, connect = pgdata
    (tmp_path / "pilot.pdf").write_bytes(pdf_bytes())
    with connect() as conn:
        conn.execute(
            """CREATE FUNCTION reject_test_audit() RETURNS trigger LANGUAGE plpgsql AS $$
               BEGIN
                   RAISE EXCEPTION USING ERRCODE = 'P7001', MESSAGE = 'synthetic audit failure';
               END $$;
               CREATE TRIGGER reject_test_audit BEFORE INSERT ON tenant_audit_log
               FOR EACH ROW EXECUTE FUNCTION reject_test_audit();"""
        )

    result = provision(data_dir, tmp_path)
    assert result.returncode != 0
    assert "P7001" in result.stderr
    assert not result.stdout
    with connect() as conn:
        assert conn.execute("SELECT id FROM tenants").fetchall() == [(EXISTING_TENANT,)]
        assert conn.execute("SELECT id FROM hub_tenants").fetchall() == [(str(EXISTING_TENANT),)]
        assert conn.execute("SELECT email FROM hub_users").fetchall() == [(EXISTING_EMAIL,)]
        assert conn.execute("SELECT id FROM namespace_direct_uploads").fetchall() == [
            (EXISTING_FILE,)
        ]
        assert conn.execute("SELECT count(*) FROM tenant_audit_log").fetchone() == (0,)
