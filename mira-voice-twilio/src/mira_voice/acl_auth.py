"""Durable SQLite ACL, PIN, shared-Wi-Fi pairing, and callback recovery store (D6, BD-6, AT-09)."""

from __future__ import annotations

import hashlib
import hmac
import secrets
import sqlite3
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Optional, Sequence

from mira_voice.db import transaction
from mira_voice.interfaces import ACLRole, CredentialPurpose, SafetyTier

JOIN_CHALLENGE_MAX_FAILS = 3
CLIENT_IP_MAX_FAILS = 30
RECOVERY_CALL_MAX_FAILS = 3
RATE_LIMIT_WINDOW_SECONDS = 900  # 15 minutes
DEFAULT_CALLBACK_TTL_HOURS = 24
DEFAULT_PAIR_TTL_SECONDS = 900

JOIN_CHALLENGE_COOKIE_NAME = "mira_join_challenge"
SESSION_COOKIE_NAME = "mira_session"


def _utc_now(now: Optional[datetime] = None) -> datetime:
    if now is None:
        return datetime.now(timezone.utc)
    if now.tzinfo is None:
        return now.replace(tzinfo=timezone.utc)
    return now.astimezone(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat()


def compute_hmac(secret: bytes, namespace: str, value: str) -> str:
    """Compute a domain-separated SHA-256 HMAC hex digest."""
    msg = f"{namespace}:{value}".encode("utf-8")
    return hmac.new(secret, msg, hashlib.sha256).hexdigest()


@dataclass(frozen=True)
class PlantDirectoryEntry:
    """Non-authenticating plant directory record (BD-6: DID selects directory ONLY)."""

    plant_did: str
    plant_name: str
    timezone: Optional[str]
    timezone_verified: bool


@dataclass(frozen=True)
class IssuedCredential:
    """Single-use credential issuance record (plaintext code returned once to issuer)."""

    credential_id: str
    code: str
    purpose: CredentialPurpose
    job_id: str
    plant_did: str
    expires_at: str
    target_role: ACLRole


@dataclass(frozen=True)
class PairResult:
    """Outcome of a companion pairing or reader-claim attempt (D6, AT-15)."""

    ok: bool
    status_code: int
    error: Optional[str] = None
    retry_after: Optional[int] = None
    job_id: Optional[str] = None
    role: Optional[ACLRole] = None
    session_token: Optional[str] = None
    session_hmac: Optional[str] = None
    grant_id: Optional[str] = None


@dataclass(frozen=True)
class CallbackRecoveryResult:
    """Outcome of an AT-09 callback recovery redemption attempt."""

    ok: bool
    status_code: int
    error: Optional[str] = None
    job_id: Optional[str] = None
    safety_tier: Optional[SafetyTier] = None
    safety_version: Optional[int] = None
    hazard_active: Optional[bool] = None
    code_consumed: bool = False
    locked: bool = False


class SQLiteACLStore:
    """Durable SQLite implementation of ACLStore + BD-6 / D6 / AT-09 / AT-15 auth controls."""

    def __init__(
        self,
        conn: sqlite3.Connection,
        *,
        hmac_secret: Optional[bytes] = None,
    ) -> None:
        self.conn = conn
        self._secret = hmac_secret if hmac_secret is not None else secrets.token_bytes(32)

    # ------------------------------------------------------------------
    # Signed cookies & session HMAC helpers
    # ------------------------------------------------------------------

    def issue_join_challenge_cookie(self, *, now: Optional[datetime] = None) -> tuple[str, str]:
        """Issue a fresh signed join challenge cookie value (no URL tokens)."""
        challenge_id = f"jc_{secrets.token_urlsafe(16)}"
        issued_ts = str(int(_utc_now(now).timestamp()))
        payload = f"{challenge_id}.{issued_ts}"
        sig = compute_hmac(self._secret, "join_challenge_cookie", payload)
        return challenge_id, f"{payload}.{sig}"

    def verify_join_challenge_cookie(self, cookie_value: Optional[str]) -> Optional[str]:
        """Verify signed join challenge cookie in constant time; return challenge_id or None."""
        if not cookie_value:
            return None
        parts = cookie_value.split(".")
        if len(parts) != 3:
            return None
        challenge_id, issued_ts, provided_sig = parts
        if not challenge_id or not issued_ts.isdigit():
            return None
        expected_sig = compute_hmac(
            self._secret, "join_challenge_cookie", f"{challenge_id}.{issued_ts}"
        )
        if not hmac.compare_digest(expected_sig, provided_sig):
            return None
        return challenge_id

    def issue_session_token(self) -> tuple[str, str]:
        """Mint a fresh signed session cookie value and its stored HMAC."""
        raw = secrets.token_urlsafe(24)
        sig = compute_hmac(self._secret, "session_cookie", raw)
        cookie_val = f"{raw}.{sig}"
        session_hmac = self.session_hmac_from_cookie(cookie_val)
        assert session_hmac is not None
        return cookie_val, session_hmac

    def session_hmac_from_cookie(self, cookie_value: Optional[str]) -> Optional[str]:
        """Validate a signed session cookie and derive its stored session_hmac."""
        if not cookie_value:
            return None
        parts = cookie_value.split(".")
        if len(parts) != 2:
            return None
        raw, provided_sig = parts
        if not raw:
            return None
        expected_sig = compute_hmac(self._secret, "session_cookie", raw)
        if not hmac.compare_digest(expected_sig, provided_sig):
            return None
        return compute_hmac(self._secret, "session_hmac", raw)

    # ------------------------------------------------------------------
    # Plant directory & PIN verification (BD-6)
    # ------------------------------------------------------------------

    def register_plant(
        self,
        plant_did: str,
        plant_name: str,
        pin: str,
        *,
        plant_timezone: Optional[str] = None,
        timezone_verified: bool = False,
        now: Optional[datetime] = None,
    ) -> None:
        """Register or update a plant directory entry with an HMAC-protected PIN."""
        pin_hmac = compute_hmac(self._secret, f"plant_pin:{plant_did}", pin)
        ts = _iso(_utc_now(now))
        with transaction(self.conn, immediate=True):
            self.conn.execute(
                """
                INSERT INTO plant_directory
                    (plant_did, plant_name, pin_hmac, timezone, timezone_verified, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(plant_did) DO UPDATE SET
                    plant_name = excluded.plant_name,
                    pin_hmac = excluded.pin_hmac,
                    timezone = excluded.timezone,
                    timezone_verified = excluded.timezone_verified
                """,
                (plant_did, plant_name, pin_hmac, plant_timezone, int(timezone_verified), ts),
            )

    def lookup_plant(self, plant_did: str) -> Optional[PlantDirectoryEntry]:
        """Select plant directory metadata ONLY — NEVER authenticates caller (BD-6)."""
        row = self.conn.execute(
            """
            SELECT plant_did, plant_name, timezone, timezone_verified
            FROM plant_directory
            WHERE plant_did = ?
            """,
            (plant_did,),
        ).fetchone()
        if row is None:
            return None
        return PlantDirectoryEntry(
            plant_did=row["plant_did"],
            plant_name=row["plant_name"],
            timezone=row["timezone"],
            timezone_verified=bool(row["timezone_verified"]),
        )

    def verify_plant_pin(
        self,
        plant_did: str,
        pin: Optional[str],
        *,
        now: Optional[datetime] = None,
    ) -> bool:
        """Verify plant PIN in constant time using hmac.compare_digest (BD-6)."""
        ts = _iso(_utc_now(now))
        row = self.conn.execute(
            "SELECT pin_hmac FROM plant_directory WHERE plant_did = ?",
            (plant_did,),
        ).fetchone()

        verified = False
        if row is not None and pin is not None and pin != "":
            candidate = compute_hmac(self._secret, f"plant_pin:{plant_did}", pin)
            verified = hmac.compare_digest(row["pin_hmac"], candidate)

        with transaction(self.conn, immediate=True):
            self.conn.execute(
                """
                INSERT INTO auth_attempt_ledger (scope_type, scope_key, outcome, created_at)
                VALUES ('plant_did', ?, ?, ?)
                """,
                (plant_did, "succeeded" if verified else "failed", ts),
            )
        return verified

    # ------------------------------------------------------------------
    # Credential issuance (owner_pair, reader_claim, callback_recovery)
    # ------------------------------------------------------------------

    def issue_owner_pair_code(
        self,
        job_id: str,
        plant_did: str = "",
        *,
        code: Optional[str] = None,
        ttl_seconds: int = DEFAULT_PAIR_TTL_SECONDS,
        created_call_sid: Optional[str] = None,
        now: Optional[datetime] = None,
    ) -> IssuedCredential:
        """Issue a single-use owner pairing code."""
        return self._issue_credential(
            purpose=CredentialPurpose.OWNER_PAIR,
            target_role=ACLRole.OWNER,
            job_id=job_id,
            plant_did=plant_did,
            code=code,
            ttl=timedelta(seconds=ttl_seconds),
            created_call_sid=created_call_sid,
            now=now,
        )

    def issue_reader_claim_code(
        self,
        job_id: str,
        role: ACLRole,
        plant_did: str = "",
        *,
        code: Optional[str] = None,
        ttl_seconds: int = DEFAULT_PAIR_TTL_SECONDS,
        created_call_sid: Optional[str] = None,
        now: Optional[datetime] = None,
    ) -> IssuedCredential:
        """Issue a single-use reader claim code scoped to shift_reader or management_reader."""
        if role not in (ACLRole.SHIFT_READER, ACLRole.MANAGEMENT_READER):
            raise ValueError("reader_claim code requires shift_reader or management_reader role")
        return self._issue_credential(
            purpose=CredentialPurpose.READER_CLAIM,
            target_role=role,
            job_id=job_id,
            plant_did=plant_did,
            code=code,
            ttl=timedelta(seconds=ttl_seconds),
            created_call_sid=created_call_sid,
            now=now,
        )

    def issue_callback_recovery_code(
        self,
        job_id: str,
        plant_did: str,
        *,
        code: Optional[str] = None,
        ttl_hours: int = DEFAULT_CALLBACK_TTL_HOURS,
        created_call_sid: Optional[str] = None,
        now: Optional[datetime] = None,
    ) -> IssuedCredential:
        """Issue an AT-09 callback recovery code (0 Caller ID binding, 24h TTL)."""
        return self._issue_credential(
            purpose=CredentialPurpose.CALLBACK_RECOVERY,
            target_role=ACLRole.OWNER,
            job_id=job_id,
            plant_did=plant_did,
            code=code,
            ttl=timedelta(hours=ttl_hours),
            created_call_sid=created_call_sid,
            now=now,
        )

    def _issue_credential(
        self,
        *,
        purpose: CredentialPurpose,
        target_role: ACLRole,
        job_id: str,
        plant_did: str,
        code: Optional[str],
        ttl: timedelta,
        created_call_sid: Optional[str],
        now: Optional[datetime],
    ) -> IssuedCredential:
        now_dt = _utc_now(now)
        expires_at = _iso(now_dt + ttl)
        created_at = _iso(now_dt)
        raw_code = code if code is not None else f"{secrets.randbelow(900000) + 100000}"
        code_hmac = compute_hmac(self._secret, "credential_code", raw_code.strip())
        credential_id = f"{purpose.value}:{target_role.value}:{uuid.uuid4().hex}"

        with transaction(self.conn, immediate=True):
            self.conn.execute(
                """
                INSERT INTO auth_credentials (
                    credential_id, code_hmac, purpose, job_id, plant_did,
                    status, expires_at, created_call_sid, created_at, consumed_at
                )
                VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL)
                """,
                (
                    credential_id,
                    code_hmac,
                    purpose.value,
                    job_id,
                    plant_did,
                    expires_at,
                    created_call_sid,
                    created_at,
                ),
            )
        return IssuedCredential(
            credential_id=credential_id,
            code=raw_code,
            purpose=purpose,
            job_id=job_id,
            plant_did=plant_did,
            expires_at=expires_at,
            target_role=target_role,
        )

    @staticmethod
    def _role_from_credential_id(credential_id: str, purpose: CredentialPurpose) -> ACLRole:
        parts = credential_id.split(":", 2)
        if len(parts) >= 2:
            try:
                return ACLRole(parts[1])
            except ValueError:
                pass
        return ACLRole.OWNER if purpose == CredentialPurpose.OWNER_PAIR else ACLRole.SHIFT_READER

    # ------------------------------------------------------------------
    # Shared Plant Wi-Fi Pairing (D6, AT-15)
    # ------------------------------------------------------------------

    def _count_recent_failures(self, scope_type: str, scope_key: str, cutoff_iso: str) -> int:
        row = self.conn.execute(
            """
            SELECT COUNT(*) AS cnt
            FROM auth_attempt_ledger
            WHERE scope_type = ?
              AND scope_key = ?
              AND outcome = 'failed'
              AND created_at >= ?
            """,
            (scope_type, scope_key, cutoff_iso),
        ).fetchone()
        return int(row["cnt"]) if row is not None else 0

    def pair_with_code(
        self,
        *,
        challenge_id: str,
        client_ip: str,
        code: str,
        purpose: CredentialPurpose,
        now: Optional[datetime] = None,
    ) -> PairResult:
        """Redeem owner_pair or reader_claim code with D6/AT-15 rate limits and purpose checks."""
        if purpose not in (CredentialPurpose.OWNER_PAIR, CredentialPurpose.READER_CLAIM):
            return PairResult(ok=False, status_code=403, error="invalid_purpose")

        now_dt = _utc_now(now)
        now_iso = _iso(now_dt)
        cutoff_iso = _iso(now_dt - timedelta(seconds=RATE_LIMIT_WINDOW_SECONDS))
        code_hmac = compute_hmac(self._secret, "credential_code", code.strip())

        with transaction(self.conn, immediate=True):
            # 1. Check counters BEFORE lookup (explicit 429-before-403 precedence).
            challenge_fails = self._count_recent_failures(
                "join_challenge", challenge_id, cutoff_iso
            )
            ip_fails = self._count_recent_failures("client_ip", client_ip, cutoff_iso)
            if challenge_fails >= JOIN_CHALLENGE_MAX_FAILS or ip_fails >= CLIENT_IP_MAX_FAILS:
                return PairResult(
                    ok=False,
                    status_code=429,
                    retry_after=RATE_LIMIT_WINDOW_SECONDS,
                    error="rate_limited",
                )

            # 2. Purpose-scoped atomic single-use consumption (rowcount == 1).
            cursor = self.conn.execute(
                """
                UPDATE auth_credentials
                SET status = 'consumed', consumed_at = ?
                WHERE code_hmac = ?
                  AND purpose = ?
                  AND status = 'active'
                  AND expires_at > ?
                """,
                (now_iso, code_hmac, purpose.value, now_iso),
            )

            if cursor.rowcount == 1:
                row = self.conn.execute(
                    """
                    SELECT credential_id, job_id
                    FROM auth_credentials
                    WHERE code_hmac = ? AND purpose = ?
                    """,
                    (code_hmac, purpose.value),
                ).fetchone()
                assert row is not None
                role = self._role_from_credential_id(row["credential_id"], purpose)
                job_id = str(row["job_id"])

                self.conn.execute(
                    """
                    INSERT INTO auth_attempt_ledger (scope_type, scope_key, outcome, created_at)
                    VALUES ('join_challenge', ?, 'succeeded', ?)
                    """,
                    (challenge_id, now_iso),
                )

                session_token, session_hmac = self.issue_session_token()
                grant_id = f"grant_{uuid.uuid4().hex}"
                self.conn.execute(
                    """
                    INSERT INTO job_acl_grants
                        (grant_id, session_hmac, job_id, role, expires_at, created_at, revoked_at)
                    VALUES (?, ?, ?, ?, NULL, ?, NULL)
                    """,
                    (grant_id, session_hmac, job_id, role.value, now_iso),
                )
                return PairResult(
                    ok=True,
                    status_code=200,
                    job_id=job_id,
                    role=role,
                    session_token=session_token,
                    session_hmac=session_hmac,
                    grant_id=grant_id,
                )

            # 3. Record failure strictly to join_challenge + client_ip (zero cross-job debit).
            self.conn.execute(
                """
                INSERT INTO auth_attempt_ledger (scope_type, scope_key, outcome, created_at)
                VALUES ('join_challenge', ?, 'failed', ?)
                """,
                (challenge_id, now_iso),
            )
            self.conn.execute(
                """
                INSERT INTO auth_attempt_ledger (scope_type, scope_key, outcome, created_at)
                VALUES ('client_ip', ?, 'failed', ?)
                """,
                (client_ip, now_iso),
            )

            # 4. Check counters AFTER recording failure (miss 3 -> 429; IP miss 30 -> 429).
            post_challenge_fails = self._count_recent_failures(
                "join_challenge", challenge_id, cutoff_iso
            )
            post_ip_fails = self._count_recent_failures("client_ip", client_ip, cutoff_iso)
            if (
                post_challenge_fails >= JOIN_CHALLENGE_MAX_FAILS
                or post_ip_fails >= CLIENT_IP_MAX_FAILS
            ):
                return PairResult(
                    ok=False,
                    status_code=429,
                    retry_after=RATE_LIMIT_WINDOW_SECONDS,
                    error="rate_limited",
                )

            return PairResult(ok=False, status_code=403, error="invalid_code")

    # ------------------------------------------------------------------
    # Callback Recovery Isolation (AT-09)
    # ------------------------------------------------------------------

    def redeem_callback_recovery(
        self,
        *,
        incoming_recovery_call_sid: str,
        plant_did: str,
        code: str,
        now: Optional[datetime] = None,
    ) -> CallbackRecoveryResult:
        """Redeem callback recovery code with AT-09 isolation, conflict check, and D2 hold."""
        now_dt = _utc_now(now)
        now_iso = _iso(now_dt)
        cutoff_iso = _iso(now_dt - timedelta(seconds=RATE_LIMIT_WINDOW_SECONDS))
        code_hmac = compute_hmac(self._secret, "credential_code", code.strip())

        with transaction(self.conn, immediate=True):
            # 1. Pre-check lockout on incoming_recovery_call_sid ONLY.
            prior_fails = self._count_recent_failures(
                "recovery_call_sid", incoming_recovery_call_sid, cutoff_iso
            )
            if prior_fails >= RECOVERY_CALL_MAX_FAILS:
                return CallbackRecoveryResult(
                    ok=False,
                    status_code=429,
                    error="recovery_call_locked",
                    locked=True,
                )

            # 2. Lookup candidate active callback_recovery credential (do NOT consume yet).
            cred = self.conn.execute(
                """
                SELECT credential_id, job_id, plant_did, status, expires_at
                FROM auth_credentials
                WHERE code_hmac = ?
                  AND purpose = ?
                  AND plant_did = ?
                """,
                (code_hmac, CredentialPurpose.CALLBACK_RECOVERY.value, plant_did),
            ).fetchone()

            if cred is None or cred["expires_at"] <= now_iso:
                # Wrong or expired code: debit strictly to incoming_recovery_call_sid.
                self.conn.execute(
                    """
                    INSERT INTO auth_attempt_ledger (scope_type, scope_key, outcome, created_at)
                    VALUES ('recovery_call_sid', ?, 'failed', ?)
                    """,
                    (incoming_recovery_call_sid, now_iso),
                )
                post_fails = self._count_recent_failures(
                    "recovery_call_sid", incoming_recovery_call_sid, cutoff_iso
                )
                if post_fails >= RECOVERY_CALL_MAX_FAILS:
                    return CallbackRecoveryResult(
                        ok=False,
                        status_code=429,
                        error="recovery_call_locked",
                        locked=True,
                    )
                return CallbackRecoveryResult(
                    ok=False,
                    status_code=403,
                    error="invalid_recovery_code",
                )

            if cred["status"] != "active":
                return CallbackRecoveryResult(
                    ok=False,
                    status_code=409,
                    error="already_consumed",
                    job_id=str(cred["job_id"]),
                )

            job_id = str(cred["job_id"])
            inc = self.conn.execute(
                """
                SELECT active_call_sid, safety_tier, safety_version, hazard_active
                FROM incidents
                WHERE job_id = ?
                """,
                (job_id,),
            ).fetchone()
            if inc is None:
                return CallbackRecoveryResult(
                    ok=False,
                    status_code=404,
                    error="incident_not_found",
                )

            # 3. Active prior call conflict is NON-CONSUMING (code stays 'active').
            active_sid = inc["active_call_sid"]
            if active_sid and active_sid != incoming_recovery_call_sid:
                return CallbackRecoveryResult(
                    ok=False,
                    status_code=409,
                    error="active_call_conflict",
                    job_id=job_id,
                    code_consumed=False,
                )

            # 4. Atomic single-winner consumption (strictly 1 winner under concurrency).
            cursor = self.conn.execute(
                """
                UPDATE auth_credentials
                SET status = 'consumed', consumed_at = ?
                WHERE credential_id = ?
                  AND purpose = ?
                  AND status = 'active'
                  AND expires_at > ?
                """,
                (
                    now_iso,
                    cred["credential_id"],
                    CredentialPurpose.CALLBACK_RECOVERY.value,
                    now_iso,
                ),
            )
            if cursor.rowcount != 1:
                return CallbackRecoveryResult(
                    ok=False,
                    status_code=409,
                    error="already_consumed",
                    job_id=job_id,
                )

            # 5. Bind incoming call while strictly retaining original D2 safety hold.
            self.conn.execute(
                """
                UPDATE incidents
                SET active_call_sid = ?, updated_at = ?
                WHERE job_id = ?
                """,
                (incoming_recovery_call_sid, now_iso, job_id),
            )
            self.conn.execute(
                """
                INSERT INTO auth_attempt_ledger (scope_type, scope_key, outcome, created_at)
                VALUES ('recovery_call_sid', ?, 'succeeded', ?)
                """,
                (incoming_recovery_call_sid, now_iso),
            )
            return CallbackRecoveryResult(
                ok=True,
                status_code=200,
                job_id=job_id,
                safety_tier=SafetyTier(int(inc["safety_tier"])),
                safety_version=int(inc["safety_version"]),
                hazard_active=bool(inc["hazard_active"]),
                code_consumed=True,
            )

    # ------------------------------------------------------------------
    # ACLStore Protocol methods
    # ------------------------------------------------------------------

    def check_access(
        self,
        session_hmac: str,
        job_id: str,
        required_roles: Sequence[ACLRole],
        *,
        now: Optional[datetime] = None,
    ) -> bool:
        """Check whether session_hmac holds an active, unrevoked grant in required_roles."""
        if not session_hmac or not required_roles:
            return False
        now_iso = _iso(_utc_now(now))
        placeholders = ",".join("?" for _ in required_roles)
        role_values = [r.value for r in required_roles]
        row = self.conn.execute(
            f"""
            SELECT 1
            FROM job_acl_grants
            WHERE session_hmac = ?
              AND job_id = ?
              AND role IN ({placeholders})
              AND revoked_at IS NULL
              AND (expires_at IS NULL OR expires_at > ?)
            LIMIT 1
            """,
            (session_hmac, job_id, *role_values, now_iso),
        ).fetchone()
        return row is not None

    def get_session_role(
        self,
        session_hmac: str,
        job_id: str,
        *,
        now: Optional[datetime] = None,
    ) -> Optional[ACLRole]:
        """Return the highest active role granted to session_hmac on job_id, or None."""
        if not session_hmac:
            return None
        now_iso = _iso(_utc_now(now))
        rows = self.conn.execute(
            """
            SELECT role
            FROM job_acl_grants
            WHERE session_hmac = ?
              AND job_id = ?
              AND revoked_at IS NULL
              AND (expires_at IS NULL OR expires_at > ?)
            """,
            (session_hmac, job_id, now_iso),
        ).fetchall()
        roles = {ACLRole(row["role"]) for row in rows}
        for preferred in (ACLRole.OWNER, ACLRole.SHIFT_READER, ACLRole.MANAGEMENT_READER):
            if preferred in roles:
                return preferred
        return None

    def get_latest_active_session(
        self,
        session_hmac: str,
        *,
        allowed_roles: Optional[tuple[ACLRole, ...]] = None,
        now: Optional[datetime] = None,
    ) -> Optional[tuple[str, ACLRole]]:
        """Return (job_id, role) for the most recent active grant matching allowed_roles."""
        if not session_hmac:
            return None
        now_iso = _iso(_utc_now(now))
        rows = self.conn.execute(
            """
            SELECT job_id, role
            FROM job_acl_grants
            WHERE session_hmac = ?
              AND revoked_at IS NULL
              AND (expires_at IS NULL OR expires_at > ?)
            ORDER BY rowid DESC
            """,
            (session_hmac, now_iso),
        ).fetchall()
        for row in rows:
            role = ACLRole(row["role"])
            if allowed_roles is not None and role not in allowed_roles:
                continue
            return str(row["job_id"]), role
        return None

    def grant_access(
        self,
        session_hmac: str,
        job_id: str,
        role: ACLRole,
        expires_at: Optional[str] = None,
        *,
        now: Optional[datetime] = None,
    ) -> str:
        """Persist an active job ACL grant and return its grant_id."""
        grant_id = f"grant_{uuid.uuid4().hex}"
        now_iso = _iso(_utc_now(now))
        with transaction(self.conn, immediate=True):
            self.conn.execute(
                """
                INSERT INTO job_acl_grants
                    (grant_id, session_hmac, job_id, role, expires_at, created_at, revoked_at)
                VALUES (?, ?, ?, ?, ?, ?, NULL)
                """,
                (grant_id, session_hmac, job_id, role.value, expires_at, now_iso),
            )
        return grant_id

    def revoke_job_role(
        self,
        job_id: str,
        role: ACLRole,
        *,
        now: Optional[datetime] = None,
    ) -> int:
        """Revoke all active grants for a specific role on job_id; return count revoked."""
        now_iso = _iso(_utc_now(now))
        with transaction(self.conn, immediate=True):
            cursor = self.conn.execute(
                """
                UPDATE job_acl_grants
                SET revoked_at = ?
                WHERE job_id = ?
                  AND role = ?
                  AND revoked_at IS NULL
                """,
                (now_iso, job_id, role.value),
            )
            return int(cursor.rowcount)
