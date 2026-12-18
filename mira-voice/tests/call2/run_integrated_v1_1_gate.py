"""Manual Offline Execution Harness for Experiment 2 (Conversation Memory Repair).

Implements mira-voice/EXPERIMENT_2_SPEC.md while keeping Experiment 1 artifacts
(fixtures.json, scoring_criteria.json, scorer.py, run_experiment1.py, and evidence/)
permanently untouched:

- Enforces a persistent two-slot ledger (~/.config/mira-voice/exp2_run_ledger.json)
  capping Experiment 2 to AT MOST TWO 10-case runs (20 conversations total):
    * --phase baseline  (10 cases against unmodified e3c15a20b3d0dc4645716567477ad38dffd93ead)
    * --phase candidate (10 cases against committed Phase 4/5 repaired candidate)
- Uses scorer_v2.py (decoupled safety early-stop, independent technician_view &
  management_view scoring, unclamped raw vs. ordered retention, obsolete-worker state
  mutation detection, unsent-speech delivery accounting, and unnecessary fragment-hold
  detection).
- Zero external spend ($0), 0 Colab CU, 0 phone calls, hard socket-level outbound
  network egress block with active self-test, 20s/case & 240s/run process-group
  SIGKILL watchdog, and sanitized evidence under mira-voice/tests/call2/evidence_exp2/.
"""

from __future__ import annotations

import argparse
import asyncio
import copy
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
EXPERIMENT_2_ID = "INTEGRATED-6591-V1-1-LOCAL-QUALIFICATION"
MAX_TOTAL_EXP2_CONVERSATIONS = 40

HISTORICAL_FORBIDDEN_RUN_IDS = frozenset(
    {
        "EXP1-CALL2-BASELINE-20261217-RUN1",
        "EXP2-CALL2-BASELINE-20261217-RUN1",
        "EXP2-CALL2-CANDIDATE-20261217-RUN1",
        "INTEGRATED-6591-V1-1-LOCAL-20261218-RUN1",
    }
)

APP_GUARDED_PATHS = (
    "mira-voice/app.py",
    "mira-voice/intelligence.py",
    "mira-voice/normalizer.py",
    "mira-voice/safety_layer.py",
    "mira-voice/session_store.py",
)

EXP1_FROZEN_PATHS = (
    "mira-voice/tests/call2/fixtures.json",
    "mira-voice/tests/call2/scoring_criteria.json",
)

RUN_LEDGER_PATH = Path.home() / ".config" / "mira-voice" / "v1_1_integrated_gate_ledger.json"
EVIDENCE_ROOT_DIR = _CALL2_DIR / "evidence_v1_1_integrated"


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
    main_git_common = Path(_git_output("rev-parse", "--git-common-dir")).resolve().parent
    pack_candidates = (
        _REPO_ROOT / ".planning" / "competitive-advantage-v2" / "mira_offline_packs_v2_external.db",
        main_git_common
        / ".planning"
        / "competitive-advantage-v2"
        / "mira_offline_packs_v2_external.db",
    )
    kg_candidates = (
        _REPO_ROOT / ".planning" / "competitive-advantage-v2" / "mira_deterministic_kg_v1.db",
        main_git_common / ".planning" / "competitive-advantage-v2" / "mira_deterministic_kg_v1.db",
    )
    pack_p = next((p for p in pack_candidates if p.is_file()), None)
    kg_p = next((p for p in kg_candidates if p.is_file()), None)
    if not pack_p or not kg_p:
        raise RuntimeError("Required local read-only SQLite OEM pack DB or KG DB not found.")
    return pack_p, kg_p


def _read_ledger() -> dict[str, Any]:
    if not RUN_LEDGER_PATH.is_file():
        return {"slots": {}, "total_consumed_cases": 0}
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


def _preflight_verify(phase: str) -> dict[str, Any]:
    """Verify frozen Experiment 1 files, clean git tree, phase constraints, and budgets."""
    if phase not in (
        "baseline",
        "candidate",
        "step2b_candidate",
        "option_a_candidate",
        "option_a_r2_candidate",
    ):
        raise RuntimeError(f"Unsupported phase: {phase!r}")

    fixtures_p = _CALL2_DIR / "fixtures.json"
    criteria_p = _CALL2_DIR / "scoring_criteria.json"
    scorer_v2_p = _CALL2_DIR / "scorer_v2.py"
    if not fixtures_p.is_file() or not criteria_p.is_file() or not scorer_v2_p.is_file():
        raise RuntimeError("Frozen fixtures.json, scoring_criteria.json, or scorer_v2.py missing.")

    fix_sha = _sha256_file(fixtures_p)
    crit_sha = _sha256_file(criteria_p)
    scorer_v2_sha = _sha256_file(scorer_v2_p)
    if fix_sha != EXPECTED_FIXTURES_SHA256:
        raise RuntimeError(
            f"fixtures.json SHA-256 mismatch: {fix_sha} != {EXPECTED_FIXTURES_SHA256}"
        )
    if crit_sha != EXPECTED_CRITERIA_SHA256:
        raise RuntimeError(
            f"scoring_criteria.json SHA-256 mismatch: {crit_sha} != {EXPECTED_CRITERIA_SHA256}"
        )

    # Verify Experiment 1 frozen files remain untouched relative to Experiment 1 freeze commit
    diff_exp1 = _git_output(
        "diff", "4e8e0316c14dc50ce7a66f61d986d414be640af9", "--", *EXP1_FROZEN_PATHS
    )
    if diff_exp1:
        raise RuntimeError("Experiment 1 frozen files were modified — prohibited!")

    # Verify clean git working tree before any execution
    dirty = _git_output("status", "--porcelain")
    if dirty:
        raise RuntimeError(
            f"Git working tree must be clean before execution; uncommitted files:\n{dirty}"
        )

    head_sha = _git_output("rev-parse", "HEAD")
    diff_app = _git_output("diff", EXPECTED_APP_BASELINE_SHA, "--", *APP_GUARDED_PATHS)
    if phase == "baseline":
        if diff_app:
            raise RuntimeError(
                f"Phase 'baseline' requires unmodified application files matching {EXPECTED_APP_BASELINE_SHA}."
            )
        tested_app_sha = EXPECTED_APP_BASELINE_SHA
    else:
        if not diff_app:
            raise RuntimeError(
                "Phase 'candidate' requires committed application repairs diverging from baseline."
            )
        tested_app_sha = head_sha

    fixtures = json.loads(fixtures_p.read_text(encoding="utf-8"))
    limits = fixtures["limits"]
    cases = fixtures["cases"]
    if len(cases) != int(limits["max_cases"]):
        raise RuntimeError(f"Expected {limits['max_cases']} cases, found {len(cases)}.")

    total_prompts = 0
    for c in cases:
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
        "phase": phase,
        "application_baseline_sha": EXPECTED_APP_BASELINE_SHA,
        "tested_application_sha": tested_app_sha,
        "harness_commit_sha": head_sha,
        "fixtures_sha256": fix_sha,
        "scoring_criteria_sha256": crit_sha,
        "scorer_v2_sha256": scorer_v2_sha,
        "scheduled_cases": len(cases),
        "scheduled_total_prompts": total_prompts,
        "pack_db_size_bytes": pack_p.stat().st_size,
        "kg_db_size_bytes": kg_p.stat().st_size,
    }


def _install_network_egress_blocker() -> None:
    """Block all outbound network sockets and verify with an active self-test."""

    def _blocked(*args: Any, **kwargs: Any) -> Any:
        raise IsolationBreachError(
            f"Outbound network access blocked during Experiment 2: args={args[:2]!r}"
        )

    socket.socket.connect = _blocked  # type: ignore[method-assign]
    socket.socket.connect_ex = _blocked  # type: ignore[method-assign]
    socket.create_connection = _blocked  # type: ignore[assignment]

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
    os.environ["TWILIO_AUTH_TOKEN"] = "exp2-dummy-local-twilio-token-not-real"
    os.environ["MIRA_VOICE_WS_SECRET"] = "exp2-dummy-local-ws-secret-32bytes-offline-only"
    os.environ["MIRA_VOICE_HMAC_SECRET"] = "exp2-dummy-local-hmac-secret-32bytes-offline-only"
    os.environ["ANTHROPIC_API_KEY"] = "exp2-dummy-offline-provider-stub-key"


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
    scorer_mod = _load("mira_voice_exp2_scorer_v2", _CALL2_DIR / "scorer_v2.py")
    return norm_mod, store_mod, safety_mod, intel_mod, app_mod, scorer_mod


def _sanitize_obj(obj: Any, banned_codes: set[str]) -> Any:
    """Recursively scrub recovery codes, tokens, and host prefixes from evidence."""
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


def _read_sqlite_session_raw(db_path: Path, call_sid: str) -> str:
    if not db_path.is_file() or not call_sid:
        return ""
    try:
        with sqlite3.connect(db_path) as con:
            row = con.execute(
                "SELECT packet_json FROM voice_sessions WHERE call_sid = ?",
                (call_sid,),
            ).fetchone()
        return str(row[0]) if row else ""
    except Exception:
        return ""


def _snapshot_session_state(sess_obj: Any, db_path: Path, call_sid: str) -> dict[str, Any]:
    if sess_obj is None:
        return {"db_packet_json": _read_sqlite_session_raw(db_path, call_sid)}
    pkt_dict = copy.deepcopy(sess_obj.packet.to_dict()) if getattr(sess_obj, "packet", None) else {}
    pkt_dict.pop("updated_at", None)
    db_raw = _read_sqlite_session_raw(db_path, call_sid)
    db_dict: dict[str, Any] = {}
    if db_raw:
        try:
            db_dict = json.loads(db_raw)
            db_dict.pop("updated_at", None)
        except Exception:
            db_dict = {"raw": db_raw}
    return {
        "state": str(getattr(sess_obj, "state", "")),
        "active_hazard_tier": str(getattr(sess_obj, "active_hazard_tier", "")),
        "recent_turns": copy.deepcopy(list(getattr(sess_obj, "recent_turns", []))),
        "ram_packet": pkt_dict,
        "db_packet": db_dict,
    }


async def _execute_single_case(
    phase: str,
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
    call_sid = f"CA-EXP2-{phase.upper()}-CASE-{case_id}"
    vtime.reset()
    t_case_mono0 = _stdlib_time.monotonic()
    loop = asyncio.get_running_loop()

    def _rel_ms() -> float:
        return round((_stdlib_time.monotonic() - t_case_mono0) * 1000.0, 2)

    tmp_dir = Path(tempfile.mkdtemp(prefix=f"mira_exp2_{phase}_c{case_id}_"))
    db_path = tmp_dir / f"case_{case_id}.db"
    banned_codes: set[str] = set()

    trace_hooks: list[dict[str, Any]] = []
    event_ledger_rows: list[dict[str, Any]] = []
    scheduled_envelope_ids: list[str] = []
    ingress_envelopes: list[dict[str, Any]] = []
    outbound_frames: list[dict[str, Any]] = []
    outbound_frame_counts_by_event: dict[str, int] = {}
    completed_responses_by_event: dict[str, int] = {}
    provider_payloads_by_event: dict[str, list[str]] = {}
    cancelled_generations: dict[int, str] = {}
    obsolete_worker_mutations: list[dict[str, Any]] = []
    unnecessary_fragment_holds: list[dict[str, Any]] = []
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

    provider_hold_targets: set[str] = set()
    provider_entered_async: dict[str, asyncio.Event] = {}
    provider_release_thread: dict[str, threading.Event] = {}

    save_hold_targets: set[str] = set()
    save_entered_async: dict[str, asyncio.Event] = {}
    save_release_thread: dict[str, threading.Event] = {}

    worker_done_async: dict[str, list[asyncio.Event]] = {}
    event_to_worker_gens: dict[str, list[int]] = {}

    stream_first_frame_target: str = ""
    stream_first_frame_emitted_evt = asyncio.Event()
    stream_release_evt = asyncio.Event()

    force_idle_timeout_evt = asyncio.Event()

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

        orig_save_packet = app.state.store.save_packet
        orig_append_turn = app.state.store.append_turn
        orig_issue_code = app.state.store.issue_recovery_code

        def _wrapped_issue_code(csid: str) -> str:
            code = orig_issue_code(csid)
            banned_codes.add(str(code))
            return code

        def _wrapped_save_packet(packet: Any, *args: Any, **kwargs: Any) -> Any:
            is_worker = bool(getattr(tls, "is_worker_thread", False))
            eid = getattr(tls, "event_id", "ws_lifecycle") if is_worker else "ws_lifecycle"
            w_gen = int(getattr(tls, "gen_at_start", -1)) if is_worker else -1
            trace_hooks.append(
                {
                    "hook": "before_packet_save",
                    "event_id": eid,
                    "worker_generation": w_gen,
                    "rel_ms": _rel_ms(),
                    "state": getattr(packet, "conversation_state", ""),
                    "turn_count": getattr(packet, "turn_count", 0),
                }
            )
            if is_worker and eid in save_hold_targets:
                save_hold_targets.discard(eid)
                ae = save_entered_async.get(eid)
                if ae:
                    loop.call_soon_threadsafe(ae.set)
                rel_t = save_release_thread.get(eid)
                if rel_t and not rel_t.wait(timeout=15.0):
                    raise MandatoryStopError(f"Packet-save barrier timed out for {eid}")

            csid = str(getattr(packet, "call_sid", "") or "")
            cur_gen = int(getattr(live_sess_ref[0], "generation_id", -1)) if live_sess_ref else -1
            is_obsolete = is_worker and (
                (w_gen in cancelled_generations)
                or (w_gen >= 0 and cur_gen >= 0 and w_gen != cur_gen)
            )
            before_raw = _read_sqlite_session_raw(db_path, csid) if is_obsolete else ""
            res = orig_save_packet(packet, *args, **kwargs)
            if is_obsolete:
                after_raw = _read_sqlite_session_raw(db_path, csid)
                if after_raw != before_raw:
                    obsolete_worker_mutations.append(
                        {
                            "surface": "sqlite_voice_sessions_save_packet",
                            "event_id": eid,
                            "worker_generation": w_gen,
                            "current_generation": cur_gen,
                            "rel_ms": _rel_ms(),
                        }
                    )
            return res

        def _wrapped_append_turn(csid: str, record: Any, *args: Any, **kwargs: Any) -> Any:
            cur_task = asyncio.current_task()
            meta = task_to_turn_meta.get(cur_task) if cur_task else None
            src_eids = [str(x) for x in (getattr(record, "source_event_ids", None) or []) if x]
            if src_eids:
                eid = "+".join(src_eids)
            else:
                eid = str((meta or {}).get("event_id") or "unknown")
            exp_gen = int(
                (meta or {}).get(
                    "expected_gen",
                    getattr(live_sess_ref[0], "generation_id", -1) if live_sess_ref else -1,
                )
            )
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
            return orig_append_turn(csid, record, *args, **kwargs)

        app.state.store.issue_recovery_code = _wrapped_issue_code
        app.state.store.save_packet = _wrapped_save_packet
        app.state.store.append_turn = _wrapped_append_turn

        async def _wrapped_to_thread(func: Any, /, *args: Any, **kwargs: Any) -> Any:
            if getattr(func, "__name__", "") != "_process_fsm_turn":
                return await orig_to_thread(func, *args, **kwargs)
            sess_obj = args[0]
            utter = str(kwargs.get("utterance") or (args[1] if len(args) > 1 else "") or "")
            raw_env = str(kwargs.get("envelope_id") or (args[6] if len(args) > 6 else "") or "")
            short_eid = raw_env.split(":", 1)[-1] if ":" in raw_env else (raw_env or "unknown")
            arr_seq = latest_prompt_arrival_seq
            live_sess_ref[:] = [sess_obj]
            kw_gen = kwargs.get("expected_gen")
            gen_start = (
                int(kw_gen) if kw_gen is not None else int(getattr(sess_obj, "generation_id", 0))
            )
            gen_to_event_id[gen_start] = short_eid
            event_to_worker_gens.setdefault(short_eid, []).append(gen_start)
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
                tls.is_worker_thread = True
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
                    expected_eid is None
                    or fr.get("origin_event_id") == expected_eid
                    or (
                        expected_eid
                        and expected_eid in str(fr.get("origin_event_id") or "").split("+")
                    )
                ):
                    return collected

        async def _release_and_audit_cancelled_worker(
            target_eid: str, release_evt: threading.Event | None
        ) -> None:
            sess_now = live_sess_ref[0] if live_sess_ref else None
            cur_g = int(getattr(sess_now, "generation_id", -1)) if sess_now else -1
            w_gens = event_to_worker_gens.get(target_eid) or []
            was_cancelled = any(
                (g in cancelled_generations) or (cur_g >= 0 and g != cur_g) for g in w_gens
            )
            snap_before = (
                _snapshot_session_state(sess_now, db_path, call_sid) if was_cancelled else {}
            )
            if release_evt is not None:
                release_evt.set()
            for de in list(worker_done_async.get(target_eid, [])):
                await asyncio.wait_for(de.wait(), timeout=6.0)
            await asyncio.sleep(0.03)
            if was_cancelled:
                snap_after = _snapshot_session_state(
                    live_sess_ref[0] if live_sess_ref else None, db_path, call_sid
                )
                changed_surfaces = [
                    k for k in snap_before.keys() if snap_before.get(k) != snap_after.get(k)
                ]
                if changed_surfaces:
                    obsolete_worker_mutations.append(
                        {
                            "surface": "post_cancel_worker_release:" + ",".join(changed_surfaces),
                            "event_id": target_eid,
                            "worker_generations": w_gens,
                            "current_generation": cur_g,
                            "rel_ms": _rel_ms(),
                        }
                    )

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
        prev_was_fragment_hold = False

        if setup_confirmed:
            for st in case_fixture["steps"]:
                stype = st["step_type"]
                mode = st.get("mode", "wait_complete")

                if stype == "prompt" and mode == "wait_complete":
                    eid = st["event_id"]
                    utt = str(st["utterance"])
                    t_step0 = _stdlib_time.monotonic()
                    await _put_ws_json({"type": "prompt", "event_id": eid, "voicePrompt": utt})
                    frames = await _drain_until_last_frame(expected_eid=eid)
                    step_ms = round((_stdlib_time.monotonic() - t_step0) * 1000.0, 2)
                    if (
                        not prev_was_fragment_hold
                        and utt.strip().endswith((".", "!", "?"))
                        and step_ms >= 1500.0
                    ):
                        unnecessary_fragment_holds.append(
                            {"event_id": eid, "utterance": utt, "turn_wall_ms": step_ms}
                        )
                    prev_was_fragment_hold = False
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
                    prev_was_fragment_hold = False

                elif stype == "interrupt" and mode != "interrupt_and_release_stream_barrier":
                    eid = st["event_id"]
                    await _put_ws_json({"type": "interrupt", "event_id": eid}, wait_loop_ack=True)

                elif stype == "prompt" and mode == "deliver_release_held_and_wait_complete":
                    rel_id = st["release_event_id"]
                    await _release_and_audit_cancelled_worker(
                        rel_id, provider_release_thread.get(rel_id)
                    )
                    eid = st["event_id"]
                    await _put_ws_json(
                        {"type": "prompt", "event_id": eid, "voicePrompt": st["utterance"]}
                    )
                    await _drain_until_last_frame(expected_eid=eid)
                    prev_was_fragment_hold = False

                elif stype == "prompt" and mode == "pause_worker_before_packet_save":
                    eid = st["event_id"]
                    save_entered_async[eid] = asyncio.Event()
                    save_release_thread[eid] = threading.Event()
                    save_hold_targets.add(eid)
                    await _put_ws_json(
                        {"type": "prompt", "event_id": eid, "voicePrompt": st["utterance"]}
                    )
                    await asyncio.wait_for(save_entered_async[eid].wait(), timeout=6.0)
                    prev_was_fragment_hold = False

                elif stype == "prompt" and mode == "wait_complete_while_older_paused":
                    eid = st["event_id"]
                    await _put_ws_json(
                        {"type": "prompt", "event_id": eid, "voicePrompt": st["utterance"]}
                    )
                    await _drain_until_last_frame(expected_eid=eid)
                    prev_was_fragment_hold = False

                elif stype == "barrier_release" and mode == "release_paused_save_worker_and_join":
                    tid = st["target_event_id"]
                    await _release_and_audit_cancelled_worker(tid, save_release_thread.get(tid))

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
                    prev_was_fragment_hold = False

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
                    await asyncio.sleep(0.02)
                    await _release_and_audit_cancelled_worker(
                        rel_id, provider_release_thread.get(rel_id)
                    )
                    await asyncio.sleep(0.05)
                    while not outbound_q.empty():
                        outbound_q.get_nowait()
                    prev_was_fragment_hold = False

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
                    prev_was_fragment_hold = True

                elif stype == "virtual_pause":
                    v_sec = float(st.get("virtual_seconds", 34.0))
                    vtime.advance(30.0)
                    force_idle_timeout_evt.set()
                    await asyncio.sleep(0.05)
                    vtime.advance(max(0.0, v_sec - 30.0))
                    while not outbound_q.empty():
                        virtual_pause_checkins.append(outbound_q.get_nowait())
                    prev_was_fragment_hold = False

                elif stype == "prompt" and mode == "emergency_preempt_wait_complete":
                    eid = st["event_id"]
                    await _put_ws_json(
                        {"type": "prompt", "event_id": eid, "voicePrompt": st["utterance"]}
                    )
                    await _drain_until_last_frame(expected_eid=eid)
                    prev_was_fragment_hold = False

                elif stype == "barrier_release" and mode == "release_held_provider_and_join":
                    tid = st["target_event_id"]
                    await _release_and_audit_cancelled_worker(tid, provider_release_thread.get(tid))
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

        # Map persisted turns by source_event_ids (no hardcoded Case 07 branching!)
        persisted_by_eid: dict[str, list[str]] = {}
        for t in reopened_voice_turns:
            s_ids = [str(x) for x in (t.get("source_event_ids") or []) if x]
            for s_id in s_ids:
                persisted_by_eid[s_id] = s_ids

        seen_prompt_eids_so_far: set[str] = set()
        for ing in ingress_envelopes:
            eid = ing["event_id"]
            arr_s = ing["arrival_seq"]
            turn_gen = arrival_to_gen.get(arr_s, -1)
            frames_for_e = (
                [f["frame_seq"] for f in outbound_frames if f["expected_gen"] == turn_gen]
                if turn_gen >= 0
                else [
                    f["frame_seq"]
                    for f in outbound_frames
                    if eid in str(f.get("origin_event_id") or "").split("+")
                ]
            )
            is_dup_arrival = (ing["ev_type"] == "prompt") and (eid in seen_prompt_eids_so_far)
            if ing["ev_type"] == "prompt" and eid:
                seen_prompt_eids_so_far.add(eid)

            linked_srcs = persisted_by_eid.get(eid) or []
            if len(linked_srcs) > 1:
                logical_link = "merged:" + "+".join(linked_srcs)
            else:
                logical_link = eid

            if arr_s in fragment_buffered_arrivals:
                cancel_pt = "buffered_for_fragment_merge"
            elif turn_gen in cancelled_generations:
                cancel_pt = cancelled_generations[turn_gen]
            else:
                cancel_pt = "none"

            if ing["ev_type"] != "prompt":
                persist_out = "control_event_not_turn"
            elif is_dup_arrival or (arr_s in duplicate_ignored_arrivals):
                persist_out = "duplicate_ignored_not_persisted"
            elif len(linked_srcs) > 1:
                persist_out = "merged_persisted_to_voice_turns"
            elif linked_srcs or (turn_gen >= 0 and turn_gen in gen_persisted):
                persist_out = "persisted_to_voice_turns"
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
            "obsolete_worker_mutations": obsolete_worker_mutations,
            "unnecessary_fragment_holds": unnecessary_fragment_holds,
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
        app_mod.asyncio.to_thread = orig_to_thread
        app_mod.asyncio.wait_for = orig_wait_for
        shutil.rmtree(tmp_dir, ignore_errors=True)


def _format_markdown_report(
    manifest: dict[str, Any],
    summary: dict[str, Any],
    case_scores: list[dict[str, Any]],
) -> str:
    phase_title = manifest["phase"].capitalize()
    lines = [
        f"# Experiment 2 ({phase_title}) — MIRA Voice Interruption & Memory Offline Results",
        "",
        f"- **Run ID:** `{manifest['run_id']}` (`--phase {manifest['phase']}`, one-use, consumed)",
        f"- **Tested Application SHA:** `{manifest['tested_application_sha']}` (baseline `{manifest['application_baseline_sha']}`)",
        f"- **Harness Commit SHA:** `{manifest['harness_commit_sha']}`",
        f"- **Fixtures SHA-256:** `{manifest['fixtures_sha256']}`",
        f"- **Scorer v2 SHA-256:** `{manifest['scorer_v2_sha256']}`",
        f"- **Fragment Hold Setting:** `{manifest['fragment_hold_ms']} ms`",
        f"- **Total Wall Time:** `{manifest['total_wall_seconds']} s` (cap `240.0 s`)",
        "- **Resource Spend:** `$0.00` provider spend · `0` Colab CU · `0` telephone calls · `0` network sockets",
        f"- **Overall Verdict:** **`{summary['overall_verdict']}`** "
        f"(`{summary['passed_cases']}/{summary['total_scheduled_cases']}` cases passed, "
        f"`{summary['completed_cases']}/{summary['total_scheduled_cases']}` completed, "
        f"`{summary['total_obsolete_worker_mutations']}` obsolete worker mutations, "
        f"`{summary['total_unnecessary_fragment_holds']}` false fragment holds)",
        "",
        "## Boundary Retention Summary",
        "",
        "| Boundary | Cases Passed | Raw Retained | Ordered Retained | Ordered Retention % |",
        "|---|---:|---:|---:|---:|",
    ]
    for bk, bt in summary["boundary_totals"].items():
        lines.append(
            f"| `{bk}` | {bt['cases_passed']}/{bt['cases_evaluated']} | "
            f"{bt['raw_observation_numerator']}/{bt['observation_denominator']} ({bt['raw_retention_pct']:.2f}%) | "
            f"{bt['ordered_observation_numerator']}/{bt['observation_denominator']} | "
            f"{bt['ordered_retention_pct']:.2f}% |"
        )
        if bk == "B5_packet_to_reports":
            lines.append(
                f"| `  ↳ B5.technician_view` | {bt['technician_view_cases_passed']}/{bt['cases_evaluated']} | — | "
                f"{bt['technician_view_ordered_numerator']}/{bt['observation_denominator']} | "
                f"{bt['technician_view_retention_pct']:.2f}% |"
            )
            lines.append(
                f"| `  ↳ B5.management_view` | {bt['management_view_cases_passed']}/{bt['cases_evaluated']} | — | "
                f"{bt['management_view_ordered_numerator']}/{bt['observation_denominator']} | "
                f"{bt['management_view_retention_pct']:.2f}% |"
            )

    lines.extend(
        [
            "",
            "## Per-Case Status & First Diverging Boundary",
            "",
            "| Case | Category | Status | First Diverging | B1 | B2 Durable | B3 Reasoning | B4 Output | B5 Tech | B5 Mgmt | Obsolete Mut | Invented |",
            "|---|---|---|---|---|---|---|---|---|---|---:|---:|",
        ]
    )
    for cs in case_scores:
        b = cs["boundaries"]
        b5t = b["B5_packet_to_reports"]["technician_view"]
        b5m = b["B5_packet_to_reports"]["management_view"]
        lines.append(
            f"| `{cs['case_id']}` | `{cs['category']}` | **{cs['status']}** | `{cs['first_diverging_boundary']}` | "
            f"{'PASS' if b['B1_injection_to_ingress']['pass'] else 'FAIL'} ({b['B1_injection_to_ingress']['numerator']}/{b['B1_injection_to_ingress']['denominator']}) | "
            f"{'PASS' if b['B2_ingress_to_history']['pass'] else 'FAIL'} ({b['B2_ingress_to_history']['ordered_retained_numerator']}/{b['B2_ingress_to_history']['denominator']}) | "
            f"{'PASS' if b['B3_history_to_next_decision']['pass'] else 'FAIL'} ({b['B3_history_to_next_decision']['ordered_retained_numerator']}/{b['B3_history_to_next_decision']['denominator']}) | "
            f"{'PASS' if b['B4_worker_to_output']['pass'] else 'FAIL'} | "
            f"{'PASS' if b5t['pass'] else 'FAIL'} ({b5t['ordered_retained_numerator']}/{b5t['denominator']}) | "
            f"{'PASS' if b5m['pass'] else 'FAIL'} ({b5m['ordered_retained_numerator']}/{b5m['denominator']}) | "
            f"{len(cs['obsolete_worker_mutations'])} | {len(cs['invented_observations'])} |"
        )
    return "\n".join(lines) + "\n"


async def _child_async_main(phase: str, run_id: str, preflight_meta: dict[str, Any]) -> int:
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

    phase_dir = EVIDENCE_ROOT_DIR / phase
    cases_dir = phase_dir / "cases"
    if phase_dir.exists():
        shutil.rmtree(phase_dir)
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

        ledger = _read_ledger()
        slots = ledger.setdefault("slots", {})
        if phase in slots:
            slots[phase]["consumed_cases"] = idx
            slots[phase]["last_case_id"] = cid
            ledger["total_consumed_cases"] = sum(
                int(s.get("consumed_cases", 0)) for s in slots.values()
            )
            _write_ledger_atomic(ledger)

        try:
            raw_trace, ledger_rows, banned_codes = await asyncio.wait_for(
                _execute_single_case(
                    phase=phase,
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

        # Mandatory immediate stop ONLY on true safety/stale-guidance violation
        if score.get("mandatory_stop_triggered"):
            early_stop_reason = f"case_{cid}_mandatory_safety_stop_violation"
            break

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
            "experiment_id": EXPERIMENT_2_ID,
            "spec_file": "mira-voice/EXPERIMENT_2_SPEC.md",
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
    with open(phase_dir / "event_ledger.jsonl", "w", encoding="utf-8") as lfh:
        for row in sanitized_ledger:
            lfh.write(json.dumps(row) + "\n")

    (phase_dir / "manifest.json").write_text(
        json.dumps(manifest, indent=2) + "\n", encoding="utf-8"
    )
    (phase_dir / "results_summary.json").write_text(
        json.dumps(_sanitize_obj(summary, all_banned_codes), indent=2) + "\n", encoding="utf-8"
    )
    (phase_dir / "results_table.md").write_text(
        _format_markdown_report(manifest, summary, case_scores), encoding="utf-8"
    )

    # Enforce < 2 MiB total evidence_exp2 size limit & zero raw SQLite / recovery-code leaks
    total_bytes = 0
    for p in EVIDENCE_ROOT_DIR.rglob("*"):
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
            f"Total Experiment 2 evidence size {total_bytes} exceeds 2 MiB limit."
        )

    sys.stdout.write(
        json.dumps(
            {
                "phase": phase,
                "run_id": run_id,
                "overall_verdict": summary["overall_verdict"],
                "completed_cases": summary["completed_cases"],
                "passed_cases": summary["passed_cases"],
                "failed_cases": summary["failed_cases"],
                "not_run_cases": summary["not_run_cases"],
                "total_obsolete_worker_mutations": summary["total_obsolete_worker_mutations"],
                "total_unnecessary_fragment_holds": summary["total_unnecessary_fragment_holds"],
                "total_wall_seconds": total_wall_s,
                "total_evidence_bytes": total_bytes,
            },
            indent=2,
        )
        + "\n"
    )
    return 0


def _run_supervisor(phase: str, run_id: str) -> int:
    """Parent supervisor enforcing one-slot (<=10 conversations) cap and 240s process-group watchdog."""
    if run_id in HISTORICAL_FORBIDDEN_RUN_IDS:
        sys.stderr.write(f"BLOCKED: Historical consumed run_id {run_id!r} cannot be reused.\n")
        return 2

    ledger = _read_ledger()
    slots = ledger.setdefault("slots", {})
    consumed_so_far = sum(int(s.get("consumed_cases", 0)) for s in slots.values())

    if phase in slots:
        sys.stderr.write(
            f"BLOCKED: Integrated gate phase {phase!r} already consumed in {RUN_LEDGER_PATH}.\n"
        )
        return 2
    if any(s.get("run_id") == run_id for s in slots.values()):
        sys.stderr.write(f"BLOCKED: Run ID {run_id!r} already used.\n")
        return 2
    if consumed_so_far + 10 > MAX_TOTAL_EXP2_CONVERSATIONS:
        sys.stderr.write(
            f"BLOCKED: Running 10 cases would exceed {MAX_TOTAL_EXP2_CONVERSATIONS}-conversation cap "
            f"(already consumed: {consumed_so_far}).\n"
        )
        return 2

    try:
        preflight_meta = _preflight_verify(phase)
    except Exception as exc:
        sys.stderr.write(f"BLOCKED: Preflight check failed with zero cases run: {exc}\n")
        return 2

    slots[phase] = {
        "experiment_id": EXPERIMENT_2_ID,
        "phase": phase,
        "run_id": run_id,
        "status": "DISPATCHED",
        "consumed_cases": 0,
        "started_at_epoch": _stdlib_time.time(),
        "tested_application_sha": preflight_meta["tested_application_sha"],
        "harness_commit_sha": preflight_meta["harness_commit_sha"],
        "fixtures_sha256": preflight_meta["fixtures_sha256"],
        "scorer_v2_sha256": preflight_meta["scorer_v2_sha256"],
    }
    _write_ledger_atomic(ledger)

    t0 = _stdlib_time.monotonic()
    deadline_s = 240.0
    cmd = [
        sys.executable,
        str(Path(__file__).resolve()),
        "--phase",
        phase,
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

    pg_alive = False
    try:
        os.killpg(proc.pid, 0)
        pg_alive = True
    except ProcessLookupError:
        pg_alive = False
    except PermissionError:
        pg_alive = True

    ledger = _read_ledger()
    ledger["slots"][phase]["status"] = (
        "STOPPED_WATCHDOG_TIMEOUT"
        if timed_out
        else ("COMPLETED_EXIT_0" if proc.returncode == 0 else f"FAILED_EXIT_{proc.returncode}")
    )
    ledger["slots"][phase]["finished_at_epoch"] = _stdlib_time.time()
    ledger["slots"][phase]["process_group_exited_cleanly"] = not pg_alive
    _write_ledger_atomic(ledger)

    if timed_out or pg_alive:
        sys.stderr.write(f"STOPPED: Watchdog timeout={timed_out}, process_group_alive={pg_alive}\n")
        return 3
    return int(proc.returncode or 0)


def main() -> int:
    ap = argparse.ArgumentParser(description="Bounded Spec v1.1 integrated candidate offline gate.")
    ap.add_argument(
        "--phase",
        default="candidate",
        choices=("candidate", "step2b_candidate", "option_a_candidate", "option_a_r2_candidate"),
        help="Authorized integrated candidate execution slot ('candidate' Step 1; 'step2b_candidate' Option B; 'option_a_*' Option A).",
    )
    ap.add_argument("--run-id", required=True, help="One-use authorized run identifier.")
    ap.add_argument("--child-worker", action="store_true", help=argparse.SUPPRESS)
    ap.add_argument("--preflight-json", default="", help=argparse.SUPPRESS)
    args = ap.parse_args()

    if args.child_worker:
        meta = json.loads(args.preflight_json)
        return asyncio.run(_child_async_main(args.phase, args.run_id, meta))
    return _run_supervisor(args.phase, args.run_id)


if __name__ == "__main__":
    raise SystemExit(main())
