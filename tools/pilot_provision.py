#!/usr/bin/env python3
"""Prepare a Pilot Plant on an initialized, Unix-socket-only local PostgreSQL cluster.

Install psycopg 3 and apply the Hub tenant, audit and workspace-file schema to a
database named mira_pilot_<name> in a disposable cluster. The cluster must have a
private socket directory and listen_addresses=''. Seed at least one other tenant
with a synthetic workspace file so the isolation check has a positive control.

Example:
    python tools/pilot_provision.py --pgdata /tmp/pilot/data \
        --database mira_pilot_rehearsal --pilot-key pilot-one \
        --owner-email owner@example.test --pdf-dir /path/to/pdfs > receipt.json

Keep the receipt with the pilot's private records. Files are preloaded as
unverified workspace originals. Login setup and document indexing are separate.
"""

from __future__ import annotations

import argparse
import getpass
import hashlib
import json
import os
import re
import stat
import sys
import time
from pathlib import Path
from uuid import NAMESPACE_URL, UUID, uuid5

import psycopg
from psycopg.types.json import Jsonb

MAX_PDF_BYTES = 20 * 1024 * 1024
AUDIT_ACTION = "pilot.provision"
PLANT_NAME = "Pilot Plant"


class PilotError(Exception):
    """A known provisioning failure safe to report to the operator."""


def local_cluster(pgdata: Path) -> tuple[Path, Path, int]:
    """Build the connection target from the running local cluster, never a DSN."""
    pgdata = pgdata.resolve(strict=True)
    if pgdata.stat().st_uid != os.getuid() or not (pgdata / "PG_VERSION").is_file():
        raise PilotError("PGDATA must be a local cluster owned by the invoking user.")
    pid = (pgdata / "postmaster.pid").read_text().splitlines()
    if len(pid) < 6 or Path(pid[1]).resolve() != pgdata or not pid[4]:
        raise PilotError("Start the given cluster with a private Unix socket directory.")
    socket_dir = Path(pid[4])
    port = int(pid[3])
    if not socket_dir.is_absolute() or not 1 <= port <= 65535:
        raise PilotError("The cluster needs an absolute Unix socket path and a valid port.")
    directory = socket_dir.stat()
    socket = (socket_dir / f".s.PGSQL.{port}").stat()
    if (
        directory.st_uid != os.getuid()
        or directory.st_mode & 0o077
        or socket.st_uid != os.getuid()
        or not stat.S_ISSOCK(socket.st_mode)
    ):
        raise PilotError("Use a PostgreSQL Unix socket directory owned by you with mode 0700.")
    return pgdata, socket_dir, port


def set_tenant(cursor: psycopg.Cursor[tuple], tenant_id: UUID) -> None:
    cursor.execute(
        "SELECT set_config('app.tenant_id', %s, true), "
        "set_config('app.current_tenant_id', %s, true)",
        (str(tenant_id), str(tenant_id)),
    )


def provision(args: argparse.Namespace) -> dict[str, object]:
    pgdata, socket_dir, port = local_cluster(args.pgdata)
    if any(os.environ.get(name) for name in ("PGHOSTADDR", "PGSERVICE", "PGOPTIONS")):
        raise PilotError("Clear PGHOSTADDR, PGSERVICE and PGOPTIONS before provisioning.")
    if not args.pdf_dir.is_dir():
        raise PilotError("PDF directory does not exist.")
    paths = sorted(path for path in args.pdf_dir.rglob("*") if path.suffix.lower() == ".pdf")
    if not paths:
        raise PilotError("PDF directory contains no PDFs.")
    tenant_id = uuid5(NAMESPACE_URL, f"https://factorylm.com/pilot/{args.pilot_key}")
    owner_id = uuid5(tenant_id, "owner")
    started = time.monotonic()

    with (
        psycopg.connect(
            host=str(socket_dir),
            port=port,
            dbname=args.database,
            user=args.db_user,
            connect_timeout=5,
            options="-c search_path=pg_catalog,public -c statement_timeout=30000",
        ) as connection,
        connection.cursor() as cursor,
    ):
        target = cursor.execute(
            "SELECT current_setting('data_directory'), current_setting('listen_addresses'), "
            "inet_server_addr() IS NULL, current_database(), current_user"
        ).fetchone()
        if (
            target is None
            or Path(target[0]).resolve() != pgdata
            or target[1:4] != ("", True, args.database)
        ):
            raise PilotError("Connected database is not the requested Unix-socket-only cluster.")
        actor = target[4]
        cursor.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (str(tenant_id),))
        existing = cursor.execute(
            "SELECT owner_user_id FROM hub_tenants WHERE id = %s", (str(tenant_id),)
        ).fetchone()
        if existing is None:
            cursor.execute(
                "INSERT INTO hub_tenants (id, name) VALUES (%s, %s)",
                (str(tenant_id), PLANT_NAME),
            )
            cursor.execute(
                "INSERT INTO hub_users (id, tenant_id, email, name, role) "
                "VALUES (%s, %s, %s, %s, 'owner')",
                (str(owner_id), str(tenant_id), args.owner_email, "Pilot Plant Owner"),
            )
            cursor.execute(
                "UPDATE hub_tenants SET owner_user_id = %s WHERE id = %s",
                (str(owner_id), str(tenant_id)),
            )
            cursor.execute(
                "INSERT INTO tenants (id, name, contact_email) VALUES (%s, %s, %s)",
                (tenant_id, PLANT_NAME, args.owner_email),
            )
        elif not cursor.execute(
            "SELECT 1 FROM tenant_audit_log a JOIN hub_users u ON u.tenant_id = a.tenant_id::text "
            "WHERE a.tenant_id = %s AND a.resource_id = %s AND a.action = %s "
            "AND u.id = %s AND u.role = 'owner' AND lower(u.email) = %s",
            (tenant_id, tenant_id, AUDIT_ACTION, str(owner_id), args.owner_email),
        ).fetchone() or existing[0] != str(owner_id):
            raise PilotError("Pilot key is already bound to a different workspace or owner.")

        controls = cursor.execute(
            "SELECT t.id, (SELECT f.id FROM namespace_direct_uploads f "
            "WHERE f.tenant_id = t.id AND f.content IS NOT NULL ORDER BY f.id LIMIT 1) "
            "FROM tenants t WHERE t.id <> %s ORDER BY t.id",
            (tenant_id,),
        ).fetchall()
        foreign_ids = [file_id for _, file_id in controls if file_id is not None]
        if not foreign_ids:
            raise PilotError("Seed another tenant with a workspace file to verify isolation.")

        cursor.execute("SET LOCAL ROLE factorylm_app")
        set_tenant(cursor, tenant_id)
        if cursor.execute(
            "SELECT row_security_active('namespace_direct_uploads'::regclass)"
        ).fetchone() != (True,):
            raise PilotError("Workspace file row-level security is inactive.")

        files: list[UUID] = []
        seen: set[str] = set()
        added = 0
        for path in paths:
            if path.is_symlink() or not path.is_file():
                raise PilotError("PDFs must be regular files inside the supplied directory.")
            with path.open("rb") as source:
                data = source.read(MAX_PDF_BYTES + 1)
            if (
                len(data) > MAX_PDF_BYTES
                or not data.startswith(b"%PDF-")
                or b"%%EOF" not in data[-1024:]
            ):
                raise PilotError(
                    "Each PDF needs a valid header and trailer and must be at most 20 MiB."
                )
            digest = hashlib.sha256(data).hexdigest()
            if digest in seen:
                continue
            seen.add(digest)
            row = cursor.execute(
                "INSERT INTO namespace_direct_uploads "
                "(tenant_id, filename, mime_type, size_bytes, content, content_sha256) "
                "VALUES (%s, %s, 'application/pdf', %s, %s, %s) "
                "ON CONFLICT (tenant_id, content_sha256) WHERE content_sha256 IS NOT NULL "
                "DO NOTHING RETURNING id",
                (tenant_id, path.name, len(data), data, digest),
            ).fetchone()
            if row is None:
                row = cursor.execute(
                    "SELECT id FROM namespace_direct_uploads "
                    "WHERE tenant_id = %s AND content_sha256 = %s AND content = %s",
                    (tenant_id, digest, data),
                ).fetchone()
            else:
                added += 1
            if row is None:
                raise PilotError("Workspace file could not be read back.")
            files.append(row[0])

        # Query only IDs under the app role to test the RLS boundary independently
        # of the additional tenant predicate on the authenticated download route.
        visible = cursor.execute(
            "SELECT id FROM namespace_direct_uploads WHERE id = ANY(%s::uuid[])",
            (files + foreign_ids,),
        ).fetchall()
        if {row[0] for row in visible} != set(files):
            raise PilotError("Pilot workspace file isolation check failed.")
        for other_tenant, own_file in controls:
            set_tenant(cursor, other_tenant)
            expected = [] if own_file is None else [(own_file,)]
            ids = files if own_file is None else [*files, own_file]
            if (
                cursor.execute(
                    "SELECT id FROM namespace_direct_uploads WHERE id = ANY(%s::uuid[])", (ids,)
                ).fetchall()
                != expected
            ):
                raise PilotError("Existing workspace file isolation check failed.")

        set_tenant(cursor, tenant_id)
        receipt: dict[str, object] = {
            "receipt_version": 1,
            "status": "ready",
            "tenant_id": str(tenant_id),
            "tenant_name": PLANT_NAME,
            "tenant_created": existing is None,
            "file_count": len(files),
            "files_added": added,
            "file_ids": [str(file_id) for file_id in files],
            "isolation": {
                "status": "passed",
                "scope": "workspace_originals_postgresql_rls",
                "existing_tenants": len(controls),
                "tenants_with_files": len(foreign_ids),
            },
        }
        audit = cursor.execute(
            "INSERT INTO tenant_audit_log (tenant_id, actor_id, action, resource_type, resource_id, payload) "
            "VALUES (%s, %s, %s, 'tenant', %s, %s) RETURNING id",
            (tenant_id, actor, AUDIT_ACTION, tenant_id, Jsonb(receipt)),
        ).fetchone()
        if audit is None:
            raise PilotError("Could not record the provisioning audit.")
    return {
        **receipt,
        "audit_id": str(audit[0]),
        "elapsed_seconds": round(time.monotonic() - started, 3),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--pgdata", type=Path, required=True)
    parser.add_argument("--database", required=True, help="Local database named mira_pilot_<name>")
    parser.add_argument("--db-user", default=getpass.getuser())
    parser.add_argument("--pilot-key", required=True, help="Stable key for retries, e.g. pilot-one")
    parser.add_argument("--owner-email", required=True)
    parser.add_argument("--pdf-dir", type=Path, required=True)
    args = parser.parse_args()
    if not re.fullmatch(r"mira_pilot_[a-z0-9_]{1,50}", args.database):
        parser.error("--database must be named mira_pilot_<name>")
    if not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?", args.pilot_key):
        parser.error("--pilot-key must be 1–48 lowercase letters, digits or internal dashes")
    args.owner_email = args.owner_email.strip().lower()
    if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", args.owner_email):
        parser.error("--owner-email must be an email address")
    try:
        receipt = provision(args)
    except PilotError as error:
        print(f"Pilot provisioning failed: {error}", file=sys.stderr)
        return 1
    except (OSError, ValueError):
        print(
            "Pilot provisioning failed: unable to read local cluster or PDF files.", file=sys.stderr
        )
        return 1
    except psycopg.Error as error:
        print(
            f"Pilot provisioning failed: PostgreSQL error ({error.sqlstate or 'connection'}).",
            file=sys.stderr,
        )
        return 1
    print(json.dumps(receipt, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
