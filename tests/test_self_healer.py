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
    # Single atomic doppler run invocation validates secrets AND runs compose in the same env.
    assert len(seen_cmds) == 1
    cmd, timeout, _ = seen_cmds[0]
    assert cmd[:7] == [
        "doppler",
        "run",
        "--project",
        "factorylm",
        "--config",
        "prd",
        "--",
    ]
    assert "PIPELINE_API_KEY" in cmd[11]
    sep = cmd.index("--", 7)
    assert cmd[sep + 1 :] == [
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
    assert "--build" not in cmd
    assert timeout == 180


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
    assert len(seen_cmds) == 1
    assert seen_cmds[0][-1] == "mira-mcp"
    assert "--no-build" in seen_cmds[0]
    assert "--pull" in seen_cmds[0] and "never" in seen_cmds[0]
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


def test_heartbeat_to_healer_routes_unhealthy_and_restarting_while_excluding_starting(
    healer, monkeypatch, capsys
):
    """Codex QC R2 H1: heartbeat exits 2 and pipes actionable DEGRADED (unhealthy/restarting)
    checks into self_healer, while `(health: starting)` stays non-actionable (exit 0)."""
    import io
    import json

    monkeypatch.setattr(healer.hb, "persist", lambda *a, **kw: None)
    monkeypatch.setattr(healer.hb, "deploy_in_progress", lambda: False)
    monkeypatch.setattr(healer.hb, "degraded_for_minutes", lambda s: 0)
    monkeypatch.setattr(healer.hb, "notify", lambda *a, **kw: True)

    # 1. Unhealthy + restarting containers trigger exit 2 from heartbeat and are healed via stdin.
    for docker_status, expected_hint in (
        ("mira-pipeline-saas Up 5 minutes (unhealthy)", "container_unhealthy"),
        ("mira-pipeline-saas Restarting (1) 2 seconds ago", "container_restarting"),
    ):
        monkeypatch.setattr(
            healer.hb, "_run_cmd", lambda cmd, timeout=15, s=docker_status: (0, s, "")
        )
        chk = healer.hb.check_container("mira-pipeline-saas")
        assert chk.status == healer.hb.STATUS_DEGRADED
        assert chk.extra["remediation_hint"] == expected_hint

        monkeypatch.setattr(healer.hb, "run_all_checks", lambda c=chk: [c])
        rc = healer.hb.main(["--json", "--quiet"])
        assert rc == 2
        report_json = capsys.readouterr().out
        report = json.loads(report_json)
        actionable = healer._extract_actionable_checks(report)
        assert [a["service"] for a in actionable] == ["mira-pipeline-saas"]
        assert actionable[0]["extra"]["remediation_hint"] == expected_hint

        # End-to-end self_healer --stdin consumes the heartbeat JSON and force-recreates.
        seen_cmds = []
        _clear_doppler_env(monkeypatch)
        monkeypatch.setattr(
            healer,
            "_run",
            lambda cmd, timeout=60, cwd=None: seen_cmds.append(cmd) or (0, "ok", ""),
        )
        monkeypatch.setattr(healer, "_await_container_health", lambda s: healer.hb.STATUS_HEALTHY)
        monkeypatch.setattr(healer, "_heal_history", lambda svc, mins: (0, 0))
        monkeypatch.setattr(healer, "log_actions", lambda *a, **kw: None)
        monkeypatch.setattr(healer, "notify", lambda *a, **kw: True)
        monkeypatch.setattr(
            healer,
            "reverify",
            lambda checks: {c["service"]: healer.hb.STATUS_HEALTHY for c in checks},
        )
        monkeypatch.setattr(sys, "stdin", io.StringIO(report_json))
        assert healer.main(["--stdin", "--quiet"]) == 0
        assert len(seen_cmds) == 1 and "--force-recreate" in seen_cmds[0]

    # 2. `(health: starting)` returns exit 0 from heartbeat and zero actionable checks.
    monkeypatch.setattr(
        healer.hb,
        "_run_cmd",
        lambda cmd, timeout=15: (0, "mira-pipeline-saas Up 1 second (health: starting)", ""),
    )
    starting_chk = healer.hb.check_container("mira-pipeline-saas")
    monkeypatch.setattr(healer.hb, "run_all_checks", lambda: [starting_chk])
    assert healer.hb.main(["--json", "--quiet"]) == 0
    starting_report = json.loads(capsys.readouterr().out)
    assert healer._extract_actionable_checks(starting_report) == []


def test_fresh_process_rejects_mismatched_inherited_doppler_context():
    """Codex QC R2 H2: a fresh process launched under the wrong DOPPLER_PROJECT/DOPPLER_CONFIG
    must fail closed instead of capturing the wrong context as default at import time."""
    import subprocess

    script = (
        f"import sys; sys.path.insert(0, {str(AGENTS_DIR)!r}); "
        "import self_healer as sh; "
        "sh._doppler_strategy()"
    )
    proc = subprocess.run(
        [sys.executable, "-c", script],
        env={
            "PATH": "/usr/bin:/bin",
            "DOPPLER_ENVIRONMENT": "stg",
            "DOPPLER_PROJECT": "other",
            "DOPPLER_CONFIG": "stg",
        },
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert proc.returncode != 0
    assert "Doppler context mismatch" in proc.stderr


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


def test_required_secret_preflight_blocks_empty_keys_atomically_without_leaking_values(
    healer, monkeypatch
):
    """Codex QC R2 H3 & H4: atomic wrapper validates secrets in the EXACT environment before
    invoking compose (never runs compose when missing, runs compose in same env when present),
    covers nango-server and all services, and never leaks confidential stderr into details/Telegram."""
    import json
    import subprocess

    _clear_doppler_env(monkeypatch)
    # 1. Atomic wrapper aborts BEFORE invoking target command when PIPELINE_API_KEY is empty.
    spec = healer.REQUIRED_SECRETS_BY_SERVICE["mira-pipeline"]
    payload = json.dumps({"all": list(spec["all"]), "any_of": [list(g) for g in spec["any_of"]]})
    canary = "SUPER_SECRET_CANARY_VALUE_999"
    proc_miss = subprocess.run(
        [
            sys.executable,
            "-I",
            "-c",
            healer._ATOMIC_COMPOSE_WRAPPER,
            payload,
            "--",
            sys.executable,
            "-c",
            "print('SHOULD_NOT_RUN')",
        ],
        env={"NEON_DATABASE_URL": canary, "PIPELINE_API_KEY": "", "OPENAI_API_KEY": ""},
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert proc_miss.returncode == 2
    assert "SHOULD_NOT_RUN" not in proc_miss.stdout
    assert "PIPELINE_API_KEY" in proc_miss.stderr
    assert "OPENAI_API_KEY|OPENROUTER_API_KEY" in proc_miss.stderr
    assert canary not in proc_miss.stderr and canary not in proc_miss.stdout

    # 2. When all secrets are present, the atomic wrapper executes the child in that EXACT env.
    proc_ok = subprocess.run(
        [
            sys.executable,
            "-I",
            "-c",
            healer._ATOMIC_COMPOSE_WRAPPER,
            payload,
            "--",
            sys.executable,
            "-c",
            "import os; print(os.environ['PIPELINE_API_KEY'] == 'ok-key')",
        ],
        env={
            "NEON_DATABASE_URL": "postgres://ok",
            "PIPELINE_API_KEY": "ok-key",
            "OPENAI_API_KEY": "ok-openai",
        },
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert proc_ok.returncode == 0
    assert proc_ok.stdout.strip() == "True"

    # 3. nango-server rejects empty environment in inherited mode (R2 H3).
    called = []
    monkeypatch.setattr(healer, "_run", lambda *a, **kw: called.append(a) or (0, "", ""))
    monkeypatch.setenv("DOPPLER_ENVIRONMENT", "prd")
    monkeypatch.setenv("DOPPLER_PROJECT", "factorylm")
    monkeypatch.setenv("DOPPLER_CONFIG", "prd")
    for k in ("NANGO_ENCRYPTION_KEY", "NANGO_SECRET_KEY", "NANGO_DB_PASSWORD"):
        monkeypatch.delenv(k, raising=False)
    nango_action = healer.recreate_container("nango-server", "container_missing")
    assert nango_action.succeeded is False
    assert "NANGO_ENCRYPTION_KEY" in nango_action.details
    assert "NANGO_SECRET_KEY" in nango_action.details
    assert "NANGO_DB_PASSWORD" in nango_action.details
    assert called == []

    # 4. H4: secret values injected into raw subprocess stderr NEVER reach HealAction or Telegram.
    _clear_doppler_env(monkeypatch)
    monkeypatch.setattr(
        healer,
        "_run",
        lambda cmd, timeout=60, cwd=None: (
            1,
            f"LEAKED_STDOUT={canary}",
            f"LEAKED_STDERR={canary}",
        ),
    )
    fail_action = healer.recreate_container("mira-pipeline-saas", "container_missing")
    assert fail_action.succeeded is False
    assert canary not in fail_action.details
    summary = healer.format_telegram_summary([fail_action], {"mira-pipeline-saas": "down"})
    assert canary not in summary


def test_telegram_polling_endpoint_mapping_dedupe_reverify_and_persistence_order(
    healer, monkeypatch
):
    """Codex QC R2 M1/M2 & R3 HIGH-1/HIGH-2/HIGH-3/MEDIUM-1:
    - telegram_polling resolves to mira-bot-telegram
    - app.factorylm.com/api/health maps to mira-hub (per nginx-app-factorylm.conf:341)
    - simultaneous checks resolving to mira-hub trigger ONE recreate and reverify BOTH
    - failed post-heal reverify flips action.succeeded=False BEFORE log_actions persistence
    - heartbeat stderr never leaks secrets into alerts; mixed-case sanitizer never crashes."""
    import io
    import json

    seen_cmds = []
    _clear_doppler_env(monkeypatch)
    monkeypatch.setattr(
        healer, "_run", lambda cmd, timeout=60, cwd=None: seen_cmds.append(cmd) or (0, "ok", "")
    )
    monkeypatch.setattr(healer, "_await_container_health", lambda s: healer.hb.STATUS_HEALTHY)
    monkeypatch.setattr(healer, "_heal_history", lambda svc, mins: (0, 0))

    # M1: telegram_polling -> mira-bot-telegram
    tg_action = healer.heal_one(
        {
            "service": "telegram_polling",
            "category": "service",
            "extra": {"remediation_hint": "bot_not_polling"},
        }
    )
    assert tg_action.succeeded is True
    assert tg_action.service == "telegram_polling"
    assert seen_cmds[-1][-1] == "mira-bot-telegram"
    assert "--force-recreate" in seen_cmds[-1]

    # R3 HIGH-1 & M2: app.factorylm.com/api/health maps to mira-hub (not mira-web);
    # simultaneous mira-hub container check + /api/health 5xx deduplicate to ONE recreate
    # and reverify both container and HTTP endpoint.
    assert healer.ENDPOINT_TO_CONTAINER["app.factorylm.com/api/health"] == "mira-hub"
    assert healer.ENDPOINT_TO_CONTAINER["factorylm.com"] == "mira-web"
    seen_cmds.clear()
    checks = [
        {
            "service": "mira-hub",
            "category": "service",
            "extra": {"remediation_hint": "container_unhealthy"},
        },
        {
            "service": "app.factorylm.com/api/health",
            "category": "endpoint",
            "extra": {"remediation_hint": "api_5xx"},
        },
    ]
    actions = healer.heal_all(checks)
    assert len(actions) == 2
    assert len(seen_cmds) == 1, f"mira-hub must be recreated once, saw: {seen_cmds}"
    assert seen_cmds[0][-1] == "mira-hub"
    assert actions[0].succeeded is True and actions[1].succeeded is True
    assert "deduplicated" in actions[1].action

    probed_http = []
    probed_containers = []
    monkeypatch.setattr(
        healer.hb,
        "check_container",
        lambda svc: (
            probed_containers.append(svc)
            or healer.hb.HealthCheck(svc, healer.hb.STATUS_HEALTHY, 5, "Up 5s (healthy)", "service")
        ),
    )
    monkeypatch.setattr(
        healer.hb,
        "check_http",
        lambda label, url, expect, timeout: (
            probed_http.append(label)
            or healer.hb.HealthCheck(label, healer.hb.STATUS_HEALTHY, 10, "HTTP 200", "endpoint")
        ),
    )
    post = healer.reverify(checks)
    assert post == {
        "mira-hub": healer.hb.STATUS_HEALTHY,
        "app.factorylm.com/api/health": healer.hb.STATUS_HEALTHY,
    }
    assert probed_containers == ["mira-hub"]
    assert probed_http == ["app.factorylm.com/api/health"]

    # R3 HIGH-2: container recreate succeeds, but endpoint STILL returns 503 on reverify ->
    # action.succeeded becomes False BEFORE log_actions() so Neon logs `heal_failed` (not `healed`).
    persisted = []
    monkeypatch.setattr(
        healer,
        "log_actions",
        lambda acts, dry_run=False: persisted.extend(
            (a.service, a.succeeded, a.details) for a in acts
        ),
    )
    monkeypatch.setattr(healer, "notify", lambda *a, **kw: True)
    monkeypatch.setattr(healer.hb, "deploy_in_progress", lambda: False)
    monkeypatch.setattr(
        healer.hb,
        "check_http",
        lambda label, url, expect, timeout: healer.hb.HealthCheck(
            label, healer.hb.STATUS_DOWN, 10, "HTTP 503", "endpoint"
        ),
    )
    report_503 = json.dumps(
        {
            "down": [
                {
                    "service": "app.factorylm.com/api/health",
                    "category": "endpoint",
                    "extra": {"remediation_hint": "api_5xx"},
                }
            ]
        }
    )
    monkeypatch.setattr(sys, "stdin", io.StringIO(report_503))
    assert healer.main(["--stdin", "--quiet"]) == 2
    assert len(persisted) == 1
    assert persisted[0][0] == "app.factorylm.com/api/health"
    assert persisted[0][1] is False
    assert "recheck: down" in persisted[0][2]

    # R3 HIGH-3: heartbeat stderr never leaks secrets into check details or Telegram alerts.
    canary = "HEARTBEAT_STDERR_CANARY_777"
    monkeypatch.setattr(healer.hb, "_run_cmd", lambda cmd, timeout=15: (1, "", f"secret={canary}"))
    c_ps = healer.hb.check_container("mira-hub")
    c_tg = healer.hb.check_telegram_polling()
    assert canary not in c_ps.details and canary not in c_tg.details
    alert = healer.hb.format_alert([c_ps, c_tg], 50)
    assert canary not in alert

    # R3 MEDIUM-1: mixed-case "Missing required secrets" never raises IndexError and strips non-keys.
    s1 = healer._sanitize_failure_details(
        2, "", "Missing required secrets: CANARY", context="compose up"
    )
    assert "CANARY" not in s1 and "missing required secrets" in s1
    s2 = healer._sanitize_failure_details(
        2, "", "MISSING REQUIRED SECRETS: PIPELINE_API_KEY, CANARY_XYZ", context="compose up"
    )
    assert s2 == "missing required secrets: PIPELINE_API_KEY"


def test_shared_target_breaker_is_order_independent_and_db_logs_never_leak_dsn(
    healer, monkeypatch, caplog
):
    """Codex QC R4 HIGHs:
    - Crash-loop breaker checks history across all labels sharing the resolved container
      so check order ([endpoint, container] vs [container, endpoint]) cannot bypass it.
    - Malformed or failing NEON_DATABASE_URL never raises uncaught engine errors and never
      leaks DSN credentials into warning logs."""
    import logging

    recreates = []
    monkeypatch.setattr(
        healer,
        "_compose_up",
        lambda svc, force_recreate=False: recreates.append(svc) or (0, "", ""),
    )
    monkeypatch.setattr(healer, "_await_container_health", lambda s: healer.hb.STATUS_HEALTHY)
    monkeypatch.setattr(
        healer,
        "_heal_history",
        lambda s, m: (healer.MAX_HEAL_ATTEMPTS, 0) if s == "mira-hub" else (0, 0),
    )
    ep = {
        "service": "app.factorylm.com/api/health",
        "category": "endpoint",
        "extra": {"remediation_hint": "api_5xx"},
    }
    hub = {
        "service": "mira-hub",
        "category": "service",
        "extra": {"remediation_hint": "container_unhealthy"},
    }
    for order in ([ep, hub], [hub, ep]):
        recreates.clear()
        acts = healer.heal_all(order)
        assert recreates == [], f"breaker bypassed for order {[c['service'] for c in order]}"
        assert all(a.gave_up is True and a.succeeded is False for a in acts)

    # Malformed DSN with embedded secret canary must fail gracefully without logging the canary.
    monkeypatch.undo()
    dsn_canary = "DSN_PASSWORD_CANARY_888"
    monkeypatch.setenv("NEON_DATABASE_URL", f"not-a-valid-scheme://user:{dsn_canary}@bad:url")
    with caplog.at_level(logging.WARNING):
        assert healer._heal_history("mira-hub", 120) == (0, 0)
        healer.log_actions([healer.HealAction("mira-hub", "h", "a", False, "d")])
        assert healer.hb.persist([], 100) is False
        healer.hb._record_down_alert()
    assert dsn_canary not in caplog.text


def test_deduplicated_recovery_counts_once_per_physical_attempt_in_both_orders(healer, monkeypatch):
    """Codex QC R5 HIGH: simultaneous checks sharing mira-hub must count ONCE per physical
    recovery attempt (not twice), suspending on run MAX_HEAL_ATTEMPTS+1 in both orders."""
    import sqlalchemy

    ep = {
        "service": "app.factorylm.com/api/health",
        "category": "endpoint",
        "extra": {"remediation_hint": "api_5xx"},
    }
    hub = {
        "service": "mira-hub",
        "category": "service",
        "extra": {"remediation_hint": "container_unhealthy"},
    }

    for order in ([ep, hub], [hub, ep]):
        rows = []

        class FakeConn:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def execute(self, query, params):
                if "INSERT" in str(query):
                    rows.append(params)
                    return self
                self._svc = params["svc"]
                return self

            def first(self):
                return (
                    sum(
                        1
                        for r in rows
                        if r["service"] == self._svc and r["status"] == "heal_failed"
                    ),
                    sum(
                        1
                        for r in rows
                        if r["service"] == self._svc and r["status"] == "heal_gaveup"
                    ),
                )

        class FakeEngine:
            def begin(self):
                return FakeConn()

            def connect(self):
                return FakeConn()

        compose_calls = []
        monkeypatch.setenv("NEON_DATABASE_URL", "postgres://fake")
        monkeypatch.setattr(sqlalchemy, "create_engine", lambda *a, **kw: FakeEngine())
        monkeypatch.setattr(
            healer,
            "_compose_up",
            lambda svc, force_recreate=False: compose_calls.append(svc) or (1, "", "boom"),
        )
        monkeypatch.setattr(healer, "_await_container_health", lambda s: healer.hb.STATUS_HEALTHY)

        # Runs 1..MAX_HEAL_ATTEMPTS each execute 1 physical recreate and record 1 heal_failed.
        for run_num in range(1, healer.MAX_HEAL_ATTEMPTS + 1):
            acts = healer.heal_all(order)
            healer.log_actions(acts)
            assert len(compose_calls) == run_num
            assert sum(1 for r in rows if r["status"] == "heal_failed") == run_num
            assert sum(1 for r in rows if r["status"] == "heal_dedup") == run_num
            assert all(not a.gave_up for a in acts)

        # Run MAX_HEAL_ATTEMPTS + 1 suspends without recreating (1 heal_gaveup + 1 heal_dedup).
        acts_final = healer.heal_all(order)
        healer.log_actions(acts_final)
        assert len(compose_calls) == healer.MAX_HEAL_ATTEMPTS
        assert all(a.gave_up is True for a in acts_final)
        assert sum(1 for r in rows if r["status"] == "heal_gaveup") == 1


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

    # Standalone mode: inner Doppler auth failure aborts with controlled diagnostic.
    _clear_doppler_env(monkeypatch)
    seen_cmds.clear()

    def failing_doppler(cmd, timeout=60, cwd=None):
        seen_cmds.append(cmd)
        return (1, "", "Doppler Error: Invalid token SYNTHETIC_TOKEN_CANARY_42")

    monkeypatch.setattr(healer, "_run", failing_doppler)
    auth_fail = healer.recreate_container("mira-pipeline-saas", "container_missing")
    assert auth_fail.succeeded is False
    assert "doppler auth/config error" in auth_fail.details
    assert "SYNTHETIC_TOKEN_CANARY_42" not in auth_fail.details
    assert len(seen_cmds) == 1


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
    """Codex QC L1 & R2 H3: every SaaS compose container is allowlisted with its exact service
    key, every service has an explicit credential policy or credential-free classification,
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

    # Complete, disjoint credential policy coverage across all 21 SaaS compose services.
    all_svc_keys = set(saas_containers.values())
    req_keys = set(healer.REQUIRED_SECRETS_BY_SERVICE)
    free_keys = set(healer.CREDENTIAL_FREE_SERVICES)
    assert req_keys & free_keys == set()
    assert req_keys | free_keys == all_svc_keys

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
