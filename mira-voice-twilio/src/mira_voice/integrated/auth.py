"""Authentication, hardware device identity binding, E.164 validation, and mediaBoundaryProof."""

from __future__ import annotations

import hashlib
import hmac
import os
import re
import secrets
import sqlite3
import struct
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Mapping, Optional

from mira_voice.db import transaction

_E164_FORBIDDEN_RE = re.compile(r"(?:^[a-zA-Z]+:|ext|x\d|[,;*#])", re.IGNORECASE)
_E164_SEPARATORS_RE = re.compile(r"[\s\-().]")
_E164_VALID_RE = re.compile(r"^\+[1-9]\d{6,14}$")
_HEX64_RE = re.compile(r"^[0-9a-fA-F]{64}$")


def verify_internal_hub_secret(
    headers: Mapping[str, str], *, expected_secret: Optional[str] = None
) -> None:
    """Enforce X-Mira-Hub-Secret via constant-time compare when internal secret is set."""
    expected = (
        expected_secret.strip()
        if expected_secret is not None
        else os.environ.get("MIRA_VOICE_INTERNAL_SECRET", "").strip()
    )
    if not expected:
        return
    norm = {k.lower(): v for k, v in headers.items()}
    provided = (norm.get("x-mira-hub-secret") or "").strip()
    if not provided or not hmac.compare_digest(provided, expected):
        raise IntegratedAuthError(
            403,
            "INTERNAL_PROXY_AUTH_FAILED",
            "Missing or invalid Hub internal proxy secret",
        )


def validate_device_secret_hex(raw: str) -> str:
    """Validate that an enrolled device secret is exactly 64 hex characters (32 bytes)."""
    if not isinstance(raw, str) or not _HEX64_RE.match(raw.strip()):
        raise IntegratedAuthError(
            400,
            "INVALID_DEVICE_SECRET",
            "device_secret_hex must be exactly 64 hexadecimal characters",
        )
    return raw.strip().lower()


class IntegratedAuthError(Exception):
    """Structured authentication/authorization error with HTTP status and machine code."""

    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


def _utc_now_iso(now: Optional[datetime] = None) -> str:
    dt = datetime.now(timezone.utc) if now is None else now.astimezone(timezone.utc)
    return dt.replace(microsecond=0).isoformat().replace("+00:00", "Z")


def validate_e164(raw: str) -> str:
    """Normalize presentation separators and strictly validate E.164 phone numbers.

    Rejects URI schemes (`tel:`, `sip:`), extensions (`ext`, `x123`), dial pauses
    (`,` / `;`), USSD codes (`*`, `#`), and malformed numbers. Requires a leading
    `+`, nonzero country prefix (`1-9`), and 7..15 digits total.
    """
    if not isinstance(raw, str):
        raise IntegratedAuthError(400, "INVALID_E164", "Phone number must be a string")
    trimmed = raw.strip()
    if not trimmed:
        raise IntegratedAuthError(400, "INVALID_E164", "Phone number cannot be empty")
    if _E164_FORBIDDEN_RE.search(trimmed):
        raise IntegratedAuthError(
            400,
            "INVALID_E164",
            "Phone number must not contain schemes, extensions, pauses, or USSD characters",
        )
    normalized = _E164_SEPARATORS_RE.sub("", trimmed)
    if not _E164_VALID_RE.match(normalized):
        raise IntegratedAuthError(
            400,
            "INVALID_E164",
            "Phone number must be valid E.164 (+ followed by nonzero country code, 7-15 digits)",
        )
    return normalized


@dataclass(frozen=True)
class IntegratedAuthContext:
    """Verified caller identity resolved by Hub / device signature check."""

    tenant_id: str
    user_id: str
    authenticated_device_id: str
    roles: frozenset[str] = frozenset({"technician"})
    site_id: str = "site-default"
    entitled: bool = True

    @property
    def is_admin(self) -> bool:
        return "admin" in self.roles

    @property
    def is_supervisor(self) -> bool:
        return "supervisor" in self.roles or "admin" in self.roles


def compute_device_request_signature(
    *,
    device_secret_hex: str,
    method: str,
    path: str,
    nonce: str,
    body_bytes: bytes,
) -> str:
    """Compute canonical HMAC-SHA256 request proof for an enrolled device."""
    body_sha256 = hashlib.sha256(body_bytes).hexdigest()
    payload = f"{method.upper()}|{path}|{nonce}|{body_sha256}".encode("utf-8")
    key = bytes.fromhex(device_secret_hex)
    return hmac.new(key, payload, hashlib.sha256).hexdigest()


def _len_prefixed(value: str) -> bytes:
    encoded = value.encode("utf-8")
    return struct.pack(">I", len(encoded)) + encoded


def compute_media_boundary_proof(
    *,
    secret_key: bytes,
    attempt_id: str,
    tenant_id: str,
    site_id: str,
    asset_id: str,
    readiness_generation: int,
    job_revision: int,
    safety_version: int,
    site_hold_version: int,
    asset_hold_version: int,
    external_latch_version: int,
    effective_hold: str,
    correction_fence_version: int,
    unresolved_correction_fence: bool,
    lease_epoch: int,
    lease_state: str,
    asset_epoch: int,
    fact_epoch: int,
) -> str:
    """Mint a cryptographic `mediaBoundaryProof` bound to the exact 17-tuple in spec §2.1 & §4."""
    parts = [
        b"media_boundary_proof:v1",
        _len_prefixed(attempt_id),
        _len_prefixed(tenant_id),
        _len_prefixed(site_id),
        _len_prefixed(asset_id),
        struct.pack(">Q", int(readiness_generation)),
        struct.pack(">Q", int(job_revision)),
        struct.pack(">Q", int(safety_version)),
        struct.pack(">Q", int(site_hold_version)),
        struct.pack(">Q", int(asset_hold_version)),
        struct.pack(">Q", int(external_latch_version)),
        _len_prefixed(effective_hold),
        struct.pack(">Q", int(correction_fence_version)),
        b"\x01" if unresolved_correction_fence else b"\x00",
        struct.pack(">Q", int(lease_epoch)),
        _len_prefixed(lease_state),
        struct.pack(">Q", int(asset_epoch)),
        struct.pack(">Q", int(fact_epoch)),
    ]
    return hmac.new(secret_key, b"".join(parts), hashlib.sha256).hexdigest()


def verify_media_boundary_proof(
    *,
    secret_key: bytes,
    proof: str,
    attempt_id: str,
    tenant_id: str,
    site_id: str,
    asset_id: str,
    readiness_generation: int,
    job_revision: int,
    safety_version: int,
    site_hold_version: int,
    asset_hold_version: int,
    external_latch_version: int,
    effective_hold: str,
    correction_fence_version: int,
    unresolved_correction_fence: bool,
    lease_epoch: int,
    lease_state: str,
    asset_epoch: int,
    fact_epoch: int,
) -> bool:
    """Verify `mediaBoundaryProof` in constant time and fail closed on held/fenced/leased state."""
    if not proof:
        return False
    if effective_hold != "NONE" or unresolved_correction_fence or lease_state != "none":
        return False
    expected = compute_media_boundary_proof(
        secret_key=secret_key,
        attempt_id=attempt_id,
        tenant_id=tenant_id,
        site_id=site_id,
        asset_id=asset_id,
        readiness_generation=readiness_generation,
        job_revision=job_revision,
        safety_version=safety_version,
        site_hold_version=site_hold_version,
        asset_hold_version=asset_hold_version,
        external_latch_version=external_latch_version,
        effective_hold=effective_hold,
        correction_fence_version=correction_fence_version,
        unresolved_correction_fence=unresolved_correction_fence,
        lease_epoch=lease_epoch,
        lease_state=lease_state,
        asset_epoch=asset_epoch,
        fact_epoch=fact_epoch,
    )
    return hmac.compare_digest(expected, proof)


class IntegratedDeviceRegistry:
    """Manages enrolled hardware device identities, nonces, boot epochs, and recovery fences."""

    def __init__(self, conn: sqlite3.Connection) -> None:
        self._conn = conn

    def enroll_device(
        self,
        *,
        tenant_id: str,
        user_id: str,
        device_id: str,
        device_secret_hex: Optional[str] = None,
        now: Optional[datetime] = None,
    ) -> str:
        """Enroll a device and return its secret hex key."""
        secret_hex = device_secret_hex or secrets.token_hex(32)
        ts = _utc_now_iso(now)
        with transaction(self._conn, immediate=True):
            self._conn.execute(
                """
                INSERT INTO integrated_devices (
                    tenant_id, user_id, device_id, device_secret_hex,
                    session_boot_epoch, recovery_fence_required, active_recovery_generation,
                    revoked_at, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 0, 0, 0, NULL, ?, ?)
                ON CONFLICT(tenant_id, user_id, device_id) DO UPDATE SET
                    device_secret_hex = excluded.device_secret_hex,
                    revoked_at = NULL,
                    updated_at = excluded.updated_at;
                """,
                (tenant_id, user_id, device_id, secret_hex, ts, ts),
            )
        return secret_hex

    def revoke_device(
        self,
        *,
        tenant_id: str,
        user_id: str,
        device_id: str,
        now: Optional[datetime] = None,
    ) -> None:
        ts = _utc_now_iso(now)
        with transaction(self._conn, immediate=True):
            self._conn.execute(
                """
                UPDATE integrated_devices
                SET revoked_at = ?, updated_at = ?
                WHERE tenant_id = ? AND user_id = ? AND device_id = ?;
                """,
                (ts, ts, tenant_id, user_id, device_id),
            )

    def get_device(
        self, *, tenant_id: str, user_id: str, device_id: str
    ) -> Optional[dict[str, Any]]:
        row = self._conn.execute(
            """
            SELECT * FROM integrated_devices
            WHERE tenant_id = ? AND user_id = ? AND device_id = ?;
            """,
            (tenant_id, user_id, device_id),
        ).fetchone()
        return dict(row) if row is not None else None

    def set_recovery_fence(
        self,
        *,
        tenant_id: str,
        user_id: str,
        device_id: str,
        now: Optional[datetime] = None,
    ) -> int:
        """Activate a recovery fence for a device and return its single-use recovery_generation."""
        ts = _utc_now_iso(now)
        with transaction(self._conn, immediate=True):
            row = self._conn.execute(
                """
                SELECT active_recovery_generation FROM integrated_devices
                WHERE tenant_id = ? AND user_id = ? AND device_id = ?;
                """,
                (tenant_id, user_id, device_id),
            ).fetchone()
            if row is None:
                raise IntegratedAuthError(403, "DEVICE_IDENTITY_MISMATCH", "Device not enrolled")
            next_gen = int(row["active_recovery_generation"]) + 1
            self._conn.execute(
                """
                UPDATE integrated_devices
                SET recovery_fence_required = 1,
                    active_recovery_generation = ?,
                    updated_at = ?
                WHERE tenant_id = ? AND user_id = ? AND device_id = ?;
                """,
                (next_gen, ts, tenant_id, user_id, device_id),
            )
            return next_gen

    def verify_signed_request(
        self,
        *,
        headers: Mapping[str, str],
        method: str,
        path: str,
        body_bytes: bytes,
        now: Optional[datetime] = None,
    ) -> IntegratedAuthContext:
        """Verify Hub-authenticated user headers + hardware-backed device signature + nonce."""
        norm = {k.lower(): v for k, v in headers.items()}
        tenant_id = (norm.get("x-mira-tenant-id") or "").strip()
        user_id = (norm.get("x-mira-user-id") or "").strip()
        device_id = (norm.get("x-mira-device-id") or "").strip()
        nonce = (norm.get("x-mira-device-nonce") or "").strip()
        sig = (norm.get("x-mira-device-signature") or "").strip()
        site_id = (norm.get("x-mira-site-id") or "site-default").strip() or "site-default"
        raw_roles = (norm.get("x-mira-roles") or "technician").strip()
        roles = frozenset(r.strip().lower() for r in raw_roles.split(",") if r.strip())
        entitled_raw = (norm.get("x-mira-entitled") or "true").strip().lower()
        entitled = entitled_raw not in ("0", "false", "no", "off")

        if not tenant_id or not user_id:
            raise IntegratedAuthError(401, "UNAUTHENTICATED", "Missing tenant or user identity")
        if not device_id or not nonce or not sig:
            raise IntegratedAuthError(
                403,
                "DEVICE_IDENTITY_MISMATCH",
                "Missing hardware-backed device identity headers",
            )

        ts = _utc_now_iso(now)
        with transaction(self._conn, immediate=True):
            row = self._conn.execute(
                """
                SELECT device_secret_hex, revoked_at
                FROM integrated_devices
                WHERE tenant_id = ? AND user_id = ? AND device_id = ?;
                """,
                (tenant_id, user_id, device_id),
            ).fetchone()
            if row is None or row["revoked_at"] is not None:
                raise IntegratedAuthError(
                    403,
                    "DEVICE_IDENTITY_MISMATCH",
                    "Device is not enrolled or has been revoked",
                )

            expected = compute_device_request_signature(
                device_secret_hex=str(row["device_secret_hex"]),
                method=method,
                path=path,
                nonce=nonce,
                body_bytes=body_bytes,
            )
            if not hmac.compare_digest(expected, sig):
                raise IntegratedAuthError(
                    403,
                    "DEVICE_IDENTITY_MISMATCH",
                    "Invalid hardware device request signature",
                )

            try:
                self._conn.execute(
                    """
                    INSERT INTO integrated_auth_nonces (tenant_id, device_id, nonce, created_at)
                    VALUES (?, ?, ?, ?);
                    """,
                    (tenant_id, device_id, nonce, ts),
                )
            except sqlite3.IntegrityError as exc:
                raise IntegratedAuthError(
                    403,
                    "DEVICE_NONCE_REPLAY",
                    "Request nonce has already been consumed",
                ) from exc

        return IntegratedAuthContext(
            tenant_id=tenant_id,
            user_id=user_id,
            authenticated_device_id=device_id,
            roles=roles or frozenset({"technician"}),
            site_id=site_id,
            entitled=entitled,
        )
