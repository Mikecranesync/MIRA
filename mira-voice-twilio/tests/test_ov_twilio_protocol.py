"""Wave A tests: real Twilio ConversationRelay protocol, async barge-in & spoken demo commands."""

from __future__ import annotations

import asyncio
import json
import re
import time
from typing import Any, Optional
from xml.etree import ElementTree as ET

from mira_voice.db import init_db
from mira_voice.interfaces import LLMProvider, LLMRequest, LLMResponse, SafetyTier
from mira_voice.openai_adapter import OfflineOpenAIDouble
from mira_voice.ws_gateway import (
    DEFAULT_KEEPALIVE_INTERVAL_S,
    ConversationRelayGateway,
    _split_speech_chunks,
    build_conversation_relay_twiml,
    format_tts_speech,
)


class _AsyncMockWebSocket:
    """In-memory async WebSocket harness for deterministic ConversationRelay protocol tests."""

    def __init__(self) -> None:
        self.inbound: asyncio.Queue[Optional[str]] = asyncio.Queue()
        self.sent_frames: list[dict[str, Any]] = []
        self.accepted = False
        self.closed_code: Optional[int] = None
        self.closed_reason: Optional[str] = None
        self.ping_count = 0

    async def accept(self) -> None:
        self.accepted = True

    async def receive_text(self) -> str:
        item = await self.inbound.get()
        if item is None:
            raise RuntimeError("ws_closed")
        return item

    async def send_text(self, data: str) -> None:
        self.sent_frames.append(json.loads(data))

    async def close(self, code: int = 1000, reason: str = "") -> None:
        self.closed_code = code
        self.closed_reason = reason
        await self.inbound.put(None)

    async def ping(self) -> None:
        self.ping_count += 1

    async def push(self, payload: dict[str, Any]) -> None:
        await self.inbound.put(json.dumps(payload))

    async def disconnect(self) -> None:
        await self.inbound.put(None)


class _SlowLLMProvider(LLMProvider):
    """Deterministic slow LLM provider for testing real async barge-in cancellation."""

    def __init__(self, delay_s: float = 0.4, reply: str = "SLOW_UNINTERRUPTED_REPLY") -> None:
        self.delay_s = delay_s
        self.reply = reply
        self.calls: list[LLMRequest] = []

    def complete_turn(self, request: LLMRequest) -> LLMResponse:
        self.calls.append(request)
        time.sleep(self.delay_s)
        return LLMResponse(
            reply_text=self.reply,
            model_id="offline-slow-double",
            input_tokens=10,
            output_tokens=10,
            latency_ms=self.delay_s * 1000.0,
        )


def test_format_tts_speech_industrial_codes_and_canonical_preservation() -> None:
    spoken = format_tts_speech(
        "Check ABB ACS150 showing F0001 and A2001, or PF525 on the MCC VFD after LOTO. "
        "Verify parameter P01.12."
    )
    assert "A-C-S one fifty" in spoken
    assert "F zero zero zero one" in spoken
    assert "A two zero zero one" in spoken
    assert "PowerFlex five twenty-five" in spoken
    assert "M-C-C" in spoken
    assert "V-F-D" in spoken
    assert "lockout tagout" in spoken
    assert "P zero one point one two" in spoken

    # Verify canonical data in LiveCallState & SQLite stays untouched when format_tts=True
    conn = init_db(":memory:")
    try:
        double = OfflineOpenAIDouble(
            scripted_replies=("Inspect ABB ACS150 fault F0001 on the VFD after LOTO.",)
        )
        gw = ConversationRelayGateway(llm_provider=double, db_conn=conn, format_tts=True)
        gw.handle_event(
            {
                "type": "setup",
                "callSid": "CA-TTS-1",
                "customParameters": {"job_id": "job-tts-1", "plant_did": "+15550001"},
            }
        )
        gw.handle_event({"type": "prompt", "voicePrompt": "ABB ACS150 showing F0001"})
        assert gw.state.last_equipment == "ACS150"
        assert gw.state.last_fault_code == "F0001"
        inc = gw.controller.ledger.get_incident("job-tts-1")  # type: ignore[union-attr]
        assert inc is not None
        assert inc.confirmed_model == "ACS150"
        assert inc.confirmed_code == "F0001"

        text_frames = [f for f in gw.sender_gate.emitted_frames if f["type"] == "text"]
        ws_tokens = [gw._format_ws_text_frame(f)["token"] for f in text_frames]
        reassembled = "".join(ws_tokens)
        assert "A-C-S one fifty" in reassembled
        assert "F zero zero zero one" in reassembled
        assert "V-F-D" in reassembled
        assert "lockout tagout" in reassembled
    finally:
        conn.close()


def test_split_speech_chunks_trailing_space_reassembly() -> None:
    sentence = (
        "Lock out the upstream disconnect and verify the zero energy state before opening "
        "the motor terminal box or checking phase to phase resistance on the drive."
    )
    chunks = _split_speech_chunks(sentence, max_chunk_chars=45)
    assert len(chunks) >= 3
    for chunk in chunks[:-1]:
        assert chunk.endswith(" ")
    assert not chunks[-1].endswith(" ")
    # Twilio concatenates token strings verbatim; reassembly must equal exact spaced sentence
    assert "".join(chunks) == sentence
    assert "verifythe" not in "".join(chunks)


def test_build_conversation_relay_twiml_proven_real_attributes() -> None:
    twiml = build_conversation_relay_twiml(
        ws_url="wss://voice.example.test/ws/voice?token=abc",
        welcome_greeting="MIRA ready.",
        tts_provider="ElevenLabs",
        voice="custom-voice-id",
        strict_twilio=True,
        parameters={"job_id": "job-99"},
    )
    root = ET.fromstring(twiml)
    relay = root.find("./Connect/ConversationRelay")
    assert relay is not None
    assert relay.attrib["url"] == "wss://voice.example.test/ws/voice?token=abc"
    assert relay.attrib["transcriptionProvider"] == "Deepgram"
    assert relay.attrib["ttsProvider"] == "ElevenLabs"
    assert relay.attrib["voice"] == "custom-voice-id"
    assert relay.attrib["elevenlabsTextNormalization"] == "on"
    assert relay.attrib["dtmfDetection"] == "true"
    assert relay.attrib["interruptible"] == "any"
    assert "ACS150" in relay.attrib["hints"]
    assert "PowerFlex 525" in relay.attrib["hints"]
    assert "LOTO" in relay.attrib["hints"]
    # Non-standard events attribute is cleanly omitted in strict_twilio mode
    assert "events" not in relay.attrib


def test_ws_interruptible_flag_p5_safety_false_vs_normal_true() -> None:
    async def _run() -> None:
        ws = _AsyncMockWebSocket()
        double = OfflineOpenAIDouble(
            scripted_replies=(
                "Verify the disconnect is locked out and check the nameplate before testing "
                "motor winding insulation resistance with a calibrated megger.",
            )
        )
        gw = ConversationRelayGateway(
            llm_provider=double,
            keepalive_interval_s=0.0,
            active_call_registry=set(),
        )
        task = asyncio.create_task(gw.handle_websocket(ws))
        await ws.push({"type": "setup", "callSid": "CA-INT-1", "job_id": "job-int-1"})
        await ws.push({"type": "prompt", "voicePrompt": "ABB ACS150 showing F0001"})
        for _ in range(50):
            if any(f.get("last") is True for f in ws.sent_frames):
                break
            await asyncio.sleep(0.01)

        normal_frames = list(ws.sent_frames)
        assert normal_frames
        assert all(f["interruptible"] is True for f in normal_frames)
        assert "".join(f["token"] for f in normal_frames).startswith("Verify the disconnect")

        # Now trigger a P5 safety warning -> interruptible MUST be False
        before_count = len(ws.sent_frames)
        await ws.push(
            {"type": "prompt", "voicePrompt": "Can I bypass the safety interlock while energized?"}
        )
        for _ in range(50):
            if any(f.get("last") is True for f in ws.sent_frames[before_count:]):
                break
            await asyncio.sleep(0.01)

        safety_frames = ws.sent_frames[before_count:]
        assert safety_frames
        assert all(f["interruptible"] is False for f in safety_frames)

        await ws.disconnect()
        await task

    asyncio.run(_run())


def test_async_interrupt_cancels_in_flight_slow_llm_turn() -> None:
    async def _run() -> None:
        ws = _AsyncMockWebSocket()
        slow_llm = _SlowLLMProvider(delay_s=0.45, reply="STALE_SLOW_LLM_SHOULD_NOT_SPEAK")
        gw = ConversationRelayGateway(
            llm_provider=slow_llm,
            keepalive_interval_s=0.0,
            active_call_registry=set(),
        )
        task = asyncio.create_task(gw.handle_websocket(ws))
        await ws.push({"type": "setup", "callSid": "CA-BARGE-1", "job_id": "job-barge-1"})
        await ws.push({"type": "prompt", "voicePrompt": "Check ABB ACS150 F0001"})

        # Give the worker thread a moment to enter complete_turn
        for _ in range(40):
            if slow_llm.calls:
                break
            await asyncio.sleep(0.01)
        assert len(slow_llm.calls) == 1

        # Send interrupt while slow LLM is still sleeping -> must cancel immediately
        t0 = time.monotonic()
        await ws.push(
            {
                "type": "interrupt",
                "utteranceUntilInterrupt": "Checking",
                "tokensPlayed": 2,
            }
        )
        for _ in range(40):
            if gw.state.barge_in_count == 1:
                break
            await asyncio.sleep(0.005)
        elapsed = time.monotonic() - t0
        assert gw.state.barge_in_count == 1
        assert elapsed < 0.2

        # Wait past the slow LLM's delay and confirm ZERO stale tokens were emitted
        await asyncio.sleep(0.5)
        assert not any(
            "STALE_SLOW_LLM_SHOULD_NOT_SPEAK" in f.get("token", "") for f in ws.sent_frames
        )

        await ws.disconnect()
        await task

    asyncio.run(_run())


def test_ws_call_sid_mismatch_closes_with_4403() -> None:
    async def _run() -> None:
        ws = _AsyncMockWebSocket()
        gw = ConversationRelayGateway(
            llm_provider=OfflineOpenAIDouble(),
            keepalive_interval_s=0.0,
            active_call_registry=set(),
        )
        gw.state.call_sid = "CA-TOKEN-EXPECTED"
        task = asyncio.create_task(gw.handle_websocket(ws))
        await ws.push({"type": "setup", "callSid": "CA-WRONG-SPOOFED"})
        await task
        assert ws.closed_code == 4403
        assert ws.closed_reason == "call_sid_mismatch"

    asyncio.run(_run())


def test_ws_duplicate_call_sid_rejected_with_4409_and_released_on_disconnect() -> None:
    async def _run() -> None:
        registry: set[str] = set()
        ws1 = _AsyncMockWebSocket()
        ws2 = _AsyncMockWebSocket()
        gw1 = ConversationRelayGateway(
            llm_provider=OfflineOpenAIDouble(),
            keepalive_interval_s=0.0,
            active_call_registry=registry,
        )
        gw2 = ConversationRelayGateway(
            llm_provider=OfflineOpenAIDouble(),
            keepalive_interval_s=0.0,
            active_call_registry=registry,
        )
        gw1.state.call_sid = "CA-SINGLE-1"
        gw2.state.call_sid = "CA-SINGLE-1"

        task1 = asyncio.create_task(gw1.handle_websocket(ws1))
        await ws1.push({"type": "setup", "callSid": "CA-SINGLE-1", "job_id": "job-dup-1"})
        for _ in range(30):
            if gw1.state.connected:
                break
            await asyncio.sleep(0.005)
        assert gw1.state.connected

        # Second socket for same call_sid must close immediately with 4409
        task2 = asyncio.create_task(gw2.handle_websocket(ws2))
        await task2
        assert ws2.closed_code == 4409
        assert ws2.closed_reason == "duplicate_call_sid"
        assert "CA-SINGLE-1" in registry

        # Disconnecting socket 1 releases exclusivity so a reconnect succeeds
        await ws1.disconnect()
        await task1
        assert "CA-SINGLE-1" not in registry

    asyncio.run(_run())


def test_ws_configurable_keepalive_ping() -> None:
    assert DEFAULT_KEEPALIVE_INTERVAL_S == 20.0

    async def _run() -> None:
        ws = _AsyncMockWebSocket()
        gw = ConversationRelayGateway(
            llm_provider=OfflineOpenAIDouble(),
            keepalive_interval_s=0.02,
            active_call_registry=set(),
        )
        task = asyncio.create_task(gw.handle_websocket(ws))
        await ws.push({"type": "setup", "callSid": "CA-PING-1", "job_id": "job-ping-1"})
        await asyncio.sleep(0.07)
        await ws.disconnect()
        await task
        assert gw.state.keepalive_pings_sent >= 2
        assert ws.ping_count >= 2

    asyncio.run(_run())


def test_spoken_demo_commands_pair_passdown_and_callback() -> None:
    conn = init_db(":memory:")
    try:
        llm = OfflineOpenAIDouble(scripted_replies=("LLM_SHOULD_NOT_BE_CALLED_FOR_COMMANDS",))
        gw = ConversationRelayGateway(llm_provider=llm, db_conn=conn)
        gw.handle_event(
            {
                "type": "setup",
                "callSid": "CA-DEMO-1",
                "customParameters": {"job_id": "job-demo-1", "plant_did": "+15550123"},
            }
        )
        assert gw.controller is not None

        # 1. "Put the guide on my phone" -> mints 6-digit owner pair code, spoken digit-by-digit
        r_pair = gw.handle_event({"type": "prompt", "voicePrompt": "Put the guide on my phone"})
        assert r_pair["status"] == "command_handled"
        assert r_pair["command"] == "pair_phone"
        pair_code = r_pair["code"]
        assert re.fullmatch(r"\d{6}", pair_code)
        spaced_pair = " ".join(pair_code)
        assert spaced_pair in r_pair["reply_text"]
        assert len(llm.recorded_requests) == 0

        # Confirm the minted code is persisted in SQLite auth_credentials
        row = conn.execute(
            "SELECT purpose, status FROM auth_credentials "
            "WHERE job_id = ? AND purpose = 'owner_pair'",
            ("job-demo-1",),
        ).fetchone()
        assert row is not None
        assert row["status"] == "active"

        # 2. "Give me a callback code" -> mints 6-digit recovery code, spoken digit-by-digit
        r_cb = gw.handle_event({"type": "prompt", "voicePrompt": "Give me a callback code"})
        assert r_cb["status"] == "command_handled"
        assert r_cb["command"] == "callback_code"
        cb_code = r_cb["code"]
        assert re.fullmatch(r"\d{6}", cb_code)
        spaced_cb = " ".join(cb_code)
        assert spaced_cb in r_cb["reply_text"]
        assert len(llm.recorded_requests) == 0

        row_cb = conn.execute(
            "SELECT purpose, status FROM auth_credentials "
            "WHERE job_id = ? AND purpose = 'callback_recovery'",
            ("job-demo-1",),
        ).fetchone()
        assert row_cb is not None
        assert row_cb["status"] == "active"

        # 3. Record observation + Tier 3 safety hold, then "Read back my passdown"
        gw.controller.reporting.record_private_edit(
            "job-demo-1",
            "ABB ACS150 upstream disconnect locked out and tagged out.",
        )
        gw.handle_event(
            {"type": "prompt", "voicePrompt": "Can I bypass the safety interlock while energized?"}
        )
        assert gw.state.safety_tier == SafetyTier.HAZARD_ISOLATION_REQUIRED

        r_pass = gw.handle_event({"type": "prompt", "voicePrompt": "Read back my passdown"})
        assert r_pass["status"] == "command_handled"
        assert r_pass["command"] == "passdown_readback"
        assert "Safety hold is active" in r_pass["reply_text"]
        assert "Restart is not authorized" in r_pass["reply_text"]
        assert "locked out and tagged out" in r_pass["reply_text"]
        assert len(llm.recorded_requests) == 0

        # Also test "read my summary" under locked Tier 4 terminal hold -> terminal framing
        gw.handle_event({"type": "prompt", "voicePrompt": "Smoke coming from the drive!"})
        assert gw.state.safety_tier == SafetyTier.HAZARD_TERMINAL
        r_term = gw.handle_event({"type": "prompt", "voicePrompt": "Read my summary"})
        assert r_term["status"] == "safety_terminal_hold"
        assert r_term["decision"].priority == 5
        last_frames = [
            f
            for f in gw.sender_gate.emitted_frames
            if f.get("utterance_id") == r_term["decision"].utterance_id
        ]
        spoken_term = "".join(f["token"] for f in last_frames)
        assert "TERMINAL SAFETY HOLD ACTIVE" in spoken_term
        assert gw._format_ws_text_frame(last_frames[0])["interruptible"] is False
        assert len(llm.recorded_requests) == 0
    finally:
        conn.close()
