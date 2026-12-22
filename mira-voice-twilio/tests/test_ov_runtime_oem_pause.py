"""Offline tests for Wave A: OEMKnowledgeStore, structured DirectOpenAIAdapter, TwilioDIDPauseHook.

Zero live network calls ($0.00 spend). All HTTP paths use httpx.MockTransport.
"""

from __future__ import annotations

import base64
import json
from pathlib import Path
from urllib.parse import parse_qs

import httpx
import pytest

from mira_voice.db import init_db
from mira_voice.interfaces import EvidenceProvider, EvidenceRecord, LLMProvider, LLMRequest
from mira_voice.oem_knowledge import (
    DEFAULT_MANIFEST_PATH,
    DEFAULT_SUMMARIES_PATH,
    EXPECTED_ENTRY_COUNT,
    OEMCitation,
    OEMKnowledgeIntegrityError,
    OEMKnowledgeStore,
)
from mira_voice.openai_adapter import (
    DEFAULT_MODEL_ID,
    DEFAULT_TIMEOUT_MS,
    INDUSTRIAL_VOICE_SYSTEM_INSTRUCTIONS,
    VOICE_TURN_RESPONSE_SCHEMA,
    DirectOpenAIAdapter,
    OfflineOpenAIDouble,
    StructuredLLMResponse,
    parse_structured_voice_output,
)
from mira_voice.run_budget import (
    ACTIVE_PAUSE_THRESHOLD_UUSD,
    DECLINED_1LEG_UUSD,
    RunBudgetGuard,
    TwilioDIDPauseHook,
)

# ---------------------------------------------------------------------------
# 1. OEMKnowledgeStore (clean-room 20-entry EvidenceProvider)
# ---------------------------------------------------------------------------


def test_oem_knowledge_store_loads_20_entries_and_verifies_manifest_sha256() -> None:
    store = OEMKnowledgeStore()
    assert isinstance(store, EvidenceProvider)
    assert store.entry_count == EXPECTED_ENTRY_COUNT == 20
    assert len(store.list_citations()) == 20
    assert len(store.list_verified_entries()) == 20

    manifest_doc = json.loads(DEFAULT_MANIFEST_PATH.read_text(encoding="utf-8"))
    assert store.manifest_sha256() == manifest_doc["fixture_manifest_sha256"]
    assert len(store.manifest_sha256()) == 64


def test_oem_knowledge_store_resolves_canonical_abb_and_rockwell_and_returns_none() -> None:
    store = OEMKnowledgeStore()

    # ABB ACS150 F0001 -> Rev D p. 130 + 325% drive nominal current
    abb_cit = store.lookup_citation("abb", "acs-150", "f0001")
    assert isinstance(abb_cit, OEMCitation)
    assert abb_cit.verified is True
    assert abb_cit.manufacturer == "ABB"
    assert abb_cit.model == "ACS150"
    assert abb_cit.fault_code == "F0001"
    assert abb_cit.publication_id == "3AFE68576032"
    assert abb_cit.revision == "Rev D"
    assert abb_cit.page_number == 130
    assert "325%" in abb_cit.original_cited_summary
    assert "nominal current" in abb_cit.original_cited_summary.lower()
    assert abb_cit.safety_notes
    assert abb_cit.official_public_url.startswith("https://library.e.abb.com/")

    # EvidenceProvider.lookup_verified returns EvidenceRecord
    abb_ev = store.lookup_verified("ABB", "ACS150", "F0001")
    assert isinstance(abb_ev, EvidenceRecord)
    assert abb_ev.manual_number == "3AFE68576032"
    assert abb_ev.manual_revision == "Rev D"
    assert abb_ev.printed_page == 130

    # Rockwell PowerFlex 525 F0001 mismatch control -> 520-PC001 p. 2
    pf_cit_short = store.lookup_citation("Rockwell", "PF525", "F0001")
    pf_cit_full = store.lookup_citation(
        "Rockwell Automation", "Allen-Bradley PowerFlex 525", "f0001"
    )
    assert pf_cit_short is not None
    assert pf_cit_short == pf_cit_full
    assert pf_cit_short.verified is True
    assert pf_cit_short.publication_id == "520-PC001"
    assert pf_cit_short.page_number == 2
    assert pf_cit_short.official_public_url.endswith("#page=2")

    # Case-insensitive fault code lookup (Yaskawa GA500 oC)
    yaskawa = store.lookup_citation("yaskawa", "ga500", "OC")
    assert yaskawa is not None
    assert yaskawa.fault_code == "oC"
    assert yaskawa.verified is True

    # Unlisted models/vendors/fault codes return None cleanly
    assert store.lookup_citation("ABB", "ACS9999", "F0001") is None
    assert store.lookup_citation("UnknownOEM", "MysteryDrive", "F999") is None
    assert store.lookup_verified("ABB", "ACS150", "F9999") is None
    assert store.lookup_citation("", "ACS150", "F0001") is None


def test_oem_knowledge_store_rejects_tampered_manifest_or_entry_count(tmp_path: Path) -> None:
    summaries_copy = tmp_path / "oem_summaries_public.json"
    manifest_copy = tmp_path / "fixture_manifest.json"
    summaries_copy.write_bytes(DEFAULT_SUMMARIES_PATH.read_bytes())

    # Tampered fixture_manifest_sha256
    bad_manifest = json.loads(DEFAULT_MANIFEST_PATH.read_text(encoding="utf-8"))
    bad_manifest["fixture_manifest_sha256"] = "0" * 64
    manifest_copy.write_text(json.dumps(bad_manifest), encoding="utf-8")
    with pytest.raises(OEMKnowledgeIntegrityError, match="fixture_manifest_sha256"):
        OEMKnowledgeStore(summaries_path=summaries_copy, manifest_path=manifest_copy)

    # Tampered entry_count (!= 20)
    bad_summaries = json.loads(DEFAULT_SUMMARIES_PATH.read_text(encoding="utf-8"))
    bad_summaries["entries"] = bad_summaries["entries"][:19]
    bad_summaries["entry_count"] = 19
    summaries_copy.write_text(json.dumps(bad_summaries), encoding="utf-8")
    manifest_copy.write_bytes(DEFAULT_MANIFEST_PATH.read_bytes())
    with pytest.raises(OEMKnowledgeIntegrityError, match="entry_count"):
        OEMKnowledgeStore(summaries_path=summaries_copy, manifest_path=manifest_copy)


# ---------------------------------------------------------------------------
# 2. DirectOpenAIAdapter Structured Outputs & MockTransport tests
# ---------------------------------------------------------------------------


def test_direct_openai_adapter_structured_outputs_instructions_and_pii_redaction() -> None:
    captured_payloads: list[dict[str, object]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.read().decode("utf-8"))
        captured_payloads.append(body)
        structured_json = json.dumps(
            {
                "safety_verdict": "HOLD",
                "reply_text": (
                    "Stop and lock out main power before touching the ACS150. "
                    "ABB ACS150 Rev D page 130 lists F0001 at 325% drive nominal current."
                ),
                "evidence_refs": ["abb-acs150-f0001", "abb-acs150-safety-p11"],
                "non_claims": [
                    "325% is a published trip threshold, never a measured reading.",
                    "Restart is not authorized.",
                ],
            }
        )
        return httpx.Response(
            200,
            json={
                "output_text": structured_json,
                "usage": {"input_tokens": 115, "output_tokens": 48},
            },
        )

    adapter = DirectOpenAIAdapter(
        api_key="sk-test-offline-only",
        timeout_ms=DEFAULT_TIMEOUT_MS,
        max_retries=1,
        http_transport=httpx.MockTransport(handler),
    )
    assert isinstance(adapter, LLMProvider)

    fake_sid = "AC" + "abcdef0123456789" * 2
    resp = adapter.complete_turn(
        LLMRequest(
            job_id="job-acs150",
            turn_id="turn-1",
            prompt_text=(
                f"Caller tech@plant.local phone 555-019-2834 SID {fake_sid} "
                "reports ABB ACS150 fault F0001."
            ),
            store=False,
        )
    )

    assert len(captured_payloads) == 1
    sent = captured_payloads[0]
    assert sent["model"] == DEFAULT_MODEL_ID == "gpt-5.4-mini"
    assert sent["store"] is False
    assert sent["instructions"] == INDUSTRIAL_VOICE_SYSTEM_INSTRUCTIONS
    assert "lockout/tagout" in str(sent["instructions"]).lower()
    assert "never authorize equipment restart" in str(sent["instructions"]).lower()

    text_cfg = sent["text"]
    assert isinstance(text_cfg, dict)
    fmt = text_cfg["format"]
    assert fmt["type"] == "json_schema"
    assert fmt["strict"] is True
    assert fmt["schema"] == VOICE_TURN_RESPONSE_SCHEMA
    assert set(fmt["schema"]["required"]) == {
        "safety_verdict",
        "reply_text",
        "evidence_refs",
        "non_claims",
    }

    # PII & secret tokens were redacted before sending
    input_str = str(sent["input"])
    assert "tech@plant.local" not in input_str
    assert "555-019-2834" not in input_str
    assert fake_sid not in input_str
    assert set(adapter.last_redactions) >= {"email", "phone", "twilio_sid"}

    # Structured Outputs parsed cleanly
    assert isinstance(resp, StructuredLLMResponse)
    assert resp.verdict == "HOLD"
    assert resp.safety_verdict == "HOLD"
    assert "ACS150" in resp.reply_text
    assert resp.evidence_refs == ("abb-acs150-f0001", "abb-acs150-safety-p11")
    assert len(resp.non_claims) == 2
    assert resp.input_tokens == 115
    assert resp.output_tokens == 48
    assert adapter.last_structured_response == resp


def test_direct_openai_adapter_safe_fallback_parsing_and_offline_double_compat() -> None:
    # Plain-text response falls back safely without crashing
    verdict, reply, refs, non_claims = parse_structured_voice_output(
        "Verify zero voltage before opening the drive cabinet."
    )
    assert verdict == "OK"
    assert reply == "Verify zero voltage before opening the drive cabinet."
    assert refs == ()
    assert non_claims == ()

    # OfflineOpenAIDouble remains 100% compatible with existing callers
    double = OfflineOpenAIDouble(scripted_replies=("Apply LOTO first.",))
    resp = double.complete_turn(
        LLMRequest(job_id="job-compat", turn_id="t-1", prompt_text="Check motor", store=False)
    )
    assert resp.verdict == "OK"
    assert resp.reply_text == "Apply LOTO first."
    assert resp.model_id == DEFAULT_MODEL_ID


# ---------------------------------------------------------------------------
# 3. TwilioDIDPauseHook & RunBudgetGuard integration tests
# ---------------------------------------------------------------------------


def test_twilio_did_pause_hook_posts_empty_voice_url_on_active_threshold_breach() -> None:
    captured_requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured_requests.append(request)
        return httpx.Response(200, json={"sid": "PN1234567890", "voice_url": ""})

    hook = TwilioDIDPauseHook(
        account_sid="AC00000000000000000000000000000001",
        auth_token="test-auth-token",
        phone_number_sid="PN00000000000000000000000000000001",
        http_transport=httpx.MockTransport(handler),
    )

    conn = init_db(":memory:")
    # Start with 600,000 uUSD active cap; reserving 200,000 leaves 400,000 < 500,000 threshold!
    guard = RunBudgetGuard(
        conn,
        active_total_cap_uusd=ACTIVE_PAUSE_THRESHOLD_UUSD + 100_000,
        did_pause_hook=hook,
    )
    assert guard.g6_upstream_cutoff_verified is False

    res = guard.reserve_exact_uusd("CA-PAUSE-ACTIVE", "dev_qa", 200_000)
    assert res.admitted is True
    assert res.upstream_pause_triggered is True
    assert guard.is_upstream_paused() is True

    # Verify Twilio REST POST endpoint, Basic Auth, and VoiceUrl=""
    assert len(captured_requests) == 1
    req = captured_requests[0]
    assert req.method == "POST"
    assert str(req.url) == (
        "https://api.twilio.com/2010-04-01/Accounts/"
        "AC00000000000000000000000000000001/IncomingPhoneNumbers/"
        "PN00000000000000000000000000000001.json"
    )
    expected_auth = base64.b64encode(b"AC00000000000000000000000000000001:test-auth-token").decode(
        "ascii"
    )
    assert req.headers["Authorization"] == f"Basic {expected_auth}"
    form = parse_qs(req.read().decode("utf-8"), keep_blank_values=True)
    assert form == {"VoiceUrl": [""]}

    # Ledger recorded the did_pause attempt honestly
    row = conn.execute(
        "SELECT upstream_pause_triggered, settlement_status, residual_uusd "
        "FROM budget_ledger WHERE entry_type = 'did_pause'"
    ).fetchone()
    assert row is not None
    assert row["upstream_pause_triggered"] == 1
    assert row["settlement_status"] == "SETTLED"
    assert row["residual_uusd"] == 400_000

    # g6_upstream_cutoff_verified MUST remain False until proven live!
    assert guard.g6_upstream_cutoff_verified is False
    assert guard.check_unattended_g6_readiness()["blocked"] is True
    assert guard.check_unattended_g6_readiness()["g6_upstream_cutoff_verified"] is False


def test_twilio_did_pause_hook_http_failure_keeps_upstream_pause_honest() -> None:
    def failing_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(500, json={"message": "Twilio internal error"})

    hook = TwilioDIDPauseHook(
        account_sid="AC00000000000000000000000000000002",
        auth_token="test-auth-token",
        phone_number_sid="PN00000000000000000000000000000002",
        http_transport=httpx.MockTransport(failing_handler),
    )

    conn = init_db(":memory:")
    guard = RunBudgetGuard(
        conn,
        active_total_cap_uusd=ACTIVE_PAUSE_THRESHOLD_UUSD + 50_000,
        did_pause_hook=hook,
    )

    # Breaches < 500,000 active remaining, hook fires, HTTP 500 -> honest False!
    res = guard.reserve_exact_uusd("CA-PAUSE-FAIL-500", "dev_qa", 100_000)
    assert res.admitted is True
    assert res.upstream_pause_triggered is False
    assert guard.is_upstream_paused() is False
    assert len(guard.pause_attempts) == 1
    assert guard.pause_attempts[0].attempted is True
    assert guard.pause_attempts[0].succeeded is False
    assert guard.pause_attempts[0].http_status == 500

    row = conn.execute(
        "SELECT upstream_pause_triggered, settlement_status "
        "FROM budget_ledger WHERE entry_type = 'did_pause'"
    ).fetchone()
    assert row is not None
    assert row["upstream_pause_triggered"] == 0
    assert row["settlement_status"] == "PENDING_SETTLEMENT"
    assert guard.g6_upstream_cutoff_verified is False


def test_twilio_did_pause_hook_on_decline_threshold_breach_and_transport_error() -> None:
    def transport_error_handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("offline transport error")

    hook = TwilioDIDPauseHook(
        account_sid="AC00000000000000000000000000000003",
        auth_token="test-auth-token",
        phone_number_sid="PN00000000000000000000000000000003",
        http_transport=httpx.MockTransport(transport_error_handler),
    )

    conn = init_db(":memory:")
    guard = RunBudgetGuard(
        conn,
        decline_reserve_cap_uusd=DECLINED_1LEG_UUSD + 1_000,
        did_pause_hook=hook,
    )

    # 1 declined leg leaves 1,000 uUSD (< 9,775) -> hook fires, transport fails -> honest False
    dec = guard.record_declined_leg(call_sid="CA-DEC-NET-ERR")
    assert dec.raw_residual_uusd == 1_000
    assert dec.upstream_pause_triggered is False
    assert len(guard.pause_attempts) == 1
    assert guard.pause_attempts[0].succeeded is False
    assert guard.pause_attempts[0].http_status is None
    assert guard.pause_attempts[0].error is not None

    row = conn.execute(
        "SELECT upstream_pause_triggered, settlement_status "
        "FROM budget_ledger WHERE entry_type = 'did_pause'"
    ).fetchone()
    assert row is not None
    assert row["upstream_pause_triggered"] == 0
    assert row["settlement_status"] == "PENDING_SETTLEMENT"
    assert guard.g6_upstream_cutoff_verified is False


def test_create_app_wires_did_pause_hook_and_budget_window_in_live_mode_only(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from mira_voice.app import create_app

    monkeypatch.setenv("TWILIO_ACCOUNT_SID", "AC00000000000000000000000000000099")
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", "live-test-token")
    monkeypatch.setenv("TWILIO_PHONE_NUMBER_SID", "PN00000000000000000000000000000099")
    monkeypatch.setenv("MIRA_VOICE_BUDGET_WINDOW", "official_judging")

    offline_app = create_app(":memory:", offline_only=True)
    assert offline_app.state.did_pause_hook is None
    assert offline_app.state.budget_guard.g6_upstream_cutoff_verified is False
    assert offline_app.state.budget_window == "official_judging"

    live_app = create_app(
        ":memory:",
        offline_only=False,
        llm_provider=OfflineOpenAIDouble(),
    )
    assert isinstance(live_app.state.did_pause_hook, TwilioDIDPauseHook)
    assert live_app.state.budget_guard.g6_upstream_cutoff_verified is True
    assert live_app.state.budget_window == "official_judging"


def test_app_settles_reservation_and_cleans_gateway_on_ws_disconnect() -> None:
    import xml.etree.ElementTree as ET
    from urllib.parse import parse_qs as parse_query
    from urllib.parse import urlsplit

    from fastapi.testclient import TestClient

    from mira_voice.app import create_app
    from mira_voice.ws_gateway import compute_twilio_signature

    captured_pauses: list[dict[str, str]] = []

    def mock_twilio(request: httpx.Request) -> httpx.Response:
        captured_pauses.append({"url": str(request.url), "body": request.content.decode("utf-8")})
        return httpx.Response(
            200, json={"sid": "PN00000000000000000000000000000088", "voice_url": ""}
        )

    hook = TwilioDIDPauseHook(
        account_sid="AC00000000000000000000000000000088",
        auth_token="test-auth-token",
        phone_number_sid="PN00000000000000000000000000000088",
        http_transport=httpx.MockTransport(mock_twilio),
    )

    app = create_app(
        ":memory:",
        offline_only=True,
        twilio_auth_token="test-auth-token",
        did_pause_hook=hook,
        budget_window="official_judging",
    )
    app.state.budget_guard.active_total_cap_uusd = 500_000

    client = TestClient(app)
    form_params = {
        "CallSid": "CA_APP_SETTLE_0001",
        "From": "+15550001111",
        "To": "+15550002222",
    }
    sig = compute_twilio_signature("test-auth-token", "http://testserver/twilio/voice", form_params)
    resp = client.post(
        "/twilio/voice",
        data=form_params,
        headers={"X-Twilio-Signature": sig},
    )
    assert resp.status_code == 200
    assert len(captured_pauses) == 1
    assert "VoiceUrl=" in captured_pauses[0]["body"]

    root = ET.fromstring(resp.text)
    relay = root.find(".//ConversationRelay")
    assert relay is not None
    ws_url = relay.attrib["url"]
    token = parse_query(urlsplit(ws_url).query)["token"][0]

    with client.websocket_connect(f"/ws/voice?token={token}") as ws:
        ws.send_json({"type": "setup", "callSid": "CA_APP_SETTLE_0001"})

    assert len(app.state.gateways) == 0
    row = app.state.conn.execute(
        "SELECT settlement_status, settled_uusd FROM budget_ledger "
        "WHERE call_sid = 'CA_APP_SETTLE_0001' AND entry_type = 'reservation'"
    ).fetchone()
    assert row is not None
    assert row["settlement_status"] == "SETTLED"
    assert int(row["settled_uusd"]) > 0
