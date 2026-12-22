"""Dedicated SQLite WAL schema for the Integrated One-Touch Service Manager.

All tables are strictly prefixed `integrated_` so they never share rows, locks,
or foreign keys with the public competition store (`incidents`, `budget_ledger`,
`auth_credentials`, `ws_session_tokens`).
"""

from __future__ import annotations

import sqlite3

INTEGRATED_TABLES: tuple[str, ...] = (
    "integrated_settings",
    "integrated_devices",
    "integrated_auth_nonces",
    "integrated_budget_ledger",
    "integrated_jobs",
    "integrated_scope_holds",
    "integrated_job_historical_scopes",
    "integrated_correction_candidates",
    "integrated_observations",
    "integrated_operations_dedup",
    "integrated_sessions",
    "integrated_cancel_tombstones",
    "integrated_ws_tickets",
    "integrated_events",
    "integrated_previews",
    "integrated_disclosures",
    "integrated_escalation_acks",
    "integrated_twiml_decisions",
    "integrated_attachments",
    "integrated_job_citations",
    "integrated_field_acks",
    "integrated_passdown_drafts",
    "integrated_playback_stops",
)

INTEGRATED_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS integrated_settings (
    tenant_id TEXT NOT NULL,
    scope_type TEXT NOT NULL CHECK (scope_type IN ('tenant_managed', 'user_personal')),
    scope_key TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT 'Service Manager',
    mode TEXT NOT NULL DEFAULT 'dialer' CHECK (mode IN ('integrated', 'dialer', 'disabled')),
    primary_number TEXT,
    secondary_contact TEXT,
    admin_locked INTEGER NOT NULL DEFAULT 0 CHECK (admin_locked IN (0, 1)),
    min_safe_voice_apk_version INTEGER NOT NULL DEFAULT 1,
    version INTEGER NOT NULL DEFAULT 1,
    updated_by TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, scope_type, scope_key)
);

CREATE TABLE IF NOT EXISTS integrated_devices (
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    device_secret_hex TEXT NOT NULL,
    session_boot_epoch INTEGER NOT NULL DEFAULT 0,
    recovery_fence_required INTEGER NOT NULL DEFAULT 0
        CHECK (recovery_fence_required IN (0, 1)),
    active_recovery_generation INTEGER NOT NULL DEFAULT 0,
    revoked_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, user_id, device_id)
);

CREATE TABLE IF NOT EXISTS integrated_auth_nonces (
    tenant_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    nonce TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, device_id, nonce)
);

CREATE TABLE IF NOT EXISTS integrated_budget_ledger (
    entry_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    call_sid TEXT,
    entry_type TEXT NOT NULL CHECK (entry_type IN ('reservation', 'settlement', 'release')),
    reserved_uusd INTEGER NOT NULL DEFAULT 0,
    settled_uusd INTEGER,
    openai_gross_uusd INTEGER NOT NULL DEFAULT 0,
    openai_credit_applied_uusd INTEGER NOT NULL DEFAULT 0,
    openai_residual_cash_uusd INTEGER NOT NULL DEFAULT 0,
    twilio_settled_all_in_uusd INTEGER NOT NULL DEFAULT 0,
    settlement_status TEXT NOT NULL DEFAULT 'PENDING_SETTLEMENT'
        CHECK (settlement_status IN ('PENDING_SETTLEMENT', 'SETTLED', 'RELEASED', 'QUARANTINED')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_integrated_budget_tenant_day
    ON integrated_budget_ledger(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_integrated_budget_user_day
    ON integrated_budget_ledger(tenant_id, user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_integrated_budget_attempt
    ON integrated_budget_ledger(attempt_id);

CREATE TABLE IF NOT EXISTS integrated_jobs (
    job_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    site_id TEXT NOT NULL DEFAULT 'site-default',
    asset_id TEXT NOT NULL DEFAULT 'asset-unassigned',
    job_revision INTEGER NOT NULL DEFAULT 1,
    asset_epoch INTEGER NOT NULL DEFAULT 1,
    fact_epoch INTEGER NOT NULL DEFAULT 1,
    safety_version INTEGER NOT NULL DEFAULT 0,
    job_hold TEXT NOT NULL DEFAULT 'NONE'
        CHECK (job_hold IN ('NONE', 'SAFETY_CHECK_UNRESOLVED', 'HAZARD_TERMINAL')),
    latched_external_hold TEXT NOT NULL DEFAULT 'NONE'
        CHECK (latched_external_hold IN ('NONE', 'HAZARD_TERMINAL')),
    external_latch_version INTEGER NOT NULL DEFAULT 0,
    correction_fence_version INTEGER NOT NULL DEFAULT 0,
    lease_epoch INTEGER NOT NULL DEFAULT 0,
    lease_state TEXT NOT NULL DEFAULT 'none'
        CHECK (lease_state IN ('none', 'lease_reserved', 'lease_active')),
    lease_holder_device_id TEXT,
    lease_holder_user_id TEXT,
    lease_reservation_epoch INTEGER NOT NULL DEFAULT 0,
    lease_max_peer_expiry_ms INTEGER,
    lease_pending_peers_json TEXT NOT NULL DEFAULT '[]',
    confirmed_vendor TEXT,
    confirmed_model TEXT,
    confirmed_code TEXT,
    physical_unit TEXT,
    content_confirmed_rev INTEGER,
    shift_grant_generation INTEGER NOT NULL DEFAULT 1,
    management_grant_generation INTEGER NOT NULL DEFAULT 1,
    seq INTEGER NOT NULL DEFAULT 1,
    resolved INTEGER NOT NULL DEFAULT 0 CHECK (resolved IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, job_id)
);

CREATE INDEX IF NOT EXISTS idx_integrated_jobs_scope
    ON integrated_jobs(tenant_id, site_id, asset_id, resolved);
CREATE INDEX IF NOT EXISTS idx_integrated_jobs_owner
    ON integrated_jobs(tenant_id, owner_user_id, resolved);

CREATE TABLE IF NOT EXISTS integrated_scope_holds (
    tenant_id TEXT NOT NULL,
    scope_type TEXT NOT NULL CHECK (scope_type IN ('site', 'asset')),
    scope_id TEXT NOT NULL,
    hold_level TEXT NOT NULL DEFAULT 'NONE'
        CHECK (hold_level IN ('NONE', 'HAZARD_TERMINAL')),
    hold_version INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, scope_type, scope_id)
);

CREATE TABLE IF NOT EXISTS integrated_job_historical_scopes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    site_id TEXT NOT NULL,
    asset_id TEXT NOT NULL,
    asset_epoch INTEGER NOT NULL,
    recorded_at TEXT NOT NULL,
    FOREIGN KEY (tenant_id, job_id) REFERENCES integrated_jobs(tenant_id, job_id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_integrated_hist_scopes_job
    ON integrated_job_historical_scopes(tenant_id, job_id);

CREATE TABLE IF NOT EXISTS integrated_correction_candidates (
    candidate_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    kind TEXT NOT NULL
        CHECK (kind IN ('unverified_spoken_correction', 'recovered_lost_correction')),
    details_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
    created_at TEXT NOT NULL,
    resolved_at TEXT,
    resolved_by_device_id TEXT,
    FOREIGN KEY (tenant_id, job_id) REFERENCES integrated_jobs(tenant_id, job_id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_integrated_candidates_job
    ON integrated_correction_candidates(tenant_id, job_id, status);

CREATE TABLE IF NOT EXISTS integrated_observations (
    obs_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'incident'
        CHECK (scope IN ('incident', 'component', 'uncertain')),
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'retired', 'needs_reconfirm')),
    submitted_asset_id TEXT NOT NULL,
    submitted_asset_epoch INTEGER NOT NULL,
    submitted_fact_epoch INTEGER NOT NULL,
    effective_fact_epoch INTEGER NOT NULL,
    rev INTEGER NOT NULL,
    text TEXT NOT NULL,
    value TEXT,
    unit TEXT,
    actor_user_id TEXT NOT NULL,
    actor_device_id TEXT NOT NULL,
    is_private INTEGER NOT NULL DEFAULT 0 CHECK (is_private IN (0, 1)),
    created_at TEXT NOT NULL,
    FOREIGN KEY (tenant_id, job_id) REFERENCES integrated_jobs(tenant_id, job_id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_integrated_obs_job
    ON integrated_observations(tenant_id, job_id, status, rev);

CREATE TABLE IF NOT EXISTS integrated_operations_dedup (
    tenant_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    request_digest TEXT NOT NULL,
    status_code INTEGER NOT NULL,
    response_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, job_id, operation_id)
);

CREATE TABLE IF NOT EXISTS integrated_sessions (
    attempt_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL UNIQUE,
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    authenticated_device_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    operation_key TEXT NOT NULL,
    request_digest TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'reserved'
        CHECK (state IN ('reserved', 'connecting', 'bound', 'ending', 'settled', 'quarantined')),
    media_status TEXT NOT NULL DEFAULT 'pending',
    binding_status TEXT NOT NULL DEFAULT 'unbound',
    settlement_status TEXT NOT NULL DEFAULT 'pending',
    call_sid TEXT UNIQUE,
    sdk_identity TEXT NOT NULL UNIQUE,
    reserved_uusd INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT NOT NULL,
    watchdog_deadline_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (tenant_id, user_id, operation_key),
    FOREIGN KEY (tenant_id, job_id) REFERENCES integrated_jobs(tenant_id, job_id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_integrated_sessions_active_user
    ON integrated_sessions(tenant_id, user_id, state);
CREATE INDEX IF NOT EXISTS idx_integrated_sessions_active_job
    ON integrated_sessions(tenant_id, job_id, state);

CREATE TABLE IF NOT EXISTS integrated_cancel_tombstones (
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    operation_key TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT 'user_canceled',
    canceled_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, user_id, operation_key)
);

CREATE TABLE IF NOT EXISTS integrated_ws_tickets (
    ticket_hmac TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    authenticated_device_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    consumed_at TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (attempt_id) REFERENCES integrated_sessions(attempt_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS integrated_events (
    event_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (tenant_id, job_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_integrated_events_job_seq
    ON integrated_events(tenant_id, job_id, seq);

CREATE TABLE IF NOT EXISTS integrated_previews (
    preview_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    audience TEXT NOT NULL CHECK (audience IN ('shift', 'management')),
    actor_user_id TEXT NOT NULL,
    authenticated_device_id TEXT NOT NULL,
    job_revision INTEGER NOT NULL,
    lease_epoch INTEGER NOT NULL,
    correction_fence_version INTEGER NOT NULL,
    safety_version INTEGER NOT NULL,
    site_hold_version INTEGER NOT NULL,
    asset_hold_version INTEGER NOT NULL,
    effective_hold TEXT NOT NULL,
    grant_generation INTEGER NOT NULL,
    rendered_bytes TEXT NOT NULL,
    preview_digest TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    consumed_at TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (tenant_id, job_id) REFERENCES integrated_jobs(tenant_id, job_id)
        ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS integrated_disclosures (
    disclosure_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    audience TEXT NOT NULL CHECK (audience IN ('shift', 'management')),
    preview_id TEXT NOT NULL,
    preview_digest TEXT NOT NULL,
    grant_generation INTEGER NOT NULL,
    actor_user_id TEXT NOT NULL,
    authenticated_device_id TEXT NOT NULL,
    job_revision INTEGER NOT NULL,
    rendered_bytes TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
    created_at TEXT NOT NULL,
    revoked_at TEXT,
    FOREIGN KEY (tenant_id, job_id) REFERENCES integrated_jobs(tenant_id, job_id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_integrated_disclosures_job_aud
    ON integrated_disclosures(tenant_id, job_id, audience, status);

CREATE TABLE IF NOT EXISTS integrated_escalation_acks (
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    escalation_seq INTEGER NOT NULL,
    safety_version INTEGER NOT NULL,
    latched_scopes_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, user_id, job_id, escalation_seq)
);

CREATE TABLE IF NOT EXISTS integrated_twiml_decisions (
    call_sid TEXT PRIMARY KEY,
    attempt_id TEXT NOT NULL,
    twiml_xml TEXT NOT NULL,
    decision_status TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS integrated_attachments (
    attachment_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    obs_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png')),
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    caption TEXT NOT NULL DEFAULT '',
    is_private INTEGER NOT NULL DEFAULT 1 CHECK (is_private IN (0, 1)),
    actor_user_id TEXT NOT NULL,
    actor_device_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (tenant_id, job_id) REFERENCES integrated_jobs(tenant_id, job_id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_integrated_attachments_job
    ON integrated_attachments(tenant_id, job_id, created_at);

CREATE TABLE IF NOT EXISTS integrated_job_citations (
    tenant_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    citation_id TEXT NOT NULL,
    citation_json TEXT NOT NULL,
    asset_epoch INTEGER NOT NULL,
    effective_fact_epoch INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, job_id, citation_id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES integrated_jobs(tenant_id, job_id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_integrated_job_citations_job
    ON integrated_job_citations(tenant_id, job_id, updated_at);

CREATE TABLE IF NOT EXISTS integrated_field_acks (
    session_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    watermarks_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_integrated_field_acks_job
    ON integrated_field_acks(tenant_id, job_id);

CREATE TABLE IF NOT EXISTS integrated_passdown_drafts (
    tenant_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    draft_id TEXT NOT NULL,
    draft_revision INTEGER NOT NULL DEFAULT 1,
    draft_digest TEXT NOT NULL,
    equipment_model TEXT NOT NULL DEFAULT '',
    summary_text TEXT NOT NULL DEFAULT '',
    citations_json TEXT NOT NULL DEFAULT '[]',
    citation_status TEXT NOT NULL DEFAULT 'idle'
        CHECK (citation_status IN (
            'idle', 'searching', 'verified', 'unsupported_model', 'canceled'
        )),
    unsupported_notice TEXT,
    lookup_status TEXT NOT NULL DEFAULT 'idle'
        CHECK (lookup_status IN ('idle', 'searching', 'ready', 'unsupported', 'canceled')),
    lookup_query TEXT,
    lookup_generation INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'unsaved' CHECK (status IN ('unsaved', 'saved')),
    prior_approval_invalidated INTEGER NOT NULL DEFAULT 0
        CHECK (prior_approval_invalidated IN (0, 1)),
    approval_version INTEGER NOT NULL DEFAULT 1,
    saved_obs_id TEXT,
    saved_at TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, job_id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES integrated_jobs(tenant_id, job_id)
        ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS integrated_playback_stops (
    tenant_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0, 1)),
    reason TEXT NOT NULL DEFAULT 'user_stop',
    stopped_by_user_id TEXT,
    stopped_by_device_id TEXT,
    stopped_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, job_id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES integrated_jobs(tenant_id, job_id)
        ON DELETE CASCADE
);
"""


def init_integrated_db(conn: sqlite3.Connection) -> sqlite3.Connection:
    """Create all integrated One-Touch Service Manager tables in the given SQLite WAL DB."""
    conn.executescript(INTEGRATED_SCHEMA_SQL)
    return conn
