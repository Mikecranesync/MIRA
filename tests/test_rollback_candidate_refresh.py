"""Workflow contract for SDLC v1 Part B step 10 (§10.2 rollback).

Two workflows, read as data AND executed against a fake `gh`:

* deploy-vps.yml — authorize-source records per-service rollback candidates from the
  production receipts (bounded walk, fail closed) and the deploy job stamps them onto
  the production receipt between extract and verify.
* rollback-candidate-refresh.yml — designate → compat → evidence (verified exactly as
  authorize-source verifies it) → due; lost readiness opens an `incident` issue with
  the §10.3 fixed fields and fails the job.
"""

from __future__ import annotations

import io
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
import yaml

REPO = Path(__file__).resolve().parents[1]
DEPLOY = REPO / ".github" / "workflows" / "deploy-vps.yml"
REFRESH = REPO / ".github" / "workflows" / "rollback-candidate-refresh.yml"
TOOL = REPO / "tools" / "rollback_candidates.py"
OWNER_REPO = "Mikecranesync/MIRA"

B = "76887423c6c84d0871d531af98927423b02bfb5a"
C = "648896996d906b4c1df828a3eafd0771f6534a27"
NEW = "33dc98f6bac948a2587ed980c938b71d0fa4434a"
IMG = "sha256:" + "a" * 64
ALL_SVCS = "mira-hub mira-web mira-ask"

pytestmark = pytest.mark.skipif(
    shutil.which("jq") is None, reason="jq is required (ubuntu-latest ships it)"
)


def _wf(path: Path) -> dict:
    return yaml.safe_load(path.read_text(encoding="utf-8"))


def _step(path: Path, job: str, name: str) -> dict:
    for step in _wf(path)["jobs"][job]["steps"]:
        if step.get("name") == name:
            return step
    raise AssertionError(f"{job}: step {name!r} missing")


def _iso(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def _receipt(sha: str, run_id: str, deployed_at: str, services) -> dict:
    return {
        "schema": "factorylm.deploy-receipt/1",
        "environment": "production",
        "approved_rc_sha": sha,
        "run_id": run_id,
        "deployed_at": deployed_at,
        "built_images": {s: IMG for s in services},
        "running_images": {s: IMG for s in services},
    }


def _zip(tmp: Path, name: str, member: str, obj: dict) -> str:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr(member, json.dumps(obj))
    path = tmp / f"{name}.zip"
    path.write_bytes(buf.getvalue())
    return str(path)


FAKE_GH = r"""#!/usr/bin/env python3
import json, os, subprocess, sys
args = sys.argv[1:]
with open(os.environ["FAKE_GH_LOG"], "a") as fh:
    fh.write(json.dumps(args) + "\n")
fx = json.load(open(os.environ["FAKE_GH_FIXTURES"]))

def emit(data, raw_payload=None):
    payload = raw_payload if raw_payload is not None else json.dumps(data)
    if "--jq" in args:
        r = subprocess.run(["jq", "-r", args[args.index("--jq") + 1]], input=payload,
                           capture_output=True, text=True)
        sys.stdout.write(r.stdout); sys.stderr.write(r.stderr); sys.exit(r.returncode)
    sys.stdout.write(payload); sys.exit(0)

if args[:2] == ["repo", "view"]:
    emit({"nameWithOwner": "Mikecranesync/MIRA"})
if args[:2] == ["run", "list"]:
    if isinstance(fx["runs"], str):
        emit(None, raw_payload=fx["runs"])
    runs = [r if isinstance(r, dict) else {"id": r} for r in fx["runs"]]
    want = args[args.index("--status") + 1] if "--status" in args else None
    runs = [r for r in runs if want in (None, r.get("status", "completed"), r.get("conclusion", "success"))]
    if "--limit" in args:
        runs = runs[: int(args[args.index("--limit") + 1])]
    emit([{"databaseId": int(r["id"]) if isinstance(r["id"], int) or (isinstance(r["id"], str) and r["id"].isdigit()) else r["id"], "updatedAt": r.get("updatedAt", "2026-10-03T12:00:00Z"), "attempt": r.get("attempt", 1)} for r in runs])
if args and args[0] == "api":
    raw = next(a for a in args[1:] if a.lstrip("/").startswith("repos/"))
    key = raw.lstrip("/").split("/", 3)[3]
    if key.endswith("/zip") and key in fx.get("zips", {}):
        sys.stdout.buffer.write(open(fx["zips"][key], "rb").read()); sys.exit(0)
    if key in fx.get("api", {}):
        val = fx["api"][key]
        if isinstance(val, str):
            emit(None, raw_payload=val)
        if isinstance(val, list):
            if "--paginate" in args:
                emit(None, raw_payload="\n".join(json.dumps(page) for page in val) + "\n")
            emit(val[0])
        emit(val)
    sys.stderr.write("HTTP 404: " + key + "\n"); sys.exit(1)
if args[:2] == ["issue", "list"]:
    emit(fx.get("issues", []))
if args[:2] in (["issue", "create"], ["issue", "comment"], ["label", "create"]):
    print("https://github.com/x/y/issues/1"); sys.exit(0)
sys.stderr.write("unexpected gh call\n"); sys.exit(1)
"""


def _env(tmp: Path, fixtures: dict, **extra: str) -> dict:
    bindir = tmp / "bin"
    bindir.mkdir(exist_ok=True)
    gh = bindir / "gh"
    gh.write_text(FAKE_GH, encoding="utf-8")
    gh.chmod(gh.stat().st_mode | stat.S_IEXEC)
    fx = tmp / "fixtures.json"
    fx.write_text(json.dumps(fixtures), encoding="utf-8")
    rt = tmp / "rt"
    rt.mkdir(exist_ok=True)
    env = {
        **os.environ,
        "PATH": f"{bindir}{os.pathsep}{os.environ['PATH']}",
        "FAKE_GH_LOG": str(tmp / "gh.log"),
        "FAKE_GH_FIXTURES": str(fx),
        "GH_TOKEN": "x",
        "REPO": OWNER_REPO,
        "RUNNER_TEMP": str(rt),
        "GITHUB_OUTPUT": str(tmp / "out"),
        "GITHUB_STEP_SUMMARY": str(tmp / "summary"),
    }
    (tmp / "out").write_text("", encoding="utf-8")
    (tmp / "summary").write_text("", encoding="utf-8")
    env.update(extra)
    return env


def _calls(tmp: Path) -> list[list[str]]:
    log = tmp / "gh.log"
    return (
        [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
        if log.exists()
        else []
    )


# ── deploy-vps.yml: candidates recorded before the host, stamped after ───────

RECORD = "Record rollback candidates (SDLC v1 §10.2)"
EXTRACT = "Extract and verify the production receipt"


def test_candidates_are_computed_in_authorize_source_from_the_trusted_tool():
    steps = [s.get("name") for s in _wf(DEPLOY)["jobs"]["authorize-source"]["steps"]]
    assert steps[-1] == RECORD, (
        "recorded after every authorization check, before any production job"
    )
    pin = _step(DEPLOY, "authorize-source", "Pin the trusted base and its validators")["run"]
    assert "tools/rollback_candidates.py" in pin
    run = _step(DEPLOY, "authorize-source", RECORD)["run"]
    assert 'TOOL="$RUNNER_TEMP/trusted/rollback_candidates.py"' in run
    assert 'python3 -I "$TOOL" candidates' in run and 'python3 -I "$TOOL" since' in run
    assert run.count("TOOL=") == 1, "the trusted copy is the only tool the step runs"
    assert "python3 tools/rollback_candidates.py" not in DEPLOY.read_text(encoding="utf-8")
    outputs = _wf(DEPLOY)["jobs"]["authorize-source"]["outputs"]
    assert (
        outputs["rollback_candidates"]
        == "${{ steps.rollback-candidates.outputs.rollback_candidates }}"
    )
    assert _wf(DEPLOY)["jobs"]["authorize-source"].get("environment") is None


def test_a_rerun_deploy_job_stamps_unresolved_candidates():
    """Pre-Codex Claude screen: re-running failed jobs reuses authorize-source's outputs from
    the first attempt, which a deploy in between may have made stale."""
    run = _step(DEPLOY, "deploy", EXTRACT)["run"]
    assert '--attempt "$GITHUB_RUN_ATTEMPT"' in run


def test_the_deploy_job_stamps_between_extract_and_verify():
    step = _step(DEPLOY, "deploy", EXTRACT)
    assert (
        step["env"]["ROLLBACK_CANDIDATES"]
        == "${{ needs.authorize-source.outputs.rollback_candidates }}"
    )
    run = step["run"]
    extract = run.index('staging_receipt.py" extract')
    stamp = run.index('rollback_candidates.py" stamp')
    verify = run.index('staging_receipt.py" verify')
    assert extract < stamp < verify
    assert 'git show "$TRUSTED_BASE_SHA:tools/rollback_candidates.py"' in run
    assert '--services "$EFFECTIVE_SERVICES"' in run[stamp:verify]


def _prod_fixtures(tmp: Path, *, broken_run: str = "") -> dict:
    rows = [
        ("36805202089", C, "2026-10-01T02:23:34Z", ("mira-hub", "mira-ask"), 901),
        ("36369296665", B, "2026-09-28T02:23:24Z", ("mira-hub", "mira-web", "mira-ask"), 902),
        (
            "36350115024",
            "0994b31a453cd0789661e21bb22db8f3e5eb926e",
            "2026-09-27T21:04:48Z",
            ("mira-hub", "mira-web", "mira-ask"),
            903,
        ),
    ]
    api, zips = {}, {}
    for run, sha, at, services, art in rows:
        api[f"actions/runs/{run}/artifacts"] = {
            "artifacts": [
                {"id": art + 10, "name": f"predeploy-bot-logs-{run}", "expired": False},
                {"id": art, "name": f"production-receipt-{sha}", "expired": False},
            ]
        }
        body = _receipt(sha, run, at, services)
        if run == broken_run:
            body["run_id"] = "1"
        zips[f"actions/artifacts/{art}/zip"] = _zip(tmp, str(art), "production-receipt.json", body)
    return {"runs": [r[0] for r in rows], "api": api, "zips": zips}


def _run_record(
    tmp: Path, fixtures: dict, services: str, cap: str = ""
) -> subprocess.CompletedProcess:
    job_env = _wf(DEPLOY)["jobs"]["authorize-source"]["env"]
    env = _env(
        tmp,
        fixtures,
        APPROVED_RC_SHA=NEW,
        EFFECTIVE_SERVICES=services,
        RECEIPT_WALK_DAYS=job_env["RECEIPT_WALK_DAYS"],
        RECEIPT_WALK_CAP=cap or job_env["RECEIPT_WALK_CAP"],
    )
    trusted = Path(env["RUNNER_TEMP"]) / "trusted"
    trusted.mkdir()
    shutil.copy(TOOL, trusted / "rollback_candidates.py")
    return subprocess.run(
        ["bash", "-c", _step(DEPLOY, "authorize-source", RECORD)["run"]],
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )


def test_record_step_reads_the_whole_bounded_history(tmp_path):
    res = _run_record(tmp_path, _prod_fixtures(tmp_path), "mira-hub mira-web mira-ask")
    assert res.returncode == 0, res.stdout + res.stderr
    line = next(
        x
        for x in (tmp_path / "out").read_text().splitlines()
        if x.startswith("rollback_candidates=")
    )
    cands = json.loads(line.split("=", 1)[1])
    assert {s: e["sha"] for s, e in cands.items()} == {"mira-hub": C, "mira-ask": C, "mira-web": B}
    downloads = [c for c in _calls(tmp_path) if c[0] == "api" and c[1].endswith("/zip")]
    assert len(downloads) == 3, "every readable receipt is read before selecting by deployed_at"
    listing = next(c for c in _calls(tmp_path) if c[:2] == ["run", "list"])
    assert listing[listing.index("--branch") + 1] == "main", (
        "a run dispatched from another ref runs ITS copy"
    )
    assert listing[listing.index("--event") + 1] == "workflow_dispatch"


def test_record_step_with_no_earlier_deploy_run_records_null_candidates(tmp_path):
    """The first production deploy after this lands: no run to walk, the step still succeeds."""
    res = _run_record(tmp_path, {"runs": [], "api": {}, "zips": {}}, "mira-hub mira-web")
    assert res.returncode == 0, res.stdout + res.stderr
    line = next(
        x
        for x in (tmp_path / "out").read_text().splitlines()
        if x.startswith("rollback_candidates=")
    )
    cands = json.loads(line.split("=", 1)[1])
    assert {s: e["sha"] for s, e in cands.items()} == {"mira-hub": None, "mira-web": None}
    assert not [c for c in _calls(tmp_path) if c[0] == "api"], "nothing to download"


def test_refresh_lists_only_main_dispatch_deploy_runs():
    run = _step(REFRESH, "check", "Gather the production receipts")["run"]
    assert (
        "--workflow deploy-vps.yml --branch main --event workflow_dispatch --status completed"
        in run
    )


def _walk_block(run: str) -> str:
    start = run.index("WINDOW_START=")
    end = run.index('done < "$SWAP_CHECKS"') + len('done < "$SWAP_CHECKS"')
    return "\n".join(line for line in run[start:end].splitlines() if "N=$((N + 1))" not in line)


def test_both_receipt_walks_are_the_same_walk():
    """deploy-vps authorize-source and the refresh must read production the same way."""
    record = _walk_block(_step(DEPLOY, "authorize-source", RECORD)["run"])
    gather = _walk_block(_step(REFRESH, "check", "Gather the production receipts")["run"])
    assert record == gather
    assert '--status completed --created ">=$WINDOW_START" --limit "$RECEIPT_WALK_CAP"' in record
    assert 'window-start --days "$RECEIPT_WALK_DAYS"' in record
    assert "jobs?per_page=100&filter=all" in record, "every attempt's steps, not only the latest"
    deploy_env = _wf(DEPLOY)["jobs"]["authorize-source"]["env"]
    refresh_env = _wf(REFRESH)["jobs"]["check"]["env"]
    # 90-day receipt retention + 30-day re-run limit + 1 day: every run whose receipt can matter
    assert deploy_env["RECEIPT_WALK_DAYS"] == refresh_env["RECEIPT_WALK_DAYS"] == "121"
    assert deploy_env["RECEIPT_WALK_CAP"] == refresh_env["RECEIPT_WALK_CAP"] == "1000"
    assert deploy_env["PRODUCTION_DEFAULT_SERVICES"] == refresh_env["PRODUCTION_DEFAULT_SERVICES"]
    for text in (DEPLOY.read_text(encoding="utf-8"), REFRESH.read_text(encoding="utf-8")):
        assert "--status success --limit" not in text


def test_the_missing_receipt_check_names_the_step_that_swaps_production():
    """A receipt-less run whose Deploy step ran may have changed production (the swap is in
    that step, before the receipt). A rename must fail here."""
    deploy = _step(DEPLOY, "deploy", "Deploy")["run"]
    assert "--force-recreate" in deploy, "the swap lives in the Deploy step"
    for run in (
        _step(DEPLOY, "authorize-source", RECORD)["run"],
        _step(REFRESH, "check", "Gather the production receipts")["run"],
    ):
        assert '.name == "Deploy" and .conclusion != null and .conclusion != "skipped"' in run
        assert "gh api --paginate" in run, "every page of every attempt's jobs"


def test_the_runbook_walks_receipts_like_the_workflows():
    """Codex #4222 r1 F5: the operator procedure keeps the same provenance filters."""
    runbook = (REPO / "docs/runbooks/rollback.md").read_text(encoding="utf-8")
    assert (
        "--workflow deploy-vps.yml --branch main --event workflow_dispatch --status completed"
        in runbook
    )
    assert "--status success" not in runbook
    assert "more than one production receipt" in runbook


def _run_runbook(tmp: Path, fixtures: dict, cap: str = "") -> subprocess.CompletedProcess:
    """Execute the runbook's discovery snippet exactly as documented (cap optionally lowered)."""
    text = (REPO / "docs/runbooks/rollback.md").read_text(encoding="utf-8")
    after = text.split("**Find the current candidates**", 1)[1]
    snippet = after.split("```bash\n", 1)[1].split("\n```", 1)[0]
    if cap:
        assert snippet.count("CAP=1000") == 1
        snippet = snippet.replace("CAP=1000", f"CAP={cap}")
    return subprocess.run(
        ["bash", "-c", snippet],
        cwd=REPO,
        env=_env(tmp, fixtures),
        capture_output=True,
        text=True,
        timeout=120,
    )


def _designation(res: subprocess.CompletedProcess) -> dict:
    return next(
        json.loads(x) for x in res.stdout.splitlines() if x.startswith("{") and '"designated"' in x
    )


def _previous(res: subprocess.CompletedProcess) -> dict:
    """The fallback's per-service candidates: every JSON line after the designation."""
    out: dict = {}
    for x in res.stdout.splitlines():
        if x.startswith("{") and '"designated"' not in x:
            out.update(json.loads(x))
    return out


def test_the_runbook_snippet_designates_from_a_complete_walk(tmp_path):
    res = _run_runbook(tmp_path, _prod_fixtures(tmp_path))
    assert res.returncode == 0, res.stdout + res.stderr
    d = _designation(res)
    assert d["lost"] == {} and d["designated"] == []


def test_the_runbook_gives_each_undesignated_service_its_previous_sha(tmp_path):
    """Codex #4222 r5 F13: the fallback for receipts that predate the field runs inside the
    same procedure, on the receipts it downloaded, with each service's own current SHA."""
    res = _run_runbook(tmp_path, _prod_fixtures(tmp_path))
    assert res.returncode == 0, res.stdout + res.stderr
    assert sorted(_designation(res)["undesignated"]) == ["mira-ask", "mira-hub", "mira-web"]
    prev = _previous(res)
    assert {s: e["sha"] for s, e in prev.items()} == {
        "mira-hub": B,
        "mira-ask": B,
        "mira-web": "0994b31a453cd0789661e21bb22db8f3e5eb926e",
    }


def test_the_runbook_fallback_honours_the_gaps(tmp_path):
    """Codex #4222 r5 F13: a newer unreadable deployment makes the previous SHA unresolved,
    never an older definitive one."""
    fx = _prod_fixtures(tmp_path)
    gap_run = "36600000000"  # its receipt expired; it ran between B (09-28) and C (10-01)
    fx["runs"].insert(1, {"id": gap_run, "updatedAt": "2026-09-30T00:00:00Z"})
    fx["api"][f"actions/runs/{gap_run}/artifacts"] = {
        "artifacts": [{"id": 950, "name": f"production-receipt-{'e' * 40}", "expired": True}]
    }
    res = _run_runbook(tmp_path, fx)
    assert res.returncode == 0, res.stdout + res.stderr
    d = _designation(res)
    assert sorted(d["lost"]) == ["mira-web"], "its current receipt (B) predates the gap"
    prev = _previous(res)
    assert sorted(prev) == ["mira-ask", "mira-hub"]
    for svc in ("mira-ask", "mira-hub"):
        assert prev[svc]["sha"] is None, prev[svc]
        assert prev[svc]["reason"].startswith(f"unresolved: run {gap_run}"), prev[svc]


def test_every_runbook_block_defines_the_variables_it_reads():
    """Codex #4222 r5 F13: a block that reads $DIR or $GAPS must set it itself; a value set
    inside another block (or its subshell) does not survive into the next."""
    text = (REPO / "docs/runbooks/rollback.md").read_text(encoding="utf-8")
    blocks = [b.split("\n```", 1)[0] for b in text.split("```bash\n")[1:]]
    assert blocks, "no bash blocks found"
    for block in blocks:
        for var in ("DIR", "GAPS"):
            if f'"${var}' in block or f"${var}" in block:
                assert f"{var}=" in block, f"${var} read but not set in:\n{block}"


@pytest.mark.parametrize("broken", ["artifacts", "jobs"])
def test_the_runbook_snippet_aborts_rather_than_designate_from_an_incomplete_walk(tmp_path, broken):
    """Codex #4222 r4 F11: an API failure must stop the procedure before any designation."""
    fx = _prod_fixtures(tmp_path)
    if broken == "artifacts":
        del fx["api"]["actions/runs/36369296665/artifacts"]
    else:  # a receipt-less run that could post-date the receipts, and its jobs call fails
        fx["api"]["actions/runs/36369296665/artifacts"]["artifacts"].pop(1)
    res = _run_runbook(tmp_path, fx)
    assert res.returncode != 0, res.stdout
    assert '"designated"' not in res.stdout


def test_the_runbook_snippet_records_a_truncated_listing(tmp_path):
    res = _run_runbook(tmp_path, _prod_fixtures(tmp_path), cap="1")
    assert res.returncode == 0, res.stdout + res.stderr
    d = _designation(res)
    assert sorted(d["lost"]) == ["mira-ask", "mira-hub", "mira-web"]
    assert _previous(res) == {}, "a lost service gets no fallback SHA"


def test_a_receipted_run_counts_whatever_its_conclusion(tmp_path):
    """Codex #4222 r1 F4: a run that failed AFTER uploading its receipt still ran in production."""
    fx = _prod_fixtures(tmp_path)
    d_sha, run = "d" * 40, "36900000001"
    fx["runs"] = [{"id": run, "conclusion": "failure"}, *fx["runs"]]
    fx["api"][f"actions/runs/{run}/artifacts"] = {
        "artifacts": [{"id": 999, "name": f"production-receipt-{d_sha}", "expired": False}]
    }
    fx["zips"]["actions/artifacts/999/zip"] = _zip(
        tmp_path,
        "999",
        "production-receipt.json",
        _receipt(d_sha, run, "2026-10-03T10:00:00Z", ("mira-hub",)),
    )
    res = _run_record(tmp_path, fx, "mira-hub")
    assert res.returncode == 0, res.stdout + res.stderr
    line = next(
        x
        for x in (tmp_path / "out").read_text().splitlines()
        if x.startswith("rollback_candidates=")
    )
    assert json.loads(line.split("=", 1)[1])["mira-hub"]["sha"] == d_sha


def test_a_rerun_of_an_older_run_with_the_newest_deployment_wins(tmp_path):
    """Codex #4222 r2 F7: run order and service coverage prove nothing about time."""
    fx = _prod_fixtures(tmp_path)
    a_sha = "0994b31a453cd0789661e21bb22db8f3e5eb926e"
    # the oldest-listed run was re-run after the others and deployed last
    fx["zips"]["actions/artifacts/903/zip"] = _zip(
        tmp_path,
        "903b",
        "production-receipt.json",
        _receipt(
            a_sha, "36350115024", "2026-10-02T09:00:00Z", ("mira-hub", "mira-web", "mira-ask")
        ),
    )
    res = _run_record(tmp_path, fx, "mira-hub mira-web mira-ask")
    assert res.returncode == 0, res.stdout + res.stderr
    line = next(
        x
        for x in (tmp_path / "out").read_text().splitlines()
        if x.startswith("rollback_candidates=")
    )
    cands = json.loads(line.split("=", 1)[1])
    assert {s: e["sha"] for s, e in cands.items()} == dict.fromkeys(
        ("mira-hub", "mira-web", "mira-ask"), a_sha
    )


def _jobs(deploy_conclusion: str) -> dict:
    return {
        "jobs": [
            {
                "name": "Authorize production source",
                "steps": [{"name": "x", "conclusion": "success"}],
            },
            {"name": "Deploy", "steps": [{"name": "Deploy", "conclusion": deploy_conclusion}]},
        ]
    }


def _cands(tmp: Path) -> dict:
    line = next(
        x for x in (tmp / "out").read_text().splitlines() if x.startswith("rollback_candidates=")
    )
    return json.loads(line.split("=", 1)[1])


def _as_dict_runs(fx: dict, **updated: str) -> None:
    fx["runs"] = [
        {"id": r, **({"updatedAt": updated[r]} if r in updated else {})} for r in fx["runs"]
    ]


def test_a_vanished_receipt_that_could_be_newer_leaves_the_candidates_unresolved(tmp_path):
    """A run whose upload succeeded but whose receipt is gone may hide a newer deployment."""
    fx = _prod_fixtures(tmp_path)
    fx["api"]["actions/runs/36369296665/artifacts"]["artifacts"].pop(1)
    fx["api"]["actions/runs/36369296665/jobs?per_page=100&filter=all"] = _jobs("success")
    res = _run_record(tmp_path, fx, "mira-hub mira-web mira-ask")
    assert res.returncode == 0, "uncertainty is recorded, never a failed deploy"
    cands = _cands(tmp_path)
    assert {s: e["sha"] for s, e in cands.items()} == dict.fromkeys(
        ("mira-hub", "mira-web", "mira-ask")
    )
    assert "unresolved: run 36369296665" in cands["mira-web"]["reason"]
    zips = [c for c in _calls(tmp_path) if c[0] == "api" and c[1].endswith("/zip")]
    assert len(zips) == 2, "every readable receipt is still read"


def test_a_vanished_rerun_behind_full_coverage_is_caught(tmp_path):
    """Codex #4222 r3 F7: run order [200, 100]; 200 covers everything; 100 was re-run later and
    its receipt vanished. Coverage must not hide it."""
    d_sha = "d" * 40
    fx = {
        "runs": [
            {"id": "36900000200", "updatedAt": "2026-10-02T10:00:00Z"},
            {"id": "36900000100", "updatedAt": "2026-10-04T08:00:00Z"},
        ],
        "api": {
            "actions/runs/36900000200/artifacts": {
                "artifacts": [{"id": 300, "name": f"production-receipt-{d_sha}", "expired": False}]
            },
            "actions/runs/36900000100/artifacts": {"artifacts": []},
            "actions/runs/36900000100/jobs?per_page=100&filter=all": _jobs("success"),
        },
        "zips": {
            "actions/artifacts/300/zip": _zip(
                tmp_path,
                "300",
                "production-receipt.json",
                _receipt(
                    d_sha,
                    "36900000200",
                    "2026-10-02T09:50:00Z",
                    ("mira-hub", "mira-web", "mira-ask"),
                ),
            )
        },
    }
    res = _run_record(tmp_path, fx, "mira-hub mira-web mira-ask")
    assert res.returncode == 0, res.stdout + res.stderr
    assert all(e["sha"] is None for e in _cands(tmp_path).values())


def _deploy_attempts(attempts: int, deploys: int) -> dict:
    """Jobs (filter=all, so every attempt) of a run with ``attempts`` total attempts whose
    Deploy step ran in ``deploys`` of them (earlier non-deploy attempts failed before swap)."""
    jobs = []
    for a in range(1, attempts - deploys + 1):
        jobs.append(
            {
                "name": "Authorize production source",
                "run_attempt": a,
                "conclusion": "failure",
                "steps": [{"name": "Pin", "conclusion": "failure"}],
            }
        )
        jobs.append(
            {
                "name": "Deploy",
                "run_attempt": a,
                "conclusion": "skipped",
                "steps": [{"name": "Deploy", "conclusion": "skipped"}],
            }
        )
    for idx, a in enumerate(range(attempts - deploys + 1, attempts + 1), start=1):
        jobs.append(
            {
                "name": "Deploy",
                "run_attempt": a,
                "conclusion": "success" if idx == 1 else "failure",
                "steps": [{"name": "Deploy", "conclusion": "success" if idx == 1 else "failure"}],
            }
        )
    return {"jobs": jobs}


def _rerun_fixtures(tmp: Path, attempts: int, deploys: int) -> dict:
    """The oldest receipted run (0994b31a, 09-27) was re-run on 10-02, after C's 10-01 deploy;
    its attempt-1 receipt is still readable."""
    fx = _prod_fixtures(tmp)
    old = "36350115024"
    fx["runs"] = [
        r if r != old else {"id": old, "attempt": attempts, "updatedAt": "2026-10-02T00:00:00Z"}
        for r in fx["runs"]
    ]
    fx["api"][f"actions/runs/{old}/jobs?per_page=100&filter=all"] = _deploy_attempts(
        attempts, deploys
    )
    return fx


def test_a_rerun_that_deployed_again_behind_its_old_receipt_is_a_gap(tmp_path):
    """Codex #4222 r7 F15: a re-run can swap production and fail before a new receipt while
    its first attempt's receipt stays readable; a Deploy step in two attempts is a gap."""
    res = _run_record(tmp_path, _rerun_fixtures(tmp_path, attempts=2, deploys=2), ALL_SVCS)
    assert res.returncode == 0, res.stdout + res.stderr
    cands = _cands(tmp_path)
    assert all(e["sha"] is None for e in cands.values()), cands
    assert "unresolved: run 36350115024" in cands["mira-hub"]["reason"]


def test_a_rerun_whose_deploy_ran_once_is_not_a_gap(tmp_path):
    """Attempt 1 failed before the swap, attempt 2 deployed and wrote the receipt: one swap,
    and the receipt read is its receipt."""
    res = _run_record(tmp_path, _rerun_fixtures(tmp_path, attempts=2, deploys=1), ALL_SVCS)
    assert res.returncode == 0, res.stdout + res.stderr
    assert {s: e["sha"] for s, e in _cands(tmp_path).items()} == {
        "mira-hub": C,
        "mira-ask": C,
        "mira-web": B,
    }


def test_a_receipted_first_attempt_run_is_never_asked_for_jobs(tmp_path):
    res = _run_record(tmp_path, _prod_fixtures(tmp_path), ALL_SVCS)
    assert res.returncode == 0, res.stdout + res.stderr
    assert not [c for c in _calls(tmp_path) if c[0] == "api" and "/jobs" in c[1]]


def test_a_receiptless_run_older_than_every_receipt_is_not_even_asked(tmp_path):
    """Pass 2 asks for job lists only where a gap could matter."""
    fx = _prod_fixtures(tmp_path)
    fx["api"]["actions/runs/36369296665/artifacts"]["artifacts"].pop(1)
    _as_dict_runs(fx, **{"36369296665": "2026-09-27T20:00:00Z"})
    res = _run_record(tmp_path, fx, "mira-hub mira-web mira-ask")
    assert res.returncode == 0, res.stdout + res.stderr
    cands = _cands(tmp_path)
    a_sha = "0994b31a453cd0789661e21bb22db8f3e5eb926e"
    assert {s: e["sha"] for s, e in cands.items()} == {
        "mira-hub": C,
        "mira-ask": C,
        "mira-web": a_sha,
    }
    assert not [c for c in _calls(tmp_path) if c[0] == "api" and "/jobs" in c[1]]


def test_a_run_that_failed_after_the_swap_without_a_receipt_is_a_gap(tmp_path):
    """Pre-Codex Claude screen: production can change at the swap and the run still fail
    before the receipt; that run is a gap, not an ignorable failure."""
    fx = _prod_fixtures(tmp_path)
    fx["api"]["actions/runs/36369296665/artifacts"]["artifacts"].pop(1)
    fx["api"]["actions/runs/36369296665/jobs?per_page=100&filter=all"] = _jobs("failure")
    res = _run_record(tmp_path, fx, "mira-hub mira-web mira-ask")
    assert res.returncode == 0, res.stdout + res.stderr
    assert _cands(tmp_path)["mira-web"]["sha"] is None


def test_a_run_that_never_uploaded_a_receipt_is_skipped(tmp_path):
    fx = _prod_fixtures(tmp_path)
    fx["api"]["actions/runs/36369296665/artifacts"]["artifacts"].pop(1)
    fx["api"]["actions/runs/36369296665/jobs?per_page=100&filter=all"] = _jobs("skipped")
    res = _run_record(tmp_path, fx, "mira-hub mira-web mira-ask")
    assert res.returncode == 0, res.stdout + res.stderr
    assert _cands(tmp_path)["mira-web"]["sha"] == "0994b31a453cd0789661e21bb22db8f3e5eb926e"


@pytest.mark.parametrize(
    "updated,web_resolved",
    [("2026-06-01T00:00:00Z", True), ("2026-10-03T12:00:00Z", False)],
)
def test_an_expired_receipt_is_a_timestamped_gap(tmp_path, updated, web_resolved):
    """Old and expired changes nothing; a recent run with an expired receipt (a re-run) may."""
    fx = _prod_fixtures(tmp_path)
    fx["api"]["actions/runs/36369296665/artifacts"]["artifacts"][1]["expired"] = True
    _as_dict_runs(fx, **{"36369296665": updated})
    res = _run_record(tmp_path, fx, "mira-hub mira-web mira-ask")
    assert res.returncode == 0, res.stdout + res.stderr
    web = _cands(tmp_path)["mira-web"]["sha"]
    assert (web == "0994b31a453cd0789661e21bb22db8f3e5eb926e") is web_resolved


REFRESH_STEPS = (
    "Gather the production receipts",
    "Designate the recovery candidates",
    "Check each candidate",
    "Record the outcome on issues",
)


def _run_refresh(tmp: Path, fixtures: dict, cap: str = "") -> tuple[list, dict]:
    job_env = _wf(REFRESH)["jobs"]["check"]["env"]
    env = _env(
        tmp,
        fixtures,
        HEAD_SHA=NEW,
        RUN_URL="https://github.com/x/y/actions/runs/1",
        REFRESH_BEFORE_HOURS=job_env["REFRESH_BEFORE_HOURS"],
        PRODUCTION_DEFAULT_SERVICES=job_env["PRODUCTION_DEFAULT_SERVICES"],
        RECEIPT_WALK_DAYS=job_env["RECEIPT_WALK_DAYS"],
        RECEIPT_WALK_CAP=cap or job_env["RECEIPT_WALK_CAP"],
    )
    done = []
    for name in REFRESH_STEPS:
        res = subprocess.run(
            ["bash", "-c", _step(REFRESH, "check", name)["run"]],
            cwd=REPO,
            env=env,
            capture_output=True,
            text=True,
            timeout=120,
        )
        done.append(res)
        if res.returncode != 0:
            break
    designated = Path(env["RUNNER_TEMP"]) / "designated.json"
    return done, (json.loads(designated.read_text()) if designated.exists() else {})


def _creates(tmp: Path) -> list[list[str]]:
    return [c for c in _calls(tmp) if c[:2] == ["issue", "create"]]


def test_refresh_bootstrap_reports_no_candidate_and_loses_nothing(tmp_path):
    """Today's shape: receipts cover the default set, none records the field yet."""
    done, d = _run_refresh(tmp_path, _prod_fixtures(tmp_path))
    assert [r.returncode for r in done] == [0, 0, 0, 0], [r.stderr for r in done]
    assert d["lost"] == {} and d["designated"] == []
    assert "NO_CANDIDATE" in (tmp_path / "summary").read_text()
    assert _creates(tmp_path) == []


def test_refresh_an_expired_newest_receipt_is_lost_not_bootstrap(tmp_path):
    """Codex #4222 r1 F1: production on B past retention must not read as 'nothing to do'."""
    fx = _prod_fixtures(tmp_path)
    fx["api"]["actions/runs/36805202089/artifacts"]["artifacts"][1]["expired"] = True
    done, d = _run_refresh(tmp_path, fx)
    assert done[-1].returncode == 1 and len(done) == 4, [r.stderr for r in done]
    assert sorted(d["lost"]) == ["mira-ask", "mira-hub", "mira-web"]
    assert "NO_CANDIDATE" not in (tmp_path / "summary").read_text()
    titles = sorted(_arg(c, "--title") for c in _creates(tmp_path))
    assert titles == [
        f"Rollback designation lost for {s}" for s in ("mira-ask", "mira-hub", "mira-web")
    ]
    assert all(_arg(c, "--label") == "incident" for c in _creates(tmp_path))


def test_refresh_a_rerun_that_deployed_again_loses_every_service(tmp_path):
    """Codex #4222 r7 F15, daily check: the gap post-dates every current receipt."""
    done, d = _run_refresh(tmp_path, _rerun_fixtures(tmp_path, attempts=2, deploys=2))
    assert sorted(d["lost"]) == ["mira-ask", "mira-hub", "mira-web"], d
    assert "36350115024" in d["lost"]["mira-hub"]


def test_the_runbook_snippet_sees_a_rerun_that_deployed_again(tmp_path):
    res = _run_runbook(tmp_path, _rerun_fixtures(tmp_path, attempts=2, deploys=2))
    assert res.returncode == 0, res.stdout + res.stderr
    assert sorted(_designation(res)["lost"]) == ["mira-ask", "mira-hub", "mira-web"]


def test_refresh_a_vanished_newest_receipt_is_lost(tmp_path):
    """Codex #4222 r2 F1: GitHub omits expired artifacts — absence must not read as bootstrap."""
    fx = _prod_fixtures(tmp_path)
    fx["api"]["actions/runs/36805202089/artifacts"]["artifacts"].pop(1)
    fx["api"]["actions/runs/36805202089/jobs?per_page=100&filter=all"] = _jobs("success")
    done, d = _run_refresh(tmp_path, fx)
    assert done[-1].returncode == 1 and len(done) == 4, [r.stderr for r in done]
    assert sorted(d["lost"]) == ["mira-ask", "mira-hub", "mira-web"]
    assert "may hold a deployment" in d["lost"]["mira-hub"]
    assert len(_creates(tmp_path)) == 3


def test_refresh_a_service_whose_runs_are_gone_is_lost(tmp_path):
    """Codex #4222 r2 F1: with its runs removed too, a default service is LOST, not 'never'."""
    fx = _prod_fixtures(tmp_path)
    fx["runs"] = ["36805202089"]  # only the hub+ask receipt remains
    done, d = _run_refresh(tmp_path, fx)
    assert done[-1].returncode == 1, [r.stderr for r in done]
    assert sorted(d["lost"]) == ["mira-web"]
    assert [_arg(c, "--title") for c in _creates(tmp_path)] == [
        "Rollback designation lost for mira-web"
    ]


def test_refresh_a_vanished_rerun_behind_full_coverage_is_lost(tmp_path):
    """Codex #4222 r3 F7, end to end: an incident, not a stale designation read as ready."""
    d_sha, c_sha = "d" * 40, "c" * 40
    cand = {
        s: {"sha": c_sha, "from_run_id": "36800000000", "reason": "prev"}
        for s in ("mira-hub", "mira-web", "mira-ask")
    }
    body = _receipt(
        d_sha, "36900000200", "2026-10-02T09:50:00Z", ("mira-hub", "mira-web", "mira-ask")
    )
    body["rollback_candidate"] = cand
    fx = {
        "runs": [
            {"id": "36900000200", "updatedAt": "2026-10-02T10:00:00Z"},
            {"id": "36900000100", "updatedAt": "2026-10-04T08:00:00Z"},
        ],
        "api": {
            "actions/runs/36900000200/artifacts": {
                "artifacts": [{"id": 300, "name": f"production-receipt-{d_sha}", "expired": False}]
            },
            "actions/runs/36900000100/artifacts": {"artifacts": []},
            "actions/runs/36900000100/jobs?per_page=100&filter=all": _jobs("success"),
        },
        "zips": {
            "actions/artifacts/300/zip": _zip(tmp_path, "300", "production-receipt.json", body)
        },
    }
    done, d = _run_refresh(tmp_path, fx)
    assert done[-1].returncode == 1 and len(done) == 4, [r.stderr for r in done]
    assert d["designated"] == [] and sorted(d["lost"]) == ["mira-ask", "mira-hub", "mira-web"]
    assert len(_creates(tmp_path)) == 3


def test_refresh_a_truncated_listing_loses_everything(tmp_path):
    """A listing cut at the cap leaves older runs unread: no current receipt can be trusted."""
    done, d = _run_refresh(tmp_path, _prod_fixtures(tmp_path), cap="1")
    assert done[-1].returncode == 1, [r.stderr for r in done]
    assert sorted(d["lost"]) == ["mira-ask", "mira-hub", "mira-web"]
    assert "truncated" in d["lost"]["mira-hub"]


def test_record_a_truncated_listing_leaves_every_candidate_unresolved(tmp_path):
    res = _run_record(tmp_path, _prod_fixtures(tmp_path), "mira-hub mira-web mira-ask", cap="2")
    assert res.returncode == 0, res.stdout + res.stderr
    cands = _cands(tmp_path)
    assert all(e["sha"] is None and "truncated" in e["reason"] for e in cands.values())


def test_record_step_fails_closed_on_a_malformed_receipt(tmp_path):
    res = _run_record(tmp_path, _prod_fixtures(tmp_path, broken_run="36805202089"), "mira-hub")
    assert res.returncode != 0
    assert "rollback_candidates=" not in (tmp_path / "out").read_text()


def test_record_step_fails_closed_when_the_api_fails(tmp_path):
    fixtures = _prod_fixtures(tmp_path)
    del fixtures["api"]["actions/runs/36805202089/artifacts"]
    res = _run_record(tmp_path, fixtures, "mira-hub")
    assert res.returncode != 0


# ── rollback-candidate-refresh.yml: shape ────────────────────────────────────


def test_refresh_triggers_permissions_and_isolation():
    wf = _wf(REFRESH)
    on = wf[True]
    assert set(on) == {"schedule", "workflow_dispatch"}
    assert wf["permissions"] == {}
    job = wf["jobs"]["check"]
    assert job["permissions"] == {"contents": "read", "actions": "read", "issues": "write"}
    assert job["if"] == "github.ref == 'refs/heads/main'"
    assert wf["concurrency"]["group"] != "staging-environment", (
        "must never queue behind or block a staging deploy"
    )
    checkout = job["steps"][0]
    assert checkout["with"] == {
        "ref": "${{ github.sha }}",
        "fetch-depth": 0,
        "persist-credentials": False,
    }


def test_refresh_never_deploys_or_dispatches():
    for step in _wf(REFRESH)["jobs"]["check"]["steps"]:
        run = step.get("run", "")
        assert not re.search(r"^\s*gh workflow run", run, re.M), (
            "the refresh must not dispatch (owner decision pending)"
        )
        assert "${{" not in run, "expressions go through env:, never inline into run:"


def _flags(text: str, tool: str) -> list[str]:
    """The option names passed to `<tool> verify`, in order (values differ by context)."""
    m = re.search(
        re.escape(tool) + r'"?\s+verify\s+(.*?)(?:\|\||\n\s*(?:echo|python3|\[|$))', text, re.S
    )
    assert m, f"{tool} verify invocation not found"
    return re.findall(r"--[a-z-]+", m.group(1))


def test_refresh_verifies_evidence_exactly_as_authorize_source_does():
    deploy = DEPLOY.read_text(encoding="utf-8")
    check = _step(REFRESH, "check", "Check each candidate")["run"]
    for tool in ("staging_receipt.py", "acceptance_receipt.py"):
        assert _flags(check, tool) == _flags(deploy, tool), tool
    assert "--require-capabilities retrieval,capture --require-services mira-hub" in check
    assert "--max-age-hours 168" in check
    # provenance mirrors authorize-source
    assert (
        "workflow_dispatch completed success" in check and "workflow_run completed success" in check
    )


# ── rollback-candidate-refresh.yml: executed ─────────────────────────────────

STUB = """#!/usr/bin/env python3
import os, sys
sys.exit(int(os.environ.get({var!r}, "0")))
"""


def _scratch_repo(tmp: Path, contract: bool, labels: bool = True) -> tuple[Path, str, str]:
    repo = tmp / "repo"
    (repo / "tools").mkdir(parents=True)
    (repo / "mira-hub/db/migrations").mkdir(parents=True)
    shutil.copy(TOOL, repo / "tools" / "rollback_candidates.py")
    (repo / "tools" / "staging_receipt.py").write_text(STUB.format(var="STAGING_VERIFY_RC"))
    (repo / "tools" / "acceptance_receipt.py").write_text(STUB.format(var="ACCEPTANCE_VERIFY_RC"))
    (repo / "mira-hub/db/migrations/001_a.sql").write_text("CREATE TABLE a (x int);\n")

    def git(*a: str) -> str:
        return subprocess.run(
            ["git", "-C", str(repo), *a], check=True, capture_output=True, text=True
        ).stdout.strip()

    git("init", "-q")
    for k, v in (("user.email", "t@example.com"), ("user.name", "t"), ("commit.gpgsign", "false")):
        git("config", k, v)
    git("add", "-A")
    git("commit", "-q", "-m", "candidate")
    cand = git("rev-parse", "HEAD")
    sql = "ALTER TABLE a ADD COLUMN y int;\n"
    (repo / "mira-hub/db/migrations/002_b.sql").write_text(sql)
    # compat reads labels, never SQL: the same file is valid or not by its label alone
    if labels:  # labels=False leaves the label file missing at head: a compat error, not a verdict
        (repo / "tools" / "migration_compat.txt").write_text(
            "".join(
                f"{label} {hashlib.sha256(text.encode()).hexdigest()} mira-hub/db/migrations/{name}\n"
                for label, text, name in (
                    ("unreviewed", "CREATE TABLE a (x int);\n", "001_a.sql"),
                    ("contract" if contract else "expand", sql, "002_b.sql"),
                )
            )
        )
    git("add", "-A")
    git("commit", "-q", "-m", "head")
    return repo, cand, git("rev-parse", "HEAD")


def _evidence_fixtures(
    tmp: Path,
    sha: str,
    *,
    staging_age_h: float,
    staging_event: str = "workflow_dispatch",
    with_staging: bool = True,
) -> dict:
    now = datetime.now(timezone.utc)
    staging_run, acc_run = 5001, 6001
    api = {
        f"actions/runs/{staging_run}": {
            "repository": {"full_name": OWNER_REPO},
            "path": ".github/workflows/deploy-staging.yml",
            "event": staging_event,
            "status": "completed",
            "conclusion": "success",
            "html_url": f"https://github.com/{OWNER_REPO}/actions/runs/{staging_run}",
        },
        f"actions/runs/{acc_run}": {
            "repository": {"full_name": OWNER_REPO},
            "path": ".github/workflows/retrieval-acceptance.yml",
            "event": "workflow_run",
            "status": "completed",
            "conclusion": "success",
        },
        f"actions/artifacts?name=staging-receipt-{sha}&per_page=50": {
            "artifacts": (
                [
                    {
                        "id": 71,
                        "expired": False,
                        "created_at": "2026-10-01T00:00:00Z",
                        "workflow_run": {"id": staging_run},
                    }
                ]
                if with_staging
                else []
            )
        },
        f"actions/artifacts?name=acceptance-receipt-{sha}&per_page=50": {
            "artifacts": [
                {
                    "id": 72,
                    "expired": False,
                    "created_at": "2026-10-01T00:00:00Z",
                    "workflow_run": {"id": acc_run},
                }
            ]
        },
    }
    zips = {
        "actions/artifacts/71/zip": _zip(
            tmp,
            "71",
            "staging-receipt.json",
            {"deployed_at": _iso(now - timedelta(hours=staging_age_h))},
        ),
        "actions/artifacts/72/zip": _zip(
            tmp,
            "72",
            "acceptance-receipt.json",
            {"acceptance_run_id": str(acc_run), "expires_at": _iso(now + timedelta(hours=160))},
        ),
    }
    return {"runs": [], "api": api, "zips": zips}


def _run_check(
    tmp: Path,
    *,
    services: list,
    fixtures_for,
    contract: bool = False,
    labels: bool = True,
    **env_extra: str,
):
    """Build the scratch repo, then the fixtures for its candidate SHA, then run the step."""
    repo, cand, head = _scratch_repo(tmp, contract, labels)
    designated = [{"sha": cand, "services": services}] if services else []
    env = _env(tmp, fixtures_for(cand), HEAD_SHA=head, REFRESH_BEFORE_HOURS="72", **env_extra)
    (Path(env["RUNNER_TEMP"]) / "designated.json").write_text(
        json.dumps({"current": {}, "designated": designated, "undesignated": {}}), encoding="utf-8"
    )
    res = subprocess.run(
        ["bash", "-c", _step(REFRESH, "check", "Check each candidate")["run"]],
        cwd=repo,
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
    )
    results = Path(env["RUNNER_TEMP"]) / "results.tsv"
    rows = (
        [line.split("\t") for line in results.read_text().splitlines()] if results.exists() else []
    )
    return res, rows, cand


def test_a_compat_error_is_reported_as_an_error_not_a_verdict(tmp_path):
    """A missing or malformed label file stays fail-closed (INVALID: incident, failed run) but
    must say compat errored, so nobody reads it as a judged contraction (pre-round-7 screen)."""
    zdir = tmp_path / "z"
    zdir.mkdir()
    res, rows, cand = _run_check(
        tmp_path,
        services=["mira-hub"],
        fixtures_for=lambda cand: _evidence_fixtures(zdir, cand, staging_age_h=1),
        labels=False,
    )
    assert [r[2] for r in rows] == ["INVALID"], rows
    assert rows[0][3].startswith("compat error (exit 2)"), rows[0][3]


def test_no_designated_candidate_is_reported_not_failed(tmp_path):
    res, rows, _ = _run_check(tmp_path, services=[], fixtures_for=lambda cand: {"runs": []})
    assert res.returncode == 0, res.stderr
    assert rows == []
    assert "NO_CANDIDATE" in (tmp_path / "summary").read_text()


@pytest.mark.parametrize(
    "case,evidence,env_extra,contract,expected",
    [
        ("fresh", {"staging_age_h": 1}, {}, False, "FRESH"),
        ("due", {"staging_age_h": 120}, {}, False, "DUE"),
        ("no staging receipt", {"staging_age_h": 1, "with_staging": False}, {}, False, "STALE"),
        (
            "staging from a push run",
            {"staging_age_h": 1, "staging_event": "push"},
            {},
            False,
            "STALE",
        ),
        ("staging verify fails", {"staging_age_h": 1}, {"STAGING_VERIFY_RC": "1"}, False, "STALE"),
        (
            "acceptance verify fails",
            {"staging_age_h": 1},
            {"ACCEPTANCE_VERIFY_RC": "1"},
            False,
            "STALE",
        ),
        ("migration not labelled expand", {"staging_age_h": 1}, {}, True, "INVALID"),
    ],
)
def test_each_candidate_state(tmp_path, case, evidence, env_extra, contract, expected):
    zdir = tmp_path / "z"
    zdir.mkdir()
    res, rows, cand = _run_check(
        tmp_path,
        services=["mira-hub", "mira-ask"],
        fixtures_for=lambda cand: _evidence_fixtures(zdir, cand, **evidence),
        contract=contract,
        **env_extra,
    )
    assert res.returncode == 0, case + res.stdout + res.stderr
    assert len(rows) == 1 and rows[0][0] == cand and rows[0][2] == expected, (case, rows)
    assert rows[0][1] == "mira-hub mira-ask"


# ── rollback-candidate-refresh.yml: issues ───────────────────────────────────

FIELDS = (
    "first_seen",
    "deploy_run",
    "deploy_sha",
    "services",
    "impact",
    "restored_at",
    "restoring_action",
)


def _run_outcome(tmp: Path, rows: list[tuple[str, str, str, str]], issues: list | None = None):
    env = _env(
        tmp, {"runs": [], "issues": issues or []}, RUN_URL="https://github.com/x/y/actions/runs/1"
    )
    (Path(env["RUNNER_TEMP"]) / "results.tsv").write_text(
        "".join("\t".join(r) + "\n" for r in rows), encoding="utf-8"
    )
    res = subprocess.run(
        ["bash", "-c", _step(REFRESH, "check", "Record the outcome on issues")["run"]],
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )
    return res, [c for c in _calls(tmp) if c[:1] == ["issue"]]


def _arg(call: list[str], flag: str) -> str:
    return call[call.index(flag) + 1]


@pytest.mark.parametrize("state", ["STALE", "INVALID"])
def test_lost_readiness_opens_an_incident_with_the_fixed_fields_and_fails(tmp_path, state):
    res, calls = _run_outcome(
        tmp_path, [(B, "mira-hub mira-ask", state, "no unexpired staging-receipt")]
    )
    assert res.returncode == 1, res.stdout + res.stderr
    create = next(c for c in calls if c[:2] == ["issue", "create"])
    assert _arg(create, "--label") == "incident"
    assert _arg(create, "--title") == f"Rollback candidate {B[:12]} lost recovery readiness"
    body = _arg(create, "--body").splitlines()
    assert [line.split(":", 1)[0] for line in body[:7]] == list(FIELDS), (
        "§10.3 fixed fields, in order, first"
    )
    assert body[1] == "deploy_run: none" and body[2] == "deploy_sha: none"
    assert body[3] == "services: mira-hub,mira-ask"
    assert body[5] == "restored_at: open" and body[6] == "restoring_action: none"
    assert re.fullmatch(r"first_seen: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", body[0])


def test_a_lost_designation_opens_an_incident_with_the_fixed_fields_and_fails(tmp_path):
    res, calls = _run_outcome(
        tmp_path,
        [("none", "mira-web", "LOST", "no production receipt for mira-web within the walk")],
    )
    assert res.returncode == 1, res.stdout + res.stderr
    create = next(c for c in calls if c[:2] == ["issue", "create"])
    assert _arg(create, "--label") == "incident"
    assert _arg(create, "--title") == "Rollback designation lost for mira-web"
    body = _arg(create, "--body").splitlines()
    assert [line.split(":", 1)[0] for line in body[:7]] == list(FIELDS)
    assert body[3] == "services: mira-web"


def test_a_due_refresh_requests_action_without_an_incident(tmp_path):
    res, calls = _run_outcome(
        tmp_path, [(B, "mira-web", "DUE", "evidence valid until X (40.0h left)")]
    )
    assert res.returncode == 0, res.stdout + res.stderr
    create = next(c for c in calls if c[:2] == ["issue", "create"])
    assert "--label" not in create
    assert "reset_volumes=false" in _arg(create, "--body")


def test_fresh_rows_open_nothing(tmp_path):
    res, calls = _run_outcome(tmp_path, [(B, "mira-web", "FRESH", "evidence valid until X")])
    assert res.returncode == 0
    assert [c for c in calls if c[:2] != ["issue", "list"]] == []


def test_an_open_issue_gets_a_comment_not_a_duplicate(tmp_path):
    title = f"Rollback candidate {B[:12]} lost recovery readiness"
    res, calls = _run_outcome(
        tmp_path, [(B, "mira-hub", "STALE", "r")], issues=[{"number": 77, "title": title}]
    )
    assert res.returncode == 1
    assert any(c[:3] == ["issue", "comment", "77"] for c in calls)
    assert not any(c[:2] == ["issue", "create"] for c in calls)


def test_old_receiptless_run_with_housekeeping_bumped_updated_at_does_not_poison_candidates(
    tmp_path,
):
    """Regression for #6600/#6601/#5374-#5378 (run 33016013877): an Aug-26 run whose
    run-level updatedAt was later bumped past recent receipts by GitHub retention
    housekeeping must be bounded by its Deploy step completed_at, not updatedAt."""
    fx = _prod_fixtures(tmp_path)
    stale_run = "33016013877"
    fx["runs"].append({"id": stale_run, "updatedAt": "2026-10-05T07:08:16Z", "attempt": 1})
    fx["api"][f"actions/runs/{stale_run}/artifacts"] = {"artifacts": []}
    fx["api"][f"actions/runs/{stale_run}/jobs?per_page=100&filter=all"] = {
        "jobs": [
            {
                "name": "Deploy MIRA to production VPS",
                "run_attempt": 1,
                "completed_at": "2026-08-26T21:36:04Z",
                "steps": [
                    {
                        "name": "Deploy",
                        "conclusion": "success",
                        "completed_at": "2026-08-26T21:35:58Z",
                    }
                ],
            }
        ]
    }
    res = _run_record(tmp_path, fx, ALL_SVCS)
    assert res.returncode == 0, res.stdout + res.stderr
    assert {s: e["sha"] for s, e in _cands(tmp_path).items()} == {
        "mira-hub": C,
        "mira-ask": C,
        "mira-web": B,
    }

    refresh_dir = tmp_path / "refresh"
    refresh_dir.mkdir()
    done, d = _run_refresh(refresh_dir, fx)
    assert [r.returncode for r in done] == [0, 0, 0, 0], [r.stderr for r in done]
    assert d["lost"] == {}

    runbook_dir = tmp_path / "runbook"
    runbook_dir.mkdir()
    rb = _run_runbook(runbook_dir, fx)
    assert rb.returncode == 0, rb.stdout + rb.stderr
    assert _designation(rb)["lost"] == {}


def test_genuine_late_rerun_deploy_step_completed_at_still_poisons_candidates(tmp_path):
    """Paired negative control: if a Deploy step actually completed AFTER the newest receipt,
    it must still invalidate rollback candidates."""
    fx = _prod_fixtures(tmp_path)
    late_run = "33016013878"
    fx["runs"].append({"id": late_run, "updatedAt": "2026-10-05T07:08:16Z", "attempt": 2})
    fx["api"][f"actions/runs/{late_run}/artifacts"] = {"artifacts": []}
    fx["api"][f"actions/runs/{late_run}/jobs?per_page=100&filter=all"] = {
        "jobs": [
            {
                "name": "Deploy MIRA to production VPS",
                "run_attempt": 1,
                "completed_at": "2026-08-26T21:36:04Z",
                "steps": [
                    {
                        "name": "Deploy",
                        "conclusion": "success",
                        "completed_at": "2026-08-26T21:35:58Z",
                    }
                ],
            },
            {
                "name": "Deploy MIRA to production VPS",
                "run_attempt": 2,
                "completed_at": "2026-10-05T07:08:10Z",
                "steps": [
                    {
                        "name": "Deploy",
                        "conclusion": "failure",
                        "completed_at": "2026-10-05T07:08:05Z",
                    }
                ],
            },
        ]
    }
    res = _run_record(tmp_path, fx, ALL_SVCS)
    assert res.returncode == 0, res.stdout + res.stderr
    cands = _cands(tmp_path)
    assert all(e["sha"] is None for e in cands.values()), cands
    assert f"unresolved: run {late_run}" in cands["mira-hub"]["reason"]

    refresh_dir = tmp_path / "refresh"
    refresh_dir.mkdir()
    done, d = _run_refresh(refresh_dir, fx)
    assert done[-1].returncode == 1 and len(done) == 4, [r.stderr for r in done]
    assert sorted(d["lost"]) == ["mira-ask", "mira-hub", "mira-web"]
    assert late_run in d["lost"]["mira-hub"]

    runbook_dir = tmp_path / "runbook"
    runbook_dir.mkdir()
    rb = _run_runbook(runbook_dir, fx)
    assert rb.returncode == 0, rb.stdout + rb.stderr
    assert sorted(_designation(rb)["lost"]) == ["mira-ask", "mira-hub", "mira-web"]


@pytest.mark.parametrize(
    "case,jobs_payload",
    [
        (
            "older visible deploy + rerun with purged steps",
            {
                "jobs": [
                    {
                        "name": "Deploy MIRA to production VPS",
                        "run_attempt": 1,
                        "conclusion": "success",
                        "completed_at": "2026-08-26T21:36:04Z",
                        "steps": [
                            {
                                "name": "Deploy",
                                "conclusion": "success",
                                "completed_at": "2026-08-26T21:35:58Z",
                            }
                        ],
                    },
                    {
                        "name": "Deploy MIRA to production VPS",
                        "run_attempt": 2,
                        "conclusion": "failure",
                        "completed_at": "2026-10-05T00:00:05Z",
                        "steps": [],
                    },
                ]
            },
        ),
        (
            "older visible deploy + rerun with null Deploy conclusion",
            {
                "jobs": [
                    {
                        "name": "Deploy MIRA to production VPS",
                        "run_attempt": 1,
                        "conclusion": "success",
                        "completed_at": "2026-08-26T21:36:04Z",
                        "steps": [
                            {
                                "name": "Deploy",
                                "conclusion": "success",
                                "completed_at": "2026-08-26T21:35:58Z",
                            }
                        ],
                    },
                    {
                        "name": "Deploy MIRA to production VPS",
                        "run_attempt": 2,
                        "conclusion": "failure",
                        "completed_at": "2026-10-05T00:00:05Z",
                        "steps": [{"name": "Deploy", "conclusion": None}],
                    },
                ]
            },
        ),
        (
            "single attempt with purged empty steps",
            {
                "jobs": [
                    {
                        "name": "Deploy MIRA to production VPS",
                        "run_attempt": 1,
                        "conclusion": "failure",
                        "completed_at": "2026-10-05T00:00:05Z",
                        "steps": [],
                    }
                ]
            },
        ),
        (
            "completely purged empty jobs list",
            {"jobs": []},
        ),
    ],
)
def test_incomplete_or_purged_job_history_never_clears_a_rollback_gap(tmp_path, case, jobs_payload):
    """Codex QC HIGH: missing/purged steps, null conclusions, or empty jobs fail closed across
    deploy-vps, refresh, and runbook."""
    fx = _prod_fixtures(tmp_path)
    run_id = "33016013899"
    fx["runs"].append({"id": run_id, "updatedAt": "2026-10-05T07:08:16Z", "attempt": 2})
    fx["api"][f"actions/runs/{run_id}/artifacts"] = {"artifacts": []}
    fx["api"][f"actions/runs/{run_id}/jobs?per_page=100&filter=all"] = jobs_payload

    res = _run_record(tmp_path, fx, ALL_SVCS)
    assert res.returncode == 0, f"{case}: {res.stdout}\n{res.stderr}"
    cands = _cands(tmp_path)
    assert all(e["sha"] is None for e in cands.values()), (case, cands)
    assert f"unresolved: run {run_id}" in cands["mira-hub"]["reason"]

    refresh_dir = tmp_path / "refresh"
    refresh_dir.mkdir()
    done, d = _run_refresh(refresh_dir, fx)
    assert done[-1].returncode == 1, (case, [r.stderr for r in done])
    assert sorted(d["lost"]) == ["mira-ask", "mira-hub", "mira-web"], (case, d)

    runbook_dir = tmp_path / "runbook"
    runbook_dir.mkdir()
    rb = _run_runbook(runbook_dir, fx)
    assert rb.returncode == 0, (case, rb.stdout + rb.stderr)
    assert sorted(_designation(rb)["lost"]) == ["mira-ask", "mira-hub", "mira-web"], case


def test_expired_attempt_1_artifact_with_old_created_at_does_not_poison_newer_candidates(tmp_path):
    """Codex QC MEDIUM #1: an expired attempt-1 receipt created in August whose run updatedAt was
    bumped in October must not poison October candidates; attempt>1 or missing created_at still
    fails closed to updatedAt."""
    fx = _prod_fixtures(tmp_path)
    old_exp = "33016013850"
    fx["runs"].append({"id": old_exp, "updatedAt": "2026-10-05T07:08:16Z", "attempt": 1})
    fx["api"][f"actions/runs/{old_exp}/artifacts"] = {
        "artifacts": [
            {
                "id": 980,
                "name": f"production-receipt-{'a' * 40}",
                "expired": True,
                "created_at": "2026-08-26T21:36:01Z",
            }
        ]
    }
    res = _run_record(tmp_path, fx, ALL_SVCS)
    assert res.returncode == 0, res.stdout + res.stderr
    assert {s: e["sha"] for s, e in _cands(tmp_path).items()} == {
        "mira-hub": C,
        "mira-ask": C,
        "mira-web": B,
    }

    refresh_dir = tmp_path / "refresh"
    refresh_dir.mkdir()
    done, d = _run_refresh(refresh_dir, fx)
    assert [r.returncode for r in done] == [0, 0, 0, 0], [r.stderr for r in done]
    assert d["lost"] == {}

    runbook_dir = tmp_path / "runbook"
    runbook_dir.mkdir()
    rb = _run_runbook(runbook_dir, fx)
    assert rb.returncode == 0, rb.stdout + rb.stderr
    assert _designation(rb)["lost"] == {}

    # Paired negative control: attempt == 2 with expired attempt-1 artifact STILL fails closed.
    fx_rerun = _prod_fixtures(tmp_path)
    fx_rerun["runs"].append({"id": old_exp, "updatedAt": "2026-10-05T07:08:16Z", "attempt": 2})
    fx_rerun["api"][f"actions/runs/{old_exp}/artifacts"] = fx["api"][
        f"actions/runs/{old_exp}/artifacts"
    ]
    rerun_dir = tmp_path / "rerun"
    rerun_dir.mkdir()
    res_rerun = _run_record(rerun_dir, fx_rerun, ALL_SVCS)
    assert res_rerun.returncode == 0, res_rerun.stdout + res_rerun.stderr
    assert all(e["sha"] is None for e in _cands(rerun_dir).values())

    # Codex QC R2 MEDIUM: expired=null (unknown/malformed) MUST NOT use created_at optimization;
    # it must retain updatedAt across deploy-vps, refresh, and runbook.
    for bad_exp_label, bad_exp_val in (("null", None), ("string_true", "true")):
        fx_bad = _prod_fixtures(tmp_path)
        fx_bad["runs"].append({"id": old_exp, "updatedAt": "2026-10-05T07:08:16Z", "attempt": 1})
        fx_bad["api"][f"actions/runs/{old_exp}/artifacts"] = {
            "artifacts": [
                {
                    "id": 980,
                    "name": f"production-receipt-{'a' * 40}",
                    "expired": bad_exp_val,
                    "created_at": "2026-08-26T21:36:01Z",
                }
            ]
        }
        bad_dir = tmp_path / f"bad_exp_{bad_exp_label}"
        bad_dir.mkdir()
        res_bad = _run_record(bad_dir, fx_bad, ALL_SVCS)
        assert res_bad.returncode == 0, res_bad.stdout + res_bad.stderr
        assert all(e["sha"] is None for e in _cands(bad_dir).values()), bad_exp_label
        bad_rb_dir = tmp_path / f"bad_exp_rb_{bad_exp_label}"
        bad_rb_dir.mkdir()
        rb_bad = _run_runbook(bad_rb_dir, fx_bad)
        assert rb_bad.returncode == 0, rb_bad.stdout + rb_bad.stderr
        assert sorted(_designation(rb_bad)["lost"]) == ["mira-ask", "mira-hub", "mira-web"]


@pytest.mark.parametrize(
    "case,jobs_payload",
    [
        (
            "only attempt 1 survives",
            {
                "jobs": [
                    {
                        "name": "Deploy MIRA to production VPS",
                        "run_attempt": 1,
                        "conclusion": "success",
                        "completed_at": "2026-08-26T21:36:04Z",
                        "steps": [
                            {
                                "name": "Deploy",
                                "conclusion": "success",
                                "completed_at": "2026-08-26T21:35:58Z",
                            }
                        ],
                    }
                ]
            },
        ),
        (
            "attempt 2 retains only a setup step",
            {
                "jobs": [
                    {
                        "name": "Deploy MIRA to production VPS",
                        "run_attempt": 1,
                        "conclusion": "success",
                        "completed_at": "2026-08-26T21:36:04Z",
                        "steps": [
                            {
                                "name": "Deploy",
                                "conclusion": "success",
                                "completed_at": "2026-08-26T21:35:58Z",
                            }
                        ],
                    },
                    {
                        "name": "Deploy MIRA to production VPS",
                        "run_attempt": 2,
                        "conclusion": "failure",
                        "completed_at": "2026-10-05T07:08:10Z",
                        "steps": [{"name": "Set up job", "conclusion": "success"}],
                    },
                ]
            },
        ),
        (
            "only attempt 2 survives with purged steps",
            {
                "jobs": [
                    {
                        "name": "Deploy MIRA to production VPS",
                        "run_attempt": 2,
                        "conclusion": "failure",
                        "completed_at": "2026-10-05T07:08:05Z",
                        "steps": [],
                    }
                ]
            },
        ),
        (
            "completely empty jobs list",
            {"jobs": []},
        ),
        (
            "indeterminate upstream job before setup-only Deploy job",
            {
                "jobs": [
                    {
                        "name": "Deploy MIRA to production VPS",
                        "run_attempt": 1,
                        "conclusion": "success",
                        "completed_at": "2026-08-26T21:36:04Z",
                        "steps": [
                            {
                                "name": "Deploy",
                                "conclusion": "success",
                                "completed_at": "2026-08-26T21:35:58Z",
                            }
                        ],
                    },
                    {
                        "name": "Authorize production source",
                        "run_attempt": 2,
                        "conclusion": "success",
                        "completed_at": "2026-09-20T09:00:00Z",
                        "steps": [],
                    },
                    {
                        "name": "Deploy MIRA to production VPS",
                        "run_attempt": 2,
                        "conclusion": "failure",
                        "completed_at": "2026-10-05T11:00:00Z",
                        "steps": [{"name": "Set up job", "conclusion": "success"}],
                    },
                ]
            },
        ),
        (
            "only successful upstream job survives with missing Deploy job",
            {
                "jobs": [
                    {
                        "name": "Deploy MIRA to production VPS",
                        "run_attempt": 1,
                        "conclusion": "success",
                        "completed_at": "2026-08-26T21:36:04Z",
                        "steps": [
                            {
                                "name": "Deploy",
                                "conclusion": "success",
                                "completed_at": "2026-08-26T21:35:58Z",
                            }
                        ],
                    },
                    {
                        "name": "Authorize production source",
                        "run_attempt": 2,
                        "conclusion": "success",
                        "completed_at": "2026-09-20T09:00:00Z",
                        "steps": [{"name": "Pin", "conclusion": "success"}],
                    },
                ]
            },
        ),
        (
            "rerun attempt 2 has successful Authorize + skipped Pre-deploy checks with missing Deploy job",
            {
                "jobs": [
                    {
                        "name": "Deploy MIRA to production VPS",
                        "run_attempt": 1,
                        "conclusion": "success",
                        "completed_at": "2026-08-26T21:36:04Z",
                        "steps": [
                            {
                                "name": "Deploy",
                                "conclusion": "success",
                                "completed_at": "2026-08-26T21:35:58Z",
                            }
                        ],
                    },
                    {
                        "name": "Authorize production source",
                        "run_attempt": 2,
                        "conclusion": "success",
                        "completed_at": "2026-09-20T09:00:00Z",
                        "steps": [{"name": "Pin", "conclusion": "success"}],
                    },
                    {
                        "name": "Pre-deploy checks",
                        "run_attempt": 2,
                        "conclusion": "skipped",
                        "runner_id": None,
                        "runner_name": None,
                        "completed_at": "2026-09-20T09:01:00Z",
                        "steps": [],
                    },
                ]
            },
        ),
    ],
)
def test_readable_rerun_receipt_with_missing_or_partial_attempt_history_fails_closed(
    tmp_path, case, jobs_payload
):
    """Codex QC R2 HIGH: a readable rerun receipt (need=2) with partially missing attempt history
    or a setup-step-only rerun MUST still record a gap across deploy-vps, refresh, and runbook."""
    fx = _prod_fixtures(tmp_path)
    old = "36350115024"
    fx["runs"] = [
        r if r != old else {"id": old, "attempt": 2, "updatedAt": "2026-10-05T07:08:16Z"}
        for r in fx["runs"]
    ]
    fx["api"][f"actions/runs/{old}/jobs?per_page=100&filter=all"] = jobs_payload

    res = _run_record(tmp_path, fx, ALL_SVCS)
    assert res.returncode == 0, f"{case}: {res.stdout}\n{res.stderr}"
    cands = _cands(tmp_path)
    assert all(e["sha"] is None for e in cands.values()), (case, cands)
    assert f"unresolved: run {old}" in cands["mira-hub"]["reason"]

    refresh_dir = tmp_path / "refresh"
    refresh_dir.mkdir()
    done, d = _run_refresh(refresh_dir, fx)
    assert done[-1].returncode == 1, (case, [r.stderr for r in done])
    assert sorted(d["lost"]) == ["mira-ask", "mira-hub", "mira-web"], (case, d)

    runbook_dir = tmp_path / "runbook"
    runbook_dir.mkdir()
    rb = _run_runbook(runbook_dir, fx)
    assert rb.returncode == 0, (case, rb.stdout + rb.stderr)
    assert sorted(_designation(rb)["lost"]) == ["mira-ask", "mira-hub", "mira-web"], case


def test_multipage_artifacts_and_jobs_are_paginated_and_duplicate_receipts_abort(tmp_path):
    """Codex QC MEDIUM #2: production receipts on page 2 are discovered, duplicate receipts
    split across artifact pages abort, and jobs on page 2 still bound swaps."""
    # 1. Production receipt on page 2 of /artifacts is discovered.
    fx = _prod_fixtures(tmp_path)
    fx["api"]["actions/runs/36805202089/artifacts"] = [
        {"artifacts": [{"id": 911, "name": "predeploy-bot-logs-36805202089", "expired": False}]},
        {"artifacts": [{"id": 901, "name": f"production-receipt-{C}", "expired": False}]},
    ]
    # Also test multi-page /jobs where page 1 has authorize and page 2 has late Deploy.
    late_run = "33016013888"
    fx["runs"].append({"id": late_run, "updatedAt": "2026-10-05T07:08:16Z", "attempt": 1})
    fx["api"][f"actions/runs/{late_run}/artifacts"] = [{"artifacts": []}, {"artifacts": []}]
    fx["api"][f"actions/runs/{late_run}/jobs?per_page=100&filter=all"] = [
        {
            "jobs": [
                {
                    "name": "Authorize production source",
                    "run_attempt": 1,
                    "conclusion": "success",
                    "completed_at": "2026-08-26T21:35:00Z",
                    "steps": [{"name": "Pin", "conclusion": "success"}],
                }
            ]
        },
        {
            "jobs": [
                {
                    "name": "Deploy MIRA to production VPS",
                    "run_attempt": 1,
                    "conclusion": "success",
                    "completed_at": "2026-08-26T21:36:04Z",
                    "steps": [
                        {
                            "name": "Deploy",
                            "conclusion": "success",
                            "completed_at": "2026-08-26T21:35:58Z",
                        }
                    ],
                }
            ]
        },
    ]
    res = _run_record(tmp_path, fx, ALL_SVCS)
    assert res.returncode == 0, res.stdout + res.stderr
    assert {s: e["sha"] for s, e in _cands(tmp_path).items()} == {
        "mira-hub": C,
        "mira-ask": C,
        "mira-web": B,
    }

    # 2. Duplicate production receipts split across page 1 and page 2 MUST abort.
    fx_dup = _prod_fixtures(tmp_path)
    fx_dup["api"]["actions/runs/36805202089/artifacts"] = [
        {"artifacts": [{"id": 901, "name": f"production-receipt-{C}", "expired": False}]},
        {"artifacts": [{"id": 999, "name": f"production-receipt-{B}", "expired": False}]},
    ]
    dup_dir = tmp_path / "dup"
    dup_dir.mkdir()
    res_dup = _run_record(dup_dir, fx_dup, ALL_SVCS)
    assert res_dup.returncode != 0
    assert "more than one production receipt in run" in res_dup.stderr

    rb_dup_dir = tmp_path / "rb_dup"
    rb_dup_dir.mkdir()
    rb_dup = _run_runbook(rb_dup_dir, fx_dup)
    assert rb_dup.returncode != 0
    assert "more than one production receipt in run" in rb_dup.stderr

    # 3. Late Deploy step on page 2 of /jobs MUST poison candidates (proving --paginate is active).
    fx_jobs_p2 = _prod_fixtures(tmp_path)
    late_p2 = "33016013889"
    fx_jobs_p2["runs"].append({"id": late_p2, "updatedAt": "2026-10-05T07:08:16Z", "attempt": 1})
    fx_jobs_p2["api"][f"actions/runs/{late_p2}/artifacts"] = [{"artifacts": []}]
    fx_jobs_p2["api"][f"actions/runs/{late_p2}/jobs?per_page=100&filter=all"] = [
        {
            "jobs": [
                {
                    "name": "Authorize production source",
                    "run_attempt": 1,
                    "conclusion": "success",
                    "completed_at": "2026-10-05T07:07:00Z",
                    "steps": [{"name": "Pin", "conclusion": "success"}],
                }
            ]
        },
        {
            "jobs": [
                {
                    "name": "Deploy MIRA to production VPS",
                    "run_attempt": 1,
                    "conclusion": "failure",
                    "completed_at": "2026-10-05T07:08:10Z",
                    "steps": [
                        {
                            "name": "Deploy",
                            "conclusion": "failure",
                            "completed_at": "2026-10-05T07:08:05Z",
                        }
                    ],
                }
            ]
        },
    ]
    p2_dir = tmp_path / "jobs_p2"
    p2_dir.mkdir()
    res_p2 = _run_record(p2_dir, fx_jobs_p2, ALL_SVCS)
    assert res_p2.returncode == 0, res_p2.stdout + res_p2.stderr
    assert all(e["sha"] is None for e in _cands(p2_dir).values())
    assert f"unresolved: run {late_p2}" in _cands(p2_dir)["mira-hub"]["reason"]
    assert "(deployment bound 2026-10-05T07:08:05Z)" in _cands(p2_dir)["mira-hub"]["reason"]


def test_cancelled_never_started_downstream_jobs_do_not_create_false_gap(tmp_path):
    """Regression for live run 49398565316: cancelled during Authorize production source;
    downstream jobs were marked conclusion=cancelled with runner_id=null, runner_name=null,
    steps=[] (never assigned a runner). Must NOT poison candidates across deploy-vps, refresh,
    and runbook."""
    fx = _prod_fixtures(tmp_path)
    cancelled_run = "49398565316"
    fx["runs"].append({"id": cancelled_run, "updatedAt": "2026-10-05T21:43:11Z", "attempt": 1})
    fx["api"][f"actions/runs/{cancelled_run}/artifacts"] = {"artifacts": []}
    fx["api"][f"actions/runs/{cancelled_run}/jobs?per_page=100&filter=all"] = {
        "jobs": [
            {
                "name": "Authorize production source",
                "run_attempt": 1,
                "status": "completed",
                "conclusion": "cancelled",
                "runner_id": 1000428247,
                "runner_name": "GitHub Actions 1000428247",
                "started_at": "2026-10-05T21:42:56Z",
                "completed_at": "2026-10-05T21:43:10Z",
                "steps": [{"name": "Checkout", "conclusion": "cancelled"}],
            },
            {
                "name": "Verify production migration drift",
                "run_attempt": 1,
                "status": "completed",
                "conclusion": "cancelled",
                "runner_id": None,
                "runner_name": None,
                "started_at": "2026-10-05T21:43:10Z",
                "completed_at": "2026-10-05T21:43:10Z",
                "steps": [],
            },
            {
                "name": "Deploy MIRA to production VPS",
                "run_attempt": 1,
                "status": "completed",
                "conclusion": "cancelled",
                "runner_id": None,
                "runner_name": None,
                "started_at": "2026-10-05T21:43:10Z",
                "completed_at": "2026-10-05T21:43:10Z",
                "steps": [],
            },
        ]
    }
    res = _run_record(tmp_path, fx, ALL_SVCS)
    assert res.returncode == 0, res.stdout + res.stderr
    assert {s: e["sha"] for s, e in _cands(tmp_path).items()} == {
        "mira-hub": C,
        "mira-ask": C,
        "mira-web": B,
    }

    refresh_dir = tmp_path / "refresh"
    refresh_dir.mkdir()
    done, d = _run_refresh(refresh_dir, fx)
    assert [r.returncode for r in done] == [0, 0, 0, 0], [r.stderr for r in done]
    assert d["lost"] == {}

    runbook_dir = tmp_path / "runbook"
    runbook_dir.mkdir()
    rb = _run_runbook(runbook_dir, fx)
    assert rb.returncode == 0, rb.stdout + rb.stderr
    assert _designation(rb)["lost"] == {}


@pytest.mark.parametrize(
    "case,deploy_job",
    [
        (
            "mid-flight cancelled with non-null runner_id",
            {
                "name": "Deploy MIRA to production VPS",
                "run_attempt": 1,
                "conclusion": "cancelled",
                "runner_id": 1000428247,
                "runner_name": None,
                "completed_at": "2026-10-05T21:43:10Z",
                "steps": [],
            },
        ),
        (
            "mid-flight cancelled with non-null runner_name",
            {
                "name": "Deploy MIRA to production VPS",
                "run_attempt": 1,
                "conclusion": "cancelled",
                "runner_id": None,
                "runner_name": "GitHub Actions 1000428247",
                "completed_at": "2026-10-05T21:43:10Z",
                "steps": [],
            },
        ),
        (
            "cancelled with missing runner_id/runner_name keys",
            {
                "name": "Deploy MIRA to production VPS",
                "run_attempt": 1,
                "conclusion": "cancelled",
                "completed_at": "2026-10-05T21:43:10Z",
                "steps": [],
            },
        ),
        (
            "cancelled with null runner fields but steps is null",
            {
                "name": "Deploy MIRA to production VPS",
                "run_attempt": 1,
                "conclusion": "cancelled",
                "runner_id": None,
                "runner_name": None,
                "completed_at": "2026-10-05T21:43:10Z",
                "steps": None,
            },
        ),
        (
            "cancelled with null runner fields but non-empty setup step",
            {
                "name": "Deploy MIRA to production VPS",
                "run_attempt": 1,
                "conclusion": "cancelled",
                "runner_id": None,
                "runner_name": None,
                "completed_at": "2026-10-05T21:43:10Z",
                "steps": [{"name": "Set up job", "conclusion": "success"}],
            },
        ),
        (
            "failure with null runner fields and empty steps",
            {
                "name": "Deploy MIRA to production VPS",
                "run_attempt": 1,
                "conclusion": "failure",
                "runner_id": None,
                "runner_name": None,
                "completed_at": "2026-10-05T21:43:10Z",
                "steps": [],
            },
        ),
        (
            "spoofed raw cancelled_never_started conclusion with runner_id",
            {
                "name": "Deploy MIRA to production VPS",
                "run_attempt": 1,
                "conclusion": "cancelled_never_started",
                "runner_id": 1000428247,
                "runner_name": "GitHub Actions 1000428247",
                "completed_at": "2026-10-05T21:43:10Z",
                "steps": [],
            },
        ),
        (
            "whitespace-padded spoofed cancelled_never_started with setup step",
            {
                "name": "Deploy MIRA to production VPS",
                "run_attempt": 1,
                "conclusion": " cancelled_never_started ",
                "runner_id": 1000428247,
                "runner_name": "GitHub Actions 1000428247",
                "completed_at": "2026-10-05T21:43:10Z",
                "steps": [{"name": "Set up job", "conclusion": "success"}],
            },
        ),
        (
            "vertical-tab padded conclusion stays valid TSV and fails closed",
            {
                "name": "Deploy MIRA to production VPS",
                "run_attempt": 1,
                "conclusion": "\u000bskipped\u000b",
                "runner_id": 1000428247,
                "runner_name": "GitHub Actions 1000428247",
                "completed_at": "2026-10-05T21:43:10Z",
                "steps": [{"name": "Set up job", "conclusion": "success"}],
            },
        ),
        (
            "trailing-LF conclusion stays valid TSV and fails closed across jq and gojq",
            {
                "name": "Deploy MIRA to production VPS",
                "run_attempt": 1,
                "conclusion": "skipped\n",
                "runner_id": 1000428247,
                "runner_name": "GitHub Actions 1000428247",
                "completed_at": "2026-10-05T21:43:10Z",
                "steps": [{"name": "Set up job", "conclusion": "success"}],
            },
        ),
    ],
)
def test_midflight_or_ambiguous_cancelled_deploy_job_still_fails_closed(tmp_path, case, deploy_job):
    """Paired negative controls for cancelled-never-started: ANY non-null runner_id,
    non-null runner_name, missing runner keys, null/non-empty steps, or non-cancelled conclusion
    MUST still fail closed across deploy-vps, refresh, and runbook."""
    fx = _prod_fixtures(tmp_path)
    run_id = "49398565317"
    fx["runs"].append({"id": run_id, "updatedAt": "2026-10-05T21:43:11Z", "attempt": 1})
    fx["api"][f"actions/runs/{run_id}/artifacts"] = {"artifacts": []}
    fx["api"][f"actions/runs/{run_id}/jobs?per_page=100&filter=all"] = {
        "jobs": [
            {
                "name": "Authorize production source",
                "run_attempt": 1,
                "conclusion": "success",
                "runner_id": 1000428247,
                "runner_name": "GitHub Actions 1000428247",
                "completed_at": "2026-10-05T21:42:56Z",
                "steps": [{"name": "Pin", "conclusion": "success"}],
            },
            deploy_job,
        ]
    }
    res = _run_record(tmp_path, fx, ALL_SVCS)
    assert res.returncode == 0, f"{case}: {res.stdout}\n{res.stderr}"
    cands = _cands(tmp_path)
    assert all(e["sha"] is None for e in cands.values()), (case, cands)
    assert f"unresolved: run {run_id}" in cands["mira-hub"]["reason"]
    assert "(deployment bound " in cands["mira-hub"]["reason"]

    refresh_dir = tmp_path / "refresh"
    refresh_dir.mkdir()
    done, d = _run_refresh(refresh_dir, fx)
    assert done[-1].returncode == 1, (case, [r.stderr for r in done])
    assert sorted(d["lost"]) == ["mira-ask", "mira-hub", "mira-web"], (case, d)
    assert "(deployment bound " in d["lost"]["mira-hub"]

    runbook_dir = tmp_path / "runbook"
    runbook_dir.mkdir()
    rb = _run_runbook(runbook_dir, fx)
    assert rb.returncode == 0, (case, rb.stdout + rb.stderr)
    assert sorted(_designation(rb)["lost"]) == ["mira-ask", "mira-hub", "mira-web"], case


def test_empty_upstream_steps_with_explicitly_skipped_deploy_job_is_not_a_gap(tmp_path):
    """#6694 F1 parity: a cancelled upstream job with purged steps: [] paired with an explicitly
    skipped Deploy job yields 0 swaps (and in a two-attempt rerun with one genuine deploy, yields
    1 swap) across deploy-vps, refresh, and runbook."""
    # Case 1: receiptless single-attempt run with purged upstream steps + skipped Deploy job.
    fx = _prod_fixtures(tmp_path)
    run_id = "49398565320"
    fx["runs"].append({"id": run_id, "updatedAt": "2026-10-05T21:43:11Z", "attempt": 1})
    fx["api"][f"actions/runs/{run_id}/artifacts"] = {"artifacts": []}
    fx["api"][f"actions/runs/{run_id}/jobs?per_page=100&filter=all"] = {
        "jobs": [
            {
                "name": "Authorize production source",
                "run_attempt": 1,
                "conclusion": "cancelled",
                "runner_id": 1000428247,
                "runner_name": "GitHub Actions 1000428247",
                "completed_at": "2026-10-05T21:43:10Z",
                "steps": [],
            },
            {
                "name": "Deploy MIRA to production VPS",
                "run_attempt": 1,
                "conclusion": "skipped",
                "runner_id": None,
                "runner_name": None,
                "completed_at": "2026-10-05T21:43:10Z",
                "steps": [],
            },
        ]
    }
    res = _run_record(tmp_path, fx, ALL_SVCS)
    assert res.returncode == 0, res.stdout + res.stderr
    assert {s: e["sha"] for s, e in _cands(tmp_path).items()} == {
        "mira-hub": C,
        "mira-ask": C,
        "mira-web": B,
    }
    refresh_dir = tmp_path / "refresh"
    refresh_dir.mkdir()
    done, d = _run_refresh(refresh_dir, fx)
    assert [r.returncode for r in done] == [0, 0, 0, 0], [r.stderr for r in done]
    assert d["lost"] == {}
    runbook_dir = tmp_path / "runbook"
    runbook_dir.mkdir()
    rb = _run_runbook(runbook_dir, fx)
    assert rb.returncode == 0, rb.stdout + rb.stderr
    assert _designation(rb)["lost"] == {}

    # Case 2: readable two-attempt rerun where attempt 1 deployed and attempt 2 had cancelled
    # upstream with steps: [] + skipped Deploy -> 1 swap (< need=2) -> no false gap.
    fx2 = _prod_fixtures(tmp_path)
    old = "36350115024"
    fx2["runs"] = [
        r if r != old else {"id": old, "attempt": 2, "updatedAt": "2026-10-05T21:43:11Z"}
        for r in fx2["runs"]
    ]
    fx2["api"][f"actions/runs/{old}/jobs?per_page=100&filter=all"] = {
        "jobs": [
            {
                "name": "Deploy MIRA to production VPS",
                "run_attempt": 1,
                "conclusion": "success",
                "runner_id": 1000157264,
                "runner_name": "GitHub Actions 1000157264",
                "completed_at": "2026-09-27T21:04:40Z",
                "steps": [
                    {
                        "name": "Deploy",
                        "conclusion": "success",
                        "completed_at": "2026-09-27T21:04:35Z",
                    }
                ],
            },
            {
                "name": "Authorize production source",
                "run_attempt": 2,
                "conclusion": "cancelled",
                "runner_id": 1000428247,
                "runner_name": "GitHub Actions 1000428247",
                "completed_at": "2026-10-05T21:43:10Z",
                "steps": [],
            },
            {
                "name": "Deploy MIRA to production VPS",
                "run_attempt": 2,
                "conclusion": "skipped",
                "runner_id": None,
                "runner_name": None,
                "completed_at": "2026-10-05T21:43:10Z",
                "steps": [],
            },
        ]
    }
    case2_dir = tmp_path / "case2"
    case2_dir.mkdir()
    res2 = _run_record(case2_dir, fx2, ALL_SVCS)
    assert res2.returncode == 0, res2.stdout + res2.stderr
    assert {s: e["sha"] for s, e in _cands(case2_dir).items()} == {
        "mira-hub": C,
        "mira-ask": C,
        "mira-web": B,
    }
    case2_rb = tmp_path / "case2_rb"
    case2_rb.mkdir()
    rb2 = _run_runbook(case2_rb, fx2)
    assert rb2.returncode == 0, rb2.stdout + rb2.stderr
    assert _designation(rb2)["lost"] == {}


@pytest.mark.parametrize(
    "case,jobs_list",
    [
        (
            "cancelled Authorize + never-started Migration drift with missing Deploy job",
            [
                {
                    "name": "Authorize production source",
                    "run_attempt": 1,
                    "conclusion": "cancelled",
                    "runner_id": 1000428247,
                    "runner_name": "GitHub Actions 1000428247",
                    "completed_at": "2026-10-05T21:43:10Z",
                    "steps": [{"name": "Checkout", "conclusion": "cancelled"}],
                },
                {
                    "name": "Verify production migration drift",
                    "run_attempt": 1,
                    "conclusion": "cancelled",
                    "runner_id": None,
                    "runner_name": None,
                    "completed_at": "2026-10-05T21:43:10Z",
                    "steps": [],
                },
            ],
        ),
        (
            "setup-only Deploy job alongside a second skipped-step Deploy job",
            [
                {
                    "name": "Deploy MIRA to production VPS",
                    "run_attempt": 1,
                    "conclusion": "failure",
                    "runner_id": 1000428247,
                    "runner_name": "GitHub Actions 1000428247",
                    "completed_at": "2026-10-05T21:43:10Z",
                    "steps": [{"name": "Set up job", "conclusion": "success"}],
                },
                {
                    "name": "Deploy",
                    "run_attempt": 1,
                    "conclusion": "success",
                    "runner_id": 1000428248,
                    "runner_name": "GitHub Actions 1000428248",
                    "completed_at": "2026-10-05T21:43:12Z",
                    "steps": [{"name": "Deploy", "conclusion": "skipped"}],
                },
            ],
        ),
        (
            "skipped Deploy job alongside null-named cancelled job with runner_id",
            [
                {
                    "name": "Deploy MIRA to production VPS",
                    "run_attempt": 1,
                    "conclusion": "skipped",
                    "runner_id": None,
                    "runner_name": None,
                    "completed_at": "2026-10-05T21:43:10Z",
                    "steps": [],
                },
                {
                    "name": None,
                    "run_attempt": 1,
                    "conclusion": "cancelled",
                    "runner_id": 1000428247,
                    "runner_name": "GitHub Actions 1000428247",
                    "completed_at": "2026-10-05T21:43:11Z",
                    "steps": [],
                },
            ],
        ),
        (
            "inactive skipped Deploy job with skipped Deploy step alongside active setup-only Deploy job",
            [
                {
                    "name": "Deploy MIRA to production VPS",
                    "run_attempt": 1,
                    "conclusion": "skipped",
                    "runner_id": None,
                    "runner_name": None,
                    "completed_at": "2026-10-05T21:43:10Z",
                    "steps": [{"name": "Deploy", "conclusion": "skipped"}],
                },
                {
                    "name": "Deploy",
                    "run_attempt": 1,
                    "conclusion": "success",
                    "runner_id": 1000428248,
                    "runner_name": "GitHub Actions 1000428248",
                    "completed_at": "2026-10-05T21:43:12Z",
                    "steps": [{"name": "Set up job", "conclusion": "success"}],
                },
            ],
        ),
        (
            "skipped Deploy job alongside unicode-blank-named cancelled job with runner_id",
            [
                {
                    "name": "Deploy MIRA to production VPS",
                    "run_attempt": 1,
                    "conclusion": "skipped",
                    "runner_id": None,
                    "runner_name": None,
                    "completed_at": "2026-10-05T21:43:10Z",
                    "steps": [],
                },
                {
                    "name": "\u00a0\u2003",
                    "run_attempt": 1,
                    "conclusion": "cancelled",
                    "runner_id": 1000428247,
                    "runner_name": "GitHub Actions 1000428247",
                    "completed_at": "2026-10-05T21:43:11Z",
                    "steps": [],
                },
            ],
        ),
        (
            "successful Authorize + unnamed skipped job with missing Deploy job",
            [
                {
                    "name": "Authorize production source",
                    "run_attempt": 1,
                    "conclusion": "success",
                    "runner_id": 1000428247,
                    "runner_name": "GitHub Actions 1000428247",
                    "completed_at": "2026-10-05T21:42:56Z",
                    "steps": [{"name": "Pin", "conclusion": "success"}],
                },
                {
                    "name": None,
                    "run_attempt": 1,
                    "conclusion": "skipped",
                    "runner_id": None,
                    "runner_name": None,
                    "completed_at": "2026-10-05T21:43:10Z",
                    "steps": [],
                },
            ],
        ),
        (
            "successful Authorize + skipped Pre-deploy checks with missing Deploy job",
            [
                {
                    "name": "Authorize production source",
                    "run_attempt": 1,
                    "conclusion": "success",
                    "runner_id": 1000428247,
                    "runner_name": "GitHub Actions 1000428247",
                    "completed_at": "2026-10-05T21:42:56Z",
                    "steps": [{"name": "Pin", "conclusion": "success"}],
                },
                {
                    "name": "Pre-deploy checks",
                    "run_attempt": 1,
                    "conclusion": "skipped",
                    "runner_id": None,
                    "runner_name": None,
                    "completed_at": "2026-10-05T21:43:10Z",
                    "steps": [],
                },
            ],
        ),
        (
            "skipped Deploy job alongside zero-width-space obfuscated cancelled job with empty steps",
            [
                {
                    "name": "Deploy MIRA to production VPS",
                    "run_attempt": 1,
                    "conclusion": "skipped",
                    "runner_id": None,
                    "runner_name": None,
                    "completed_at": "2026-10-05T21:43:10Z",
                    "steps": [],
                },
                {
                    "name": "D\u200b ep loy",
                    "run_attempt": 1,
                    "conclusion": "cancelled",
                    "runner_id": 1000428247,
                    "runner_name": "GitHub Actions 1000428247",
                    "completed_at": "2026-10-05T21:43:11Z",
                    "steps": [],
                },
            ],
        ),
        (
            "early executed Deploy step alongside later setup-only Deploy job",
            [
                {
                    "name": "Deploy MIRA to production VPS",
                    "run_attempt": 1,
                    "conclusion": "success",
                    "runner_id": 1000428247,
                    "runner_name": "GitHub Actions 1000428247",
                    "completed_at": "2026-08-26T21:36:04Z",
                    "steps": [
                        {
                            "name": "Deploy",
                            "conclusion": "success",
                            "completed_at": "2026-08-26T21:35:58Z",
                        }
                    ],
                },
                {
                    "name": "Deploy",
                    "run_attempt": 1,
                    "conclusion": "failure",
                    "runner_id": 1000428248,
                    "runner_name": "GitHub Actions 1000428248",
                    "completed_at": "2026-10-05T21:43:12Z",
                    "steps": [{"name": "Set up job", "conclusion": "success"}],
                },
            ],
        ),
    ],
)
def test_missing_deploy_with_unstarted_upstream_and_mixed_deploy_jobs_fail_closed(
    tmp_path, case, jobs_list
):
    """Codex QC HIGH-1 & MEDIUM-2 end-to-end parity: missing Deploy history paired with an
    unstarted upstream job, or a setup-only Deploy job paired with another skipped-step Deploy
    job, MUST fail closed across deploy-vps, refresh, and runbook."""
    fx = _prod_fixtures(tmp_path)
    run_id = "49398565321"
    fx["runs"].append({"id": run_id, "updatedAt": "2026-10-05T21:43:15Z", "attempt": 1})
    fx["api"][f"actions/runs/{run_id}/artifacts"] = {"artifacts": []}
    fx["api"][f"actions/runs/{run_id}/jobs?per_page=100&filter=all"] = {"jobs": jobs_list}

    res = _run_record(tmp_path, fx, ALL_SVCS)
    assert res.returncode == 0, f"{case}: {res.stdout}\n{res.stderr}"
    cands = _cands(tmp_path)
    assert all(e["sha"] is None for e in cands.values()), (case, cands)
    assert f"unresolved: run {run_id}" in cands["mira-hub"]["reason"]

    refresh_dir = tmp_path / "refresh"
    refresh_dir.mkdir()
    done, d = _run_refresh(refresh_dir, fx)
    assert done[-1].returncode == 1, (case, [r.stderr for r in done])
    assert sorted(d["lost"]) == ["mira-ask", "mira-hub", "mira-web"], (case, d)

    runbook_dir = tmp_path / "runbook"
    runbook_dir.mkdir()
    rb = _run_runbook(runbook_dir, fx)
    assert rb.returncode == 0, (case, rb.stdout + rb.stderr)
    assert sorted(_designation(rb)["lost"]) == ["mira-ask", "mira-hub", "mira-web"], case


@pytest.mark.parametrize(
    "case,jobs_list",
    [
        (
            "unknown_pre_deploy_job_with_deploy_step",
            [
                {
                    "name": "Pre-deploy checks",
                    "run_attempt": 1,
                    "conclusion": "success",
                    "completed_at": "2026-09-29T09:00:00Z",
                    "steps": [
                        {
                            "name": "Deploy",
                            "conclusion": "success",
                            "completed_at": "2026-09-29T09:00:00Z",
                        }
                    ],
                }
            ],
        ),
        (
            "null_job_name_with_deploy_step",
            [
                {
                    "name": None,
                    "run_attempt": 1,
                    "conclusion": "success",
                    "completed_at": "2026-09-29T09:00:00Z",
                    "steps": [
                        {
                            "name": "Deploy",
                            "conclusion": "success",
                            "completed_at": "2026-09-29T09:00:00Z",
                        }
                    ],
                }
            ],
        ),
        (
            "upstream_job_with_deploy_step_missing_deploy_job",
            [
                {
                    "name": "Authorize production source",
                    "run_attempt": 1,
                    "conclusion": "success",
                    "completed_at": "2026-09-29T09:00:00Z",
                    "steps": [
                        {
                            "name": "Deploy",
                            "conclusion": "success",
                            "completed_at": "2026-09-29T09:00:00Z",
                        }
                    ],
                }
            ],
        ),
        (
            "upstream_job_with_deploy_step_and_skipped_deploy_job",
            [
                {
                    "name": "Authorize production source",
                    "run_attempt": 1,
                    "conclusion": "success",
                    "completed_at": "2026-09-29T09:00:00Z",
                    "steps": [
                        {
                            "name": "Deploy",
                            "conclusion": "success",
                            "completed_at": "2026-09-29T09:00:00Z",
                        }
                    ],
                },
                {
                    "name": "Deploy MIRA to production VPS",
                    "run_attempt": 1,
                    "conclusion": "skipped",
                    "completed_at": "2026-09-29T09:00:01Z",
                    "steps": [],
                },
            ],
        ),
        (
            "skipped_deploy_with_skipped_unknown_job",
            [
                {
                    "name": "Deploy",
                    "run_attempt": 1,
                    "conclusion": "skipped",
                    "completed_at": "2026-09-29T09:00:00Z",
                    "steps": [],
                },
                {
                    "name": "Pre-deploy checks",
                    "run_attempt": 1,
                    "conclusion": "skipped",
                    "completed_at": "2026-09-29T09:00:01Z",
                    "steps": [],
                },
            ],
        ),
        (
            "null_named_job_with_skipped_synthetic_deploy_step",
            [
                {
                    "name": None,
                    "run_attempt": 1,
                    "conclusion": "success",
                    "completed_at": "2026-09-29T09:00:00Z",
                    "steps": [{"name": "Deploy", "conclusion": "skipped"}],
                }
            ],
        ),
        (
            "upstream_authorize_job_with_skipped_synthetic_deploy_step_and_skipped_deploy_job",
            [
                {
                    "name": "Authorize production source",
                    "run_attempt": 1,
                    "conclusion": "success",
                    "completed_at": "2026-09-29T09:00:00Z",
                    "steps": [{"name": "Deploy", "conclusion": "skipped"}],
                },
                {
                    "name": "Deploy MIRA to production VPS",
                    "run_attempt": 1,
                    "conclusion": "skipped",
                    "completed_at": "2026-09-29T09:00:01Z",
                    "steps": [],
                },
            ],
        ),
        (
            "upstream_migration_job_with_skipped_synthetic_deploy_step_and_skipped_deploy_job",
            [
                {
                    "name": "Verify production migration drift",
                    "run_attempt": 1,
                    "conclusion": "skipped",
                    "completed_at": "2026-09-29T09:00:00Z",
                    "steps": [{"name": "Deploy", "conclusion": "skipped"}],
                },
                {
                    "name": "Deploy MIRA to production VPS",
                    "run_attempt": 1,
                    "conclusion": "skipped",
                    "completed_at": "2026-09-29T09:00:01Z",
                    "steps": [],
                },
            ],
        ),
    ],
)
def test_non_deploy_job_with_deploy_step_falls_back_to_updated_at_across_all_walks(
    tmp_path, case, jobs_list
):
    """Codex QC R5 HIGH-1: a synthetic 'Deploy' step inside an unknown or upstream job MUST NOT
    override fallback_updated (Oct 6) with an earlier step timestamp (Sep 29) that predates the
    Oct 1 receipt — all three walks must fail closed to updatedAt."""
    fx = _prod_fixtures(tmp_path)
    run_id = "49398565329"
    fx["runs"].append({"id": run_id, "updatedAt": "2026-10-06T00:00:00Z", "attempt": 1})
    fx["api"][f"actions/runs/{run_id}/artifacts"] = {"artifacts": []}
    fx["api"][f"actions/runs/{run_id}/jobs?per_page=100&filter=all"] = {"jobs": jobs_list}

    res = _run_record(tmp_path, fx, ALL_SVCS)
    assert res.returncode == 0, f"{case}: {res.stdout}\n{res.stderr}"
    cands = _cands(tmp_path)
    assert all(e["sha"] is None for e in cands.values()), (case, cands)
    assert f"unresolved: run {run_id}" in cands["mira-hub"]["reason"]
    assert "deployment bound 2026-10-06T00:00:00Z" in cands["mira-hub"]["reason"]

    refresh_dir = tmp_path / "refresh"
    refresh_dir.mkdir()
    done, d = _run_refresh(refresh_dir, fx)
    assert done[-1].returncode == 1, (case, [r.stderr for r in done])
    assert sorted(d["lost"]) == ["mira-ask", "mira-hub", "mira-web"], (case, d)

    runbook_dir = tmp_path / "runbook"
    runbook_dir.mkdir()
    rb = _run_runbook(runbook_dir, fx)
    assert rb.returncode == 0, (case, rb.stdout + rb.stderr)
    assert sorted(_designation(rb)["lost"]) == ["mira-ask", "mira-hub", "mira-web"], case


@pytest.mark.parametrize(
    "bad_kind,expect_diag_re",
    [
        ("bad_run_id", r"rollback_candidates parse-runs: invalid databaseId"),
        ("bad_run_id_space_injection", r"rollback_candidates parse-runs: invalid databaseId"),
        ("bad_attempt", r"rollback_candidates parse-runs: invalid attempt"),
        ("bad_updated_at", r"rollback_candidates parse-runs: invalid updatedAt"),
        (
            "impossible_calendar_date",
            r"rollback_candidates parse-runs: .*(?:day .*out of range|day 31 must be in range)",
        ),
        ("bad_artifact_id", r"rollback_candidates parse-receipt-artifact: invalid artifact id"),
        (
            "bad_artifact_id_space_injection",
            r"rollback_candidates parse-receipt-artifact: invalid artifact id",
        ),
        (
            "bad_artifact_id_float",
            r"rollback_candidates parse-receipt-artifact: invalid artifact id",
        ),
        ("bad_artifact_id_sci", r"rollback_candidates parse-receipt-artifact: invalid artifact id"),
    ],
)
def test_malformed_run_and_artifact_metadata_aborts_all_three_walks(
    tmp_path, bad_kind, expect_diag_re
):
    """Codex QC R5 LOW-1 + R6 MEDIUM-2/LOW-1 + R7 LOW-1 + #6702: deploy-vps, refresh, and
    runbook all enforce identical run ID, attempt, calendar-valid ISO-8601 updatedAt, and
    pre-split JSON integer artifact ID validation, emitting the exact parser diagnostic and
    making zero downstream downloads/lookups."""
    fx = _prod_fixtures(tmp_path)
    first_run = fx["runs"][0] if isinstance(fx["runs"][0], str) else fx["runs"][0]["id"]
    is_artifact_case = bad_kind.startswith("bad_artifact_id")
    if bad_kind == "bad_run_id":
        fx["runs"].insert(
            0, {"id": "not-a-number", "updatedAt": "2026-10-02T00:00:00Z", "attempt": 1}
        )
    elif bad_kind == "bad_run_id_space_injection":
        fx["runs"].insert(
            0,
            {
                "id": "123 2026-10-02T00:00:00Z 1",
                "updatedAt": "2026-10-02T00:00:00Z",
                "attempt": 1,
            },
        )
    elif bad_kind == "bad_attempt":
        fx["runs"][0] = {"id": first_run, "updatedAt": "2026-10-02T00:00:00Z", "attempt": 0}
    elif bad_kind == "bad_updated_at":
        fx["runs"][0] = {"id": first_run, "updatedAt": "not-a-timestamp", "attempt": 1}
    elif bad_kind == "impossible_calendar_date":
        fx["runs"][0] = {"id": first_run, "updatedAt": "2026-02-31T00:00:00Z", "attempt": 1}
    else:
        bad_val: object = {
            "bad_artifact_id": "bad-id",
            "bad_artifact_id_space_injection": "123 false junk",
            "bad_artifact_id_float": 123.0,
            "bad_artifact_id_sci": 1e16,
        }[bad_kind]
        matched = False
        for art in fx["api"][f"actions/runs/{first_run}/artifacts"]["artifacts"]:
            if art["name"].startswith("production-receipt-"):
                orig_id = art["id"]
                fx["zips"]["actions/artifacts/123/zip"] = fx["zips"][
                    f"actions/artifacts/{orig_id}/zip"
                ]
                fx["zips"]["actions/artifacts/10000000000000000/zip"] = fx["zips"][
                    f"actions/artifacts/{orig_id}/zip"
                ]
                art["id"] = bad_val
                if bad_kind == "bad_artifact_id_space_injection":
                    art["expired"] = True
                matched = True
        assert matched

    record_dir = tmp_path / "record"
    record_dir.mkdir()
    rec = _run_record(record_dir, fx, ALL_SVCS)
    assert rec.returncode != 0, f"{bad_kind} deploy-vps unexpectedly succeeded: {rec.stdout}"
    assert re.search(expect_diag_re, rec.stderr), (bad_kind, rec.stderr)

    refresh_dir = tmp_path / "refresh"
    refresh_dir.mkdir()
    done, _ = _run_refresh(refresh_dir, fx)
    assert len(done) == 1 and done[0].returncode != 0, f"{bad_kind} refresh unexpectedly succeeded"
    assert re.search(expect_diag_re, done[0].stderr), (bad_kind, done[0].stderr)

    runbook_dir = tmp_path / "runbook"
    runbook_dir.mkdir()
    rb = _run_runbook(runbook_dir, fx)
    assert rb.returncode != 0, f"{bad_kind} runbook unexpectedly succeeded: {rb.stdout}"
    assert re.search(expect_diag_re, rb.stderr), (bad_kind, rb.stderr)
    assert '"designated"' not in rb.stdout

    for walk_dir in (record_dir, refresh_dir, runbook_dir):
        api_calls = [c for c in _calls(walk_dir) if c and c[0] == "api"]
        if is_artifact_case:
            assert api_calls == [
                ["api", "--paginate", f"/repos/{OWNER_REPO}/actions/runs/{first_run}/artifacts"]
            ], (bad_kind, walk_dir.name, api_calls)
        else:
            assert api_calls == [], (bad_kind, walk_dir.name, api_calls)


@pytest.mark.parametrize(
    "raw_id,expect_ok",
    [
        ("1.23e2", False),
        ("123e0", False),
        ("123.0", False),
        ("1e16", False),
        ("123", True),
    ],
)
def test_raw_json_artifact_id_lexemes_across_all_three_walks(tmp_path, raw_id, expect_ok):
    """#6696 F2 + #6702: raw JSON numeric spellings with decimals or exponents (1.23e2, 123e0,
    123.0, 1e16) MUST abort all three walks in parse-receipt-artifact before any download (even
    with valid downstream ZIP fixtures provisioned for normalized IDs), while raw JSON integer
    123 succeeds and downloads the provisioned ZIP."""
    fx = _prod_fixtures(tmp_path)
    first_run = fx["runs"][0] if isinstance(fx["runs"][0], str) else fx["runs"][0]["id"]
    orig_arts = fx["api"][f"actions/runs/{first_run}/artifacts"]["artifacts"]
    receipt_art = next(a for a in orig_arts if a["name"].startswith("production-receipt-"))
    orig_id = receipt_art["id"]
    # Provision valid downstream ZIPs unconditionally for every normalized integer value so a
    # regression that normalizes 1.23e2/123e0/123.0/1e16 cannot mask itself behind a fixture 404.
    fx["zips"]["actions/artifacts/123/zip"] = fx["zips"][f"actions/artifacts/{orig_id}/zip"]
    fx["zips"]["actions/artifacts/10000000000000000/zip"] = fx["zips"][
        f"actions/artifacts/{orig_id}/zip"
    ]
    fx["api"][f"actions/runs/{first_run}/artifacts"] = (
        '{"artifacts":[{"id":' + raw_id + ',"name":"' + receipt_art["name"] + '","expired":false}]}'
    )

    record_dir = tmp_path / "record"
    record_dir.mkdir()
    rec = _run_record(record_dir, fx, ALL_SVCS)
    refresh_dir = tmp_path / "refresh"
    refresh_dir.mkdir()
    done, d = _run_refresh(refresh_dir, fx)
    runbook_dir = tmp_path / "runbook"
    runbook_dir.mkdir()
    rb = _run_runbook(runbook_dir, fx)

    if expect_ok:
        assert rec.returncode == 0, rec.stderr
        assert [r.returncode for r in done] == [0, 0, 0, 0], [r.stderr for r in done]
        assert d["lost"] == {}, d
        assert rb.returncode == 0, rb.stderr
        assert _designation(rb)["lost"] == {}
        for walk_dir in (record_dir, refresh_dir, runbook_dir):
            assert any(
                f"/repos/{OWNER_REPO}/actions/artifacts/123/zip" in call
                for call in _calls(walk_dir)
            ), (walk_dir.name, _calls(walk_dir))
    else:
        diag = "rollback_candidates parse-receipt-artifact: invalid artifact id"
        assert rec.returncode != 0, f"deploy-vps accepted raw id {raw_id}: {rec.stdout}"
        assert diag in rec.stderr, (raw_id, rec.stderr)
        assert len(done) == 1 and done[0].returncode != 0, f"refresh accepted raw id {raw_id}"
        assert diag in done[0].stderr, (raw_id, done[0].stderr)
        assert rb.returncode != 0, f"runbook accepted raw id {raw_id}: {rb.stdout}"
        assert diag in rb.stderr, (raw_id, rb.stderr)
        assert '"designated"' not in rb.stdout
        for walk_dir in (record_dir, refresh_dir, runbook_dir):
            api_calls = [c for c in _calls(walk_dir) if c and c[0] == "api"]
            assert api_calls == [
                ["api", "--paginate", f"/repos/{OWNER_REPO}/actions/runs/{first_run}/artifacts"]
            ], (raw_id, walk_dir.name, api_calls)


@pytest.mark.parametrize(
    "raw_field,expect_diag",
    [
        ("run_1.23e2", "rollback_candidates parse-runs: invalid databaseId"),
        ("run_123e0", "rollback_candidates parse-runs: invalid databaseId"),
        ("run_123.0", "rollback_candidates parse-runs: invalid databaseId"),
        ("run_1e16", "rollback_candidates parse-runs: invalid databaseId"),
        ("attempt_1.0", "rollback_candidates parse-runs: invalid attempt"),
        ("attempt_1e0", "rollback_candidates parse-runs: invalid attempt"),
        ("run_123_valid", None),
    ],
)
def test_raw_json_run_metadata_lexemes_abort_all_three_walks(tmp_path, raw_field, expect_diag):
    """#6696 F2 + #6702: raw JSON scientific-notation or float databaseId/attempt abort all three
    walks in parse-runs with zero downstream API lookups (even with complete valid downstream
    fixtures provisioned for normalized run IDs), while raw integer run 123 succeeds."""
    fx = _prod_fixtures(tmp_path)
    # Provision complete valid downstream fixtures for normalized run IDs 123 and 1e16 so any
    # regression that normalizes 1.23e2/123e0/123.0/1e16 succeeds instead of tripping a 404.
    for norm_run, art_id in (("123", 923), ("10000000000000000", 924)):
        fx["api"][f"actions/runs/{norm_run}/artifacts"] = {
            "artifacts": [
                {"id": art_id, "name": f"production-receipt-{C}", "expired": False},
            ]
        }
        fx["zips"][f"actions/artifacts/{art_id}/zip"] = _zip(
            tmp_path,
            str(art_id),
            "production-receipt.json",
            _receipt(C, norm_run, "2026-10-02T00:00:00Z", ("mira-hub", "mira-web", "mira-ask")),
        )
        fx["api"][f"actions/runs/{norm_run}/jobs?per_page=100&filter=all"] = {"jobs": []}

    raw_runs = {
        "run_1.23e2": '[{"databaseId":1.23e2,"updatedAt":"2026-10-02T00:00:00Z","attempt":1}]',
        "run_123e0": '[{"databaseId":123e0,"updatedAt":"2026-10-02T00:00:00Z","attempt":1}]',
        "run_123.0": '[{"databaseId":123.0,"updatedAt":"2026-10-02T00:00:00Z","attempt":1}]',
        "run_1e16": '[{"databaseId":1e16,"updatedAt":"2026-10-02T00:00:00Z","attempt":1}]',
        "attempt_1.0": '[{"databaseId":36805202089,"updatedAt":"2026-10-02T00:00:00Z","attempt":1.0}]',
        "attempt_1e0": '[{"databaseId":36805202089,"updatedAt":"2026-10-02T00:00:00Z","attempt":1e0}]',
        "run_123_valid": '[{"databaseId":123,"updatedAt":"2026-10-02T00:00:00Z","attempt":1}]',
    }[raw_field]
    fx["runs"] = raw_runs

    record_dir = tmp_path / "record"
    record_dir.mkdir()
    rec = _run_record(record_dir, fx, ALL_SVCS)
    refresh_dir = tmp_path / "refresh"
    refresh_dir.mkdir()
    done, d = _run_refresh(refresh_dir, fx)
    runbook_dir = tmp_path / "runbook"
    runbook_dir.mkdir()
    rb = _run_runbook(runbook_dir, fx)

    if expect_diag is None:
        assert rec.returncode == 0, rec.stderr
        assert [r.returncode for r in done] == [0, 0, 0, 0], [r.stderr for r in done]
        assert d["lost"] == {}, d
        assert rb.returncode == 0, rb.stderr
        assert _designation(rb)["lost"] == {}
        for walk_dir in (record_dir, refresh_dir, runbook_dir):
            assert any(
                f"/repos/{OWNER_REPO}/actions/runs/123/artifacts" in call
                for call in _calls(walk_dir)
            ), (walk_dir.name, _calls(walk_dir))
            assert any(
                f"/repos/{OWNER_REPO}/actions/artifacts/923/zip" in call
                for call in _calls(walk_dir)
            ), (walk_dir.name, _calls(walk_dir))
    else:
        assert rec.returncode != 0, f"deploy-vps accepted {raw_field}: {rec.stdout}"
        assert expect_diag in rec.stderr, (raw_field, rec.stderr)
        assert len(done) == 1 and done[0].returncode != 0, f"refresh accepted {raw_field}"
        assert expect_diag in done[0].stderr, (raw_field, done[0].stderr)
        assert rb.returncode != 0, f"runbook accepted {raw_field}: {rb.stdout}"
        assert expect_diag in rb.stderr, (raw_field, rb.stderr)
        assert '"designated"' not in rb.stdout
        for walk_dir in (record_dir, refresh_dir, runbook_dir):
            api_calls = [c for c in _calls(walk_dir) if c and c[0] == "api"]
            assert api_calls == [], (raw_field, walk_dir.name, api_calls)
