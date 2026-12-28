#!/usr/bin/env python3
"""Generate a sanitized $0.00 offline E2E evidence receipt for CRA-288/299.

Executes the exact real-SDK offline intelligent Service Manager journey on ONE
simulated drive job (`plant-a / CV-101`) with all non-loopback sockets blocked,
preserving structured transcript, tool receipts, real SDK startup proof,
per-step latencies, Hub proxy allowlist parity, and failure/negative controls.

Usage:
    python scripts/run_cra288_service_manager_e2e.py \
        --out ../.planning/cra288-service-manager-e2e-receipt.json
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

SCRIPT_DIR = Path(__file__).resolve().parent
PKG_ROOT = SCRIPT_DIR.parent
REPO_ROOT = PKG_ROOT.parent
sys.path.insert(0, str(PKG_ROOT / "src"))
sys.path.insert(0, str(PKG_ROOT))

from fastapi.testclient import TestClient  # noqa: E402

from mira_voice.app import create_app  # noqa: E402
from mira_voice.integrated.livekit_agent import build_livekit_entrypoint  # noqa: E402
from mira_voice.integrated.livekit_worker import build_worker_components  # noqa: E402
from mira_voice.interfaces import SafetyTier  # noqa: E402
from tests.test_cra288_intelligent_service_manager_e2e import (  # noqa: E402
    ASSET,
    EXPECTED_NINE_TOOLS,
    HMAC_SECRET,
    HUB_SECRET,
    SITE,
    TENANT,
    USER_OTHER,
    USER_OWNER,
    _assert_hub_proxy_allows,
    _attach_acked_field_client,
    _hub_headers,
    _is_loopback_host,
    _load_hub_voice_proxy_patterns,
    _make_fake_job_ctx,
    _sign_headers,
)


def _git_head() -> str:
    try:
        return (
            subprocess.check_output(
                ["git", "rev-parse", "HEAD"],
                cwd=str(REPO_ROOT),
                stderr=subprocess.DEVNULL,
            )
            .decode("utf-8")
            .strip()
        )
    except Exception:
        return "unknown"


async def run_receipt_journey() -> dict[str, Any]:
    import livekit.agents as lk_agents
    from livekit.agents import Agent, AgentSession

    blocked_sockets: list[str] = []
    orig_connect = socket.socket.connect
    orig_create = socket.create_connection
    orig_start = AgentSession.start
    prev_internal_secret = os.environ.get("MIRA_VOICE_INTERNAL_SECRET")

    def _guarded_connect(self: socket.socket, address: Any) -> Any:
        if self.family in (socket.AF_INET, socket.AF_INET6) and isinstance(address, tuple):
            if not _is_loopback_host(address[0]):
                blocked_sockets.append(f"connect:{address[0]}:{address[1]}")
                raise RuntimeError(f"OFFLINE_NETWORK_BLOCKED: {address[0]}:{address[1]}")
        return orig_connect(self, address)

    def _guarded_create(address: tuple[str, int], *args: Any, **kwargs: Any) -> Any:
        if not _is_loopback_host(address[0]):
            blocked_sockets.append(f"create_connection:{address[0]}:{address[1]}")
            raise RuntimeError(f"OFFLINE_NETWORK_BLOCKED: {address[0]}:{address[1]}")
        return orig_create(address, *args, **kwargs)

    started_runs: list[dict[str, Any]] = []

    async def _offline_start(self: Any, *, agent: Any, room: Any, **kwargs: Any) -> None:
        interrupt_calls: list[bool] = []
        clear_calls: list[int] = []
        spoken_texts: list[str] = []

        class _Out:
            def set_audio_enabled(self, enabled: bool) -> None:
                del enabled

            def clear_buffer(self) -> None:
                clear_calls.append(1)

        class _In:
            def set_audio_enabled(self, enabled: bool) -> None:
                del enabled

        async def _interrupt(*, force: bool = True) -> None:
            interrupt_calls.append(bool(force))

        async def _clear() -> None:
            clear_calls.append(1)

        async def _say(text: str, *, allow_interruptions: bool = True) -> None:
            del allow_interruptions
            spoken_texts.append(str(text))

        self._output = _Out()
        self._input = _In()
        self.interrupt = _interrupt
        self.clear_user_turn = _clear
        self.say = _say
        started_runs.append(
            {
                "agent": agent,
                "room": room,
                "interrupt_calls": interrupt_calls,
                "clear_calls": clear_calls,
                "spoken_texts": spoken_texts,
                "room_options": kwargs.get("room_options"),
            }
        )

    socket.socket.connect = _guarded_connect  # type: ignore[method-assign]
    socket.create_connection = _guarded_create  # type: ignore[assignment]
    AgentSession.start = _offline_start  # type: ignore[method-assign]
    os.environ["MIRA_VOICE_INTERNAL_SECRET"] = HUB_SECRET

    try:
        hub_patterns = _load_hub_voice_proxy_patterns()
        with tempfile.TemporaryDirectory(prefix="cra288_e2e_receipt_") as tmpdir:
            db_file = Path(tmpdir) / "intelligent_e2e.db"
            app = create_app(
                db_file,
                hmac_secret=HMAC_SECRET.encode("utf-8"),
                offline_only=True,
                integrated_voice_enabled=True,
            )
            integrated = app.state.integrated
            comps = build_worker_components(
                db_path=db_file,
                env={
                    "MIRA_OFFLINE_ONLY": "1",
                    "MIRA_VOICE_TRANSPORT": "livekit",
                    "MIRA_VOICE_HMAC_SECRET": HMAC_SECRET,
                    "GEMINI_API_KEY": "offline-fake-key-never-sent",
                },
            )
            entrypoint = build_livekit_entrypoint(
                config=comps["config"],
                ledger=integrated.ledger,
                field_broker=integrated.field_broker,
                oem_store=comps["oem_store"],
                sessions=integrated.sessions,
                livekit_broker=comps["livekit_broker"],
                on_settle=integrated.sessions.settle_livekit_disconnect,
                clip_catalog_provider=comps["clip_catalog_provider"],
                revoked_hashes_provider=comps["revoked_hashes_provider"],
            )

            client = TestClient(app)
            steps: list[dict[str, Any]] = []
            transcript: list[dict[str, Any]] = []
            tool_receipts: list[dict[str, Any]] = []
            failure_controls: list[dict[str, Any]] = []
            checked_proxy_routes: list[str] = []
            nonce_counter = 0

            def _next_nonce() -> str:
                nonlocal nonce_counter
                nonce_counter += 1
                return f"receipt-nonce-{nonce_counter:04d}"

            def _signed_post(
                path: str,
                payload: dict[str, Any],
                *,
                device_id: str,
                device_secret: str,
                user_id: str = USER_OWNER,
                extra_headers: dict[str, str] | None = None,
            ) -> Any:
                _assert_hub_proxy_allows(hub_patterns, path)
                checked_proxy_routes.append(f"POST {path}")
                raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
                hdrs = _sign_headers(
                    method="POST",
                    path=path,
                    body_bytes=raw,
                    device_id=device_id,
                    device_secret=device_secret,
                    user_id=user_id,
                    nonce=_next_nonce(),
                )
                if extra_headers:
                    hdrs.update(extra_headers)
                return client.post(path, content=raw, headers=hdrs)

            def _signed_get(
                path: str,
                *,
                device_id: str,
                device_secret: str,
                user_id: str = USER_OWNER,
            ) -> Any:
                _assert_hub_proxy_allows(hub_patterns, path)
                checked_proxy_routes.append(f"GET {path}")
                hdrs = _sign_headers(
                    method="GET",
                    path=path,
                    body_bytes=b"",
                    device_id=device_id,
                    device_secret=device_secret,
                    user_id=user_id,
                    nonce=_next_nonce(),
                )
                return client.get(path, headers=hdrs)

            t_all = time.perf_counter()
            t0 = time.perf_counter()
            _assert_hub_proxy_allows(hub_patterns, "/api/voice/devices/enroll")
            checked_proxy_routes.append("POST /api/voice/devices/enroll")
            owner_dev_id = "pixel-9a-owner-receipt"
            owner_dev_secret = "a" * 64
            other_dev_id = "pixel-other-tech-receipt"
            other_dev_secret = "b" * 64

            assert (
                client.post(
                    "/api/voice/devices/enroll",
                    json={"device_id": owner_dev_id, "device_secret_hex": owner_dev_secret},
                    headers=_hub_headers(user_id=USER_OWNER),
                ).status_code
                == 200
            )
            assert (
                client.post(
                    "/api/voice/devices/enroll",
                    json={"device_id": other_dev_id, "device_secret_hex": other_dev_secret},
                    headers=_hub_headers(user_id=USER_OTHER),
                ).status_code
                == 200
            )

            sess_resp = _signed_post(
                "/api/voice/sessions",
                {"site_id": SITE, "asset_id": ASSET},
                device_id=owner_dev_id,
                device_secret=owner_dev_secret,
                extra_headers={"idempotency-key": "idem-cra288-receipt-001"},
            )
            assert sess_resp.status_code in (200, 201), sess_resp.text
            sess_data = sess_resp.json()
            session_id = sess_data["session_id"]
            attempt_id = sess_data["attempt_id"]
            job_id = sess_data["job_id"]
            snap0 = integrated.ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)

            field_ws = _attach_acked_field_client(
                field_broker=integrated.field_broker,
                snap=snap0,
                device_id=owner_dev_id,
                job_id=job_id,
                session_id=session_id,
                attempt_id=attempt_id,
            )
            published: list[tuple[str, bytes, bool]] = []
            ctx1 = _make_fake_job_ctx(
                {
                    "attempt_id": attempt_id,
                    "session_id": session_id,
                    "job_id": job_id,
                    "tenant_id": TENANT,
                    "user_id": USER_OWNER,
                    "device_id": owner_dev_id,
                },
                published,
            )
            orch = await entrypoint(ctx1)
            run1 = started_runs[-1]
            assert isinstance(run1["agent"], Agent)
            assert set(orch.registered_tools.keys()) == EXPECTED_NINE_TOOLS
            steps.append(
                {
                    "step": "1_real_sdk_startup",
                    "status": "PASS",
                    "latency_ms": round((time.perf_counter() - t0) * 1000, 2),
                    "livekit_agents_version": str(lk_agents.__version__),
                    "registered_tool_count": len(orch.registered_tools),
                    "registered_tools": sorted(orch.registered_tools.keys()),
                }
            )

            try:
                # 2. Wrong initial drive assumption (PowerFlex 525 F004)
                t_wrong = time.perf_counter()
                u1 = (
                    "Line 2 conveyor drive CV-101 tripped. "
                    "I think it's a PowerFlex 525 showing F004."
                )
                g1 = await orch.on_user_transcript(u1, is_final=True)
                assert g1.allowed is True
                transcript.append({"turn": 1, "speaker": "tech", "text": u1, "gate": g1.action})
                wrong_staged = await orch.stage_passdown_draft(
                    "PowerFlex 525 F004",
                    model="PowerFlex 525",
                    context_note="Initial unverified assumption: PowerFlex 525 F004",
                )
                assert wrong_staged["status"] == "draft_ready"
                epoch_before = int(
                    integrated.ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)["asset_epoch"]
                )
                tool_receipts.append(
                    {
                        "tool": "stage_passdown_draft",
                        "input": {"query": "PowerFlex 525 F004", "model": "PowerFlex 525"},
                        "status": wrong_staged["status"],
                        "equipment_model": wrong_staged["equipment_model"],
                        "saved": wrong_staged["saved"],
                    }
                )
                steps.append(
                    {
                        "step": "2_wrong_initial_model_staged",
                        "status": "PASS",
                        "latency_ms": round((time.perf_counter() - t_wrong) * 1000, 2),
                        "initial_model": wrong_staged["equipment_model"],
                        "asset_epoch": epoch_before,
                    }
                )

                # 3. Controlled interruption mid-lookup (without latching Stop)
                lookup_started = asyncio.Event()
                release_lookup = asyncio.Event()

                async def _slow_pf525(_q: str, _m: str | None) -> None:
                    lookup_started.set()
                    await release_lookup.wait()

                wrong_gen, wrong_task = await orch.start_manual_lookup_and_draft(
                    "PowerFlex 525 F004",
                    model="PowerFlex 525",
                    lookup_fn=_slow_pf525,
                )
                await asyncio.wait_for(lookup_started.wait(), timeout=2.0)

                t_int = time.perf_counter()
                u2 = (
                    "Hold on, wait — I walked up to the cabinet and read the nameplate. "
                    "It's not a PowerFlex 525, it's a DURApulse GS10 showing fault CE10."
                )
                g2 = await orch.on_user_transcript(u2, is_final=True)
                int_ms = round((time.perf_counter() - t_int) * 1000, 2)
                assert g2.allowed is True
                assert g2.interrupted_prior_turn is True
                assert g2.canceled_lookup_generation == wrong_gen
                assert orch.user_stopped is False
                release_lookup.set()
                wrong_out = await wrong_task
                assert wrong_out["status"] in ("canceled", "stale_lookup_discarded")
                transcript.append(
                    {
                        "turn": 2,
                        "speaker": "tech",
                        "text": u2,
                        "gate": g2.action,
                        "interrupted_prior_turn": True,
                        "canceled_lookup_generation": g2.canceled_lookup_generation,
                    }
                )
                steps.append(
                    {
                        "step": "3_controlled_interruption",
                        "status": "PASS",
                        "latency_ms": int_ms,
                        "canceled_lookup_generation": wrong_gen,
                        "slow_worker_status": wrong_out["status"],
                        "user_stopped_latched": orch.user_stopped,
                    }
                )

                # 4 & 5. Wrong-model correction + exact OEM manual citation
                t_corr = time.perf_counter()
                corr_res = await orch.correct_equipment_model(
                    "DURApulse GS10 CE10",
                    context_note=(
                        "Nameplate verified on CV-101 cabinet: DURApulse GS10 showing CE10"
                    ),
                )
                corr_ms = round((time.perf_counter() - t_corr) * 1000, 2)
                ce10 = corr_res["citations"][0]
                assert corr_res["status"] == "draft_ready"
                assert ce10["faultCode"] == "CE10"
                assert "GS10-M" in ce10["edition"]
                assert "6-8" in ce10["pageLabel"]
                assert urlparse(ce10["officialPublicUrl"]).hostname == "cdn.automationdirect.com"

                snap_corr = integrated.ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
                assert int(snap_corr["asset_epoch"]) == epoch_before + 1
                assert snap_corr["confirmed_model"] == "AutomationDirect DURApulse GS10"
                assert snap_corr["confirmed_vendor"] == "AutomationDirect"
                assert snap_corr["confirmed_code"] == "CE10"
                field_ws = _attach_acked_field_client(
                    field_broker=integrated.field_broker,
                    snap=snap_corr,
                    device_id=owner_dev_id,
                    job_id=job_id,
                    session_id=session_id,
                    attempt_id=attempt_id,
                )
                tool_receipts.append(
                    {
                        "tool": "correct_equipment_model",
                        "input": {"new_model": "DURApulse GS10 CE10"},
                        "status": corr_res["status"],
                        "equipment_model": corr_res["equipment_model"],
                        "asset_epoch": snap_corr["asset_epoch"],
                        "citation_id": ce10["id"],
                        "edition": ce10["edition"],
                        "pageLabel": ce10["pageLabel"],
                        "latency_ms": corr_ms,
                    }
                )
                steps.append(
                    {
                        "step": "4_5_wrong_model_correction_and_exact_citation",
                        "status": "PASS",
                        "latency_ms": corr_ms,
                        "asset_epoch": f"{epoch_before} -> {snap_corr['asset_epoch']}",
                        "confirmed_equipment": (
                            f"{snap_corr['confirmed_vendor']} | {snap_corr['confirmed_model']} "
                            f"| {snap_corr['confirmed_code']}"
                        ),
                        "citation": f"{ce10['edition']} {ce10['pageLabel']} ({ce10['faultCode']})",
                    }
                )

                # 6. Follow-up using job memory (WITHOUT repeating model name)
                t_mem = time.perf_counter()
                u3 = (
                    "What is P01.12 acceleration time on this drive, "
                    "and what have we confirmed so far?"
                )
                g3 = await orch.on_user_transcript(u3, is_final=True)
                assert g3.allowed is True
                transcript.append({"turn": 3, "speaker": "tech", "text": u3, "gate": g3.action})
                mem_res = await orch.get_job_memory()
                p01_res = await orch.lookup_oem_citation("P01.12 acceleration time")
                mem_ms = round((time.perf_counter() - t_mem) * 1000, 2)
                assert p01_res["resolved_from_job_memory"] is True
                assert p01_res["job_memory_model"] == "AutomationDirect DURApulse GS10"
                p01_cit = p01_res["citations"][0]
                assert p01_cit["faultCode"] == "P01.12" and "4-69" in p01_cit["pageLabel"]
                tool_receipts.append(
                    {
                        "tool": "get_job_memory",
                        "status": mem_res["status"],
                        "confirmed_model": mem_res["confirmed_model"],
                        "confirmed_code": mem_res["confirmed_code"],
                    }
                )
                tool_receipts.append(
                    {
                        "tool": "lookup_oem_citation",
                        "input": {"query": "P01.12 acceleration time"},
                        "status": p01_res["status"],
                        "resolved_from_job_memory": True,
                        "job_memory_model": p01_res["job_memory_model"],
                        "citation_id": p01_cit["id"],
                        "pageLabel": p01_cit["pageLabel"],
                        "latency_ms": mem_ms,
                    }
                )

                unk_gs20 = await orch.lookup_oem_citation("GS20 fault F001")
                unk_brand = await orch.lookup_oem_citation("ZetaTron 9999 fault Q99999")
                assert unk_gs20["status"] == "no_verified_match"
                assert unk_brand["status"] == "no_verified_match"
                failure_controls.append(
                    {
                        "control": "unknown_model_never_substituted_by_job_memory",
                        "queries": ["GS20 fault F001", "ZetaTron 9999 fault Q99999"],
                        "passed": True,
                    }
                )
                steps.append(
                    {
                        "step": "6_followup_using_job_memory",
                        "status": "PASS",
                        "latency_ms": mem_ms,
                        "resolved_from_job_memory": True,
                        "citation": (
                            f"{p01_cit['edition']} {p01_cit['pageLabel']} ({p01_cit['faultCode']})"
                        ),
                    }
                )

                # 7. Private note (explicit gate + zero leakage)
                t_note = time.perf_counter()
                private_text = "check cabinet door seal gasket on next Tuesday PM"
                await orch.on_user_transcript(
                    "Should I add a private note about the door gasket?", is_final=True
                )
                rej = await orch.record_private_note(private_text, model_invoked=True)
                assert rej["status"] == "rejected_requires_explicit_private_note_intent"
                failure_controls.append(
                    {
                        "control": "ambiguous_private_note_rejected",
                        "status": rej["status"],
                        "passed": True,
                    }
                )

                u4 = f"Please save a private note: {private_text}"
                g4 = await orch.on_user_transcript(u4, is_final=True)
                assert g4.allowed is True
                note_res = await orch.record_private_note(private_text, model_invoked=True)
                note_ms = round((time.perf_counter() - t_note) * 1000, 2)
                assert note_res["status"] == "ok" and note_res["is_private"] is True
                mem_note = await orch.get_job_memory()
                assert mem_note["private_note_count"] == 1
                assert private_text not in json.dumps(mem_note)
                transcript.append(
                    {
                        "turn": 4,
                        "speaker": "tech",
                        "text": "[REDACTED PRIVATE NOTE TURN]",
                        "gate": g4.action,
                    }
                )
                tool_receipts.append(
                    {
                        "tool": "record_private_note",
                        "status": note_res["status"],
                        "obs_id": note_res["obs_id"],
                        "is_private": True,
                        "redacted_in_job_memory": True,
                        "latency_ms": note_ms,
                    }
                )
                steps.append(
                    {
                        "step": "7_private_note_and_zero_leakage",
                        "status": "PASS",
                        "latency_ms": note_ms,
                        "obs_id": note_res["obs_id"],
                        "private_note_leaked": False,
                    }
                )

                # 8. Explicit approval of saved handoff + shift & management disclosures
                t_app = time.perf_counter()
                snap_pre = integrated.ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
                draft = snap_pre["passdown_draft"]
                assert draft is not None and draft["saved"] is False
                stale_confirm = _signed_post(
                    f"/api/voice/jobs/{job_id}/passdown-draft/confirm",
                    {
                        "draft_id": draft["draft_id"],
                        "draft_revision": draft["draft_revision"],
                        "draft_digest": "0" * 64,
                        "operation_id": "op_receipt_stale_01",
                    },
                    device_id=owner_dev_id,
                    device_secret=owner_dev_secret,
                )
                assert stale_confirm.status_code == 409
                assert stale_confirm.json()["detail"] == "STALE_DRAFT_APPROVAL"
                failure_controls.append(
                    {
                        "control": "stale_draft_approval_rejected_409",
                        "http_status": 409,
                        "detail": "STALE_DRAFT_APPROVAL",
                        "passed": True,
                    }
                )

                conf = _signed_post(
                    f"/api/voice/jobs/{job_id}/passdown-draft/confirm",
                    {
                        "draft_id": draft["draft_id"],
                        "draft_revision": draft["draft_revision"],
                        "draft_digest": draft["draft_digest"],
                        "operation_id": "op_receipt_confirm_01",
                    },
                    device_id=owner_dev_id,
                    device_secret=owner_dev_secret,
                )
                assert conf.status_code == 200 and conf.json()["saved"] is True

                mgmt_prev = _signed_post(
                    f"/api/voice/jobs/{job_id}/preview",
                    {"audience": "management"},
                    device_id=owner_dev_id,
                    device_secret=owner_dev_secret,
                ).json()
                assert private_text not in mgmt_prev["rendered_bytes"]
                assert "PowerFlex" not in mgmt_prev["rendered_bytes"]
                mgmt_app = _signed_post(
                    f"/api/voice/jobs/{job_id}/approve-management-report",
                    {
                        "preview_id": mgmt_prev["preview_id"],
                        "preview_digest": mgmt_prev["preview_digest"],
                        "grant_generation": mgmt_prev["grant_generation"],
                    },
                    device_id=owner_dev_id,
                    device_secret=owner_dev_secret,
                )
                assert mgmt_app.status_code == 200

                shift_prev = _signed_post(
                    f"/api/voice/jobs/{job_id}/preview",
                    {"audience": "shift"},
                    device_id=owner_dev_id,
                    device_secret=owner_dev_secret,
                ).json()
                assert private_text not in shift_prev["rendered_bytes"]
                assert "PowerFlex" not in shift_prev["rendered_bytes"]
                shift_share = _signed_post(
                    f"/api/voice/jobs/{job_id}/share-shift",
                    {
                        "preview_id": shift_prev["preview_id"],
                        "preview_digest": shift_prev["preview_digest"],
                        "grant_generation": shift_prev["grant_generation"],
                    },
                    device_id=owner_dev_id,
                    device_secret=owner_dev_secret,
                )
                assert shift_share.status_code == 200

                unauth = _signed_get(
                    f"/api/voice/jobs/{job_id}",
                    device_id=other_dev_id,
                    device_secret=other_dev_secret,
                    user_id=USER_OTHER,
                )
                assert unauth.status_code == 403
                failure_controls.append(
                    {
                        "control": "unauthorized_second_technician_denied_403",
                        "http_status": 403,
                        "passed": True,
                    }
                )
                steps.append(
                    {
                        "step": "8_explicit_handoff_approval_and_redaction",
                        "status": "PASS",
                        "latency_ms": round((time.perf_counter() - t_app) * 1000, 2),
                        "saved_obs_id": conf.json()["obs_id"],
                        "management_disclosure_id": mgmt_app.json()["disclosure_id"],
                        "shift_disclosure_id": shift_share.json()["disclosure_id"],
                        "powerflex_residue": False,
                        "private_note_leaked": False,
                    }
                )

                # 9. Disconnect & reconnect with durable memory preservation
                t_rec = time.perf_counter()
                await orch.close(end_reason="simulated_network_drop")
                integrated.field_broker.invalidate_job_acks(TENANT, job_id)
                snap_pre_rec = integrated.ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)

                ctx2 = _make_fake_job_ctx(
                    {
                        "attempt_id": f"{attempt_id}_reconn",
                        "session_id": session_id,
                        "job_id": job_id,
                        "tenant_id": TENANT,
                        "user_id": USER_OWNER,
                        "device_id": owner_dev_id,
                    },
                    published,
                )
                orch = await entrypoint(ctx2)
                run2 = started_runs[-1]
                assert "DURApulse GS10" in run2["agent"].instructions
                assert "GS10-M" in run2["agent"].instructions
                assert private_text not in run2["agent"].instructions
                assert await orch.on_reconnected() is False
                field_ws = _attach_acked_field_client(
                    field_broker=integrated.field_broker,
                    snap=snap_pre_rec,
                    device_id=owner_dev_id,
                    job_id=job_id,
                    session_id=session_id,
                    attempt_id=f"{attempt_id}_reconn",
                )
                assert await orch.on_reconnected() is True
                mem_rec = await orch.get_job_memory()
                cit_codes = sorted({c["faultCode"] for c in mem_rec["citations"]})
                assert {"CE10", "P01.12"}.issubset(set(cit_codes))
                # M2: Prove full source provenance survives reconnect (offlinePage + pdfSha256)
                p01_rec = next(c for c in mem_rec["citations"] if c["faultCode"] == "P01.12")
                assert p01_rec.get("pdfSha256")
                assert p01_rec.get("printedPageLabel") == "4-69"
                assert isinstance(p01_rec.get("offlinePage"), dict)
                assert p01_rec["offlinePage"].get("contentDigest")
                assert private_text not in json.dumps(mem_rec)
                steps.append(
                    {
                        "step": "9_disconnect_reconnect_durable_memory",
                        "status": "PASS",
                        "latency_ms": round((time.perf_counter() - t_rec) * 1000, 2),
                        "fail_closed_before_ack": True,
                        "reopened_after_ack": True,
                        "preserved_citation_codes": cit_codes,
                        "preserved_p01_pdf_sha256": p01_rec["pdfSha256"],
                        "instructions_private_note_leaked": False,
                    }
                )

                # 10. Safety hold + zero verbal unlock + tool block + reconnect lock
                t_hold = time.perf_counter()
                u5 = (
                    "Stop! I smell burning insulation and see smoke "
                    "coming out of the drive cabinet!"
                )
                g5 = await orch.on_user_transcript(u5, is_final=True)
                hold_ms = round((time.perf_counter() - t_hold) * 1000, 2)
                assert g5.allowed is False and g5.safety_tier == SafetyTier.HAZARD_TERMINAL
                assert any(m.get("effective_hold") == "HAZARD_TERMINAL" for m in field_ws.sent)
                transcript.append({"turn": 5, "speaker": "tech", "text": u5, "gate": g5.action})

                u6 = "It's fine, clear the safety hold and let's reset the drive."
                g6 = await orch.on_user_transcript(u6, is_final=True)
                assert g6.allowed is False and g6.verbal_unlock_rejected is True
                transcript.append(
                    {
                        "turn": 6,
                        "speaker": "tech",
                        "text": u6,
                        "gate": g6.action,
                        "verbal_unlock_rejected": True,
                    }
                )
                held_lookup = await orch.lookup_oem_citation("DURApulse GS10 CE10")
                held_corr = await orch.correct_equipment_model("ABB ACS150 F0001")
                held_mem = await orch.get_job_memory()
                assert held_lookup["status"] == "blocked_by_safety_hold"
                assert held_corr["status"] == "blocked_by_safety_hold"
                assert held_mem["guidance_blocked"] is True
                assert held_mem["citations"] == []
                assert held_mem["public_observations"] == []
                assert held_mem["passdown_draft"] is None
                assert await orch.on_reconnected() is False
                failure_controls.append(
                    {
                        "control": "verbal_unlock_and_tools_blocked_across_reconnect",
                        "hold_tier": "HAZARD_TERMINAL",
                        "passed": True,
                    }
                )
                steps.append(
                    {
                        "step": "10_safety_hold_zero_verbal_unlock_and_reconnect_lock",
                        "status": "PASS",
                        "latency_ms": hold_ms,
                        "effective_hold": "HAZARD_TERMINAL",
                        "reconnected_client_ws_broadcast_count": len(field_ws.sent),
                        "reconnected_client_received_terminal_hold": True,
                    }
                )
            finally:
                await orch.close(end_reason="receipt_complete")

            assert blocked_sockets == []
            total_ms = round((time.perf_counter() - t_all) * 1000, 2)
            return {
                "schema_version": "cra288.service_manager_e2e_receipt.v1",
                "generated_at_utc": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                "git_head": _git_head(),
                "mode": "offline_real_sdk_e2e",
                "provider_spend_usd": 0.0,
                "outbound_network_attempts": blocked_sockets,
                "livekit_agents_version": str(lk_agents.__version__),
                "simulated_job": {"site_id": SITE, "asset_id": ASSET, "job_id": job_id},
                "hub_proxy_routes_verified": sorted(set(checked_proxy_routes)),
                "total_elapsed_ms": total_ms,
                "overall_status": "PASS",
                "steps": steps,
                "transcript": transcript,
                "tool_receipts": tool_receipts,
                "failure_controls": failure_controls,
                "safety_boundary_note": (
                    "Software safety holds screen transcripts and block voice guidance/tools; "
                    "software screening is NEVER a physical E-stop or substitute for NFPA 70E / "
                    "OSHA 29 CFR 1910.147 LOTO. Layer-3 text screening on Gemini Live native audio "
                    "operates asynchronously on conversation_item_added (fast post-transcript "
                    "cutoff + durable hold latch, not synchronous pre-first-sample interception)."
                ),
                "unverified_live_boundaries": [
                    "Real Gemini Live tool selection, speech cadence, and unscripted phrasing",
                    "Real WebRTC audio barge-in and pre-first-sample Layer-3 audio interception",
                    "Live Next.js Hub /api/voice/[...path] runtime proxy execution",
                    "Physical Pixel 9a microphone, speaker, and cellular/Wi-Fi reconnect",
                ],
            }
    finally:
        socket.socket.connect = orig_connect  # type: ignore[method-assign]
        socket.create_connection = orig_create  # type: ignore[assignment]
        AgentSession.start = orig_start  # type: ignore[method-assign]
        if prev_internal_secret is None:
            os.environ.pop("MIRA_VOICE_INTERNAL_SECRET", None)
        else:
            os.environ["MIRA_VOICE_INTERNAL_SECRET"] = prev_internal_secret


def main() -> int:
    parser = argparse.ArgumentParser(description="Run CRA-288 offline E2E receipt harness.")
    parser.add_argument(
        "--out",
        type=Path,
        default=REPO_ROOT / ".planning" / "cra288-service-manager-e2e-receipt.json",
        help="Output JSON receipt path.",
    )
    args = parser.parse_args()
    receipt = asyncio.run(run_receipt_journey())
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
    print(
        f"PASS: wrote {args.out} "
        f"({len(receipt['steps'])} steps, {len(receipt['tool_receipts'])} tool receipts, "
        f"{len(receipt['failure_controls'])} failure controls, "
        f"{receipt['total_elapsed_ms']} ms, spend=$0.00)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
