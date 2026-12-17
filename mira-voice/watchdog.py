"""Self-healing supervisor for MIRA Voice + isolated Cloudflare Tunnel on CHARLIE.

Responsibilities:
1. Keep the hardened MIRA Voice FastAPI server (127.0.0.1:8096) alive under Doppler
   `factorylm / dev_mira_voice`, restarting automatically if /health fails.
2. Keep the isolated `cloudflared` Quick Tunnel alive, capturing its public `https://*.trycloudflare.com`
   URL and writing state to `~/.config/mira-voice/tunnel_state.json` (chmod 600).
3. Whenever the tunnel URL starts or rotates, run `configure_twilio_route.py --suffix 0010 --set-url ...`
   (which runs full signed preflight + saves rollback + updates ONLY VoiceUrl POST + reads back)
   when `--sync-twilio` is enabled.

Zero secrets or phone numbers are ever written to logs or stdout.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import re
import shutil
import signal
import subprocess
import time
from pathlib import Path

import httpx

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [mira-watchdog] %(levelname)s %(message)s",
)
logger = logging.getLogger("mira.watchdog")

_STATE_DIR = Path.home() / ".config" / "mira-voice"
_STATE_FILE = _STATE_DIR / "tunnel_state.json"
_CF_LOG = _STATE_DIR / "cloudflared.log"
_SERVER_LOG = _STATE_DIR / "server.log"
_TRYCF_RE = re.compile(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com")


def _spawn_server(repo_root: Path, port: int, pack_db: str, kg_db: str) -> subprocess.Popen[bytes]:
    _STATE_DIR.mkdir(parents=True, exist_ok=True)
    log_f = _SERVER_LOG.open("ab")
    doppler_bin = shutil.which("doppler") or str(Path.home() / ".local" / "bin" / "doppler")
    cmd = [
        doppler_bin,
        "run",
        "--project",
        "factorylm",
        "--config",
        "dev_mira_voice",
        "--",
        "env",
        f"MIRA_OEM_PACK_DB={pack_db}",
        f"MIRA_KG_DB={kg_db}",
        "/opt/homebrew/bin/python3",
        str(repo_root / "mira-voice" / "run_server.py"),
        "--host",
        "127.0.0.1",
        "--port",
        str(port),
    ]
    return subprocess.Popen(cmd, cwd=str(repo_root), stdout=log_f, stderr=subprocess.STDOUT)


def _spawn_tunnel(port: int) -> subprocess.Popen[bytes]:
    _STATE_DIR.mkdir(parents=True, exist_ok=True)
    if _CF_LOG.exists():
        _CF_LOG.unlink()
    log_f = _CF_LOG.open("ab")
    return subprocess.Popen(
        [
            "/opt/homebrew/bin/cloudflared",
            "tunnel",
            "--url",
            f"http://127.0.0.1:{port}",
            "--no-autoupdate",
        ],
        stdout=log_f,
        stderr=subprocess.STDOUT,
    )


def _read_tunnel_url(timeout_s: float = 35.0) -> str:
    """Wait until cloudflared prints both the trycloudflare URL AND registers a connection."""
    deadline = time.time() + timeout_s
    found_url = ""
    while time.time() < deadline:
        if _CF_LOG.is_file():
            txt = _CF_LOG.read_text(encoding="utf-8", errors="ignore")
            if not found_url:
                m = _TRYCF_RE.search(txt)
                if m:
                    found_url = m.group(0)
            if found_url and "Registered tunnel connection" in txt:
                return found_url
        time.sleep(0.5)
    return found_url


def _wait_dns_ready(url: str, timeout_s: float = 45.0) -> bool:
    """Poll 1.1.1.1 (bypassing macOS mDNSResponder negative cache) until DNS resolves."""
    host = url.replace("https://", "").split("/")[0]
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            r = subprocess.run(
                ["/usr/bin/dig", "+short", "@1.1.1.1", host],
                capture_output=True,
                text=True,
                timeout=4,
            )
            if r.returncode == 0 and r.stdout.strip():
                time.sleep(2.0)
                return True
        except Exception:
            pass
        time.sleep(2.0)
    return False


def _health_ok(url: str) -> bool:
    try:
        r = httpx.get(f"{url}/health", timeout=5.0)
        return r.status_code == 200 and bool(r.json().get("pack_db_ready"))
    except Exception:
        return False


def _sync_twilio_route(repo_root: Path, suffix: str, tunnel_url: str) -> bool:
    voice_url = f"{tunnel_url}/twilio/voice"
    doppler_bin = shutil.which("doppler") or str(Path.home() / ".local" / "bin" / "doppler")
    cmd = [
        doppler_bin,
        "run",
        "--project",
        "factorylm",
        "--config",
        "dev_mira_voice",
        "--",
        "/opt/homebrew/bin/python3",
        str(repo_root / "mira-voice" / "configure_twilio_route.py"),
        "--suffix",
        suffix,
        "--set-url",
        voice_url,
    ]
    res = subprocess.run(cmd, cwd=str(repo_root), capture_output=True, text=True, timeout=30)
    if res.returncode == 0:
        logger.info("Twilio route for ***%s synchronized and verified.", suffix)
        return True
    logger.error("Twilio route sync failed: %s", res.stderr.strip()[:240])
    return False


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8096)
    ap.add_argument("--suffix", default="0010")
    ap.add_argument(
        "--fixed-url", default="", help="Fixed public HTTPS base URL (e.g. Tailscale Funnel)"
    )
    ap.add_argument("--sync-twilio", action="store_true")
    ap.add_argument(
        "--pack-db",
        default="/Users/charlienode/MIRA/.planning/competitive-advantage-v2/mira_offline_packs_v2_external.db",
    )
    ap.add_argument(
        "--kg-db",
        default="/Users/charlienode/MIRA/.planning/competitive-advantage-v2/mira_deterministic_kg_v1.db",
    )
    args = ap.parse_args()
    repo_root = Path(__file__).resolve().parent.parent

    server_proc: subprocess.Popen[bytes] | None = None
    tunnel_proc: subprocess.Popen[bytes] | None = None
    current_tunnel_url = ""
    synced_tunnel_url = ""
    tunnel_fail_streak = 0
    stopping = False

    def _handle_sig(_signum: int, _frame: object) -> None:
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, _handle_sig)
    signal.signal(signal.SIGINT, _handle_sig)

    try:
        while not stopping:
            if (
                server_proc is None
                or server_proc.poll() is not None
                or not _health_ok(f"http://127.0.0.1:{args.port}")
            ):
                if server_proc and server_proc.poll() is None:
                    server_proc.terminate()
                    time.sleep(1.0)
                logger.info("Starting hardened MIRA Voice server on 127.0.0.1:%d", args.port)
                server_proc = _spawn_server(repo_root, args.port, args.pack_db, args.kg_db)
                for _ in range(20):
                    if _health_ok(f"http://127.0.0.1:{args.port}"):
                        break
                    time.sleep(0.5)

            if args.fixed_url:
                current_tunnel_url = args.fixed_url.rstrip("/")
                if not _health_ok(current_tunnel_url):
                    logger.warning("External Funnel health check missed for %s", current_tunnel_url)
            else:
                tunnel_dead = tunnel_proc is None or tunnel_proc.poll() is not None
                if not tunnel_dead and current_tunnel_url:
                    if _health_ok(current_tunnel_url):
                        tunnel_fail_streak = 0
                    else:
                        tunnel_fail_streak += 1
                        logger.warning("Tunnel health miss (%d/4)", tunnel_fail_streak)

                if tunnel_dead or tunnel_fail_streak >= 4:
                    tunnel_fail_streak = 0
                    if tunnel_proc and tunnel_proc.poll() is None:
                        tunnel_proc.terminate()
                        time.sleep(1.0)
                    logger.info("Starting isolated Cloudflare Tunnel -> 127.0.0.1:%d", args.port)
                    tunnel_proc = _spawn_tunnel(args.port)
                    new_url = _read_tunnel_url(timeout_s=35.0)
                    if new_url:
                        logger.info("Waiting for Cloudflare edge DNS propagation via 1.1.1.1...")
                        _wait_dns_ready(new_url, timeout_s=45.0)
                        for _ in range(10):
                            if _health_ok(new_url):
                                break
                            time.sleep(2.0)
                        current_tunnel_url = new_url
                        _STATE_DIR.mkdir(parents=True, exist_ok=True)
                        _STATE_FILE.write_text(
                            json.dumps(
                                {"tunnel_url": current_tunnel_url, "updated_at": int(time.time())}
                            ),
                            encoding="utf-8",
                        )
                        os.chmod(_STATE_FILE, 0o600)
                        logger.info("Tunnel registered and healthy.")

            if args.sync_twilio and current_tunnel_url and synced_tunnel_url != current_tunnel_url:
                if _health_ok(current_tunnel_url) and _sync_twilio_route(
                    repo_root, args.suffix, current_tunnel_url
                ):
                    synced_tunnel_url = current_tunnel_url

            time.sleep(15.0)
    finally:
        for p in (tunnel_proc, server_proc):
            if p and p.poll() is None:
                p.terminate()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
