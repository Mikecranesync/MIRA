"""The Stop gate leaves a per-session receipt in its own checkout (#6185 §2, F2).

Before #6185, `tools/hooks/stop-gate.sh` left no record. The only trace of a
Stop was `.claude/hooks/stop.sh`'s PROGRESS line, which has no session id,
only minute resolution, and proves that stop.sh ran rather than the gate. So
an unattended run could not show that ITS OWN guard ran.

The receipt lives in the checkout's own git dir (`git rev-parse --git-dir`,
which differs per worktree) under `mira-guard-receipts/`, one JSON line per
Stop, in a file named from a readable prefix of the session id plus a hash of
the exact id. Tests find records by their `session` value, not by file name.
These tests run the real script against throwaway git repos.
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


def _gate_tmp(project: Path) -> Path:
    """This test's own lock/log dir (#6230 R2 F8): never the host's /tmp files,
    which a live Stop gate in another session may be using."""
    d = project.parent / "gate-tmp"
    d.mkdir(exist_ok=True)
    return d


def _env(project: Path, session: str | None, path: str | None = None) -> dict:
    env = {
        k: v
        for k, v in os.environ.items()
        if k
        not in (
            "CLAUDE_CODE_SESSION_ID",
            "MIRA_SKIP_STOP_GATE",
            "CLAUDE_PROJECT_DIR",
            "MIRA_STOP_GATE_TMP",
        )
    }
    env["CLAUDE_PROJECT_DIR"] = str(project)
    env["MIRA_STOP_GATE_TMP"] = str(_gate_tmp(project))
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


def _files(checkout: Path) -> dict[str, list[dict]]:
    """Every receipt file in this checkout, parsed one JSON record per line."""
    d = _receipt_dir(checkout)
    if not d.is_dir():
        return {}
    return {
        f.name: [json.loads(line) for line in f.read_text().split("\n") if line.strip()]
        for f in sorted(d.glob("*.jsonl"))
    }


def _lines(checkout: Path, session: str | None) -> list[dict]:
    """The records for `session`, which must all sit in exactly one file."""
    hits = {
        name: recs
        for name, recs in _files(checkout).items()
        if any(r["session"] == session for r in recs)
    }
    assert len(hits) == 1, f"session {session!r} must have exactly one receipt file, got {hits}"
    (recs,) = hits.values()
    assert all(r["session"] == session for r in recs), f"foreign records share the file: {recs}"
    return recs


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
    assert rec["session_source"] == "env"
    head = _git(repo, "rev-parse", "HEAD")
    assert rec["head"] == head
    assert rec["head_at_end"] == head
    assert rec["head_moved"] is False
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
    assert len(files) == 1 and "/" not in files[0] and not files[0].startswith(".")
    assert not (repo.parent / "escape.jsonl").exists()
    (rec,) = _lines(repo, "../../escape")
    assert rec["session"] == "../../escape"


# #6230 R1 F5: distinct ids that sanitize alike must not share a file, and a
# missing id is recorded as missing rather than as a made-up name.


def test_ids_that_sanitize_alike_keep_separate_receipts(repo):
    _run(repo, "sess/a")
    _run(repo, "sess_a")
    assert len(_files(repo)) == 2
    assert [r["session"] for r in _lines(repo, "sess/a")] == ["sess/a"]
    assert [r["session"] for r in _lines(repo, "sess_a")] == ["sess_a"]


def test_missing_session_is_recorded_as_unattributed(repo):
    proc = _run(repo, None)
    assert _decision(proc) == {"decision": "approve"}
    (rec,) = _lines(repo, None)
    assert rec["session"] is None
    assert rec["session_source"] == "none"


# #6230 R1 F3: the receipt is real JSON for any checkout path.


def test_receipt_is_one_valid_json_line_for_a_path_with_tab_and_newline(tmp_path):
    odd = tmp_path / "re\tpo\nx"
    odd.mkdir()
    _git(odd, "init", "-q", "-b", "main")
    _git(odd, "config", "user.email", "t@example.com")
    _git(odd, "config", "user.name", "t")
    (odd / "README.md").write_text("x\n")
    _git(odd, "add", "README.md")
    _git(odd, "commit", "-q", "-m", "init")
    proc = _run(odd, "sess-odd")
    assert _decision(proc) == {"decision": "approve"}
    (only,) = list(_receipt_dir(odd).glob("*.jsonl"))
    raw = only.read_text()
    assert raw.count("\n") == 1 and raw.endswith("\n"), repr(raw)
    rec = json.loads(raw)
    assert rec["worktree"] == str(odd)


# #6230 R1 F4: HEAD is captured before the gate inputs; a move is recorded.


def test_receipt_names_the_head_that_was_checked_and_records_a_move(repo, tmp_path):
    (repo / "ok.py").write_text("x = 1\n")
    _git(repo, "add", "ok.py")
    start = _git(repo, "rev-parse", "HEAD")
    d = tmp_path / "moving-ruff-bin"
    d.mkdir()
    tool = d / "ruff"
    # A checker that advances HEAD in the same checkout while it runs.
    tool.write_text("#!/bin/sh\ngit commit -q -m 'moved during the gate' >/dev/null 2>&1\nexit 0\n")
    tool.chmod(0o755)
    proc = _run(repo, "sess-move", path=f"{d}{os.pathsep}{os.environ['PATH']}")
    assert _decision(proc) == {"decision": "approve"}
    end = _git(repo, "rev-parse", "HEAD")
    assert end != start, "test precondition: the fake checker must have moved HEAD"
    (rec,) = _lines(repo, "sess-move")
    assert rec["head"] == start
    assert rec["head_at_end"] == end
    assert rec["head_moved"] is True


# #6230 R1 F2: a hub build skipped on a lock timeout is not recorded as a pass.


def _run_dirs(repo: Path) -> list[Path]:
    return sorted(_gate_tmp(repo).glob("mira-stop-gate.*"))


def _run_log(repo: Path, name: str) -> Path:
    (run,) = _run_dirs(repo)
    return run / name


def _hub_repo(repo: Path) -> None:
    (repo / "mira-hub" / "node_modules").mkdir(parents=True)
    (repo / "mira-hub" / "package.json").write_text("{}\n")
    (repo / "mira-hub" / "page.ts").write_text("export {}\n")
    _git(repo, "add", "mira-hub/package.json", "mira-hub/page.ts")


def _hub_bin(tmp_path: Path, *, flock_rc: int, npm_rc: int) -> tuple[str, Path]:
    d = tmp_path / f"hub-bin-{flock_rc}-{npm_rc}"
    d.mkdir()
    marker = tmp_path / f"npm-ran-{flock_rc}-{npm_rc}"
    (d / "flock").write_text(f"#!/bin/sh\nexit {flock_rc}\n")
    (d / "npm").write_text(
        f"#!/bin/sh\necho ran >> '{marker}'\necho 'fake build output'\nexit {npm_rc}\n"
    )
    for f in ("flock", "npm"):
        (d / f).chmod(0o755)
    return f"{d}{os.pathsep}{os.environ['PATH']}", marker


def test_hub_build_lock_timeout_is_recorded_as_lock_timeout(repo, tmp_path):
    _hub_repo(repo)
    path, marker = _hub_bin(tmp_path, flock_rc=98, npm_rc=0)
    proc = _run(repo, "sess-lock", path=path)
    assert not marker.exists(), "npm must not run when the lock was not acquired"
    # Existing policy is kept: a lock timeout does not block the Stop.
    assert _decision(proc) == {"decision": "approve"}
    (rec,) = _lines(repo, "sess-lock")
    assert rec["gates"]["hub_build"] == "lock-timeout"


def test_control_hub_build_that_runs_and_passes_is_a_pass(repo, tmp_path):
    _hub_repo(repo)
    path, marker = _hub_bin(tmp_path, flock_rc=0, npm_rc=0)
    proc = _run(repo, "sess-hub-ok", path=path)
    assert marker.exists(), "npm must run when the lock is acquired"
    assert _decision(proc) == {"decision": "approve"}
    (rec,) = _lines(repo, "sess-hub-ok")
    assert rec["gates"]["hub_build"] == "pass"


def test_control_hub_build_that_runs_and_fails_blocks(repo, tmp_path):
    _hub_repo(repo)
    path, marker = _hub_bin(tmp_path, flock_rc=0, npm_rc=1)
    proc = _run(repo, "sess-hub-bad", path=path)
    assert marker.exists()
    assert _decision(proc)["decision"] == "block"
    (rec,) = _lines(repo, "sess-hub-bad")
    assert rec["gates"]["hub_build"] == "fail"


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


# #6230 R2 F7: the lock outcome travels without a temp file, so a lock timeout
# is still a lock timeout when no temp file can be made.


def test_lock_timeout_without_a_usable_tmpdir_is_still_lock_timeout(repo, tmp_path):
    _hub_repo(repo)
    path, marker = _hub_bin(tmp_path, flock_rc=98, npm_rc=0)
    missing = tmp_path / "no-such-tmpdir"
    assert not missing.exists()
    proc = _run(repo, "sess-lock-notmp", path=path, extra={"TMPDIR": str(missing)})
    assert not marker.exists(), "npm must not run when the lock was not acquired"
    assert _decision(proc) == {"decision": "approve"}
    (rec,) = _lines(repo, "sess-lock-notmp")
    assert rec["gates"]["hub_build"] == "lock-timeout"


def test_unopenable_build_lock_is_a_lock_error_and_blocks(repo, tmp_path):
    # The lock file cannot be opened, so the build never runs. That is recorded
    # as lock-error (not a build failure) and blocks, as the base did.
    _hub_repo(repo)
    path, marker = _hub_bin(tmp_path, flock_rc=0, npm_rc=0)
    not_a_dir = tmp_path / "gate-tmp-is-a-file"
    not_a_dir.write_text("x\n")
    proc = _run(repo, "sess-lockerr", path=path, extra={"MIRA_STOP_GATE_TMP": str(not_a_dir)})
    assert not marker.exists(), "npm must not run when the lock file cannot be opened"
    decision = _decision(proc)
    assert decision["decision"] == "block"
    assert "build lock" in decision["reason"]
    (rec,) = _lines(repo, "sess-lockerr")
    assert rec["gates"]["hub_build"] == "lock-error"


# #6230 R2 F8: gate logs go to MIRA_STOP_GATE_TMP, so these tests never touch
# the /tmp logs a live Stop gate in another session may be writing.


def test_hub_build_log_is_written_under_the_gate_tmp_dir(repo, tmp_path):
    _hub_repo(repo)
    path, _ = _hub_bin(tmp_path, flock_rc=0, npm_rc=1)
    proc = _run(repo, "sess-hublog", path=path)
    log = _run_log(repo, "hub-build.log")
    assert "fake build output" in log.read_text()
    assert str(log) in _decision(proc)["reason"]


def test_ruff_log_is_written_under_the_gate_tmp_dir(repo, tmp_path):
    (repo / "bad.py").write_text("x = 1\n")
    _git(repo, "add", "bad.py")
    fake = _fake_tool_bin(tmp_path, "ruff", 1)
    proc = _run(repo, "sess-rufflog", path=f"{fake}{os.pathsep}{os.environ['PATH']}")
    log = _run_log(repo, "ruff.log")
    assert "simulated ruff finding" in log.read_text()
    assert str(log) in _decision(proc)["reason"]


def test_shellcheck_log_is_written_under_the_gate_tmp_dir(repo, tmp_path):
    (repo / "bad.sh").write_text("echo x\n")
    _git(repo, "add", "bad.sh")
    fake = _fake_tool_bin(tmp_path, "shellcheck", 1)
    proc = _run(repo, "sess-sclog", path=f"{fake}{os.pathsep}{os.environ['PATH']}")
    log = _run_log(repo, "shellcheck.log")
    assert "simulated shellcheck finding" in log.read_text()
    assert str(log) in _decision(proc)["reason"]


# #6230 R2 F6: if change discovery fails, the receipt says so; it never looks
# like a scan of a clean checkout.


def _git_failing_bin(tmp_path: Path, mode: str) -> str:
    real = shutil.which("git")
    assert real, "test precondition: git must exist on the host"
    cond = {
        "range": '[ "$1" = diff ] && [ "$2" = --name-only ] && [[ "${3:-}" == *...* ]]',
        "work": '[ "$1" = diff ] && [ "$2" = --name-only ] && [ "$#" -eq 2 ]',
        "cached": '[ "$1" = diff ] && [ "$2" = --cached ]',
    }[mode]
    d = tmp_path / f"git-fail-{mode}"
    d.mkdir()
    (d / "git").write_text(
        "#!/bin/bash\n"
        f"if {cond}; then echo 'fatal: simulated index read failure' >&2; exit 128; fi\n"
        f'exec "{real}" "$@"\n'
    )
    (d / "git").chmod(0o755)
    return f"{d}{os.pathsep}{os.environ['PATH']}"


@pytest.mark.parametrize("mode", ["range", "work", "cached"])
def test_failed_change_discovery_is_recorded_as_unchecked(repo, tmp_path, mode):
    proc = _run(repo, f"sess-disc-{mode}", path=_git_failing_bin(tmp_path, mode))
    assert _decision(proc) == {"decision": "approve"}
    (rec,) = _lines(repo, f"sess-disc-{mode}")
    assert rec["result"] == "approve-unchecked"
    assert "git diff" in rec["reason"]
    assert "change discovery incomplete" in proc.stderr


def test_unreadable_touched_files_log_gates_every_changed_file(repo, tmp_path):
    # The session log cannot be read, so the gate cannot narrow to this
    # session's files. It gates all changed files instead of none.
    (repo / "bad.py").write_text("x = 1\n")
    _git(repo, "add", "bad.py")
    common = Path(_git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"))
    log = common / "claude-sessions" / "sess-touch-touched-files"
    log.parent.mkdir()
    log.write_text("README.md\n")
    log.chmod(0)
    try:
        if os.access(log, os.R_OK):
            pytest.skip("running as a user who can read a mode-000 file")
        fake = _fake_tool_bin(tmp_path, "ruff", 1)
        proc = _run(repo, "sess-touch", path=f"{fake}{os.pathsep}{os.environ['PATH']}")
    finally:
        log.chmod(0o644)
    assert _decision(proc)["decision"] == "block"
    (rec,) = _lines(repo, "sess-touch")
    assert rec["gates"]["ruff"] == "fail"
    assert "touched-files" in rec["reason"]


def test_control_readable_touched_files_log_still_narrows_the_gate(repo, tmp_path):
    (repo / "bad.py").write_text("x = 1\n")
    _git(repo, "add", "bad.py")
    common = Path(_git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"))
    log = common / "claude-sessions" / "sess-narrow-touched-files"
    log.parent.mkdir()
    log.write_text("README.md\n")
    fake = _fake_tool_bin(tmp_path, "ruff", 1)
    proc = _run(repo, "sess-narrow", path=f"{fake}{os.pathsep}{os.environ['PATH']}")
    assert _decision(proc) == {"decision": "approve"}
    (rec,) = _lines(repo, "sess-narrow")
    assert rec["result"] == "approve"
    assert rec["gates"]["ruff"] == "not-run"


# #6230 R3 F9: only flock's pinned contention status is lock-timeout. Any
# other flock failure after the lock file opened is lock-error.


@pytest.mark.parametrize("flock_rc", [1, 64])
def test_flock_utility_error_is_a_lock_error_not_contention(repo, tmp_path, flock_rc):
    _hub_repo(repo)
    path, marker = _hub_bin(tmp_path, flock_rc=flock_rc, npm_rc=0)
    proc = _run(repo, f"sess-flockerr-{flock_rc}", path=path)
    assert not marker.exists(), "npm must not run when flock did not grant the lock"
    decision = _decision(proc)
    assert decision["decision"] == "block"
    assert f"flock exited {flock_rc}" in decision["reason"]
    (rec,) = _lines(repo, f"sess-flockerr-{flock_rc}")
    assert rec["gates"]["hub_build"] == "lock-error"


# #6230 R3 F10: each invocation classifies its OWN build log. A concurrent
# Stop writing a contention message to a shared log cannot turn this run's
# compile failure into a benign lock-race.


def test_a_concurrent_writer_cannot_reclassify_this_runs_build_failure(repo, tmp_path):
    _hub_repo(repo)
    d = tmp_path / "hub-bin-racing"
    d.mkdir()
    marker = tmp_path / "npm-ran-racing"
    # The build fails with a real compile error. While it runs, a "second Stop"
    # writes Next's contention message into every log path a shared-log design
    # could have used.
    (d / "flock").write_text("#!/bin/sh\nexit 0\n")
    (d / "npm").write_text(
        "#!/bin/sh\n"
        f"echo ran >> '{marker}'\n"
        "echo 'Type error: simulated compile failure'\n"
        'printf "Another next build process is already running\\n" '
        '> "$MIRA_STOP_GATE_TMP/mira-hub-stop-build.log"\n'
        "exit 1\n"
    )
    for f in ("flock", "npm"):
        (d / f).chmod(0o755)
    proc = _run(repo, "sess-race", path=f"{d}{os.pathsep}{os.environ['PATH']}")
    assert marker.exists()
    decision = _decision(proc)
    assert decision["decision"] == "block"
    own = _run_log(repo, "hub-build.log")
    assert "simulated compile failure" in own.read_text()
    assert str(own) in decision["reason"]
    (rec,) = _lines(repo, "sess-race")
    assert rec["gates"]["hub_build"] == "fail"


def test_each_invocation_gets_its_own_log_dir(repo, tmp_path):
    (repo / "bad.py").write_text("x = 1\n")
    _git(repo, "add", "bad.py")
    fake = _fake_tool_bin(tmp_path, "ruff", 1)
    path = f"{fake}{os.pathsep}{os.environ['PATH']}"
    first = _decision(_run(repo, "sess-run-1", path=path))["reason"]
    second = _decision(_run(repo, "sess-run-2", path=path))["reason"]
    runs = _run_dirs(repo)
    assert len(runs) == 2
    assert str(runs[0]) in first + second and str(runs[1]) in first + second
    assert first != second


def test_no_run_dir_still_gates_and_says_there_is_no_log(repo, tmp_path):
    (repo / "bad.py").write_text("x = 1\n")
    _git(repo, "add", "bad.py")
    not_a_dir = tmp_path / "gate-tmp-file"
    not_a_dir.write_text("x\n")
    fake = _fake_tool_bin(tmp_path, "ruff", 1)
    proc = _run(
        repo,
        "sess-nolog",
        path=f"{fake}{os.pathsep}{os.environ['PATH']}",
        extra={"MIRA_STOP_GATE_TMP": str(not_a_dir)},
    )
    decision = _decision(proc)
    assert decision["decision"] == "block"
    assert "no log" in decision["reason"]


# #6230 R3 F6: path-list processing uses no external tool that can fail and
# empty the gated set. Even with sort, comm and grep all broken, a changed
# file is still gated.


def _broken_text_tools(tmp_path: Path) -> str:
    d = tmp_path / "broken-text-tools"
    d.mkdir()
    for name in ("sort", "comm", "grep"):
        (d / name).write_text("#!/bin/sh\necho 'simulated tool failure' >&2\nexit 2\n")
        (d / name).chmod(0o755)
    return str(d)


def test_broken_sort_comm_grep_cannot_skip_a_changed_file(repo, tmp_path):
    (repo / "bad.py").write_text("x = 1\n")
    _git(repo, "add", "bad.py")
    fake = _fake_tool_bin(tmp_path, "ruff", 1)
    path = os.pathsep.join([_broken_text_tools(tmp_path), str(fake), os.environ["PATH"]])
    proc = _run(repo, "sess-broken-tools", path=path)
    assert _decision(proc)["decision"] == "block"
    (rec,) = _lines(repo, "sess-broken-tools")
    assert rec["gates"]["ruff"] == "fail"


def test_broken_text_tools_cannot_skip_narrowing_to_the_touched_log(repo, tmp_path):
    (repo / "bad.py").write_text("x = 1\n")
    _git(repo, "add", "bad.py")
    common = Path(_git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"))
    log = common / "claude-sessions" / "sess-broken-touch-touched-files"
    log.parent.mkdir()
    log.write_text("bad.py\n")
    fake = _fake_tool_bin(tmp_path, "ruff", 1)
    path = os.pathsep.join([_broken_text_tools(tmp_path), str(fake), os.environ["PATH"]])
    proc = _run(repo, "sess-broken-touch", path=path)
    assert _decision(proc)["decision"] == "block"
    (rec,) = _lines(repo, "sess-broken-touch")
    assert rec["gates"]["ruff"] == "fail"


def test_control_touched_log_narrowing_keeps_only_touched_files(repo, tmp_path):
    (repo / "bad.py").write_text("x = 1\n")
    (repo / "other.py").write_text("y = 2\n")
    _git(repo, "add", "bad.py", "other.py")
    common = Path(_git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"))
    log = common / "claude-sessions" / "sess-keep-touched-files"
    log.parent.mkdir()
    log.write_text("other.py\n")
    d = tmp_path / "args-ruff-bin"
    d.mkdir()
    seen = tmp_path / "ruff-args"
    (d / "ruff").write_text(f"#!/bin/sh\necho \"$@\" > '{seen}'\nexit 0\n")
    (d / "ruff").chmod(0o755)
    proc = _run(repo, "sess-keep", path=f"{d}{os.pathsep}{os.environ['PATH']}")
    assert _decision(proc) == {"decision": "approve"}
    args = seen.read_text().split()
    assert "other.py" in args and "bad.py" not in args


def test_control_contention_message_in_this_runs_own_log_is_a_lock_race(repo, tmp_path):
    # The benign case the lock-race rule exists for: this run's own build lost
    # Next's build lock. It is recorded as lock-race and does not block.
    _hub_repo(repo)
    d = tmp_path / "hub-bin-lockrace"
    d.mkdir()
    (d / "flock").write_text("#!/bin/sh\nexit 0\n")
    (d / "npm").write_text(
        "#!/bin/sh\necho 'Another next build process is already running'\nexit 1\n"
    )
    for f in ("flock", "npm"):
        (d / f).chmod(0o755)
    proc = _run(repo, "sess-lockrace", path=f"{d}{os.pathsep}{os.environ['PATH']}")
    assert _decision(proc) == {"decision": "approve"}
    (rec,) = _lines(repo, "sess-lockrace")
    assert rec["gates"]["hub_build"] == "lock-race"
