"""Session admission, cancellation tombstones, settings, WSS tickets, and /integrated/twiml."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import uuid
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Mapping, Optional

from mira_voice.db import transaction
from mira_voice.integrated.auth import IntegratedAuthContext, IntegratedAuthError, validate_e164
from mira_voice.integrated.budget import (
    IntegratedBudgetGuard,
    estimate_livekit_cost_uusd,
    is_integrated_voice_enabled,
    resolve_voice_transport,
)
from mira_voice.integrated.ledger import IntegratedLedger
from mira_voice.ws_gateway import validate_twilio_signature

DEFAULT_GRANT_TTL_SECONDS = 120
DEFAULT_WS_TICKET_TTL_SECONDS = 30
OFFLINE_LIVEKIT_URL = "wss://offline.livekit.invalid"


class IntegratedSessionError(Exception):
    """Structured session/settings error carrying HTTP status code and machine code."""

    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


class IntegratedSessionService:
    """Manages integrated sessions, tombstones, settings, WSS tickets, and /integrated/twiml."""

    def __init__(
        self,
        conn: sqlite3.Connection,
        *,
        ledger: IntegratedLedger,
        budget_guard: IntegratedBudgetGuard,
        hmac_secret: bytes,
        integrated_enabled: Optional[bool] = None,
        offline_only: Optional[bool] = None,
        voice_transport: Optional[str] = None,
        clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
    ) -> None:
        self._conn = conn
        self._ledger = ledger
        self._budget = budget_guard
        self._hmac_secret = hmac_secret
        self._integrated_enabled = integrated_enabled
        self._offline_only = offline_only
        self._voice_transport: Optional[str] = (
            resolve_voice_transport(voice_transport) if voice_transport is not None else None
        )
        self._clock = clock

    def _is_offline_only(self) -> bool:
        if self._offline_only is not None:
            return bool(self._offline_only)
        raw = os.environ.get("MIRA_OFFLINE_ONLY", "1").strip().lower()
        return raw not in ("0", "false", "no", "off")

    def _resolve_voice_transport(self) -> str:
        if self._voice_transport is not None:
            return self._voice_transport
        try:
            return resolve_voice_transport(None)
        except ValueError as exc:
            raise IntegratedSessionError(400, "INVALID_VOICE_TRANSPORT", str(exc)) from exc

    @staticmethod
    def _is_valid_livekit_url(url: str) -> bool:
        if not url.startswith(("wss://", "ws://")):
            return False
        rest = url.split("://", 1)[1].strip("/")
        return bool(rest)

    @staticmethod
    def _livekit_config() -> tuple[str, str, str]:
        return (
            os.environ.get("LIVEKIT_URL", "").strip(),
            os.environ.get("LIVEKIT_API_KEY", "").strip(),
            os.environ.get("LIVEKIT_API_SECRET", "").strip(),
        )

    def _require_livekit_credentials(self) -> tuple[str, str, str]:
        livekit_url, api_key, api_secret = self._livekit_config()
        if not (self._is_valid_livekit_url(livekit_url) and api_key and api_secret):
            raise IntegratedSessionError(
                503,
                "LIVEKIT_NOT_CONFIGURED",
                "LiveKit transport requires valid LIVEKIT_URL (ws:// or wss://), "
                "LIVEKIT_API_KEY, and LIVEKIT_API_SECRET when MIRA_OFFLINE_ONLY=0",
            )
        return (livekit_url, api_key, api_secret)

    def _validate_transport_ready(self) -> str:
        transport = self._resolve_voice_transport()
        if transport == "livekit" and not self._is_offline_only():
            self._require_livekit_credentials()
        return transport

    def _now(self) -> datetime:
        return self._clock().astimezone(timezone.utc)

    def _utc_iso(self, dt: Optional[datetime] = None) -> str:
        cur = self._now() if dt is None else dt.astimezone(timezone.utc)
        return cur.replace(microsecond=0).isoformat().replace("+00:00", "Z")

    def _hash_ticket(self, raw_ticket: str) -> str:
        return hmac.new(
            self._hmac_secret,
            f"integrated_ws_ticket:v1:{raw_ticket}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()

    @staticmethod
    def _b64url(data: bytes) -> str:
        return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")

    def _mint_twilio_voice_jwt(
        self,
        *,
        account_sid: str,
        api_key_sid: str,
        api_key_secret: str,
        twiml_app_sid: str,
        sdk_identity: str,
        attempt_id: str,
        nbf_ts: int,
        exp_ts: int,
    ) -> str:
        """Mint an RFC 7519 HS256 Twilio AccessToken with outgoing-only VoiceGrant (pure stdlib)."""
        header = {"typ": "JWT", "alg": "HS256", "cty": "twilio-fpa;v=1"}
        payload = {
            "jti": f"{api_key_sid}-{nbf_ts}-{attempt_id}",
            "iss": api_key_sid,
            "sub": account_sid,
            "nbf": int(nbf_ts),
            "exp": int(exp_ts),
            "grants": {
                "identity": sdk_identity,
                "voice": {
                    "outgoing": {
                        "application_sid": twiml_app_sid,
                    }
                },
            },
        }
        hdr_b64 = self._b64url(json.dumps(header, separators=(",", ":")).encode("utf-8"))
        pay_b64 = self._b64url(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
        signing_input = f"{hdr_b64}.{pay_b64}".encode("ascii")
        sig = hmac.new(api_key_secret.encode("utf-8"), signing_input, hashlib.sha256).digest()
        return f"{hdr_b64}.{pay_b64}.{self._b64url(sig)}"

    def _mint_livekit_room_jwt(
        self,
        *,
        api_key: str,
        api_secret: str,
        sdk_identity: str,
        room_name: str,
        attempt_id: str,
        nbf_ts: int,
        exp_ts: int,
        session_id: str = "",
        job_id: str = "",
        tenant_id: str = "",
        site_id: str = "",
        asset_id: str = "",
        user_id: str = "",
        device_id: str = "",
    ) -> str:
        """Mint an RFC 7519 HS256 LiveKit Room AccessToken JWT (pure stdlib)."""
        header = {"alg": "HS256", "typ": "JWT"}
        metadata = json.dumps(
            {
                "attempt_id": attempt_id,
                "session_id": session_id,
                "job_id": job_id,
                "tenant_id": tenant_id,
                "site_id": site_id,
                "asset_id": asset_id,
                "user_id": user_id,
                "device_id": device_id,
            },
            separators=(",", ":"),
        )
        payload = {
            "iss": api_key,
            "sub": sdk_identity,
            "jti": f"{api_key}-{nbf_ts}-{attempt_id}",
            "nbf": int(nbf_ts),
            "exp": int(exp_ts),
            "video": {
                "roomJoin": True,
                "room": room_name,
                "canPublish": True,
                "canSubscribe": True,
                "canPublishData": True,
            },
            "metadata": metadata,
        }
        hdr_b64 = self._b64url(json.dumps(header, separators=(",", ":")).encode("utf-8"))
        pay_b64 = self._b64url(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
        signing_input = f"{hdr_b64}.{pay_b64}".encode("ascii")
        sig = hmac.new(api_secret.encode("utf-8"), signing_input, hashlib.sha256).digest()
        return f"{hdr_b64}.{pay_b64}.{self._b64url(sig)}"

    def _mint_sdk_grant(
        self,
        *,
        attempt_id: str,
        sdk_identity: str,
        expires_at: str,
        now: Optional[datetime] = None,
        session_id: str = "",
        job_id: str = "",
        tenant_id: str = "",
        site_id: str = "",
        asset_id: str = "",
        user_id: str = "",
        device_id: str = "",
    ) -> dict[str, Any]:
        """Mint an outgoing-only SDK grant (never persisted in SQLite).

        Supports both Twilio Voice (`MIRA_VOICE_TRANSPORT=twilio`, default) and
        LiveKit WebRTC (`MIRA_VOICE_TRANSPORT=livekit`). In live mode
        (`MIRA_OFFLINE_ONLY=0`), LiveKit fails closed with 503 if credentials
        are missing or invalid.
        """
        transport = self._resolve_voice_transport()
        if transport == "livekit":
            room_name = f"osm_{attempt_id}"
            if not self._is_offline_only():
                livekit_url, api_key, api_secret = self._require_livekit_credentials()
                dt_now = self._now() if now is None else now.astimezone(timezone.utc)
                nbf_ts = int(dt_now.timestamp())
                exp_ts = nbf_ts + DEFAULT_GRANT_TTL_SECONDS
                jwt_token = self._mint_livekit_room_jwt(
                    api_key=api_key,
                    api_secret=api_secret,
                    sdk_identity=sdk_identity,
                    room_name=room_name,
                    attempt_id=attempt_id,
                    nbf_ts=nbf_ts,
                    exp_ts=exp_ts,
                    session_id=session_id,
                    job_id=job_id,
                    tenant_id=tenant_id,
                    site_id=site_id,
                    asset_id=asset_id,
                    user_id=user_id,
                    device_id=device_id,
                )
                return {
                    "transport": "livekit",
                    "token": jwt_token,
                    "identity": sdk_identity,
                    "outgoing_only": True,
                    "expires_at": expires_at,
                    "url": livekit_url,
                    "room_name": room_name,
                }

            livekit_url, _, _ = self._livekit_config()
            payload = (
                f"{attempt_id}:{sdk_identity}:{room_name}:{expires_at}:livekit_outgoing_only"
            ).encode("utf-8")
            sig = hmac.new(self._hmac_secret, payload, hashlib.sha256).hexdigest()
            return {
                "transport": "livekit",
                "token": f"mira_lk_grant_v1.{sdk_identity}.{sig}",
                "identity": sdk_identity,
                "outgoing_only": True,
                "expires_at": expires_at,
                "url": livekit_url or OFFLINE_LIVEKIT_URL,
                "room_name": room_name,
            }

        if not self._is_offline_only():
            account_sid = os.environ.get("TWILIO_ACCOUNT_SID", "").strip()
            api_key_sid = os.environ.get("TWILIO_API_KEY_SID", "").strip()
            api_key_secret = os.environ.get("TWILIO_API_KEY_SECRET", "").strip()
            twiml_app_sid = os.environ.get("TWILIO_TWIML_APP_SID", "").strip()
            if account_sid and api_key_sid and api_key_secret and twiml_app_sid:
                dt_now = self._now() if now is None else now.astimezone(timezone.utc)
                nbf_ts = int(dt_now.timestamp())
                exp_ts = nbf_ts + DEFAULT_GRANT_TTL_SECONDS
                jwt_token = self._mint_twilio_voice_jwt(
                    account_sid=account_sid,
                    api_key_sid=api_key_sid,
                    api_key_secret=api_key_secret,
                    twiml_app_sid=twiml_app_sid,
                    sdk_identity=sdk_identity,
                    attempt_id=attempt_id,
                    nbf_ts=nbf_ts,
                    exp_ts=exp_ts,
                )
                return {
                    "token": jwt_token,
                    "identity": sdk_identity,
                    "outgoing_only": True,
                    "expires_at": expires_at,
                }

        payload = f"{attempt_id}:{sdk_identity}:{expires_at}:outgoing_only".encode("utf-8")
        sig = hmac.new(self._hmac_secret, payload, hashlib.sha256).hexdigest()
        return {
            "token": f"mira_grant_v1.{sdk_identity}.{sig}",
            "identity": sdk_identity,
            "outgoing_only": True,
            "expires_at": expires_at,
        }

    def _mint_ws_ticket_locked(
        self,
        *,
        session_id: str,
        attempt_id: str,
        tenant_id: str,
        user_id: str,
        authenticated_device_id: str,
        job_id: str,
        now: datetime,
    ) -> tuple[str, str]:
        raw_ticket = f"iwst_{secrets.token_urlsafe(32)}"
        ticket_hmac = self._hash_ticket(raw_ticket)
        ts = self._utc_iso(now)
        expires_at = self._utc_iso(now + timedelta(seconds=DEFAULT_WS_TICKET_TTL_SECONDS))
        self._conn.execute(
            """
            INSERT INTO integrated_ws_tickets (
                ticket_hmac, session_id, attempt_id, tenant_id, user_id,
                authenticated_device_id, job_id, expires_at, consumed_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?);
            """,
            (
                ticket_hmac,
                session_id,
                attempt_id,
                tenant_id,
                user_id,
                authenticated_device_id,
                job_id,
                expires_at,
                ts,
            ),
        )
        return (raw_ticket, expires_at)

    # ------------------------------------------------------------------
    # Settings (personal & admin-managed, E.164 validation, If-Match)
    # ------------------------------------------------------------------

    def get_settings(self, *, auth: IntegratedAuthContext) -> dict[str, Any]:
        with transaction(self._conn, immediate=False):
            managed = self._conn.execute(
                """
                SELECT * FROM integrated_settings
                WHERE tenant_id = ? AND scope_type = 'tenant_managed' AND scope_key = ?;
                """,
                (auth.tenant_id, auth.tenant_id),
            ).fetchone()
            personal = self._conn.execute(
                """
                SELECT * FROM integrated_settings
                WHERE tenant_id = ? AND scope_type = 'user_personal' AND scope_key = ?;
                """,
                (auth.tenant_id, auth.user_id),
            ).fetchone()

        managed_dict = (
            {
                "display_name": str(managed["display_name"]),
                "mode": str(managed["mode"]),
                "primary_number": managed["primary_number"],
                "secondary_contact": managed["secondary_contact"],
                "admin_locked": bool(managed["admin_locked"]),
                "min_safe_voice_apk_version": int(managed["min_safe_voice_apk_version"]),
                "version": int(managed["version"]),
                "etag": f'"{int(managed["version"])}"',
            }
            if managed is not None
            else {
                "display_name": "Service Manager",
                "mode": "dialer",
                "primary_number": None,
                "secondary_contact": None,
                "admin_locked": False,
                "min_safe_voice_apk_version": 1,
                "version": 0,
                "etag": '"0"',
            }
        )
        personal_dict = (
            {
                "display_name": str(personal["display_name"]),
                "mode": str(personal["mode"]),
                "primary_number": personal["primary_number"],
                "secondary_contact": personal["secondary_contact"],
                "version": int(personal["version"]),
                "etag": f'"{int(personal["version"])}"',
            }
            if personal is not None
            else {
                "display_name": "Service Manager",
                "mode": "dialer",
                "primary_number": None,
                "secondary_contact": None,
                "version": 0,
                "etag": '"0"',
            }
        )
        effective = managed_dict if managed_dict["admin_locked"] else personal_dict
        return {
            "tenant_id": auth.tenant_id,
            "user_id": auth.user_id,
            "managed": managed_dict,
            "personal": personal_dict,
            "effective": effective,
            "integrated_voice_enabled": is_integrated_voice_enabled(self._integrated_enabled),
        }

    def update_settings(
        self,
        *,
        auth: IntegratedAuthContext,
        scope: str,
        if_match: Optional[str],
        display_name: str = "Service Manager",
        mode: str = "dialer",
        primary_number: Optional[str] = None,
        secondary_contact: Optional[str] = None,
        admin_locked: bool = False,
        min_safe_voice_apk_version: int = 1,
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        if scope not in ("tenant_managed", "user_personal"):
            raise IntegratedSessionError(400, "INVALID_SCOPE", "Invalid settings scope")
        if scope == "tenant_managed" and not auth.is_admin:
            raise IntegratedSessionError(
                403, "ADMIN_REQUIRED", "Only tenant admins may update managed settings"
            )
        if mode not in ("integrated", "dialer", "disabled"):
            raise IntegratedSessionError(400, "INVALID_MODE", f"Unsupported mode {mode!r}")

        norm_primary = validate_e164(primary_number) if primary_number is not None else None
        norm_secondary = validate_e164(secondary_contact) if secondary_contact is not None else None

        if if_match is None or not if_match.strip():
            raise IntegratedSessionError(
                428, "PRECONDITION_REQUIRED", "If-Match header with version is required"
            )
        try:
            expected_ver = int(if_match.strip().strip('"'))
        except ValueError as exc:
            raise IntegratedSessionError(
                400, "INVALID_IF_MATCH", "If-Match must be an integer version ETag"
            ) from exc

        ts = self._utc_iso(now)
        scope_key = auth.tenant_id if scope == "tenant_managed" else auth.user_id

        with transaction(self._conn, immediate=True):
            if scope == "user_personal":
                managed_row = self._conn.execute(
                    """
                    SELECT admin_locked FROM integrated_settings
                    WHERE tenant_id = ? AND scope_type = 'tenant_managed' AND scope_key = ?;
                    """,
                    (auth.tenant_id, auth.tenant_id),
                ).fetchone()
                if managed_row is not None and bool(managed_row["admin_locked"]):
                    raise IntegratedSessionError(
                        403,
                        "SETTINGS_ADMIN_LOCKED",
                        "Personal settings cannot be modified while tenant admin lock is active",
                    )

            existing = self._conn.execute(
                """
                SELECT version FROM integrated_settings
                WHERE tenant_id = ? AND scope_type = ? AND scope_key = ?;
                """,
                (auth.tenant_id, scope, scope_key),
            ).fetchone()
            cur_ver = int(existing["version"]) if existing is not None else 0
            if expected_ver != cur_ver:
                raise IntegratedSessionError(
                    412,
                    "PRECONDITION_FAILED",
                    f"If-Match version {expected_ver} does not match current version {cur_ver}",
                )

            next_ver = cur_ver + 1
            self._conn.execute(
                """
                INSERT INTO integrated_settings (
                    tenant_id, scope_type, scope_key, display_name, mode,
                    primary_number, secondary_contact, admin_locked,
                    min_safe_voice_apk_version, version, updated_by, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(tenant_id, scope_type, scope_key) DO UPDATE SET
                    display_name = excluded.display_name,
                    mode = excluded.mode,
                    primary_number = excluded.primary_number,
                    secondary_contact = excluded.secondary_contact,
                    admin_locked = excluded.admin_locked,
                    min_safe_voice_apk_version = excluded.min_safe_voice_apk_version,
                    version = excluded.version,
                    updated_by = excluded.updated_by,
                    updated_at = excluded.updated_at;
                """,
                (
                    auth.tenant_id,
                    scope,
                    scope_key,
                    display_name.strip() or "Service Manager",
                    mode,
                    norm_primary,
                    norm_secondary,
                    1 if (scope == "tenant_managed" and admin_locked) else 0,
                    max(1, int(min_safe_voice_apk_version)),
                    next_ver,
                    auth.user_id,
                    ts,
                ),
            )

        return {
            "scope": scope,
            "version": next_ver,
            "etag": f'"{next_ver}"',
            "display_name": display_name.strip() or "Service Manager",
            "mode": mode,
            "primary_number": norm_primary,
            "secondary_contact": norm_secondary,
            "admin_locked": bool(scope == "tenant_managed" and admin_locked),
        }

    # ------------------------------------------------------------------
    # Session admission, replay, cancel tombstone, end, and WSS ticket
    # ------------------------------------------------------------------

    def create_session(
        self,
        *,
        auth: IntegratedAuthContext,
        idempotency_key: str,
        job_id: Optional[str] = None,
        site_id: Optional[str] = None,
        asset_id: Optional[str] = None,
        capability_version: int = 1,
        now: Optional[datetime] = None,
    ) -> tuple[int, dict[str, Any]]:
        """Atomically admit an integrated voice session or return 200 idempotent status."""
        if not is_integrated_voice_enabled(self._integrated_enabled):
            raise IntegratedSessionError(
                503,
                "INTEGRATED_VOICE_DISABLED",
                "Integrated voice is disabled (INTEGRATED_VOICE_ENABLED=false)",
            )
        if not auth.entitled:
            raise IntegratedSessionError(
                403, "NOT_ENTITLED", "User is not entitled to integrated voice"
            )
        op_key = (idempotency_key or "").strip()
        if not op_key:
            raise IntegratedSessionError(
                400, "MISSING_IDEMPOTENCY_KEY", "Idempotency-Key header is required"
            )
        self._validate_transport_ready()

        dt_now = self._now() if now is None else now.astimezone(timezone.utc)
        ts = self._utc_iso(dt_now)
        eff_site = site_id or auth.site_id or "site-default"
        eff_asset = asset_id or "asset-unassigned"
        grant_site_id = eff_site
        grant_asset_id = eff_asset
        req_digest = hashlib.sha256(
            json.dumps(
                {
                    "job_id": job_id,
                    "site_id": eff_site,
                    "asset_id": eff_asset,
                    "capability_version": int(capability_version),
                },
                sort_keys=True,
            ).encode("utf-8")
        ).hexdigest()

        with transaction(self._conn, immediate=True):
            # 1. Check cancellation tombstone FIRST (cancel wins over late creation).
            tombstone = self._conn.execute(
                """
                SELECT canceled_at FROM integrated_cancel_tombstones
                WHERE tenant_id = ? AND user_id = ? AND operation_key = ?;
                """,
                (auth.tenant_id, auth.user_id, op_key),
            ).fetchone()
            if tombstone is not None:
                raise IntegratedSessionError(
                    409,
                    "OPERATION_CANCELED",
                    "This operation_key was already canceled before admission",
                )

            # 2. Check idempotency replay (200 status-only, NEVER replays grant or ws_ticket).
            existing = self._conn.execute(
                """
                SELECT * FROM integrated_sessions
                WHERE tenant_id = ? AND user_id = ? AND operation_key = ?;
                """,
                (auth.tenant_id, auth.user_id, op_key),
            ).fetchone()
            if existing is not None:
                if str(existing["request_digest"]) != req_digest:
                    raise IntegratedSessionError(
                        409,
                        "IDEMPOTENCY_CONFLICT",
                        "Idempotency-Key was previously used with different parameters",
                    )
                return (
                    200,
                    {
                        "attempt_id": str(existing["attempt_id"]),
                        "session_id": str(existing["session_id"]),
                        "job_id": str(existing["job_id"]),
                        "state": str(existing["state"]),
                        "media_status": str(existing["media_status"]),
                        "binding_status": str(existing["binding_status"]),
                        "settlement_status": str(existing["settlement_status"]),
                        "expires_at": str(existing["expires_at"]),
                        "reserved_uusd": int(existing["reserved_uusd"]),
                    },
                )

            # 2b. Sweep expired unbound reservations for this tenant so stale pre-bind
            #     attempts never permanently block new calls (never touches bound/quarantined).
            expired_rows = self._conn.execute(
                """
                SELECT attempt_id FROM integrated_sessions
                WHERE tenant_id = ?
                  AND state = 'reserved'
                  AND binding_status = 'unbound'
                  AND call_sid IS NULL
                  AND expires_at <= ?;
                """,
                (auth.tenant_id, ts),
            ).fetchall()
            for exp_row in expired_rows:
                exp_aid = str(exp_row["attempt_id"])
                self._conn.execute(
                    """
                    UPDATE integrated_sessions
                    SET state = 'settled',
                        media_status = 'expired',
                        settlement_status = 'released',
                        updated_at = ?
                    WHERE attempt_id = ?
                      AND state = 'reserved'
                      AND binding_status = 'unbound'
                      AND call_sid IS NULL;
                    """,
                    (ts, exp_aid),
                )
                self._conn.execute(
                    """
                    UPDATE integrated_budget_ledger
                    SET settlement_status = 'RELEASED', settled_uusd = 0, updated_at = ?
                    WHERE attempt_id = ? AND entry_type = 'reservation'
                      AND settlement_status = 'PENDING_SETTLEMENT';
                    """,
                    (ts, exp_aid),
                )

            # 3. Single active attempt per (tenant_id, user_id).
            user_active = self._conn.execute(
                """
                SELECT attempt_id, state FROM integrated_sessions
                WHERE tenant_id = ? AND user_id = ?
                  AND state IN ('reserved', 'connecting', 'bound', 'ending', 'quarantined')
                LIMIT 1;
                """,
                (auth.tenant_id, auth.user_id),
            ).fetchone()
            if user_active is not None:
                if str(user_active["state"]) == "quarantined":
                    raise IntegratedSessionError(
                        503,
                        "ATTEMPT_QUARANTINED",
                        "Prior attempt is quarantined pending provider reconciliation",
                    )
                raise IntegratedSessionError(
                    409,
                    "CALL_ALREADY_ACTIVE",
                    f"Active attempt {user_active['attempt_id']} already exists for user",
                )

            # 4. Resolve or create job_id (checking unresolved incidents when omitted).
            resolved_job_id = job_id
            if resolved_job_id is not None:
                job_row = self._conn.execute(
                    """
                    SELECT job_id, site_id, asset_id
                    FROM integrated_jobs
                    WHERE tenant_id = ? AND job_id = ?;
                    """,
                    (auth.tenant_id, resolved_job_id),
                ).fetchone()
                if job_row is None:
                    raise IntegratedSessionError(
                        404, "JOB_NOT_FOUND", f"Job {resolved_job_id!r} not found in tenant"
                    )
                if site_id is None:
                    grant_site_id = str(job_row["site_id"])
                if asset_id is None:
                    grant_asset_id = str(job_row["asset_id"])
            else:
                unresolved = self._conn.execute(
                    """
                    SELECT job_id, site_id, asset_id FROM integrated_jobs
                    WHERE tenant_id = ? AND owner_user_id = ? AND resolved = 0
                    ORDER BY updated_at DESC;
                    """,
                    (auth.tenant_id, auth.user_id),
                ).fetchall()
                if len(unresolved) == 1:
                    resolved_job_id = str(unresolved[0]["job_id"])
                    if site_id is None:
                        grant_site_id = str(unresolved[0]["site_id"])
                    if asset_id is None:
                        grant_asset_id = str(unresolved[0]["asset_id"])
                else:
                    resolved_job_id = f"ijob_{uuid.uuid4().hex[:12]}"
                    self._conn.execute(
                        """
                        INSERT INTO integrated_jobs (
                            job_id, tenant_id, owner_user_id, site_id, asset_id,
                            created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?);
                        """,
                        (
                            resolved_job_id,
                            auth.tenant_id,
                            auth.user_id,
                            eff_site,
                            eff_asset,
                            ts,
                            ts,
                        ),
                    )
                    self._conn.execute(
                        """
                        INSERT INTO integrated_job_historical_scopes (
                            tenant_id, job_id, site_id, asset_id, asset_epoch, recorded_at
                        ) VALUES (?, ?, ?, ?, 1, ?);
                        """,
                        (auth.tenant_id, resolved_job_id, eff_site, eff_asset, ts),
                    )

            # 5. Single active attempt per (tenant_id, job_id).
            job_active = self._conn.execute(
                """
                SELECT attempt_id, state FROM integrated_sessions
                WHERE tenant_id = ? AND job_id = ?
                  AND state IN ('reserved', 'connecting', 'bound', 'ending', 'quarantined')
                LIMIT 1;
                """,
                (auth.tenant_id, resolved_job_id),
            ).fetchone()
            if job_active is not None:
                raise IntegratedSessionError(
                    409,
                    "JOB_CALL_ALREADY_ACTIVE",
                    f"Job {resolved_job_id} already has an active attempt",
                )

            # 6. Atomically reserve micro-USD budget before allocating credentials.
            attempt_id = f"iatt_{uuid.uuid4().hex[:14]}"
            session_id = f"ises_{uuid.uuid4().hex[:14]}"
            sdk_identity = f"mira_sdk_{secrets.token_hex(12)}"
            expires_at = self._utc_iso(dt_now + timedelta(seconds=DEFAULT_GRANT_TTL_SECONDS))
            watchdog_at = self._utc_iso(
                dt_now + timedelta(seconds=self._budget.config.max_duration_seconds)
            )
            budget_res = self._budget.reserve_attempt_locked(
                tenant_id=auth.tenant_id,
                user_id=auth.user_id,
                attempt_id=attempt_id,
                now=dt_now,
            )

            self._conn.execute(
                """
                INSERT INTO integrated_sessions (
                    attempt_id, session_id, tenant_id, user_id, authenticated_device_id,
                    job_id, operation_key, request_digest, state, media_status,
                    binding_status, settlement_status, call_sid, sdk_identity,
                    reserved_uusd, expires_at, watchdog_deadline_at, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reserved', 'pending', 'unbound',
                          'pending', NULL, ?, ?, ?, ?, ?, ?);
                """,
                (
                    attempt_id,
                    session_id,
                    auth.tenant_id,
                    auth.user_id,
                    auth.authenticated_device_id,
                    resolved_job_id,
                    op_key,
                    req_digest,
                    sdk_identity,
                    budget_res.reserved_uusd,
                    expires_at,
                    watchdog_at,
                    ts,
                    ts,
                ),
            )
            ws_ticket, ws_ticket_expires_at = self._mint_ws_ticket_locked(
                session_id=session_id,
                attempt_id=attempt_id,
                tenant_id=auth.tenant_id,
                user_id=auth.user_id,
                authenticated_device_id=auth.authenticated_device_id,
                job_id=resolved_job_id,
                now=dt_now,
            )

        # Committed in SQLite before returning in-memory secrets.
        grant = self._mint_sdk_grant(
            attempt_id=attempt_id,
            sdk_identity=sdk_identity,
            expires_at=expires_at,
            now=dt_now,
            session_id=session_id,
            job_id=resolved_job_id,
            tenant_id=auth.tenant_id,
            site_id=grant_site_id,
            asset_id=grant_asset_id,
            user_id=auth.user_id,
            device_id=auth.authenticated_device_id,
        )
        return (
            201,
            {
                "attempt_id": attempt_id,
                "session_id": session_id,
                "job_id": resolved_job_id,
                "state": "reserved",
                "expires_at": expires_at,
                "watchdog_deadline_at": watchdog_at,
                "reserved_uusd": budget_res.reserved_uusd,
                "grant": grant,
                "ws_ticket": ws_ticket,
                "ws_ticket_expires_at": ws_ticket_expires_at,
            },
        )

    def get_session(self, *, auth: IntegratedAuthContext, session_id: str) -> dict[str, Any]:
        with transaction(self._conn, immediate=False):
            row = self._conn.execute(
                """
                SELECT * FROM integrated_sessions
                WHERE tenant_id = ? AND session_id = ?;
                """,
                (auth.tenant_id, session_id),
            ).fetchone()
            if row is None or str(row["user_id"]) != auth.user_id:
                raise IntegratedSessionError(404, "SESSION_NOT_FOUND", "Session not found")
            return {
                "attempt_id": str(row["attempt_id"]),
                "session_id": str(row["session_id"]),
                "job_id": str(row["job_id"]),
                "authenticated_device_id": str(row["authenticated_device_id"]),
                "state": str(row["state"]),
                "media_status": str(row["media_status"]),
                "binding_status": str(row["binding_status"]),
                "settlement_status": str(row["settlement_status"]),
                "call_sid": row["call_sid"],
                "reserved_uusd": int(row["reserved_uusd"]),
                "expires_at": str(row["expires_at"]),
                "watchdog_deadline_at": str(row["watchdog_deadline_at"]),
            }

    def end_session(
        self,
        *,
        auth: IntegratedAuthContext,
        session_id: str,
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Idempotently end a session (including before Twilio callback binds)."""
        ts = self._utc_iso(now)
        released_attempt: Optional[str] = None
        with transaction(self._conn, immediate=True):
            row = self._conn.execute(
                """
                SELECT * FROM integrated_sessions
                WHERE tenant_id = ? AND session_id = ?;
                """,
                (auth.tenant_id, session_id),
            ).fetchone()
            if row is None or str(row["user_id"]) != auth.user_id:
                raise IntegratedSessionError(404, "SESSION_NOT_FOUND", "Session not found")

            attempt_id = str(row["attempt_id"])
            cur_state = str(row["state"])
            if cur_state not in ("ending", "settled"):
                was_unbound = (
                    row["call_sid"] is None
                    and str(row["binding_status"] or "unbound") == "unbound"
                )
                next_state = "settled" if was_unbound else "ending"
                next_settlement = "released" if was_unbound else "pending"
                self._conn.execute(
                    """
                    UPDATE integrated_sessions
                    SET state = ?,
                        media_status = 'ended',
                        settlement_status = ?,
                        updated_at = ?
                    WHERE attempt_id = ?;
                    """,
                    (next_state, next_settlement, ts, attempt_id),
                )
                # Record cancellation tombstone so any late callback is rejected.
                self._conn.execute(
                    """
                    INSERT OR IGNORE INTO integrated_cancel_tombstones (
                        tenant_id, user_id, operation_key, reason, canceled_at
                    ) VALUES (?, ?, ?, 'session_ended', ?);
                    """,
                    (auth.tenant_id, auth.user_id, str(row["operation_key"]), ts),
                )
                if was_unbound:
                    released_attempt = attempt_id

        if released_attempt is not None:
            self._budget.release_unused_reservation(attempt_id=released_attempt, now=now)

        return self.get_session(auth=auth, session_id=session_id)

    def issue_ticket(
        self,
        *,
        auth: IntegratedAuthContext,
        session_id: str,
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Reauthorize and issue a fresh single-use WSS ticket (never returns a second grant)."""
        dt_now = self._now() if now is None else now.astimezone(timezone.utc)
        with transaction(self._conn, immediate=True):
            row = self._conn.execute(
                """
                SELECT * FROM integrated_sessions
                WHERE tenant_id = ? AND session_id = ?;
                """,
                (auth.tenant_id, session_id),
            ).fetchone()
            if row is None or str(row["user_id"]) != auth.user_id:
                raise IntegratedSessionError(404, "SESSION_NOT_FOUND", "Session not found")
            if str(row["authenticated_device_id"]) != auth.authenticated_device_id:
                raise IntegratedSessionError(
                    403,
                    "DEVICE_IDENTITY_MISMATCH",
                    "WSS ticket must be requested by the session's bound device",
                )
            if str(row["state"]) in ("ending", "settled"):
                raise IntegratedSessionError(
                    409, "SESSION_TERMINAL", "Cannot issue WSS ticket for an ended session"
                )
            ws_ticket, expires_at = self._mint_ws_ticket_locked(
                session_id=str(row["session_id"]),
                attempt_id=str(row["attempt_id"]),
                tenant_id=auth.tenant_id,
                user_id=auth.user_id,
                authenticated_device_id=auth.authenticated_device_id,
                job_id=str(row["job_id"]),
                now=dt_now,
            )
            return {
                "session_id": str(row["session_id"]),
                "attempt_id": str(row["attempt_id"]),
                "ws_ticket": ws_ticket,
                "expires_at": expires_at,
            }

    def settle_relay_disconnect(
        self,
        *,
        attempt_id: str,
        call_sid: str,
        now: Optional[datetime] = None,
    ) -> bool:
        """Settle a bound/ending session cleanly when its ConversationRelay WS disconnects."""
        if not attempt_id:
            return False
        ts = self._utc_iso(now)
        with transaction(self._conn, immediate=True):
            cur = self._conn.execute(
                """
                UPDATE integrated_sessions
                SET state = 'settled',
                    media_status = 'ended',
                    settlement_status = 'settled',
                    updated_at = ?
                WHERE attempt_id = ? AND state IN ('bound', 'ending');
                """,
                (ts, attempt_id),
            )
            if cur.rowcount > 0:
                self._conn.execute(
                    """
                    UPDATE integrated_budget_ledger
                    SET call_sid = COALESCE(?, call_sid),
                        settlement_status = 'SETTLED',
                        settled_uusd = COALESCE(settled_uusd, 0),
                        updated_at = ?
                    WHERE attempt_id = ? AND entry_type = 'reservation'
                      AND settlement_status = 'PENDING_SETTLEMENT';
                    """,
                    (call_sid or None, ts, attempt_id),
                )
            return cur.rowcount > 0

    def mark_livekit_connected(
        self,
        attempt_id: str,
        room_name: str = "",
        *,
        now: Optional[datetime] = None,
    ) -> bool:
        """Bind a LiveKit session upon worker room connection so end_session never wipes budget."""
        clean_attempt = (attempt_id or "").strip()
        if not clean_attempt:
            return False
        eff_room = (room_name or "").strip() or f"osm_{clean_attempt}"
        lk_call_sid = f"lk:{eff_room}"
        ts = self._utc_iso(now)
        with transaction(self._conn, immediate=True):
            cur = self._conn.execute(
                """
                UPDATE integrated_sessions
                SET call_sid = COALESCE(call_sid, ?),
                    state = CASE
                        WHEN state IN ('reserved', 'connecting') THEN 'bound'
                        ELSE state
                    END,
                    binding_status = 'bound',
                    media_status = CASE
                        WHEN media_status = 'pending' THEN 'connected'
                        ELSE media_status
                    END,
                    updated_at = ?
                WHERE attempt_id = ?
                  AND state IN ('reserved', 'connecting', 'bound');
                """,
                (lk_call_sid, ts, clean_attempt),
            )
            if cur.rowcount > 0:
                self._conn.execute(
                    """
                    UPDATE integrated_budget_ledger
                    SET call_sid = COALESCE(call_sid, ?), updated_at = ?
                    WHERE attempt_id = ? AND entry_type = 'reservation';
                    """,
                    (lk_call_sid, ts, clean_attempt),
                )
            return cur.rowcount > 0

    def lookup_attempt_context(self, attempt_id: str) -> Optional[dict[str, Any]]:
        """Return authoritative session + job scope context from SQLite for an attempt_id."""
        clean_attempt = (attempt_id or "").strip()
        if not clean_attempt:
            return None
        with transaction(self._conn, immediate=False):
            row = self._conn.execute(
                """
                SELECT s.attempt_id, s.session_id, s.tenant_id, s.user_id,
                       s.authenticated_device_id, s.job_id, s.state, s.call_sid,
                       j.site_id, j.asset_id
                FROM integrated_sessions AS s
                JOIN integrated_jobs AS j
                  ON j.tenant_id = s.tenant_id AND j.job_id = s.job_id
                WHERE s.attempt_id = ?;
                """,
                (clean_attempt,),
            ).fetchone()
            if row is None:
                return None
            return {
                "attempt_id": str(row["attempt_id"]),
                "session_id": str(row["session_id"]),
                "tenant_id": str(row["tenant_id"]),
                "user_id": str(row["user_id"]),
                "device_id": str(row["authenticated_device_id"]),
                "authenticated_device_id": str(row["authenticated_device_id"]),
                "job_id": str(row["job_id"]),
                "site_id": str(row["site_id"]),
                "asset_id": str(row["asset_id"]),
                "state": str(row["state"]),
                "call_sid": row["call_sid"],
            }

    def settle_livekit_disconnect(
        self,
        attempt_id: str,
        duration_seconds: float,
        video_seconds: float = 0.0,
        model: str = "gemini-4-live",
        end_reason: str = "room_disconnected",
        *,
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Settle a LiveKit session on room disconnect and release the active call slot."""
        eff_duration = max(0.0, float(duration_seconds))
        eff_video = min(eff_duration, max(0.0, float(video_seconds)))
        eff_reason = (end_reason or "room_disconnected").strip() or "room_disconnected"
        if not attempt_id:
            return {
                "settled": False,
                "attempt_id": "",
                "settled_uusd": 0,
                "duration_seconds": eff_duration,
                "video_seconds": eff_video,
                "model": model,
                "end_reason": eff_reason,
            }

        settled_uusd = estimate_livekit_cost_uusd(
            duration_seconds=eff_duration,
            video_seconds=eff_video,
            model=model,
        )
        ts = self._utc_iso(now)
        with transaction(self._conn, immediate=True):
            cur = self._conn.execute(
                """
                UPDATE integrated_sessions
                SET state = 'settled',
                    media_status = ?,
                    settlement_status = 'settled',
                    updated_at = ?
                WHERE attempt_id = ?
                  AND state IN ('reserved', 'connecting', 'bound', 'ending');
                """,
                (eff_reason, ts, attempt_id),
            )
            if cur.rowcount > 0:
                self._conn.execute(
                    """
                    UPDATE integrated_budget_ledger
                    SET settlement_status = 'SETTLED',
                        settled_uusd = ?,
                        updated_at = ?
                    WHERE attempt_id = ? AND entry_type = 'reservation'
                      AND settlement_status = 'PENDING_SETTLEMENT';
                    """,
                    (settled_uusd, ts, attempt_id),
                )
                return {
                    "settled": True,
                    "attempt_id": attempt_id,
                    "settled_uusd": settled_uusd,
                    "duration_seconds": eff_duration,
                    "video_seconds": eff_video,
                    "model": model,
                    "end_reason": eff_reason,
                }

        return {
            "settled": False,
            "attempt_id": attempt_id,
            "settled_uusd": 0,
            "duration_seconds": eff_duration,
            "video_seconds": eff_video,
            "model": model,
            "end_reason": eff_reason,
        }

    def lookup_bound_attempt_for_relay(
        self, *, attempt_id: str, call_sid: str
    ) -> Optional[dict[str, Any]]:
        """Verify that an integrated attempt is currently bound to the exact CallSid for relay."""
        if not attempt_id or not call_sid:
            return None
        with transaction(self._conn, immediate=False):
            row = self._conn.execute(
                """
                SELECT attempt_id, session_id, tenant_id, user_id, authenticated_device_id,
                       job_id, state, call_sid
                FROM integrated_sessions
                WHERE attempt_id = ?;
                """,
                (attempt_id,),
            ).fetchone()
            if row is None:
                return None
            if str(row["state"]) != "bound" or str(row["call_sid"] or "") != call_sid:
                return None
            return {
                "attempt_id": str(row["attempt_id"]),
                "session_id": str(row["session_id"]),
                "tenant_id": str(row["tenant_id"]),
                "user_id": str(row["user_id"]),
                "authenticated_device_id": str(row["authenticated_device_id"]),
                "job_id": str(row["job_id"]),
                "call_sid": str(row["call_sid"]),
            }

    def consume_ws_ticket(
        self,
        *,
        raw_ticket: str,
        now: Optional[datetime] = None,
    ) -> Optional[dict[str, Any]]:
        """Atomically consume a single-use hashed-at-rest WSS ticket."""
        if not raw_ticket:
            return None
        ticket_hmac = self._hash_ticket(raw_ticket)
        ts = self._utc_iso(now)
        with transaction(self._conn, immediate=True):
            row = self._conn.execute(
                """
                SELECT * FROM integrated_ws_tickets
                WHERE ticket_hmac = ?;
                """,
                (ticket_hmac,),
            ).fetchone()
            if row is None or row["consumed_at"] is not None or str(row["expires_at"]) <= ts:
                return None
            # Verify device has not been revoked
            dev = self._conn.execute(
                """
                SELECT revoked_at FROM integrated_devices
                WHERE tenant_id = ? AND user_id = ? AND device_id = ?;
                """,
                (str(row["tenant_id"]), str(row["user_id"]), str(row["authenticated_device_id"])),
            ).fetchone()
            if dev is not None and dev["revoked_at"] is not None:
                return None

            self._conn.execute(
                "UPDATE integrated_ws_tickets SET consumed_at = ? WHERE ticket_hmac = ?;",
                (ts, ticket_hmac),
            )
            return {
                "session_id": str(row["session_id"]),
                "attempt_id": str(row["attempt_id"]),
                "tenant_id": str(row["tenant_id"]),
                "user_id": str(row["user_id"]),
                "authenticated_device_id": str(row["authenticated_device_id"]),
                "job_id": str(row["job_id"]),
            }

    def cancel_attempt(
        self,
        *,
        auth: IntegratedAuthContext,
        operation_key: str,
        reason: str = "user_canceled",
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Atomically upsert a cancellation tombstone; fences matching pending/active attempts."""
        op_key = (operation_key or "").strip()
        if not op_key:
            raise IntegratedSessionError(400, "MISSING_OPERATION_KEY", "operation_key is required")
        ts = self._utc_iso(now)
        released_attempt: Optional[str] = None
        matched_attempt_id: Optional[str] = None
        resulting_state = "tombstoned"

        with transaction(self._conn, immediate=True):
            self._conn.execute(
                """
                INSERT INTO integrated_cancel_tombstones (
                    tenant_id, user_id, operation_key, reason, canceled_at
                ) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(tenant_id, user_id, operation_key) DO NOTHING;
                """,
                (auth.tenant_id, auth.user_id, op_key, reason, ts),
            )
            existing = self._conn.execute(
                """
                SELECT * FROM integrated_sessions
                WHERE tenant_id = ? AND user_id = ? AND operation_key = ?;
                """,
                (auth.tenant_id, auth.user_id, op_key),
            ).fetchone()
            if existing is not None:
                matched_attempt_id = str(existing["attempt_id"])
                if str(existing["state"]) not in ("ending", "settled"):
                    was_unbound = (
                        existing["call_sid"] is None
                        and str(existing["binding_status"] or "unbound") == "unbound"
                    )
                    resulting_state = "settled" if was_unbound else "ending"
                    self._conn.execute(
                        """
                        UPDATE integrated_sessions
                        SET state = ?,
                            media_status = 'canceled',
                            settlement_status = ?,
                            updated_at = ?
                        WHERE attempt_id = ?;
                        """,
                        (
                            resulting_state,
                            "released" if was_unbound else "pending",
                            ts,
                            matched_attempt_id,
                        ),
                    )
                    if was_unbound:
                        released_attempt = matched_attempt_id
                else:
                    resulting_state = str(existing["state"])

        if released_attempt is not None:
            self._budget.release_unused_reservation(attempt_id=released_attempt, now=now)

        return {
            "operation_key": op_key,
            "canceled": True,
            "attempt_id": matched_attempt_id,
            "state": resulting_state,
        }

    # ------------------------------------------------------------------
    # Dedicated /integrated/twiml (isolated from public /twilio/voice)
    # ------------------------------------------------------------------

    def handle_integrated_twiml(
        self,
        *,
        candidate_urls: list[str],
        provided_signature: str,
        params: Mapping[str, str],
        twilio_auth_token: str,
        relay_ws_base_url: str,
        now: Optional[datetime] = None,
    ) -> tuple[int, str, dict[str, str]]:
        """Validate Twilio signature and atomically bind one CallSid to a pending attempt."""
        if not any(
            validate_twilio_signature(
                auth_token=twilio_auth_token,
                url=u,
                provided_signature=provided_signature,
                params=params,
            )
            for u in candidate_urls
        ):
            raise IntegratedAuthError(403, "INVALID_TWILIO_SIGNATURE", "Invalid Twilio signature")

        call_sid = (params.get("CallSid") or "").strip()
        if not call_sid:
            raise IntegratedSessionError(400, "MISSING_CALL_SID", "CallSid is required")

        # Ignore caller-supplied tenant_id/destination/job_id; resolve strictly via sdk_identity.
        raw_from = (params.get("From") or params.get("Caller") or "").strip()
        if raw_from.startswith("client:"):
            sdk_identity = raw_from[len("client:") :].strip()
        else:
            sdk_identity = raw_from

        if not sdk_identity:
            raise IntegratedSessionError(
                403, "INVALID_CLIENT_IDENTITY", "Missing client SDK identity"
            )

        ts = self._utc_iso(now)
        with transaction(self._conn, immediate=True):
            # 1. Identical signed retry for the same CallSid returns the recorded decision.
            prior = self._conn.execute(
                """
                SELECT twiml_xml, decision_status
                FROM integrated_twiml_decisions
                WHERE call_sid = ?;
                """,
                (call_sid,),
            ).fetchone()
            if prior is not None:
                return (
                    200,
                    str(prior["twiml_xml"]),
                    {"X-Mira-Integrated-Decision": str(prior["decision_status"])},
                )

            # 2. Look up reservation strictly by server-allocated sdk_identity.
            sess = self._conn.execute(
                "SELECT * FROM integrated_sessions WHERE sdk_identity = ?;",
                (sdk_identity,),
            ).fetchone()
            if sess is None:
                raise IntegratedSessionError(
                    403, "UNKNOWN_SDK_IDENTITY", "No matching integrated reservation"
                )

            # 3. Reject if canceled, expired, terminal, or already bound to a different CallSid.
            tomb = self._conn.execute(
                """
                SELECT 1 FROM integrated_cancel_tombstones
                WHERE tenant_id = ? AND user_id = ? AND operation_key = ?;
                """,
                (str(sess["tenant_id"]), str(sess["user_id"]), str(sess["operation_key"])),
            ).fetchone()
            if tomb is not None:
                raise IntegratedSessionError(
                    409, "ATTEMPT_CANCELED", "Reservation was canceled prior to binding"
                )

            if str(sess["state"]) in ("ending", "settled", "quarantined"):
                raise IntegratedSessionError(
                    409, "ATTEMPT_TERMINAL", "Reservation is already terminal"
                )

            if str(sess["expires_at"]) <= ts:
                raise IntegratedSessionError(
                    409, "ATTEMPT_EXPIRED", "Reservation has expired prior to binding"
                )

            existing_sid = sess["call_sid"]
            if existing_sid is not None and str(existing_sid) != call_sid:
                raise IntegratedSessionError(
                    409, "CALL_SID_CONFLICT", "Attempt is already bound to a different CallSid"
                )

            # 4. Atomically bind CallSid and record TwiML decision.
            attempt_id = str(sess["attempt_id"])
            session_id = str(sess["session_id"])
            job_id = str(sess["job_id"])
            self._conn.execute(
                """
                UPDATE integrated_sessions
                SET call_sid = ?,
                    state = 'bound',
                    binding_status = 'bound',
                    media_status = 'connecting',
                    updated_at = ?
                WHERE attempt_id = ?;
                """,
                (call_sid, ts, attempt_id),
            )
            self._conn.execute(
                """
                UPDATE integrated_budget_ledger
                SET call_sid = ?, updated_at = ?
                WHERE attempt_id = ?;
                """,
                (call_sid, ts, attempt_id),
            )

            resp_el = ET.Element("Response")
            connect_el = ET.SubElement(resp_el, "Connect")
            relay_el = ET.SubElement(
                connect_el,
                "ConversationRelay",
                {
                    "url": f"{relay_ws_base_url.rstrip('/')}/integrated/relay",
                    "welcomeGreeting": (
                        "MIRA Service Manager connected. Follow your site lockout and safety "
                        "procedures at all times."
                    ),
                },
            )
            ET.SubElement(relay_el, "Parameter", {"name": "attempt_id", "value": attempt_id})
            ET.SubElement(relay_el, "Parameter", {"name": "session_id", "value": session_id})
            ET.SubElement(relay_el, "Parameter", {"name": "job_id", "value": job_id})
            ET.SubElement(relay_el, "Parameter", {"name": "call_sid", "value": call_sid})
            twiml_xml = '<?xml version="1.0" encoding="UTF-8"?>' + ET.tostring(
                resp_el, encoding="unicode"
            )

            self._conn.execute(
                """
                INSERT INTO integrated_twiml_decisions (
                    call_sid, attempt_id, twiml_xml, decision_status, created_at
                ) VALUES (?, ?, ?, 'bound', ?);
                """,
                (call_sid, attempt_id, twiml_xml, ts),
            )
            return (200, twiml_xml, {"X-Mira-Integrated-Decision": "bound"})
