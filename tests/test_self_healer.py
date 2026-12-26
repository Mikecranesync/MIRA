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


# ── healer: Doppler injection, secret validation & safety boundaries (CRA-276 A2) ──


def _clear_doppler_env(monkeypatch):
    for var in (
        "DOPPLER_ENVIRONMENT",
        "DOPPLER_PROJECT",
        "DOPPLER_CONFIG",
        "MIRA_HEALER_DOPPLER_PROJECT",
        "MIRA_HEALER_DOPPLER_CONFIG",
        "MIRA_HEALER_USE_DOPPLER",
        "COMPOSE_FILE",
    ):
        monkeypatch.delenv(var, raising=False)


def test_compose_up_wraps_with_doppler_enforces_no_build_and_checks_secrets(healer, monkeypatch):
    seen_cmds = []

    def fake_run(cmd, timeout=60, cwd=None):
        seen_cmds.append((cmd, timeout, cwd))
        return (0, "Container mira-pipeline-saas Started", "")

    _clear_doppler_env(monkeypatch)
    monkeypatch.setattr(healer, "_run", fake_run)

    rc, _, _ = healer._compose_up("mira-pipeline-saas")

    assert rc == 0
    assert len(seen_cmds) == 2
    # 1. Secret preflight runs inside Doppler before Compose.
    preflight_cmd, preflight_timeout, _ = seen_cmds[0]
    assert preflight_cmd[:7] == [
        "doppler",
        "run",
        "--project",
        "factorylm",
        "--config",
        "prd",
        "--",
    ]
    assert "PIPELINE_API_KEY" in preflight_cmd[-1]
    assert preflight_timeout == 30
    # 2. Compose command enforces --no-deps --no-build --pull never and maps service key.
    compose_cmd, compose_timeout, _ = seen_cmds[1]
    assert compose_cmd == [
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
        "--no-build",
        "--pull",
        "never",
        "mira-pipeline",
    ]
    assert "--build" not in compose_cmd
    assert compose_timeout == 180


def test_recreate_polls_health_by_container_name_while_composing_service_key(healer, monkeypatch):
    seen_health = []
    seen_cmds = []

    def fake_run(cmd, timeout=60, cwd=None):
        seen_cmds.append(cmd)
        return (0, "Started", "")

    def fake_health(container_name):
        seen_health.append(container_name)
        return healer.hb.STATUS_HEALTHY

    _clear_doppler_env(monkeypatch)
    monkeypatch.setattr(healer, "_run", fake_run)
    monkeypatch.setattr(healer, "_await_container_health", fake_health)

    action = healer.recreate_container("mira-mcp-saas", "container_missing")

    assert action.succeeded is True
    assert len(seen_cmds) == 2
    assert seen_cmds[-1][-1] == "mira-mcp"
    assert "--no-build" in seen_cmds[-1]
    assert "--pull" in seen_cmds[-1] and "never" in seen_cmds[-1]
    assert seen_health == ["mira-mcp-saas"]
    assert "doppler run" in action.action
    assert "compose up" in action.action


def test_existing_saas_container_recovery_force_recreates_with_doppler_while_external_restarts(
    healer, monkeypatch
):
    """Codex QC H1: unhealthy/exited/5xx/env-drifted SaaS containers force-recreate with
    Doppler credentials instead of retaining stale env via `docker restart`; external
    containers still use bounded `docker restart`."""
    seen_cmds = []

    def fake_run(cmd, timeout=60, cwd=None):
        seen_cmds.append(cmd)
        return (0, "ok", "")

    _clear_doppler_env(monkeypatch)
    monkeypatch.setattr(healer, "_run", fake_run)
    monkeypatch.setattr(healer, "_await_container_health", lambda s: healer.hb.STATUS_HEALTHY)
    monkeypatch.setattr(healer, "_heal_history", lambda svc, mins: (0, 0))

    for hint in ("container_unhealthy", "container_exited", "container_restarting", "env_missing"):
        seen_cmds.clear()
        action = healer.heal_one(
            {
                "service": "mira-pipeline-saas",
                "category": "service",
                "extra": {"remediation_hint": hint},
            }
        )
        assert action.succeeded is True, (hint, action)
        assert "--force-recreate" in seen_cmds[-1], (hint, seen_cmds[-1])
        assert "--no-build" in seen_cmds[-1] and "--pull" in seen_cmds[-1]
        assert seen_cmds[-1][-1] == "mira-pipeline"

    # External container (`mira-scan-backend`) is NOT in docker-compose.saas.yml → docker restart.
    seen_cmds.clear()
    monkeypatch.setattr(healer, "_container_exists", lambda s: True)
    ext = healer.heal_one(
        {
            "service": "app.factorylm.com/api/scanbe/healthz",
            "category": "endpoint",
            "extra": {"remediation_hint": "api_5xx"},
        }
    )
    assert ext.succeeded is True
    assert seen_cmds == [["docker", "restart", "mira-scan-backend"]]


@pytest.mark.parametrize(
    "bad_target",
    [
        "--build",
        "-f",
        "--force-recreate",
        "mira-pipeline;rm -rf /",
        "unknown-container",
        "",
        "../evil",
    ],
)
def test_unallowlisted_or_option_shaped_targets_are_rejected_everywhere(
    healer, monkeypatch, bad_target
):
    """Codex QC H2: option-shaped and unknown service names never reach docker/compose."""
    called = []
    monkeypatch.setattr(healer, "_run", lambda *a, **kw: called.append(a) or (0, "", ""))
    _clear_doppler_env(monkeypatch)

    with pytest.raises(ValueError):
        healer._compose_up_cmd(bad_target)

    a_recreate = healer.recreate_container(bad_target, "container_missing")
    assert a_recreate.succeeded is False and a_recreate.escalated is True

    a_env = healer.recreate_with_env(bad_target, "container_unhealthy")
    assert a_env.succeeded is False and a_env.escalated is True

    a_restart = healer.restart_container(bad_target, "container_unhealthy")
    assert a_restart.succeeded is False and a_restart.escalated is True

    assert called == [], f"subprocess must never be invoked for {bad_target!r}: {called}"


def test_required_secret_preflight_blocks_empty_pipeline_key_without_leaking_values(
    healer, monkeypatch
):
    """Codex QC H3: missing PIPELINE_API_KEY or LLM provider key aborts recreation before
    docker compose up runs, reporting ONLY missing key names — never secret values."""
    import subprocess

    _clear_doppler_env(monkeypatch)
    # 1. Execute the real secret-check snippet with empty PIPELINE_API_KEY and a real secret value.
    spec = healer.REQUIRED_SECRETS_BY_SERVICE["mira-pipeline"]
    payload = __import__("json").dumps(
        {"all": list(spec["all"]), "any_of": [list(g) for g in spec["any_of"]]}
    )
    canary = "SUPER_SECRET_CANARY_VALUE_999"
    proc = subprocess.run(
        [sys.executable, "-I", "-c", healer._SECRET_CHECK_SNIPPET, payload],
        env={"NEON_DATABASE_URL": canary, "PIPELINE_API_KEY": "", "OPENAI_API_KEY": ""},
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert proc.returncode == 2
    assert "PIPELINE_API_KEY" in proc.stderr
    assert "OPENAI_API_KEY|OPENROUTER_API_KEY" in proc.stderr
    assert canary not in proc.stderr and canary not in proc.stdout

    # 2. Inherited cron Doppler mode checks os.environ directly and blocks compose up if missing.
    called = []
    monkeypatch.setattr(healer, "_run", lambda *a, **kw: called.append(a) or (0, "", ""))
    monkeypatch.setenv("DOPPLER_ENVIRONMENT", "prd")
    monkeypatch.setenv("DOPPLER_PROJECT", "factorylm")
    monkeypatch.setenv("DOPPLER_CONFIG", "prd")
    monkeypatch.setenv("NEON_DATABASE_URL", canary)
    monkeypatch.delenv("PIPELINE_API_KEY", raising=False)
    for k in (
        "OPENAI_API_KEY",
        "OPENROUTER_API_KEY",
        "GROQ_API_KEY",
        "TOGETHERAI_API_KEY",
        "CEREBRAS_API_KEY",
    ):
        monkeypatch.delenv(k, raising=False)

    action = healer.recreate_container("mira-pipeline-saas", "container_missing")
    assert action.succeeded is False
    assert "PIPELINE_API_KEY" in action.details
    assert canary not in action.details
    assert called == [], "compose up must not run when mandatory secrets are missing"


def test_inherited_cron_doppler_avoids_nesting_and_rejects_mismatched_context(healer, monkeypatch):
    """Codex QC M3: cron runs under `doppler run --`; healer reuses validated inherited
    Doppler env without nesting, and fails closed on project/config mismatch or inner auth fail."""
    seen_cmds = []

    def fake_run(cmd, timeout=60, cwd=None):
        seen_cmds.append(cmd)
        return (0, "Started", "")

    _clear_doppler_env(monkeypatch)
    monkeypatch.setattr(healer, "_run", fake_run)
    monkeypatch.setattr(healer, "_await_container_health", lambda s: healer.hb.STATUS_HEALTHY)
    monkeypatch.setenv("DOPPLER_ENVIRONMENT", "prd")
    monkeypatch.setenv("DOPPLER_PROJECT", "factorylm")
    monkeypatch.setenv("DOPPLER_CONFIG", "prd")
    monkeypatch.setenv("PIPELINE_API_KEY", "present-key")
    monkeypatch.setenv("NEON_DATABASE_URL", "postgres://present")
    monkeypatch.setenv("OPENAI_API_KEY", "present-openai")

    action = healer.recreate_container(
        "mira-pipeline-saas", "container_missing", force_recreate=True
    )
    assert action.succeeded is True
    assert len(seen_cmds) == 1, "no nested doppler run in inherited cron mode"
    assert seen_cmds[0][0] == "docker" and "doppler" not in seen_cmds[0]
    assert (
        "--no-build" in seen_cmds[0]
        and "--pull" in seen_cmds[0]
        and "--force-recreate" in seen_cmds[0]
    )
    assert "inherited factorylm/prd" in action.action

    # Mismatched outer Doppler config (stg instead of expected prd) MUST fail closed.
    seen_cmds.clear()
    monkeypatch.setenv("DOPPLER_CONFIG", "stg")
    bad = healer.recreate_container("mira-pipeline-saas", "container_missing")
    assert bad.succeeded is False and bad.escalated is True
    assert "mismatch" in bad.details
    assert seen_cmds == []

    # Standalone mode: inner Doppler auth failure aborts before compose up.
    _clear_doppler_env(monkeypatch)
    seen_cmds.clear()

    def failing_doppler(cmd, timeout=60, cwd=None):
        seen_cmds.append(cmd)
        return (1, "", "Doppler Error: Invalid token")

    monkeypatch.setattr(healer, "_run", failing_doppler)
    auth_fail = healer.recreate_container("mira-pipeline-saas", "container_missing")
    assert auth_fail.succeeded is False
    assert "Invalid token" in auth_fail.details
    assert len(seen_cmds) == 1, "stopped at preflight; compose up never invoked"


def test_health_starting_is_not_healthy_in_heartbeat_or_recreate(healer, monkeypatch):
    """Codex QC M2: `(health: starting)` must report DEGRADED and never satisfy health polling."""
    monkeypatch.setattr(
        healer.hb,
        "_run_cmd",
        lambda cmd, timeout=15: (0, "mira-pipeline-saas Up 1 second (health: starting)", ""),
    )
    chk = healer.hb.check_container("mira-pipeline-saas")
    assert chk.status == healer.hb.STATUS_DEGRADED
    assert "remediation_hint" not in chk.extra

    # _await_container_health polls until `(healthy)` or fails when stuck at `(health: starting)`.
    states = iter(
        [
            healer.hb.HealthCheck(
                "mira-pipeline-saas",
                healer.hb.STATUS_DEGRADED,
                5,
                "Up 1 second (health: starting)",
                "service",
            ),
            healer.hb.HealthCheck(
                "mira-pipeline-saas",
                healer.hb.STATUS_HEALTHY,
                5,
                "Up 6 seconds (healthy)",
                "service",
            ),
        ]
    )
    monkeypatch.setattr(healer.hb, "check_container", lambda s: next(states))
    assert (
        healer._await_container_health("mira-pipeline-saas", attempts=3, delay=0)
        == healer.hb.STATUS_HEALTHY
    )

    # Stuck in `(health: starting)` → recreate fails instead of reporting premature success.
    monkeypatch.setattr(
        healer.hb,
        "check_container",
        lambda s: healer.hb.HealthCheck(
            s, healer.hb.STATUS_DEGRADED, 5, "Up 5 seconds (health: starting)", "service"
        ),
    )
    assert (
        healer._await_container_health("mira-pipeline-saas", attempts=2, delay=0)
        == healer.hb.STATUS_DEGRADED
    )


def test_compose_up_respects_doppler_env_overrides_and_opt_out(healer, monkeypatch):
    _clear_doppler_env(monkeypatch)
    monkeypatch.setenv("DOPPLER_PROJECT", "custom-proj")
    monkeypatch.setenv("DOPPLER_CONFIG", "stg")
    cmd = healer._compose_up_cmd("mira-hub")
    assert cmd[:6] == ["doppler", "run", "--project", "custom-proj", "--config", "stg"]
    assert cmd[-1] == "mira-hub"
    assert "--no-build" in cmd and "--pull" in cmd and "never" in cmd

    monkeypatch.setenv("MIRA_HEALER_USE_DOPPLER", "0")
    plain_cmd = healer._compose_up_cmd("mira-hub")
    assert plain_cmd[:2] == ["docker", "compose"]
    assert "doppler" not in plain_cmd


def test_compose_up_fails_closed_when_doppler_project_or_config_empty_or_flag_like(
    healer, monkeypatch
):
    _clear_doppler_env(monkeypatch)
    for bad in ("   ", "--token", "bad proj"):
        monkeypatch.setenv("DOPPLER_PROJECT", bad)
        monkeypatch.setenv("DOPPLER_CONFIG", "prd")
        action = healer.recreate_container("mira-pipeline-saas", "container_missing")
        assert action.succeeded is False
        assert "DOPPLER_PROJECT" in action.details


def test_container_allowlist_and_critical_containers_classification_match_compose(healer):
    """Codex QC L1: every SaaS compose container is allowlisted with its exact service key,
    and every heartbeat CRITICAL_CONTAINER is explicitly classified as SaaS or external."""
    import yaml

    compose = yaml.safe_load((REPO_ROOT / "docker-compose.saas.yml").read_text(encoding="utf-8"))
    services = compose["services"]
    for container_name, svc_key in healer.CONTAINER_TO_COMPOSE_SERVICE.items():
        assert svc_key in services, f"{svc_key!r} missing from docker-compose.saas.yml"
        assert services[svc_key].get("container_name") == container_name

    saas_containers = {
        cfg.get("container_name", key): key
        for key, cfg in services.items()
        if isinstance(cfg, dict)
    }
    assert healer.SAAS_COMPOSE_SERVICES == saas_containers

    # Explicit, disjoint partition of heartbeat CRITICAL_CONTAINERS: zero silent skips.
    critical = set(healer.hb.CRITICAL_CONTAINERS)
    saas_critical = critical & set(healer.SAAS_COMPOSE_SERVICES)
    external_critical = critical & healer.EXTERNAL_CONTAINERS
    assert saas_critical & external_critical == set()
    assert saas_critical | external_critical == critical
    assert external_critical == {"mira-scan-backend", "cmms-backend"}
    for crit in saas_critical:
        assert healer._compose_service_name(crit) == saas_containers[crit]
    for ext in external_critical:
        with pytest.raises(ValueError, match="externally managed"):
            healer._compose_service_name(ext)
