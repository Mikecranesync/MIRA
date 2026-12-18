"""Field Companion Security, SSE Recovery, Two-Way Shift Handover & Learning Capture (Spec v1.1 §4).

Implements the mandatory field delivery and security controls from Specification v1.1 §4:
1. High-entropy (`>= 128-bit`), expiring, revocable capability grants bound to `(tenant_id,
   job_id, allowed_ops)`. A short `/r/{short_code}` alone NEVER authorizes confidential access.
   All log helpers scrub capability secrets.
2. OWASP File Upload verification (`validate_photo_upload`): magic-byte signature inspection
   (JPEG/PNG/WEBP only; rejects spoofed MIME/extension/HTML/SVG), size cap, tenant/job
   ownership, and required metadata-strip check before availability.
3. WHATWG Server-Sent Events (`SSERecoveryChannel`): versioned snapshots, monotonic event IDs,
   reconnect via `Last-Event-ID`, gap detection, duplicate suppression, and idempotent
   observation-correction retry (disconnect + 2 reconnects -> exactly 1 active superseded entry
   with full prior history; pending writes never marked `"saved"`).
4. UK HSE / OSHA 1910.147(f)(4) Two-Way Shift Handover (`ShiftHandoverRecord`): incoming
   authorized technician (`!= outgoing_tech_id`, holding `'handoff'` permission on a non-expired
   token) must provide an explicit structured read-back of unresolved hazards and open checks;
   a stale link, missing ack, or bare `'okay'` cannot clear a hold or complete handover.
5. Copy/Export-only CMMS drafts (`CMMSLocalDraftStore`): offline save, idempotent retry,
   tenant isolation, revoked-token rejection, zero automatic external writes, and honest
   `"saved_for_review"` state (never reported as `"delivered"` or `"synced"`).
"""

from __future__ import annotations

import hashlib
import hmac
import re
import secrets
from dataclasses import dataclass, field
from typing import Any

ALLOWED_CAPABILITY_OPS: frozenset[str] = frozenset({"view", "upload", "edit", "handoff", "approve"})
OPERATIONAL_STATUSES: frozenset[str] = frozenset(
    {"resolved", "monitoring", "parts_needed", "safety_hold"}
)
EPISTEMIC_OUTCOMES: frozenset[str] = frozenset(
    {"unverified", "observed_recovery_only", "confirmed_root_cause"}
)

_MAGIC_SIGNATURES: dict[str, tuple[bytes, ...]] = {
    "image/png": (b"\x89PNG\r\n\x1a\n",),
    "image/jpeg": (b"\xff\xd8\xff",),
    "image/webp": (b"RIFF",),  # also requires WEBP at offset 8..12
}
_TOKEN_REDACT_RE = re.compile(r"(cap_[A-Za-z0-9_-]{16,})")


class FieldSecurityOrHandoverError(RuntimeError):
    """Raised when authorization, upload, SSE recovery, handover, or CMMS draft rules fail."""


def redact_capability_tokens(log_line: str) -> str:
    """Scrub capability secrets so tokens never appear in logs or receipts."""
    return _TOKEN_REDACT_RE.sub("cap_[REDACTED]", log_line)


@dataclass
class CapabilityTokenAuthority:
    """Mints and verifies high-entropy, revocable, operation-scoped capability tokens."""

    signing_key: bytes = field(default_factory=lambda: secrets.token_bytes(32))
    _grants: dict[str, dict[str, Any]] = field(default_factory=dict)
    _revoked_ids: set[str] = field(default_factory=set)

    def mint(
        self,
        *,
        short_code: str,
        tenant_id: str,
        job_id: str,
        subject_user_id: str,
        allowed_ops: frozenset[str] | set[str],
        expires_at_ms: int,
    ) -> tuple[str, str]:
        ops = frozenset(allowed_ops)
        if not ops or not ops.issubset(ALLOWED_CAPABILITY_OPS):
            raise FieldSecurityOrHandoverError(f"Invalid capability operations: {ops}")
        raw_secret = secrets.token_urlsafe(24)  # 192 bits entropy (> 128 bits)
        token = f"cap_{raw_secret}"
        token_digest = hmac.new(self.signing_key, token.encode("utf-8"), hashlib.sha256).hexdigest()
        grant_id = f"gr_{token_digest[:16]}"
        self._grants[token_digest] = {
            "grant_id": grant_id,
            "short_code": short_code,
            "tenant_id": tenant_id,
            "job_id": job_id,
            "subject_user_id": subject_user_id,
            "allowed_ops": ops,
            "expires_at_ms": expires_at_ms,
        }
        return grant_id, token

    def revoke(self, grant_id: str) -> None:
        self._revoked_ids.add(grant_id)

    def verify(
        self,
        *,
        short_code: str,
        capability_token: str | None,
        expected_tenant_id: str,
        expected_job_id: str,
        required_op: str,
        now_ms: int,
    ) -> dict[str, Any]:
        """Authorize request; short_code alone without high-entropy token ALWAYS fails."""
        if (
            not capability_token
            or not capability_token.startswith("cap_")
            or len(capability_token) < 28
        ):
            raise FieldSecurityOrHandoverError(
                "Short code alone cannot authorize access; high-entropy capability token required."
            )
        digest = hmac.new(
            self.signing_key, capability_token.encode("utf-8"), hashlib.sha256
        ).hexdigest()
        grant = self._grants.get(digest)
        if grant is None:
            raise FieldSecurityOrHandoverError("Unknown or forged capability token.")
        if grant["grant_id"] in self._revoked_ids:
            raise FieldSecurityOrHandoverError("Capability token has been revoked.")
        if now_ms >= int(grant["expires_at_ms"]):
            raise FieldSecurityOrHandoverError("Capability token has expired.")
        if grant["short_code"] != short_code:
            raise FieldSecurityOrHandoverError("Short code does not match capability binding.")
        if grant["tenant_id"] != expected_tenant_id or grant["job_id"] != expected_job_id:
            raise FieldSecurityOrHandoverError("Tenant or job mismatch on capability token.")
        if required_op not in grant["allowed_ops"]:
            raise FieldSecurityOrHandoverError(
                f"Operation {required_op!r} not permitted by capability scope {sorted(grant['allowed_ops'])}."
            )
        return grant

    def verify_for_short_code(
        self,
        *,
        short_code: str,
        capability_token: str | None,
        required_op: str,
        now_ms: int,
    ) -> dict[str, Any]:
        """Verify high-entropy capability token first and resolve its bound (tenant_id, job_id)."""
        if (
            not capability_token
            or not capability_token.startswith("cap_")
            or len(capability_token) < 28
        ):
            raise FieldSecurityOrHandoverError(
                "Short code alone cannot authorize access; high-entropy capability token required."
            )
        digest = hmac.new(
            self.signing_key, capability_token.encode("utf-8"), hashlib.sha256
        ).hexdigest()
        grant = self._grants.get(digest)
        if grant is None:
            raise FieldSecurityOrHandoverError("Unknown or forged capability token.")
        if grant["grant_id"] in self._revoked_ids:
            raise FieldSecurityOrHandoverError("Capability token has been revoked.")
        if now_ms >= int(grant["expires_at_ms"]):
            raise FieldSecurityOrHandoverError("Capability token has expired.")
        if grant["short_code"] != short_code:
            raise FieldSecurityOrHandoverError("Short code does not match capability binding.")
        if required_op not in grant["allowed_ops"]:
            raise FieldSecurityOrHandoverError(
                f"Operation {required_op!r} not permitted by capability scope {sorted(grant['allowed_ops'])}."
            )
        return grant


def validate_photo_upload(
    *,
    authority: CapabilityTokenAuthority,
    short_code: str,
    capability_token: str | None,
    tenant_id: str,
    job_id: str,
    now_ms: int,
    filename: str,
    declared_mime: str,
    raw_bytes: bytes,
    metadata_stripped: bool,
    max_bytes: int = 5 * 1024 * 1024,
) -> dict[str, Any]:
    """OWASP file upload verification: auth, size, extension, magic bytes, and metadata strip."""
    grant = authority.verify(
        short_code=short_code,
        capability_token=capability_token,
        expected_tenant_id=tenant_id,
        expected_job_id=job_id,
        required_op="upload",
        now_ms=now_ms,
    )
    if not raw_bytes or len(raw_bytes) > max_bytes:
        raise FieldSecurityOrHandoverError(f"Upload byte length {len(raw_bytes)} out of bounds.")
    if not metadata_stripped:
        raise FieldSecurityOrHandoverError(
            "EXIF/GPS metadata must be stripped before availability."
        )

    ext = filename.lower().rsplit(".", 1)[-1] if "." in filename else ""
    allowed_ext_for_mime = {
        "image/png": {"png"},
        "image/jpeg": {"jpg", "jpeg"},
        "image/webp": {"webp"},
    }
    if declared_mime not in allowed_ext_for_mime or ext not in allowed_ext_for_mime[declared_mime]:
        raise FieldSecurityOrHandoverError(
            f"Disallowed MIME/extension pair: {declared_mime!r} / {ext!r}"
        )

    sigs = _MAGIC_SIGNATURES[declared_mime]
    if not any(raw_bytes.startswith(sig) for sig in sigs):
        raise FieldSecurityOrHandoverError(
            "Magic-byte signature does not match declared image MIME."
        )
    if declared_mime == "image/webp" and raw_bytes[8:12] != b"WEBP":
        raise FieldSecurityOrHandoverError("Invalid WEBP container header.")

    # Binary EXIF / XMP / PNG text-chunk inspection (never rely on caller boolean alone!)
    embedded_meta_markers = (
        b"Exif\x00",
        b"http://ns.adobe.com/xap",
        b"eXIf",
        b"tEXt",
        b"iTXt",
        b"zTXt",
        b"GPSInfo",
    )
    if (
        any(marker in raw_bytes for marker in embedded_meta_markers)
        or (declared_mime == "image/jpeg" and b"\xff\xe1" in raw_bytes)
        or (
            declared_mime == "image/webp"
            and (b"EXIF" in raw_bytes[12:] or b"XMP " in raw_bytes[12:])
        )
    ):
        raise FieldSecurityOrHandoverError(
            "Unstripped binary EXIF/XMP/text metadata detected inside uploaded image bytes."
        )

    lowered_all = raw_bytes.lower()
    if any(bad in lowered_all for bad in (b"<script", b"<svg", b"<?php", b"<!doctype html")):
        raise FieldSecurityOrHandoverError("Embedded script/SVG/HTML content rejected.")

    safe_storage_name = f"photo_{secrets.token_hex(12)}.{ext}"
    return {
        "accepted": True,
        "storage_name": safe_storage_name,
        "sha256": hashlib.sha256(raw_bytes).hexdigest(),
        "uploaded_by": grant["subject_user_id"],
    }


@dataclass
class JobObservationLedger:
    """Ordered single-source-of-truth job record supporting superseding corrections & SSE replay."""

    job_id: str
    tenant_id: str
    version: int = 0
    _entries: list[dict[str, Any]] = field(default_factory=list)
    _events: list[dict[str, Any]] = field(default_factory=list)
    _idempotency_map: dict[str, str] = field(default_factory=dict)
    _pending_notes: dict[str, dict[str, Any]] = field(default_factory=dict)

    def stage_pending_note(self, idempotency_key: str, text: str) -> dict[str, Any]:
        """Stage a note while network commit is in flight; NEVER display status as `'saved'`."""
        staged = {
            "idempotency_key": idempotency_key,
            "text": text,
            "ui_display_state": "pending_retry",
            "saved": False,
        }
        self._pending_notes[idempotency_key] = staged
        return staged

    def commit_observation_or_correction(
        self,
        *,
        idempotency_key: str,
        text: str,
        supersedes_entry_id: str | None = None,
    ) -> dict[str, Any]:
        """Idempotently commit an observation or correction; preserve superseded history."""
        if idempotency_key in self._idempotency_map:
            existing_id = self._idempotency_map[idempotency_key]
            for row in self._entries:
                if row["entry_id"] == existing_id:
                    return row

        if supersedes_entry_id is not None:
            matched = False
            for row in self._entries:
                if row["entry_id"] == supersedes_entry_id:
                    row["superseded_by"] = f"obs-{len(self._entries) + 1}"
                    row["active"] = False
                    matched = True
            if not matched:
                raise FieldSecurityOrHandoverError(
                    f"Cannot supersede unknown entry_id={supersedes_entry_id!r}"
                )

        self.version += 1
        entry_id = f"obs-{len(self._entries) + 1}"
        entry = {
            "entry_id": entry_id,
            "version": self.version,
            "text": text,
            "supersedes": supersedes_entry_id,
            "superseded_by": None,
            "active": True,
            "ui_display_state": "saved",
            "saved": True,
        }
        self._entries.append(entry)
        self._idempotency_map[idempotency_key] = entry_id
        self._pending_notes.pop(idempotency_key, None)
        self._events.append(
            {
                "event_id": self.version,
                "kind": "observation_committed",
                "entry": dict(entry),
            }
        )
        return entry

    def active_observations(self) -> list[dict[str, Any]]:
        return [dict(r) for r in self._entries if r["active"]]

    def full_history(self) -> list[dict[str, Any]]:
        return [dict(r) for r in self._entries]

    def resume_sse(
        self,
        *,
        last_event_id: int | None,
        client_seen_ids: set[int] | None = None,
        min_retained_event_id: int = 1,
    ) -> dict[str, Any]:
        """WHATWG SSE reconnect: detect gaps (send snapshot) and ignore duplicates."""
        seen = client_seen_ids or set()
        if last_event_id is None or last_event_id < (min_retained_event_id - 1):
            return {
                "mode": "FULL_VERSIONED_SNAPSHOT",
                "gap_detected": last_event_id is not None,
                "snapshot_version": self.version,
                "active_observations": self.active_observations(),
                "history": self.full_history(),
                "delta_events": [],
            }
        deltas = [
            ev
            for ev in self._events
            if ev["event_id"] > last_event_id and ev["event_id"] not in seen
        ]
        return {
            "mode": "ORDERED_DELTA_REPLAY",
            "gap_detected": False,
            "snapshot_version": self.version,
            "delta_events": deltas,
        }


@dataclass
class ShiftHandoverState:
    """HSE / OSHA 1910.147(f)(4) two-way shift handover requiring incoming read-back."""

    job_id: str
    tenant_id: str
    outgoing_tech_id: str
    operational_status: str  # "resolved" | "monitoring" | "parts_needed" | "safety_hold"
    unresolved_hazards: tuple[str, ...]
    open_questions_and_checks: tuple[str, ...]
    next_owner_id: str
    handover_completed: bool = False
    incoming_readback_text: str = ""
    acknowledged_by_tech_id: str = ""

    def accept_incoming_handover(
        self,
        *,
        authority: CapabilityTokenAuthority,
        short_code: str,
        capability_token: str | None,
        now_ms: int,
        incoming_tech_id: str,
        readback_text: str,
    ) -> dict[str, Any]:
        if self.operational_status not in OPERATIONAL_STATUSES:
            raise FieldSecurityOrHandoverError("Invalid operational_status")

        grant = authority.verify(
            short_code=short_code,
            capability_token=capability_token,
            expected_tenant_id=self.tenant_id,
            expected_job_id=self.job_id,
            required_op="handoff",
            now_ms=now_ms,
        )
        if grant["subject_user_id"] != incoming_tech_id:
            raise FieldSecurityOrHandoverError("Token subject does not match incoming_tech_id.")
        if incoming_tech_id == self.outgoing_tech_id:
            raise FieldSecurityOrHandoverError(
                "Incoming technician must be distinct from outgoing technician."
            )
        if self.next_owner_id.strip() and incoming_tech_id != self.next_owner_id.strip():
            raise FieldSecurityOrHandoverError(
                f"Incoming technician {incoming_tech_id!r} does not match designated next_owner_id={self.next_owner_id!r}."
            )

        cleaned = readback_text.strip()
        if len(cleaned) < 20 or cleaned.lower() in {"ok", "okay", "okay.", "got it", "yes", "ack"}:
            raise FieldSecurityOrHandoverError(
                "Minimal 'okay' acknowledgment rejected; incoming technician must read back open hazards and work."
            )

        lowered = cleaned.lower()
        for hazard in self.unresolved_hazards:
            key_terms = [w for w in re.findall(r"[a-z0-9]{4,}", hazard.lower())][:2]
            if key_terms and not any(term in lowered for term in key_terms):
                raise FieldSecurityOrHandoverError(
                    f"Incoming read-back omitted unresolved hazard: {hazard!r}"
                )
        for check in self.open_questions_and_checks:
            key_terms = [w for w in re.findall(r"[a-z0-9]{4,}", check.lower())][:2]
            if key_terms and not any(term in lowered for term in key_terms):
                raise FieldSecurityOrHandoverError(
                    f"Incoming read-back omitted open check: {check!r}"
                )

        self.handover_completed = True
        self.acknowledged_by_tech_id = incoming_tech_id
        self.incoming_readback_text = cleaned
        # Note: accepting shift handover transfers ownership continuity; it does NOT clear an active safety_hold!
        return {
            "handover_completed": True,
            "operational_status": self.operational_status,
            "hold_remains_active": self.operational_status == "safety_hold",
            "acknowledged_by": incoming_tech_id,
        }


@dataclass
class CMMSLocalDraftStore:
    """Copy/export-only CMMS draft store with offline queue, retry idempotency & tenant isolation."""

    _drafts_by_tenant: dict[str, dict[str, dict[str, Any]]] = field(default_factory=dict)
    _idem_keys: dict[tuple[str, str], str] = field(default_factory=dict)
    external_writes_attempted: int = 0

    def save_draft(
        self,
        *,
        authority: CapabilityTokenAuthority | None,
        short_code: str,
        capability_token: str | None,
        tenant_id: str,
        job_id: str,
        now_ms: int,
        idempotency_key: str,
        symptom: str,
        fault_code: str,
        action_taken: str,
        actual_outcome: str,
        epistemic_outcome: str,
        offline_local_buffer: bool = False,
    ) -> dict[str, Any]:
        if epistemic_outcome not in EPISTEMIC_OUTCOMES:
            raise FieldSecurityOrHandoverError(f"Invalid epistemic_outcome: {epistemic_outcome!r}")
        if not offline_local_buffer:
            if authority is None:
                raise FieldSecurityOrHandoverError("Authority required for online draft save.")
            authority.verify(
                short_code=short_code,
                capability_token=capability_token,
                expected_tenant_id=tenant_id,
                expected_job_id=job_id,
                required_op="edit",
                now_ms=now_ms,
            )

        idem_pair = (tenant_id, idempotency_key)
        tenant_bucket = self._drafts_by_tenant.setdefault(tenant_id, {})
        if idem_pair in self._idem_keys:
            return dict(tenant_bucket[self._idem_keys[idem_pair]])

        draft_id = f"cmms-draft-{len(tenant_bucket) + 1}"
        draft = {
            "draft_id": draft_id,
            "tenant_id": tenant_id,
            "job_id": job_id,
            "symptom": symptom,
            "fault_code": fault_code,
            "action_taken": action_taken,
            "actual_outcome": actual_outcome,
            "epistemic_outcome": epistemic_outcome,
            "delivery_status": "saved_local_offline"
            if offline_local_buffer
            else "saved_for_review_copy_export_only",
            "delivered_to_external_cmms": False,
        }
        tenant_bucket[draft_id] = draft
        self._idem_keys[idem_pair] = draft_id
        return dict(draft)

    def read_draft(
        self,
        *,
        authority: CapabilityTokenAuthority,
        short_code: str,
        capability_token: str | None,
        tenant_id: str,
        job_id: str,
        draft_id: str,
        now_ms: int,
    ) -> dict[str, Any]:
        authority.verify(
            short_code=short_code,
            capability_token=capability_token,
            expected_tenant_id=tenant_id,
            expected_job_id=job_id,
            required_op="view",
            now_ms=now_ms,
        )
        draft = self._drafts_by_tenant.get(tenant_id, {}).get(draft_id)
        if draft is None or draft["job_id"] != job_id:
            raise FieldSecurityOrHandoverError("Draft not found for authorized tenant/job.")
        return dict(draft)


def classify_ten_second_capture(
    *,
    what_changed: str,
    what_proved_recovery: str,
    independent_cause_confirmed: bool,
    cause_evidence_note: str,
    submitted_by_tech_id: str,
    tenant_id: str,
    equipment_entity_id: str,
) -> dict[str, Any]:
    """Separate observed recovery ('ran after part swap') from confirmed root cause (§4)."""
    if not what_changed.strip() or not what_proved_recovery.strip():
        raise FieldSecurityOrHandoverError(
            "Capture requires what_changed and what_proved_recovery."
        )

    if independent_cause_confirmed and len(cause_evidence_note.strip()) >= 12:
        epistemic = "confirmed_root_cause"
    else:
        epistemic = "observed_recovery_only"

    readback = (
        f"Changed: {what_changed.strip()} | Recovery check: {what_proved_recovery.strip()} | "
        f"Cause status: {epistemic}"
    )
    return {
        "readback_summary": readback,
        "personal_note": {
            "owner_tech_id": submitted_by_tech_id,
            "tenant_id": tenant_id,
            "what_changed": what_changed.strip(),
            "recovery_proof": what_proved_recovery.strip(),
            "epistemic_outcome": epistemic,
        },
        "asset_fix_record": {
            "tenant_id": tenant_id,
            "equipment_entity_id": equipment_entity_id,
            "what_changed": what_changed.strip(),
            "recovery_proof": what_proved_recovery.strip(),
            "cause_evidence_note": cause_evidence_note.strip(),
            "epistemic_outcome": epistemic,
            "source_label": "PRIOR_PLANT_EXPERIENCE_NOT_OEM",
        },
        "kg_proposal": {
            "equipment_entity_id": equipment_entity_id,
            "status": "proposed",
            "pending_supervisor_review": True,
            "epistemic_outcome": epistemic,
        },
    }
