"""Portability and consolidation guards for AGENTS.md, CLAUDE.md, and .agents/rules/.

Phase 2 Item 1 consolidated 28 `.claude/rules/*.md` files into 8 canonical
`.agents/rules/*.md` rulebooks (5 always-on + 3 path-scoped) and shrank root
`CLAUDE.md` to a 5-line shim pointing to `AGENTS.md`, `.agents/rules/`,
ADR-0040, and `docs/architecture/container-map.md`.
"""

from __future__ import annotations

from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
AGENTS = REPO / "AGENTS.md"
CLAUDE = REPO / "CLAUDE.md"
RULES = REPO / ".agents" / "rules"
LEGACY_RULES = REPO / ".claude" / "rules"

EXPECTED_RULES = [
    "01-safety-and-security.md",
    "02-uns-and-tenant-law.md",
    "03-session-and-tdd-protocol.md",
    "04-evidence-and-engineering.md",
    "05-unified-ui-cutover.md",
    "06-frontend-and-ui-style.md",
    "07-backend-python-and-codegraph.md",
    "08-data-migrations-and-ingest.md",
]

FORBIDDEN_STALE_TERMS = ["Anthropic API", "Codex API", "v3.4.0", "GSDEngine"]


def _agents_text() -> str:
    return AGENTS.read_text(encoding="utf-8")


def _claude_text() -> str:
    return CLAUDE.read_text(encoding="utf-8")


def test_exact_eight_consolidated_rulebooks_exist() -> None:
    on_disk = sorted(p.name for p in RULES.glob("*.md"))
    assert on_disk == EXPECTED_RULES, f"expected 8 consolidated rulebooks, found {on_disk}"


def test_legacy_claude_rules_directory_has_no_rule_files() -> None:
    legacy = sorted(p.name for p in LEGACY_RULES.glob("*.md")) if LEGACY_RULES.exists() else []
    assert legacy == [], f"retired .claude/rules/*.md files still present: {legacy}"


def test_agents_md_names_every_consolidated_rulebook() -> None:
    text = _agents_text()
    missing = [name for name in EXPECTED_RULES if f".agents/rules/{name}" not in text]
    assert missing == [], f"AGENTS.md does not name these rulebooks: {missing}"


def test_agents_md_length_budget() -> None:
    lines = _agents_text().splitlines()
    assert len(lines) <= 140, f"AGENTS.md is {len(lines)} lines; budget is <= 140"


def test_claude_md_is_a_compact_shim() -> None:
    text = _claude_text()
    lines = text.splitlines()
    assert len(lines) <= 10, f"CLAUDE.md is {len(lines)} lines; shim budget is <= 10"
    for required in (
        "AGENTS.md",
        ".agents/rules/",
        "docs/architecture/container-map.md",
        "docs/adr/0040-mira-ai-assistant-universal-technician.md",
    ):
        assert required in text, f"CLAUDE.md shim missing pointer to {required}"


def test_agents_md_has_no_known_false_statements() -> None:
    text = _agents_text()
    hits = [term for term in FORBIDDEN_STALE_TERMS if term in text]
    assert hits == [], f"AGENTS.md contains forbidden stale terms: {hits}"


def test_agents_md_keeps_cloud_egress_boundary_and_hooks_prereq() -> None:
    text = _agents_text()
    for needle in (
        "NeonDB",
        "Serper",
        "docs/adr/0036-hub-nameplate-vision-and-discovery-egress.md",
        "Together",
        "docs/zta/together-governed-cloud-exception.md",
        "docs/architecture/container-map.md",
        "git config core.hooksPath .githooks",
    ):
        assert needle in text, f"AGENTS.md lost required reference: {needle}"
