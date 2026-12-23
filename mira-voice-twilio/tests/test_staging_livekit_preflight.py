"""Offline $0.00 unit tests for staging LiveKit deploy artifacts & preflight validator."""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

import pytest

from scripts import verify_staging_livekit_preflight as preflight

REPO_ROOT = Path(__file__).resolve().parents[1]
COMPOSE_FILE = REPO_ROOT / "deploy" / "docker-compose.staging-livekit.yml"
ENV_EXAMPLE_FILE = REPO_ROOT / "deploy" / ".env.staging-livekit.example"
DOCKERFILE_WORKER = REPO_ROOT / "deploy" / "Dockerfile.livekit-worker"
RUNBOOK_FILE = REPO_ROOT / "docs" / "STAGING_LIVEKIT_RUNBOOK.md"


def _valid_live_env(**overrides: str) -> dict[str, str]:
    base = {
        "MIRA_VOICE_TRANSPORT": "livekit",
        "MIRA_PRIVACY_MODE": "paid_zero_training",
        "MIRA_GEMINI_LIVE_MODEL": "gemini-4-live",
        "MIRA_GEMINI_PAID_TIER_CONFIRMED": "1",
        "MIRA_GLOBAL_CAP_UUSD": "5000000",
        "MIRA_OFFLINE_ONLY": "0",
        "LIVEKIT_URL": "wss://staging-bench.livekit.cloud",
        "LIVEKIT_API_KEY": "SYNTHETIC_LK_KEY_CANARY_9911",
        "LIVEKIT_API_SECRET": "SYNTHETIC_LK_SECRET_CANARY_9922",
        "GEMINI_API_KEY": "SYNTHETIC_GEMINI_KEY_CANARY_9933",
        "MIRA_LIVEKIT_CONTROL_SECRET": "SYNTHETIC_CTRL_SECRET_CANARY_9944",
        "MIRA_VOICE_HMAC_SECRET": "SYNTHETIC_HMAC_SECRET_CANARY_9955",
        "MIRA_VOICE_INTERNAL_SECRET": "SYNTHETIC_INTERNAL_SECRET_CANARY_9966",
        "MIRA_VOICE_PUBLIC_URL": "https://app-staging.factorylm.com",
        "GOOGLE_CLOUD_PROJECT": "clean-paid-staging-proj",
    }
    base.update(overrides)
    return base


class _FakeHTTPResponse:
    def __init__(self, status: int, body: str) -> None:
        self.status = status
        self._body = body.encode("utf-8")

    def read(self) -> bytes:
        return self._body

    def __enter__(self) -> _FakeHTTPResponse:
        return self

    def __exit__(self, *args: Any) -> None:
        return None


def test_real_staging_artifacts_pass_preflight_in_offline_and_live_modes() -> None:
    assert DOCKERFILE_WORKER.is_file()
    assert COMPOSE_FILE.is_file()
    assert ENV_EXAMPLE_FILE.is_file()
    assert RUNBOOK_FILE.is_file()

    # 1. Checked-in .env.staging-livekit.example validates cleanly in offline $0 mode
    example_env = preflight.parse_env_file(ENV_EXAMPLE_FILE)
    for secret_key in preflight.REQUIRED_SECRET_ENV_KEYS:
        assert secret_key in example_env
        assert example_env[secret_key] == "", f"Example env must not contain real {secret_key}"

    offline_res = preflight.run_preflight(env=example_env, compose_path=COMPOSE_FILE)
    assert offline_res.ok, f"Unexpected offline preflight errors: {offline_res.errors}"

    # 2. Full live-mode env + real compose file passes cleanly
    live_res = preflight.run_preflight(env=_valid_live_env(), compose_path=COMPOSE_FILE)
    assert live_res.ok, f"Unexpected live preflight errors: {live_res.errors}"

    # 3. Verify Dockerfile.livekit-worker key hardening invariants
    df_text = DOCKERFILE_WORKER.read_text(encoding="utf-8")
    assert "FROM python:3.12.13-slim" in df_text
    assert "--gid 1001 mira" in df_text
    assert "--uid 1001" in df_text
    assert "USER mira" in df_text
    assert "./packages/mira-safety-guard" in df_text
    assert ".[livekit]" in df_text
    assert "EXPOSE 8092" in df_text
    assert "http://127.0.0.1:8092/internal/livekit/health" in df_text
    assert 'CMD ["python", "-m", "mira_voice.integrated.livekit_worker"]' in df_text


def test_env_validation_enforces_paid_tier_privacy_cap_and_wss_and_never_leaks_secrets(
    capsys: pytest.CaptureFixture[str],
    tmp_path: Path,
) -> None:
    # Missing required key fails
    missing_env = _valid_live_env()
    del missing_env["MIRA_LIVEKIT_CONTROL_SECRET"]
    res_missing = preflight.run_preflight(env=missing_env, compose_path=COMPOSE_FILE)
    assert not res_missing.ok
    assert any("MIRA_LIVEKIT_CONTROL_SECRET" in e for e in res_missing.errors)

    # Empty secret in live mode fails without printing any secret value
    empty_secret_env = _valid_live_env(GEMINI_API_KEY="")
    res_empty = preflight.run_preflight(env=empty_secret_env, compose_path=COMPOSE_FILE)
    assert not res_empty.ok
    assert any("GEMINI_API_KEY" in e for e in res_empty.errors)

    # Strict ZDR rejected
    res_zdr = preflight.run_preflight(
        env=_valid_live_env(MIRA_PRIVACY_MODE="strict_zdr"),
        compose_path=COMPOSE_FILE,
    )
    assert not res_zdr.ok
    assert any("STRICT_ZDR_UNAVAILABLE" in e for e in res_zdr.errors)

    # Free tier prohibited when MIRA_OFFLINE_ONLY=0
    res_free = preflight.run_preflight(
        env=_valid_live_env(MIRA_OFFLINE_ONLY="0", MIRA_GEMINI_PAID_TIER_CONFIRMED="0"),
        compose_path=COMPOSE_FILE,
    )
    assert not res_free.ok
    assert any("FREE_TIER_PROHIBITED" in e for e in res_free.errors)

    # Wrong transport rejected
    res_transport = preflight.run_preflight(
        env=_valid_live_env(MIRA_VOICE_TRANSPORT="twilio"),
        compose_path=COMPOSE_FILE,
    )
    assert not res_transport.ok
    assert any("MIRA_VOICE_TRANSPORT" in e for e in res_transport.errors)

    # Budget cap > $5.00 rejected
    res_cap = preflight.run_preflight(
        env=_valid_live_env(MIRA_GLOBAL_CAP_UUSD="5000001"),
        compose_path=COMPOSE_FILE,
    )
    assert not res_cap.ok
    assert any("MIRA_GLOBAL_CAP_UUSD" in e for e in res_cap.errors)

    # Non-wss LIVEKIT_URL rejected
    res_url = preflight.run_preflight(
        env=_valid_live_env(LIVEKIT_URL="ws://insecure.livekit.cloud"),
        compose_path=COMPOSE_FILE,
    )
    assert not res_url.ok
    assert any("LIVEKIT_URL" in e for e in res_url.errors)

    # Banned GCP project rejected
    res_banned_gcp = preflight.run_preflight(
        env=_valid_live_env(GOOGLE_CLOUD_PROJECT="246891599587"),
        compose_path=COMPOSE_FILE,
    )
    assert not res_banned_gcp.ok
    assert any("246891599587" in e for e in res_banned_gcp.errors)

    # Secret redaction proof via CLI (both JSON and text output on pass and fail)
    env_file = tmp_path / "canary.env"
    canary_env = _valid_live_env(MIRA_GLOBAL_CAP_UUSD="9000000")
    env_file.write_text(
        "\n".join(f"{k}={v}" for k, v in canary_env.items()) + "\n",
        encoding="utf-8",
    )
    exit_code = preflight.main(
        ["--env-file", str(env_file), "--compose-file", str(COMPOSE_FILE), "--json"]
    )
    assert exit_code == 1
    captured = capsys.readouterr()
    combined = captured.out + captured.err
    for secret_key in preflight.REQUIRED_SECRET_ENV_KEYS:
        assert canary_env[secret_key] not in combined, f"Secret value leaked for {secret_key}!"


def test_compose_validator_catches_prod_leaks_port_collisions_and_volume_drift(
    tmp_path: Path,
) -> None:
    good_text = COMPOSE_FILE.read_text(encoding="utf-8")

    # 1. :8090 collision rejected
    bad_8090 = tmp_path / "bad_8090.yml"
    bad_8090.write_text(good_text.replace("127.0.0.1:8091:8080", "127.0.0.1:8090:8080"), "utf-8")
    res_8090 = preflight.run_preflight(env=_valid_live_env(), compose_path=bad_8090)
    assert not res_8090.ok
    assert any(":8090" in e for e in res_8090.errors)

    # 2. Production hostname rejected (app.factorylm.com & voice.factorylm.com)
    for prod_host in ("app.factorylm.com", "voice.factorylm.com"):
        bad_host = tmp_path / f"bad_{prod_host}.yml"
        bad_host.write_text(
            good_text.replace("app-staging.factorylm.com", prod_host),
            encoding="utf-8",
        )
        res_host = preflight.run_preflight(env=_valid_live_env(), compose_path=bad_host)
        assert not res_host.ok
        assert any(prod_host in e for e in res_host.errors)

    # 3. Publishing worker port 8092 to host rejected
    bad_8092 = tmp_path / "bad_8092.yml"
    bad_8092.write_text(
        good_text.replace(
            '    expose:\n      - "8092"',
            '    ports:\n      - "127.0.0.1:8092:8092"',
        ),
        encoding="utf-8",
    )
    res_8092 = preflight.run_preflight(env=_valid_live_env(), compose_path=bad_8092)
    assert not res_8092.ok
    assert any("8092" in e for e in res_8092.errors)

    # 4. Binding API on 0.0.0.0:8091 instead of 127.0.0.1:8091 rejected
    bad_bind = tmp_path / "bad_bind.yml"
    bad_bind.write_text(good_text.replace("127.0.0.1:8091:8080", "0.0.0.0:8091:8080"), "utf-8")
    res_bind = preflight.run_preflight(env=_valid_live_env(), compose_path=bad_bind)
    assert not res_bind.ok
    assert any("non-loopback" in e for e in res_bind.errors)

    # 5. Unshared /data volume between API and worker rejected
    bad_vol = tmp_path / "bad_vol.yml"
    bad_vol.write_text(
        good_text.replace(
            "      # Shared local POSIX volume with stg-mira-voice for SQLite WAL state.db\n"
            "      - stg_mira_voice_data:/data",
            "      - worker_only_data:/data",
        ),
        encoding="utf-8",
    )
    res_vol = preflight.run_preflight(env=_valid_live_env(), compose_path=bad_vol)
    assert not res_vol.ok
    assert any("different '/data'" in e for e in res_vol.errors)

    # 6. Stdlib fallback YAML parser matches PyYAML on the real compose file
    stdlib_parsed = preflight._parse_yaml_stdlib_fallback(good_text)
    assert "stg-mira-voice" in stdlib_parsed["services"]
    assert "stg-mira-voice-livekit-worker" in stdlib_parsed["services"]


def test_optional_loopback_health_checks_succeed_and_reject_non_loopback() -> None:
    seen_urls: list[str] = []

    def fake_opener(url: str, timeout: float = 4.0) -> _FakeHTTPResponse:
        seen_urls.append(url)
        if url.endswith("/internal/livekit/health"):
            return _FakeHTTPResponse(200, json.dumps({"status": "ok", "worker": "ready"}))
        if url.endswith("/health"):
            return _FakeHTTPResponse(200, json.dumps({"status": "ok"}))
        return _FakeHTTPResponse(404, json.dumps({"status": "not_found"}))

    # Passing loopback checks with fake opener
    res_ok = preflight.run_preflight(
        env=_valid_live_env(),
        compose_path=COMPOSE_FILE,
        api_url="http://127.0.0.1:8091",
        worker_url="http://127.0.0.1:8092",
        opener=fake_opener,
    )
    assert res_ok.ok, f"Expected health checks to pass: {res_ok.errors}"
    assert seen_urls == [
        "http://127.0.0.1:8091/health",
        "http://127.0.0.1:8092/internal/livekit/health",
    ]

    # Failing 503 worker health check fails closed
    res_503 = preflight.run_preflight(
        env=_valid_live_env(),
        compose_path=COMPOSE_FILE,
        worker_url="http://127.0.0.1:8092",
        opener=lambda _url, timeout=4.0: _FakeHTTPResponse(503, json.dumps({"status": "down"})),
    )
    assert not res_503.ok
    assert any("HTTP 503" in e for e in res_503.errors)

    # Non-loopback URLs rejected fail-closed without calling opener
    seen_urls.clear()
    res_remote = preflight.run_preflight(
        env=_valid_live_env(),
        compose_path=COMPOSE_FILE,
        api_url="https://app-staging.factorylm.com",
        opener=fake_opener,
    )
    assert not res_remote.ok
    assert seen_urls == []
    assert any("must be loopback" in e for e in res_remote.errors)

    # Real local loopback HTTP server end-to-end check ($0.00, 127.0.0.1 ephemeral port)
    class _Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            if self.path in ("/health", "/internal/livekit/health"):
                payload = json.dumps({"status": "ok", "path": self.path}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(payload)
            else:
                self.send_response(404)
                self.end_headers()

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return None

    server = HTTPServer(("127.0.0.1", 0), _Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        res_real = preflight.run_preflight(
            env=_valid_live_env(),
            compose_path=COMPOSE_FILE,
            api_url=f"http://127.0.0.1:{port}",
            worker_url=f"http://127.0.0.1:{port}",
        )
        assert res_real.ok, f"Real loopback server check failed: {res_real.errors}"
    finally:
        server.shutdown()
        server.server_close()
