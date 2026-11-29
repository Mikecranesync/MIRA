"""The Stop gate leaves a per-session receipt in its own checkout (#6185 §2, F2).

Before #6185, `tools/hooks/stop-gate.sh` left no record. The only trace of a
Stop was `.claude/hooks/stop.sh`'s PROGRESS line, which has no session id,
only minute resolution, and proves that stop.sh ran rather than the gate. So
an unattended run could not show that ITS OWN guard ran.

The receipt lives in the checkout's own git dir (`git rev-parse --git-dir`,
which differs per worktree) at `mira-guard-receipts/<session>.jsonl`, one JSON
line per Stop. These tests run the real script against throwaway git repos.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parent.parent
SCRIPT = REPO / "tools" / "hooks" / "stop-gate.sh"
BASH = shutil.which("bash") or "/bin/bash"
TIME_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")


def _git(cwd: Path, *args: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=str(cwd), check=True, capture_output=True, text=True
    ).stdout.strip()


@pytest.fixture()
def repo(tmp_path: Path) -> Path:
    r = tmp_path / "repo"
    r.mkdir()
    _git(r, "init", "-q", "-b", "main")
    _git(r, "config", "user.email", "t@example.com")
    _git(r, "config", "user.name", "t")
    (r / "README.md").write_text("x\n")
    _git(r, "add", "README.md")
    _git(r, "commit", "-q", "-m", "init")
    return r


def _env(project: Path, session: str | None, path: str | None = None) -> dict:
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in ("CLAUDE_CODE_SESSION_ID", "MIRA_SKIP_STOP_GATE", "CLAUDE_PROJECT_DIR")
    }
    env["CLAUDE_PROJECT_DIR"] = str(project)
    if session is not None:
        env["CLAUDE_CODE_SESSION_ID"] = session
    if path is not None:
        env["PATH"] = path
    return env


def _run(project: Path, session: str | None, *, stdin: str = "", extra=None, path=None):
    env = _env(project, session, path)
    env.update(extra or {})
    return subprocess.run(
        [BASH, str(SCRIPT)],
        input=stdin,
        capture_output=True,
        text=True,
        cwd=str(project),
        env=env,
        timeout=120,
    )


def _receipt_dir(checkout: Path) -> Path:
    return Path(_git(checkout, "rev-parse", "--absolute-git-dir")) / "mira-guard-receipts"


def _lines(checkout: Path, session: str) -> list[dict]:
    f = _receipt_dir(checkout) / f"{session}.jsonl"
    assert f.is_file(), f"no receipt at {f}"
    return [json.loads(line) for line in f.read_text().splitlines() if line.strip()]


def _fake_tool_bin(tmp_path: Path, name: str, rc: int) -> Path:
    d = tmp_path / f"fake-{name}-bin"
    d.mkdir(exist_ok=True)
    tool = d / name
    tool.write_text(f"#!/bin/sh\necho 'simulated {name} finding'\nexit {rc}\n")
    tool.chmod(0o755)
    return d


def _path_without(tmp_path: Path, tool: str) -> str:
    """A PATH that offers the stop gate's helpers but not `tool`."""
    d = tmp_path / f"no-{tool}-bin"
    d.mkdir()
    for name in ("git", "sort", "grep", "comm", "date", "mkdir", "tr", "python3", "cat", "head"):
        found = shutil.which(name)
        assert found, f"test precondition: {name} must exist on the host"
        (d / name).symlink_to(found)
    assert shutil.which(tool, path=str(d)) is None
    return str(d)


def _decision(proc) -> dict:
    lines = [line for line in proc.stdout.splitlines() if line.strip()]
    assert len(lines) == 1, f"stop gate must print exactly one JSON line, got {proc.stdout!r}"
    return json.loads(lines[0])


# --------------------------------------------------------------------------- #
# A receipt is written, attributed to this session, with its fields.
# --------------------------------------------------------------------------- #


def test_approve_writes_a_receipt_for_this_session(repo):
    proc = _run(repo, "sess-a")
    assert proc.returncode == 0
    assert _decision(proc) == {"decision": "approve"}
    (rec,) = _lines(repo, "sess-a")
    assert rec["guard"] == "stop-gate"
    assert rec["session"] == "sess-a"
    assert rec["result"] == "approve"
    assert TIME_RE.match(rec["time"]), rec["time"]
    assert rec["head"] == _git(repo, "rev-parse", "HEAD")
    assert rec["worktree"] == str(repo)
    assert rec["gates"] == {"ruff": "not-run", "shellcheck": "not-run", "hub_build": "not-run"}


def test_block_writes_a_block_receipt_and_keeps_the_block(repo, tmp_path):
    (repo / "bad.py").write_text("x = 1\n")
    _git(repo, "add", "bad.py")
    fake = _fake_tool_bin(tmp_path, "ruff", 1)
    path = f"{fake}{os.pathsep}{os.environ['PATH']}"
    proc = _run(repo, "sess-block", path=path)
    assert proc.returncode == 0
    decision = _decision(proc)
    assert decision["decision"] == "block"
    assert "ruff failed" in decision["reason"]
    (rec,) = _lines(repo, "sess-block")
    assert rec["result"] == "block"
    assert rec["gates"]["ruff"] == "fail"
    assert "ruff failed" in rec["reason"]


def test_passing_gate_is_recorded_as_pass(repo, tmp_path):
    (repo / "ok.py").write_text("x = 1\n")
    _git(repo, "add", "ok.py")
    fake = _fake_tool_bin(tmp_path, "ruff", 0)
    proc = _run(repo, "sess-pass", path=f"{fake}{os.pathsep}{os.environ['PATH']}")
    assert _decision(proc) == {"decision": "approve"}
    (rec,) = _lines(repo, "sess-pass")
    assert rec["gates"]["ruff"] == "pass"


def test_missing_lint_tool_is_recorded_not_hidden(repo, tmp_path):
    # The gate's existing behaviour (approve when ruff is absent) is unchanged;
    # the receipt must show that ruff did not run, so an approval is not read as
    # "ruff passed".
    (repo / "ok.py").write_text("x = 1\n")
    _git(repo, "add", "ok.py")
    proc = _run(repo, "sess-noruff", path=_path_without(tmp_path, "ruff"))
    assert _decision(proc) == {"decision": "approve"}
    (rec,) = _lines(repo, "sess-noruff")
    assert rec["gates"]["ruff"] == "tool-missing"


def test_skip_override_is_recorded(repo):
    proc = _run(repo, "sess-skip", extra={"MIRA_SKIP_STOP_GATE": "1"})
    assert _decision(proc) == {"decision": "approve"}
    (rec,) = _lines(repo, "sess-skip")
    assert rec["result"] == "skipped"


# --------------------------------------------------------------------------- #
# Attribution: two sessions in the same checkout and the same minute, and
# separate worktrees, never share or overwrite a receipt.
# --------------------------------------------------------------------------- #


def test_two_sessions_in_one_checkout_get_separate_receipts(repo):
    _run(repo, "sess-one")
    _run(repo, "sess-two")
    _run(repo, "sess-one")
    one = _lines(repo, "sess-one")
    two = _lines(repo, "sess-two")
    assert [r["session"] for r in one] == ["sess-one", "sess-one"]
    # The three runs land within seconds of each other (inside one minute in
    # practice), so they are told apart by session, never by timestamp.
    assert [r["session"] for r in two] == ["sess-two"]


def test_separate_worktrees_keep_separate_receipts(repo, tmp_path):
    wt = tmp_path / "wt2"
    _git(repo, "worktree", "add", "-q", "--detach", str(wt))
    assert _receipt_dir(wt) != _receipt_dir(repo)
    _run(wt, "sess-wt")
    (rec,) = _lines(wt, "sess-wt")
    assert rec["worktree"] == str(wt)
    assert not (_receipt_dir(repo) / "sess-wt.jsonl").exists()


def test_session_comes_from_the_stop_payload_when_env_is_unset(repo):
    proc = _run(
        repo, None, stdin=json.dumps({"session_id": "sess-payload", "stop_hook_active": False})
    )
    assert _decision(proc) == {"decision": "approve"}
    (rec,) = _lines(repo, "sess-payload")
    assert rec["session"] == "sess-payload"


def test_session_id_cannot_escape_the_receipt_dir(repo):
    _run(repo, "../../escape")
    files = sorted(p.name for p in _receipt_dir(repo).iterdir())
    assert len(files) == 1 and "/" not in files[0] and files[0] != "..jsonl"
    assert not (repo.parent / "escape.jsonl").exists()


# --------------------------------------------------------------------------- #
# Controls: a receipt that cannot be written never changes the decision.
# --------------------------------------------------------------------------- #


def test_receipt_failure_does_not_change_an_approve(repo):
    blocker = _receipt_dir(repo)
    blocker.write_text("not a directory\n")
    proc = _run(repo, "sess-ro")
    assert proc.returncode == 0
    assert _decision(proc) == {"decision": "approve"}
    assert "receipt" in proc.stderr


def test_receipt_failure_does_not_change_a_block(repo, tmp_path):
    (repo / "bad.py").write_text("x = 1\n")
    _git(repo, "add", "bad.py")
    _receipt_dir(repo).write_text("not a directory\n")
    fake = _fake_tool_bin(tmp_path, "ruff", 1)
    proc = _run(repo, "sess-ro-block", path=f"{fake}{os.pathsep}{os.environ['PATH']}")
    assert proc.returncode == 0
    assert _decision(proc)["decision"] == "block"
