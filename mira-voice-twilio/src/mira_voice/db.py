"""Shared SQLite WAL database initialization and transaction helpers for MIRA Voice."""

from __future__ import annotations

import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator, Union

_CONN_LOCKS_GUARD = threading.Lock()
_CONN_LOCKS: dict[int, threading.RLock] = {}


def _lock_for_conn(conn: sqlite3.Connection) -> threading.RLock:
    key = id(conn)
    with _CONN_LOCKS_GUARD:
        lock = _CONN_LOCKS.get(key)
        if lock is None:
            if len(_CONN_LOCKS) > 512:
                _CONN_LOCKS.clear()
            lock = threading.RLock()
            _CONN_LOCKS[key] = lock
        return lock


EXPECTED_TABLES: tuple[str, ...] = (
    "incidents",
    "incident_observations",
    "pending_safety_checks",
    "processed_events",
    "approved_snapshots",
    "ws_session_tokens",
    "auth_credentials",
    "auth_attempt_ledger",
    "job_acl_grants",
    "management_approvals",
    "budget_ledger",
    "plant_directory",
)

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS incidents (
    job_id TEXT PRIMARY KEY,
    plant_did TEXT NOT NULL DEFAULT '',
    active_call_sid TEXT,
    job_revision INTEGER NOT NULL DEFAULT 0,
    asset_epoch INTEGER NOT NULL DEFAULT 0,
    fact_epoch INTEGER NOT NULL DEFAULT 0,
    safety_tier INTEGER NOT NULL DEFAULT 0 CHECK (safety_tier BETWEEN 0 AND 4),
    safety_version INTEGER NOT NULL DEFAULT 0,
    hazard_active INTEGER NOT NULL DEFAULT 0 CHECK (hazard_active IN (0, 1)),
    content_confirmation_state TEXT NOT NULL DEFAULT 'unconfirmed_draft'
        CHECK (content_confirmation_state IN ('unconfirmed_draft', 'confirmed')),
    confirmed_content_rev INTEGER,
    shift_share_state TEXT NOT NULL DEFAULT 'not_shared'
        CHECK (shift_share_state IN ('not_shared', 'shared', 'revoked')),
    shift_shared_rev INTEGER,
    management_approval_state TEXT NOT NULL DEFAULT 'not_approved'
        CHECK (management_approval_state IN ('not_approved', 'approved', 'revoked')),
    approved_management_rev INTEGER,
    asset_instance_id TEXT,
    physical_unit TEXT,
    confirmed_vendor TEXT,
    confirmed_model TEXT,
    confirmed_code TEXT,
    retired_equipment_flag INTEGER NOT NULL DEFAULT 0 CHECK (retired_equipment_flag IN (0, 1)),
    readback_completed_rev INTEGER,
    state TEXT NOT NULL DEFAULT 'GREET_DISCLOSE',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS incident_observations (
    obs_id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES incidents(job_id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK (scope IN ('incident', 'component', 'uncertain')),
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'retired', 'needs_reconfirm')),
    fact_domain TEXT NOT NULL DEFAULT 'general',
    kind TEXT NOT NULL DEFAULT 'event' CHECK (kind IN ('visual', 'measurement', 'event')),
    asset_instance_id TEXT,
    rev INTEGER NOT NULL DEFAULT 1,
    text TEXT NOT NULL,
    evidence_ref TEXT,
    supersedes_obs_id TEXT,
    superseded_by_obs_id TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_incident_observations_job_status
    ON incident_observations(job_id, status, rev);

CREATE TABLE IF NOT EXISTS pending_safety_checks (
    safety_check_id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES incidents(job_id) ON DELETE CASCADE,
    source_event_id TEXT NOT NULL,
    server_boot_id TEXT NOT NULL,
    deadline_utc TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'RESOLVED', 'ORPHANED', 'TIMED_OUT')),
    verdict TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_pending_safety_checks_status
    ON pending_safety_checks(status, server_boot_id, deadline_utc);

CREATE TABLE IF NOT EXISTS processed_events (
    event_id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL,
    call_sid TEXT,
    event_type TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_processed_events_job
    ON processed_events(job_id, created_at);

CREATE TABLE IF NOT EXISTS approved_snapshots (
    snapshot_id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES incidents(job_id) ON DELETE CASCADE,
    audience TEXT NOT NULL CHECK (audience IN ('shift', 'management')),
    approved_rev INTEGER NOT NULL,
    snapshot_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(job_id, audience, approved_rev)
);

CREATE INDEX IF NOT EXISTS idx_approved_snapshots_lookup
    ON approved_snapshots(job_id, audience, approved_rev);

CREATE TABLE IF NOT EXISTS ws_session_tokens (
    token_hmac TEXT PRIMARY KEY,
    call_sid TEXT NOT NULL,
    job_id TEXT NOT NULL,
    plant_did TEXT NOT NULL DEFAULT '',
    expires_at TEXT NOT NULL,
    consumed_at TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_credentials (
    credential_id TEXT PRIMARY KEY,
    code_hmac TEXT NOT NULL UNIQUE,
    purpose TEXT NOT NULL
        CHECK (purpose IN ('owner_pair', 'reader_claim', 'callback_recovery')),
    job_id TEXT NOT NULL REFERENCES incidents(job_id) ON DELETE CASCADE,
    plant_did TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'consumed', 'locked', 'expired')),
    expires_at TEXT NOT NULL,
    created_call_sid TEXT,
    created_at TEXT NOT NULL,
    consumed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_auth_credentials_job_purpose
    ON auth_credentials(job_id, purpose, status);

CREATE TABLE IF NOT EXISTS auth_attempt_ledger (
    attempt_id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope_type TEXT NOT NULL
        CHECK (scope_type IN ('join_challenge', 'client_ip', 'recovery_call_sid', 'plant_did')),
    scope_key TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('failed', 'succeeded', 'locked')),
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_attempt_ledger_scope
    ON auth_attempt_ledger(scope_type, scope_key, created_at);

CREATE TABLE IF NOT EXISTS job_acl_grants (
    grant_id TEXT PRIMARY KEY,
    session_hmac TEXT NOT NULL,
    job_id TEXT NOT NULL REFERENCES incidents(job_id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('owner', 'shift_reader', 'management_reader')),
    expires_at TEXT,
    created_at TEXT NOT NULL,
    revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_job_acl_grants_lookup
    ON job_acl_grants(session_hmac, job_id, role);

CREATE TABLE IF NOT EXISTS management_approvals (
    approval_id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES incidents(job_id) ON DELETE CASCADE,
    approved_management_rev INTEGER NOT NULL,
    approved_by_pin_verified INTEGER NOT NULL DEFAULT 0
        CHECK (approved_by_pin_verified IN (0, 1)),
    approved_at TEXT NOT NULL,
    revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_management_approvals_job
    ON management_approvals(job_id, approved_management_rev);

CREATE TABLE IF NOT EXISTS budget_ledger (
    entry_id TEXT PRIMARY KEY,
    call_sid TEXT,
    window_name TEXT NOT NULL
        CHECK (window_name IN ('dev_qa', 'pre_judging', 'official_judging')),
    entry_type TEXT NOT NULL
        CHECK (
            entry_type IN (
                'reservation',
                'settlement',
                'residual',
                'decline_reserve',
                'did_pause'
            )
        ),
    amount_uusd INTEGER NOT NULL,
    reserved_uusd INTEGER NOT NULL DEFAULT 0,
    settled_uusd INTEGER,
    residual_uusd INTEGER NOT NULL DEFAULT 0,
    decline_reserve_uusd INTEGER NOT NULL DEFAULT 0,
    window_cap_uusd INTEGER NOT NULL DEFAULT 0,
    daily_cap_uusd INTEGER,
    upstream_pause_triggered INTEGER NOT NULL DEFAULT 0
        CHECK (upstream_pause_triggered IN (0, 1)),
    settlement_status TEXT NOT NULL DEFAULT 'PENDING_SETTLEMENT'
        CHECK (settlement_status IN ('PENDING_SETTLEMENT', 'SETTLED', 'RELEASED', 'DECLINED')),
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_budget_ledger_window_time
    ON budget_ledger(window_name, created_at);

CREATE TABLE IF NOT EXISTS plant_directory (
    plant_did TEXT PRIMARY KEY,
    plant_name TEXT NOT NULL,
    pin_hmac TEXT NOT NULL,
    timezone TEXT,
    timezone_verified INTEGER NOT NULL DEFAULT 0 CHECK (timezone_verified IN (0, 1)),
    created_at TEXT NOT NULL
);
"""


def get_connection(db_path: Union[str, Path]) -> sqlite3.Connection:
    """Open a SQLite connection configured for WAL mode and strict foreign keys."""
    path_str = str(db_path)
    if path_str != ":memory:":
        Path(path_str).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path_str, isolation_level=None, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA foreign_keys=ON;")
    conn.execute("PRAGMA busy_timeout=5000;")
    return conn


def init_db(db_path: Union[str, Path]) -> sqlite3.Connection:
    """Initialize all durable MIRA Voice tables and return the configured connection."""
    conn = get_connection(db_path)
    conn.executescript(SCHEMA_SQL)
    return conn


@contextmanager
def transaction(conn: sqlite3.Connection, immediate: bool = True) -> Iterator[sqlite3.Connection]:
    """Execute an atomic SQLite transaction (BEGIN IMMEDIATE by default), thread-safe per conn."""
    lock = _lock_for_conn(conn)
    with lock:
        conn.execute("BEGIN IMMEDIATE;" if immediate else "BEGIN;")
        try:
            yield conn
        except Exception:
            conn.execute("ROLLBACK;")
            raise
        else:
            conn.execute("COMMIT;")
