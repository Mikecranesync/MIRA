"""Portability and consolidation guards for AGENTS.md, CLAUDE.md, and .agents/rules/.

Phase 2 Item 1 consolidated 28 `.claude/rules/*.md` files into 8 canonical
`.agents/rules/*.md` rulebooks (5 always-on + 3 path-scoped) and shrank root
`CLAUDE.md` to a 5-line shim pointing to `AGENTS.md`, `.agents/rules/`,
ADR-0040, and `docs/architecture/container-map.md`.
"""

from __future__ import annotations

import datetime as dt
import importlib.util
import re
import sys
from pathlib import Path
from types import SimpleNamespace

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
            "The working setup and its regression checks are in [FLEET_ARCHITECTURE.md]",
            "before ending a turn (`AGENTS.md` / `.agents/rules/03-session-and-tdd-protocol.md`)",
        ),
    }
    for path, forbidden in retired_active_phrases.items():
        text = path.read_text(encoding="utf-8")
        for phrase in forbidden:
            assert phrase not in text, (
                f"{path.name} still contains retired active phrase: {phrase!r}"
            )

    # F6: AGENTS.md and DELIVERY.md must supersede Claude-specific implementation,
    # remediation, and specialist-review assignments across referenced rulebooks/SDLC docs
    # while preserving independent Codex review, specialist findings, safety, and gates.
    for name, norm in (("AGENTS.md", agents_norm), ("DELIVERY.md", delivery_norm)):
        assert (
            "assign Claude implementation, remediation, or specialist reviews" in norm
            and "supersedes Claude with Codex or Google Antigravity while preserving "
            "independent Codex review, required specialist findings, safety controls, "
            "and existing approval gates"
            in norm
        ), f"{name} missing #6594 supersession clause for referenced rulebooks/SDLC docs"

    # F3 & F9: docs/ORCHESTRATOR.md must qualify FLEET_ARCHITECTURE.md as historical,
    # explicitly supersede its retired Claude-only setup/messaging/regression checks,
    # and attribute the end-of-turn message check accurately to charter/node-level rules.
    for needle in (
        "historical 2026-11-27 fleet baseline lives in [FLEET_ARCHITECTURE.md]",
        "its Claude orchestrator holder, native Claude Code messaging (`crossSessionInbound`), "
        "and Claude round-trip regression checks are superseded by Owner Decision [#6594]",
        "Every agent checks pending coordination messages before ending a turn "
        "(charter and node-level coordination rule, 2026-11-27).",
    ):
        assert needle in orchestrator_norm, (
            f"docs/ORCHESTRATOR.md missing required qualification/rule: {needle}"
        )

    # F1, F4 & F7: DELIVERY.md must document in-place lane retirement under <details>
    # (qualified for independent board/other-lane sources) and explicitly supersede
    # retired Claude roles in the linked 2026-11-27 convergence crosswalk.
    for needle in (
        "Retiring a Claude lane on `#5232` (in-place transition):",
        "reuse that same owner comment ID in place",
        "move the prior `[DELIVERY-UPDATE: CHARLIE-CLAUDE]` / `[DELIVERY-UPDATE: BRAVO-CLAUDE]` "
        "block into a `<details>` history block at the bottom of the comment",
        "excluding obsolete `#n` candidates from that lane report's `runtime.candidates()` "
        "contribution and Mission Control readiness (note: `runtime.py` still independently "
        "tracks open In-Progress board PR cards and items from other trusted lane reports, "
        "which must be closed or transitioned separately)",
        "Product convergence (historical 2026-11-27 baseline):",
        "Adoption and first read order for each current session are in the historical 2026-11-27 "
        "[convergence crosswalk](docs/plans/2026-11-27-product-convergence.md#adoption-by-existing-agents); "
        "per Owner Decision [#6594](https://github.com/Mikecranesync/MIRA/issues/6594) (effective "
        "`2026-12-15`), its retired Claude Desktop coordinator and `CHARLIE Claude` / `BRAVO Claude` "
        "worker designations are superseded by the designated Antigravity / Codex coordinator and "
        "active Antigravity / Codex lanes above while preserving historical claims and acceptance "
        "requirements.",
        "updating `model.py`'s default roster is tracked as a separate Mission Control code follow-up",
    ):
        assert needle in delivery_norm, (
            f"DELIVERY.md missing required #6594 transition/supersession rule: {needle}"
        )

    assert (
        "Adoption and first read order for each current session are in the "
        "[convergence crosswalk](docs/plans/2026-11-27-product-convergence.md#adoption-by-existing-agents)."
        not in delivery_norm
    ), "DELIVERY.md must not link the 2026-11-27 adoption crosswalk without #6594 supersession"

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

    # F8: First template field after the marker must start with the candidate full
    # 40-hex head SHA placeholder (because reports.py takes the first 40-hex SHA).
    assert template_lines[1].startswith("Goal / slice: <candidate full 40-hex head SHA>;"), (
        f"DELIVERY.md template first field lost candidate head SHA placeholder: {template_lines[1]!r}"
    )

    # F2: Validate advertised enum alternatives from the actual DELIVERY.md template
    # against tools/mission-control/reports.py (mutating any option must fail loud).
    template_field_values: dict[str, str] = {}
    for line in template_lines[1:]:
        if ":" in line:
            label, _, val = line.partition(":")
            template_field_values.setdefault(label.strip().lower(), val.strip())

    advertised_states = tuple(tok.strip() for tok in template_field_values["state"].split("|"))
    advertised_evidence = tuple(
        tok.strip() for tok in template_field_values["evidence"].partition("—")[0].split("|")
    )
    advertised_stages = tuple(tok.strip() for tok in template_field_values["stage"].split("|"))
    assert advertised_states == reports.STATES, (
        f"DELIVERY.md State options {advertised_states} != reports.STATES {reports.STATES}"
    )
    assert advertised_evidence == reports.EVIDENCE, (
        f"DELIVERY.md Evidence options {advertised_evidence} != reports.EVIDENCE {reports.EVIDENCE}"
    )
    assert advertised_stages == reports.STAGES, (
        f"DELIVERY.md Stage options {advertised_stages} != reports.STAGES {reports.STAGES}"
    )

    # Render the actual DELIVERY.md template block by filling each line's value slot.
    def _render_template(
        lane: str,
        *,
        candidate: int,
        state: str,
        evidence: str,
        stage: str,
        updated: str = "2026-12-26T00:00:00Z",
    ) -> str:
        filled_values = {
            "goal / slice": f"{'a' * 40}; #{candidate} docs alignment; branch: test",
            "updated": f"{updated}; session: s1; claim: https://github.com/o/r/issues/5232",
            "state": state,
            "evidence": f"{evidence} — pytest green",
            "stage": stage,
            "changed": "updated coordination docs",
            "next": "merge PR; target: not agreed",
            "blocked by / needs": "none",
            "decision for mike": "none",
        }
        rendered_lines = [f"[DELIVERY-UPDATE: {lane}]"]
        for line in template_lines[1:]:
            label, sep, _ = line.partition(":")
            key = label.strip().lower()
            if sep and key in filled_values:
                rendered_lines.append(f"{label}: {filled_values[key]}")
            else:
                rendered_lines.append(line)
        return "\n".join(rendered_lines) + "\n"

    # Exercise every advertised enum value extracted from DELIVERY.md through reports.parse.
    for state in advertised_states:
        parsed_s = reports.parse(
            _render_template(
                lanes[0],
                candidate=6594,
                state=state,
                evidence=advertised_evidence[0],
                stage=advertised_stages[0],
            )
        )
        assert parsed_s is not None and parsed_s["state"] == state
    for evidence in advertised_evidence:
        parsed_e = reports.parse(
            _render_template(
                lanes[0],
                candidate=6594,
                state=advertised_states[0],
                evidence=evidence,
                stage=advertised_stages[0],
            )
        )
        assert parsed_e is not None and parsed_e["evidence"] == evidence
    for stage in advertised_stages:
        parsed_st = reports.parse(
            _render_template(
                lanes[0],
                candidate=6594,
                state=advertised_states[0],
                evidence=advertised_evidence[0],
                stage=stage,
            )
        )
        assert parsed_st is not None and parsed_st["stage"] == stage

    stored_reports: list[dict] = []
    all_lanes = (*lanes, "CHARLIE-CLAUDE", "BRAVO-CLAUDE")
    for idx, lane in enumerate(all_lanes):
        rendered = _render_template(
            lane,
            candidate=6594,
            state=advertised_states[0],
            evidence=advertised_evidence[0],
            stage=advertised_stages[1],
        )
        parsed = reports.parse(rendered)
        assert parsed is not None, (
            f"reports.parse rejected rendered DELIVERY.md template for {lane}"
        )
        assert parsed["lane"] == lane
        assert parsed["state"] == advertised_states[0]
        assert parsed["evidence"] == advertised_evidence[0]
        assert parsed["stage"] == advertised_stages[1]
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
        assert by_name[lane]["state"] == advertised_states[0]
        assert by_name[lane]["evidence"] == advertised_evidence[0]
        assert by_name[lane]["stage"] == advertised_stages[1]
        assert by_name[lane]["freshness"] == "fresh"


def test_retired_claude_lane_in_place_transition_unblocks_mission_control_readiness(
    tmp_path: Path,
) -> None:
    """F1 regression: retiring CHARLIE-CLAUDE in place under <details> preserves history
    while excluding obsolete #n candidates from runtime.candidates() and readiness."""
    reports = _load_mission_control_module("mc_reports_transition_check", "reports.py")
    store_mod = _load_mission_control_module("mc_store_transition_check", "store.py")
    runtime = _load_mission_control_module("mc_runtime_transition_check", "runtime.py")
    lifecycle = _load_mission_control_module("mc_lifecycle_transition_check", "lifecycle.py")

    now = dt.datetime(2026, 12, 26, 1, 0, 0, tzinfo=dt.timezone.utc)
    snap = SimpleNamespace(at=now, error=None, items=[])
    handler = SimpleNamespace(snapshot=SimpleNamespace(get=lambda: snap))

    def _row_for(item: int, *, deployed_and_verified: bool) -> dict:
        cells = {s: {"on": deployed_and_verified} for s in lifecycle.STATES}
        return {"number": item, "title": f"PR #{item}", "cells": cells}

    db = store_mod.Store(tmp_path / "mc-transition.sqlite")
    try:
        # Step 1: Retired CHARLIE-CLAUDE comment holds obsolete unshipped candidate #5300.
        historical_block = (
            "[DELIVERY-UPDATE: CHARLIE-CLAUDE]\n"
            f"Goal / slice: {'b' * 40}; obsolete candidate #5300; branch: legacy\n"
            "Updated: 2026-12-14T20:00:00Z; session: old-claude\n"
            "State: BLOCKED\n"
            "Evidence: REPORTED — pre-retirement\n"
            "Stage: local\n"
            "Changed: prior slice\n"
            "Next: handoff\n"
            "Blocked by / needs: retirement\n"
            "Decision for Mike: none\n"
        )
        parsed_old = reports.parse(historical_block)
        assert parsed_old is not None and parsed_old["items"] == [5300]
        assert db.put_report(
            {
                "id": 101,
                "lane": parsed_old["lane"],
                "author": "Mikecranesync",
                "trusted": 1,
                "updated_at": "2026-12-14T20:00:00Z",
                "url": "https://github.com/Mikecranesync/MIRA/issues/5232#issuecomment-101",
                "raw": historical_block,
                "parsed": parsed_old,
            }
        )

        # Negative control: if a replacement creates a *second* comment without retiring
        # comment 101 in place, #5300 stays in runtime.candidates() and forces NO-GO.
        replacement_top = (
            "[DELIVERY-UPDATE: CHARLIE-ANTIGRAVITY]\n"
            f"Goal / slice: {'c' * 40}; current candidate #6594; branch: active\n"
            "Updated: 2026-12-26T00:30:00Z; session: agy-1\n"
            "State: COMPLETE\n"
            "Evidence: VERIFIED — shipped and verified\n"
            "Stage: production\n"
            "Changed: completed #6594 slice\n"
            "Next: none\n"
            "Blocked by / needs: none\n"
            "Decision for Mike: none\n"
        )
        parsed_new = reports.parse(replacement_top)
        assert parsed_new is not None and parsed_new["items"] == [6594]
        assert db.put_report(
            {
                "id": 202,
                "lane": parsed_new["lane"],
                "author": "Mikecranesync",
                "trusted": 1,
                "updated_at": "2026-12-26T00:30:00Z",
                "url": "https://github.com/Mikecranesync/MIRA/issues/5232#issuecomment-202",
                "raw": replacement_top,
                "parsed": parsed_new,
            }
        )
        cands_before = runtime.candidates(handler, db, now=now)
        assert 5300 in cands_before and 6594 in cands_before
        readiness_before = lifecycle.readiness(
            [_row_for(n, deployed_and_verified=(n == 6594)) for n in cands_before],
            sources_stale=False,
        )
        assert readiness_before["decision"] == "NO-GO"
        assert "#5300" in readiness_before["reason"]

        # Step 2: Execute the documented DELIVERY.md in-place transition on comment 101
        # (and remove duplicate comment 202): current block on top, retired Claude block
        # preserved under <details>.
        db.delete_report(202, after="2026-12-26T00:35:00Z", permanent=True)
        transitioned_body = (
            replacement_top
            + "\n<details><summary>Historical retired lane record — CHARLIE-CLAUDE</summary>\n\n"
            + historical_block
            + "\n</details>\n"
        )
        parsed_transitioned = reports.parse(transitioned_body)
        assert parsed_transitioned is not None
        assert parsed_transitioned["lane"] == "CHARLIE-ANTIGRAVITY"
        assert parsed_transitioned["items"] == [6594]
        assert db.put_report(
            {
                "id": 101,
                "lane": parsed_transitioned["lane"],
                "author": "Mikecranesync",
                "trusted": 1,
                "updated_at": "2026-12-26T00:40:00Z",
                "url": "https://github.com/Mikecranesync/MIRA/issues/5232#issuecomment-101",
                "raw": transitioned_body,
                "parsed": parsed_transitioned,
            }
        )

        # Historical receipt remains preserved in raw comment body, while obsolete #5300
        # is excluded from runtime.candidates() and no longer blocks GO readiness.
        rows = db.reports()
        assert len(rows) == 1
        assert "[DELIVERY-UPDATE: CHARLIE-CLAUDE]" in rows[0]["raw"]
        assert "#5300" in rows[0]["raw"]
        assert rows[0]["lane"] == "CHARLIE-ANTIGRAVITY"

        cands_after = runtime.candidates(handler, db, now=now)
        assert cands_after == [6594]
        readiness_after = lifecycle.readiness(
            [_row_for(n, deployed_and_verified=(n == 6594)) for n in cands_after],
            sources_stale=False,
        )
        assert readiness_after["decision"] == "GO"

        # F7 negative control: an open In-Progress board card for #5300 still feeds
        # runtime.candidates() independently of the transitioned comment, keeping NO-GO.
        board_with_obsolete = SimpleNamespace(
            at=now,
            error=None,
            items=[
                {
                    "kind": "PR",
                    "repo": runtime.REPO,
                    "state": "OPEN",
                    "status": "In Progress",
                    "number": 5300,
                }
            ],
        )
        board_handler = SimpleNamespace(snapshot=SimpleNamespace(get=lambda: board_with_obsolete))
        cands_with_board = runtime.candidates(board_handler, db, now=now)
        assert cands_with_board == [5300, 6594]
        readiness_with_board = lifecycle.readiness(
            [_row_for(n, deployed_and_verified=(n == 6594)) for n in cands_with_board],
            sources_stale=False,
        )
        assert readiness_with_board["decision"] == "NO-GO"
        assert "#5300" in readiness_with_board["reason"]
    finally:
        db._db.close()
