"""FastAPI APIRouter for the Integrated One-Touch Service Manager backend."""

from __future__ import annotations

import base64
import os
from dataclasses import dataclass
from typing import Any, Optional
from urllib.parse import urlsplit

from fastapi import APIRouter, Request, Response, WebSocket
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from mira_voice.integrated.auth import (
    IntegratedAuthContext,
    IntegratedAuthError,
    IntegratedDeviceRegistry,
    validate_device_secret_hex,
    verify_internal_hub_secret,
)
from mira_voice.integrated.budget import IntegratedBudgetError, IntegratedBudgetGuard
from mira_voice.integrated.ledger import IntegratedLedger, IntegratedLedgerError
from mira_voice.integrated.livekit_agent import LiveKitSessionBroker
from mira_voice.integrated.livekit_control import verify_control_secret
from mira_voice.integrated.nameplate import (
    NameplateExtractor,
    OfflineNameplateExtractor,
    resolve_nameplate_citations,
)
from mira_voice.integrated.passdown_catalog import (
    build_passdown_draft_text,
    extract_affirmative_codes,
    extract_negated_codes,
    format_citations_for_field_sheet,
    match_manual_citations,
)
from mira_voice.integrated.sessions import IntegratedSessionError, IntegratedSessionService
from mira_voice.integrated.ws_field import IntegratedFieldBroker
from mira_voice.integrated.ws_relay import (
    CORRECTION_FENCE_HOLD_MESSAGE,
    IntegratedRelayBroker,
    _format_citation_for_field,
)
from mira_voice.interfaces import EvidenceProvider
from mira_voice.oem_knowledge import OEMKnowledgeStore
from mira_voice.safety_enforcer import HOLD_REFUSAL_MESSAGE, TERMINAL_EMERGENCY_MESSAGE


@dataclass
class IntegratedAppState:
    """Shared dependencies for integrated voice routes (isolated from public FieldAppState)."""

    devices: IntegratedDeviceRegistry
    ledger: IntegratedLedger
    budget: IntegratedBudgetGuard
    sessions: IntegratedSessionService
    field_broker: IntegratedFieldBroker
    relay_broker: Optional[IntegratedRelayBroker] = None
    livekit_broker: Optional[LiveKitSessionBroker] = None
    oem_store: Optional[EvidenceProvider] = None
    twilio_auth_token: str = ""
    nameplate_extractor: Optional[NameplateExtractor] = None


class EnrollDeviceBody(BaseModel):
    device_id: str = Field(..., min_length=1, max_length=128)
    device_secret_hex: str = Field(..., min_length=1)


class UpdateSettingsBody(BaseModel):
    scope: str = Field(default="user_personal")
    display_name: str = Field(default="Service Manager")
    mode: str = Field(default="dialer")
    primary_number: Optional[str] = None
    secondary_contact: Optional[str] = None
    admin_locked: bool = False
    min_safe_voice_apk_version: int = Field(default=1, ge=1)


class CreateSessionBody(BaseModel):
    job_id: Optional[str] = None
    site_id: Optional[str] = None
    asset_id: Optional[str] = None
    capability_version: int = Field(default=1, ge=1)


class CancelAttemptBody(BaseModel):
    operation_key: str = Field(..., min_length=1)
    reason: str = Field(default="user_canceled")


class EscalateHoldBody(BaseModel):
    escalation_seq: int = Field(..., ge=1)
    hold_tier: str = Field(default="HAZARD_TERMINAL")
    reported_site_id: Optional[str] = None
    reported_asset_id: Optional[str] = None
    reported_asset_epoch: Optional[int] = None
    scope_provenance: str = Field(default="explicit")
    reason: str = Field(default="hazard_reported")


class ClearExternalLatchBody(BaseModel):
    expected_external_latch_version: int = Field(..., ge=0)
    reason: str = Field(default="supervisor_verified_reassignment")


class ReserveLeaseBody(BaseModel):
    peer_session_ids: Optional[list[str]] = None
    max_peer_lease_expiry_ms: Optional[int] = None


class ReleaseLeaseBody(BaseModel):
    reason: str = Field(default="released")
    force_revoke: bool = False


class OperationBody(BaseModel):
    operation_id: str = Field(..., min_length=1)
    kind: str = Field(..., min_length=1)
    expected_revision: int = Field(..., ge=0)
    submitted_asset_id: str = Field(..., min_length=1)
    submitted_asset_epoch: int = Field(..., ge=0)
    submitted_fact_epoch: int = Field(..., ge=0)
    lease_epoch: Optional[int] = None
    payload: dict[str, Any] = Field(default_factory=dict)
    resolved_candidate_ids: Optional[list[str]] = None
    expected_correction_fence_version: Optional[int] = None


class CreateAttachmentBody(BaseModel):
    filename: str = Field(..., min_length=1, max_length=255)
    content_type: str = Field(..., min_length=1)
    data_base64: str = Field(..., min_length=1)
    caption: str = Field(default="")
    is_private: bool = True


class SpokenCorrectionBody(BaseModel):
    details: dict[str, Any] = Field(default_factory=dict)


class ClearCorrectionFenceBody(BaseModel):
    resolved_candidate_ids: list[str] = Field(default_factory=list)
    expected_correction_fence_version: int = Field(..., ge=0)
    reason: str = Field(default="verified_resolution")


class ReconcileRecoveryBody(BaseModel):
    prior_boot_epoch: int = Field(..., ge=0)
    recovery_generation: int = Field(..., ge=1)
    confirmed_clean: bool = False
    reported_hazards: list[dict[str, Any]] = Field(default_factory=list)
    reported_corrections: list[dict[str, Any]] = Field(default_factory=list)
    pending_escalations_present: bool = False


class CreatePreviewBody(BaseModel):
    audience: str = Field(..., description="shift or management")
    ttl_seconds: int = Field(default=300, ge=30, le=3600)


class PublishDisclosureBody(BaseModel):
    preview_id: str = Field(..., min_length=1)
    preview_digest: str = Field(..., min_length=1)
    grant_generation: int = Field(..., ge=1)


class RevokeDisclosureBody(BaseModel):
    audience: str = Field(..., description="shift or management")


class ConfirmPassdownDraftBody(BaseModel):
    draft_id: str = Field(..., min_length=1)
    draft_revision: int = Field(..., ge=1)
    draft_digest: str = Field(..., min_length=1)
    operation_id: Optional[str] = None


class CorrectPassdownModelBody(BaseModel):
    model: str = Field(..., min_length=1, max_length=128)
    context_note: str = Field(default="")
    operation_id: Optional[str] = None


class StopPlaybackBody(BaseModel):
    reason: str = Field(default="user_stop")


def _error_response(exc: Exception) -> JSONResponse:
    if isinstance(
        exc,
        (
            IntegratedAuthError,
            IntegratedBudgetError,
            IntegratedLedgerError,
            IntegratedSessionError,
        ),
    ):
        return JSONResponse(
            status_code=exc.status_code,
            content={"detail": exc.code, "message": exc.message},
            headers={"Cache-Control": "no-store"},
        )
    raise exc


def _build_twiml_candidate_urls(request: Request) -> list[str]:
    candidates: list[str] = [str(request.url)]
    path = request.url.path
    query = f"?{request.url.query}" if request.url.query else ""
    fwd_proto = (request.headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()
    fwd_host = (request.headers.get("x-forwarded-host") or "").split(",")[0].strip()
    if fwd_proto or fwd_host:
        eff_proto = fwd_proto or request.url.scheme
        eff_host = fwd_host or request.headers.get("host") or request.url.netloc
        if eff_host:
            fwd_url = f"{eff_proto}://{eff_host}{path}{query}"
            if fwd_url not in candidates:
                candidates.append(fwd_url)
    pub_base = os.environ.get("MIRA_VOICE_PUBLIC_URL", "").strip().rstrip("/")
    if pub_base:
        parsed = urlsplit(pub_base)
        if parsed.scheme and parsed.netloc:
            pub_url = f"{pub_base}{path}{query}"
            if pub_url not in candidates:
                candidates.append(pub_url)
    return candidates


def _resolve_relay_ws_base(request: Request) -> str:
    fwd_proto = (request.headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()
    fwd_host = (request.headers.get("x-forwarded-host") or "").split(",")[0].strip()
    if fwd_proto or fwd_host:
        eff_proto = fwd_proto or request.url.scheme
        eff_host = fwd_host or request.headers.get("host") or request.url.netloc or "localhost:8000"
        scheme = "wss" if eff_proto == "https" else "ws"
        return f"{scheme}://{eff_host}"
    scheme = "wss" if request.url.scheme == "https" else "ws"
    host = request.headers.get("host") or request.url.netloc or "localhost:8000"
    return f"{scheme}://{host}"


def create_integrated_router(state: IntegratedAppState) -> APIRouter:
    """Create the FastAPI router for all Integrated One-Touch Service Manager endpoints."""
    router = APIRouter()

    async def _auth(request: Request) -> IntegratedAuthContext:
        verify_internal_hub_secret(request.headers)
        body = await request.body()
        return state.devices.verify_signed_request(
            headers=request.headers,
            method=request.method,
            path=request.url.path,
            body_bytes=body,
        )

    # ------------------------------------------------------------------
    # Device Enrollment (Hub-authenticated, no prior device signature)
    # ------------------------------------------------------------------

    @router.post("/api/voice/devices/enroll")
    async def enroll_device(request: Request, body: EnrollDeviceBody) -> Response:
        try:
            verify_internal_hub_secret(request.headers)
            norm = {k.lower(): v for k, v in request.headers.items()}
            tenant_id = (norm.get("x-mira-tenant-id") or "").strip()
            user_id = (norm.get("x-mira-user-id") or "").strip()
            if not tenant_id or not user_id:
                raise IntegratedAuthError(401, "UNAUTHENTICATED", "Missing tenant or user identity")
            device_id = body.device_id.strip()
            if not device_id:
                raise IntegratedAuthError(400, "INVALID_DEVICE_ID", "device_id is required")
            secret_hex = validate_device_secret_hex(body.device_secret_hex)
            state.devices.enroll_device(
                tenant_id=tenant_id,
                user_id=user_id,
                device_id=device_id,
                device_secret_hex=secret_hex,
            )
            return JSONResponse(
                status_code=200,
                content={
                    "enrolled": True,
                    "device_id": device_id,
                    "tenant_id": tenant_id,
                    "user_id": user_id,
                },
                headers={"Cache-Control": "no-store"},
            )
        except Exception as exc:
            return _error_response(exc)

    # ------------------------------------------------------------------
    # Settings
    # ------------------------------------------------------------------

    @router.get("/api/voice/settings")
    async def get_settings(request: Request) -> Response:
        try:
            auth = await _auth(request)
            data = state.sessions.get_settings(auth=auth)
            return JSONResponse(
                status_code=200,
                content=data,
                headers={
                    "Cache-Control": "no-store",
                    "ETag": str(data["effective"]["etag"]),
                },
            )
        except Exception as exc:
            return _error_response(exc)

    @router.put("/api/voice/settings")
    async def put_settings(request: Request, body: UpdateSettingsBody) -> Response:
        try:
            auth = await _auth(request)
            updated = state.sessions.update_settings(
                auth=auth,
                scope=body.scope,
                if_match=request.headers.get("if-match"),
                display_name=body.display_name,
                mode=body.mode,
                primary_number=body.primary_number,
                secondary_contact=body.secondary_contact,
                admin_locked=body.admin_locked,
                min_safe_voice_apk_version=body.min_safe_voice_apk_version,
            )
            return JSONResponse(
                status_code=200,
                content=updated,
                headers={"Cache-Control": "no-store", "ETag": str(updated["etag"])},
            )
        except Exception as exc:
            return _error_response(exc)

    # ------------------------------------------------------------------
    # Sessions & Attempts
    # ------------------------------------------------------------------

    @router.post("/api/voice/sessions")
    async def create_session(request: Request, body: CreateSessionBody) -> Response:
        try:
            auth = await _auth(request)
            idem_key = request.headers.get("idempotency-key", "")
            status_code, payload = state.sessions.create_session(
                auth=auth,
                idempotency_key=idem_key,
                job_id=body.job_id,
                site_id=body.site_id,
                asset_id=body.asset_id,
                capability_version=body.capability_version,
            )
            return JSONResponse(
                status_code=status_code,
                content=payload,
                headers={"Cache-Control": "no-store"},
            )
        except Exception as exc:
            return _error_response(exc)

    @router.get("/api/voice/sessions/{session_id}")
    async def get_session(request: Request, session_id: str) -> Response:
        try:
            auth = await _auth(request)
            data = state.sessions.get_session(auth=auth, session_id=session_id)
            return JSONResponse(
                status_code=200, content=data, headers={"Cache-Control": "no-store"}
            )
        except Exception as exc:
            return _error_response(exc)

    @router.post("/api/voice/sessions/{session_id}/end")
    async def end_session(request: Request, session_id: str) -> Response:
        try:
            auth = await _auth(request)
            data = state.sessions.end_session(auth=auth, session_id=session_id)
            return JSONResponse(
                status_code=200, content=data, headers={"Cache-Control": "no-store"}
            )
        except Exception as exc:
            return _error_response(exc)

    @router.post("/api/voice/sessions/{session_id}/ticket")
    async def issue_ticket(request: Request, session_id: str) -> Response:
        try:
            auth = await _auth(request)
            data = state.sessions.issue_ticket(auth=auth, session_id=session_id)
            return JSONResponse(
                status_code=200, content=data, headers={"Cache-Control": "no-store"}
            )
        except Exception as exc:
            return _error_response(exc)

    @router.post("/api/voice/attempts/cancel")
    async def cancel_attempt(request: Request, body: CancelAttemptBody) -> Response:
        try:
            auth = await _auth(request)
            data = state.sessions.cancel_attempt(
                auth=auth, operation_key=body.operation_key, reason=body.reason
            )
            return JSONResponse(
                status_code=200, content=data, headers={"Cache-Control": "no-store"}
            )
        except Exception as exc:
            return _error_response(exc)

    # ------------------------------------------------------------------
    # Jobs, Holds, Leases, Operations, Spoken Corrections & Reconciliation
    # ------------------------------------------------------------------

    @router.get("/api/voice/jobs")
    async def list_jobs(request: Request) -> Response:
        try:
            auth = await _auth(request)
            jobs = state.ledger.list_jobs(tenant_id=auth.tenant_id, user_id=auth.user_id)
            return JSONResponse(
                status_code=200, content={"jobs": jobs}, headers={"Cache-Control": "no-store"}
            )
        except Exception as exc:
            return _error_response(exc)

    @router.get("/api/voice/jobs/{job_id}")
    async def get_job(request: Request, job_id: str) -> Response:
        try:
            auth = await _auth(request)
            snap = state.ledger.get_snapshot(tenant_id=auth.tenant_id, job_id=job_id, auth=auth)
            return JSONResponse(
                status_code=200, content=snap, headers={"Cache-Control": "no-store"}
            )
        except Exception as exc:
            return _error_response(exc)

    @router.post("/api/voice/jobs/{job_id}/escalate-hold")
    async def escalate_hold(request: Request, job_id: str, body: EscalateHoldBody) -> Response:
        try:
            auth = await _auth(request)
            result = state.ledger.escalate_hold(
                auth=auth,
                job_id=job_id,
                escalation_seq=body.escalation_seq,
                hold_tier=body.hold_tier,
                reported_site_id=body.reported_site_id,
                reported_asset_id=body.reported_asset_id,
                reported_asset_epoch=body.reported_asset_epoch,
                scope_provenance=body.scope_provenance,
                reason=body.reason,
            )
            for evt in result.get("opaque_external_events", []):
                target_job_id = str(evt["target_job_id"])
                state.field_broker.invalidate_job_acks(auth.tenant_id, target_job_id)
                await state.field_broker.broadcast_to_job(
                    tenant_id=auth.tenant_id,
                    job_id=target_job_id,
                    message=dict(evt["payload"]),
                )
                if state.livekit_broker is not None:
                    await state.livekit_broker.notify_job_suppressed(
                        tenant_id=auth.tenant_id,
                        job_id=target_job_id,
                        reason="external_scope_hold",
                        speak_message=TERMINAL_EMERGENCY_MESSAGE,
                    )
            state.field_broker.invalidate_job_acks(auth.tenant_id, job_id)
            job_snap = state.ledger.get_snapshot(tenant_id=auth.tenant_id, job_id=job_id)
            await state.field_broker.broadcast_to_job(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                message=job_snap,
            )
            if state.relay_broker is not None:
                await state.relay_broker.notify_job_suppressed(
                    tenant_id=auth.tenant_id,
                    job_id=job_id,
                    reason="escalate_hold",
                    speak_message=TERMINAL_EMERGENCY_MESSAGE,
                )
            if state.livekit_broker is not None:
                lk_speak = (
                    TERMINAL_EMERGENCY_MESSAGE
                    if str(job_snap.get("effective_hold") or body.hold_tier) == "HAZARD_TERMINAL"
                    else HOLD_REFUSAL_MESSAGE
                )
                await state.livekit_broker.notify_job_suppressed(
                    tenant_id=auth.tenant_id,
                    job_id=job_id,
                    reason="escalate_hold",
                    speak_message=lk_speak,
                )
            return JSONResponse(
                status_code=200, content=result, headers={"Cache-Control": "no-store"}
            )
        except Exception as exc:
            return _error_response(exc)

    @router.post("/api/voice/jobs/{job_id}/external-latch/clear")
    async def clear_external_latch(
        request: Request, job_id: str, body: ClearExternalLatchBody
    ) -> Response:
        try:
            auth = await _auth(request)
            snap = state.ledger.clear_external_latch(
                auth=auth,
                job_id=job_id,
                expected_external_latch_version=body.expected_external_latch_version,
                reason=body.reason,
            )
            state.field_broker.invalidate_job_acks(auth.tenant_id, job_id)
            await state.field_broker.broadcast_to_job(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                message=snap,
            )
            return JSONResponse(
                status_code=200, content=snap, headers={"Cache-Control": "no-store"}
            )
        except Exception as exc:
            return _error_response(exc)

    @router.post("/api/voice/jobs/{job_id}/lease/reserve")
    async def reserve_lease(request: Request, job_id: str, body: ReserveLeaseBody) -> Response:
        try:
            auth = await _auth(request)
            peers = (
                body.peer_session_ids
                if body.peer_session_ids is not None
                else state.field_broker.active_peer_sessions_for_job(
                    tenant_id=auth.tenant_id,
                    job_id=job_id,
                    exclude_device_id=auth.authenticated_device_id,
                )
            )
            res = state.ledger.reserve_correction_lease(
                auth=auth,
                job_id=job_id,
                active_peer_session_ids=peers,
                max_peer_lease_expiry_ms=body.max_peer_lease_expiry_ms,
            )
            state.field_broker.invalidate_job_acks(auth.tenant_id, job_id)
            await state.field_broker.broadcast_to_job(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                message={
                    "type": "lease_state_changed",
                    "job_id": job_id,
                    "lease_state": res["lease_state"],
                    "lease_epoch": res["lease_epoch"],
                    "reservation_epoch": res["reservation_epoch"],
                },
            )
            if state.livekit_broker is not None:
                await state.livekit_broker.notify_job_suppressed(
                    tenant_id=auth.tenant_id,
                    job_id=job_id,
                    reason="lease_reserved",
                    speak_message=None,
                )
            return JSONResponse(status_code=200, content=res, headers={"Cache-Control": "no-store"})
        except Exception as exc:
            return _error_response(exc)

    @router.post("/api/voice/jobs/{job_id}/lease/release")
    async def release_lease(request: Request, job_id: str, body: ReleaseLeaseBody) -> Response:
        try:
            auth = await _auth(request)
            snap = state.ledger.release_or_revoke_lease(
                auth=auth,
                job_id=job_id,
                reason=body.reason,
                force_revoke=body.force_revoke,
            )
            await state.field_broker.broadcast_to_job(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                message=snap,
            )
            return JSONResponse(
                status_code=200, content=snap, headers={"Cache-Control": "no-store"}
            )
        except Exception as exc:
            return _error_response(exc)

    def _make_passdown_resolver(*, job_id: str, context_note: str = "") -> Any:
        def _resolve(
            raw_model: str, asset_id: str, asset_epoch: int, fact_epoch: int
        ) -> dict[str, Any]:
            oem = state.oem_store or OEMKnowledgeStore()
            model_label, matched, supported = match_manual_citations(
                oem,
                raw_model,
                explicit_model=raw_model,
            )
            formatted = format_citations_for_field_sheet(
                matched,
                asset_epoch=asset_epoch,
                fact_epoch=fact_epoch,
            )
            notice = (
                None
                if supported
                else (
                    f"No verified OEM manual page available for {model_label}. "
                    "Previous citation removed."
                )
            )
            draft_text = build_passdown_draft_text(
                equipment_model=model_label,
                citations=formatted,
                job_id=job_id,
                asset_id=asset_id,
                context_note=context_note,
            )
            explicit_codes = extract_affirmative_codes(raw_model)
            negated_codes = extract_negated_codes(raw_model)
            observed_fault_code: Optional[str] = None
            if supported and matched and explicit_codes:
                for cit in matched:
                    if (
                        str(cit.record_type).upper() == "FAULT"
                        and cit.fault_code.upper() in explicit_codes
                    ):
                        observed_fault_code = cit.fault_code
                        break
            return {
                "equipment_model": model_label,
                "confirmed_vendor": matched[0].manufacturer if (supported and matched) else None,
                "confirmed_code": observed_fault_code,
                "negated_codes": sorted(negated_codes),
                "citations": formatted,
                "citation_status": "verified" if supported else "unsupported_model",
                "unsupported_notice": notice,
                "summary_text": draft_text,
            }

        return _resolve

    @router.post("/api/voice/jobs/{job_id}/operations")
    async def apply_operation(request: Request, job_id: str, body: OperationBody) -> Response:
        try:
            auth = await _auth(request)
            resolver = (
                _make_passdown_resolver(job_id=job_id) if body.kind == "correct_equipment" else None
            )
            res = state.ledger.apply_operation(
                auth=auth,
                job_id=job_id,
                operation_id=body.operation_id,
                kind=body.kind,
                expected_revision=body.expected_revision,
                submitted_asset_id=body.submitted_asset_id,
                submitted_asset_epoch=body.submitted_asset_epoch,
                submitted_fact_epoch=body.submitted_fact_epoch,
                lease_epoch=body.lease_epoch,
                payload=body.payload,
                resolved_candidate_ids=body.resolved_candidate_ids,
                expected_correction_fence_version=body.expected_correction_fence_version,
                passdown_draft_resolver=resolver,
            )
            if isinstance(res, dict) and res.get("deduplicated"):
                return JSONResponse(
                    status_code=200, content=res, headers={"Cache-Control": "no-store"}
                )
            if body.kind == "correct_equipment":
                state.field_broker.invalidate_job_acks(auth.tenant_id, job_id)
            job_snap = (
                res["snapshot"]
                if isinstance(res, dict) and isinstance(res.get("snapshot"), dict)
                else state.ledger.get_snapshot(tenant_id=auth.tenant_id, job_id=job_id)
            )
            await state.field_broker.broadcast_to_job(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                message=job_snap,
            )
            if body.kind == "correct_equipment":
                if state.relay_broker is not None:
                    await state.relay_broker.notify_job_suppressed(
                        tenant_id=auth.tenant_id,
                        job_id=job_id,
                        reason="equipment_corrected",
                        speak_message=None,
                    )
                if state.livekit_broker is not None:
                    await state.livekit_broker.notify_job_suppressed(
                        tenant_id=auth.tenant_id,
                        job_id=job_id,
                        reason="equipment_corrected",
                        speak_message=None,
                    )
            return JSONResponse(status_code=200, content=res, headers={"Cache-Control": "no-store"})
        except Exception as exc:
            return _error_response(exc)

    @router.post("/api/voice/jobs/{job_id}/passdown-draft/confirm")
    async def confirm_passdown_draft(
        request: Request, job_id: str, body: ConfirmPassdownDraftBody
    ) -> Response:
        try:
            auth = await _auth(request)
            res = state.ledger.confirm_passdown_draft(
                auth=auth,
                job_id=job_id,
                draft_id=body.draft_id,
                draft_revision=body.draft_revision,
                draft_digest=body.draft_digest,
                operation_id=body.operation_id,
            )
            await state.field_broker.broadcast_to_job(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                message=res["snapshot"],
            )
            return JSONResponse(status_code=200, content=res, headers={"Cache-Control": "no-store"})
        except Exception as exc:
            return _error_response(exc)

    @router.post("/api/voice/jobs/{job_id}/passdown-draft/correct-model")
    async def correct_passdown_model(
        request: Request, job_id: str, body: CorrectPassdownModelBody
    ) -> Response:
        try:
            auth = await _auth(request)
            res = state.ledger.correct_passdown_model(
                auth=auth,
                job_id=job_id,
                model=body.model,
                context_note=body.context_note,
                operation_id=body.operation_id,
                resolver=_make_passdown_resolver(job_id=job_id, context_note=body.context_note),
            )
            if not res.get("deduplicated"):
                await state.field_broker.broadcast_to_job(
                    tenant_id=auth.tenant_id,
                    job_id=job_id,
                    message=res["snapshot"],
                )
            return JSONResponse(status_code=200, content=res, headers={"Cache-Control": "no-store"})
        except Exception as exc:
            return _error_response(exc)

    @router.post("/api/voice/jobs/{job_id}/stop-playback")
    async def stop_playback(request: Request, job_id: str, body: StopPlaybackBody) -> Response:
        try:
            auth = await _auth(request)
            snap = state.ledger.set_playback_stopped(
                auth=auth,
                job_id=job_id,
                stopped=True,
                reason=body.reason,
            )
            await state.field_broker.broadcast_to_job(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                message=snap,
            )
            if state.relay_broker is not None:
                await state.relay_broker.notify_job_suppressed(
                    tenant_id=auth.tenant_id,
                    job_id=job_id,
                    reason="user_stop_playback",
                    speak_message=None,
                )
            if state.livekit_broker is not None:
                await state.livekit_broker.notify_job_suppressed(
                    tenant_id=auth.tenant_id,
                    job_id=job_id,
                    reason="user_stop_playback",
                    speak_message=None,
                )
            return JSONResponse(
                status_code=200,
                content={"stopped": True, "job_id": job_id, "snapshot": snap},
                headers={"Cache-Control": "no-store"},
            )
        except Exception as exc:
            return _error_response(exc)

    @router.post("/api/voice/jobs/{job_id}/attachments")
    async def create_attachment(
        request: Request, job_id: str, body: CreateAttachmentBody
    ) -> Response:
        try:
            auth = await _auth(request)
            att = state.ledger.add_attachment(
                auth=auth,
                job_id=job_id,
                filename=body.filename,
                content_type=body.content_type,
                data_base64=body.data_base64,
                caption=body.caption,
                is_private=body.is_private,
            )
            clean_b64 = (body.data_base64 or "").strip()
            if clean_b64.startswith("data:") and "," in clean_b64:
                clean_b64 = clean_b64.split(",", 1)[1].strip()
            raw_bytes = base64.b64decode(clean_b64, validate=True)

            extractor = state.nameplate_extractor or OfflineNameplateExtractor()
            analysis = extractor.extract(
                raw_bytes=raw_bytes,
                content_type=att["content_type"],
                caption=att["caption"],
            )

            formatted_citations: list[dict[str, Any]] = []
            extracted_payload: Optional[dict[str, Any]] = None
            equipment_conflict = False
            reconciliation_required = False
            correction_candidate: Optional[dict[str, Any]] = None
            if analysis is not None and analysis.has_equipment_or_fault:
                extracted_payload = analysis.to_dict()
                pre_snap = state.ledger.get_snapshot(tenant_id=auth.tenant_id, job_id=job_id)
                matched_cits = resolve_nameplate_citations(state.oem_store, analysis)
                resolved_fault = matched_cits[0].fault_code if matched_cits else analysis.fault_code
                update_res = state.ledger.update_extracted_equipment(
                    tenant_id=auth.tenant_id,
                    job_id=job_id,
                    vendor=analysis.vendor,
                    model=analysis.model,
                    fault_code=resolved_fault,
                )
                equipment_conflict = bool(update_res.get("equipment_conflict"))
                reconciliation_required = bool(update_res.get("reconciliation_required"))
                correction_candidate = update_res.get("correction_candidate")

                if equipment_conflict:
                    # Conflicting nameplate photo opened a pending equipment-correction fence,
                    # bumped asset_epoch, and invalidated obsolete passdown draft & citations.
                    # Never persist or broadcast unconfirmed citations or proactive advice!
                    formatted_citations = []
                    job_snap = state.ledger.get_snapshot(tenant_id=auth.tenant_id, job_id=job_id)
                    await state.field_broker.broadcast_to_job(
                        tenant_id=auth.tenant_id,
                        job_id=job_id,
                        message=job_snap,
                    )
                    photo_analysis_event: dict[str, Any] = {
                        "type": "photo_analysis",
                        "job_id": job_id,
                        "session_id": job_snap.get("session"),
                        "asset_epoch": int(job_snap["asset_epoch"]),
                        "attachment_id": att["attachment_id"],
                        "vendor": analysis.vendor,
                        "model": analysis.model,
                        "fault_code": resolved_fault,
                        "citations": [],
                        "spoken": False,
                        "conflict": True,
                        "reconciliation_required": True,
                        "ts": att["created_at"],
                    }
                    await state.field_broker.broadcast_to_job(
                        tenant_id=auth.tenant_id,
                        job_id=job_id,
                        message=photo_analysis_event,
                    )
                else:
                    formatted_citations = [
                        _format_citation_for_field(
                            c,
                            asset_epoch=int(pre_snap["asset_epoch"]),
                            fact_epoch=int(pre_snap["fact_epoch"]),
                        )
                        for c in matched_cits
                    ]
                    if formatted_citations:
                        state.ledger.upsert_job_citations(
                            tenant_id=auth.tenant_id,
                            job_id=job_id,
                            citations=formatted_citations,
                        )

                    job_snap = state.ledger.get_snapshot(tenant_id=auth.tenant_id, job_id=job_id)
                    await state.field_broker.broadcast_to_job(
                        tenant_id=auth.tenant_id,
                        job_id=job_id,
                        message=job_snap,
                    )

                    photo_analysis_event = {
                        "type": "photo_analysis",
                        "job_id": job_id,
                        "session_id": job_snap.get("session"),
                        "asset_epoch": int(job_snap["asset_epoch"]),
                        "attachment_id": att["attachment_id"],
                        "vendor": analysis.vendor,
                        "model": analysis.model,
                        "fault_code": resolved_fault,
                        "citations": formatted_citations,
                        "spoken": False,
                        "conflict": False,
                        "reconciliation_required": False,
                        "ts": att["created_at"],
                    }
                    if state.relay_broker is not None:
                        await state.relay_broker.inject_photo_context(
                            tenant_id=auth.tenant_id,
                            job_id=job_id,
                            analysis=analysis,
                            citations=formatted_citations,
                            photo_analysis_event=photo_analysis_event,
                        )
                    else:
                        await state.field_broker.broadcast_to_job(
                            tenant_id=auth.tenant_id,
                            job_id=job_id,
                            message=photo_analysis_event,
                        )
            else:
                job_snap = state.ledger.get_snapshot(tenant_id=auth.tenant_id, job_id=job_id)
                await state.field_broker.broadcast_to_job(
                    tenant_id=auth.tenant_id,
                    job_id=job_id,
                    message=job_snap,
                )

            response_body = {
                **att,
                "extracted": extracted_payload,
                "citations": formatted_citations,
                "asset_epoch": int(job_snap["asset_epoch"]),
                "equipment_conflict": equipment_conflict,
                "reconciliation_required": reconciliation_required,
                "correction_candidate": correction_candidate,
            }
            return JSONResponse(
                status_code=201, content=response_body, headers={"Cache-Control": "no-store"}
            )
        except Exception as exc:
            return _error_response(exc)

    @router.post("/api/voice/jobs/{job_id}/spoken-correction")
    async def spoken_correction(
        request: Request, job_id: str, body: SpokenCorrectionBody
    ) -> Response:
        try:
            auth = await _auth(request)
            res = state.ledger.record_spoken_correction(
                tenant_id=auth.tenant_id, job_id=job_id, details=body.details, auth=auth
            )
            state.field_broker.invalidate_job_acks(auth.tenant_id, job_id)
            await state.field_broker.broadcast_to_job(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                message={
                    "type": "spoken_correction_detected",
                    "job_id": job_id,
                    "candidate_id": res["candidate_id"],
                    "correction_fence_version": res["correction_fence_version"],
                },
            )
            if state.relay_broker is not None:
                await state.relay_broker.notify_job_suppressed(
                    tenant_id=auth.tenant_id,
                    job_id=job_id,
                    reason="spoken_correction_detected",
                    speak_message=CORRECTION_FENCE_HOLD_MESSAGE,
                )
            if state.livekit_broker is not None:
                await state.livekit_broker.notify_job_suppressed(
                    tenant_id=auth.tenant_id,
                    job_id=job_id,
                    reason="spoken_correction_detected",
                    speak_message=CORRECTION_FENCE_HOLD_MESSAGE,
                )
            return JSONResponse(status_code=200, content=res, headers={"Cache-Control": "no-store"})
        except Exception as exc:
            return _error_response(exc)

    @router.post("/api/voice/jobs/{job_id}/correction-fence/clear")
    async def clear_correction_fence(
        request: Request, job_id: str, body: ClearCorrectionFenceBody
    ) -> Response:
        try:
            auth = await _auth(request)
            snap = state.ledger.clear_correction_fence(
                auth=auth,
                job_id=job_id,
                resolved_candidate_ids=body.resolved_candidate_ids,
                expected_correction_fence_version=body.expected_correction_fence_version,
                reason=body.reason,
            )
            await state.field_broker.broadcast_to_job(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                message=snap,
            )
            return JSONResponse(
                status_code=200, content=snap, headers={"Cache-Control": "no-store"}
            )
        except Exception as exc:
            return _error_response(exc)

    @router.post("/api/voice/recovery/reconcile")
    async def reconcile_recovery(request: Request, body: ReconcileRecoveryBody) -> Response:
        try:
            auth = await _auth(request)
            res = state.ledger.reconcile_recovery_fence(
                auth=auth,
                prior_boot_epoch=body.prior_boot_epoch,
                recovery_generation=body.recovery_generation,
                confirmed_clean=body.confirmed_clean,
                reported_hazards=body.reported_hazards,
                reported_corrections=body.reported_corrections,
                pending_escalations_present=body.pending_escalations_present,
            )
            return JSONResponse(status_code=200, content=res, headers={"Cache-Control": "no-store"})
        except Exception as exc:
            return _error_response(exc)

    # ------------------------------------------------------------------
    # Device-bound previews, orthogonal disclosures & revocation
    # ------------------------------------------------------------------

    @router.post("/api/voice/jobs/{job_id}/preview")
    async def create_preview(request: Request, job_id: str, body: CreatePreviewBody) -> Response:
        try:
            auth = await _auth(request)
            res = state.ledger.create_preview(
                auth=auth, job_id=job_id, audience=body.audience, ttl_seconds=body.ttl_seconds
            )
            return JSONResponse(status_code=200, content=res, headers={"Cache-Control": "no-store"})
        except Exception as exc:
            return _error_response(exc)

    @router.post("/api/voice/jobs/{job_id}/share-shift")
    async def share_shift(request: Request, job_id: str, body: PublishDisclosureBody) -> Response:
        try:
            auth = await _auth(request)
            res = state.ledger.publish_disclosure(
                auth=auth,
                job_id=job_id,
                audience="shift",
                preview_id=body.preview_id,
                preview_digest=body.preview_digest,
                grant_generation=body.grant_generation,
            )
            return JSONResponse(status_code=200, content=res, headers={"Cache-Control": "no-store"})
        except Exception as exc:
            return _error_response(exc)

    @router.post("/api/voice/jobs/{job_id}/approve-management-report")
    async def approve_management_report(
        request: Request, job_id: str, body: PublishDisclosureBody
    ) -> Response:
        try:
            auth = await _auth(request)
            res = state.ledger.publish_disclosure(
                auth=auth,
                job_id=job_id,
                audience="management",
                preview_id=body.preview_id,
                preview_digest=body.preview_digest,
                grant_generation=body.grant_generation,
            )
            return JSONResponse(status_code=200, content=res, headers={"Cache-Control": "no-store"})
        except Exception as exc:
            return _error_response(exc)

    @router.post("/api/voice/jobs/{job_id}/revoke")
    async def revoke_disclosure(
        request: Request, job_id: str, body: RevokeDisclosureBody
    ) -> Response:
        try:
            auth = await _auth(request)
            res = state.ledger.revoke_disclosure(auth=auth, job_id=job_id, audience=body.audience)
            await state.field_broker.broadcast_to_job(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                message={
                    "type": "disclosure_revoked",
                    "job_id": job_id,
                    "audience": body.audience,
                    "grant_generation": res["grant_generation"],
                },
            )
            return JSONResponse(status_code=200, content=res, headers={"Cache-Control": "no-store"})
        except Exception as exc:
            return _error_response(exc)

    # ------------------------------------------------------------------
    # Dedicated /integrated/twiml & /integrated/field WebSocket
    # ------------------------------------------------------------------

    @router.post("/integrated/twiml")
    async def integrated_twiml(request: Request) -> Response:
        try:
            form_data = await request.form()
            params = {str(k): str(v) for k, v in form_data.items()}
            provided_sig = request.headers.get("X-Twilio-Signature", "")
            status_code, twiml_xml, extra_headers = state.sessions.handle_integrated_twiml(
                candidate_urls=_build_twiml_candidate_urls(request),
                provided_signature=provided_sig,
                params=params,
                twilio_auth_token=state.twilio_auth_token,
                relay_ws_base_url=_resolve_relay_ws_base(request),
            )
            return Response(
                content=twiml_xml,
                media_type="application/xml",
                status_code=status_code,
                headers={"Cache-Control": "no-store", **extra_headers},
            )
        except Exception as exc:
            return _error_response(exc)

    @router.post("/internal/field/broadcast")
    async def internal_field_broadcast(request: Request) -> Response:
        ok, status_code, code = verify_control_secret(request.headers)
        if not ok:
            return JSONResponse(
                status_code=status_code,
                content={"detail": code},
                headers={"Cache-Control": "no-store"},
            )
        try:
            payload = await request.json()
        except Exception:
            return JSONResponse(status_code=400, content={"detail": "INVALID_JSON"})
        if not isinstance(payload, dict):
            return JSONResponse(status_code=400, content={"detail": "INVALID_PAYLOAD"})
        tenant_id = str(payload.get("tenant_id") or "").strip()
        job_id = str(payload.get("job_id") or "").strip()
        message = payload.get("message")
        if not tenant_id or not job_id or not isinstance(message, dict):
            return JSONResponse(status_code=400, content={"detail": "MISSING_REQUIRED_FIELDS"})
        sent = await state.field_broker.broadcast_to_job(
            tenant_id=tenant_id,
            job_id=job_id,
            message=message,
            forward_remote=False,
        )
        return JSONResponse(
            status_code=200,
            content={"status": "ok", "sent": int(sent)},
            headers={"Cache-Control": "no-store"},
        )

    @router.websocket("/integrated/field")
    async def integrated_field_ws(websocket: WebSocket) -> None:
        await state.field_broker.handle_websocket(websocket)

    @router.websocket("/integrated/relay")
    async def integrated_relay_ws(websocket: WebSocket) -> None:
        if state.relay_broker is None:
            await websocket.close(code=1011, reason="relay_unconfigured")
            return
        await state.relay_broker.handle_websocket(websocket)

    return router
