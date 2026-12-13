"""Portability guards for AGENTS.md (CLAUDE-RETIREMENT-001).

Codex and Antigravity read AGENTS.md, not CLAUDE.md, and do not load .claude/rules/
or the .claude/settings.json PreToolUse guards. These tests keep AGENTS.md complete,
and free of known-false statements. The Codex guard port is in PR #6569.
"""

from __future__ import annotations

import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
AGENTS = REPO / "AGENTS.md"
RULES = REPO / ".claude" / "rules"
DEV_GUARDS = REPO / "docs" / "agents" / "dev-guards.md"
RETIREMENT = REPO / "docs" / "agents" / "claude-retirement.md"

FORBIDDEN = ["Anthropic API", "Codex API", "v3.4.0", "GSDEngine"]


def _agents_text() -> str:
    return AGENTS.read_text(encoding="utf-8")


def _rule_names() -> list[str]:
    return sorted(p.name for p in RULES.glob("*.md"))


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


def test_force_lease_is_pinned_to_expected_sha() -> None:
    """A bare --force-with-lease reads the tracking ref at push time (review F10)."""
    text = DEV_GUARDS.read_text(encoding="utf-8")
    bare = re.findall(r"--force-with-lease(?!=)", text)
    assert bare == [], "bare --force-with-lease found; pin it as --force-with-lease=<branch>:<sha>"
    assert "--force-with-lease=${branch}:${expected}" in text


def test_push_scan_covers_outgoing_commits_not_index() -> None:
    """`gitleaks protect --staged` scans the index only; pushes need the outgoing range (review F9)."""
    text = DEV_GUARDS.read_text(encoding="utf-8")
    assert "gitleaks git --log-opts" in text
    assert "--not --remotes=origin" in text
    assert "@{u}..HEAD" in text


def test_hooks_path_prerequisite_is_stated() -> None:
    """Fresh clones need core.hooksPath set before the pre-commit hook runs (review F8)."""
    text = RETIREMENT.read_text(encoding="utf-8")
    assert "git config core.hooksPath .githooks" in text
    assert "still run on every commit" not in text
    agents = _agents_text()
    assert "still run" not in agents or "core.hooksPath .githooks" in agents
    assert "git config core.hooksPath .githooks" in agents
