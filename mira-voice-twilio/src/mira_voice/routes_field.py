"""FastAPI routes for companion pairing, field sheets, SSE, and PIN-gated voice releases."""

from __future__ import annotations

import hashlib
import os
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Optional

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse, PlainTextResponse, StreamingResponse
from pydantic import BaseModel, Field

from mira_voice.acl_auth import (
    JOIN_CHALLENGE_COOKIE_NAME,
    SESSION_COOKIE_NAME,
    SQLiteACLStore,
)
from mira_voice.incident_controller import IncidentController
from mira_voice.interfaces import (
    ACLRole,
    CredentialPurpose,
    EvidenceRecord,
    ManagementApprovalState,
    ObservationScope,
)
from mira_voice.reporting import ReportingError, ReportingService
from mira_voice.sse_broker import SafetyHeader, SSEBroker

PACKAGE_ROOT = Path(__file__).resolve().parents[2]
COMPANION_DIR = PACKAGE_ROOT / "web" / "companion"


def _sha256_file_or_empty(path: Path) -> str:
    if not path.is_file():
        return ""
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _compute_companion_bundle_sha256(companion_dir: Path) -> str:
    hasher = hashlib.sha256()
    for name in ("index.html", "companion.css", "companion.js"):
        asset = companion_dir / name
        if not asset.is_file():
            continue
        hasher.update(name.encode("utf-8"))
        hasher.update(b"\x00")
        hasher.update(asset.read_bytes())
        hasher.update(b"\x00")
    return hasher.hexdigest()


def _resolve_git_commit_sha(package_root: Path) -> str:
    env_sha = os.environ.get("MIRA_GIT_COMMIT_SHA", "").strip()
    if len(env_sha) == 40:
        return env_sha
    try:
        proc = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=str(package_root),
            capture_output=True,
            text=True,
            check=False,
        )
        sha = proc.stdout.strip()
        if proc.returncode == 0 and len(sha) == 40:
            return sha
    except Exception:
        pass
    return "0" * 40


def compute_health_parity_hashes(
    *,
    offline_only_mode: bool = True,
    package_root: Path = PACKAGE_ROOT,
) -> dict[str, Any]:
    """Return the 6 §11.3 / companion parity fields for GET /health."""
    return {
        "git_commit_sha": _resolve_git_commit_sha(package_root),
        "requirements_lock_sha256": _sha256_file_or_empty(package_root / "requirements.lock"),
        "fixture_manifest_sha256": _sha256_file_or_empty(
            package_root / "fixtures" / "fixture_manifest.json"
        ),
        "safety_rules_sha256": _sha256_file_or_empty(
            package_root
            / "packages"
            / "mira-safety-guard"
            / "python"
            / "mira_safety_guard"
            / "rules.json"
        ),
        "companion_bundle_sha256": _compute_companion_bundle_sha256(
            package_root / "web" / "companion"
        ),
        "offline_only_mode": bool(offline_only_mode),
    }


@dataclass
class FieldAppState:
    """Shared runtime dependencies injected into field & voice routes."""

    acl_store: SQLiteACLStore
    reporting: ReportingService
    sse_broker: SSEBroker
    controller: Optional[IncidentController] = None
    citations_by_job: dict[str, list[EvidenceRecord]] = field(default_factory=dict)
    secure_cookies: bool = False
    offline_only_mode: bool = True
    emit_p2_bridge: Optional[Callable[[str, str, int, str], bool]] = None


class PairRequest(BaseModel):
    code: str = Field(..., min_length=1)
    purpose: str = Field(default="owner_pair")


class RevisionActionRequest(BaseModel):
    expected_rev: int = Field(..., ge=0)


class EditObservationRequest(BaseModel):
    expected_rev: int = Field(..., ge=0)
    text: str = Field(..., min_length=1)
    fact_domain: str = Field(default="general")
    scope: str = Field(default="incident")


class ReaderClaimRequest(BaseModel):
    role: str = Field(..., description="shift_reader or management_reader")
    ttl_seconds: int = Field(default=900, ge=30, le=86400)


class RevokeRequest(BaseModel):
    audience: str = Field(..., description="shift or management (or role name)")


class VoiceReleaseRequest(BaseModel):
    plant_did: str = Field(..., min_length=1)
    pin: Optional[str] = Field(default=None)
    expected_rev: int = Field(..., ge=0)


class CallbackRecoveryRequest(BaseModel):
    incoming_call_sid: str = Field(..., min_length=1)
    plant_did: str = Field(..., min_length=1)
    code: str = Field(..., min_length=1)


def _extract_client_ip(request: Request) -> str:
    xff = request.headers.get("x-forwarded-for")
    if xff:
        first = xff.split(",")[0].strip()
        if first:
            return first
    if request.client and request.client.host:
        return request.client.host
    return "127.0.0.1"


def _require_session_role(
    request: Request,
    state: FieldAppState,
    job_id: str,
    allowed_roles: Optional[tuple[ACLRole, ...]] = None,
) -> tuple[str, ACLRole]:
    cookie_val = request.cookies.get(SESSION_COOKIE_NAME)
    session_hmac = state.acl_store.session_hmac_from_cookie(cookie_val)
    if not session_hmac:
        raise HTTPException(status_code=403, detail="missing_or_invalid_session")

    role = state.acl_store.get_session_role(session_hmac, job_id)
    if role is None:
        raise HTTPException(status_code=403, detail="session_not_authorized")

    if allowed_roles is not None and role not in allowed_roles:
        raise HTTPException(status_code=403, detail="insufficient_role")

    return session_hmac, role


def _render_companion_html(join_mode: str) -> str:
    html_path = COMPANION_DIR / "index.html"
    raw = html_path.read_text(encoding="utf-8")
    return raw.replace("__JOIN_MODE__", join_mode)


def _handle_reporting_error(exc: ReportingError) -> JSONResponse:
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": exc.code, "message": exc.message},
    )


def create_field_router(state: FieldAppState) -> APIRouter:
    """Build the FastAPI APIRouter for companion UI, field API, SSE, and voice release routes."""
    router = APIRouter()

    @router.get("/health")
    def health() -> dict[str, Any]:
        payload: dict[str, Any] = {
            "status": "ok",
            "service": "mira-voice-twilio",
            "edition": "standalone_competition",
        }
        payload.update(compute_health_parity_hashes(offline_only_mode=state.offline_only_mode))
        return payload

    @router.get("/companion/assets/{filename}")
    def companion_asset(filename: str) -> Response:
        if filename not in ("companion.css", "companion.js"):
            raise HTTPException(status_code=404, detail="asset_not_found")
        asset_path = COMPANION_DIR / filename
        media_type = (
            "text/css; charset=utf-8"
            if filename.endswith(".css")
            else "application/javascript; charset=utf-8"
        )
        return PlainTextResponse(asset_path.read_text(encoding="utf-8"), media_type=media_type)

    @router.get("/companion/join", response_class=HTMLResponse)
    def companion_join(request: Request) -> Response:
        if "t" in request.query_params:
            raise HTTPException(status_code=400, detail="url_tokens_prohibited")
        _, signed_cookie = state.acl_store.issue_join_challenge_cookie()
        resp = HTMLResponse(_render_companion_html("owner"))
        resp.set_cookie(
            key=JOIN_CHALLENGE_COOKIE_NAME,
            value=signed_cookie,
            httponly=True,
            samesite="lax",
            secure=state.secure_cookies,
            path="/",
        )
        return resp

    @router.get("/companion/join-reader", response_class=HTMLResponse)
    def companion_join_reader(request: Request) -> Response:
        if "t" in request.query_params:
            raise HTTPException(status_code=400, detail="url_tokens_prohibited")
        _, signed_cookie = state.acl_store.issue_join_challenge_cookie()
        resp = HTMLResponse(_render_companion_html("reader"))
        resp.set_cookie(
            key=JOIN_CHALLENGE_COOKIE_NAME,
            value=signed_cookie,
            httponly=True,
            samesite="lax",
            secure=state.secure_cookies,
            path="/",
        )
        return resp

    @router.get("/api/field/session")
    def get_active_session(request: Request, mode: str = "owner") -> dict[str, Any]:
        """Return active cookie session metadata so reloads/pull-to-refresh resume seamlessly."""
        cookie_val = request.cookies.get(SESSION_COOKIE_NAME)
        session_hmac = state.acl_store.session_hmac_from_cookie(cookie_val)
        if not session_hmac:
            return {"authenticated": False}
        allowed = (
            (ACLRole.SHIFT_READER, ACLRole.MANAGEMENT_READER)
            if mode == "reader"
            else (ACLRole.OWNER,)
        )
        found = state.acl_store.get_latest_active_session(session_hmac, allowed_roles=allowed)
        if found is None:
            return {"authenticated": False}
        job_id, role = found
        return {"authenticated": True, "job_id": job_id, "role": role.value}

    @router.post("/api/field/pair")
    def pair_companion(request: Request, body: PairRequest) -> Response:
        raw_cookie = request.cookies.get(JOIN_CHALLENGE_COOKIE_NAME)
        challenge_id = state.acl_store.verify_join_challenge_cookie(raw_cookie)
        if challenge_id is None:
            return JSONResponse(status_code=403, content={"detail": "missing_or_invalid_challenge"})

        try:
            purpose = CredentialPurpose(body.purpose)
        except ValueError:
            return JSONResponse(status_code=403, content={"detail": "invalid_purpose"})

        client_ip = _extract_client_ip(request)
        result = state.acl_store.pair_with_code(
            challenge_id=challenge_id,
            client_ip=client_ip,
            code=body.code,
            purpose=purpose,
        )
        if not result.ok:
            headers: dict[str, str] = {}
            payload: dict[str, Any] = {"detail": result.error or "pairing_failed"}
            if result.retry_after is not None:
                headers["Retry-After"] = str(result.retry_after)
                payload["retry_after"] = result.retry_after
            return JSONResponse(status_code=result.status_code, content=payload, headers=headers)

        assert result.session_token is not None
        assert result.role is not None
        resp = JSONResponse(
            status_code=200,
            content={
                "ok": True,
                "job_id": result.job_id,
                "role": result.role.value,
                "grant_id": result.grant_id,
            },
        )
        resp.set_cookie(
            key=SESSION_COOKIE_NAME,
            value=result.session_token,
            httponly=True,
            samesite="lax",
            secure=state.secure_cookies,
            path="/",
        )
        return resp

    @router.post("/api/field/sheets/{job_id}/edit")
    def edit_sheet(job_id: str, request: Request, body: EditObservationRequest) -> Response:
        _require_session_role(request, state, job_id, allowed_roles=(ACLRole.OWNER,))
        if state.controller is None:
            raise HTTPException(status_code=503, detail="controller_not_configured")
        try:
            obs_scope = ObservationScope(body.scope)
        except ValueError:
            raise HTTPException(status_code=400, detail="invalid_scope")
        status_code, payload = state.controller.apply_companion_edit(
            job_id=job_id,
            expected_rev=body.expected_rev,
            text=body.text,
            fact_domain=body.fact_domain,
            scope=obs_scope,
        )
        if status_code == 200 and payload.get("ok") is True and state.emit_p2_bridge is not None:
            job_rev = int(payload.get("job_revision", body.expected_rev + 1))
            emitted = state.emit_p2_bridge(
                job_id,
                body.text,
                job_rev,
                f"companion-edit-rev-{job_rev}",
            )
            payload["p2_bridge_emitted"] = bool(emitted)
        return JSONResponse(status_code=status_code, content=payload)

    @router.post("/api/field/sheets/{job_id}/confirm")
    def confirm_sheet(job_id: str, request: Request, body: RevisionActionRequest) -> Response:
        _require_session_role(request, state, job_id, allowed_roles=(ACLRole.OWNER,))
        try:
            inc = state.reporting.confirm_content(job_id, body.expected_rev)
        except ReportingError as exc:
            return _handle_reporting_error(exc)

        state.sse_broker.publish(
            job_id,
            "content_confirmed",
            SafetyHeader.from_incident(inc),
            {
                "content_confirmation_state": inc.content_confirmation_state.value,
                "confirmed_content_rev": inc.confirmed_content_rev,
            },
        )
        return JSONResponse(
            status_code=200,
            content={
                "ok": True,
                "job_id": job_id,
                "job_revision": inc.job_revision,
                "content_confirmation_state": inc.content_confirmation_state.value,
                "confirmed_content_rev": inc.confirmed_content_rev,
            },
        )

    @router.post("/api/field/sheets/{job_id}/share-shift")
    def share_shift(job_id: str, request: Request, body: RevisionActionRequest) -> Response:
        _require_session_role(request, state, job_id, allowed_roles=(ACLRole.OWNER,))
        citations = state.citations_by_job.get(job_id, [])
        try:
            outcome = state.reporting.share_shift(
                job_id, body.expected_rev, via_voice=False, citations=citations
            )
        except ReportingError as exc:
            return _handle_reporting_error(exc)

        state.sse_broker.publish(
            job_id,
            outcome.event_name,
            SafetyHeader.from_incident(outcome.incident),
            {
                "audience": outcome.audience,
                "shift_share_state": outcome.incident.shift_share_state.value,
                "shift_shared_rev": outcome.incident.shift_shared_rev,
            },
        )
        return JSONResponse(
            status_code=200,
            content={
                "ok": True,
                "job_id": job_id,
                "shift_share_state": outcome.incident.shift_share_state.value,
                "shift_shared_rev": outcome.incident.shift_shared_rev,
                "management_approval_state": outcome.incident.management_approval_state.value,
            },
        )

    @router.post("/api/field/sheets/{job_id}/approve-management-report")
    def approve_management_report(
        job_id: str, request: Request, body: RevisionActionRequest
    ) -> Response:
        _require_session_role(request, state, job_id, allowed_roles=(ACLRole.OWNER,))
        citations = state.citations_by_job.get(job_id, [])
        try:
            outcome = state.reporting.approve_management_report(
                job_id, body.expected_rev, via_voice=False, citations=citations
            )
        except ReportingError as exc:
            return _handle_reporting_error(exc)

        state.sse_broker.publish(
            job_id,
            outcome.event_name,
            SafetyHeader.from_incident(outcome.incident),
            {
                "audience": outcome.audience,
                "management_approval_state": outcome.incident.management_approval_state.value,
                "approved_management_rev": outcome.incident.approved_management_rev,
            },
        )
        return JSONResponse(
            status_code=200,
            content={
                "ok": True,
                "job_id": job_id,
                "management_approval_state": outcome.incident.management_approval_state.value,
                "approved_management_rev": outcome.incident.approved_management_rev,
                "shift_share_state": outcome.incident.shift_share_state.value,
            },
        )

    @router.post("/api/field/sheets/{job_id}/reader-claim-code")
    def issue_reader_claim_code(
        job_id: str, request: Request, body: ReaderClaimRequest
    ) -> Response:
        _require_session_role(request, state, job_id, allowed_roles=(ACLRole.OWNER,))
        try:
            role = ACLRole(body.role)
        except ValueError:
            raise HTTPException(status_code=400, detail="invalid_reader_role")
        if role not in (ACLRole.SHIFT_READER, ACLRole.MANAGEMENT_READER):
            raise HTTPException(status_code=400, detail="invalid_reader_role")

        try:
            inc = state.reporting.get_incident(job_id)
        except ReportingError as exc:
            return _handle_reporting_error(exc)

        cred = state.acl_store.issue_reader_claim_code(
            job_id=job_id,
            role=role,
            plant_did=inc.plant_did,
            ttl_seconds=body.ttl_seconds,
        )
        return JSONResponse(
            status_code=200,
            content={
                "ok": True,
                "credential_id": cred.credential_id,
                "code": cred.code,
                "role": cred.target_role.value,
                "purpose": cred.purpose.value,
                "expires_at": cred.expires_at,
            },
        )

    @router.post("/api/field/sheets/{job_id}/management-reader-code")
    def issue_management_reader_code(job_id: str, request: Request) -> Response:
        _require_session_role(request, state, job_id, allowed_roles=(ACLRole.OWNER,))
        try:
            inc = state.reporting.get_incident(job_id)
        except ReportingError as exc:
            return _handle_reporting_error(exc)

        if (
            inc.management_approval_state != ManagementApprovalState.APPROVED
            or inc.approved_management_rev is None
        ):
            return JSONResponse(
                status_code=403,
                content={
                    "detail": "management_not_approved",
                    "message": (
                        "Management summary must be approved before issuing a "
                        "management reader code."
                    ),
                },
            )

        cred = state.acl_store.issue_reader_claim_code(
            job_id=job_id,
            role=ACLRole.MANAGEMENT_READER,
            plant_did=inc.plant_did,
            ttl_seconds=900,
        )
        return JSONResponse(
            status_code=200,
            content={
                "ok": True,
                "credential_id": cred.credential_id,
                "code": cred.code,
                "role": cred.target_role.value,
                "purpose": cred.purpose.value,
                "approved_management_rev": inc.approved_management_rev,
                "expires_at": cred.expires_at,
            },
        )

    @router.post("/api/field/sheets/{job_id}/revoke")
    def revoke_audience(job_id: str, request: Request, body: RevokeRequest) -> Response:
        _require_session_role(request, state, job_id, allowed_roles=(ACLRole.OWNER,))
        try:
            outcome = state.reporting.revoke_audience(job_id, body.audience)
        except ReportingError as exc:
            return _handle_reporting_error(exc)

        target_role = (
            ACLRole.SHIFT_READER if outcome.audience == "shift" else ACLRole.MANAGEMENT_READER
        )
        killed_streams = state.sse_broker.revoke(
            job_id,
            role=target_role,
            safety_header=SafetyHeader.from_incident(outcome.incident),
            reason=f"{outcome.audience}_revoked",
        )
        return JSONResponse(
            status_code=200,
            content={
                "ok": True,
                "job_id": job_id,
                "audience": outcome.audience,
                "revoked_grants": outcome.revoked_grants,
                "killed_streams": killed_streams,
                "shift_share_state": outcome.incident.shift_share_state.value,
                "management_approval_state": outcome.incident.management_approval_state.value,
            },
        )

    @router.get("/api/field/sheets/{job_id}/snapshot")
    def get_snapshot(job_id: str, request: Request) -> Response:
        _, role = _require_session_role(request, state, job_id)
        citations = state.citations_by_job.get(job_id, [])
        try:
            snapshot = state.reporting.build_snapshot(job_id, role, citations=citations)
        except ReportingError as exc:
            return _handle_reporting_error(exc)
        return JSONResponse(status_code=200, content=snapshot)

    @router.get("/api/field/sheets/{job_id}/stream")
    async def stream_sheet(
        job_id: str, request: Request, max_events: Optional[int] = None
    ) -> Response:
        session_hmac, role = _require_session_role(request, state, job_id)
        citations = state.citations_by_job.get(job_id, [])
        try:
            snapshot = state.reporting.build_snapshot(job_id, role, citations=citations)
            inc = state.reporting.get_incident(job_id)
        except ReportingError as exc:
            return _handle_reporting_error(exc)

        def _live_safety_header() -> SafetyHeader:
            return SafetyHeader.from_incident(state.reporting.get_incident(job_id))

        generator = state.sse_broker.subscribe(
            job_id=job_id,
            role=role,
            session_hmac=session_hmac,
            initial_snapshot=snapshot,
            safety_header=SafetyHeader.from_incident(inc),
            safety_header_provider=_live_safety_header,
            max_events=max_events,
        )
        return StreamingResponse(
            generator,
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    # ------------------------------------------------------------------
    # Voice Release Endpoints (BD-6: Plant DID selects directory ONLY;
    # verified plant PIN mandatory before E13a or E13b)
    # ------------------------------------------------------------------

    @router.post("/api/voice/sheets/{job_id}/share-shift")
    def voice_share_shift(job_id: str, body: VoiceReleaseRequest) -> Response:
        try:
            inc = state.reporting.get_incident(job_id)
        except ReportingError as exc:
            return _handle_reporting_error(exc)

        if inc.plant_did != body.plant_did:
            return JSONResponse(status_code=403, content={"detail": "plant_did_mismatch"})

        if not state.acl_store.verify_plant_pin(body.plant_did, body.pin):
            return JSONResponse(status_code=403, content={"detail": "verified_plant_pin_required"})

        citations = state.citations_by_job.get(job_id, [])
        try:
            outcome = state.reporting.share_shift(
                job_id,
                body.expected_rev,
                via_voice=True,
                pin_verified=True,
                citations=citations,
            )
        except ReportingError as exc:
            return _handle_reporting_error(exc)

        state.sse_broker.publish(
            job_id,
            outcome.event_name,
            SafetyHeader.from_incident(outcome.incident),
            {
                "audience": outcome.audience,
                "shift_share_state": outcome.incident.shift_share_state.value,
                "shift_shared_rev": outcome.incident.shift_shared_rev,
            },
        )
        return JSONResponse(
            status_code=200,
            content={
                "ok": True,
                "job_id": job_id,
                "shift_share_state": outcome.incident.shift_share_state.value,
                "shift_shared_rev": outcome.incident.shift_shared_rev,
            },
        )

    @router.post("/api/voice/sheets/{job_id}/approve-management-report")
    def voice_approve_management_report(job_id: str, body: VoiceReleaseRequest) -> Response:
        try:
            inc = state.reporting.get_incident(job_id)
        except ReportingError as exc:
            return _handle_reporting_error(exc)

        if inc.plant_did != body.plant_did:
            return JSONResponse(status_code=403, content={"detail": "plant_did_mismatch"})

        if not state.acl_store.verify_plant_pin(body.plant_did, body.pin):
            return JSONResponse(status_code=403, content={"detail": "verified_plant_pin_required"})

        citations = state.citations_by_job.get(job_id, [])
        try:
            outcome = state.reporting.approve_management_report(
                job_id,
                body.expected_rev,
                via_voice=True,
                pin_verified=True,
                citations=citations,
            )
        except ReportingError as exc:
            return _handle_reporting_error(exc)

        state.sse_broker.publish(
            job_id,
            outcome.event_name,
            SafetyHeader.from_incident(outcome.incident),
            {
                "audience": outcome.audience,
                "management_approval_state": outcome.incident.management_approval_state.value,
                "approved_management_rev": outcome.incident.approved_management_rev,
            },
        )
        return JSONResponse(
            status_code=200,
            content={
                "ok": True,
                "job_id": job_id,
                "management_approval_state": outcome.incident.management_approval_state.value,
                "approved_management_rev": outcome.incident.approved_management_rev,
            },
        )

    @router.post("/api/voice/callback-recovery")
    def voice_callback_recovery(body: CallbackRecoveryRequest) -> Response:
        res = state.acl_store.redeem_callback_recovery(
            incoming_recovery_call_sid=body.incoming_call_sid,
            plant_did=body.plant_did,
            code=body.code,
        )
        if not res.ok:
            return JSONResponse(
                status_code=res.status_code,
                content={
                    "detail": res.error,
                    "job_id": res.job_id,
                    "code_consumed": res.code_consumed,
                    "locked": res.locked,
                },
            )
        assert res.safety_tier is not None
        return JSONResponse(
            status_code=200,
            content={
                "ok": True,
                "job_id": res.job_id,
                "safety_tier": int(res.safety_tier),
                "safety_version": res.safety_version,
                "hazard_active": res.hazard_active,
                "code_consumed": res.code_consumed,
            },
        )

    return router
