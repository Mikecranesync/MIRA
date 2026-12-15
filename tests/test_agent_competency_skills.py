"""Contract tests ensuring reusable agent testing skills and competency runner stay discoverable and lint-clean."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent

REQUIRED_TESTING_SKILLS = (
    "factorylm-customer-journey-qa",
    "technician-manual-citation-safety-qa",
    "agent-testing-competency-suite",
)


def test_skills_lint_clean() -> None:
    proc = subprocess.run(
        [sys.executable, str(REPO_ROOT / "tools" / "skills_lint.py"), str(REPO_ROOT)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"skills_lint failed:\n{proc.stdout}\n{proc.stderr}"
    assert "skills_lint: clean" in proc.stdout


@pytest.mark.parametrize("skill_name", REQUIRED_TESTING_SKILLS)
def test_testing_skills_discoverable_for_claude_codex_and_antigravity(skill_name: str) -> None:
    claude_dir = REPO_ROOT / ".claude" / "skills" / skill_name
    agents_link = REPO_ROOT / ".agents" / "skills" / skill_name
    skill_md = claude_dir / "SKILL.md"
    openai_yaml = claude_dir / "agents" / "openai.yaml"

    assert skill_md.is_file(), f"Missing canonical skill file: {skill_md}"
    assert agents_link.is_symlink(), f"Missing Codex/Antigravity symlink: {agents_link}"
    assert agents_link.resolve() == claude_dir.resolve()
    assert openai_yaml.is_file(), f"Missing Codex policy file: {openai_yaml}"

    body = skill_md.read_text(encoding="utf-8").lower()
    assert "actions ask first" in body, f"{skill_name} must declare guidance 'actions ask first'"
    assert "stop condition" in body, f"{skill_name} must declare explicit stop conditions"
    assert "unverified" in body, f"{skill_name} must document UNVERIFIED handling"


def test_competency_runner_scripts_exist_and_parse() -> None:
    for rel in (
        "tools/qa/agent_competency_suite.mjs",
        "tools/qa/competency_fixture_server.mjs",
    ):
        script = REPO_ROOT / rel
        assert script.is_file(), f"Missing executable competency script: {script}"
        proc = subprocess.run(
            ["node", "--check", str(script)],
            capture_output=True,
            text=True,
            check=False,
        )
        assert proc.returncode == 0, f"node --check failed for {rel}: {proc.stderr}"
