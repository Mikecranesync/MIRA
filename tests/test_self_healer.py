"""Regression tests for the self-healer's removed-container recovery and the
Telegram alert fallback.

Locks in the fixes for the 2026-06-04 / 2026-06-06 app.factorylm.com 502
incidents:

  * `container_missing` must RECREATE (`docker compose up -d`), not `docker
    restart` — a removed container can't be restarted.
  * `restart_container` must fall back to a recreate when the container is
    absent.
  * recreate success must be gated on the container going *healthy*, not just
    on `compose up` exiting 0.
  * a Telegram alert rejected for bad Markdown must retry as plain text so the
    outage notification still lands (it had been silently 400-ing for days).
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).parent.parent
AGENTS_DIR = REPO_ROOT / "mira-crawler" / "agents"
REPORTING_DIR = REPO_ROOT / "mira-crawler" / "reporting"
for _p in (str(REPO_ROOT), str(AGENTS_DIR), str(REPORTING_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod  # register so dataclasses can resolve __module__
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(scope="module")
def healer():
    return _load("self_healer", AGENTS_DIR / "self_healer.py")


@pytest.fixture(scope="module")
def tg():
    return _load("telegram_notify", REPORTING_DIR / "telegram_notify.py")


# ── healer: routing ──────────────────────────────────────────────────────────


def test_container_missing_recreates_not_restarts(healer):
    """The whole point: a missing container goes to recreate, never restart."""
    assert healer.PLAYBOOKS["container_missing"] is healer.recreate_container


# ── healer: recreate playbook ────────────────────────────────────────────────


def test_recreate_runs_compose_up_and_succeeds_when_healthy(healer, monkeypatch):
    calls = {}

    def fake_compose_up(service):
        calls["service"] = service
        return (0, "Container mira-hub Started", "")

    monkeypatch.setattr(healer, "_compose_up", fake_compose_up)
    monkeypatch.setattr(healer, "_await_container_health", lambda s: healer.hb.STATUS_HEALTHY)

    action = healer.recreate_container("mira-hub", "container_missing")

    assert calls["service"] == "mira-hub"
    assert action.succeeded is True
    assert "compose up" in action.action
    assert "healthy" in action.details


def test_recreate_fails_when_container_never_goes_healthy(healer, monkeypatch):
    """compose up exiting 0 is NOT enough — the app must actually serve."""
    monkeypatch.setattr(healer, "_compose_up", lambda s: (0, "", ""))
    monkeypatch.setattr(healer, "_await_container_health", lambda s: "degraded")

    action = healer.recreate_container("mira-hub", "container_missing")

    assert action.succeeded is False


def test_recreate_fails_on_compose_error(healer, monkeypatch):
    monkeypatch.setattr(healer, "_compose_up", lambda s: (1, "", "no such service: mira-hub"))

    action = healer.recreate_container("mira-hub", "container_missing")

    assert action.succeeded is False
    assert "no such service" in action.details


# ── healer: restart fallback ─────────────────────────────────────────────────


def test_restart_falls_back_to_recreate_when_absent(healer, monkeypatch):
    monkeypatch.setattr(healer, "_container_exists", lambda s: False)
    sentinel = healer.HealAction("mira-hub", "h", "recreated", True, "via recreate")
    monkeypatch.setattr(healer, "recreate_container", lambda s, h: sentinel)

    action = healer.restart_container("mira-hub", "container_exited")

    assert action is sentinel


def test_restart_uses_docker_restart_when_present(healer, monkeypatch):
    monkeypatch.setattr(healer, "_container_exists", lambda s: True)
    monkeypatch.setattr(healer, "_run", lambda cmd, timeout=60: (0, "mira-hub", ""))

    action = healer.restart_container("mira-hub", "container_unhealthy")

    assert action.succeeded is True
    assert action.action == "docker restart mira-hub"


def test_restart_recovers_on_no_such_container_race(healer, monkeypatch):
    monkeypatch.setattr(healer, "_container_exists", lambda s: True)
    monkeypatch.setattr(
        healer, "_run", lambda cmd, timeout=60: (1, "", "No such container: mira-hub")
    )
    sentinel = healer.HealAction("mira-hub", "h", "recreated", True, "via recreate")
    monkeypatch.setattr(healer, "recreate_container", lambda s, h: sentinel)

    action = healer.restart_container("mira-hub", "container_exited")

    assert action is sentinel


# ── telegram: plain-text fallback ────────────────────────────────────────────


def test_send_retries_plain_text_on_parse_error(tg, monkeypatch):
    posted = []

    class FakeResp:
        def __init__(self, code, text):
            self.status_code = code
            self.text = text

    def fake_post(url, json, timeout):
        posted.append(json)
        if "parse_mode" in json:
            return FakeResp(400, '{"ok":false,"description":"Bad Request: can\'t parse entities"}')
        return FakeResp(200, '{"ok":true}')

    import httpx

    monkeypatch.setattr(httpx, "post", fake_post)

    ok = tg._send("tok", "chat", "broken `markdown", "Markdown", label="system")

    assert ok is True
    # First attempt with Markdown (rejected), second as plain text (no parse_mode).
    assert len(posted) == 2
    assert "parse_mode" in posted[0]
    assert "parse_mode" not in posted[1]


def test_send_no_retry_on_success(tg, monkeypatch):
    posted = []

    class FakeResp:
        status_code = 200
        text = '{"ok":true}'

    def fake_post(url, json, timeout):
        posted.append(json)
        return FakeResp()

    import httpx

    monkeypatch.setattr(httpx, "post", fake_post)

    ok = tg._send("tok", "chat", "clean message", "Markdown")

    assert ok is True
    assert len(posted) == 1


# ── healer: Doppler injection & compose service-name mapping (CRA-276 A2) ───


def test_compose_up_wraps_with_doppler_and_maps_saas_container_name(healer, monkeypatch):
    seen = {}

    def fake_run(cmd, timeout=60, cwd=None):
        seen["cmd"] = cmd
        seen["timeout"] = timeout
        seen["cwd"] = cwd
        return (0, "Container mira-pipeline-saas Started", "")

    monkeypatch.delenv("DOPPLER_PROJECT", raising=False)
    monkeypatch.delenv("DOPPLER_CONFIG", raising=False)
    monkeypatch.delenv("MIRA_HEALER_USE_DOPPLER", raising=False)
    monkeypatch.setattr(healer, "_run", fake_run)

    rc, _, _ = healer._compose_up("mira-pipeline-saas")

    assert rc == 0
    assert seen["cmd"] == [
        "doppler",
        "run",
        "--project",
        "factorylm",
        "--config",
        "prd",
        "--",
        "docker",
        "compose",
        "-f",
        "docker-compose.saas.yml",
        "up",
        "-d",
        "--no-deps",
        "mira-pipeline",
    ]
    assert "--build" not in seen["cmd"]
    assert seen["timeout"] == 180


def test_recreate_polls_health_by_container_name_while_composing_service_key(healer, monkeypatch):
    seen_health = []
    seen_cmd = []

    def fake_run(cmd, timeout=60, cwd=None):
        seen_cmd.append(cmd)
        return (0, "Started", "")

    def fake_health(container_name):
        seen_health.append(container_name)
        return healer.hb.STATUS_HEALTHY

    monkeypatch.delenv("MIRA_HEALER_USE_DOPPLER", raising=False)
    monkeypatch.setattr(healer, "_run", fake_run)
    monkeypatch.setattr(healer, "_await_container_health", fake_health)

    action = healer.recreate_container("mira-mcp-saas", "container_missing")

    assert action.succeeded is True
    assert seen_cmd[0][-1] == "mira-mcp"
    assert seen_health == ["mira-mcp-saas"]
    assert "doppler run" in action.action
    assert "compose" in action.action and "up" in action.action


def test_compose_up_respects_doppler_env_overrides_and_opt_out(healer, monkeypatch):
    monkeypatch.setenv("DOPPLER_PROJECT", "custom-proj")
    monkeypatch.setenv("DOPPLER_CONFIG", "stg")
    monkeypatch.delenv("MIRA_HEALER_USE_DOPPLER", raising=False)
    cmd = healer._compose_up_cmd("mira-hub")
    assert cmd[:6] == ["doppler", "run", "--project", "custom-proj", "--config", "stg"]
    assert cmd[-1] == "mira-hub"

    monkeypatch.setenv("MIRA_HEALER_USE_DOPPLER", "0")
    plain_cmd = healer._compose_up_cmd("mira-hub")
    assert plain_cmd[:2] == ["docker", "compose"]
    assert "doppler" not in plain_cmd


def test_compose_up_fails_closed_when_doppler_project_or_config_empty(healer, monkeypatch):
    monkeypatch.setenv("DOPPLER_PROJECT", "   ")
    monkeypatch.setenv("DOPPLER_CONFIG", "prd")
    monkeypatch.delenv("MIRA_HEALER_USE_DOPPLER", raising=False)
    action = healer.recreate_container("mira-pipeline-saas", "container_missing")
    assert action.succeeded is False
    assert "DOPPLER_PROJECT" in action.details


def test_container_to_compose_service_matches_docker_compose_saas(healer):
    import yaml

    compose = yaml.safe_load((REPO_ROOT / "docker-compose.saas.yml").read_text(encoding="utf-8"))
    services = compose["services"]
    for container_name, svc_key in healer.CONTAINER_TO_COMPOSE_SERVICE.items():
        assert svc_key in services, f"{svc_key!r} missing from docker-compose.saas.yml"
        assert services[svc_key].get("container_name") == container_name

    # Every critical container present in docker-compose.saas.yml must resolve to a valid service key
    saas_containers = {
        cfg.get("container_name", key): key
        for key, cfg in services.items()
        if isinstance(cfg, dict)
    }
    for crit in healer.hb.CRITICAL_CONTAINERS:
        if crit in saas_containers:
            assert healer._compose_service_name(crit) == saas_containers[crit]
