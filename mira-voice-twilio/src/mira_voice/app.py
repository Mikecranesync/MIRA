"""FastAPI application factory for MIRA Voice G1 standalone companion and field API."""

from __future__ import annotations

import sqlite3
from pathlib import Path
from typing import Optional, Union

from fastapi import FastAPI

from mira_voice.acl_auth import SQLiteACLStore
from mira_voice.db import init_db
from mira_voice.reporting import ReportingService
from mira_voice.routes_field import FieldAppState, create_field_router
from mira_voice.sse_broker import DEFAULT_HEARTBEAT_INTERVAL_S, SSEBroker


def create_app(
    db_path: Union[str, Path] = ":memory:",
    *,
    conn: Optional[sqlite3.Connection] = None,
    hmac_secret: Optional[bytes] = None,
    heartbeat_interval_s: float = DEFAULT_HEARTBEAT_INTERVAL_S,
    secure_cookies: bool = False,
) -> FastAPI:
    """Create a configured FastAPI app backed by durable SQLite WAL storage."""
    db_conn = conn if conn is not None else init_db(db_path)
    acl_store = SQLiteACLStore(db_conn, hmac_secret=hmac_secret)
    reporting = ReportingService(db_conn, acl_store)
    sse_broker = SSEBroker(heartbeat_interval_s=heartbeat_interval_s)
    field_state = FieldAppState(
        acl_store=acl_store,
        reporting=reporting,
        sse_broker=sse_broker,
        secure_cookies=secure_cookies,
    )

    app = FastAPI(title="MIRA Voice Standalone", version="0.1.0")
    app.state.conn = db_conn
    app.state.field = field_state
    app.include_router(create_field_router(field_state))
    return app
