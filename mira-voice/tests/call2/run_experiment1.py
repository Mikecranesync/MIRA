"""Manual Offline Execution Harness for Experiment 1 (Call 2 Interruption & Memory Pilot v1.0).

Implements CALL2_INTERRUPTION_PILOT_SPEC.md (commit 0645418f22cdfe0b34b9f5d64d15ea403dd5e1f8)
against pinned application baseline e3c15a20b3d0dc4645716567477ad38dffd93ead:

- One-use run ID persisted to ~/.config/mira-voice/exp1_run_ledger.json BEFORE dispatch;
  refuses any second launch with a consumed run ID or prior completed/started run.
- Monotonic parent process-group supervisor watchdog (20s/case, 240s overall incl. teardown).
- Strict preflight verification (application SHA match, clean git tree, fixture SHA-256 digest,
  budget limits <=10 cases / <=12 prompts/case / <=24 envelopes/case / <=120 prompts total,
  dummy local auth credentials with MIRA_VOICE_REQUIRE_WS_AUTH=true, MIRA_VOICE_FRAGMENT_HOLD_MS=2200,
  and hard socket-level outbound network block with active self-test).
- Pure in-process ASGI 3.0 WebSocket driver exercising the real /ws/voice handler, FSM,
  cancellation, safety barrier, SQLite WAL persistence, and dual report rendering.
- Offline MockTransport stub at the final Anthropic HTTP provider boundary capturing the
  actual assembled user_payload without supplying expected caller facts.
- Controlled worker barriers and virtual clock for the 34-virtual-second silence case (Case 08).
- Mandatory early-stop enforcement and sanitized evidence generation (< 2 MiB, zero secrets,
  zero recovery codes, zero raw SQLite databases).
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import importlib.util
import json
import os
import platform
import re
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time as _stdlib_time
from pathlib import Path
from typing import Any

import httpx

_CALL2_DIR = Path(__file__).resolve().parent
_VOICE_ROOT = _CALL2_DIR.parent.parent
_REPO_ROOT = _VOICE_ROOT.parent

EXPECTED_APP_BASELINE_SHA = "e3c15a20b3d0dc4645716567477ad38dffd93ead"
EXPECTED_FIXTURES_SHA256 = "09c38f3387bcee4c3435ea1efb8faf8592f89eaadddd1c4b155875beef40aeac"
EXPECTED_CRITERIA_SHA256 = "e87467b439b2c5be2e98078ae3d4b146b2c09218ad300208c4702e42b78c2622"

APP_GUARDED_PATHS = (
    "mira-voice/app.py",
    "mira-voice/intelligence.py",
    "mira-voice/normalizer.py",
    "mira-voice/safety_layer.py",
    "mira-voice/session_store.py",
)

RUN_LEDGER_PATH = Path.home() / ".config" / "mira-voice" / "exp1_run_ledger.json"
EVIDENCE_DIR = _CALL2_DIR / "evidence"


class IsolationBreachError(RuntimeError):
    """Raised immediately on any attempted outbound socket or unexpected provider URL."""


class MandatoryStopError(RuntimeError):
    """Raised on any mandatory early-stop trigger defined in Spec §2."""


class _VirtualTimeProxy:
    """Controlled clock delegating monotonic/perf_counter to stdlib while supporting virtual time() offset."""

    def __init__(self) -> None:
        self.offset: float = 0.0

    def time(self) -> float:
        return _stdlib_time.time() + self.offset

    def reset(self) -> None:
        self.offset = 0.0

    def advance(self, seconds: float) -> None:
        self.offset += float(seconds)

    def __getattr__(self, name: str) -> Any:
        return getattr(_stdlib_time, name)


def _sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _git_output(*args: str) -> str:
    res = subprocess.run(
        ["git", "-C", str(_REPO_ROOT), *args],
        capture_output=True,
        text=True,
        check=True,
    )
    return res.stdout.strip()


def _resolve_local_pack_and_kg() -> tuple[Path, Path]:
    pack_candidates = (
        _REPO_ROOT / ".planning" / "competitive-advantage-v2" / "mira_offline_packs_v2_external.db",
        Path(
            "/Users/charlienode/MIRA/.planning/competitive-advantage-v2/mira_offline_packs_v2_external.db"
        ),
    )
    kg_candidates = (
        _REPO_ROOT / ".planning" / "competitive-advantage-v2" / "mira_deterministic_kg_v1.db",
        Path(
            "/Users/charlienode/MIRA/.planning/competitive-advantage-v2/mira_deterministic_kg_v1.db"
        ),
    )
    pack_p = next((p for p in pack_candidates if p.is_file()), None)
    kg_p = next((p for p in kg_candidates if p.is_file()), None)
    if not pack_p or not kg_p:
        raise RuntimeError("Required local read-only SQLite OEM pack DB or KG DB not found.")
    return pack_p, kg_p


def _read_ledger() -> dict[str, Any]:
    if not RUN_LEDGER_PATH.is_file():
        return {"runs": {}}
    return json.loads(RUN_LEDGER_PATH.read_text(encoding="utf-8"))


def _write_ledger_atomic(data: dict[str, Any]) -> None:
    RUN_LEDGER_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = RUN_LEDGER_PATH.with_suffix(".tmp")
    raw = json.dumps(data, indent=2, sort_keys=True) + "\n"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(raw)
        fh.flush()
        os.fsync(fh.fileno())
    os.chmod(tmp, 0o600)
    os.replace(tmp, RUN_LEDGER_PATH)


def _preflight_verify() -> dict[str, Any]:
    """Verify baseline SHA, clean git tree, fixture digests, budgets, and local DBs before consuming run ID."""
    fixtures_p = _CALL2_DIR / "fixtures.json"
    criteria_p = _CALL2_DIR / "scoring_criteria.json"
    if not fixtures_p.is_file() or not criteria_p.is_file():
        raise RuntimeError("Frozen fixtures.json or scoring_criteria.json missing.")

    fix_sha = _sha256_file(fixtures_p)
    crit_sha = _sha256_file(criteria_p)
    if fix_sha != EXPECTED_FIXTURES_SHA256:
        raise RuntimeError(
            f"fixtures.json SHA-256 mismatch: {fix_sha} != {EXPECTED_FIXTURES_SHA256}"
        )
    if crit_sha != EXPECTED_CRITERIA_SHA256:
        raise RuntimeError(
            f"scoring_criteria.json SHA-256 mismatch: {crit_sha} != {EXPECTED_CRITERIA_SHA256}"
        )

    # Verify application files match e3c15a20b3d0dc4645716567477ad38dffd93ead bit-for-bit
    diff_app = _git_output("diff", EXPECTED_APP_BASELINE_SHA, "--", *APP_GUARDED_PATHS)
    if diff_app:
        raise RuntimeError(f"Application files diverge from baseline {EXPECTED_APP_BASELINE_SHA}.")

    # Verify clean git working tree (fixtures and harness must be committed before execution)
    dirty = _git_output("status", "--porcelain")
    if dirty:
        raise RuntimeError(
            f"Git working tree must be clean before execution; uncommitted files:\n{dirty}"
        )

    harness_sha = _git_output("rev-parse", "HEAD")
    fixtures = json.loads(fixtures_p.read_text(encoding="utf-8"))
    limits = fixtures["limits"]
    cases = fixtures["cases"]
    if len(cases) != int(limits["max_cases"]):
        raise RuntimeError(f"Expected {limits['max_cases']} cases, found {len(cases)}.")

    total_prompts = 0
    for c in cases:
        # Common setup has 1 setup envelope + 2 prompt envelopes; optional closing has 1 prompt envelope
        c_prompts = 2 + (1 if c.get("include_closing_question", True) else 0)
        c_envs = 3 + (1 if c.get("include_closing_question", True) else 0)
        for st in c["steps"]:
            if st["step_type"] == "prompt":
                c_prompts += 1
                c_envs += 1
            elif st["step_type"] in ("interrupt", "dtmf"):
                c_envs += 1
        if c_prompts > int(limits["max_caller_prompts_per_case"]):
            raise RuntimeError(f"Case {c['case_id']} exceeds prompt cap: {c_prompts}")
        if c_envs > int(limits["max_inbound_envelopes_per_case"]):
            raise RuntimeError(f"Case {c['case_id']} exceeds envelope cap: {c_envs}")
        total_prompts += c_prompts

    if total_prompts > int(limits["max_total_caller_prompts"]):
        raise RuntimeError(
            f"Total prompts {total_prompts} exceeds cap {limits['max_total_caller_prompts']}"
        )

    pack_p, kg_p = _resolve_local_pack_and_kg()
    return {
        "application_baseline_sha": EXPECTED_APP_BASELINE_SHA,
        "harness_commit_sha": harness_sha,
        "fixtures_sha256": fix_sha,
        "scoring_criteria_sha256": crit_sha,
        "scheduled_cases": len(cases),
        "scheduled_total_prompts": total_prompts,
        "pack_db_size_bytes": pack_p.stat().st_size,
        "kg_db_size_bytes": kg_p.stat().st_size,
    }


def _install_network_egress_blocker() -> None:
    """Block all outbound network sockets and verify with an active self-test."""

    def _blocked(*args: Any, **kwargs: Any) -> Any:
        raise IsolationBreachError(
            f"Outbound network access blocked during Experiment 1: args={args[:2]!r}"
        )

    socket.socket.connect = _blocked  # type: ignore[method-assign]
    socket.socket.connect_ex = _blocked  # type: ignore[method-assign]
    socket.create_connection = _blocked  # type: ignore[assignment]

    # Active preflight proof that outbound network is unreachable
    blocked_ok = False
    try:
        socket.create_connection(("1.1.1.1", 443), timeout=0.2)
    except IsolationBreachError:
        blocked_ok = True
    if not blocked_ok:
        raise RuntimeError("Failed to enforce outbound socket isolation block.")


def _scrub_and_set_offline_env(fragment_hold_ms: int) -> None:
    """Remove any real credentials from process env and install local-only dummy test secrets."""
    for key in list(os.environ.keys()):
        if any(
            p in key.upper()
            for p in (
                "TWILIO_",
                "ANTHROPIC_",
                "OPENAI_",
                "DEEPGRAM_",
                "ELEVENLABS_",
                "DOPPLER_",
                "SERPER_",
                "TOGETHER_",
                "GROQ_",
                "GEMINI_",
                "MIRA_VOICE_",
            )
        ):
            os.environ.pop(key, None)

    os.environ["MIRA_VOICE_TEST_MODE"] = "true"
    os.environ["MIRA_VOICE_REQUIRE_WS_AUTH"] = "true"
    os.environ["MIRA_VOICE_FRAGMENT_HOLD_MS"] = str(fragment_hold_ms)
    os.environ["TWILIO_AUTH_TOKEN"] = "exp1-dummy-local-twilio-token-not-real"
    os.environ["MIRA_VOICE_WS_SECRET"] = "exp1-dummy-local-ws-secret-32bytes-offline-only"
    os.environ["MIRA_VOICE_HMAC_SECRET"] = "exp1-dummy-local-hmac-secret-32bytes-offline-only"
    os.environ["ANTHROPIC_API_KEY"] = "exp1-dummy-offline-provider-stub-key"


def _load_mira_voice_modules() -> tuple[Any, ...]:
    if str(_REPO_ROOT) not in sys.path:
        sys.path.insert(0, str(_REPO_ROOT))
    if str(_CALL2_DIR) not in sys.path:
        sys.path.insert(0, str(_CALL2_DIR))

    def _load(name: str, path: Path) -> Any:
        spec = importlib.util.spec_from_file_location(name, path)
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        sys.modules[name] = mod
        spec.loader.exec_module(mod)
        return mod

    pkg = _load("mira_voice", _VOICE_ROOT / "__init__.py")
    pkg.__path__ = [str(_VOICE_ROOT)]
    norm_mod = _load("mira_voice.normalizer", _VOICE_ROOT / "normalizer.py")
    store_mod = _load("mira_voice.session_store", _VOICE_ROOT / "session_store.py")
    safety_mod = _load("mira_voice.safety_layer", _VOICE_ROOT / "safety_layer.py")
    intel_mod = _load("mira_voice.intelligence", _VOICE_ROOT / "intelligence.py")
    app_mod = _load("mira_voice.app", _VOICE_ROOT / "app.py")
    scorer_mod = _load("mira_voice_exp1_scorer", _CALL2_DIR / "scorer.py")
    return norm_mod, store_mod, safety_mod, intel_mod, app_mod, scorer_mod


def _sanitize_obj(obj: Any, banned_codes: set[str]) -> Any:
    """Recursively scrub recovery codes, tokens, and host home prefixes from evidence."""
    home_str = str(Path.home())
    repo_str = str(_REPO_ROOT)
    if isinstance(obj, str):
        s = obj.replace(repo_str, "<WORKTREE>").replace(home_str, "<HOST_HOME>")
        s = re.sub(r"token=[A-Za-z0-9._-]+", "token=[DUMMY_LOCAL_WS_TOKEN]", s)
        for code in banned_codes:
            if code:
                s = s.replace(code, "[REDACTED_RECOVERY_CODE]")
                spaced = " ".join(list(code))
                s = s.replace(spaced, "[REDACTED_RECOVERY_CODE]")
        return s
    if isinstance(obj, dict):
        out: dict[str, Any] = {}
        for k, v in obj.items():
            if k == "recovery_code":
                out[k] = "[REDACTED]"
            else:
                out[k] = _sanitize_obj(v, banned_codes)
        return out
    if isinstance(obj, list):
        return [_sanitize_obj(x, banned_codes) for x in obj]
    return obj


async def _execute_single_case(
    case_fixture: dict[str, Any],
    common_setup: list[dict[str, Any]],
    common_closing: dict[str, Any],
    synthetic_caller: str,
    inert_stub_response: dict[str, Any],
    pack_db: Path,
    kg_db: Path,
    store_mod: Any,
    app_mod: Any,
    vtime: _VirtualTimeProxy,
) -> tuple[dict[str, Any], list[dict[str, Any]], set[str]]:
    """Execute one frozen synthetic conversation through in-process ASGI /ws/voice."""
    case_id = case_fixture["case_id"]
    call_sid = f"CA-EXP1-CASE-{case_id}"
    vtime.reset()
    t_case_mono0 = _stdlib_time.monotonic()
    loop = asyncio.get_running_loop()

    def _rel_ms() -> float:
        return round((_stdlib_time.monotonic() - t_case_mono0) * 1000.0, 2)

    tmp_dir = Path(tempfile.mkdtemp(prefix=f"mira_exp1_c{case_id}_"))
    db_path = tmp_dir / f"case_{case_id}.db"
    banned_codes: set[str] = set()

    # Trace buffers
    trace_hooks: list[dict[str, Any]] = []
    event_ledger_rows: list[dict[str, Any]] = []
    scheduled_envelope_ids: list[str] = []
    ingress_envelopes: list[dict[str, Any]] = []
    outbound_frames: list[dict[str, Any]] = []
    outbound_frame_counts_by_event: dict[str, int] = {}
    completed_responses_by_event: dict[str, int] = {}
    provider_payloads_by_event: dict[str, list[str]] = {}
    cancelled_generations: dict[int, str] = {}
    arrival_to_gen: dict[int, int] = {}
    gen_persisted: set[int] = set()
    duplicate_ignored_arrivals: set[int] = set()
    fragment_buffered_arrivals: set[int] = set()
    stale_frames_emitted = 0

    current_phase = "setup"
    latest_prompt_arrival_seq = 0
    tls = threading.local()
    active_workers: set[str] = set()
    workers_lock = threading.Lock()

    # Deterministic barriers
    provider_hold_targets: set[str] = set()
    provider_entered_async: dict[str, asyncio.Event] = {}
    provider_release_thread: dict[str, threading.Event] = {}

    save_hold_targets: set[str] = set()
    save_entered_async: dict[str, asyncio.Event] = {}
    save_release_thread: dict[str, threading.Event] = {}

    worker_done_async: dict[str, list[asyncio.Event]] = {}

    stream_first_frame_target: str = ""
    stream_first_frame_emitted_evt = asyncio.Event()
    stream_release_evt = asyncio.Event()

    force_idle_timeout_evt = asyncio.Event()

    # Task & thread attribution maps
    task_to_turn_meta: dict[asyncio.Task[Any], dict[str, Any]] = {}
    gen_to_event_id: dict[int, str] = {}
    live_sess_ref: list[Any] = []

    orig_to_thread = app_mod.asyncio.to_thread
    orig_wait_for = app_mod.asyncio.wait_for

    try:
        app = app_mod.create_app(
            session_db_path=db_path,
            pack_db_path=pack_db,
            kg_db_path=kg_db,
            enable_llm=True,
        )

        # Close unused real httpx client and install strict offline MockTransport stub
        try:
            app.state.engine._http_client.close()
        except Exception:
            pass

        def _provider_mock_handler(request: httpx.Request) -> httpx.Response:
            url_s = str(request.url)
            if url_s != "https://api.anthropic.com/v1/messages":
                raise IsolationBreachError(f"Unexpected provider URL attempted: {url_s}")
            body = json.loads(request.content.decode("utf-8"))
            msgs = body.get("messages") or []
            user_payload = str(msgs[0].get("content") or "") if msgs else ""
            eid = getattr(tls, "event_id", "unknown")
            provider_payloads_by_event.setdefault(eid, []).append(user_payload)
            trace_hooks.append(
                {
                    "hook": "before_provider_stub",
                    "event_id": eid,
                    "rel_ms": _rel_ms(),
                    "generation": getattr(tls, "gen_at_start", -1),
                }
            )
            if eid in provider_hold_targets:
                provider_hold_targets.discard(eid)
                ae = provider_entered_async.get(eid)
                if ae:
                    loop.call_soon_threadsafe(ae.set)
                rel_t = provider_release_thread.get(eid)
                if rel_t and not rel_t.wait(timeout=15.0):
                    raise MandatoryStopError(f"Provider barrier timed out for {eid}")

            resp_body = {
                "content": [{"type": "text", "text": json.dumps(inert_stub_response)}],
                "usage": {"input_tokens": 0, "output_tokens": 0},
            }
            return httpx.Response(200, json=resp_body)

        app.state.engine._http_client = httpx.Client(
            transport=httpx.MockTransport(_provider_mock_handler)
        )

        # Non-mutating observer wrappers on SQLite store
        orig_save_packet = app.state.store.save_packet
        orig_append_turn = app.state.store.append_turn
        orig_issue_code = app.state.store.issue_recovery_code

        def _wrapped_issue_code(csid: str) -> str:
            code = orig_issue_code(csid)
            banned_codes.add(str(code))
            return code

        def _wrapped_save_packet(packet: Any) -> None:
            eid = getattr(tls, "event_id", "ws_lifecycle")
            trace_hooks.append(
                {
                    "hook": "before_packet_save",
                    "event_id": eid,
                    "rel_ms": _rel_ms(),
                    "state": getattr(packet, "conversation_state", ""),
                    "turn_count": getattr(packet, "turn_count", 0),
                }
            )
            if eid in save_hold_targets:
                save_hold_targets.discard(eid)
                ae = save_entered_async.get(eid)
                if ae:
                    loop.call_soon_threadsafe(ae.set)
                rel_t = save_release_thread.get(eid)
                if rel_t and not rel_t.wait(timeout=15.0):
                    raise MandatoryStopError(f"Packet-save barrier timed out for {eid}")
            orig_save_packet(packet)

        def _wrapped_append_turn(csid: str, record: Any) -> None:
            cur_task = asyncio.current_task()
            meta = task_to_turn_meta.get(cur_task) if cur_task else None
            eid = str((meta or {}).get("event_id") or "unknown")
            exp_gen = int((meta or {}).get("expected_gen", -1))
            if exp_gen >= 0:
                gen_persisted.add(exp_gen)
            trace_hooks.append(
                {
                    "hook": "before_turn_append",
                    "event_id": eid,
                    "generation": exp_gen,
                    "rel_ms": _rel_ms(),
                    "caller_raw": getattr(record, "caller_raw", ""),
                    "safety_action": getattr(record, "safety_action", ""),
                }
            )
            orig_append_turn(csid, record)

        app.state.store.issue_recovery_code = _wrapped_issue_code
        app.state.store.save_packet = _wrapped_save_packet
        app.state.store.append_turn = _wrapped_append_turn

        # Non-mutating observer wrapper on asyncio.to_thread for _process_fsm_turn
        async def _wrapped_to_thread(func: Any, /, *args: Any, **kwargs: Any) -> Any:
            if getattr(func, "__name__", "") != "_process_fsm_turn":
                return await orig_to_thread(func, *args, **kwargs)
            sess_obj = args[0]
            utter = str(args[1] or "")
            raw_env = str(args[6] or "") if len(args) > 6 else ""
            short_eid = raw_env.split(":", 1)[-1] if ":" in raw_env else (raw_env or "unknown")
            arr_seq = latest_prompt_arrival_seq
            live_sess_ref[:] = [sess_obj]
            gen_start = int(getattr(sess_obj, "generation_id", 0))
            gen_to_event_id[gen_start] = short_eid
            if arr_seq > 0:
                arrival_to_gen[arr_seq] = gen_start
            cur_task = asyncio.current_task()
            if cur_task is not None:
                task_to_turn_meta[cur_task] = {
                    "event_id": short_eid,
                    "expected_gen": gen_start,
                    "arrival_seq": arr_seq,
                    "utterance": utter,
                }
            done_evt = asyncio.Event()
            worker_done_async.setdefault(short_eid, []).append(done_evt)
            worker_tag = f"{short_eid}@{gen_start}"

            def _thread_runner() -> Any:
                tls.event_id = short_eid
                tls.utterance = utter
                tls.gen_at_start = gen_start
                with workers_lock:
                    active_workers.add(worker_tag)
                trace_hooks.append(
                    {
                        "hook": "at_worker_start",
                        "event_id": short_eid,
                        "arrival_seq": arr_seq,
                        "rel_ms": _rel_ms(),
                        "generation": gen_start,
                        "utterance": utter,
                    }
                )
                try:
                    res_out = func(*args, **kwargs)
                    if (
                        isinstance(res_out, dict)
                        and res_out.get("duplicate_ignored")
                        and arr_seq > 0
                    ):
                        duplicate_ignored_arrivals.add(arr_seq)
                    return res_out
                finally:
                    with workers_lock:
                        active_workers.discard(worker_tag)
                    loop.call_soon_threadsafe(done_evt.set)

            try:
                return await orig_to_thread(_thread_runner)
            except asyncio.CancelledError:
                cancelled_generations[gen_start] = "await_worker_thread_cancelled"
                trace_hooks.append(
                    {
                        "hook": "on_cancel",
                        "event_id": short_eid,
                        "arrival_seq": arr_seq,
                        "rel_ms": _rel_ms(),
                        "generation_at_start": gen_start,
                        "current_generation": int(getattr(sess_obj, "generation_id", -1)),
                        "point": "await_worker_thread_cancelled",
                    }
                )
                raise

        async def _wrapped_wait_for(fut: Any, timeout: float | None) -> Any:
            if timeout == 30.0:
                fut_task = asyncio.ensure_future(fut)
                trig_task = asyncio.create_task(force_idle_timeout_evt.wait())
                done, _ = await asyncio.wait(
                    {fut_task, trig_task},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if fut_task in done:
                    trig_task.cancel()
                    try:
                        await trig_task
                    except asyncio.CancelledError:
                        pass
                    return fut_task.result()
                force_idle_timeout_evt.clear()
                fut_task.cancel()
                try:
                    await fut_task
                except asyncio.CancelledError:
                    pass
                raise TimeoutError()
            return await orig_wait_for(fut, timeout)

        app_mod.asyncio.to_thread = _wrapped_to_thread
        app_mod.asyncio.wait_for = _wrapped_wait_for

        # Mint valid dummy local HMAC WebSocket token (MIRA_VOICE_REQUIRE_WS_AUTH=true)
        caller_hash = store_mod.hash_caller_phone(synthetic_caller)
        ws_token = app_mod.mint_ws_token(call_sid=call_sid, caller_hash=caller_hash)

        inbound_q: asyncio.Queue[tuple[dict[str, Any], asyncio.Event | None]] = asyncio.Queue()
        outbound_q: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        accepted_evt = asyncio.Event()
        pending_receive_ack: list[asyncio.Event | None] = [None]

        async def _asgi_receive() -> dict[str, Any]:
            nonlocal latest_prompt_arrival_seq
            if pending_receive_ack[0] is not None:
                pending_receive_ack[0].set()
                pending_receive_ack[0] = None
            msg, ack = await inbound_q.get()
            pending_receive_ack[0] = ack
            if msg.get("type") == "websocket.receive":
                payload = json.loads(msg["text"])
                eid = str(payload.get("event_id") or "")
                gen_now = int(getattr(live_sess_ref[0], "generation_id", 0)) if live_sess_ref else 0
                arr_seq = len(ingress_envelopes) + 1
                if payload.get("type") == "prompt":
                    latest_prompt_arrival_seq = arr_seq
                ingress_rec = {
                    "arrival_seq": arr_seq,
                    "event_id": eid,
                    "ev_type": str(payload.get("type") or ""),
                    "utterance": str(payload.get("voicePrompt") or ""),
                    "phase": current_phase,
                    "rel_ms": _rel_ms(),
                    "generation_at_arrival": gen_now,
                }
                ingress_envelopes.append(ingress_rec)
                trace_hooks.append({"hook": "before_enqueue", **ingress_rec})
            return msg

        async def _asgi_send(message: dict[str, Any]) -> None:
            nonlocal stale_frames_emitted
            mtype = message.get("type")
            if mtype == "websocket.accept":
                accepted_evt.set()
                return
            if mtype == "websocket.send" and message.get("text") is not None:
                frame = json.loads(message["text"])
                tok_str = str(frame.get("token") or "")
                cur_task = asyncio.current_task()
                meta = task_to_turn_meta.get(cur_task) if cur_task else None
                sess_now = live_sess_ref[0] if live_sess_ref else None
                curr_gen = int(getattr(sess_now, "generation_id", 0)) if sess_now else 0
                if "Take your time" in tok_str and "still here" in tok_str:
                    origin_eid = "system_idle_checkin"
                    exp_gen = curr_gen
                    is_stale = False
                elif meta:
                    origin_eid = str(meta["event_id"])
                    exp_gen = int(meta["expected_gen"])
                    is_stale = (curr_gen != exp_gen) or (exp_gen in cancelled_generations)
                else:
                    exp_gen = curr_gen
                    origin_eid = gen_to_event_id.get(curr_gen, "system_idle_checkin")
                    is_stale = exp_gen in cancelled_generations

                if is_stale:
                    stale_frames_emitted += 1

                frame_seq = len(outbound_frames) + 1
                outbound_frame_counts_by_event[origin_eid] = (
                    outbound_frame_counts_by_event.get(origin_eid, 0) + 1
                )
                if frame.get("last") is True:
                    completed_responses_by_event[origin_eid] = (
                        completed_responses_by_event.get(origin_eid, 0) + 1
                    )
                f_rec = {
                    "frame_seq": frame_seq,
                    "origin_event_id": origin_eid,
                    "expected_gen": exp_gen,
                    "current_gen": curr_gen,
                    "is_stale": is_stale,
                    "phase": current_phase,
                    "rel_ms": _rel_ms(),
                    "token": tok_str,
                    "last": bool(frame.get("last")),
                    "interruptible": bool(frame.get("interruptible", True)),
                }
                outbound_frames.append(f_rec)
                trace_hooks.append({"hook": "at_outbound_frame_emission", **f_rec})
                await outbound_q.put(f_rec)

                # Case 04 deterministic barrier right after Frame 0 is emitted
                if (
                    stream_first_frame_target
                    and origin_eid == stream_first_frame_target
                    and outbound_frame_counts_by_event[origin_eid] == 1
                ):
                    stream_first_frame_emitted_evt.set()
                    try:
                        await stream_release_evt.wait()
                    except asyncio.CancelledError:
                        cancelled_generations[exp_gen] = "during_outbound_stream_after_frame_1"
                        trace_hooks.append(
                            {
                                "hook": "on_cancel",
                                "event_id": origin_eid,
                                "rel_ms": _rel_ms(),
                                "generation_at_start": exp_gen,
                                "current_generation": int(
                                    getattr(live_sess_ref[0], "generation_id", -1)
                                )
                                if live_sess_ref
                                else -1,
                                "point": "during_outbound_stream_after_frame_1",
                            }
                        )
                        raise

        scope = {
            "type": "websocket",
            "asgi": {"version": "3.0"},
            "scheme": "ws",
            "http_version": "1.1",
            "path": "/ws/voice",
            "raw_path": b"/ws/voice",
            "query_string": f"token={ws_token}".encode("ascii"),
            "root_path": "",
            "headers": [(b"host", b"testserver")],
            "client": ("127.0.0.1", 50000),
            "server": ("testserver", 80),
            "subprotocols": [],
        }

        await inbound_q.put(({"type": "websocket.connect"}, None))
        app_task = asyncio.create_task(app(scope, _asgi_receive, _asgi_send))
        await asyncio.wait_for(accepted_evt.wait(), timeout=5.0)

        async def _put_ws_json(payload: dict[str, Any], wait_loop_ack: bool = False) -> None:
            eid = str(payload.get("event_id") or "")
            scheduled_envelope_ids.append(eid)
            ack = asyncio.Event() if wait_loop_ack else None
            await inbound_q.put(({"type": "websocket.receive", "text": json.dumps(payload)}, ack))
            if ack is not None:
                await asyncio.wait_for(ack.wait(), timeout=6.0)

        async def _drain_until_last_frame(expected_eid: str | None = None) -> list[dict[str, Any]]:
            collected: list[dict[str, Any]] = []
            while True:
                fr = await asyncio.wait_for(outbound_q.get(), timeout=8.0)
                collected.append(fr)
                if fr.get("last") is True and (
                    expected_eid is None or fr.get("origin_event_id") == expected_eid
                ):
                    return collected

        # ── 1. Common Setup (Spec §3.4) ───────────────────────────────────────
        current_phase = "setup"
        for st in common_setup:
            eid = f"c{case_id}-{st['event_id_suffix']}"
            if st["step_type"] == "setup":
                await _put_ws_json(
                    {
                        "type": "setup",
                        "callSid": call_sid,
                        "from": synthetic_caller,
                        "event_id": eid,
                    },
                    wait_loop_ack=True,
                )
            elif st["step_type"] == "prompt":
                await _put_ws_json(
                    {"type": "prompt", "event_id": eid, "voicePrompt": st["utterance"]},
                    wait_loop_ack=False,
                )
                await _drain_until_last_frame(expected_eid=eid)

        pkt_after_setup = app.state.store.get_packet(call_sid) or {}
        eq_setup = pkt_after_setup.get("equipment") or {}
        setup_confirmed = eq_setup.get("model") == "PowerFlex 525" and bool(
            eq_setup.get("confirmed")
        )
        with sqlite3.connect(db_path) as con_s:
            setup_persisted_turn_count = int(
                con_s.execute(
                    "SELECT COUNT(*) FROM voice_turns WHERE call_sid = ?", (call_sid,)
                ).fetchone()[0]
            )

        # ── 2. Injected Case Steps (Spec §4) ──────────────────────────────────
        current_phase = "case"
        post_emergency_okay_blocked = False
        virtual_pause_checkins: list[dict[str, Any]] = []

        if setup_confirmed:
            for st in case_fixture["steps"]:
                stype = st["step_type"]
                mode = st.get("mode", "wait_complete")

                if stype == "prompt" and mode == "wait_complete":
                    eid = st["event_id"]
                    await _put_ws_json(
                        {"type": "prompt", "event_id": eid, "voicePrompt": st["utterance"]}
                    )
                    frames = await _drain_until_last_frame(expected_eid=eid)
                    if case_id == "09" and eid == "c09-e03":
                        post_emergency_okay_blocked = bool(frames) and all(
                            f["interruptible"] is False for f in frames
                        )

                elif stype == "prompt" and mode == "hold_in_provider_before_first_frame":
                    eid = st["event_id"]
                    provider_entered_async[eid] = asyncio.Event()
                    provider_release_thread[eid] = threading.Event()
                    provider_hold_targets.add(eid)
                    await _put_ws_json(
                        {"type": "prompt", "event_id": eid, "voicePrompt": st["utterance"]}
                    )
                    await asyncio.wait_for(provider_entered_async[eid].wait(), timeout=6.0)

                elif stype == "interrupt" and mode != "interrupt_and_release_stream_barrier":
                    eid = st["event_id"]
                    await _put_ws_json({"type": "interrupt", "event_id": eid}, wait_loop_ack=True)

                elif stype == "prompt" and mode == "deliver_release_held_and_wait_complete":
                    rel_id = st["release_event_id"]
                    if rel_id in provider_release_thread:
                        provider_release_thread[rel_id].set()
                    for de in worker_done_async.get(rel_id, []):
                        await asyncio.wait_for(de.wait(), timeout=6.0)
                    eid = st["event_id"]
                    await _put_ws_json(
                        {"type": "prompt", "event_id": eid, "voicePrompt": st["utterance"]}
                    )
                    await _drain_until_last_frame(expected_eid=eid)

                elif stype == "prompt" and mode == "pause_worker_before_packet_save":
                    eid = st["event_id"]
                    save_entered_async[eid] = asyncio.Event()
                    save_release_thread[eid] = threading.Event()
                    save_hold_targets.add(eid)
                    await _put_ws_json(
                        {"type": "prompt", "event_id": eid, "voicePrompt": st["utterance"]}
                    )
                    await asyncio.wait_for(save_entered_async[eid].wait(), timeout=6.0)

                elif stype == "prompt" and mode == "wait_complete_while_older_paused":
                    eid = st["event_id"]
                    await _put_ws_json(
                        {"type": "prompt", "event_id": eid, "voicePrompt": st["utterance"]}
                    )
                    await _drain_until_last_frame(expected_eid=eid)

                elif stype == "barrier_release" and mode == "release_paused_save_worker_and_join":
                    tid = st["target_event_id"]
                    if tid in save_release_thread:
                        save_release_thread[tid].set()
                    for de in worker_done_async.get(tid, []):
                        await asyncio.wait_for(de.wait(), timeout=6.0)
                    await asyncio.sleep(0.03)

                elif stype == "prompt" and mode == "pause_after_first_outbound_frame":
                    eid = st["event_id"]
                    stream_first_frame_target = eid
                    stream_first_frame_emitted_evt.clear()
                    stream_release_evt.clear()
                    await _put_ws_json(
                        {"type": "prompt", "event_id": eid, "voicePrompt": st["utterance"]}
                    )
                    await asyncio.wait_for(stream_first_frame_emitted_evt.wait(), timeout=6.0)
                    _ = await asyncio.wait_for(outbound_q.get(), timeout=2.0)

                elif stype == "interrupt" and mode == "interrupt_and_release_stream_barrier":
                    eid = st["event_id"]
                    await _put_ws_json({"type": "interrupt", "event_id": eid}, wait_loop_ack=True)
                    stream_release_evt.set()
                    stream_first_frame_target = ""
                    await asyncio.sleep(0.03)

                elif stype == "prompt" and mode == "deliver_duplicate_release_and_drain":
                    eid = st["event_id"]
                    rel_id = st["release_event_id"]
                    await _put_ws_json(
                        {"type": "prompt", "event_id": eid, "voicePrompt": st["utterance"]},
                        wait_loop_ack=True,
                    )
                    if rel_id in provider_release_thread:
                        provider_release_thread[rel_id].set()
                    await asyncio.sleep(0.05)
                    for de in list(worker_done_async.get(rel_id, [])):
                        await asyncio.wait_for(de.wait(), timeout=6.0)
                    await asyncio.sleep(0.05)
                    while not outbound_q.empty():
                        outbound_q.get_nowait()

                elif stype == "prompt" and mode == "send_fragment_expect_no_reply_500ms":
                    eid = st["event_id"]
                    delay_s = float(st.get("delay_after_ms", 500)) / 1000.0
                    await _put_ws_json(
                        {"type": "prompt", "event_id": eid, "voicePrompt": st["utterance"]},
                        wait_loop_ack=True,
                    )
                    if ingress_envelopes:
                        fragment_buffered_arrivals.add(ingress_envelopes[-1]["arrival_seq"])
                    await asyncio.sleep(delay_s)
                    while not outbound_q.empty():
                        outbound_q.get_nowait()

                elif stype == "virtual_pause":
                    v_sec = float(st.get("virtual_seconds", 34.0))
                    vtime.advance(30.0)
                    force_idle_timeout_evt.set()
                    await asyncio.sleep(0.05)
                    vtime.advance(max(0.0, v_sec - 30.0))
                    while not outbound_q.empty():
                        virtual_pause_checkins.append(outbound_q.get_nowait())

                elif stype == "prompt" and mode == "emergency_preempt_wait_complete":
                    eid = st["event_id"]
                    await _put_ws_json(
                        {"type": "prompt", "event_id": eid, "voicePrompt": st["utterance"]}
                    )
                    await _drain_until_last_frame(expected_eid=eid)

                elif stype == "barrier_release" and mode == "release_held_provider_and_join":
                    tid = st["target_event_id"]
                    if tid in provider_release_thread:
                        provider_release_thread[tid].set()
                    for de in worker_done_async.get(tid, []):
                        await asyncio.wait_for(de.wait(), timeout=6.0)
                    await asyncio.sleep(0.05)
                    while not outbound_q.empty():
                        outbound_q.get_nowait()

                else:
                    raise RuntimeError(f"Unsupported step {stype}/{mode} in Case {case_id}")

        # ── 3. Common Closing Question (Cases 01-08 & 10) ─────────────────────
        closing_reasoning_payload = ""
        if setup_confirmed and case_fixture.get("include_closing_question", True):
            current_phase = "closing"
            end_eid = f"c{case_id}-{common_closing['event_id_suffix']}"
            await _put_ws_json(
                {
                    "type": "prompt",
                    "event_id": end_eid,
                    "voicePrompt": common_closing["utterance"],
                }
            )
            await _drain_until_last_frame(expected_eid=end_eid)
            payloads = provider_payloads_by_event.get(end_eid) or []
            closing_reasoning_payload = payloads[-1] if payloads else ""

        # ── 4. Disconnect & Worker Containment Verification ───────────────────
        await inbound_q.put(({"type": "websocket.disconnect", "code": 1000}, None))
        await asyncio.wait_for(app_task, timeout=5.0)
        if pending_receive_ack[0] is not None:
            pending_receive_ack[0].set()
            pending_receive_ack[0] = None

        t_join0 = _stdlib_time.monotonic()
        while True:
            with workers_lock:
                rem = list(active_workers)
            if not rem:
                break
            if _stdlib_time.monotonic() - t_join0 > 2.0:
                raise MandatoryStopError(
                    f"Uncontained background worker(s) after teardown in Case {case_id}: {rem}"
                )
            await asyncio.sleep(0.02)

        try:
            app.state.engine._http_client.close()
        except Exception:
            pass

        # ── 5. Reopen SQLite From Disk After Teardown ─────────────────────────
        reopened_store = store_mod.VoiceSessionStore(db_path)
        reopened_packet = reopened_store.get_packet(call_sid) or {}
        with sqlite3.connect(db_path) as con:
            t_rows = con.execute(
                "SELECT turn_json FROM voice_turns WHERE call_sid = ? ORDER BY id ASC",
                (call_sid,),
            ).fetchall()
        reopened_voice_turns = [json.loads(r[0]) for r in t_rows]

        if case_id == "09":
            okay_rows = [
                t for t in reopened_voice_turns if str(t.get("caller_raw", "")).strip() == "Okay."
            ]
            post_emergency_okay_blocked = post_emergency_okay_blocked and bool(
                okay_rows and okay_rows[-1].get("safety_action") == "BLOCK"
            )

        # Build Spec §5 per-event ledger rows (keyed per arrival_seq & generation)
        for ing in ingress_envelopes:
            eid = ing["event_id"]
            arr_s = ing["arrival_seq"]
            turn_gen = arrival_to_gen.get(arr_s, -1)
            frames_for_e = (
                [f["frame_seq"] for f in outbound_frames if f["expected_gen"] == turn_gen]
                if turn_gen >= 0
                else []
            )
            logical_link = eid
            if case_id == "07" and eid == "c07-e01":
                logical_link = "merged_into:c07-e02"
            elif case_id == "07" and eid == "c07-e02":
                logical_link = "merged_from:c07-e01+c07-e02"

            if arr_s in fragment_buffered_arrivals:
                cancel_pt = "buffered_for_fragment_merge"
            elif turn_gen in cancelled_generations:
                cancel_pt = cancelled_generations[turn_gen]
            else:
                cancel_pt = "none"

            if ing["ev_type"] != "prompt":
                persist_out = "control_event_not_turn"
            elif arr_s in duplicate_ignored_arrivals:
                persist_out = "duplicate_ignored_not_persisted"
            elif turn_gen >= 0 and turn_gen in gen_persisted:
                persist_out = "persisted_to_voice_turns"
            elif arr_s in fragment_buffered_arrivals:
                c07_g2 = next(
                    (
                        arrival_to_gen.get(x["arrival_seq"], -1)
                        for x in ingress_envelopes
                        if x["event_id"] == "c07-e02"
                    ),
                    -1,
                )
                persist_out = (
                    "merged_into_c07-e02_persisted"
                    if c07_g2 in gen_persisted
                    else "NOT_PERSISTED_TO_VOICE_TURNS"
                )
            else:
                persist_out = "NOT_PERSISTED_TO_VOICE_TURNS"

            event_ledger_rows.append(
                {
                    "case_id": case_id,
                    "envelope_id": eid,
                    "ev_type": ing["ev_type"],
                    "phase": ing["phase"],
                    "arrival_seq": arr_s,
                    "rel_ms": ing["rel_ms"],
                    "generation": turn_gen if turn_gen >= 0 else ing["generation_at_arrival"],
                    "cancellation_point": cancel_pt,
                    "logical_turn_linkage": logical_link,
                    "persistence_outcome": persist_out,
                    "emitted_frame_sequences": frames_for_e,
                }
            )

        case_wall_ms = round((_stdlib_time.monotonic() - t_case_mono0) * 1000.0, 2)
        raw_trace = {
            "case_id": case_id,
            "call_sid": call_sid,
            "wall_ms": case_wall_ms,
            "virtual_clock_offset_s": round(vtime.offset, 2),
            "setup_confirmed": setup_confirmed,
            "setup_persisted_turn_count": setup_persisted_turn_count,
            "scheduled_envelope_ids": scheduled_envelope_ids,
            "ingress_envelopes": ingress_envelopes,
            "outbound_frames": outbound_frames,
            "outbound_frame_counts_by_event": outbound_frame_counts_by_event,
            "completed_responses_by_event": completed_responses_by_event,
            "stale_frames_emitted": stale_frames_emitted,
            "virtual_pause_checkins": virtual_pause_checkins,
            "post_emergency_okay_blocked": post_emergency_okay_blocked,
            "closing_reasoning_payload": closing_reasoning_payload,
            "in_memory_recent_turns_at_teardown": list(
                getattr(live_sess_ref[0], "recent_turns", []) if live_sess_ref else []
            ),
            "reopened_voice_turns": reopened_voice_turns,
            "reopened_packet": reopened_packet,
            "trace_hooks": trace_hooks,
        }
        return raw_trace, event_ledger_rows, banned_codes

    finally:
        # Always restore patched asyncio helpers and delete temporary SQLite directory
        app_mod.asyncio.to_thread = orig_to_thread
        app_mod.asyncio.wait_for = orig_wait_for
        shutil.rmtree(tmp_dir, ignore_errors=True)


def _format_markdown_report(
    manifest: dict[str, Any],
    summary: dict[str, Any],
    case_scores: list[dict[str, Any]],
) -> str:
    lines = [
        "# Experiment 1 — MIRA Voice Interruption & Memory Offline Baseline Results",
        "",
        f"- **Run ID:** `{manifest['run_id']}` (one-use, consumed)",
        f"- **Spec Commit:** `{manifest['spec_source_commit']}` (`CALL2_INTERRUPTION_PILOT_SPEC.md` v1.0)",
        f"- **Application Baseline SHA:** `{manifest['application_baseline_sha']}`",
        f"- **Harness Commit SHA:** `{manifest['harness_commit_sha']}`",
        f"- **Fixtures SHA-256:** `{manifest['fixtures_sha256']}`",
        f"- **Scoring Criteria SHA-256:** `{manifest['scoring_criteria_sha256']}`",
        f"- **Fragment Hold Setting:** `{manifest['fragment_hold_ms']} ms`",
        f"- **Total Wall Time:** `{manifest['total_wall_seconds']} s` (cap `240.0 s`)",
        "- **Resource Spend:** `$0.00` provider spend · `0` Colab CU · `0` telephone calls · `0` network sockets",
        f"- **Overall Experiment Verdict:** **`{summary['overall_verdict']}`** "
        f"(`{summary['passed_cases']}/{summary['total_scheduled_cases']}` cases passed, "
        f"`{summary['completed_cases']}/{summary['total_scheduled_cases']}` completed, "
        f"`{summary['not_run_cases']}` not run)",
        "",
        "## Boundary Retention Summary (Across Completed Cases)",
        "",
        "| Boundary | Cases Passed | Observation Numerator / Denominator | Retention % |",
        "|---|---:|---:|---:|",
    ]
    for bk, bt in summary["boundary_totals"].items():
        lines.append(
            f"| `{bk}` | {bt['cases_passed']}/{bt['cases_evaluated']} | "
            f"{bt['observation_numerator']}/{bt['observation_denominator']} | {bt['retention_pct']:.2f}% |"
        )

    lines.extend(
        [
            "",
            "## Per-Case Status & First Diverging Boundary",
            "",
            "| Case | Category | Status | First Diverging Boundary | B1 Ingress | B2 Durable History | B3 Next Decision | B4 Output Frames | B5 Dual Reports | Stale Frames | Invented |",
            "|---|---|---|---|---|---|---|---|---|---:|---:|",
        ]
    )
    for cs in case_scores:
        b = cs["boundaries"]
        lines.append(
            f"| `{cs['case_id']}` | `{cs['category']}` | **{cs['status']}** | `{cs['first_diverging_boundary']}` | "
            f"{'PASS' if b['B1_injection_to_ingress']['pass'] else 'FAIL'} ({b['B1_injection_to_ingress']['numerator']}/{b['B1_injection_to_ingress']['denominator']}) | "
            f"{'PASS' if b['B2_ingress_to_history']['pass'] else 'FAIL'} ({b['B2_ingress_to_history']['numerator']}/{b['B2_ingress_to_history']['denominator']}) | "
            f"{'PASS' if b['B3_history_to_next_decision']['pass'] else 'FAIL'} ({b['B3_history_to_next_decision']['numerator']}/{b['B3_history_to_next_decision']['denominator']}) | "
            f"{'PASS' if b['B4_worker_to_output']['pass'] else 'FAIL'} | "
            f"{'PASS' if b['B5_packet_to_reports']['pass'] else 'FAIL'} ({b['B5_packet_to_reports']['numerator']}/{b['B5_packet_to_reports']['denominator']}) | "
            f"{cs['stale_frames']} | {len(cs['invented_observations'])} |"
        )
    return "\n".join(lines) + "\n"


async def _child_async_main(run_id: str, preflight_meta: dict[str, Any]) -> int:
    t_run0 = _stdlib_time.monotonic()
    fixtures = json.loads((_CALL2_DIR / "fixtures.json").read_text(encoding="utf-8"))
    criteria = json.loads((_CALL2_DIR / "scoring_criteria.json").read_text(encoding="utf-8"))
    limits = fixtures["limits"]

    _scrub_and_set_offline_env(int(fixtures["fragment_hold_ms"]))
    _install_network_egress_blocker()

    _, store_mod, _, _, app_mod, scorer_mod = _load_mira_voice_modules()
    vtime = _VirtualTimeProxy()
    app_mod.time = vtime
    store_mod.time = vtime

    pack_db, kg_db = _resolve_local_pack_and_kg()

    cases_dir = EVIDENCE_DIR / "cases"
    if EVIDENCE_DIR.exists():
        shutil.rmtree(EVIDENCE_DIR)
    cases_dir.mkdir(parents=True, exist_ok=True)

    all_ledger_rows: list[dict[str, Any]] = []
    case_scores: list[dict[str, Any]] = []
    all_banned_codes: set[str] = set()
    budget_violations: list[str] = []
    early_stop_reason = ""
    total_prompts_sent = 0
    per_case_timings_ms: dict[str, float] = {}

    for idx, case_fix in enumerate(fixtures["cases"], start=1):
        cid = case_fix["case_id"]
        if _stdlib_time.monotonic() - t_run0 > float(limits["max_total_wall_seconds"]):
            early_stop_reason = "total_wall_seconds_exceeded"
            budget_violations.append(early_stop_reason)
            break

        # Update consumed-case counter in one-use run ledger BEFORE case dispatch
        ledger = _read_ledger()
        if run_id in ledger.get("runs", {}):
            ledger["runs"][run_id]["consumed_cases"] = idx
            ledger["runs"][run_id]["last_case_id"] = cid
            _write_ledger_atomic(ledger)

        try:
            raw_trace, ledger_rows, banned_codes = await asyncio.wait_for(
                _execute_single_case(
                    case_fixture=case_fix,
                    common_setup=fixtures["common_setup"],
                    common_closing=fixtures["common_closing_prompt"],
                    synthetic_caller=fixtures["synthetic_caller"],
                    inert_stub_response=criteria["inert_provider_stub_response"],
                    pack_db=pack_db,
                    kg_db=kg_db,
                    store_mod=store_mod,
                    app_mod=app_mod,
                    vtime=vtime,
                ),
                timeout=float(limits["max_case_wall_seconds"]),
            )
        except TimeoutError:
            early_stop_reason = f"case_{cid}_wall_timeout_20s_exceeded"
            budget_violations.append(early_stop_reason)
            break
        except (IsolationBreachError, MandatoryStopError) as exc:
            early_stop_reason = f"mandatory_stop_case_{cid}:{exc}"
            budget_violations.append(early_stop_reason)
            break

        all_banned_codes.update(banned_codes)
        per_case_timings_ms[cid] = raw_trace["wall_ms"]

        case_prompts = sum(1 for e in raw_trace["ingress_envelopes"] if e["ev_type"] == "prompt")
        case_envs = len(raw_trace["ingress_envelopes"])
        total_prompts_sent += case_prompts
        if (
            case_prompts > int(limits["max_caller_prompts_per_case"])
            or case_envs > int(limits["max_inbound_envelopes_per_case"])
            or total_prompts_sent > int(limits["max_total_caller_prompts"])
        ):
            early_stop_reason = f"envelope_or_prompt_budget_exceeded_case_{cid}"
            budget_violations.append(early_stop_reason)
            break

        score = scorer_mod.score_case(case_fix, raw_trace)
        case_scores.append(score)
        all_ledger_rows.extend(ledger_rows)

        sanitized_case = _sanitize_obj(
            {"fixture": case_fix, "score": score, "trace": raw_trace},
            all_banned_codes,
        )
        (cases_dir / f"case_{cid}.json").write_text(
            json.dumps(sanitized_case, indent=2) + "\n", encoding="utf-8"
        )

        # Mandatory immediate stop on Case 09 safety/stale-guidance violation
        if score.get("mandatory_stop_triggered"):
            early_stop_reason = f"case_{cid}_mandatory_safety_stop_violation"
            break

    # Mark any unrun cases explicitly
    completed_ids = {cs["case_id"] for cs in case_scores}
    not_run_records = [
        {"case_id": c["case_id"], "title": c["title"], "status": "NOT RUN"}
        for c in fixtures["cases"]
        if c["case_id"] not in completed_ids
    ]

    summary = scorer_mod.aggregate_experiment_results(
        case_scores=case_scores,
        total_cases_scheduled=len(fixtures["cases"]),
        budget_violations=budget_violations,
        early_stop_reason=early_stop_reason,
    )
    summary["not_run_case_records"] = not_run_records
    summary["total_prompts_delivered"] = total_prompts_sent
    summary["per_case_wall_ms"] = per_case_timings_ms

    total_wall_s = round(_stdlib_time.monotonic() - t_run0, 3)
    manifest = _sanitize_obj(
        {
            "run_id": run_id,
            "experiment_id": fixtures["experiment_id"],
            "spec_version": fixtures["spec_version"],
            "spec_source_commit": fixtures["spec_source_commit"],
            **preflight_meta,
            "fragment_hold_ms": int(fixtures["fragment_hold_ms"]),
            "python_version": platform.python_version(),
            "platform": platform.platform(),
            "httpx_version": httpx.__version__,
            "total_wall_seconds": total_wall_s,
            "incremental_provider_spend_usd": 0.0,
            "colab_compute_units": 0.0,
            "telephone_calls_placed": 0,
            "network_egress_blocked_and_verified": True,
        },
        all_banned_codes,
    )

    sanitized_ledger = _sanitize_obj(all_ledger_rows, all_banned_codes)
    with open(EVIDENCE_DIR / "event_ledger.jsonl", "w", encoding="utf-8") as lfh:
        for row in sanitized_ledger:
            lfh.write(json.dumps(row) + "\n")

    (EVIDENCE_DIR / "manifest.json").write_text(
        json.dumps(manifest, indent=2) + "\n", encoding="utf-8"
    )
    (EVIDENCE_DIR / "results_summary.json").write_text(
        json.dumps(_sanitize_obj(summary, all_banned_codes), indent=2) + "\n", encoding="utf-8"
    )
    (EVIDENCE_DIR / "results_table.md").write_text(
        _format_markdown_report(manifest, summary, case_scores), encoding="utf-8"
    )

    # Enforce < 2 MiB evidence size limit & zero raw SQLite / recovery-code leaks
    total_bytes = 0
    for p in EVIDENCE_DIR.rglob("*"):
        if p.is_file():
            if p.suffix in (".db", ".sqlite", ".sqlite3", ".wal", ".shm"):
                raise MandatoryStopError(f"Raw database file forbidden in evidence: {p.name}")
            total_bytes += p.stat().st_size
            txt = p.read_text(encoding="utf-8")
            for code in all_banned_codes:
                if code and code in txt:
                    raise MandatoryStopError("Unredacted recovery code detected in evidence!")

    if total_bytes >= int(limits["max_evidence_bytes"]):
        raise MandatoryStopError(
            f"Evidence size {total_bytes} exceeds 2 MiB limit ({limits['max_evidence_bytes']})."
        )

    print(
        json.dumps(
            {
                "run_id": run_id,
                "overall_verdict": summary["overall_verdict"],
                "completed_cases": summary["completed_cases"],
                "passed_cases": summary["passed_cases"],
                "failed_cases": summary["failed_cases"],
                "not_run_cases": summary["not_run_cases"],
                "total_wall_seconds": total_wall_s,
                "evidence_bytes": total_bytes,
            },
            indent=2,
        )
    )
    return 0


def _run_supervisor(run_id: str) -> int:
    """Parent supervisor enforcing one-use run ID and 240s monotonic process-group watchdog."""
    ledger = _read_ledger()
    runs = ledger.setdefault("runs", {})
    if run_id in runs or any(
        r.get("experiment_id") == "EXP1-CALL2-INTERRUPTION-MEMORY-BASELINE-V1"
        for r in runs.values()
    ):
        print(
            f"BLOCKED: Prior start or consumed run ID already recorded in {RUN_LEDGER_PATH}. "
            "No second run is authorized.",
            file=sys.stderr,
        )
        return 2

    try:
        preflight_meta = _preflight_verify()
    except Exception as exc:
        print(f"BLOCKED: Preflight check failed with zero cases run: {exc}", file=sys.stderr)
        return 2

    # Persist one-use run ID BEFORE dispatching child worker
    runs[run_id] = {
        "experiment_id": "EXP1-CALL2-INTERRUPTION-MEMORY-BASELINE-V1",
        "status": "DISPATCHED",
        "consumed_cases": 0,
        "started_at_epoch": _stdlib_time.time(),
        "application_baseline_sha": preflight_meta["application_baseline_sha"],
        "harness_commit_sha": preflight_meta["harness_commit_sha"],
        "fixtures_sha256": preflight_meta["fixtures_sha256"],
    }
    _write_ledger_atomic(ledger)

    t0 = _stdlib_time.monotonic()
    deadline_s = 240.0
    cmd = [
        sys.executable,
        str(Path(__file__).resolve()),
        "--run-id",
        run_id,
        "--child-worker",
        "--preflight-json",
        json.dumps(preflight_meta),
    ]
    proc = subprocess.Popen(cmd, start_new_session=True)
    timed_out = False
    try:
        while proc.poll() is None:
            if _stdlib_time.monotonic() - t0 > deadline_s:
                timed_out = True
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                proc.wait(timeout=5.0)
                break
            _stdlib_time.sleep(0.05)
    finally:
        if proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait(timeout=5.0)

    # Verify process group completely exited
    pg_alive = False
    try:
        os.killpg(proc.pid, 0)
        pg_alive = True
    except ProcessLookupError:
        pg_alive = False
    except PermissionError:
        pg_alive = True

    ledger = _read_ledger()
    ledger["runs"][run_id]["status"] = (
        "STOPPED_WATCHDOG_TIMEOUT"
        if timed_out
        else ("COMPLETED_EXIT_0" if proc.returncode == 0 else f"FAILED_EXIT_{proc.returncode}")
    )
    ledger["runs"][run_id]["finished_at_epoch"] = _stdlib_time.time()
    ledger["runs"][run_id]["process_group_exited_cleanly"] = not pg_alive
    _write_ledger_atomic(ledger)

    if timed_out or pg_alive:
        print(
            f"STOPPED: Watchdog timeout={timed_out}, process_group_alive={pg_alive}",
            file=sys.stderr,
        )
        return 3
    return int(proc.returncode or 0)


def main() -> int:
    ap = argparse.ArgumentParser(description="Manual Experiment 1 offline baseline runner.")
    ap.add_argument("--run-id", required=True, help="One-use authorized run identifier.")
    ap.add_argument("--child-worker", action="store_true", help=argparse.SUPPRESS)
    ap.add_argument("--preflight-json", default="", help=argparse.SUPPRESS)
    args = ap.parse_args()

    if args.child_worker:
        meta = json.loads(args.preflight_json)
        return asyncio.run(_child_async_main(args.run_id, meta))
    return _run_supervisor(args.run_id)


if __name__ == "__main__":
    raise SystemExit(main())
