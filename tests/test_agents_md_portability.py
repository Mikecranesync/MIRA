"""Portability guards for AGENTS.md and the Codex hook mirror (CLAUDE-RETIREMENT-001).

Codex and Antigravity read AGENTS.md, not CLAUDE.md, and do not load .claude/rules/
or the .claude/settings.json PreToolUse guards. These tests keep AGENTS.md complete,
free of known-false statements, and keep .codex/hooks.json in step with the Claude guards.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
AGENTS = REPO / "AGENTS.md"
RULES = REPO / ".claude" / "rules"
SETTINGS = REPO / ".claude" / "settings.json"
CODEX_HOOKS = REPO / ".codex" / "hooks.json"

FORBIDDEN = ["Anthropic API", "Codex API", "v3.4.0", "GSDEngine"]


def _agents_text() -> str:
    return AGENTS.read_text(encoding="utf-8")


def _rule_names() -> list[str]:
    return sorted(p.name for p in RULES.glob("*.md"))


def _pretooluse_commands(settings: dict) -> list[str]:
    commands: list[str] = []
    for entry in settings.get("hooks", {}).get("PreToolUse", []):
        for hook in entry.get("hooks", []):
            commands.append(hook.get("command", ""))
    return commands


def _guard_scripts_in(commands: list[str]) -> set[str]:
    names: set[str] = set()
    for cmd in commands:
        names.update(re.findall(r"tools/hooks/([A-Za-z0-9_.-]+\.sh)", cmd))
    return names


def test_agents_md_names_every_rule_file() -> None:
    text = _agents_text()
    rules = _rule_names()
    assert len(rules) >= 27, f"expected at least 27 rule files, found {len(rules)}"
    missing = [name for name in rules if f".claude/rules/{name}" not in text]
    assert missing == [], f"AGENTS.md does not name these rule files: {missing}"


def test_agents_md_has_no_known_false_statements() -> None:
    text = _agents_text()
    hits = [term for term in FORBIDDEN if term in text]
    assert hits == [], f"AGENTS.md contains forbidden stale terms: {hits}"


def test_agents_md_length_budget() -> None:
    lines = _agents_text().splitlines()
    assert len(lines) <= 170, f"AGENTS.md is {len(lines)} lines; budget is 170"


def test_codex_hooks_mirror_claude_pretooluse_guards() -> None:
    settings = json.loads(SETTINGS.read_text(encoding="utf-8"))
    claude_cmds = _pretooluse_commands(settings)
    claude_guards = _guard_scripts_in(claude_cmds)
    assert {
        "git-state-guard.sh",
        "prod-guard.sh",
        "rm-guard.sh",
        "worktree-file-guard.sh",
    } <= claude_guards
    assert any("protect --staged" in c for c in claude_cmds), "Claude gitleaks gate not found"

    codex_text = CODEX_HOOKS.read_text(encoding="utf-8")
    codex_guards = _guard_scripts_in([codex_text])
    missing = sorted(claude_guards - codex_guards)
    assert missing == [], f".codex/hooks.json does not invoke these Claude guards: {missing}"
    assert "codex-gitleaks-staged.sh" in codex_text, "Codex gitleaks gate not wired"


def test_agents_md_keeps_cloud_egress_boundary() -> None:
    """The entry point must send a new-egress question to the controlling policy (review F6)."""
    text = _agents_text()
    start = text.index("## 3. Hard constraints")
    end = text.index("\n## ", start + 1)
    section = text[start:end]
    for needle in (
        "NeonDB",
        "Serper",
        "docs/adr/0036-hub-nameplate-vision-and-discovery-egress.md",
        "Together",
        "docs/zta/together-governed-cloud-exception.md",
    ):
        assert needle in section, f"hard constraints lost the egress reference: {needle}"
