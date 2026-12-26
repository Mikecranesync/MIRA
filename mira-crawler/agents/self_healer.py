"""Self-Healer — runs scoped remediations against DOWN services.

Triggered by heartbeat_monitor (`exit code 2`) or by a fresh probe of its own.
Consumes the heartbeat JSON, looks up the `remediation_hint` recorded by each
probe, and dispatches to a small set of safe playbooks. Every action is logged
back to NeonDB `system_health_log.action_taken` and surfaced via Telegram.

Safety
------
The healer's blast radius is *deliberately tiny*:

  * Container restart (for externally managed containers or intentional in-place
    restarts), or bounded recreate-from-existing-image via
    `docker compose up -d --no-deps --no-build --pull never [--force-recreate]`
    with Doppler-injected, pre-validated credentials for SaaS Compose services —
    never `docker rm`, never `--build` / image rebuild, never a registry pull of
    a new tag.
  * Disk cleanup is `docker system prune -f` and rotated log trim — never
    arbitrary `rm`.
  * **Never** touches nginx, NeonDB schema, or any persistent volume.
  * Will not run as root unless `MIRA_HEALER_ALLOW_ROOT=1`.

Each playbook is idempotent and re-checks the affected probe afterwards. If
the probe still fails, we escalate (one Telegram alert with full context) and
mark `escalated=true` in the log so we don't loop.

Usage
-----
    python3 mira-crawler/agents/self_healer.py            # probe → heal → re-probe
    python3 mira-crawler/agents/self_healer.py --dry-run  # log what we'd do
    python3 mira-crawler/agents/self_healer.py --service mira-pipeline-saas  # one-shot
    cat heartbeat.json | python3 mira-crawler/agents/self_healer.py --stdin
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import re
import subprocess
import sys
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent))

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] healer: %(message)s",
    datefmt="%Y-%m-%dT%H:%M:%S",
)
logger = logging.getLogger("self_healer")

# Where the prod compose project lives — the healer cron runs from here, and
# the VPS deploy keeps it at origin/main. Mirror infra_guardian's env var so a
# single override moves both. Used to recreate a *removed* container (which
# `docker restart` cannot do — it errors "No such container").
MIRA_DIR = os.environ.get("MIRA_DIR", "/opt/mira")
COMPOSE_FILE = os.environ.get("COMPOSE_FILE", "docker-compose.saas.yml")
# Immutable expected defaults — NEVER captured from DOPPLER_PROJECT/DOPPLER_CONFIG at
# import time so a fresh process launched with the wrong inherited Doppler context fails closed.
DEFAULT_DOPPLER_PROJECT = "factorylm"
DEFAULT_DOPPLER_CONFIG = "prd"
DOPPLER_PROJECT = DEFAULT_DOPPLER_PROJECT
DOPPLER_CONFIG = DEFAULT_DOPPLER_CONFIG

_SAFE_TOKEN_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")
_SAFE_COMPOSE_FILE_RE = re.compile(r"^[A-Za-z0-9_./-]+$")

# Heartbeat monitors containers by Docker container_name (e.g. `mira-pipeline-saas`),
# while `docker compose up` expects the compose service key (`mira-pipeline`).
CONTAINER_TO_COMPOSE_SERVICE: dict[str, str] = {
    "mira-ask-saas": "mira-ask",
    "mira-ingest-saas": "mira-ingest",
    "mira-mcp-saas": "mira-mcp",
    "mira-pipeline-saas": "mira-pipeline",
    "mira-redis-saas": "mira-redis",
    "mira-tika-saas": "mira-tika",
}

# Complete allowlist of Docker container_name -> compose service key in docker-compose.saas.yml.
SAAS_COMPOSE_SERVICES: dict[str, str] = {
    **CONTAINER_TO_COMPOSE_SERVICE,
    "factorylm-foreman": "factorylm-foreman",
    "mira-bot-slack": "mira-bot-slack",
    "mira-bot-telegram": "mira-bot-telegram",
    "mira-cmms-sync": "mira-cmms-sync",
    "mira-historian-beat": "mira-historian-beat",
    "mira-historian-worker": "mira-historian-worker",
    "mira-hub": "mira-hub",
    "mira-ollama": "mira-ollama",
    "mira-relay": "mira-relay",
    "mira-sparkplug-consumer": "mira-sparkplug-consumer",
    "mira-synthetic-dogfood-beat": "mira-synthetic-dogfood-beat",
    "mira-synthetic-dogfood-worker": "mira-synthetic-dogfood-worker",
    "mira-web": "mira-web",
    "nango-db": "nango-db",
    "nango-server": "nango-server",
}

# Critical containers monitored by heartbeat_monitor that live outside docker-compose.saas.yml.
# They support bounded `docker restart` only — never SaaS compose recreate.
EXTERNAL_CONTAINERS: frozenset[str] = frozenset({"mira-scan-backend", "cmms-backend"})
ALLOWED_CONTAINERS: frozenset[str] = frozenset(SAAS_COMPOSE_SERVICES) | EXTERNAL_CONTAINERS

# Explicit credential-free services in docker-compose.saas.yml (no secrets interpolated).
CREDENTIAL_FREE_SERVICES: frozenset[str] = frozenset(
    {
        "mira-historian-beat",
        "mira-ollama",
        "mira-redis",
        "mira-synthetic-dogfood-beat",
        "mira-tika",
    }
)

# Service-specific mandatory credentials that MUST be non-empty in the injected environment
# before compose recreation is permitted (CRA-276 A2). Every compose service in
# SAAS_COMPOSE_SERVICES MUST appear here or in CREDENTIAL_FREE_SERVICES — unclassified
# services fail closed. Only key names are ever reported.
REQUIRED_SECRETS_BY_SERVICE: dict[str, dict[str, tuple[Any, ...]]] = {
    "factorylm-foreman": {
        "all": (
            "FOREMAN_BOT_SLACK_TOKEN",
            "FOREMAN_SLACK_APP_TOKEN",
            "CURSOR_API_KEY",
            "FLEET_GATEWAY_MCP_URL",
            "FLEET_GATEWAY_TOKEN",
        ),
        "any_of": (),
    },
    "mira-ask": {
        "all": ("ASK_API_KEY", "NEON_DATABASE_URL"),
        "any_of": (
            (
                "OPENAI_API_KEY",
                "OPENROUTER_API_KEY",
                "GROQ_API_KEY",
                "TOGETHERAI_API_KEY",
                "CEREBRAS_API_KEY",
                "ANTHROPIC_API_KEY",
            ),
        ),
    },
    "mira-bot-slack": {
        "all": ("SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "NEON_DATABASE_URL"),
        "any_of": (),
    },
    "mira-bot-telegram": {
        "all": ("TELEGRAM_BOT_TOKEN", "NEON_DATABASE_URL"),
        "any_of": (),
    },
    "mira-cmms-sync": {
        "all": ("NEON_DATABASE_URL",),
        "any_of": (),
    },
    "mira-historian-worker": {
        "all": ("NEON_DATABASE_URL",),
        "any_of": (),
    },
    "mira-hub": {
        "all": ("NEON_DATABASE_URL", "AUTH_SECRET"),
        "any_of": (),
    },
    "mira-ingest": {
        "all": ("NEON_DATABASE_URL", "MIRA_TENANT_ID"),
        "any_of": (),
    },
    "mira-mcp": {
        "all": ("MCP_REST_API_KEY", "PIPELINE_API_KEY"),
        "any_of": (),
    },
    "mira-pipeline": {
        "all": ("PIPELINE_API_KEY", "NEON_DATABASE_URL"),
        "any_of": (
            (
                "OPENAI_API_KEY",
                "OPENROUTER_API_KEY",
                "GROQ_API_KEY",
                "TOGETHERAI_API_KEY",
                "CEREBRAS_API_KEY",
            ),
        ),
    },
    "mira-relay": {
        "all": ("RELAY_API_KEY", "NEON_DATABASE_URL"),
        "any_of": (),
    },
    "mira-sparkplug-consumer": {
        "all": ("NEON_DATABASE_URL",),
        "any_of": (),
    },
    "mira-synthetic-dogfood-worker": {
        "all": ("NEON_DATABASE_URL", "PIPELINE_API_KEY"),
        "any_of": (),
    },
    "mira-web": {
        "all": ("NEON_DATABASE_URL", "PLG_JWT_SECRET"),
        "any_of": (),
    },
    "nango-db": {
        "all": ("NANGO_DB_PASSWORD",),
        "any_of": (),
    },
    "nango-server": {
        "all": ("NANGO_ENCRYPTION_KEY", "NANGO_SECRET_KEY", "NANGO_DB_PASSWORD"),
        "any_of": (),
    },
}

_KNOWN_SECRET_KEYS: frozenset[str] = frozenset(
    key
    for spec in REQUIRED_SECRETS_BY_SERVICE.values()
    for key in (
        *spec.get("all", ()),
        *(k for group in spec.get("any_of", ()) for k in group),
    )
)

# Standalone atomic wrapper executed INSIDE a single `doppler run --` process:
# validates mandatory keys in the exact injected os.environ, then executes the
# bounded `docker compose up` argv in that same environment (zero TOCTOU, zero shell).
_ATOMIC_COMPOSE_WRAPPER = (
    "import json, os, subprocess, sys; "
    "spec = json.loads(sys.argv[1]); "
    "sep = sys.argv.index('--', 2); "
    "cmd = sys.argv[sep + 1:]; "
    "miss = [k for k in spec.get('all', []) if not os.environ.get(k, '').strip()]; "
    "miss += ['|'.join(g) for g in spec.get('any_of', []) "
    "if not any(os.environ.get(k, '').strip() for k in g)]; "
    "(sys.stderr.write('missing required secrets: ' + ', '.join(miss) + '\\n'), sys.exit(2)) "
    "if miss else sys.exit(subprocess.run(cmd, env=os.environ).returncode)"
)


def _load_notify():
    try:
        from mira_crawler.reporting.telegram_notify import notify as _n  # type: ignore

        return _n
    except ImportError:
        pass
    import importlib.util

    tn_path = Path(__file__).resolve().parent.parent / "reporting" / "telegram_notify.py"
    if tn_path.exists():
        spec = importlib.util.spec_from_file_location("telegram_notify", tn_path)
        if spec and spec.loader:
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            return mod.notify

    def _stub(agent_key: str, message: str, **_: Any) -> bool:
        print(f"[{agent_key}] {message}")
        return True

    return _stub


notify = _load_notify()


# Re-use the heartbeat probes for the post-action re-check.
try:
    from mira_crawler.agents import heartbeat_monitor as hb  # type: ignore
except ImportError:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import heartbeat_monitor as hb  # type: ignore[no-redef]


# ── Action result ────────────────────────────────────────────────────────────


@dataclass
class HealAction:
    service: str
    hint: str
    action: str
    succeeded: bool
    details: str
    escalated: bool = False
    # Set when we've hit the retry cap and are suspending auto-heal for this
    # service (crash-loop breaker). prior_gaveups = how many give-ups were
    # already logged in the window, so main() can dedupe repeat escalations.
    gave_up: bool = False
    prior_gaveups: int = 0
    # True for sibling checks deduplicated onto an earlier recovery for the same
    # physical container in the same run; logged as `heal_dedup` so each physical
    # recovery counts once against MAX_HEAL_ATTEMPTS.
    deduplicated: bool = False
    target: str = ""


def _run(cmd: list[str], timeout: int = 60, cwd: str | None = None) -> tuple[int, str, str]:
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, cwd=cwd)
        return proc.returncode, proc.stdout, proc.stderr
    except subprocess.TimeoutExpired:
        return 124, "", f"timeout after {timeout}s"
    except FileNotFoundError as exc:
        return 127, "", f"binary not found: {exc}"
    except Exception as exc:  # noqa: BLE001
        return 1, "", str(exc)


# ── Playbooks ────────────────────────────────────────────────────────────────
# Each playbook returns a HealAction. They MUST be idempotent and bounded.


def _container_exists(service: str) -> bool:
    """True if a container with this exact name exists in ANY state.

    `docker restart` only works on a container that exists; a *removed*
    container (the 2026-06-04 + 2026-06-06 incidents) makes it error
    "No such container". Detect that up front and recreate instead.
    """
    rc, out, _ = _run(
        ["docker", "ps", "-a", "--filter", f"name=^{service}$", "--format", "{{.Names}}"],
        timeout=10,
    )
    return rc == 0 and bool(out.strip())


def _validate_token(label: str, value: str) -> str:
    cleaned = value.strip()
    if not cleaned or not _SAFE_TOKEN_RE.fullmatch(cleaned):
        raise ValueError(f"invalid {label}: {value!r}")
    return cleaned


def _validate_compose_file(value: str) -> str:
    cleaned = value.strip()
    if (
        not cleaned
        or cleaned.startswith("-")
        or not _SAFE_COMPOSE_FILE_RE.fullmatch(cleaned)
        or ".." in Path(cleaned).parts
    ):
        raise ValueError(f"invalid COMPOSE_FILE: {value!r}")
    return cleaned


def _validate_container_target(service: str, *, require_compose: bool = False) -> str:
    """Validate a target container name against the explicit allowlist.

    Rejects option-shaped strings (e.g. ``--build``) and unknown container names
    so untrusted stdin reports or CLI flags can never inject Docker/Compose flags.
    """
    if not isinstance(service, str) or not service or service.startswith("-"):
        raise ValueError(f"invalid container target: {service!r}")
    if not _SAFE_TOKEN_RE.fullmatch(service):
        raise ValueError(f"invalid container target: {service!r}")
    if require_compose:
        if service in SAAS_COMPOSE_SERVICES:
            return SAAS_COMPOSE_SERVICES[service]
        if service in EXTERNAL_CONTAINERS:
            raise ValueError(f"{service!r} is externally managed (not in {COMPOSE_FILE})")
        raise ValueError(f"unsupported container target: {service!r}")
    if service not in ALLOWED_CONTAINERS:
        raise ValueError(f"unsupported container target: {service!r}")
    return service


def _compose_service_name(service: str) -> str:
    """Resolve an allowlisted Docker container name to its docker-compose service key."""
    return _validate_container_target(service, require_compose=True)


def _use_doppler() -> bool:
    """Inject secrets via Doppler on compose recreate unless explicitly disabled."""
    return os.environ.get("MIRA_HEALER_USE_DOPPLER", "1").strip().lower() not in {
        "0",
        "false",
        "no",
        "off",
    }


def _doppler_strategy() -> tuple[str, str, str]:
    """Return the single authoritative Doppler injection mode: ``(mode, project, config)``.

    * ``disabled`` — ``MIRA_HEALER_USE_DOPPLER=0`` (explicit opt-out).
    * ``inherited`` — already launched under an outer ``doppler run`` (e.g. cron in
      ``scripts/install_crons.sh``), identified by ``DOPPLER_ENVIRONMENT``; validates
      that inherited project/config match immutable expected defaults (or explicit
      ``MIRA_HEALER_DOPPLER_PROJECT`` / ``MIRA_HEALER_DOPPLER_CONFIG`` overrides) and
      avoids nested ``doppler run``.
    * ``wrap`` — standalone execution; wraps secret validation and Compose atomically
      inside a single ``doppler run``.
    """
    if not _use_doppler():
        return ("disabled", "", "")
    if os.environ.get("DOPPLER_ENVIRONMENT", "").strip():
        expected_project = _validate_token(
            "MIRA_HEALER_DOPPLER_PROJECT",
            os.environ.get("MIRA_HEALER_DOPPLER_PROJECT", DEFAULT_DOPPLER_PROJECT),
        )
        expected_config = _validate_token(
            "MIRA_HEALER_DOPPLER_CONFIG",
            os.environ.get("MIRA_HEALER_DOPPLER_CONFIG", DEFAULT_DOPPLER_CONFIG),
        )
        inherited_project = _validate_token(
            "DOPPLER_PROJECT", os.environ.get("DOPPLER_PROJECT", "")
        )
        inherited_config = _validate_token("DOPPLER_CONFIG", os.environ.get("DOPPLER_CONFIG", ""))
        if inherited_project != expected_project or inherited_config != expected_config:
            raise ValueError(
                f"Doppler context mismatch: inherited {inherited_project}/{inherited_config} "
                f"!= expected {expected_project}/{expected_config}"
            )
        return ("inherited", inherited_project, inherited_config)
    project = _validate_token(
        "DOPPLER_PROJECT", os.environ.get("DOPPLER_PROJECT", DEFAULT_DOPPLER_PROJECT)
    )
    config = _validate_token(
        "DOPPLER_CONFIG", os.environ.get("DOPPLER_CONFIG", DEFAULT_DOPPLER_CONFIG)
    )
    return ("wrap", project, config)


def _credential_policy(compose_service: str) -> dict[str, tuple[Any, ...]]:
    """Return the explicit credential policy for ``compose_service`` or fail closed."""
    if compose_service in REQUIRED_SECRETS_BY_SERVICE:
        return REQUIRED_SECRETS_BY_SERVICE[compose_service]
    if compose_service in CREDENTIAL_FREE_SERVICES:
        return {"all": (), "any_of": ()}
    raise ValueError(f"no credential policy defined for compose service {compose_service!r}")


def _missing_secrets_from_env(compose_service: str, env: dict[str, str]) -> list[str]:
    """Return missing required credential key names (never secret values)."""
    spec = _credential_policy(compose_service)
    missing = [k for k in spec.get("all", ()) if not env.get(k, "").strip()]
    for group in spec.get("any_of", ()):
        if not any(env.get(k, "").strip() for k in group):
            missing.append("|".join(group))
    return missing


def _sanitize_failure_details(rc: int, out: str, err: str, *, context: str) -> str:
    """Classify subprocess failure into controlled, secret-safe diagnostics.

    Never echoes arbitrary raw stdout/stderr into ``HealAction.details``, NeonDB, or
    Telegram summaries so confidential env values can never leak on failure.
    """
    combined = f"{err or ''}\n{out or ''}"
    low = combined.lower()
    if "missing required secrets" in low:
        after = re.split(r"missing required secrets", combined, maxsplit=1, flags=re.IGNORECASE)[1]
        tokens = re.findall(r"[A-Z][A-Z0-9_]+(?:\|[A-Z][A-Z0-9_]+)*", after)
        safe_keys: list[str] = []
        for tok in tokens:
            parts = tok.split("|")
            if all(p in _KNOWN_SECRET_KEYS for p in parts) and tok not in safe_keys:
                safe_keys.append(tok)
        if safe_keys:
            return f"missing required secrets: {', '.join(safe_keys)}"
        return f"missing required secrets (rc={rc})"
    if rc == 124 or "timeout after" in low:
        return f"{context} timed out (rc={rc})"
    if rc == 127 or "binary not found" in low:
        return f"{context} binary not found (rc={rc})"
    if "no such service" in low:
        return f"{context} failed: no such service (rc={rc})"
    if "no such container" in low:
        return f"{context} failed: no such container (rc={rc})"
    if "doppler context mismatch" in low:
        return f"{context} failed: doppler context mismatch (rc={rc})"
    if "invalid token" in low or "unauthorized" in low or "doppler error" in low:
        return f"{context} failed: doppler auth/config error (rc={rc})"
    if (
        "pull access denied" in low
        or "no such image" in low
        or "unable to find image" in low
        or "manifest unknown" in low
    ):
        return f"{context} failed: local image unavailable (rc={rc})"
    return f"{context} failed (rc={rc})"


def _compose_up_cmd(service: str, *, force_recreate: bool = False) -> list[str]:
    """Build the bounded existing-image-only compose-up command for ONE allowlisted service.

    In standalone ``wrap`` mode, returns a single atomic ``doppler run`` command that
    validates mandatory secrets in the injected environment and then invokes
    ``docker compose up`` in that exact same environment.
    """
    compose_service = _compose_service_name(service)
    spec = _credential_policy(compose_service)
    compose_file = _validate_compose_file(os.environ.get("COMPOSE_FILE", COMPOSE_FILE))
    base = [
        "docker",
        "compose",
        "-f",
        compose_file,
        "up",
        "-d",
        "--no-deps",
        "--no-build",
        "--pull",
        "never",
    ]
    if force_recreate:
        base.append("--force-recreate")
    base.append(compose_service)
    mode, project, config = _doppler_strategy()
    if mode == "wrap":
        payload = json.dumps(
            {
                "all": list(spec.get("all", ())),
                "any_of": [list(g) for g in spec.get("any_of", ())],
            }
        )
        return [
            "doppler",
            "run",
            "--project",
            project,
            "--config",
            config,
            "--",
            sys.executable,
            "-I",
            "-c",
            _ATOMIC_COMPOSE_WRAPPER,
            payload,
            "--",
            *base,
        ]
    return base


def _compose_up(service: str, *, force_recreate: bool = False) -> tuple[int, str, str]:
    """(Re)create or start ONE service from its existing image with verified Doppler env.

    ``--no-deps`` avoids dependency churn; ``--no-build --pull never`` enforces the
    existing-image-only blast-radius contract (never implicitly rebuilds or pulls).
    Runs from ``MIRA_DIR`` with the relative compose file so the container joins the
    exact production compose project and networks. Validates mandatory service secrets
    within the exact same environment that Compose consumes (CRA-276 A2).
    """
    try:
        compose_service = _compose_service_name(service)
        mode, _, _ = _doppler_strategy()
        cmd = _compose_up_cmd(service, force_recreate=force_recreate)
    except ValueError as exc:
        return 2, "", str(exc)
    if mode in ("inherited", "disabled"):
        missing = _missing_secrets_from_env(compose_service, dict(os.environ))
        if missing:
            return (
                2,
                "",
                f"missing required secrets: {', '.join(missing)}",
            )
    return _run(cmd, timeout=180, cwd=os.environ.get("MIRA_DIR", MIRA_DIR))


def _await_container_health(service: str, attempts: int = 12, delay: int = 5) -> str:
    """Poll until the container's own healthcheck reports healthy (or we give
    up after ~60s). Transitional `(health: starting)` and `(unhealthy)` states
    are never treated as healthy."""
    import time

    last = "unknown"
    for _ in range(attempts):
        chk = hb.check_container(service)
        details = chk.details or ""
        if "(health: starting)" in details or "(unhealthy)" in details:
            last = hb.STATUS_DEGRADED
        else:
            last = chk.status
            if chk.status == hb.STATUS_HEALTHY:
                return last
        time.sleep(delay)
    return last


def recreate_container(service: str, hint: str, *, force_recreate: bool = False) -> HealAction:
    """Recreate a missing/stopped/env-drifted SaaS container, then wait for it to go healthy.

    Uses ``--no-deps --no-build --pull never`` (plus ``--force-recreate`` when refreshing
    an existing container's environment from Doppler).
    """
    try:
        mode, project, config = _doppler_strategy()
        cmd = _compose_up_cmd(service, force_recreate=force_recreate)
    except ValueError as exc:
        return HealAction(service, hint, f"compose up {service}", False, str(exc), escalated=True)
    compose_service = cmd[-1]
    flags = "--no-deps --no-build --pull never" + (" --force-recreate" if force_recreate else "")
    if mode == "wrap":
        action = f"doppler run -p {project} -c {config} -- docker compose up -d {flags} {compose_service}"
    elif mode == "inherited":
        action = (
            f"doppler(inherited {project}/{config}) docker compose up -d {flags} {compose_service}"
        )
    else:
        action = f"docker compose up -d {flags} {compose_service}"
    rc, out, err = (
        _compose_up(service, force_recreate=True) if force_recreate else _compose_up(service)
    )
    if rc != 0:
        return HealAction(
            service,
            hint,
            action,
            False,
            _sanitize_failure_details(rc, out, err, context="compose up"),
        )
    status = _await_container_health(service)
    ok = status == hb.STATUS_HEALTHY
    return HealAction(service, hint, action, ok, f"recreated → {status}")


def recreate_with_env(service: str, hint: str) -> HealAction:
    """Refresh a SaaS Compose container with Doppler credentials via bounded ``--force-recreate``.

    Externally managed containers (outside ``docker-compose.saas.yml``) fall back to
    bounded ``docker restart``; unknown or option-shaped names fail closed.
    """
    try:
        _validate_container_target(service, require_compose=False)
    except ValueError as exc:
        return HealAction(
            service, hint, f"recreate_with_env {service}", False, str(exc), escalated=True
        )
    if service in SAAS_COMPOSE_SERVICES:
        return recreate_container(service, hint, force_recreate=True)
    return restart_container(service, hint)


def restart_container(service: str, hint: str) -> HealAction:
    """Bounded in-place ``docker restart`` for allowlisted containers.

    Preserves existing container environment intentionally (e.g. externally managed
    containers or explicit in-place restarts). Falls back to compose recreate only
    when an allowlisted SaaS container is absent.
    """
    try:
        _validate_container_target(service, require_compose=False)
    except ValueError as exc:
        return HealAction(
            service, hint, f"docker restart {service}", False, str(exc), escalated=True
        )
    # A removed container can't be restarted — recreate it from the image (SaaS services only).
    if not _container_exists(service):
        if service in SAAS_COMPOSE_SERVICES:
            return recreate_container(service, hint)
        return HealAction(
            service,
            hint,
            f"docker restart {service}",
            False,
            f"{service!r} missing and externally managed (not in {COMPOSE_FILE})",
            escalated=True,
        )
    rc, out, err = _run(["docker", "restart", service], timeout=60)
    if rc == 0:
        return HealAction(service, hint, f"docker restart {service}", True, "ok")
    # Lost a race (container removed between the existence check and now), or
    # any other "no such container" — fall back to a recreate before failing.
    if "no such container" in (err or "").lower() and service in SAAS_COMPOSE_SERVICES:
        return recreate_container(service, hint)
    return HealAction(
        service,
        hint,
        f"docker restart {service}",
        False,
        _sanitize_failure_details(rc, out, err, context="docker restart"),
    )


def disk_cleanup(service: str, hint: str) -> HealAction:
    """Prune dangling docker objects + truncate big rotated logs."""
    rc1, _, _ = _run(["docker", "system", "prune", "-f"], timeout=120)
    # Trim log files >100M under /var/log/mira-agents (rotated, append-only).
    log_dir = Path(os.environ.get("LOG_DIR", "/var/log/mira-agents"))
    trimmed = []
    if log_dir.exists():
        for log in log_dir.glob("*.log"):
            try:
                if log.stat().st_size > 100 * 2**20:
                    log.write_text("")  # truncate, don't delete
                    trimmed.append(log.name)
            except Exception:  # noqa: BLE001
                pass
    details = f"docker prune rc={rc1} | trimmed={trimmed}"
    return HealAction(service, hint, "docker system prune -f + log trim", rc1 == 0, details)


def trigger_kb_cron(service: str, hint: str) -> HealAction:
    """Manually run the KB growth cron once — same command as the cron line."""
    mira_dir = Path(os.environ.get("MIRA_DIR", "/opt/mira"))
    script = mira_dir / "mira-crawler" / "cron" / "kb_growth_cron.py"
    if not script.exists():
        return HealAction(service, hint, "trigger_kb_cron", False, f"script not found: {script}")
    rc, out, err = _run(["python3", str(script)], timeout=300)
    details = "ok" if rc == 0 else _sanitize_failure_details(rc, out, err, context="kb_growth_cron")
    return HealAction(service, hint, f"python3 {script.name}", rc == 0, details)


def neondb_retry(service: str, hint: str) -> HealAction:
    """No restart possible — just re-probe a few times before escalating."""
    import time

    for attempt in range(3):
        chk = hb.check_neondb()
        if chk.status == hb.STATUS_HEALTHY:
            return HealAction(
                service, hint, "retry SELECT 1", True, f"recovered on attempt {attempt + 1}"
            )
        time.sleep(5)
    return HealAction(
        service, hint, "retry SELECT 1", False, "still failing after 3 retries — likely Neon-side"
    )


def noop_escalate(service: str, hint: str) -> HealAction:
    return HealAction(
        service,
        hint,
        "no playbook — escalate",
        False,
        "no automatic remediation defined",
        escalated=True,
    )


# ── Hint → playbook routing ──────────────────────────────────────────────────

PLAYBOOKS: dict[str, Callable[[str, str], HealAction]] = {
    "container_missing": recreate_container,  # removed OR stopped → compose up (restart can't recreate)
    "env_missing": recreate_with_env,  # explicit credential drift → Doppler --force-recreate
    "container_exited": recreate_with_env,  # SaaS compose: refresh Doppler env; external: docker restart
    "container_unhealthy": recreate_with_env,  # existing broken-env container gets fresh Doppler env
    "container_restarting": recreate_with_env,  # flapping/crash-looping → fresh Doppler env
    "api_5xx": recreate_with_env,  # endpoint backing container → refresh Doppler env if SaaS
    "endpoint_unreachable": noop_escalate,  # could be DNS / TLS / nginx — don't touch
    "bot_not_polling": recreate_with_env,
    "neondb_connection": neondb_retry,
    "disk_full": disk_cleanup,
    "kb_cron_stale": trigger_kb_cron,
}


# Map an HTTP-endpoint label to the container that backs it (must match
# deployment/nginx-app-factorylm.conf: /api/health -> mira-hub :3101,
# /api/scanbe/ -> mira-scan-backend, factorylm.com -> mira-web :3200).
ENDPOINT_TO_CONTAINER = {
    "app.factorylm.com/api/health": "mira-hub",
    "app.factorylm.com/api/scanbe/healthz": "mira-scan-backend",
    "factorylm.com": "mira-web",
}


# ── Orchestration ────────────────────────────────────────────────────────────


# Crash-loop breaker: after this many failed heals for one service inside the
# window, STOP re-attempting (a recreate that keeps failing isn't healing — it's
# churn) and escalate ONCE instead of every run. The 2026-07-08 incident fired an
# escalation every 15 min for hours because there was no cap.
MAX_HEAL_ATTEMPTS = int(os.environ.get("MAX_HEAL_ATTEMPTS", "4"))
HEAL_HISTORY_WINDOW_MIN = int(os.environ.get("HEAL_HISTORY_WINDOW_MIN", "120"))


def _heal_history(service: str, minutes: int) -> tuple[int, int]:
    """(failed_attempts, give_ups) logged for `service` in the last `minutes`.

    Returns (0, 0) on any DB error — fail toward attempting the heal, never
    toward silently giving up on a service.
    """
    url = os.environ.get("NEON_DATABASE_URL", "")
    if not url:
        return (0, 0)
    try:
        from sqlalchemy import create_engine, text
        from sqlalchemy.pool import NullPool

        engine = create_engine(url, poolclass=NullPool, connect_args={"sslmode": "require"})
    except Exception as exc:  # noqa: BLE001
        logger.warning("_heal_history failed (engine init): %s", type(exc).__name__)
        return (0, 0)

    for attempt in range(3):
        try:
            with engine.connect() as conn:
                row = conn.execute(
                    text(
                        "SELECT "
                        "  COUNT(*) FILTER (WHERE status = 'heal_failed'), "
                        "  COUNT(*) FILTER (WHERE status = 'heal_gaveup') "
                        "FROM system_health_log "
                        "WHERE service = :svc AND category = 'heal' "
                        "  AND ts > NOW() - make_interval(mins => :mins)"
                    ),
                    {"svc": service, "mins": minutes},
                ).first()
            if not row:
                return (0, 0)
            return (int(row[0] or 0), int(row[1] or 0))
        except Exception as exc:  # noqa: BLE001
            if hb.is_retryable_db_error(exc) and attempt < 2:
                time.sleep(0.2 * (attempt + 1))
                continue
            logger.warning("_heal_history failed: %s", type(exc).__name__)
            return (0, 0)
    return (0, 0)


def _related_history_labels(service: str, target: str) -> tuple[str, ...]:
    """Return every check label that maps to the same physical target container."""
    labels = {service, target}
    for ep_label, container in ENDPOINT_TO_CONTAINER.items():
        if container == target:
            labels.add(ep_label)
    if target == hb.TELEGRAM_BOT_CONTAINER:
        labels.add("telegram_polling")
    return tuple(sorted(labels))


def _target_heal_history(service: str, target: str, minutes: int) -> tuple[int, int]:
    """Aggregate crash-loop breaker history across all labels sharing ``target``."""
    total_failed = 0
    total_gaveups = 0
    for lbl in _related_history_labels(service, target):
        f, g = _heal_history(lbl, minutes)
        total_failed += f
        total_gaveups += g
    return (total_failed, total_gaveups)


def _resolve_target(service: str, hint: str) -> str:
    """Map non-container check labels (endpoints, telegram_polling) to their container."""
    if hint == "api_5xx":
        return ENDPOINT_TO_CONTAINER.get(service, service)
    if hint == "bot_not_polling" or service == "telegram_polling":
        return hb.TELEGRAM_BOT_CONTAINER
    return service


def _extract_actionable_checks(report: dict[str, Any]) -> list[dict[str, Any]]:
    """Collect DOWN checks plus actionable DEGRADED checks (unhealthy/restarting/env_missing).

    Excludes transitional `(health: starting)` and latency-only degraded checks.
    """
    actionable: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for item in report.get("down", []):
        svc = item.get("service") or "?"
        hint = (item.get("extra") or {}).get("remediation_hint") or ""
        key = (svc, hint)
        if key not in seen:
            seen.add(key)
            actionable.append(item)
    for item in report.get("degraded", []):
        hint = (item.get("extra") or {}).get("remediation_hint") or ""
        if hint not in hb.ACTIONABLE_DEGRADED_HINTS:
            continue
        svc = item.get("service") or "?"
        key = (svc, hint)
        if key not in seen:
            seen.add(key)
            actionable.append(item)
    return actionable


def heal_one(check: dict[str, Any], dry_run: bool = False) -> HealAction:
    service: str = check.get("service") or "?"
    hint: str = (check.get("extra") or {}).get("remediation_hint") or ""
    playbook = PLAYBOOKS.get(hint, noop_escalate)
    target = _resolve_target(service, hint)

    if dry_run:
        return HealAction(
            service, hint, f"DRY-RUN: would call {playbook.__name__}({target})", True, "dry-run"
        )

    # Crash-loop breaker: evaluate eligibility across all check labels sharing the
    # resolved target so a container at MAX_HEAL_ATTEMPTS cannot be recreated via an
    # endpoint alias regardless of check order.
    failed, gaveups = _target_heal_history(service, target, HEAL_HISTORY_WINDOW_MIN)
    if failed >= MAX_HEAL_ATTEMPTS:
        logger.warning(
            "giving up on %s — %d failed heals in %dm; auto-heal suspended",
            service,
            failed,
            HEAL_HISTORY_WINDOW_MIN,
        )
        return HealAction(
            service,
            hint,
            f"gave up after {failed} failed attempts",
            False,
            f"{failed} failed heal attempts in {HEAL_HISTORY_WINDOW_MIN}m — "
            "auto-heal suspended, needs manual fix",
            escalated=True,
            gave_up=True,
            prior_gaveups=gaveups,
        )

    logger.info("healing %s via %s (target=%s)", service, playbook.__name__, target)
    action = playbook(target, hint)
    action.service = service  # preserve original service label for logging
    action.target = target
    return action


_CONTAINER_PLAYBOOKS = frozenset({recreate_container, recreate_with_env, restart_container})


def heal_all(checks: list[dict[str, Any]], dry_run: bool = False) -> list[HealAction]:
    """Run playbooks across ``checks``, deduplicating container recoveries per resolved target."""
    actions: list[HealAction] = []
    handled_containers: dict[str, HealAction] = {}
    for c in checks:
        service: str = c.get("service") or "?"
        hint: str = (c.get("extra") or {}).get("remediation_hint") or ""
        playbook = PLAYBOOKS.get(hint, noop_escalate)
        target = _resolve_target(service, hint)
        if not dry_run and playbook in _CONTAINER_PLAYBOOKS and target in handled_containers:
            prior = handled_containers[target]
            actions.append(
                HealAction(
                    service=service,
                    hint=hint,
                    action=f"deduplicated ({target} already handled via {prior.service})",
                    succeeded=prior.succeeded,
                    details=prior.details,
                    escalated=prior.escalated,
                    gave_up=prior.gave_up,
                    prior_gaveups=prior.prior_gaveups,
                    deduplicated=True,
                    target=target,
                )
            )
            continue
        action = heal_one(c, dry_run=dry_run)
        if not action.target:
            action.target = target
        actions.append(action)
        if not dry_run and playbook in _CONTAINER_PLAYBOOKS:
            handled_containers[target] = action
    return actions


def reverify(checks: list[dict[str, Any]]) -> dict[str, str]:
    """Re-run only the probes for services we tried to heal. Returns service→status."""
    http_by_label = {
        label: (url, expect, timeout) for label, url, expect, timeout in hb.HTTP_ENDPOINTS
    }
    by_service: dict[str, str] = {}
    for c in checks:
        svc = c.get("service") or "?"
        cat = c.get("category")
        try:
            if cat == "service" and svc in hb.CRITICAL_CONTAINERS:
                by_service[svc] = hb.check_container(svc).status
            elif cat == "endpoint" and svc in http_by_label:
                url, expect, timeout = http_by_label[svc]
                by_service[svc] = hb.check_http(svc, url, expect, timeout).status
            elif svc == "telegram_polling":
                by_service[svc] = hb.check_telegram_polling().status
            elif svc == "neondb":
                by_service[svc] = hb.check_neondb().status
            elif svc == "kb_cron":
                by_service[svc] = hb.check_kb_cron_freshness().status
            elif svc == "disk":
                by_service[svc] = hb.check_disk().status
            else:
                by_service[svc] = "unverified"
        except Exception as exc:  # noqa: BLE001
            by_service[svc] = f"verify_error: {type(exc).__name__}"
    return by_service


def log_actions(actions: list[HealAction], dry_run: bool = False) -> None:
    if dry_run or not actions:
        return
    url = os.environ.get("NEON_DATABASE_URL", "")
    if not url:
        return
    try:
        from sqlalchemy import create_engine, text
        from sqlalchemy.pool import NullPool

        engine = create_engine(url, poolclass=NullPool, connect_args={"sslmode": "require"})
    except Exception as exc:  # noqa: BLE001
        logger.warning("log_actions failed (engine init): %s", type(exc).__name__)
        return

    for attempt in range(3):
        try:
            with engine.begin() as conn:
                for a in actions:
                    if a.deduplicated:
                        status = "heal_dedup"
                    else:
                        status = (
                            "healed"
                            if a.succeeded
                            else "heal_gaveup"
                            if a.gave_up
                            else "heal_failed"
                        )
                    conn.execute(
                        text(
                            "INSERT INTO system_health_log "
                            "(service, status, latency_ms, details, category, action_taken, extra) "
                            "VALUES (:service, :status, 0, :details, 'heal', :action, :extra)"
                        ),
                        {
                            "service": a.service,
                            "status": status,
                            "details": a.details[:500],
                            "action": a.action[:200],
                            "extra": json.dumps(
                                {
                                    "hint": a.hint,
                                    "escalated": a.escalated,
                                    "deduplicated": a.deduplicated,
                                }
                            ),
                        },
                    )
            return
        except Exception as exc:  # noqa: BLE001
            if hb.is_retryable_db_error(exc) and attempt < 2:
                logger.warning(
                    "log_actions: retryable DB error (attempt %d) — %s",
                    attempt + 1,
                    type(exc).__name__,
                )
                time.sleep(0.2 * (attempt + 1))
                continue
            logger.warning("log_actions failed: %s", type(exc).__name__)
            return


def _should_notify(actions: list[HealAction]) -> bool:
    """Notify when there's new information: any non-give-up action, or the FIRST
    give-up for a service (no give-up logged yet in the window). Suppresses the
    every-run repeat escalation for services we've already alerted a give-up on
    (the 2026-07-08 every-15-min spam)."""
    return any(not a.gave_up or a.prior_gaveups == 0 for a in actions)


def format_telegram_summary(actions: list[HealAction], post_status: dict[str, str]) -> str:
    if not actions:
        return ""
    lines = [f"*Self-Healer — {datetime.now(timezone.utc).strftime('%H:%M UTC')}*"]
    for a in actions:
        emoji = "✅" if a.succeeded and post_status.get(a.service) == hb.STATUS_HEALTHY else "❌"
        lines.append(f"{emoji} `{a.service}` ({a.hint or 'unknown'})")
        lines.append(f"   action: {a.action}")
        if a.details:
            lines.append(f"   details: {a.details[:140]}")
        post = post_status.get(a.service, "unverified")
        lines.append(f"   recheck: {post}")
        if a.escalated or post != hb.STATUS_HEALTHY:
            lines.append("   ⚠️ *escalating — manual fix needed*")
    return "\n".join(lines)


# ── Entry point ──────────────────────────────────────────────────────────────


def load_input(args: argparse.Namespace) -> dict[str, Any]:
    """Get the heartbeat report we'll act on. Three sources, in priority order:
    1. --stdin   (heartbeat piped in)
    2. --service (one-shot, pretend that one service is down)
    3. fresh probe (run heartbeat ourselves)"""
    if args.stdin:
        return json.loads(sys.stdin.read())
    if args.service:
        return {
            "down": [
                {
                    "service": args.service,
                    "category": "service",
                    "extra": {"remediation_hint": "container_exited"},
                }
            ]
        }
    # Run a fresh probe.
    checks = hb.run_all_checks()
    score = hb.health_score(checks)
    # Persist this probe so we have a fresh baseline before we touch anything.
    hb.persist(checks, score, dry_run=False)
    from dataclasses import asdict

    down = [asdict(c) for c in checks if c.status == hb.STATUS_DOWN]
    degraded = [asdict(c) for c in checks if c.status == hb.STATUS_DEGRADED]
    return {"down": down, "degraded": degraded, "score": score}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Self-Healer — fix DOWN services")
    parser.add_argument("--dry-run", action="store_true", help="Print actions, don't execute")
    parser.add_argument(
        "--stdin", action="store_true", help="Read heartbeat JSON from stdin instead of probing"
    )
    parser.add_argument("--service", default=None, help="One-shot: heal a specific service")
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args(argv)

    if args.quiet:
        logger.setLevel(logging.WARNING)

    if os.geteuid() == 0 and not os.environ.get("MIRA_HEALER_ALLOW_ROOT"):
        logger.error("refusing to run as root — set MIRA_HEALER_ALLOW_ROOT=1 to override")
        return 3

    # Stand down during a deploy: the deploy is (re)creating the core stack, so
    # "container missing" is expected. Acting now would race the deploy's own
    # recreate and fire false escalations — the 2026-07-08 incident.
    if not args.dry_run and hb.deploy_in_progress():
        logger.info("deploy in progress — standing down (not touching containers)")
        return 0

    report = load_input(args)
    actionable = _extract_actionable_checks(report)
    if not actionable:
        logger.info("nothing actionable — exiting")
        return 0

    actions = heal_all(actionable, dry_run=args.dry_run)
    post_status = {} if args.dry_run else reverify(actionable)
    if not args.dry_run:
        # Incorporate post-heal verification into action outcome BEFORE persisting so
        # failed endpoint/service rechecks record `heal_failed` and trip the breaker.
        for a in actions:
            post = post_status.get(a.service)
            if a.succeeded and post and post != hb.STATUS_HEALTHY:
                a.succeeded = False
                a.details = f"{a.details} (recheck: {post})"
        # If a deduplicated sibling failed recheck while its primary succeeded, promote
        # that failure to the primary's single physical-attempt slot so the failure is
        # still counted ONCE against MAX_HEAL_ATTEMPTS (never 0 and never 2).
        primary_by_target = {a.target: a for a in actions if not a.deduplicated and a.target}
        for a in actions:
            if a.deduplicated and not a.succeeded and a.target in primary_by_target:
                primary = primary_by_target[a.target]
                if primary.succeeded:
                    primary.succeeded = False
                    primary.details = f"{primary.details} (sibling {a.service} recheck failed)"
    log_actions(actions, dry_run=args.dry_run)
    summary = format_telegram_summary(actions, post_status)

    if args.dry_run:
        print(summary)
        return 0

    # Escalation dedup: don't re-alert every run for a service we've already
    # given up on. Notify when there's new information — any non-give-up action,
    # or the FIRST give-up for a service (no give-up logged yet in the window).
    should_notify = _should_notify(actions)
    if summary and should_notify:
        notify("system", summary)
    elif summary:
        logger.info(
            "suppressing repeat escalation (already alerted): %s",
            [a.service for a in actions if a.gave_up],
        )

    failed = [
        a
        for a in actions
        if not a.succeeded
        or (post_status.get(a.service) and post_status[a.service] != hb.STATUS_HEALTHY)
    ]
    return 0 if not failed else 2


if __name__ == "__main__":
    sys.exit(main())
