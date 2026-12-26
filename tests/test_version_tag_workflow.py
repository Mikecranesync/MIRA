"""Workflow-contract tests for .github/workflows/version-tag.yml.

Pins the fix that stopped per-merge release spam (1,660+ Releases / 3,400+ tags)
while preserving exact-SHA tagging for deploy-vps.yml / resolve_release_tag.sh.
"""

from __future__ import annotations

from pathlib import Path

import yaml

REPO = Path(__file__).resolve().parent.parent
WORKFLOW = REPO / ".github" / "workflows" / "version-tag.yml"


def _load_workflow() -> dict:
    wf = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    if True in wf and "on" not in wf:
        wf["on"] = wf.pop(True)
    return wf


def test_version_tag_does_not_trigger_on_every_push_to_main() -> None:
    wf = _load_workflow()
    on_block = wf["on"]
    assert "push" not in on_block, "version-tag.yml must not fire on every push to main"


def test_version_tag_triggers_on_workflow_dispatch_and_weekly_sunday_schedule() -> None:
    wf = _load_workflow()
    on_block = wf["on"]

    assert "workflow_dispatch" in on_block
    inputs = on_block["workflow_dispatch"]["inputs"]

    assert "target_sha" in inputs
    assert inputs["target_sha"]["required"] is False
    assert inputs["target_sha"]["default"] == ""
    assert inputs["target_sha"]["type"] == "string"

    assert "create_release" in inputs
    assert inputs["create_release"]["required"] is False
    assert inputs["create_release"]["default"] is True
    assert inputs["create_release"]["type"] == "boolean"

    assert "schedule" in on_block
    crons = [entry["cron"] for entry in on_block["schedule"]]
    assert crons == ["0 23 * * 0"]


def test_version_tag_checkout_uses_target_sha_or_main_with_full_history() -> None:
    wf = _load_workflow()
    steps = wf["jobs"]["tag"]["steps"]
    checkout = next(s for s in steps if str(s.get("uses", "")).startswith("actions/checkout@"))
    assert checkout["with"]["ref"] == "${{ inputs.target_sha || 'main' }}"
    assert checkout["with"]["fetch-depth"] == 0


def test_version_tag_has_idempotency_guard_for_already_tagged_head() -> None:
    wf = _load_workflow()
    steps = wf["jobs"]["tag"]["steps"]
    derive = next(s for s in steps if s.get("id") == "derive")
    run_script = derive["run"]
    assert "git tag --points-at HEAD --list 'v*'" in run_script
    assert 'echo "skip=true" >> "$GITHUB_OUTPUT"' in run_script

    tag_step = next(s for s in steps if s.get("name") == "Tag + rollback checkpoint + release")
    assert tag_step.get("if") == "steps.derive.outputs.skip != 'true'"


def test_version_tag_release_gate_handles_scheduled_runs_and_create_release_false() -> None:
    wf = _load_workflow()
    steps = wf["jobs"]["tag"]["steps"]
    tag_step = next(s for s in steps if s.get("name") == "Tag + rollback checkpoint + release")
    create_release_expr = tag_step["env"]["CREATE_RELEASE"]
    assert "github.event_name == 'schedule'" in create_release_expr
    assert "inputs.create_release == true" in create_release_expr
    assert 'if [ "$CREATE_RELEASE" != "true" ]; then' in tag_step["run"]
    assert 'gh release create "$TAG"' in tag_step["run"]
