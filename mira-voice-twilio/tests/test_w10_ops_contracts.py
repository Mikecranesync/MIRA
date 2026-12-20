"""Offline static validation tests for W10 ops contracts (BD-9, TJ-5, Codex Round 7).

Verifies:
- Dockerfile: pinned Python 3.12-slim base image, non-root USER, HEALTHCHECK on /health,
  persistent /data POSIX volume for SQLite WAL, uvicorn serving mira_voice.app:app,
  and zero Anthropic/Claude/LangChain dependencies.
- docker-compose.yml: single service, restart: unless-stopped, named POSIX volume on /data,
  healthcheck, offline default MIRA_OFFLINE_ONLY=1, zero hardcoded secrets, and zero
  Claude/Anthropic environment variables.
- docs/DEPLOYMENT_AND_ROLLBACK.md: PLAN ONLY — NOT PROVISIONED stamp, ~$8-$10/mo dedicated
  always-on hosting target, explicit bans on Cloud Run + SQLite WAL and $0 scale-to-zero,
  <= 5 min rollback runbook, /health 200 truthfulness contract, and 20-minute cold-idle
  <= 2,000 ms verification script/procedure.
- docs/RUNBOOK_G6.md: $20 cash reserve ($4 Pre-Judging / $16 Official Judging, $19.50 active
  stop + $0.50 bounded decline reserve covering 51 declined legs), $1.25/day Pre-Judging hard
  cap vs $3.00/day Official Judging soft alert, and explicit Codex Round 7 G6 blocker notice
  requiring proven enforceable upstream Twilio DID-pause cutoff (local hangup insufficient).
"""

from __future__ import annotations

import re
from pathlib import Path

import yaml

PACKAGE_ROOT = Path(__file__).resolve().parent.parent
DOCKERFILE_PATH = PACKAGE_ROOT / "Dockerfile"
COMPOSE_PATH = PACKAGE_ROOT / "docker-compose.yml"
DEPLOY_DOC_PATH = PACKAGE_ROOT / "docs" / "DEPLOYMENT_AND_ROLLBACK.md"
RUNBOOK_G6_PATH = PACKAGE_ROOT / "docs" / "RUNBOOK_G6.md"


def _strip_dockerfile_comments(text: str) -> list[str]:
    return [
        line.strip()
        for line in text.splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]


class TestDockerfileContracts:
    def test_dockerfile_exists(self) -> None:
        assert DOCKERFILE_PATH.is_file()

    def test_pinned_python_312_slim_base_image(self) -> None:
        lines = _strip_dockerfile_comments(DOCKERFILE_PATH.read_text(encoding="utf-8"))
        from_lines = [line for line in lines if line.upper().startswith("FROM ")]
        assert len(from_lines) == 1, "Single-stage or single-service image expected"
        base = from_lines[0]
        assert re.match(r"^FROM\s+python:3\.12\.\d+-slim(?:\S*)?$", base), (
            f"Base image must pin an exact python:3.12.<patch>-slim tag, got: {base}"
        )
        assert ":latest" not in base.lower()

    def test_non_root_user(self) -> None:
        lines = _strip_dockerfile_comments(DOCKERFILE_PATH.read_text(encoding="utf-8"))
        user_lines = [line for line in lines if line.upper().startswith("USER ")]
        assert user_lines, "Dockerfile must declare a non-root USER"
        final_user = user_lines[-1].split(None, 1)[1].strip()
        assert final_user not in {"root", "0", "0:0"}, (
            f"Final USER must be non-root, got: {final_user}"
        )

    def test_healthcheck_against_health_endpoint(self) -> None:
        text = DOCKERFILE_PATH.read_text(encoding="utf-8")
        assert re.search(r"^\s*HEALTHCHECK\b", text, re.MULTILINE), (
            "Dockerfile must define an explicit HEALTHCHECK"
        )
        assert "/health" in text, "HEALTHCHECK must probe /health"

    def test_persistent_data_volume_for_sqlite_wal(self) -> None:
        lines = _strip_dockerfile_comments(DOCKERFILE_PATH.read_text(encoding="utf-8"))
        volume_lines = [line for line in lines if line.upper().startswith("VOLUME ")]
        assert any("/data" in line for line in volume_lines), (
            "Dockerfile must declare persistent POSIX VOLUME ['/data']"
        )
        assert any("MIRA_VOICE_DB_PATH=/data/" in line for line in lines)

    def test_uvicorn_serves_mira_voice_app(self) -> None:
        text = DOCKERFILE_PATH.read_text(encoding="utf-8")
        assert "uvicorn" in text
        assert "mira_voice.app:app" in text

    def test_zero_anthropic_claude_langchain_deps(self) -> None:
        lines = _strip_dockerfile_comments(DOCKERFILE_PATH.read_text(encoding="utf-8"))
        non_comment_text = "\n".join(lines).lower()
        for forbidden in ("anthropic", "claude", "langchain"):
            assert forbidden not in non_comment_text, (
                f"Forbidden dependency or reference '{forbidden}' found in Dockerfile instructions"
            )


class TestDockerComposeContracts:
    def _load_compose(self) -> dict:
        assert COMPOSE_PATH.is_file()
        data = yaml.safe_load(COMPOSE_PATH.read_text(encoding="utf-8"))
        assert isinstance(data, dict)
        return data

    def test_single_service_restart_policy_and_pinned_image(self) -> None:
        compose = self._load_compose()
        services = compose.get("services", {})
        assert len(services) == 1, "Compose must define exactly one service"
        service = next(iter(services.values()))
        assert service.get("restart") == "unless-stopped"
        image = str(service.get("image", ""))
        assert image and ":latest" not in image.lower()

    def test_named_posix_volume_mounted_at_data(self) -> None:
        compose = self._load_compose()
        service = next(iter(compose["services"].values()))
        mounts = service.get("volumes", [])
        assert any(str(m).endswith(":/data") for m in mounts), (
            "Service must mount a named POSIX volume at /data"
        )
        top_volumes = compose.get("volumes", {})
        assert isinstance(top_volumes, dict) and len(top_volumes) >= 1
        named_vol = next(str(m).split(":", 1)[0] for m in mounts if str(m).endswith(":/data"))
        assert named_vol in top_volumes, (
            f"Mounted volume '{named_vol}' must be declared in top-level volumes"
        )

    def test_healthcheck_and_offline_defaults(self) -> None:
        compose = self._load_compose()
        service = next(iter(compose["services"].values()))
        hc = service.get("healthcheck", {})
        assert hc, "Service must define a healthcheck"
        assert "/health" in str(hc.get("test", ""))

        env = service.get("environment", {})
        assert isinstance(env, dict)
        offline_val = str(env.get("MIRA_OFFLINE_ONLY", ""))
        assert offline_val in {"1", "${MIRA_OFFLINE_ONLY:-1}"}, (
            f"MIRA_OFFLINE_ONLY must default to 1, got: {offline_val!r}"
        )
        assert env.get("MIRA_LLM_PROVIDER") == "openai_direct"
        assert env.get("MIRA_LLM_FALLBACK") == "none"

    def test_no_hardcoded_secrets(self) -> None:
        raw = COMPOSE_PATH.read_text(encoding="utf-8")
        # Catch common secret formats if ever accidentally pasted
        secret_patterns = [
            r"sk-[A-Za-z0-9_-]{16,}",
            r"AC[0-9a-f]{32}",
            r"AIza[0-9A-Za-z_-]{20,}",
        ]
        for pattern in secret_patterns:
            assert not re.search(pattern, raw), (
                f"Potential hardcoded secret matched pattern {pattern!r} in docker-compose.yml"
            )

        compose = self._load_compose()
        service = next(iter(compose["services"].values()))
        env = service.get("environment", {})
        secret_keys = (
            "OPENAI_API_KEY",
            "TWILIO_ACCOUNT_SID",
            "TWILIO_AUTH_TOKEN",
            "MIRA_VOICE_HMAC_SECRET",
            "SERPER_API_KEY",
        )
        for key in secret_keys:
            val = str(env.get(key, ""))
            assert val == "" or re.fullmatch(r"\$\{[A-Z0-9_]+:-\}", val), (
                f"Secret env var {key} must be an empty placeholder, got: {val!r}"
            )

    def test_zero_claude_or_anthropic_env_vars(self) -> None:
        raw = COMPOSE_PATH.read_text(encoding="utf-8").lower()
        assert "anthropic" not in raw
        assert "claude" not in raw


class TestDeploymentAndRollbackDocContracts:
    def test_plan_only_not_provisioned_stamp(self) -> None:
        text = DEPLOY_DOC_PATH.read_text(encoding="utf-8")
        assert "PLAN ONLY — NOT PROVISIONED" in text

    def test_hosting_target_and_explicit_bans(self) -> None:
        text = DEPLOY_DOC_PATH.read_text(encoding="utf-8")
        assert "$8–$10/mo" in text
        assert "POSIX" in text
        assert re.search(r"Cloud Run\s*\+\s*SQLite WAL", text, re.IGNORECASE)
        assert re.search(r"\$0.*scale-to-zero", text, re.IGNORECASE)
        assert re.search(r"(?:EXPLICITLY BANNED|PROHIBITED)", text)

    def test_rollback_rto_and_preflight_contract(self) -> None:
        text = DEPLOY_DOC_PATH.read_text(encoding="utf-8")
        assert "<= 5 min" in text
        assert "6-hash" in text.lower()
        assert "403" in text
        assert "<ConversationRelay>" in text

    def test_health_200_truthfulness_contract(self) -> None:
        text = DEPLOY_DOC_PATH.read_text(encoding="utf-8")
        assert re.search(
            r"GET /health.*200.*NEVER proves a judge can complete a phone call",
            text,
            re.IGNORECASE,
        )
        assert "Tier A" in text and "Tier B" in text and "Tier C" in text

    def test_cold_idle_20_min_verification_script(self) -> None:
        text = DEPLOY_DOC_PATH.read_text(encoding="utf-8")
        assert "20-Minute Cold-Idle" in text or "20-min" in text.lower()
        assert "<= 2,000 ms" in text
        assert "IDLE_SECONDS" in text
        assert "X-Twilio-Signature" in text
        assert "MAX_LATENCY_MS" in text


class TestRunbookG6Contracts:
    def test_cash_reserve_and_sub_caps(self) -> None:
        text = RUNBOOK_G6_PATH.read_text(encoding="utf-8")
        assert "$20.00" in text
        assert "$4.00" in text
        assert "$16.00" in text
        assert "$19.50" in text
        assert "$0.50" in text
        assert "51" in text
        assert "$0.009775" in text

    def test_daily_cap_vs_soft_alert_distinction(self) -> None:
        text = RUNBOOK_G6_PATH.read_text(encoding="utf-8")
        assert "$1.25/day" in text
        assert "$3.00/day" in text
        assert re.search(r"\$3\.00/day.*SOFT ALERT ONLY", text, re.IGNORECASE)
        assert re.search(r"NOT a hard daily cutoff", text, re.IGNORECASE)

    def test_codex_round_7_g6_upstream_cutoff_blocker_notice(self) -> None:
        text = RUNBOOK_G6_PATH.read_text(encoding="utf-8")
        assert "Codex Round 7" in text
        assert "#7857207825" in text
        assert "BLOCKED" in text
        assert re.search(r"upstream Twilio DID-pause cutoff", text, re.IGNORECASE)
        assert re.search(r"billable carrier exposure", text, re.IGNORECASE)
        assert re.search(r"pause.*delay", text, re.IGNORECASE)
        assert re.search(r"Local\s+`<Hangup/>`\s+alone\s+is\s+INSUFFICIENT", text, re.IGNORECASE)

    def test_four_number_settlement_and_no_auto_cap_increase(self) -> None:
        text = RUNBOOK_G6_PATH.read_text(encoding="utf-8")
        for field in (
            "openai_gross_usd",
            "openai_credit_applied_usd",
            "openai_residual_cash_usd",
            "twilio_settled_all_in_usd",
        ):
            assert field in text
        assert re.search(r"ZERO automatic cap increase", text, re.IGNORECASE)
