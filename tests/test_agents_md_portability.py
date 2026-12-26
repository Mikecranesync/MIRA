"""Portability and consolidation guards for AGENTS.md, CLAUDE.md, and .agents/rules/.

Phase 2 Item 1 consolidated 28 `.claude/rules/*.md` files into 8 canonical
`.agents/rules/*.md` rulebooks (5 always-on + 3 path-scoped) and shrank root
`CLAUDE.md` to a 5-line shim pointing to `AGENTS.md`, `.agents/rules/`,
ADR-0040, and `docs/architecture/container-map.md`.
"""

from __future__ import annotations

import importlib.util
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
AGENTS = REPO / "AGENTS.md"
CLAUDE = REPO / "CLAUDE.md"
DELIVERY = REPO / "DELIVERY.md"
ORCHESTRATOR = REPO / "docs" / "ORCHESTRATOR.md"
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
    assert len(lines) == 5, f"CLAUDE.md is {len(lines)} lines; preserved shim must stay 5 lines"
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


def _norm_ws(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def test_owner_decision_6594_claude_retirement_recorded_across_coordination_docs() -> None:
    """Owner Decision #6594 (effective 2026-12-15) retires Claude across active repo docs."""
    agents_norm = _norm_ws(_agents_text())
    delivery_norm = _norm_ws(DELIVERY.read_text(encoding="utf-8"))
    orchestrator_norm = _norm_ws(ORCHESTRATOR.read_text(encoding="utf-8"))

    for name, norm in (
        ("AGENTS.md", agents_norm),
        ("DELIVERY.md", delivery_norm),
        ("docs/ORCHESTRATOR.md", orchestrator_norm),
    ):
        assert "#6594" in norm, f"{name} missing Owner Decision #6594 reference"
        assert "2026-12-15" in norm, f"{name} missing #6594 effective date (2026-12-15)"
        assert re.search(r"Claude (?:is )?retired indefinitely", norm), (
            f"{name} missing explicit Claude indefinite retirement statement"
        )
        assert "Codex and Google Antigravity are the paid AI development tools" in norm, (
            f"{name} missing Codex + Google Antigravity paid-tool policy"
        )

    for name, norm in (("AGENTS.md", agents_norm), ("DELIVERY.md", delivery_norm)):
        assert (
            "no new Claude assignments, reviews, required credentials, inference, or failover"
            in norm
        ), (
            f"{name} missing explicit #6594 scope prohibiting Claude assignments/reviews/inference/failover"
        )

    assert "approved no-cost tools remain permitted" in agents_norm, (
        "AGENTS.md must explicitly state that approved no-cost tools remain permitted"
    )
    assert (
        "this paid-tool decision does not ban approved no-cost tools and does not reinstate Claude"
        in delivery_norm
    ), "DELIVERY.md must explicitly state the #6594 no-cost exception and non-reinstatement clause"

    assert (
        "historical PrintSynth vision opt-in carve-out PR #2661 defaults to OpenAI "
        "and is flagged for explicit replacement review per [#6594]"
    ) in agents_norm, (
        "AGENTS.md inference line must state PrintSynth carve-out is historical, "
        "defaults to OpenAI, and is flagged for explicit replacement review per #6594"
    )

    retired_active_phrases = {
        AGENTS: (
            "Claude Desktop supports coordination",
            "## PR lifecycle (every agent — Codex, Antigravity, Claude)",
        ),
        DELIVERY: (
            "Claude Desktop supports engineering coordination.",
            "[DELIVERY-UPDATE: CHARLIE-CODEX | CHARLIE-CLAUDE",
            "| Claude Desktop — engineering coordinator (support) |",
            ".claude/rules/multi-session-protocol.md",
        ),
        ORCHESTRATOR: (
            "Current holder: the Claude session Mike designates",
            "- Claude workers: Claude Code cross-session messaging",
        ),
    }
    for path, forbidden in retired_active_phrases.items():
        text = path.read_text(encoding="utf-8")
        for phrase in forbidden:
            assert phrase not in text, (
                f"{path.name} still contains retired active phrase: {phrase!r}"
            )

    # Complete historical records and acceptance targets must stay intact.
    paperclip_row = (
        "| `paperclip` | **Archived 2026-12-22** | "
        "April 2026 Claude multi-agent dev experiment (DBT-023); zero callers. | "
        "tag `archive/week2-orphan-modules-2026-12` |"
    )
    assert paperclip_row in _agents_text(), "AGENTS.md lost preserved paperclip archive row"

    nov24_row = (
        "| Nov 24, 2026 — internal target | Evidence-backed tablet demonstration | "
        "CHARLIE Codex + CHARLIE Claude *(historical target; Claude retired 2026-12-15 per #6594)* | "
        "One identified build, reviewed composition, physical workflow receipts and explicit gaps. "
        "This is not an external procurement deadline. |"
    )
    assert nov24_row in delivery_norm, "DELIVERY.md lost preserved historical Nov 24 target row"

    orchestrator_preserved = (
        "adopted by Mike on 2026-11-27",
        "| 1. The fleet runs itself | Every live worker answers a ping; no runaway loops; "
        "GitHub budget above half at each check-in | by Dec 4, 2026 |",
        "| 2. Release path unblocked | #6104 reviewed and merged by Mike; TP700 tablet walk "
        "passes on staging; production updated | by Dec 11, 2026 |",
        "| 3. Frozen build passes the technician journey | All journey steps on one build "
        "(best so far 16 of 18), plus second-technician recovery | by Dec 23, 2026 |",
        "| 4. Pilot-ready package | Supported scope, install path, support and recovery steps, "
        "truthful claims | by Jan 15, 2027 |",
        "| 5. First representative technician pilot | Usefulness, failures, assistance and "
        "repeat use recorded; Mike sets offer and price | before Feb 9, 2027 |",
    )
    for needle in orchestrator_preserved:
        assert needle in orchestrator_norm, (
            f"docs/ORCHESTRATOR.md lost preserved historical record/target: {needle}"
        )


def _load_mission_control_module(mod_name: str, filename: str):
    path = REPO / "tools" / "mission-control" / filename
    spec = importlib.util.spec_from_file_location(mod_name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_delivery_md_template_remains_compatible_with_mission_control_reports_parser() -> None:
    """Updating DELIVERY.md for #6594 must not break tools/mission-control reports or model."""
    delivery_text = DELIVERY.read_text(encoding="utf-8")
    match = re.search(r"```text\n(\[DELIVERY-UPDATE:[^\n]+\]\n.*?)```", delivery_text, re.DOTALL)
    assert match is not None, "DELIVERY.md missing fenced [DELIVERY-UPDATE: ...] template"
    template = match.group(1)
    template_lines = template.splitlines()

    header = template_lines[0]
    lanes = [
        tok.strip() for tok in header.removeprefix("[DELIVERY-UPDATE:").removesuffix("]").split("|")
    ]
    assert lanes == [
        "CHARLIE-CODEX",
        "CHARLIE-ANTIGRAVITY",
        "BRAVO-CODEX",
        "BRAVO-ANTIGRAVITY",
    ], f"unexpected active lanes in DELIVERY.md template: {lanes}"

    reports = _load_mission_control_module("mc_reports_portability_check", "reports.py")
    model = _load_mission_control_module("mc_model_portability_check", "model.py")

    template_labels = {
        line.partition(":")[0].strip().lower() for line in template_lines[1:] if ":" in line
    }
    missing_labels = sorted(set(reports.FIELDS) - template_labels)
    assert missing_labels == [], f"DELIVERY.md template missing parser fields: {missing_labels}"

    # Render the actual DELIVERY.md template block by filling each line's value slot.
    filled_values = {
        "goal / slice": "a" * 40 + "; #6594 docs alignment; candidate #6594; branch: test",
        "updated": "2026-12-26T00:00:00Z; session: s1; claim: https://github.com/o/r/issues/5232",
        "state": "ACTIVE",
        "evidence": "VERIFIED — pytest green",
        "stage": "review/CI",
        "changed": "updated coordination docs",
        "next": "merge PR; target: not agreed",
        "blocked by / needs": "none",
        "decision for mike": "none",
    }

    stored_reports: list[dict] = []
    all_lanes = (*lanes, "CHARLIE-CLAUDE", "BRAVO-CLAUDE")
    for idx, lane in enumerate(all_lanes):
        rendered_lines = [f"[DELIVERY-UPDATE: {lane}]"]
        for line in template_lines[1:]:
            label, sep, _ = line.partition(":")
            key = label.strip().lower()
            if sep and key in filled_values:
                rendered_lines.append(f"{label}: {filled_values[key]}")
            else:
                rendered_lines.append(line)
        parsed = reports.parse("\n".join(rendered_lines) + "\n")
        assert parsed is not None, (
            f"reports.parse rejected rendered DELIVERY.md template for {lane}"
        )
        assert parsed["lane"] == lane
        assert parsed["state"] == "ACTIVE"
        assert parsed["evidence"] == "VERIFIED"
        assert parsed["stage"] == "review/CI"
        assert parsed["sha"] == "a" * 40
        assert parsed["items"] == [6594]
        stored_reports.append(
            {
                "lane": lane,
                "trusted": 1,
                "parsed": parsed,
                "updated_at": "2026-12-26T00:00:00Z",
                "url": f"https://github.com/o/r/issues/5232#issuecomment-{idx + 1}",
            }
        )

    lane_rows = model.lanes_from(stored_reports, "2026-12-26T00:05:00Z", stale_hours=9.0)
    by_name = {row["lane"]: row for row in lane_rows}
    for lane in all_lanes:
        assert lane in by_name, f"model.lanes_from dropped lane {lane}"
        assert by_name[lane]["state"] == "ACTIVE"
        assert by_name[lane]["evidence"] == "VERIFIED"
        assert by_name[lane]["stage"] == "review/CI"
        assert by_name[lane]["freshness"] == "fresh"
