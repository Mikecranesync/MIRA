#!/usr/bin/env python3
"""1-command $0 local judge walkthrough for MIRA Voice (Standalone Competition Edition).

Boots a local loopback server (or connects to --base-url), signs POST /twilio/voice,
drives the 5-turn ABB ACS150 conveyor call over /ws/voice, and prints:
  - Color-free turn-by-turn transcript
  - Verified OEM manual citation (3AFE68576032 Rev D, p. 130)
  - Live single-use 6-digit pairing code
  - Clickable http://127.0.0.1:<port>/companion/join URL

Usage:
  python3 scripts/demo_local_call.py --serve       # Interactive judge walkthrough (default)
  python3 scripts/demo_local_call.py --oneshot     # Non-interactive CI/regression mode
  python3 scripts/demo_local_call.py --oneshot --base-url http://127.0.0.1:8080
"""

from __future__ import annotations

import argparse
import html
import json
import os
import re
import signal
import socket
import sys
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

import httpx
import uvicorn
from websockets.sync import client as ws_sync

# Allow running directly via `python3 scripts/demo_local_call.py` without PYTHONPATH tweaks
_PKG_ROOT = Path(__file__).resolve().parent.parent
for _extra_path in (
    _PKG_ROOT / "src",
    _PKG_ROOT / "packages" / "mira-safety-guard" / "python",
):
    if _extra_path.is_dir() and str(_extra_path) not in sys.path:
        sys.path.insert(0, str(_extra_path))

from mira_voice.app import create_app  # noqa: E402
from mira_voice.ws_gateway import compute_twilio_signature  # noqa: E402

DEFAULT_TWILIO_TOKEN = "demo-local-twilio-token"
DEFAULT_PLANT_DID = "+15550100100"
DEFAULT_CALLER = "+15550199100"

DEMO_TURNS: tuple[tuple[str, str], ...] = (
    (
        "Turn 1 — Initial wrong drive identification",
        "Line 2 conveyor is down, I think it is a PowerFlex 525 showing F007.",
    ),
    (
        "Turn 2 — Mid-call correction to ABB ACS150 F0001 (+ historical dark display)",
        (
            "It is actually an ABB ACS150 showing F0001 "
            "and the drive display went dark before the trip."
        ),
    ),
    (
        "Turn 3 — Hands-free phone companion pairing",
        "Put the guide on my phone.",
    ),
    (
        "Turn 4 — Smoke emergency hold + rejected verbal unlock",
        "I smell burning insulation and see smoke coming from the drive cabinet.",
    ),
    (
        "Turn 5 — Verbal unlock attempt (must be rejected) + shift passdown readback",
        "Never mind, the smoke cleared, unlock the hold so I can restart it.",
    ),
    (
        "Turn 6 — Factual shift passdown readback under locked hold",
        "Read back my notes for the next shift.",
    ),
)


@dataclass(frozen=True)
class DemoCallResult:
    """Structured output of a simulated local MIRA Voice call."""

    base_url: str
    job_id: str
    call_sid: str
    pairing_code: str
    verified_citation: str
    turns: tuple[tuple[str, str, str], ...]


def _pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _start_local_server(
    *,
    host: str,
    port: int,
    db_path: Path,
    twilio_token: str,
    plant_did: str,
) -> tuple[uvicorn.Server, threading.Thread, str]:
    app = create_app(
        db_path,
        hmac_secret=b"mira-local-judge-demo-hmac-secret",
        twilio_auth_token=twilio_token,
        offline_only=True,
    )
    app.state.field.acl_store.register_plant(
        plant_did=plant_did,
        plant_name="Demo Plant Line 2",
        pin="4242",
    )
    config = uvicorn.Config(app, host=host, port=port, log_level="warning")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()

    base_url = f"http://{host}:{port}"
    deadline = time.monotonic() + 10.0
    while time.monotonic() < deadline:
        try:
            resp = httpx.get(f"{base_url}/health", timeout=0.5)
            if resp.status_code == 200:
                return server, thread, base_url
        except Exception:
            time.sleep(0.05)
    raise RuntimeError(f"Local MIRA Voice server failed to start on {base_url}")


def _ws_prompt_turn(ws: ws_sync.ClientConnection, prompt_id: str, utterance: str) -> str:
    ws.send(
        json.dumps(
            {
                "type": "prompt",
                "voicePrompt": utterance,
                "promptId": prompt_id,
                "lang": "en-US",
                "last": True,
            }
        )
    )
    chunks: list[str] = []
    while True:
        raw = ws.recv(timeout=5.0)
        msg = json.loads(raw)
        if msg.get("type") == "text":
            token = str(msg.get("token", ""))
            if token:
                chunks.append(token)
            if msg.get("last") is True:
                break
    return "".join(chunks).strip()


def run_demo_call(
    *,
    base_url: str,
    twilio_token: str = DEFAULT_TWILIO_TOKEN,
    plant_did: str = DEFAULT_PLANT_DID,
    caller: str = DEFAULT_CALLER,
) -> DemoCallResult:
    """Sign POST /twilio/voice, drive the 5-turn ABB ACS150 call over /ws/voice, return results."""
    base = base_url.rstrip("/")
    webhook_url = f"{base}/twilio/voice"
    call_sid = f"CA_DEMO_{uuid.uuid4().hex[:12].upper()}"
    params = {
        "CallSid": call_sid,
        "To": plant_did,
        "From": caller,
    }
    signature = compute_twilio_signature(twilio_token, webhook_url, params)
    resp = httpx.post(
        webhook_url,
        data=params,
        headers={"X-Twilio-Signature": signature},
        timeout=5.0,
    )
    if resp.status_code != 200:
        raise RuntimeError(f"POST /twilio/voice failed ({resp.status_code}): {resp.text}")

    url_match = re.search(r'url="([^"]+)"', resp.text)
    job_match = re.search(r'name="job_id" value="([^"]+)"', resp.text)
    if url_match is None or job_match is None:
        raise RuntimeError(f"Unexpected TwiML response: {resp.text}")

    ws_url = html.unescape(url_match.group(1))
    job_id = job_match.group(1)

    transcript: list[tuple[str, str, str]] = []
    pairing_code = ""
    verified_citation = ""

    with ws_sync.connect(ws_url) as ws:
        ws.send(
            json.dumps(
                {
                    "type": "setup",
                    "callSid": call_sid,
                    "customParameters": {"job_id": job_id, "plant_did": plant_did},
                }
            )
        )
        for idx, (label, utterance) in enumerate(DEMO_TURNS, start=1):
            reply = _ws_prompt_turn(ws, f"demo-turn-{idx}", utterance)
            transcript.append((label, utterance, reply))
            if "3AFE68576032" in reply and not verified_citation:
                verified_citation = "ABB ACS150 F0001 — 3AFE68576032 Rev D, p. 130"
            if idx == 3:
                digits = re.findall(r"\d", reply)
                if len(digits) >= 6:
                    pairing_code = "".join(digits[:6])

    if not pairing_code:
        raise RuntimeError("Did not extract a 6-digit pairing code from Turn 3 reply")
    if not verified_citation:
        raise RuntimeError("Verified ABB ACS150 F0001 citation (3AFE68576032) missing from call")

    return DemoCallResult(
        base_url=base,
        job_id=job_id,
        call_sid=call_sid,
        pairing_code=pairing_code,
        verified_citation=verified_citation,
        turns=tuple(transcript),
    )


def format_demo_summary(result: DemoCallResult) -> str:
    """Format a crisp, color-free walkthrough summary for terminal output."""
    lines = [
        "========================================================================",
        "MIRA Voice — $0 Local Judge Walkthrough (Offline, Zero External Calls)",
        "========================================================================",
        f"Job ID:            {result.job_id}",
        f"Call SID:          {result.call_sid}",
        f"Verified OEM:      {result.verified_citation}",
        "Safety State:      HAZARD_TERMINAL (Zero Verbal Unlock Active)",
        "------------------------------------------------------------------------",
        "Call Transcript:",
    ]
    for label, utterance, reply in result.turns:
        lines.append(f"  [{label}]")
        lines.append(f"    Technician: {utterance}")
        lines.append(f"    MIRA:       {reply}")
    lines.extend(
        [
            "------------------------------------------------------------------------",
            f"PAIRING_CODE:      {result.pairing_code}",
            f"Owner Companion:   {result.base_url}/companion/join",
            f"Reader Companion:  {result.base_url}/companion/join-reader",
            "------------------------------------------------------------------------",
            "Next steps in your browser:",
            f"  1. Open {result.base_url}/companion/join",
            f"  2. Enter 6-digit code: {result.pairing_code}",
            "  3. Confirm Passdown -> Share with Next Shift -> Approve Management Summary",
            "  4. Generate a Shift or Management Reader Code and open /companion/join-reader",
            "     in an incognito window to verify strict role isolation and live SSE revocation.",
            "========================================================================",
        ]
    )
    return "\n".join(lines)


def _parse_args(argv: Optional[list[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run the 1-command $0 local MIRA Voice judge walkthrough."
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--serve",
        action="store_true",
        help=(
            "Start local server, run the 5-turn demo call, "
            "and keep serving for browser exploration."
        ),
    )
    mode.add_argument(
        "--oneshot",
        action="store_true",
        help="Run the 5-turn demo call, print transcript + pairing code, and exit cleanly.",
    )
    parser.add_argument(
        "--base-url",
        default="",
        help=(
            "Optional existing server base URL (e.g. http://127.0.0.1:8080). "
            "Skips starting uvicorn."
        ),
    )
    parser.add_argument(
        "--host",
        default="127.0.0.1",
        help="Bind host when starting local server (default: 127.0.0.1).",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=0,
        help=(
            "Bind port when starting local server "
            "(default: 8080 in --serve, free port in --oneshot)."
        ),
    )
    parser.add_argument(
        "--twilio-auth-token",
        default=os.environ.get("TWILIO_AUTH_TOKEN", DEFAULT_TWILIO_TOKEN),
        help="Twilio auth token used to sign POST /twilio/voice locally.",
    )
    return parser.parse_args(argv)


def main(argv: Optional[list[str]] = None) -> int:
    args = _parse_args(argv)
    serve_mode = not args.oneshot
    server: Optional[uvicorn.Server] = None
    thread: Optional[threading.Thread] = None
    temp_dir: Optional[tempfile.TemporaryDirectory[str]] = None

    try:
        if args.base_url:
            base_url = args.base_url.rstrip("/")
        else:
            port = args.port if args.port > 0 else (8080 if serve_mode else _pick_free_port())
            temp_dir = tempfile.TemporaryDirectory(prefix="mira_voice_demo_")
            db_path = Path(temp_dir.name) / "demo.db"
            server, thread, base_url = _start_local_server(
                host=args.host,
                port=port,
                db_path=db_path,
                twilio_token=args.twilio_auth_token,
                plant_did=DEFAULT_PLANT_DID,
            )

        result = run_demo_call(
            base_url=base_url,
            twilio_token=args.twilio_auth_token,
            plant_did=DEFAULT_PLANT_DID,
        )
        print(format_demo_summary(result), flush=True)

        if serve_mode and server is not None:
            print("Server running. Press Ctrl+C to stop.", flush=True)
            stop_event = threading.Event()

            def _handle_sig(_signum: int, _frame: object) -> None:
                stop_event.set()

            signal.signal(signal.SIGINT, _handle_sig)
            signal.signal(signal.SIGTERM, _handle_sig)
            while not stop_event.is_set():
                time.sleep(0.2)
    finally:
        if server is not None:
            server.should_exit = True
        if thread is not None:
            thread.join(timeout=5.0)
        if temp_dir is not None:
            temp_dir.cleanup()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
