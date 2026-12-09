"""Contract tests for the V&V CI acceptance workflows and synthetic dogfood suite."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github" / "workflows"


def _load(name: str) -> dict:
    return yaml.safe_load((WORKFLOWS / name).read_text(encoding="utf-8"))


def test_staging_vv_acceptance_triggers_on_staging_deploy_and_pins_actions():
    wf = _load("staging-vv-acceptance.yml")
    on_cfg = wf.get("on", wf.get(True))
    assert "Deploy to Staging VPS" in on_cfg["workflow_run"]["workflows"]
    assert wf["permissions"] == {"contents": "read"}
    steps = wf["jobs"]["staging-web-mobile-acceptance"]["steps"]
    runs = "\n".join(s.get("run", "") for s in steps)
    assert "playwright.vv-acceptance.config.ts" in runs
    assert "bun run test" in runs
    assert "compare/main...$DEPLOYED_SHA" in runs


def test_post_prod_acceptance_triggers_on_deploy_vps_and_stays_read_only():
    wf = _load("post-prod-acceptance.yml")
    on_cfg = wf.get("on", wf.get(True))
    assert "Deploy to VPS" in on_cfg["workflow_run"]["workflows"]
    assert wf["permissions"] == {"contents": "read"}
    job = wf["jobs"]["prod-acceptance"]
    assert job["env"]["HUB_URL"] == "https://app.factorylm.com"
    assert job["env"]["WEB_URL"] == "https://factorylm.com"
    runs = "\n".join(s.get("run", "") for s in job["steps"])
    assert "playwright.vv-acceptance.config.ts" in runs
    assert "playwright.smoke.config.ts" in runs
    assert "prod-acceptance-receipt.json" in runs


def test_retrieval_acceptance_wires_dogfood_regression_before_identity_end():
    wf = _load("retrieval-acceptance.yml")
    steps = wf["jobs"]["acceptance"]["steps"]
    dogfood_idx = next(i for i, s in enumerate(steps) if s.get("id") == "dogfood")
    identity_idx = next(i for i, s in enumerate(steps) if s.get("id") == "identity_end")
    assert dogfood_idx < identity_idx
    assert "dogfood_regression_acceptance.py" in steps[dogfood_idx]["run"]


def test_dogfood_regression_script_refuses_production_and_builds_valid_pdf(tmp_path: Path):
    script = ROOT / "tools" / "qa" / "dogfood_regression_acceptance.py"
    sys.path.insert(0, str(script.parent))
    import dogfood_regression_acceptance as mod  # type: ignore

    pdf_path = mod.build_synthetic_pdf(
        [
            ["Cover page"],
            ["Replace the battery when the controller is", "powered on."],
        ],
        tmp_path / "test.pdf",
    )
    raw = pdf_path.read_bytes()
    assert raw.startswith(b"%PDF-1.4\n")
    assert b"%%EOF" in raw
    assert b"Replace the battery when the controller is" in raw

    proc = subprocess.run(
        [
            sys.executable,
            str(script),
            "--photo",
            str(tmp_path / "missing.jpg"),
            "--out",
            str(tmp_path / "out.json"),
        ],
        env={"ACCEPT_BASE": "https://app.factorylm.com", "ACCEPT_COOKIE": "fake"},
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 2
    assert "staging only" in proc.stderr.lower()
