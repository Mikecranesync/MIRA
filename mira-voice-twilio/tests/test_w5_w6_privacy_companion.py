"""Exhaustive offline test suite for W5 + W6 privacy, ACL, reporting, SSE, and companion UI."""

from __future__ import annotations

import asyncio
import json
import re
import sqlite3
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

import pytest
from fastapi.testclient import TestClient

from mira_voice.acl_auth import (
    JOIN_CHALLENGE_COOKIE_NAME,
    SESSION_COOKIE_NAME,
    SQLiteACLStore,
)
from mira_voice.app import create_app
from mira_voice.cmms_bridge import C1_D1_RETIRED_EQUIPMENT_NOTE
from mira_voice.db import get_connection, init_db, transaction
from mira_voice.interfaces import (
    ACLRole,
    ACLStore,
    EvidenceRecord,
    ObservationScope,
    SafetyTier,
)
from mira_voice.sse_broker import CANONICAL_SSE_EVENTS, SafetyHeader, SSEBroker

TEST_SECRET = b"mira-g1-offline-deterministic-test-secret-32b"


def _seed_incident(
    conn: sqlite3.Connection,
    *,
    job_id: str,
    plant_did: str = "+15550001111",
    job_revision: int = 12,
    safety_tier: int = 0,
    safety_version: int = 2,
    hazard_active: int = 0,
    active_call_sid: Optional[str] = None,
    retired_equipment_flag: int = 0,
    physical_unit: str = "Line 2 Pump Drive",
    confirmed_vendor: str = "Allen-Bradley",
    confirmed_model: str = "PowerFlex 525",
    confirmed_code: str = "F007",
) -> None:
    now = datetime.now(timezone.utc).isoformat()
    with transaction(conn, immediate=True):
        conn.execute(
            """
            INSERT INTO incidents (
                job_id, plant_did, active_call_sid, job_revision, asset_epoch, fact_epoch,
                safety_tier, safety_version, hazard_active, content_confirmation_state,
                confirmed_content_rev, shift_share_state, shift_shared_rev,
                management_approval_state, approved_management_rev, physical_unit,
                confirmed_vendor, confirmed_model, confirmed_code, retired_equipment_flag,
                state, created_at, updated_at
            )
            VALUES (
                ?, ?, ?, ?, 1, 1,
                ?, ?, ?, 'confirmed',
                ?, 'not_shared', NULL,
                'not_approved', NULL, ?,
                ?, ?, ?, ?,
                'DIAGNOSE', ?, ?
            )
            """,
            (
                job_id,
                plant_did,
                active_call_sid,
                job_revision,
                safety_tier,
                safety_version,
                hazard_active,
                job_revision,
                physical_unit,
                confirmed_vendor,
                confirmed_model,
                confirmed_code,
                retired_equipment_flag,
                now,
                now,
            ),
        )


def _seed_observation(
    conn: sqlite3.Connection,
    *,
    obs_id: str,
    job_id: str,
    text: str,
    rev: int = 12,
    scope: str = "incident",
    status: str = "active",
    fact_domain: str = "general",
    kind: str = "event",
) -> None:
    now = datetime.now(timezone.utc).isoformat()
    with transaction(conn, immediate=True):
        conn.execute(
            """
            INSERT INTO incident_observations (
                obs_id, job_id, scope, status, fact_domain, kind,
                asset_instance_id, rev, text, evidence_ref,
                supersedes_obs_id, superseded_by_obs_id, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL, NULL, ?)
            """,
            (obs_id, job_id, scope, status, fact_domain, kind, rev, text, now),
        )


def _pair_client(
    app,
    *,
    code: str,
    purpose: str = "owner_pair",
    client_ip: str = "10.10.1.50",
) -> TestClient:
    client = TestClient(app)
    join_path = "/companion/join-reader" if purpose == "reader_claim" else "/companion/join"
    r_join = client.get(join_path, headers={"X-Forwarded-For": client_ip})
    assert r_join.status_code == 200
    assert JOIN_CHALLENGE_COOKIE_NAME in r_join.cookies
    r_pair = client.post(
        "/api/field/pair",
        json={"code": code, "purpose": purpose},
        headers={"X-Forwarded-For": client_ip},
    )
    assert r_pair.status_code == 200, r_pair.text
    assert SESSION_COOKIE_NAME in r_pair.cookies
    return client


# ======================================================================
# 1. BD-6: Plant DID selects directory ONLY; verified PIN mandatory
#    for BOTH E13a & E13b voice releases (in BOTH orders)
# ======================================================================


def test_bd6_voice_releases_require_verified_pin_both_orders(tmp_path: Path) -> None:
    db_path = tmp_path / "bd6.db"
    app = create_app(db_path, hmac_secret=TEST_SECRET)
    acl: SQLiteACLStore = app.state.field.acl_store
    assert isinstance(acl, ACLStore)

    acl.register_plant("+15551112222", "Midwest Packaging Plant", "8492")
    plant = acl.lookup_plant("+15551112222")
    assert plant is not None and plant.plant_name == "Midwest Packaging Plant"

    # Job 1: Order E13a -> E13b
    _seed_incident(app.state.conn, job_id="job-order-ab", plant_did="+15551112222", job_revision=12)
    # Job 2: Order E13b -> E13a
    _seed_incident(app.state.conn, job_id="job-order-ba", plant_did="+15551112222", job_revision=12)

    client = TestClient(app)

    # Missing PIN & wrong PIN rejected 403 for BOTH E13a and E13b
    for endpoint in (
        "/api/voice/sheets/job-order-ab/share-shift",
        "/api/voice/sheets/job-order-ab/approve-management-report",
    ):
        r_missing = client.post(endpoint, json={"plant_did": "+15551112222", "expected_rev": 12})
        assert r_missing.status_code == 403
        r_empty = client.post(
            endpoint, json={"plant_did": "+15551112222", "pin": "", "expected_rev": 12}
        )
        assert r_empty.status_code == 403
        r_wrong = client.post(
            endpoint, json={"plant_did": "+15551112222", "pin": "0000", "expected_rev": 12}
        )
        assert r_wrong.status_code == 403
        r_wrong_did = client.post(
            endpoint, json={"plant_did": "+15559999999", "pin": "8492", "expected_rev": 12}
        )
        assert r_wrong_did.status_code == 403

    # Verify post-403 DB state: passdown remains private with zero grants or auth credentials
    post_403_row = app.state.conn.execute(
        "SELECT shift_share_state, management_approval_state FROM incidents WHERE job_id = ?",
        ("job-order-ab",),
    ).fetchone()
    assert post_403_row is not None
    assert post_403_row["shift_share_state"] == "not_shared"
    assert post_403_row["management_approval_state"] == "not_approved"
    assert app.state.conn.execute("SELECT COUNT(*) FROM job_acl_grants").fetchone()[0] == 0
    assert app.state.conn.execute("SELECT COUNT(*) FROM auth_credentials").fetchone()[0] == 0

    # Order 1: E13a -> E13b with valid PIN
    r1 = client.post(
        "/api/voice/sheets/job-order-ab/share-shift",
        json={"plant_did": "+15551112222", "pin": "8492", "expected_rev": 12},
    )
    assert r1.status_code == 200
    assert r1.json()["shift_share_state"] == "shared"
    r2 = client.post(
        "/api/voice/sheets/job-order-ab/approve-management-report",
        json={"plant_did": "+15551112222", "pin": "8492", "expected_rev": 12},
    )
    assert r2.status_code == 200
    assert r2.json()["management_approval_state"] == "approved"

    # Order 2: E13b -> E13a with valid PIN
    r3 = client.post(
        "/api/voice/sheets/job-order-ba/approve-management-report",
        json={"plant_did": "+15551112222", "pin": "8492", "expected_rev": 12},
    )
    assert r3.status_code == 200
    assert r3.json()["management_approval_state"] == "approved"
    r4 = client.post(
        "/api/voice/sheets/job-order-ba/share-shift",
        json={"plant_did": "+15551112222", "pin": "8492", "expected_rev": 12},
    )
    assert r4.status_code == 200
    assert r4.json()["shift_share_state"] == "shared"

    # Verify management_approvals audit table recorded pin verification
    rows = app.state.conn.execute(
        "SELECT job_id, approved_management_rev, approved_by_pin_verified FROM management_approvals"
    ).fetchall()
    assert len(rows) == 2
    assert all(r["approved_by_pin_verified"] == 1 for r in rows)


# ======================================================================
# 2. D6 & AT-15: Shared Plant Wi-Fi pairing, 403/403/429 per-challenge,
#    same-IP B succeeds, restart durability, IP 29/30 boundary,
#    purpose-scoped atomic single-use isolation, zero ?t= URL tokens
# ======================================================================


def test_d6_at15_shared_wifi_pairing_rate_limits_and_restart_durability(tmp_path: Path) -> None:
    db_path = tmp_path / "shared_wifi.db"
    app1 = create_app(db_path, hmac_secret=TEST_SECRET)
    _seed_incident(app1.state.conn, job_id="job-A")
    _seed_incident(app1.state.conn, job_id="job-B")

    cred_a = app1.state.field.acl_store.issue_owner_pair_code("job-A", code="111222")
    cred_b = app1.state.field.acl_store.issue_owner_pair_code("job-B", code="333444")

    shared_ip = "192.168.50.10"
    other_ip = "192.168.50.99"

    # Zero ?t= URL tokens allowed on join endpoints
    c_probe = TestClient(app1)
    assert c_probe.get("/companion/join?t=leaked-token").status_code == 400
    assert c_probe.get("/companion/join-reader?t=leaked-token").status_code == 400

    # Challenge A on shared plant Wi-Fi IP
    client_a = TestClient(app1)
    r_join_a = client_a.get("/companion/join", headers={"X-Forwarded-For": shared_ip})
    assert r_join_a.status_code == 200
    set_cookie_hdr = r_join_a.headers.get("set-cookie", "").lower()
    assert "httponly" in set_cookie_hdr
    assert JOIN_CHALLENGE_COOKIE_NAME in set_cookie_hdr

    # Miss 1 -> 403, Miss 2 -> 403, Miss 3 -> 429 (Retry-After: 900)
    m1 = client_a.post(
        "/api/field/pair",
        json={"code": "999001", "purpose": "owner_pair"},
        headers={"X-Forwarded-For": shared_ip},
    )
    assert m1.status_code == 403

    m2 = client_a.post(
        "/api/field/pair",
        json={"code": "999002", "purpose": "owner_pair"},
        headers={"X-Forwarded-For": shared_ip},
    )
    assert m2.status_code == 403

    m3 = client_a.post(
        "/api/field/pair",
        json={"code": "999003", "purpose": "owner_pair"},
        headers={"X-Forwarded-For": shared_ip},
    )
    assert m3.status_code == 429
    assert m3.headers.get("Retry-After") == "900"

    # Simulate full server restart against the same SQLite DB + HMAC secret
    app1.state.conn.close()
    app2 = create_app(db_path, hmac_secret=TEST_SECRET)

    # Challenge A (reusing its signed cookie) MUST STILL return 429 BEFORE lookup
    # even when submitting the valid code for job-A (429-before-403 precedence + durable)!
    cookie_a = client_a.cookies.get(JOIN_CHALLENGE_COOKIE_NAME)
    assert cookie_a is not None
    client_a_restarted = TestClient(app2)
    client_a_restarted.cookies.set(JOIN_CHALLENGE_COOKIE_NAME, cookie_a)
    m4 = client_a_restarted.post(
        "/api/field/pair",
        json={"code": cred_a.code, "purpose": "owner_pair"},
        headers={"X-Forwarded-For": shared_ip},
    )
    assert m4.status_code == 429
    assert m4.headers.get("Retry-After") == "900"

    # Challenge B on the SAME shared Wi-Fi IP still redeems ONCE (200 OK); zero cross-job debit!
    client_b = _pair_client(app2, code=cred_b.code, purpose="owner_pair", client_ip=shared_ip)
    # Replay of B's single-use code on a fresh challenge fails 403
    client_b_replay = TestClient(app2)
    client_b_replay.get("/companion/join", headers={"X-Forwarded-For": other_ip})
    r_replay = client_b_replay.post(
        "/api/field/pair",
        json={"code": cred_b.code, "purpose": "owner_pair"},
        headers={"X-Forwarded-For": other_ip},
    )
    assert r_replay.status_code == 403

    # Job A's valid code was never consumed or debited by Challenge A's lockout;
    # a fresh challenge on separate IP (or same IP) can still redeem job-A once.
    client_a_fresh = _pair_client(app2, code=cred_a.code, purpose="owner_pair", client_ip=other_ip)
    assert client_a_fresh.get("/api/field/sheets/job-A/snapshot").status_code == 200
    assert client_b.get("/api/field/sheets/job-B/snapshot").status_code == 200
    app2.state.conn.close()


def test_d6_aggregate_ip_29_30_boundary(tmp_path: Path) -> None:
    db_path = tmp_path / "ip_ceiling.db"
    app = create_app(db_path, hmac_secret=TEST_SECRET)
    _seed_incident(app.state.conn, job_id="job-ip-ok")
    _seed_incident(app.state.conn, job_id="job-ip-blocked")

    cred_ok = app.state.field.acl_store.issue_owner_pair_code("job-ip-ok", code="555111")
    cred_blocked = app.state.field.acl_store.issue_owner_pair_code("job-ip-blocked", code="555222")

    nat_ip = "203.0.113.42"

    # Accumulate exactly 29 failed attempts across fresh challenges on the same NAT IP
    # (9 challenges * 3 fails = 27, plus 1 challenge * 2 fails = 29).
    for _ in range(9):
        c = TestClient(app)
        c.get("/companion/join", headers={"X-Forwarded-For": nat_ip})
        assert (
            c.post(
                "/api/field/pair",
                json={"code": "000001"},
                headers={"X-Forwarded-For": nat_ip},
            ).status_code
            == 403
        )
        assert (
            c.post(
                "/api/field/pair",
                json={"code": "000002"},
                headers={"X-Forwarded-For": nat_ip},
            ).status_code
            == 403
        )
        assert (
            c.post(
                "/api/field/pair",
                json={"code": "000003"},
                headers={"X-Forwarded-For": nat_ip},
            ).status_code
            == 429
        )

    c_partial = TestClient(app)
    c_partial.get("/companion/join", headers={"X-Forwarded-For": nat_ip})
    assert (
        c_partial.post(
            "/api/field/pair",
            json={"code": "000004"},
            headers={"X-Forwarded-For": nat_ip},
        ).status_code
        == 403
    )
    assert (
        c_partial.post(
            "/api/field/pair",
            json={"code": "000005"},
            headers={"X-Forwarded-For": nat_ip},
        ).status_code
        == 403
    )

    # At 29 misses, a fresh challenge B on the SAME IP STILL succeeds (200 OK)!
    client_ok = _pair_client(app, code=cred_ok.code, purpose="owner_pair", client_ip=nat_ip)
    assert client_ok.get("/api/field/sheets/job-ip-ok/snapshot").status_code == 200

    # The 30th failure on this IP triggers aggregate 429 (Retry-After: 900)
    c_30 = TestClient(app)
    c_30.get("/companion/join", headers={"X-Forwarded-For": nat_ip})
    r_30 = c_30.post(
        "/api/field/pair",
        json={"code": "000030"},
        headers={"X-Forwarded-For": nat_ip},
    )
    assert r_30.status_code == 429
    assert r_30.headers.get("Retry-After") == "900"

    # Now even a brand-new challenge with a VALID code on nat_ip returns 429 before lookup!
    c_after = TestClient(app)
    c_after.get("/companion/join", headers={"X-Forwarded-For": nat_ip})
    r_after = c_after.post(
        "/api/field/pair",
        json={"code": cred_blocked.code},
        headers={"X-Forwarded-For": nat_ip},
    )
    assert r_after.status_code == 429
    assert r_after.headers.get("Retry-After") == "900"
    app.state.conn.close()


def test_purpose_scoped_single_use_leaves_wrong_purpose_code_usable(tmp_path: Path) -> None:
    db_path = tmp_path / "purpose_isolation.db"
    app = create_app(db_path, hmac_secret=TEST_SECRET)
    _seed_incident(app.state.conn, job_id="job-purpose", plant_did="+15553334444")
    acl: SQLiteACLStore = app.state.field.acl_store

    reader_cred = acl.issue_reader_claim_code(
        "job-purpose", ACLRole.SHIFT_READER, plant_did="+15553334444", code="777888"
    )
    cb_cred = acl.issue_callback_recovery_code(
        "job-purpose", plant_did="+15553334444", code="666999"
    )

    # Submit reader_claim code to owner_pair -> 403, leaves reader_claim untouched!
    c1 = TestClient(app)
    c1.get("/companion/join", headers={"X-Forwarded-For": "10.0.0.1"})
    r_wrong1 = c1.post(
        "/api/field/pair",
        json={"code": reader_cred.code, "purpose": "owner_pair"},
        headers={"X-Forwarded-For": "10.0.0.1"},
    )
    assert r_wrong1.status_code == 403

    # Submit callback_recovery code to owner_pair -> 403, leaves callback_recovery untouched!
    r_wrong2 = c1.post(
        "/api/field/pair",
        json={"code": cb_cred.code, "purpose": "owner_pair"},
        headers={"X-Forwarded-For": "10.0.0.1"},
    )
    assert r_wrong2.status_code == 403

    # Now redeem reader_claim code with its intended purpose -> 200 OK!
    c_reader = _pair_client(
        app, code=reader_cred.code, purpose="reader_claim", client_ip="10.0.0.2"
    )
    assert c_reader is not None

    # And redeem callback_recovery code on the callback recovery endpoint -> 200 OK!
    c_voice = TestClient(app)
    r_cb = c_voice.post(
        "/api/voice/callback-recovery",
        json={
            "incoming_call_sid": "CA_RECOVERY_OK",
            "plant_did": "+15553334444",
            "code": cb_cred.code,
        },
    )
    assert r_cb.status_code == 200
    assert r_cb.json()["job_id"] == "job-purpose"
    app.state.conn.close()


# ======================================================================
# 3. AT-09: Callback Recovery Isolation (simultaneous A/B, 3 wrong tries,
#    non-consuming active-prior-call conflict, concurrent single-winner,
#    replay failure, D2 safety hold retention)
# ======================================================================


def test_at09_callback_recovery_isolation_conflict_race_and_d2_retention(tmp_path: Path) -> None:
    db_path = tmp_path / "at09.db"
    conn = init_db(db_path)
    acl = SQLiteACLStore(conn, hmac_secret=TEST_SECRET)

    # Simultaneous jobs A (active prior call + D2 safety hold) and B (idle)
    _seed_incident(
        conn,
        job_id="job-rec-A",
        plant_did="+15557778888",
        active_call_sid="CA_PRIOR_STILL_LIVE",
        safety_tier=int(SafetyTier.HAZARD_ISOLATION_REQUIRED),
        safety_version=2,
        hazard_active=1,
    )
    _seed_incident(
        conn,
        job_id="job-rec-B",
        plant_did="+15557778888",
        active_call_sid=None,
        safety_tier=int(SafetyTier.WARN),
        safety_version=1,
        hazard_active=0,
    )

    code_a = acl.issue_callback_recovery_code("job-rec-A", "+15557778888", code="246810")
    code_b = acl.issue_callback_recovery_code("job-rec-B", "+15557778888", code="135790")

    # 3 wrong attempts on bad_call_sid lock ONLY that call (0 debit to jobs A & B)
    r1 = acl.redeem_callback_recovery(
        incoming_recovery_call_sid="CA_BAD_CALL", plant_did="+15557778888", code="000001"
    )
    assert r1.status_code == 403
    r2 = acl.redeem_callback_recovery(
        incoming_recovery_call_sid="CA_BAD_CALL", plant_did="+15557778888", code="000002"
    )
    assert r2.status_code == 403
    r3 = acl.redeem_callback_recovery(
        incoming_recovery_call_sid="CA_BAD_CALL", plant_did="+15557778888", code="000003"
    )
    assert r3.status_code == 429 and r3.locked is True
    # Even valid code on locked call is rejected 429
    r4 = acl.redeem_callback_recovery(
        incoming_recovery_call_sid="CA_BAD_CALL", plant_did="+15557778888", code=code_b.code
    )
    assert r4.status_code == 429 and r4.locked is True

    # Active prior call conflict on job A is NON-CONSUMING (code stays 'active')
    r_conflict = acl.redeem_callback_recovery(
        incoming_recovery_call_sid="CA_NEW_A", plant_did="+15557778888", code=code_a.code
    )
    assert r_conflict.ok is False
    assert r_conflict.status_code == 409
    assert r_conflict.error == "active_call_conflict"
    assert r_conflict.code_consumed is False

    # Confirm code_a is still active in SQLite
    row_a = conn.execute(
        "SELECT status FROM auth_credentials WHERE credential_id = ?", (code_a.credential_id,)
    ).fetchone()
    assert row_a["status"] == "active"

    # Prior call disconnects -> now job A's code can be redeemed and retains D2 safety hold!
    with transaction(conn, immediate=True):
        conn.execute("UPDATE incidents SET active_call_sid = NULL WHERE job_id = 'job-rec-A'")

    r_ok_a = acl.redeem_callback_recovery(
        incoming_recovery_call_sid="CA_NEW_A", plant_did="+15557778888", code=code_a.code
    )
    assert r_ok_a.ok is True
    assert r_ok_a.status_code == 200
    assert r_ok_a.job_id == "job-rec-A"
    assert r_ok_a.safety_tier == SafetyTier.HAZARD_ISOLATION_REQUIRED
    assert r_ok_a.safety_version == 2
    assert r_ok_a.hazard_active is True

    # Replay of consumed code_a fails 409
    r_replay = acl.redeem_callback_recovery(
        incoming_recovery_call_sid="CA_REPLAY_A", plant_did="+15557778888", code=code_a.code
    )
    assert r_replay.ok is False
    assert r_replay.status_code == 409

    # Concurrent single-winner race on job B across 2 threads with separate connections
    results: list[int] = []
    barrier = threading.Barrier(2)

    def _race_worker(call_sid: str) -> None:
        t_conn = get_connection(db_path)
        t_acl = SQLiteACLStore(t_conn, hmac_secret=TEST_SECRET)
        try:
            barrier.wait()
            res = t_acl.redeem_callback_recovery(
                incoming_recovery_call_sid=call_sid,
                plant_did="+15557778888",
                code=code_b.code,
            )
            results.append(res.status_code)
        finally:
            t_conn.close()

    t1 = threading.Thread(target=_race_worker, args=("CA_RACE_1",))
    t2 = threading.Thread(target=_race_worker, args=("CA_RACE_2",))
    t1.start()
    t2.start()
    t1.join()
    t2.join()

    assert sorted(results) == [200, 409]
    conn.close()


# ======================================================================
# 4. Orthogonal E13a/E13b, Bidirectional 403, Private Edit Rev 13,
#    Stale 409, New Hazard v2->v3, Per-Audience Revocation <= 250 ms,
#    and 9 Canonical SSE Events
# ======================================================================


def test_orthogonal_releases_bidirectional_403_rev13_stale_409_and_hazard_v2_v3(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "reporting.db"
    app = create_app(db_path, hmac_secret=TEST_SECRET)
    _seed_incident(
        app.state.conn,
        job_id="job-ortho",
        job_revision=12,
        safety_tier=int(SafetyTier.WARN),
        safety_version=2,
        hazard_active=0,
    )
    _seed_observation(
        app.state.conn,
        obs_id="obs-12",
        job_id="job-ortho",
        rev=12,
        text="Verified DC bus voltage 680 VDC at Rev 12",
        fact_domain="measurement",
    )

    acl: SQLiteACLStore = app.state.field.acl_store
    owner_code = acl.issue_owner_pair_code("job-ortho", code="101010").code
    owner_client = _pair_client(app, code=owner_code, purpose="owner_pair")

    # Owner issues reader claim codes for BOTH shift_reader and management_reader
    r_sc = owner_client.post(
        "/api/field/sheets/job-ortho/reader-claim-code", json={"role": "shift_reader"}
    )
    assert r_sc.status_code == 200
    shift_client = _pair_client(app, code=r_sc.json()["code"], purpose="reader_claim")

    r_mc = owner_client.post(
        "/api/field/sheets/job-ortho/reader-claim-code", json={"role": "management_reader"}
    )
    assert r_mc.status_code == 200
    mgmt_client = _pair_client(app, code=r_mc.json()["code"], purpose="reader_claim")

    # Before any release, BOTH readers get 403
    assert shift_client.get("/api/field/sheets/job-ortho/snapshot").status_code == 403
    assert mgmt_client.get("/api/field/sheets/job-ortho/snapshot").status_code == 403

    # Release E13a ONLY -> shift_reader gets 200, management_reader STILL gets 403!
    assert (
        owner_client.post(
            "/api/field/sheets/job-ortho/share-shift", json={"expected_rev": 12}
        ).status_code
        == 200
    )
    snap_shift = shift_client.get("/api/field/sheets/job-ortho/snapshot")
    assert snap_shift.status_code == 200
    assert snap_shift.json()["pinned_rev"] == 12
    assert mgmt_client.get("/api/field/sheets/job-ortho/snapshot").status_code == 403

    # Release E13b -> management_reader now gets 200
    assert (
        owner_client.post(
            "/api/field/sheets/job-ortho/approve-management-report", json={"expected_rev": 12}
        ).status_code
        == 200
    )
    snap_mgmt = mgmt_client.get("/api/field/sheets/job-ortho/snapshot")
    assert snap_mgmt.status_code == 200
    assert snap_mgmt.json()["pinned_rev"] == 12

    # Reverse isolation check on a second job: E13b ONLY -> mgmt 200, shift 403!
    _seed_incident(app.state.conn, job_id="job-rev-iso", job_revision=5)
    o2 = _pair_client(
        app, code=acl.issue_owner_pair_code("job-rev-iso", code="202020").code, purpose="owner_pair"
    )
    sc2 = o2.post(
        "/api/field/sheets/job-rev-iso/reader-claim-code", json={"role": "shift_reader"}
    ).json()["code"]
    mc2 = o2.post(
        "/api/field/sheets/job-rev-iso/reader-claim-code", json={"role": "management_reader"}
    ).json()["code"]
    s2_client = _pair_client(app, code=sc2, purpose="reader_claim")
    m2_client = _pair_client(app, code=mc2, purpose="reader_claim")
    assert (
        o2.post(
            "/api/field/sheets/job-rev-iso/approve-management-report", json={"expected_rev": 5}
        ).status_code
        == 200
    )
    assert m2_client.get("/api/field/sheets/job-rev-iso/snapshot").status_code == 200
    assert s2_client.get("/api/field/sheets/job-rev-iso/snapshot").status_code == 403

    # Later private edit (Rev 12 -> Rev 13) NEVER inherits prior approval
    app.state.field.reporting.record_private_edit(
        "job-ortho",
        "PRIVATE_REV13_DRAFT_NOTE_DO_NOT_LEAK",
        scope=ObservationScope.INCIDENT,
        fact_domain="general",
    )
    owner_snap_13 = owner_client.get("/api/field/sheets/job-ortho/snapshot").json()
    assert owner_snap_13["pinned_rev"] == 13
    assert owner_snap_13["release_state"]["content_confirmation_state"] == "unconfirmed_draft"

    # Shift & Management readers stay pinned at Rev 12 and NEVER see Rev 13 private edit
    shift_text = json.dumps(shift_client.get("/api/field/sheets/job-ortho/snapshot").json())
    mgmt_text = json.dumps(mgmt_client.get("/api/field/sheets/job-ortho/snapshot").json())
    assert "PRIVATE_REV13_DRAFT_NOTE_DO_NOT_LEAK" not in shift_text
    assert "PRIVATE_REV13_DRAFT_NOTE_DO_NOT_LEAK" not in mgmt_text

    # Stale 409 when trying to release with old expected_rev=12
    assert (
        owner_client.post(
            "/api/field/sheets/job-ortho/share-shift", json={"expected_rev": 12}
        ).status_code
        == 409
    )
    assert (
        owner_client.post(
            "/api/field/sheets/job-ortho/approve-management-report", json={"expected_rev": 12}
        ).status_code
        == 409
    )

    # New hazard escalation v2 -> v3 immediately reflected in live safety header
    inc_v3 = app.state.field.reporting.escalate_hazard(
        "job-ortho",
        SafetyTier.HAZARD_TERMINAL,
        "Arc flash hazard detected on line-side breaker",
    )
    assert inc_v3.safety_version == 3
    assert inc_v3.safety_tier == SafetyTier.HAZARD_TERMINAL
    mgmt_v3 = mgmt_client.get("/api/field/sheets/job-ortho/snapshot").json()
    assert mgmt_v3["safety_header"]["safety_version"] == 3
    assert mgmt_v3["safety_header"]["safety_tier"] == int(SafetyTier.HAZARD_TERMINAL)
    assert mgmt_v3["safety_header"]["restart_authorized"] is False

    # Per-audience revocation: revoking shift leaves management completely active!
    r_rev = owner_client.post("/api/field/sheets/job-ortho/revoke", json={"audience": "shift"})
    assert r_rev.status_code == 200
    assert shift_client.get("/api/field/sheets/job-ortho/snapshot").status_code == 403
    assert mgmt_client.get("/api/field/sheets/job-ortho/snapshot").status_code == 200
    app.state.conn.close()


@pytest.mark.asyncio
async def test_sse_broker_9_canonical_events_heartbeat_and_revocation_under_250ms() -> None:
    assert len(CANONICAL_SSE_EVENTS) == 9
    broker = SSEBroker(heartbeat_interval_s=0.05)
    header = SafetyHeader(safety_tier=2, safety_version=2, job_revision=12, hazard_active=True)

    stream = broker.subscribe(
        job_id="job-sse",
        role=ACLRole.SHIFT_READER,
        session_hmac="sess_shift_1",
        initial_snapshot={"job_id": "job-sse", "pinned_rev": 12},
        safety_header=header,
    )

    # 1. Initial snapshot frame with uniform safety header
    first_frame = await stream.__anext__()
    assert "event: snapshot\n" in first_frame
    first_data = json.loads(first_frame.split("data: ", 1)[1].strip())
    assert first_data["safety_tier"] == 2
    assert first_data["safety_version"] == 2
    assert first_data["job_revision"] == 12

    # 2. Heartbeat frame with uniform safety header
    hb_frame = await asyncio.wait_for(stream.__anext__(), timeout=0.5)
    assert "event: heartbeat\n" in hb_frame
    hb_data = json.loads(hb_frame.split("data: ", 1)[1].strip())
    assert hb_data["safety_version"] == 2
    assert hb_data["job_revision"] == 12

    # 3. Publish a safety_hold_updated event (v2 -> v3)
    v3_header = SafetyHeader(safety_tier=4, safety_version=3, job_revision=13, hazard_active=True)
    broker.publish("job-sse", "safety_hold_updated", v3_header, {"reason": "arc_flash"})
    upd_frame = await asyncio.wait_for(stream.__anext__(), timeout=0.5)
    assert "event: safety_hold_updated\n" in upd_frame
    upd_data = json.loads(upd_frame.split("data: ", 1)[1].strip())
    assert upd_data["safety_tier"] == 4
    assert upd_data["safety_version"] == 3

    # 4. Session revocation kill <= 250 ms
    t0 = time.perf_counter()
    killed = broker.revoke("job-sse", role=ACLRole.SHIFT_READER, safety_header=v3_header)
    assert killed == 1
    rev_frame = await asyncio.wait_for(stream.__anext__(), timeout=0.25)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    assert elapsed_ms <= 250.0, f"Revocation took {elapsed_ms:.1f} ms (> 250 ms)"
    assert "event: session_revoked\n" in rev_frame

    # Stream must terminate immediately after session_revoked
    with pytest.raises(StopAsyncIteration):
        await asyncio.wait_for(stream.__anext__(), timeout=0.25)


def test_field_sse_stream_route_bidirectional_403_and_snapshot_frame(tmp_path: Path) -> None:
    app = create_app(tmp_path / "sse_route.db", hmac_secret=TEST_SECRET, heartbeat_interval_s=0.05)
    _seed_incident(
        app.state.conn,
        job_id="job-stream",
        job_revision=7,
        safety_tier=int(SafetyTier.HAZARD_ISOLATION_REQUIRED),
        safety_version=2,
        hazard_active=1,
    )
    acl: SQLiteACLStore = app.state.field.acl_store
    owner = _pair_client(
        app, code=acl.issue_owner_pair_code("job-stream", code="808080").code, purpose="owner_pair"
    )
    shift_code = owner.post(
        "/api/field/sheets/job-stream/reader-claim-code", json={"role": "shift_reader"}
    ).json()["code"]
    mgmt_code = owner.post(
        "/api/field/sheets/job-stream/reader-claim-code", json={"role": "management_reader"}
    ).json()["code"]
    shift_client = _pair_client(app, code=shift_code, purpose="reader_claim")
    mgmt_client = _pair_client(app, code=mgmt_code, purpose="reader_claim")

    # Before E13a/E13b, BOTH readers are blocked 403 on /stream
    assert shift_client.get("/api/field/sheets/job-stream/stream?max_events=1").status_code == 403
    assert mgmt_client.get("/api/field/sheets/job-stream/stream?max_events=1").status_code == 403

    # Release E13a ONLY -> shift stream succeeds with snapshot + heartbeat, mgmt still 403
    assert (
        owner.post("/api/field/sheets/job-stream/share-shift", json={"expected_rev": 7}).status_code
        == 200
    )
    assert mgmt_client.get("/api/field/sheets/job-stream/stream?max_events=1").status_code == 403

    r_stream = shift_client.get("/api/field/sheets/job-stream/stream?max_events=2")
    assert r_stream.status_code == 200
    assert "text/event-stream" in r_stream.headers.get("content-type", "")
    assert "event: snapshot\n" in r_stream.text
    assert "event: heartbeat\n" in r_stream.text
    assert '"safety_tier":3' in r_stream.text
    assert '"safety_version":2' in r_stream.text
    assert '"job_revision":7' in r_stream.text
    app.state.conn.close()


# ======================================================================
# 5. C1-D1 Generic 1-Line Withdrawal Note & FF-12 Adversarial Leakage Probes
# ======================================================================


def test_c1_d1_and_ff12_adversarial_leakage_probes(tmp_path: Path) -> None:
    db_path = tmp_path / "leakage.db"
    app = create_app(db_path, hmac_secret=TEST_SECRET)
    _seed_incident(
        app.state.conn,
        job_id="job-c1d1",
        job_revision=12,
        retired_equipment_flag=1,
        confirmed_vendor="Allen-Bradley",
        confirmed_model="PowerFlex 525",
        confirmed_code="F007",
    )

    # Active verified finding
    _seed_observation(
        app.state.conn,
        obs_id="obs-active-1",
        job_id="job-c1d1",
        rev=12,
        status="active",
        fact_domain="measurement",
        text="Confirmed F007 DC bus overvoltage on Line 2 PowerFlex 525",
    )
    # Retired misidentified drive observation
    _seed_observation(
        app.state.conn,
        obs_id="obs-retired-1",
        job_id="job-c1d1",
        rev=10,
        status="retired",
        fact_domain="retired_equipment",
        text="SECRET_RETIRED_YASKAWA_GA800_MISIDENTIFIED",
    )
    # Adversarial FF-12 leakage traps (raw transcript, coaching, shift-only)
    _seed_observation(
        app.state.conn,
        obs_id="obs-raw-1",
        job_id="job-c1d1",
        rev=11,
        status="active",
        fact_domain="raw_transcript",
        text="RAW_TRANSCRIPT_UTTERANCE_NEVER_IN_MANAGEMENT",
    )
    _seed_observation(
        app.state.conn,
        obs_id="obs-coach-1",
        job_id="job-c1d1",
        rev=11,
        status="active",
        fact_domain="coaching",
        text="COACHING_TIP_CHECK_METER_LEADS_NEVER_IN_MANAGEMENT",
    )
    _seed_observation(
        app.state.conn,
        obs_id="obs-shift-1",
        job_id="job-c1d1",
        rev=11,
        status="active",
        fact_domain="shift_only",
        text="SHIFT_ONLY_NOTE_LOCKER_KEY_NEVER_IN_MANAGEMENT",
    )

    # Attach D7 verified OEM manual citation
    app.state.field.citations_by_job["job-c1d1"] = [
        EvidenceRecord(
            entry_id="ab-pf525-f007",
            vendor="Allen-Bradley",
            model="PowerFlex 525",
            fault_code="F007",
            manual_number="520-UM001",
            manual_revision="Rev M",
            printed_page=142,
            summary="Verify AC line voltage and deceleration ramp time for F007 overvoltage.",
            official_pdf_url="https://literature.rockwellautomation.com/idc/groups/literature/documents/um/520-um001_-en-e.pdf",
        )
    ]

    acl: SQLiteACLStore = app.state.field.acl_store
    owner = _pair_client(
        app, code=acl.issue_owner_pair_code("job-c1d1", code="414141").code, purpose="owner_pair"
    )
    assert (
        owner.post("/api/field/sheets/job-c1d1/share-shift", json={"expected_rev": 12}).status_code
        == 200
    )
    assert (
        owner.post(
            "/api/field/sheets/job-c1d1/approve-management-report", json={"expected_rev": 12}
        ).status_code
        == 200
    )

    shift_code = owner.post(
        "/api/field/sheets/job-c1d1/reader-claim-code", json={"role": "shift_reader"}
    ).json()["code"]
    mgmt_code = owner.post(
        "/api/field/sheets/job-c1d1/reader-claim-code", json={"role": "management_reader"}
    ).json()["code"]

    shift_client = _pair_client(app, code=shift_code, purpose="reader_claim")
    mgmt_client = _pair_client(app, code=mgmt_code, purpose="reader_claim")

    tech_snap = shift_client.get("/api/field/sheets/job-c1d1/snapshot").json()
    mgmt_snap = mgmt_client.get("/api/field/sheets/job-c1d1/snapshot").json()

    # Tech view (§8.1.1): includes EXACT generic 1-line withdrawal note, ZERO retired drive name!
    assert tech_snap["view"] == "technician_passdown"
    assert tech_snap["retired_equipment_note"] == C1_D1_RETIRED_EQUIPMENT_NOTE
    assert "SECRET_RETIRED_YASKAWA_GA800_MISIDENTIFIED" not in json.dumps(tech_snap)
    assert len(tech_snap["citations"]) == 1
    assert tech_snap["citations"][0]["manual_number"] == "520-UM001"

    # Management view (§8.1.2): 0 raw transcript, 0 coaching, 0 shift-only, 0 retired details!
    assert mgmt_snap["view"] == "management_summary"
    assert "retired_equipment_note" not in mgmt_snap
    mgmt_dump = json.dumps(mgmt_snap)
    for forbidden in (
        "RAW_TRANSCRIPT_UTTERANCE_NEVER_IN_MANAGEMENT",
        "COACHING_TIP_CHECK_METER_LEADS_NEVER_IN_MANAGEMENT",
        "SHIFT_ONLY_NOTE_LOCKER_KEY_NEVER_IN_MANAGEMENT",
        "SECRET_RETIRED_YASKAWA_GA800_MISIDENTIFIED",
        C1_D1_RETIRED_EQUIPMENT_NOTE,
    ):
        assert forbidden not in mgmt_dump
    assert "Confirmed F007 DC bus overvoltage" in mgmt_dump
    app.state.conn.close()


# ======================================================================
# 6. Companion UI Assets, FactoryLM Token Compliance & Hard Boundaries
# ======================================================================


def test_companion_ui_assets_and_hard_boundaries(tmp_path: Path, egress_audit_log) -> None:
    app = create_app(tmp_path / "ui.db", hmac_secret=TEST_SECRET)
    client = TestClient(app)

    assert client.get("/health").status_code == 200

    html = client.get("/companion/join").text
    css = client.get("/companion/assets/companion.css").text
    js = client.get("/companion/assets/companion.js").text

    # UI contract checks
    assert "tech-passdown-view" in html
    assert "management-summary-view" in html
    assert "d7-citations-section" in html
    assert "performance.now()" in js
    assert "WATCHDOG_TIMEOUT_MS = 15000" in js
    assert "visibilitychange" in js
    assert ".inert = true" in js
    assert "mergeSnapshot" in js
    assert "URLSearchParams" not in js

    # FactoryLM token compliance: zero hardcoded hex outside :root block
    css_after_root = css.split("}", 1)[1]
    assert re.search(r"#[0-9a-fA-F]{3,8}\b", css_after_root) is None

    # Hard boundary: zero forbidden vendor strings across owned files
    pkg_root = Path(__file__).resolve().parent.parent
    owned_paths = [
        pkg_root / "src/mira_voice/acl_auth.py",
        pkg_root / "src/mira_voice/reporting.py",
        pkg_root / "src/mira_voice/sse_broker.py",
        pkg_root / "src/mira_voice/routes_field.py",
        pkg_root / "src/mira_voice/app.py",
        pkg_root / "web/companion/index.html",
        pkg_root / "web/companion/companion.js",
        pkg_root / "web/companion/companion.css",
    ]
    for p in owned_paths:
        content = p.read_text(encoding="utf-8").lower()
        assert "anthropic" not in content, f"Forbidden string in {p}"
        assert "claude" not in content, f"Forbidden string in {p}"

    assert egress_audit_log.outbound_allowed_count == 0
    app.state.conn.close()
