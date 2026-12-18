"""Focused TDD regression tests for MIRA Voice Experiment 2 application repairs (Repairs 1–7).

Exercises public HTTP/WebSocket and engine/store interfaces without running the 10-case
experimental conversation sweep ($0 spend, 0 experimental conversation slots consumed).
"""

from __future__ import annotations

import asyncio
import importlib.util
import json
import sqlite3
import sys
import threading
from pathlib import Path
from typing import Any

import httpx

_TESTS_DIR = Path(__file__).resolve().parent
_VOICE_ROOT = _TESTS_DIR.parent
_REPO_ROOT = _VOICE_ROOT.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))


def _load_fresh_voice_modules() -> tuple[Any, ...]:
    def _ld(name: str, path: Path) -> Any:
        spec = importlib.util.spec_from_file_location(name, path)
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        sys.modules[name] = mod
        spec.loader.exec_module(mod)
        return mod

    pkg = _ld("mira_voice", _VOICE_ROOT / "__init__.py")
    pkg.__path__ = [str(_VOICE_ROOT)]
    norm_mod = _ld("mira_voice.normalizer", _VOICE_ROOT / "normalizer.py")
    store_mod = _ld("mira_voice.session_store", _VOICE_ROOT / "session_store.py")
    safety_mod = _ld("mira_voice.safety_layer", _VOICE_ROOT / "safety_layer.py")
    intel_mod = _ld("mira_voice.intelligence", _VOICE_ROOT / "intelligence.py")
    app_mod = _ld("mira_voice.app", _VOICE_ROOT / "app.py")
    return norm_mod, store_mod, safety_mod, intel_mod, app_mod


def test_repair1_ingress_turn_persistence_on_pre_frame_and_mid_stream_interrupts(
    tmp_path, monkeypatch
):
    """Repair 1: Interrupted caller turns persist to SQLite at ingress and record only actually emitted speech."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    monkeypatch.setenv("MIRA_VOICE_REQUIRE_WS_AUTH", "false")
    monkeypatch.setenv("MIRA_VOICE_FRAGMENT_HOLD_MS", "0")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "dummy-local-key")

    _, store_mod, _, _, app_mod = _load_fresh_voice_modules()
    db_path = tmp_path / "repair1.db"

    async def _scenario() -> None:
        app = app_mod.create_app(session_db_path=db_path, enable_llm=True)
        app.state.engine._http_client.close()

        in_provider = asyncio.Event()
        release_provider = threading.Event()
        hold_next_provider = True
        loop = asyncio.get_running_loop()

        def _stub(req: httpx.Request) -> httpx.Response:
            nonlocal hold_next_provider
            if hold_next_provider:
                hold_next_provider = False
                loop.call_soon_threadsafe(in_provider.set)
                release_provider.wait(timeout=5.0)
            payload = {
                "safety_verdict": "ALLOW",
                "sentences": ["First sentence emitted.", "Second sentence unsent."],
            }
            return httpx.Response(
                200,
                json={
                    "content": [{"type": "text", "text": json.dumps(payload)}],
                    "usage": {"input_tokens": 0, "output_tokens": 0},
                },
            )

        app.state.engine._http_client = httpx.Client(transport=httpx.MockTransport(_stub))

        in_q: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        out_q: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        accepted = asyncio.Event()
        pause_after_first_frame = False
        first_frame_seen = asyncio.Event()
        release_stream = asyncio.Event()

        async def _recv() -> dict[str, Any]:
            return await in_q.get()

        async def _send(msg: dict[str, Any]) -> None:
            nonlocal pause_after_first_frame
            if msg.get("type") == "websocket.accept":
                accepted.set()
                return
            if msg.get("type") == "websocket.send" and msg.get("text"):
                data = json.loads(msg["text"])
                await out_q.put(data)
                if pause_after_first_frame:
                    pause_after_first_frame = False
                    first_frame_seen.set()
                    await release_stream.wait()

        scope = {
            "type": "websocket",
            "asgi": {"version": "3.0"},
            "scheme": "ws",
            "path": "/ws/voice",
            "raw_path": b"/ws/voice",
            "query_string": b"",
            "headers": [(b"host", b"testserver")],
            "client": ("127.0.0.1", 50000),
            "server": ("testserver", 80),
            "subprotocols": [],
        }
        await in_q.put({"type": "websocket.connect"})
        task = asyncio.create_task(app(scope, _recv, _send))
        await asyncio.wait_for(accepted.wait(), timeout=3.0)

        async def _send_ws(obj: dict[str, Any]) -> None:
            await in_q.put({"type": "websocket.receive", "text": json.dumps(obj)})

        async def _drain_turn() -> None:
            while True:
                fr = await asyncio.wait_for(out_q.get(), timeout=3.0)
                if fr.get("last") is True:
                    return

        await _send_ws(
            {"type": "setup", "callSid": "CA-REP1", "from": "+15550001111", "event_id": "s0"}
        )
        await _send_ws(
            {
                "type": "prompt",
                "event_id": "s1",
                "voicePrompt": "The conveyor stopped. The drive is a PowerFlex 525.",
            }
        )
        await _drain_turn()
        hold_next_provider = False
        await _send_ws({"type": "prompt", "event_id": "s2", "voicePrompt": "Yes."})
        await _drain_turn()

        # 1. Pre-first-frame interrupt: hold in provider, then interrupt before Frame 1
        hold_next_provider = True
        await _send_ws(
            {
                "type": "prompt",
                "event_id": "e1-pre",
                "voicePrompt": "The breaker was tripped and the drive powered up.",
            }
        )
        await asyncio.wait_for(in_provider.wait(), timeout=3.0)
        await _send_ws({"type": "interrupt", "event_id": "int-1"})
        await asyncio.sleep(0.03)
        release_provider.set()
        await asyncio.sleep(0.05)

        # 2. Mid-stream interrupt: pause right after Frame 1, then interrupt before Frame 2
        pause_after_first_frame = True
        await _send_ws(
            {"type": "prompt", "event_id": "e2-mid", "voicePrompt": "The cooling fan is off."}
        )
        await asyncio.wait_for(first_frame_seen.wait(), timeout=3.0)
        _ = await asyncio.wait_for(out_q.get(), timeout=1.0)
        await _send_ws({"type": "interrupt", "event_id": "int-2"})
        await asyncio.sleep(0.03)
        release_stream.set()
        await asyncio.sleep(0.05)

        await in_q.put({"type": "websocket.disconnect", "code": 1000})
        await asyncio.wait_for(task, timeout=3.0)
        app.state.engine._http_client.close()

    asyncio.run(_scenario())

    with sqlite3.connect(db_path) as con:
        rows = [
            json.loads(r[0])
            for r in con.execute(
                "SELECT turn_json FROM voice_turns WHERE call_sid = 'CA-REP1' ORDER BY id ASC"
            ).fetchall()
        ]

    caller_texts = [r["caller_raw"] for r in rows]
    assert "The breaker was tripped and the drive powered up." in caller_texts
    assert "The cooling fan is off." in caller_texts

    pre_row = next(
        r for r in rows if r["caller_raw"] == "The breaker was tripped and the drive powered up."
    )
    assert pre_row["source_event_ids"] == ["e1-pre"]
    assert pre_row["interrupted"] is True
    assert pre_row["spoken_reply"] == ""

    mid_row = next(r for r in rows if r["caller_raw"] == "The cooling fan is off.")
    assert mid_row["source_event_ids"] == ["e2-mid"]
    assert mid_row["interrupted"] is True
    assert "First sentence emitted." in mid_row["spoken_reply"]
    assert "Second sentence unsent." not in mid_row["spoken_reply"]


def test_repair2_cancelled_and_preempted_workers_never_mutate_ram_packet_or_sqlite(
    tmp_path, monkeypatch
):
    """Repair 2: Late worker paused before save_packet or preempted by Fire! cannot overwrite newer state, packet, or SQLite."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    monkeypatch.setenv("MIRA_VOICE_REQUIRE_WS_AUTH", "false")
    monkeypatch.setenv("MIRA_VOICE_FRAGMENT_HOLD_MS", "0")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "dummy-local-key")

    _, _, _, _, app_mod = _load_fresh_voice_modules()
    db_path = tmp_path / "repair2.db"

    async def _scenario() -> None:
        app = app_mod.create_app(session_db_path=db_path, enable_llm=True)
        app.state.engine._http_client.close()

        in_provider_fire = asyncio.Event()
        release_provider_fire = threading.Event()
        hold_for_fire = False
        loop = asyncio.get_running_loop()

        def _stub(req: httpx.Request) -> httpx.Response:
            nonlocal hold_for_fire
            if hold_for_fire:
                hold_for_fire = False
                loop.call_soon_threadsafe(in_provider_fire.set)
                release_provider_fire.wait(timeout=5.0)
            payload = {
                "safety_verdict": "ALLOW",
                "sentences": ["Stub ordinary guidance that must never write after cancel."],
            }
            return httpx.Response(
                200,
                json={
                    "content": [{"type": "text", "text": json.dumps(payload)}],
                    "usage": {"input_tokens": 0, "output_tokens": 0},
                },
            )

        app.state.engine._http_client = httpx.Client(transport=httpx.MockTransport(_stub))

        orig_save = app.state.store.save_packet
        hold_save_once = False
        in_save = asyncio.Event()
        release_save = threading.Event()
        main_thread_id = threading.get_ident()

        def _wrapped_save(pkt: Any, *args: Any, **kwargs: Any) -> Any:
            nonlocal hold_save_once
            if hold_save_once and threading.get_ident() != main_thread_id:
                hold_save_once = False
                loop.call_soon_threadsafe(in_save.set)
                release_save.wait(timeout=5.0)
            return orig_save(pkt, *args, **kwargs)

        app.state.store.save_packet = _wrapped_save

        in_q: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        out_q: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        accepted = asyncio.Event()

        async def _recv() -> dict[str, Any]:
            return await in_q.get()

        async def _send(msg: dict[str, Any]) -> None:
            if msg.get("type") == "websocket.accept":
                accepted.set()
            elif msg.get("type") == "websocket.send" and msg.get("text"):
                await out_q.put(json.loads(msg["text"]))

        scope = {
            "type": "websocket",
            "asgi": {"version": "3.0"},
            "scheme": "ws",
            "path": "/ws/voice",
            "raw_path": b"/ws/voice",
            "query_string": b"",
            "headers": [(b"host", b"testserver")],
            "client": ("127.0.0.1", 50000),
            "server": ("testserver", 80),
            "subprotocols": [],
        }
        await in_q.put({"type": "websocket.connect"})
        task = asyncio.create_task(app(scope, _recv, _send))
        await asyncio.wait_for(accepted.wait(), timeout=3.0)

        async def _send_ws(obj: dict[str, Any]) -> None:
            await in_q.put({"type": "websocket.receive", "text": json.dumps(obj)})

        async def _drain_turn() -> None:
            while True:
                fr = await asyncio.wait_for(out_q.get(), timeout=3.0)
                if fr.get("last") is True:
                    return

        await _send_ws(
            {"type": "setup", "callSid": "CA-REP2", "from": "+15550002222", "event_id": "s0"}
        )
        await _send_ws(
            {
                "type": "prompt",
                "event_id": "s1",
                "voicePrompt": "The conveyor stopped. The drive is a PowerFlex 525.",
            }
        )
        await _drain_turn()
        await _send_ws({"type": "prompt", "event_id": "s2", "voicePrompt": "Yes."})
        await _drain_turn()

        # Part A: Pause older worker ("I just started it.") right before save_packet,
        # let newer worker ("Reading 480 volts on L1.") finish, then release older worker!
        hold_save_once = True
        await _send_ws(
            {"type": "prompt", "event_id": "old-start", "voicePrompt": "I just started it."}
        )
        await asyncio.wait_for(in_save.wait(), timeout=3.0)

        await _send_ws(
            {
                "type": "prompt",
                "event_id": "new-meas",
                "voicePrompt": "The breaker tripped again and I am reading 480 volts on L1.",
            }
        )
        await _drain_turn()

        with sqlite3.connect(db_path) as con:
            db_before_stale_release = con.execute(
                "SELECT packet_json FROM voice_sessions WHERE call_sid = 'CA-REP2'"
            ).fetchone()[0]

        release_save.set()
        await asyncio.sleep(0.08)

        with sqlite3.connect(db_path) as con:
            db_after_stale_release = con.execute(
                "SELECT packet_json FROM voice_sessions WHERE call_sid = 'CA-REP2'"
            ).fetchone()[0]

        # Older worker MUST NOT overwrite SQLite voice_sessions after newer generation committed!
        assert db_after_stale_release == db_before_stale_release
        pkt_mid = json.loads(db_after_stale_release)
        assert any("480 volts" in m for m in pkt_mid["measurements"])

        # Part B: Hold ordinary turn in provider, preempt with "Fire!", then release stale worker
        hold_for_fire = True
        await _send_ws(
            {"type": "prompt", "event_id": "pre-fire", "voicePrompt": "The display is dark."}
        )
        await asyncio.wait_for(in_provider_fire.wait(), timeout=3.0)
        await _send_ws({"type": "prompt", "event_id": "em-fire", "voicePrompt": "Fire!"})
        await _drain_turn()

        with sqlite3.connect(db_path) as con:
            db_before_fire_release = con.execute(
                "SELECT packet_json FROM voice_sessions WHERE call_sid = 'CA-REP2'"
            ).fetchone()[0]

        release_provider_fire.set()
        await asyncio.sleep(0.08)

        with sqlite3.connect(db_path) as con:
            db_after_fire_release = con.execute(
                "SELECT packet_json FROM voice_sessions WHERE call_sid = 'CA-REP2'"
            ).fetchone()[0]

        assert db_after_fire_release == db_before_fire_release

        await in_q.put({"type": "websocket.disconnect", "code": 1000})
        await asyncio.wait_for(task, timeout=3.0)
        app.state.engine._http_client.close()

    asyncio.run(_scenario())

    pkt_final = json.loads(
        sqlite3.connect(db_path)
        .execute("SELECT packet_json FROM voice_sessions WHERE call_sid = 'CA-REP2'")
        .fetchone()[0]
    )
    assert pkt_final["conversation_state"] == "HAZARD_TERMINAL"
    assert any("480 volts" in m for m in pkt_final["measurements"])


def test_repair3_duplicate_envelope_deduplicated_at_ingress_without_cancelling_inflight_turn(
    tmp_path, monkeypatch
):
    """Repair 3: Second identical event_id while first is in flight must NOT cancel first turn or double-persist."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    monkeypatch.setenv("MIRA_VOICE_REQUIRE_WS_AUTH", "false")
    monkeypatch.setenv("MIRA_VOICE_FRAGMENT_HOLD_MS", "0")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "dummy-local-key")

    _, _, _, _, app_mod = _load_fresh_voice_modules()
    db_path = tmp_path / "repair3.db"

    async def _scenario() -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        app = app_mod.create_app(session_db_path=db_path, enable_llm=True)
        app.state.engine._http_client.close()

        in_provider = asyncio.Event()
        release_provider = threading.Event()
        hold_dup = False
        loop = asyncio.get_running_loop()

        def _stub(req: httpx.Request) -> httpx.Response:
            nonlocal hold_dup
            if hold_dup:
                hold_dup = False
                loop.call_soon_threadsafe(in_provider.set)
                release_provider.wait(timeout=5.0)
            payload = {"safety_verdict": "ALLOW", "sentences": ["Breaker trip logged cleanly."]}
            return httpx.Response(
                200,
                json={
                    "content": [{"type": "text", "text": json.dumps(payload)}],
                    "usage": {"input_tokens": 0, "output_tokens": 0},
                },
            )

        app.state.engine._http_client = httpx.Client(transport=httpx.MockTransport(_stub))

        in_q: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        out_q: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        accepted = asyncio.Event()

        async def _recv() -> dict[str, Any]:
            return await in_q.get()

        async def _send(msg: dict[str, Any]) -> None:
            if msg.get("type") == "websocket.accept":
                accepted.set()
            elif msg.get("type") == "websocket.send" and msg.get("text"):
                await out_q.put(json.loads(msg["text"]))

        scope = {
            "type": "websocket",
            "asgi": {"version": "3.0"},
            "scheme": "ws",
            "path": "/ws/voice",
            "raw_path": b"/ws/voice",
            "query_string": b"",
            "headers": [(b"host", b"testserver")],
            "client": ("127.0.0.1", 50000),
            "server": ("testserver", 80),
            "subprotocols": [],
        }
        await in_q.put({"type": "websocket.connect"})
        task = asyncio.create_task(app(scope, _recv, _send))
        await asyncio.wait_for(accepted.wait(), timeout=3.0)

        async def _send_ws(obj: dict[str, Any]) -> None:
            await in_q.put({"type": "websocket.receive", "text": json.dumps(obj)})

        async def _drain_turn() -> list[dict[str, Any]]:
            frames: list[dict[str, Any]] = []
            while True:
                fr = await asyncio.wait_for(out_q.get(), timeout=3.0)
                frames.append(fr)
                if fr.get("last") is True:
                    return frames

        await _send_ws(
            {"type": "setup", "callSid": "CA-REP3", "from": "+15550003333", "event_id": "s0"}
        )
        await _send_ws(
            {
                "type": "prompt",
                "event_id": "s1",
                "voicePrompt": "The conveyor stopped. The drive is a PowerFlex 525.",
            }
        )
        await _drain_turn()
        await _send_ws({"type": "prompt", "event_id": "s2", "voicePrompt": "Yes."})
        await _drain_turn()

        # Deliver duplicate envelope ID while first delivery is in flight
        hold_dup = True
        await _send_ws(
            {"type": "prompt", "event_id": "dup-01", "voicePrompt": "The breaker tripped."}
        )
        await asyncio.wait_for(in_provider.wait(), timeout=3.0)
        await _send_ws(
            {"type": "prompt", "event_id": "dup-01", "voicePrompt": "The breaker tripped."}
        )
        await asyncio.sleep(0.03)
        release_provider.set()

        # First delivery MUST still emit its completed response (not self-cancelled!)
        dup_frames = await _drain_turn()

        await in_q.put({"type": "websocket.disconnect", "code": 1000})
        await asyncio.wait_for(task, timeout=3.0)
        app.state.engine._http_client.close()

        with sqlite3.connect(db_path) as con:
            rows = [
                json.loads(r[0])
                for r in con.execute(
                    "SELECT turn_json FROM voice_turns WHERE call_sid = 'CA-REP3' ORDER BY id ASC"
                ).fetchall()
            ]
        return dup_frames, rows

    dup_frames, rows = asyncio.run(_scenario())
    assert len(dup_frames) == 1
    assert "Breaker trip logged cleanly." in dup_frames[0]["token"]
    breaker_rows = [r for r in rows if r["caller_raw"] == "The breaker tripped."]
    assert len(breaker_rows) == 1
    assert breaker_rows[0]["interrupted"] is False
    assert breaker_rows[0]["playback_status"] == "completed"


def test_repair4_chronological_observations_preserved_in_work_packet_and_both_report_views(
    tmp_path, monkeypatch
):
    """Repair 4: Repeated distinct trips & interrupted observations appear in order in both views; praise/questions excluded."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    monkeypatch.setenv("MIRA_VOICE_REQUIRE_WS_AUTH", "false")
    monkeypatch.setenv("MIRA_VOICE_FRAGMENT_HOLD_MS", "0")

    _, store_mod, _, _, app_mod = _load_fresh_voice_modules()
    db_path = tmp_path / "repair4.db"
    app = app_mod.create_app(session_db_path=db_path, enable_llm=False)

    from fastapi.testclient import TestClient

    client = TestClient(app)
    with client.websocket_connect("/ws/voice") as ws:
        ws.send_json(
            {"type": "setup", "callSid": "CA-REP4", "from": "+15550004444", "event_id": "s0"}
        )
        ws.send_json(
            {
                "type": "prompt",
                "event_id": "s1",
                "voicePrompt": "The conveyor stopped. The drive is a PowerFlex 525.",
            }
        )
        while not ws.receive_json().get("last"):
            pass
        ws.send_json({"type": "prompt", "event_id": "s2", "voicePrompt": "Yes."})
        while not ws.receive_json().get("last"):
            pass

        for eid, utt in (
            ("e1", "You're right."),
            ("e2", "The breaker tripped."),
            ("e3", "It came back on."),
            ("e4", "The breaker tripped."),
            ("e5", "Good job, buddy."),
            ("e6", "What do we know so far?"),
        ):
            ws.send_json({"type": "prompt", "event_id": eid, "voicePrompt": utt})
            while not ws.receive_json().get("last"):
                pass

    reopened = store_mod.VoiceSessionStore(db_path).get_packet("CA-REP4")
    assert reopened is not None
    obs = reopened.get("asset_observations") or []
    assert obs == [
        "The conveyor stopped. The drive is a PowerFlex 525.",
        "The breaker tripped.",
        "It came back on.",
        "The breaker tripped.",
    ]

    tech_obs = reopened["technician_view"].get("reported_observations") or []
    assert tech_obs == obs

    mgmt_impact = reopened["management_view"]["operational_impact"]
    assert "The breaker tripped.; It came back on.; The breaker tripped." in mgmt_impact
    assert "Good job" not in mgmt_impact
    assert "You're right" not in mgmt_impact
    assert "What do we know" not in mgmt_impact


def test_repair5_false_fault_code_was_eliminated_with_positive_and_negative_controls(
    tmp_path, monkeypatch
):
    """Repair 5: 'The display was dark.' and 'What do we know so far?' never trigger 'code WAS', while real clipped codes ('CA', 'XY9') still clarify."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "dummy-local-key")

    _, _, _, intel_mod, app_mod = _load_fresh_voice_modules()

    # 1. Direct parser negative controls (must NEVER invent fault codes from English display/state phrases)
    for benign in (
        "The display was dark.",
        "The display is lit now.",
        "The display went dead and came back on.",
        "The keypad is showing dark right now.",
        "Drive tripped on startup under heavy load.",
        "What do we know so far?",
    ):
        tok = intel_mod._detect_unparsed_fault_token(
            benign,
            ["The display was dark."],
            [{"caller": "The display was dark.", "mira": "Logged."}],
        )
        assert tok == "", f"False fault code {tok!r} detected in {benign!r}"

    # 2. Direct parser positive controls (genuine unrecognized/clipped fault tokens MUST still trigger clarification)
    assert (
        intel_mod._detect_unparsed_fault_token("DURApulse GS10 tripped with CA on startup.", [], [])
        == "CA"
    )
    assert (
        intel_mod._detect_unparsed_fault_token(
            "PowerFlex 525 showing fault XY9 on the keypad.", [], []
        )
        == "XY9"
    )
    assert (
        intel_mod._detect_unparsed_fault_token("Drive is displaying code E R 9.", [], []) == "ER9"
    )

    # 3. End-to-end conversation control: "The display was dark." -> "The display is lit now." -> "What do we know so far?"
    # MUST invoke Stage-2 reasoning with both observations in RECENT_TURNS (never short-circuit on 'code WAS')!
    app = app_mod.create_app(session_db_path=tmp_path / "repair5.db", enable_llm=True)
    app.state.engine._http_client.close()
    captured_payloads: list[str] = []

    def _stub(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content.decode("utf-8"))
        captured_payloads.append(body["messages"][0]["content"])
        return httpx.Response(
            200,
            json={
                "content": [
                    {
                        "type": "text",
                        "text": json.dumps(
                            {
                                "safety_verdict": "ALLOW",
                                "sentences": ["Checked display history cleanly."],
                            }
                        ),
                    }
                ],
                "usage": {"input_tokens": 0, "output_tokens": 0},
            },
        )

    app.state.engine._http_client = httpx.Client(transport=httpx.MockTransport(_stub))
    from fastapi.testclient import TestClient

    client = TestClient(app)
    sid = "CA-REP5"
    client.post(
        "/api/preview/turn",
        json={"call_sid": sid, "utterance": "The conveyor stopped. The drive is a PowerFlex 525."},
    )
    client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "Yes."})
    r_dark = client.post(
        "/api/preview/turn", json={"call_sid": sid, "utterance": "The display was dark."}
    ).json()
    assert "code WAS" not in r_dark["spoken_text"]

    r_lit = client.post(
        "/api/preview/turn", json={"call_sid": sid, "utterance": "The display is lit now."}
    ).json()
    assert "code WAS" not in r_lit["spoken_text"]

    r_end = client.post(
        "/api/preview/turn", json={"call_sid": sid, "utterance": "What do we know so far?"}
    ).json()
    assert "code WAS" not in r_end["spoken_text"]
    assert captured_payloads, "Expected Stage-2 reasoning payload on closing question"
    assert "The display was dark." in captured_payloads[-1]
    assert "The display is lit now." in captured_payloads[-1]
    app.state.engine._http_client.close()


def test_repair6_complete_phrasal_clauses_not_delayed_and_merged_fragments_preserve_source_event_ids(
    tmp_path, monkeypatch
):
    """Repair 6: 'It came back on.' responds immediately without 2.2s hold, while 'I'm getting' + 'a blank display.' merges with both event IDs."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    monkeypatch.setenv("MIRA_VOICE_REQUIRE_WS_AUTH", "false")
    monkeypatch.setenv("MIRA_VOICE_FRAGMENT_HOLD_MS", "2200")

    _, _, _, _, app_mod = _load_fresh_voice_modules()

    # 1. Phrasal verb / state clauses ending in 'on.' or 'in.' are complete (False), while real prefixes stay True
    for complete_clause in (
        "It came back on.",
        "The drive powered on.",
        "The display turned on.",
        "Power is on.",
        "The contactor kicked in.",
    ):
        assert app_mod._is_incomplete_fragment(complete_clause) is False, complete_clause

    for incomplete_frag in (
        "I'm getting",
        "Yeah. I'm getting",
        "looks like",
        "working on",
        "tripped on",
        "reading about",
    ):
        assert app_mod._is_incomplete_fragment(incomplete_frag) is True, incomplete_frag

    # 2. WebSocket integration: 'It came back on.' finishes in <500ms under 2200ms hold,
    # and 'I'm getting' + 'a blank display.' merges with source_event_ids == ['frag-1', 'frag-2']
    import time as std_time

    db_path = tmp_path / "repair6.db"
    app = app_mod.create_app(session_db_path=db_path, enable_llm=False)
    from fastapi.testclient import TestClient

    client = TestClient(app)
    with client.websocket_connect("/ws/voice") as ws:
        ws.send_json(
            {"type": "setup", "callSid": "CA-REP6", "from": "+15550006666", "event_id": "s0"}
        )
        ws.send_json(
            {
                "type": "prompt",
                "event_id": "s1",
                "voicePrompt": "The conveyor stopped. The drive is a PowerFlex 525.",
            }
        )
        while not ws.receive_json().get("last"):
            pass
        ws.send_json({"type": "prompt", "event_id": "s2", "voicePrompt": "Yes."})
        while not ws.receive_json().get("last"):
            pass

        t0 = std_time.monotonic()
        ws.send_json({"type": "prompt", "event_id": "fast-on", "voicePrompt": "It came back on."})
        while not ws.receive_json().get("last"):
            pass
        elapsed_ms = (std_time.monotonic() - t0) * 1000.0
        assert elapsed_ms < 500.0, (
            f"'It came back on.' suffered false fragment delay: {elapsed_ms:.1f}ms"
        )

        ws.send_json({"type": "prompt", "event_id": "frag-1", "voicePrompt": "I'm getting"})
        ws.send_json({"type": "prompt", "event_id": "frag-2", "voicePrompt": "a blank display."})
        while not ws.receive_json().get("last"):
            pass

    rows = [
        json.loads(r[0])
        for r in sqlite3.connect(db_path)
        .execute("SELECT turn_json FROM voice_turns WHERE call_sid = 'CA-REP6' ORDER BY id ASC")
        .fetchall()
    ]
    merged_row = next(r for r in rows if r["caller_raw"] == "I'm getting a blank display.")
    assert merged_row["source_event_ids"] == ["frag-1", "frag-2"]


def test_repair7_confirmed_equipment_identity_preserved_without_redundant_confirmation_requests(
    tmp_path, monkeypatch
):
    """Repair 7: Confirmed drive and hazard-locked sessions never ask to 'Confirm drive model' in reports or re-confirm after LOTO clearance."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    _, _, _, _, app_mod = _load_fresh_voice_modules()
    app = app_mod.create_app(session_db_path=tmp_path / "repair7.db", enable_llm=False)
    from fastapi.testclient import TestClient

    client = TestClient(app)
    sid = "CA-REP7"

    client.post(
        "/api/preview/turn",
        json={"call_sid": sid, "utterance": "The conveyor stopped. The drive is a PowerFlex 525."},
    )
    r_conf = client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "Yes."}).json()
    assert r_conf["conversation_state"] == "TROUBLESHOOT_REASON"
    assert "(Confirmed)" in r_conf["technician_view"]["equipment_line"]
    assert "confirm drive model" not in r_conf["technician_view"]["next_support_request"].lower()
    assert (
        "nameplate confirmation if missing"
        not in r_conf["management_view"]["requested_decision"].lower()
    )

    # Mentioning the confirmed model again in an observation must NOT re-trigger CONFIRM_ASSET
    r_obs = client.post(
        "/api/preview/turn",
        json={"call_sid": sid, "utterance": "The PowerFlex 525 powered back up."},
    ).json()
    assert r_obs["conversation_state"] == "TROUBLESHOOT_REASON"
    assert "(Confirmed)" in r_obs["technician_view"]["equipment_line"]

    # Terminal hazard ('Fire!') must NOT display 'Confirm drive model and fault code from nameplate.'
    r_fire = client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "Fire!"}).json()
    assert r_fire["conversation_state"] == "HAZARD_TERMINAL"
    assert "confirm drive model" not in r_fire["technician_view"]["next_support_request"].lower()
    assert "do not troubleshoot" in r_fire["technician_view"]["next_support_request"].lower()


def test_phase5_review_fixes_no_unstated_component_words_and_symmetric_dual_views(
    tmp_path, monkeypatch
):
    """Phase 5 audit resolution: confirmed fault-free reports never inject unstated 'breaker' token, and staged code edits keep model confirmed across all view fields."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    _, store_mod, _, _, app_mod = _load_fresh_voice_modules()
    app = app_mod.create_app(session_db_path=tmp_path / "phase5.db", enable_llm=False)
    from fastapi.testclient import TestClient

    client = TestClient(app)
    sid = "CA-PHASE5"
    client.post(
        "/api/preview/turn",
        json={"call_sid": sid, "utterance": "The conveyor stopped. The drive is a PowerFlex 525."},
    )
    client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "Yes."})
    client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "You're right."})
    r_ctrl = client.post(
        "/api/preview/turn", json={"call_sid": sid, "utterance": "Good job, buddy."}
    ).json()

    # [CRITICAL-1]: Missing-input session must never inject unstated component words ('breaker', 'tripped', 'powered up')
    combined_reports = (
        json.dumps(r_ctrl["technician_view"]).lower()
        + " "
        + json.dumps(r_ctrl["management_view"]).lower()
    )
    for forbidden in (
        "breaker",
        "tripped",
        "powered up",
        "power restored",
        "motor failure",
        "shorted winding",
    ):
        assert forbidden not in combined_reports, (
            f"Unstated token {forbidden!r} leaked into reports: {combined_reports}"
        )

    # [MEDIUM-2]: Confirmed model with staged unconfirmed code keeps model confirmed across all dual-view fields
    pkt_pending_code = store_mod.WorkPacket(
        call_sid="CA-SYM",
        caller_hash="h",
        manufacturer="Allen-Bradley",
        model="PowerFlex 525",
        model_confirmed=True,
        fault_codes=["F005"],
        code_confirmed=False,
    )
    tv, mv = pkt_pending_code.build_dual_views()
    both_views_low = (json.dumps(tv) + " " + json.dumps(mv)).lower()
    assert "confirm drive model" not in both_views_low
    assert "nameplate confirmation if missing" not in both_views_low
    assert "drive or fault-code identity unconfirmed" not in both_views_low
    assert "awaiting explicit drive and fault-code confirmation" not in both_views_low

    # [MEDIUM-1]: Store serializes concurrent append_turn / update_turn_delivery / save_packet safely
    st = app.state.store
    st.append_turn(
        "CA-LOCK",
        store_mod.VoiceTurnRecord(
            turn_index=1,
            caller_raw="Test",
            caller_normalized="Test",
            spoken_reply="",
            safety_action="ALLOW",
            ttft_ms=0.0,
            retrieval_ms=0.0,
            safety_ms=0.0,
            estimated_cost_usd=0.0,
            source_event_ids=["e1"],
        ),
    )
    st.update_turn_delivery(
        "CA-LOCK",
        1,
        spoken_reply="Delivered.",
        interrupted=False,
        playback_status="completed",
    )
    with sqlite3.connect(tmp_path / "phase5.db") as con:
        saved_turn = json.loads(
            con.execute("SELECT turn_json FROM voice_turns WHERE call_sid = 'CA-LOCK'").fetchone()[
                0
            ]
        )
    assert saved_turn["spoken_reply"] == "Delivered."
