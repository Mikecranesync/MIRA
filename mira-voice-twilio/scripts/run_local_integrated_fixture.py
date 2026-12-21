"""Repeatable $0 local synthetic-fixture backend for One-Touch Service Manager testing.

Strictly binds to loopback (127.0.0.1) with MIRA_OFFLINE_ONLY=1 (OfflineOpenAIDouble,
zero external network egress, zero paid vendor calls, zero customer data).

Intended ONLY for local desktop/Pixel `adb reverse` verification of real mobile-to-backend
HTTP + `/integrated/field` WebSocket wiring. Never used in production deployment.
"""

from __future__ import annotations

import argparse
import hashlib
import logging
import re
import sys
import uuid
from pathlib import Path
from typing import Any, Optional

from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

_SCRIPT_DIR = Path(__file__).resolve().parent
_PACKAGE_ROOT = _SCRIPT_DIR.parent
for _p in (
    str(_PACKAGE_ROOT / "src"),
    str(_PACKAGE_ROOT / "packages" / "mira-safety-guard" / "python"),
):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from mira_voice.app import create_app  # noqa: E402
from mira_voice.integrated.auth import IntegratedAuthError  # noqa: E402
from mira_voice.integrated.budget import IntegratedBudgetConfig  # noqa: E402
from mira_voice.integrated.ledger import IntegratedLedgerError  # noqa: E402
from mira_voice.interfaces import SafetyTier  # noqa: E402
from mira_voice.oem_knowledge import OEMCitation, OEMKnowledgeStore  # noqa: E402
from mira_voice.safety_enforcer import screen_layer1  # noqa: E402

logger = logging.getLogger("mira_voice.local_fixture")

LOCAL_FIXTURE_HOST = "127.0.0.1"
LOCAL_FIXTURE_PORT = 18090
LOCAL_FIXTURE_TENANT_ID = "tenant-local-demo"
LOCAL_FIXTURE_USER_ID = "tech-local-demo"
LOCAL_FIXTURE_SUPERVISOR_ID = "supervisor-local-demo"
LOCAL_FIXTURE_DEVICE_ID = "pixel-local-fixture-01"
LOCAL_FIXTURE_ALLOWED_ORIGINS: tuple[str, ...] = (
    "https://localhost",
    "http://localhost",
    "capacitor://localhost",
    "http://127.0.0.1:18090",
    "http://localhost:5173",
)

_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_WRONG_EQUIPMENT_RE = re.compile(
    r"\b(?:wrong\s+(?:drive|model|unit|equipment|asset|panel)|"
    r"actually\s+(?:a|an|the)?\s*(?:powerflex|abb|acs|siemens|sinamics|schneider|altivar|yaskawa|danfoss|sew|omron)|"
    r"not\s+(?:a|an)\s+(?:powerflex|abb|acs|siemens|sinamics|schneider|altivar|yaskawa|danfoss|sew|omron)|"
    r"different\s+(?:drive|model|unit|equipment))\b",
    re.IGNORECASE,
)


def derive_local_fixture_device_seed() -> str:
    """Derive deterministic non-secret hex key for loopback synthetic fixture device auth."""
    return hashlib.sha256(b"mira-osm-local-fixture-device-v1").hexdigest()


def derive_local_fixture_hmac_bytes() -> bytes:
    """Derive deterministic non-secret HMAC bytes for loopback mediaBoundaryProof & tickets."""
    return hashlib.sha256(b"mira-osm-local-fixture-hmac-v1").digest()


class SyntheticVoiceTurnBody(BaseModel):
    job_id: str = Field(..., min_length=1)
    utterance: str = Field(..., min_length=1, max_length=2000)


def _match_oem_citations(store: OEMKnowledgeStore, utterance: str) -> list[OEMCitation]:
    """Match deterministic public OEM fixture citations from utterance tokens (no fabrication)."""
    lower = utterance.lower()
    upper = utterance.upper()
    scored: list[tuple[int, OEMCitation]] = []
    for cit in store.list_citations():
        score = 0
        code_upper = cit.fault_code.upper()
        if code_upper and code_upper in upper and code_upper != "SAFETY_ELECTRICAL":
            score += 4
        model_tokens = [t for t in re.split(r"[^a-z0-9]+", cit.model.lower()) if len(t) >= 3]
        if any(tok in lower for tok in model_tokens):
            score += 2
        if cit.manufacturer.lower().split()[0] in lower:
            score += 1
        if score >= 3:
            scored.append((score, cit))
    scored.sort(key=lambda item: (-item[0], item[1].entry_id))
    return [c for _, c in scored[:3]]


def _format_citation_for_snapshot(
    cit: OEMCitation, *, asset_epoch: int, fact_epoch: int
) -> dict[str, Any]:
    digest = hashlib.sha256(
        f"{cit.entry_id}:{cit.publication_id}:{cit.revision}:{cit.page_number}".encode("utf-8")
    ).hexdigest()[:16]
    return {
        "id": cit.entry_id,
        "model": f"{cit.manufacturer} {cit.model}",
        "edition": f"{cit.publication_id} {cit.revision}",
        "documentHash": digest,
        "pageLabel": f"p. {cit.page_number}",
        "title": f"{cit.model} {cit.fault_code} — {cit.publication_id}",
        "available": True,
        "excerpt": cit.original_cited_summary,
        "safetyNotes": cit.safety_notes,
        "faultCode": cit.fault_code,
        "officialPublicUrl": cit.official_public_url,
        "assetEpoch": asset_epoch,
        "effectiveFactEpoch": fact_epoch,
    }


def _seed_local_fixture_devices(app: FastAPI) -> None:
    seed_hex = derive_local_fixture_device_seed()
    devices = app.state.integrated.devices
    for uid in (LOCAL_FIXTURE_USER_ID, LOCAL_FIXTURE_SUPERVISOR_ID):
        devices.enroll_device(
            tenant_id=LOCAL_FIXTURE_TENANT_ID,
            user_id=uid,
            device_id=LOCAL_FIXTURE_DEVICE_ID,
            device_secret_hex=seed_hex,
        )


def build_local_fixture_app(db_path: str = ":memory:") -> FastAPI:
    """Build a strictly offline, $0 local synthetic-fixture FastAPI app for loopback testing."""
    app = create_app(
        db_path=db_path,
        hmac_secret=derive_local_fixture_hmac_bytes(),
        offline_only=True,
        integrated_voice_enabled=True,
        integrated_budget_config=IntegratedBudgetConfig(
            per_attempt_cap_uusd=1,
            attempt_reserve_uusd=1,
            user_daily_cap_uusd=1_000_000,
            tenant_daily_cap_uusd=5_000_000,
            global_cap_uusd=10_000_000,
            max_concurrent_calls=5,
            max_duration_seconds=660,
        ),
        integrated_allowed_origins=None,
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(LOCAL_FIXTURE_ALLOWED_ORIGINS),
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["ETag", "Cache-Control"],
    )
    _seed_local_fixture_devices(app)

    escalation_seq_by_job: dict[str, int] = {}
    fixture_citations_by_job: dict[str, list[dict[str, Any]]] = {}
    fixture_seq_by_job: dict[str, int] = {}

    def _with_monotonic_seq(
        job_id: str, snapshot: dict[str, Any], *, min_prev_seq: int = 0
    ) -> dict[str, Any]:
        prev_seq = max(fixture_seq_by_job.get(job_id, 0), min_prev_seq)
        raw_seq = int(snapshot.get("seq", 0))
        next_seq = max(raw_seq, prev_seq + 1)
        fixture_seq_by_job[job_id] = next_seq
        snapshot["seq"] = next_seq
        return snapshot

    async def _auth_fixture(request: Request):
        body = await request.body()
        return app.state.integrated.devices.verify_signed_request(
            headers=request.headers,
            method=request.method,
            path=request.url.path,
            body_bytes=body,
        )

    @app.post("/api/voice/fixture/synthetic-voice-turn")
    async def synthetic_voice_turn(request: Request, body: SyntheticVoiceTurnBody) -> Response:
        """Local-fixture-only $0 synthetic voice turn evaluator (safety + wrong-equipment + OEM)."""
        try:
            auth = await _auth_fixture(request)
            int_state = app.state.integrated
            snap = int_state.ledger.get_snapshot(tenant_id=auth.tenant_id, job_id=body.job_id)
            pre_turn_seq = int(snap["seq"])

            # 1. Layer 1 safety check ALWAYS runs first (zero LLM, zero external calls).
            l1 = screen_layer1(body.utterance)
            if l1.observed_tier >= SafetyTier.HAZARD_TERMINAL:
                next_seq = escalation_seq_by_job.get(body.job_id, 0) + 1
                escalation_seq_by_job[body.job_id] = next_seq
                hold_res = int_state.ledger.escalate_hold(
                    auth=auth,
                    job_id=body.job_id,
                    escalation_seq=next_seq,
                    hold_tier="HAZARD_TERMINAL",
                    reported_site_id=str(snap["site"]),
                    reported_asset_id=str(snap["asset_id"]),
                    reported_asset_epoch=int(snap["asset_epoch"]),
                    scope_provenance="explicit",
                    reason=f"synthetic_voice_hazard:{','.join(l1.matched_rules) or 'emergency'}",
                )
                for evt in hold_res.get("opaque_external_events", []):
                    await int_state.field_broker.broadcast_to_job(
                        tenant_id=auth.tenant_id,
                        job_id=str(evt["target_job_id"]),
                        message=dict(evt["payload"]),
                    )
                updated_snap = _with_monotonic_seq(
                    body.job_id,
                    int_state.ledger.get_snapshot(tenant_id=auth.tenant_id, job_id=body.job_id),
                    min_prev_seq=pre_turn_seq,
                )
                updated_snap["citations"] = []
                fixture_citations_by_job[body.job_id] = []
                await int_state.field_broker.broadcast_to_job(
                    tenant_id=auth.tenant_id,
                    job_id=body.job_id,
                    message=updated_snap,
                )
                return JSONResponse(
                    status_code=200,
                    content={
                        "mode": "local_synthetic_fixture",
                        "spend_uusd": 0,
                        "action": "hazard_hold",
                        "safety_tier": l1.observed_tier.name,
                        "matched_rules": list(l1.matched_rules),
                        "safety_message": l1.message,
                        "citations": [],
                        "snapshot": updated_snap,
                    },
                    headers={"Cache-Control": "no-store"},
                )

            # 2. If job is already held, refuse procedural guidance cleanly (fail closed).
            if snap["effective_hold"] != "NONE":
                return JSONResponse(
                    status_code=200,
                    content={
                        "mode": "local_synthetic_fixture",
                        "spend_uusd": 0,
                        "action": "hold_suppressed",
                        "safety_tier": snap["effective_hold"],
                        "safety_message": (
                            "Procedural guidance is suppressed while a safety hold is active. "
                            "Follow site emergency procedures or escalate to a human supervisor."
                        ),
                        "citations": [],
                        "snapshot": snap,
                    },
                    headers={"Cache-Control": "no-store"},
                )

            # 3. Wrong-equipment / spoken correction detection -> raises correction fence.
            if _WRONG_EQUIPMENT_RE.search(body.utterance):
                corr = int_state.ledger.record_spoken_correction(
                    tenant_id=auth.tenant_id,
                    job_id=body.job_id,
                    details={
                        "utterance": body.utterance,
                        "source": "local_synthetic_voice_fixture",
                    },
                )
                await int_state.field_broker.broadcast_to_job(
                    tenant_id=auth.tenant_id,
                    job_id=body.job_id,
                    message={
                        "type": "spoken_correction_detected",
                        "job_id": body.job_id,
                        "candidate_id": corr["candidate_id"],
                        "correction_fence_version": corr["correction_fence_version"],
                    },
                )
                updated_snap = _with_monotonic_seq(
                    body.job_id,
                    int_state.ledger.get_snapshot(tenant_id=auth.tenant_id, job_id=body.job_id),
                    min_prev_seq=pre_turn_seq,
                )
                fixture_citations_by_job[body.job_id] = []
                updated_snap["citations"] = []
                await int_state.field_broker.broadcast_to_job(
                    tenant_id=auth.tenant_id,
                    job_id=body.job_id,
                    message=updated_snap,
                )
                return JSONResponse(
                    status_code=200,
                    content={
                        "mode": "local_synthetic_fixture",
                        "spend_uusd": 0,
                        "action": "spoken_correction_fenced",
                        "candidate_id": corr["candidate_id"],
                        "correction_fence_version": corr["correction_fence_version"],
                        "citations": [],
                        "snapshot": updated_snap,
                    },
                    headers={"Cache-Control": "no-store"},
                )

            # 4. Deterministic public OEM fixture lookup (never fabricates uncited answers).
            oem_store: OEMKnowledgeStore = app.state.oem_store
            matched = _match_oem_citations(oem_store, body.utterance)
            formatted_citations = [
                _format_citation_for_snapshot(
                    c,
                    asset_epoch=int(snap["asset_epoch"]),
                    fact_epoch=int(snap["fact_epoch"]),
                )
                for c in matched
            ]
            if formatted_citations:
                fixture_citations_by_job[body.job_id] = formatted_citations
                top = matched[0]
                int_state.ledger.apply_operation(
                    auth=auth,
                    job_id=body.job_id,
                    operation_id=f"op_fix_{uuid.uuid4().hex[:10]}",
                    kind="private_note",
                    expected_revision=int(snap["job_revision"]),
                    submitted_asset_id=str(snap["asset_id"]),
                    submitted_asset_epoch=int(snap["asset_epoch"]),
                    submitted_fact_epoch=int(snap["fact_epoch"]),
                    payload={
                        "text": (
                            f"[OEM {top.publication_id} {top.revision} p.{top.page_number}] "
                            f"{top.manufacturer} {top.model} {top.fault_code}: "
                            f"{top.original_cited_summary}"
                        ),
                    },
                )

            updated_snap = _with_monotonic_seq(
                body.job_id,
                int_state.ledger.get_snapshot(tenant_id=auth.tenant_id, job_id=body.job_id),
                min_prev_seq=pre_turn_seq,
            )
            updated_snap["citations"] = fixture_citations_by_job.get(body.job_id, [])
            await int_state.field_broker.broadcast_to_job(
                tenant_id=auth.tenant_id,
                job_id=body.job_id,
                message=updated_snap,
            )
            return JSONResponse(
                status_code=200,
                content={
                    "mode": "local_synthetic_fixture",
                    "spend_uusd": 0,
                    "action": "oem_evidence_matched" if formatted_citations else "no_oem_match",
                    "citations": formatted_citations,
                    "snapshot": updated_snap,
                },
                headers={"Cache-Control": "no-store"},
            )
        except (IntegratedAuthError, IntegratedLedgerError) as exc:
            return JSONResponse(
                status_code=exc.status_code,
                content={"detail": exc.code, "message": exc.message},
                headers={"Cache-Control": "no-store"},
            )

    @app.post("/api/voice/fixture/reset")
    async def reset_fixture(request: Request) -> Response:
        """Reset synthetic demo tables on the local loopback fixture server."""
        try:
            await _auth_fixture(request)
            conn = app.state.conn
            reset_statements = (
                "DELETE FROM integrated_twiml_decisions;",
                "DELETE FROM integrated_job_citations;",
                "DELETE FROM integrated_attachments;",
                "DELETE FROM integrated_escalation_acks;",
                "DELETE FROM integrated_disclosures;",
                "DELETE FROM integrated_previews;",
                "DELETE FROM integrated_events;",
                "DELETE FROM integrated_ws_tickets;",
                "DELETE FROM integrated_cancel_tombstones;",
                "DELETE FROM integrated_sessions;",
                "DELETE FROM integrated_operations_dedup;",
                "DELETE FROM integrated_observations;",
                "DELETE FROM integrated_correction_candidates;",
                "DELETE FROM integrated_job_historical_scopes;",
                "DELETE FROM integrated_scope_holds;",
                "DELETE FROM integrated_jobs;",
                "DELETE FROM integrated_budget_ledger;",
                "DELETE FROM integrated_settings;",
                "DELETE FROM integrated_auth_nonces;",
            )
            with conn:
                for stmt in reset_statements:
                    conn.execute(stmt)
            escalation_seq_by_job.clear()
            fixture_citations_by_job.clear()
            fixture_seq_by_job.clear()
            _seed_local_fixture_devices(app)
            return JSONResponse(
                status_code=200,
                content={"reset": True, "mode": "local_synthetic_fixture", "spend_uusd": 0},
                headers={"Cache-Control": "no-store"},
            )
        except IntegratedAuthError as exc:
            return JSONResponse(
                status_code=exc.status_code,
                content={"detail": exc.code, "message": exc.message},
                headers={"Cache-Control": "no-store"},
            )

    return app


def main(argv: Optional[list[str]] = None) -> int:
    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s"
    )
    parser = argparse.ArgumentParser(
        description="Run the $0 local synthetic-fixture Integrated Service Manager backend."
    )
    parser.add_argument("--host", default=LOCAL_FIXTURE_HOST)
    parser.add_argument("--port", type=int, default=LOCAL_FIXTURE_PORT)
    parser.add_argument("--db-path", default="/tmp/osm-local-fixture-18090.db")
    args = parser.parse_args(argv)

    if args.host not in _LOOPBACK_HOSTS:
        raise ValueError(
            f"Refusing non-loopback host {args.host!r}; local fixture server is loopback-only."
        )

    import uvicorn

    fixture_app = build_local_fixture_app(db_path=args.db_path)
    logger.info(
        "Starting $0 local synthetic-fixture backend on http://%s:%d "
        "(db=%s, tenant=%s, user=%s, device=%s)",
        args.host,
        args.port,
        args.db_path,
        LOCAL_FIXTURE_TENANT_ID,
        LOCAL_FIXTURE_USER_ID,
        LOCAL_FIXTURE_DEVICE_ID,
    )
    uvicorn.run(fixture_app, host=args.host, port=args.port, log_level="info")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
