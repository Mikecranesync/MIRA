"""Tests for the deterministic rm -rf safety floor (tools/hooks/rm_guard.py).

Covers the destructive-deletion attack surface the static `permissions.deny`
glob cannot reach: literal, variable-expanded, relative, symlinked, and quoted
repo-root deletions — plus proof that legitimate scoped cleanup still passes.

`tools/` is not a Python package, so the module is loaded by file path.
"""

from __future__ import annotations

import importlib.util
import os

import pytest
from pathlib import Path

_MODULE_PATH = Path(__file__).resolve().parents[1] / "tools" / "hooks" / "rm_guard.py"
_spec = importlib.util.spec_from_file_location("rm_guard", _MODULE_PATH)
assert _spec and _spec.loader
rm_guard = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(rm_guard)


def _mkrepo(tmp_path: Path) -> Path:
    """A fake repo root under a fake HOME, with a .git dir and a scratch subdir."""
    home = tmp_path / "home"
    repo = home / "proj"
    (repo / ".git").mkdir(parents=True)
    (repo / ".audit-worktrees" / "wt").mkdir(parents=True)
    (repo / "node_modules").mkdir()
    return repo


def _ev(command: str, repo: Path, *, cwd=None, env=None):
    home = str(repo.parent)
    return rm_guard.evaluate(
        command,
        cwd=str(cwd or repo),
        env=env if env is not None else {"HOME": home},
        home=home,
        repo_root=str(repo),
    )


# --------------------------------------------------------------------------- #
# DENY — the catastrophic cases, across every path form.
# --------------------------------------------------------------------------- #


def test_literal_repo_root_absolute(tmp_path):
    repo = _mkrepo(tmp_path)
    assert _ev(f'rm -rf "{repo}"', repo) is not None


def test_literal_git_admin_dir(tmp_path):
    repo = _mkrepo(tmp_path)
    reason = _ev(f"rm -rf {repo}/.git", repo)
    assert reason is not None and ".git" in reason


def test_variable_expanded_repo_root(tmp_path):
    repo = _mkrepo(tmp_path)
    env = {"HOME": str(repo.parent), "REPO": str(repo)}
    assert _ev('rm -rf "$REPO"', repo, env=env) is not None


def test_inline_variable_assignment_repo_root(tmp_path):
    repo = _mkrepo(tmp_path)
    # REPO set inline on the same simple command — resolved without executing.
    assert _ev(f'REPO="{repo}" rm -rf "$REPO"', repo) is not None


def test_relative_dot_at_repo_root(tmp_path):
    repo = _mkrepo(tmp_path)
    assert _ev("rm -rf .", repo, cwd=repo) is not None


def test_relative_parent_climb_above_repo(tmp_path):
    repo = _mkrepo(tmp_path)
    # deleting the parent (which contains the repo) from inside the repo
    assert _ev("rm -rf ..", repo, cwd=repo) is not None


def test_symlinked_repo_root(tmp_path):
    repo = _mkrepo(tmp_path)
    link = tmp_path / "shortcut"
    try:
        os.symlink(repo, link)
    except (OSError, NotImplementedError) as exc:  # Windows without symlink privilege
        pytest.skip(f"symlink creation not permitted here: {exc}")
    # rm -rf <symlink-to-repo> — realpath collapses it onto the repo root.
    assert _ev(f'rm -rf "{link}"', repo, cwd=tmp_path) is not None


def test_home_directory(tmp_path):
    repo = _mkrepo(tmp_path)
    assert _ev("rm -rf ~", repo) is not None


def test_home_tilde_slash(tmp_path):
    repo = _mkrepo(tmp_path)
    # ~/ is an ancestor of the repo (repo lives under home) -> deny
    assert _ev("rm -rf ~/", repo) is not None


def test_root_filesystem(tmp_path):
    repo = _mkrepo(tmp_path)
    assert _ev("rm -rf /", repo) is not None


def test_root_glob(tmp_path):
    repo = _mkrepo(tmp_path)
    assert _ev("rm -rf /*", repo) is not None


def test_flag_orderings_all_caught(tmp_path):
    repo = _mkrepo(tmp_path)
    for cmd in (
        f'rm -fr "{repo}"',
        f'rm -Rf "{repo}"',
        f'rm -r -f "{repo}"',
        f'rm --recursive --force "{repo}"',
        f'rm -rf -- "{repo}"',
    ):
        assert _ev(cmd, repo) is not None, cmd


def test_dangerous_rm_in_compound_command(tmp_path):
    repo = _mkrepo(tmp_path)
    # second command in a && chain is the dangerous one
    assert _ev(f"cd /tmp && rm -rf {repo}/.git", repo) is not None


# --------------------------------------------------------------------------- #
# ALLOW — legitimate scoped cleanup must keep working (near-zero false positives).
# --------------------------------------------------------------------------- #


def test_allow_scoped_worktree_cleanup(tmp_path):
    repo = _mkrepo(tmp_path)
    assert _ev("rm -rf .audit-worktrees/wt", repo, cwd=repo) is None


def test_allow_node_modules(tmp_path):
    repo = _mkrepo(tmp_path)
    assert _ev("rm -rf node_modules", repo, cwd=repo) is None


def test_allow_subdir_glob(tmp_path):
    repo = _mkrepo(tmp_path)
    assert _ev("rm -rf .audit-worktrees/*", repo, cwd=repo) is None


def test_allow_tmp_path(tmp_path):
    repo = _mkrepo(tmp_path)
    assert _ev("rm -rf /tmp/some-scratch-dir", repo) is None


def test_allow_variable_to_scratch(tmp_path):
    repo = _mkrepo(tmp_path)
    env = {"HOME": str(repo.parent), "TMPDIR": "/tmp/build"}
    assert _ev('rm -rf "$TMPDIR/x"', repo, env=env) is None


def test_allow_non_recursive(tmp_path):
    repo = _mkrepo(tmp_path)
    # plain `rm -f` (no -r) is not the catastrophic signature this floor guards
    assert _ev(f"rm -f {repo}/.git", repo) is None


def test_allow_command_substitution_not_executed(tmp_path):
    repo = _mkrepo(tmp_path)
    # command substitution is never resolved/executed -> unresolvable -> allow
    # (the doctrine covers this judgment case; the hook must not run `$(...)`).
    assert _ev('rm -rf "$(cat somefile)"', repo) is None


def test_allow_no_rm_at_all(tmp_path):
    repo = _mkrepo(tmp_path)
    assert _ev(f"git status && ls {repo}", repo) is None


# --------------------------------------------------------------------------- #
# Robustness — never wedge the session.
# --------------------------------------------------------------------------- #


def test_unparseable_fails_open(tmp_path):
    repo = _mkrepo(tmp_path)
    # unbalanced quote -> tokenizer returns None -> fail open (allow)
    assert _ev('rm -rf "unterminated', repo) is None


def test_windows_drive_root_is_catastrophic():
    """A bare drive root names a whole filesystem, exactly like "/".

    Platform-independent so Linux CI pins it too: `_danger` is called directly
    with an already-resolved path rather than relying on this host resolving
    "/" to a drive. On Windows `os.path.realpath("/")` is a drive root, so
    before the separator/case normalisation fix `rm -rf /` and `rm -rf /*`
    were ALLOWED -- fail-open on the one guard whose job is to fail closed.
    """
    for path in ("C:/", "c:/", "C:", "D:/"):
        assert rm_guard._danger(path, "", "") is not None, path


def test_ancestor_check_is_separator_and_case_insensitive():
    """Containment must not depend on the path separator or on case.

    `_is_ancestor_or_equal` compared with a hardcoded "/", so on Windows --
    where `realpath` returns backslashes -- an ancestor never matched and the
    guard silently allowed deleting a parent of the repo or of home.
    """
    win_parent = r"C:\Users\bob"
    win_child = r"C:\Users\bob\proj"
    assert rm_guard._is_ancestor_or_equal(win_parent, win_child)
    # Mixed separators must still match.
    assert rm_guard._is_ancestor_or_equal("C:/Users/bob", win_child)
    # A sibling sharing a prefix is NOT an ancestor (the classic off-by-one).
    assert not rm_guard._is_ancestor_or_equal(r"C:\Users\bo", win_child)


# --------------------------------------------------------------------------- #
# MSYS/Git Bash drive paths (#3827) — the spelling `pwd` actually returns.
# --------------------------------------------------------------------------- #


def _msys(path) -> str:
    """`C:/Users/x` -> `/c/Users/x`, the form Git Bash `pwd` prints."""
    text = str(path).replace(chr(92), "/")
    if len(text) > 1 and text[1] == ":":
        return "/" + text[0].lower() + text[2:]
    return text


@pytest.mark.skipif(os.name != "nt", reason="MSYS drive paths are a Windows/Git Bash spelling")
def test_msys_repo_root_is_blocked(tmp_path):
    """The live bypass: `/c/Users/.../proj` names the repo root to Git Bash.

    Before the decode, `realpath` produced `C:/c/Users/...` — a path that does
    not exist — so the guard compared a phantom against the repo root, found no
    match, and ALLOWED, while `rm` deleted the real directory.
    """
    repo = _mkrepo(tmp_path)
    assert _ev('rm -rf "{}"'.format(_msys(repo)), repo) is not None


@pytest.mark.skipif(os.name != "nt", reason="MSYS drive paths are a Windows/Git Bash spelling")
def test_msys_repo_root_unquoted_is_blocked(tmp_path):
    repo = _mkrepo(tmp_path)
    assert _ev("rm -rf {}".format(_msys(repo)), repo) is not None


@pytest.mark.skipif(os.name != "nt", reason="MSYS drive paths are a Windows/Git Bash spelling")
def test_msys_uppercase_drive_is_blocked(tmp_path):
    """Windows drive letters are case-insensitive; `/C/...` must match too."""
    repo = _mkrepo(tmp_path)
    upper = _msys(repo)
    upper = "/" + upper[1].upper() + upper[2:]
    assert _ev('rm -rf "{}"'.format(upper), repo) is not None


@pytest.mark.skipif(os.name != "nt", reason="MSYS drive paths are a Windows/Git Bash spelling")
def test_cygdrive_repo_root_is_blocked(tmp_path):
    """Cygwin spells the same target `/cygdrive/c/...`."""
    repo = _mkrepo(tmp_path)
    assert _ev('rm -rf "/cygdrive{}"'.format(_msys(repo)), repo) is not None


@pytest.mark.skipif(os.name != "nt", reason="MSYS drive paths are a Windows/Git Bash spelling")
def test_msys_home_is_blocked(tmp_path):
    repo = _mkrepo(tmp_path)
    assert _ev('rm -rf "{}"'.format(_msys(repo.parent)), repo) is not None


@pytest.mark.skipif(os.name != "nt", reason="MSYS drive paths are a Windows/Git Bash spelling")
def test_msys_bare_drive_is_blocked(tmp_path):
    """`/c` is the whole drive — the MSYS spelling of a filesystem root."""
    repo = _mkrepo(tmp_path)
    assert _ev("rm -rf /c", repo) is not None


@pytest.mark.skipif(os.name != "nt", reason="MSYS drive paths are a Windows/Git Bash spelling")
def test_msys_scoped_cleanup_still_allowed(tmp_path):
    """The safe control, in MSYS form.

    A normalization fix that starts denying legitimate scoped cleanup has
    traded one failure mode for another; the guard's design goal is near-zero
    false positives.
    """
    repo = _mkrepo(tmp_path)
    assert _ev('rm -rf "{}/node_modules"'.format(_msys(repo)), repo) is None


def test_ordinary_posix_paths_are_not_treated_as_drives(tmp_path):
    """`/tmp/scratch` must never be rewritten to a drive.

    Platform-independent so Linux CI pins it too: only a SINGLE-character first
    segment is a drive spelling, so multi-character roots are left alone.
    """
    assert rm_guard._decode_msys_drive("/tmp/scratch") == "/tmp/scratch"
    assert rm_guard._decode_msys_drive("/usr/lib") == "/usr/lib"
    assert rm_guard._decode_msys_drive("/home/bob/proj") == "/home/bob/proj"


def test_decode_is_windows_only():
    """On Linux `/c/foo` is a legitimate absolute path and must stay one."""
    decoded = rm_guard._decode_msys_drive("/c/Users/bob/proj")
    if os.name == "nt":
        assert decoded == "C:/Users/bob/proj"
    else:
        assert decoded == "/c/Users/bob/proj"


@pytest.mark.skipif(os.name != "nt", reason="MSYS drive paths are a Windows/Git Bash spelling")
def test_relative_target_resolves_against_an_msys_cwd(tmp_path):
    """A relative target joined onto an MSYS-form cwd still lands on the repo.

    The hook's own cwd comes from `os.getcwd()` (a Windows path), so this
    branch is defensive — but an untested branch inside a safety guard is the
    exact thing `.claude/rules/prove-the-test-fails.md` (added by this PR) says
    not to ship, so it is pinned rather than assumed.
    """
    repo = _mkrepo(tmp_path)
    assert _ev("rm -rf .", repo, cwd=_msys(repo)) is not None


# --------------------------------------------------------------------------- #
# The shell wrapper must FAIL CLOSED when the analyzer cannot decide (#6185 §1).
#
# Before #6185, rm-guard.sh ran the helper and then `exit 0` regardless of its
# status, so a crashed, missing, or un-runnable rm_guard.py printed no deny JSON
# and the command was allowed. These tests run the real wrapper against a copy
# of the hooks directory whose helper is replaced, removed, or unreachable.
# --------------------------------------------------------------------------- #

import json  # noqa: E402
import shutil  # noqa: E402
import subprocess  # noqa: E402

_HOOKS_DIR = _MODULE_PATH.parent
_BASH = shutil.which("bash") or "/bin/bash"


def _hook_copy(tmp_path: Path, helper: str | None) -> Path:
    """Copy rm-guard.sh into a fresh dir. helper: 'real', 'crash', or None (absent)."""
    hooks = tmp_path / "hooks"
    hooks.mkdir()
    shutil.copy(_HOOKS_DIR / "rm-guard.sh", hooks / "rm-guard.sh")
    if helper == "real":
        shutil.copy(_MODULE_PATH, hooks / "rm_guard.py")
    elif helper == "crash":
        (hooks / "rm_guard.py").write_text("raise RuntimeError('simulated analyzer crash')\n")
    return hooks / "rm-guard.sh"


def _payload(command: str) -> str:
    # permission_mode is a real payload key and contains the letters "rm";
    # it is included so a crude substring check cannot pass these tests.
    return json.dumps(
        {
            "tool_name": "Bash",
            "permission_mode": "default",
            "tool_input": {"command": command},
        }
    )


def _run_hook(script: Path, command: str, tmp_path: Path, path_env: str | None = None):
    env = {k: v for k, v in os.environ.items() if k not in ("MIRA_ALLOW_RM", "CLAUDE_TOOL_INPUT")}
    env["HOME"] = str(tmp_path / "home")
    if path_env is not None:
        env["PATH"] = path_env
    return subprocess.run(
        [_BASH, str(script)],
        input=_payload(command),
        capture_output=True,
        text=True,
        cwd=str(tmp_path),
        env=env,
        timeout=60,
    )


def _decision(proc) -> dict | None:
    out = proc.stdout.strip()
    if not out:
        return None
    return json.loads(out)["hookSpecificOutput"]


def _no_python_path(tmp_path: Path, *, jq: bool = True) -> str:
    """A PATH holding only the coreutils the wrapper needs, and no python3.

    jq=True keeps jq (the wrapper's second decoder); jq=False removes it too.
    """
    bindir = tmp_path / ("nopython-jq-bin" if jq else "nopython-nojq-bin")
    bindir.mkdir()
    tools = ["cat", "dirname", "basename", "grep"] + (["jq"] if jq else [])
    for tool in tools:
        found = shutil.which(tool)
        assert found, f"test precondition: {tool} must exist on the host"
        (bindir / tool).symlink_to(found)
    assert shutil.which("python3", path=str(bindir)) is None
    assert (shutil.which("jq", path=str(bindir)) is None) is (not jq)
    return str(bindir)


def _run_raw(script: Path, payload: str, tmp_path: Path, path_env: str | None = None):
    """Like _run_hook, but sends `payload` verbatim (not built by _payload)."""
    env = {k: v for k, v in os.environ.items() if k not in ("MIRA_ALLOW_RM", "CLAUDE_TOOL_INPUT")}
    env["HOME"] = str(tmp_path / "home")
    if path_env is not None:
        env["PATH"] = path_env
    return subprocess.run(
        [_BASH, str(script)],
        input=payload,
        capture_output=True,
        text=True,
        cwd=str(tmp_path),
        env=env,
        timeout=60,
    )


_MULTILINE_PROTECTED = "echo start\nrm -rf /\necho done"


def test_wrapper_denies_when_helper_crashes(tmp_path):
    script = _hook_copy(tmp_path, "crash")
    proc = _run_hook(script, "rm -rf /", tmp_path)
    assert proc.returncode == 0
    decision = _decision(proc)
    assert decision is not None, f"crashed helper must deny, got allow. stderr={proc.stderr!r}"
    assert decision["permissionDecision"] == "deny"
    assert "could not decide" in decision["permissionDecisionReason"]


def test_wrapper_denies_scoped_rm_when_helper_crashes(tmp_path):
    # Fail closed means "cannot decide -> block", even for a target that a working
    # analyzer would allow.
    script = _hook_copy(tmp_path, "crash")
    decision = _decision(_run_hook(script, "rm -rf node_modules", tmp_path))
    assert decision is not None and decision["permissionDecision"] == "deny"


def test_wrapper_denies_when_helper_missing(tmp_path):
    script = _hook_copy(tmp_path, None)
    assert not (script.parent / "rm_guard.py").exists()
    decision = _decision(_run_hook(script, "rm -rf /", tmp_path))
    assert decision is not None and decision["permissionDecision"] == "deny"
    assert "could not decide" in decision["permissionDecisionReason"]


def test_wrapper_denies_rm_when_python_is_unavailable(tmp_path):
    script = _hook_copy(tmp_path, "real")
    proc = _run_hook(script, "rm -rf /", tmp_path, path_env=_no_python_path(tmp_path))
    decision = _decision(proc)
    assert decision is not None, f"no python3 must deny an rm, got allow. stderr={proc.stderr!r}"
    assert decision["permissionDecision"] == "deny"
    assert "could not decide" in decision["permissionDecisionReason"]


# Controls: a working helper still allows and denies exactly as before, and a
# broken guard never wedges commands that contain no `rm` at all.


def test_control_working_helper_denies_root_with_its_own_reason(tmp_path):
    script = _hook_copy(tmp_path, "real")
    decision = _decision(_run_hook(script, "rm -rf /", tmp_path))
    assert decision is not None and decision["permissionDecision"] == "deny"
    assert "could not decide" not in decision["permissionDecisionReason"]
    assert "Blocked by tools/hooks/rm-guard.sh" in decision["permissionDecisionReason"]


def test_control_working_helper_allows_scoped_cleanup(tmp_path):
    script = _hook_copy(tmp_path, "real")
    proc = _run_hook(script, "rm -rf node_modules", tmp_path)
    assert proc.returncode == 0
    assert proc.stdout.strip() == ""


def test_control_crashed_helper_never_blocks_a_command_without_rm(tmp_path):
    script = _hook_copy(tmp_path, "crash")
    proc = _run_hook(script, "ls -la", tmp_path)
    assert proc.returncode == 0
    assert proc.stdout.strip() == ""


def test_control_missing_python_never_blocks_a_command_without_rm(tmp_path):
    # jq decodes the command, it contains no rm, so it is cleared (not denied).
    script = _hook_copy(tmp_path, "real")
    proc = _run_hook(script, "ls -la", tmp_path, path_env=_no_python_path(tmp_path))
    assert proc.returncode == 0
    assert proc.stdout.strip() == ""


# #6230 R1 F1: with python3 unavailable, the fallback must decode the command
# reliably and deny whenever it cannot clear the request. Multiline commands,
# JSON escapes and payloads larger than a pipe buffer all used to slip through.


def test_no_python_with_jq_denies_multiline_protected_rm(tmp_path):
    script = _hook_copy(tmp_path, "real")
    decision = _decision(
        _run_hook(script, _MULTILINE_PROTECTED, tmp_path, path_env=_no_python_path(tmp_path))
    )
    assert decision is not None and decision["permissionDecision"] == "deny"


def test_no_python_no_jq_denies_multiline_protected_rm(tmp_path):
    script = _hook_copy(tmp_path, "real")
    path = _no_python_path(tmp_path, jq=False)
    decision = _decision(_run_hook(script, _MULTILINE_PROTECTED, tmp_path, path_env=path))
    assert decision is not None and decision["permissionDecision"] == "deny"
    assert "could not decide" in decision["permissionDecisionReason"]


def test_no_python_no_jq_denies_json_escaped_rm(tmp_path):
    # "rm" is how JSON may spell "rm"; the raw text holds no "rm" word.
    script = _hook_copy(tmp_path, "real")
    payload = '{"tool_name":"Bash","tool_input":{"command":"echo a\\n\\u0072m -rf /"}}'
    assert json.loads(payload)["tool_input"]["command"] == "echo a\nrm -rf /"
    proc = _run_raw(script, payload, tmp_path, path_env=_no_python_path(tmp_path, jq=False))
    decision = _decision(proc)
    assert decision is not None and decision["permissionDecision"] == "deny"


def test_no_python_no_jq_denies_payload_larger_than_a_pipe_buffer(tmp_path):
    script = _hook_copy(tmp_path, "real")
    command = "echo " + "x" * 200_000 + "\nrm -rf /"
    assert len(_payload(command)) > 65_536
    path = _no_python_path(tmp_path, jq=False)
    decision = _decision(_run_hook(script, command, tmp_path, path_env=path))
    assert decision is not None and decision["permissionDecision"] == "deny"


def test_no_python_with_jq_denies_payload_larger_than_a_pipe_buffer(tmp_path):
    script = _hook_copy(tmp_path, "real")
    command = "echo " + "x" * 200_000 + "\nrm -rf /"
    decision = _decision(_run_hook(script, command, tmp_path, path_env=_no_python_path(tmp_path)))
    assert decision is not None and decision["permissionDecision"] == "deny"


def test_unparseable_payload_with_rm_is_denied(tmp_path):
    # Not JSON at all: neither decoder can read it, and it mentions rm.
    script = _hook_copy(tmp_path, "real")
    proc = _run_raw(script, "not json; rm -rf /", tmp_path)
    decision = _decision(proc)
    assert decision is not None and decision["permissionDecision"] == "deny"


# #6230 R3: ONE input decision. A non-empty payload that no decoder can read
# is denied outright, whatever its text and whatever the legacy env holds.


def test_no_decoder_denies_even_a_payload_without_rm(tmp_path):
    script = _hook_copy(tmp_path, "real")
    payload = '{"tool_input":{"command":"ls -la"}}'
    proc = _run_raw(script, payload, tmp_path, path_env=_no_python_path(tmp_path, jq=False))
    decision = _decision(proc)
    assert decision is not None and decision["permissionDecision"] == "deny"


def test_unparseable_payload_without_rm_is_denied(tmp_path):
    script = _hook_copy(tmp_path, "real")
    proc = _run_raw(script, "not json; ls -la", tmp_path)
    decision = _decision(proc)
    assert decision is not None and decision["permissionDecision"] == "deny"


def test_undecodable_payload_ignores_a_harmless_legacy_env(tmp_path):
    # The R3 bypass: a stale, harmless CLAUDE_TOOL_INPUT must not stand in for
    # a canonical payload that could not be decoded.
    script = _hook_copy(tmp_path, "real")
    path = _no_python_path(tmp_path, jq=False)
    proc = _run_with_env(
        script, "rm -rf /", tmp_path, path_env=path, extra={"CLAUDE_TOOL_INPUT": "ls -la"}
    )
    decision = _decision(proc)
    assert decision is not None and decision["permissionDecision"] == "deny"


def test_unparseable_payload_ignores_a_harmless_legacy_env(tmp_path):
    script = _hook_copy(tmp_path, "real")
    proc = _run_raw_env(script, "not json; rm -rf /", tmp_path, {"CLAUDE_TOOL_INPUT": "ls -la"})
    decision = _decision(proc)
    assert decision is not None and decision["permissionDecision"] == "deny"


def test_control_override_allows_an_undecodable_payload(tmp_path):
    script = _hook_copy(tmp_path, "real")
    proc = _run_raw_env(script, "not json; rm -rf /", tmp_path, {"MIRA_ALLOW_RM": "1"})
    assert proc.returncode == 0
    assert proc.stdout.strip() == ""


def test_control_empty_stdin_uses_the_legacy_env_and_inspects_it(tmp_path):
    script = _hook_copy(tmp_path, "real")
    proc = _run_raw_env(script, "", tmp_path, {"CLAUDE_TOOL_INPUT": "rm -rf /"})
    decision = _decision(proc)
    assert decision is not None and decision["permissionDecision"] == "deny"


def test_control_empty_stdin_with_harmless_legacy_env_is_allowed(tmp_path):
    script = _hook_copy(tmp_path, "real")
    proc = _run_raw_env(script, "", tmp_path, {"CLAUDE_TOOL_INPUT": "ls -la"})
    assert proc.returncode == 0
    assert proc.stdout.strip() == ""


def test_control_empty_stdin_and_no_legacy_env_passes_loudly(tmp_path):
    script = _hook_copy(tmp_path, "real")
    proc = _run_raw_env(script, "", tmp_path, {})
    assert proc.returncode == 0
    assert proc.stdout.strip() == ""
    assert "NOT inspected" in proc.stderr


def _run_raw_env(script: Path, payload: str, tmp_path: Path, extra: dict):
    env = {k: v for k, v in os.environ.items() if k not in ("MIRA_ALLOW_RM", "CLAUDE_TOOL_INPUT")}
    env["HOME"] = str(tmp_path / "home")
    env.update(extra)
    return subprocess.run(
        [_BASH, str(script)],
        input=payload,
        capture_output=True,
        text=True,
        cwd=str(tmp_path),
        env=env,
        timeout=60,
    )


# #6230 R2 F1: if the stdin read itself fails, the command was never seen, so
# the guard denies, whatever the payload would have said. Only the operator
# override MIRA_ALLOW_RM=1 lets it through.


def _failing_reader_path(tmp_path: Path, *, after_bytes: bool) -> str:
    """PATH with a `cat` that exits 1, either before or after echoing stdin."""
    d = tmp_path / ("cat-fails-after-bin" if after_bytes else "cat-fails-before-bin")
    d.mkdir()
    real_cat = shutil.which("cat")
    assert real_cat, "test precondition: cat must exist on the host"
    body = f"'{real_cat}'\nexit 1\n" if after_bytes else "exit 1\n"
    (d / "cat").write_text("#!/bin/sh\n" + body)
    (d / "cat").chmod(0o755)
    return f"{d}{os.pathsep}{os.environ['PATH']}"


def _run_with_env(script: Path, command: str, tmp_path: Path, path_env: str, extra: dict):
    env = {k: v for k, v in os.environ.items() if k not in ("MIRA_ALLOW_RM", "CLAUDE_TOOL_INPUT")}
    env["HOME"] = str(tmp_path / "home")
    env["PATH"] = path_env
    env.update(extra)
    return subprocess.run(
        [_BASH, str(script)],
        input=_payload(command),
        capture_output=True,
        text=True,
        cwd=str(tmp_path),
        env=env,
        timeout=60,
    )


def test_failed_read_with_no_bytes_denies_a_harmless_command(tmp_path):
    script = _hook_copy(tmp_path, "real")
    proc = _run_hook(
        script, "ls -la", tmp_path, path_env=_failing_reader_path(tmp_path, after_bytes=False)
    )
    decision = _decision(proc)
    assert decision is not None and decision["permissionDecision"] == "deny"
    assert "could not decide" in decision["permissionDecisionReason"]
    assert "read" in proc.stderr


def test_failed_read_after_full_bytes_still_denies(tmp_path):
    # The reader delivered a complete, harmless payload and then failed: a
    # failed read is never trusted, even when the bytes look fine.
    script = _hook_copy(tmp_path, "real")
    proc = _run_hook(
        script, "ls -la", tmp_path, path_env=_failing_reader_path(tmp_path, after_bytes=True)
    )
    decision = _decision(proc)
    assert decision is not None and decision["permissionDecision"] == "deny"


def test_failed_read_denies_a_protected_rm(tmp_path):
    script = _hook_copy(tmp_path, "real")
    proc = _run_hook(
        script, "rm -rf /", tmp_path, path_env=_failing_reader_path(tmp_path, after_bytes=False)
    )
    decision = _decision(proc)
    assert decision is not None and decision["permissionDecision"] == "deny"


def test_control_failed_read_is_allowed_only_with_the_operator_override(tmp_path):
    script = _hook_copy(tmp_path, "real")
    path = _failing_reader_path(tmp_path, after_bytes=False)
    proc = _run_with_env(script, "ls -la", tmp_path, path, {"MIRA_ALLOW_RM": "1"})
    assert proc.returncode == 0
    assert proc.stdout.strip() == ""


def test_control_working_reader_allows_a_harmless_command(tmp_path):
    script = _hook_copy(tmp_path, "real")
    proc = _run_hook(script, "ls -la", tmp_path)
    assert proc.returncode == 0
    assert proc.stdout.strip() == ""
    assert "NOT inspected" not in proc.stderr


# --------------------------------------------------------------------------- #
# #6252 (#6230 R4 F11): a failed repository-root lookup must not drop the
# repository-root protection. Before the fix, any git failure (error exit,
# timeout, git missing) returned "" — the same value as "not in a repo" — so
# `rm -rf <repo root>` was allowed with a clean, successful verdict.
# --------------------------------------------------------------------------- #


def _checkout(tmp_path: Path) -> Path:
    """A real git checkout (marker + init), so a working git finds its root."""
    co = tmp_path / "checkout"
    co.mkdir()
    subprocess.run(["git", "init", "-q", str(co)], check=True, timeout=30)
    (co / "node_modules").mkdir()
    return co


def _bin_with(tmp_path: Path, name: str, *, git: str | None) -> str:
    """A PATH dir with the wrapper's tools plus python3, and git as: a failing
    fake ("fail" exits 1, "notrepo" exits 128 like git outside a repo), or
    absent (None)."""
    bindir = tmp_path / name
    bindir.mkdir()
    for tool in ("cat", "dirname", "basename", "python3"):
        found = shutil.which(tool)
        assert found, f"test precondition: {tool} must exist on the host"
        (bindir / tool).symlink_to(found)
    if git == "fail":
        (bindir / "git").write_text("#!/bin/sh\necho 'simulated git failure' >&2\nexit 1\n")
        (bindir / "git").chmod(0o755)
    elif git == "notrepo":
        (bindir / "git").write_text(
            "#!/bin/sh\necho 'fatal: not a git repository (or any of the parent directories): .git' >&2\nexit 128\n"
        )
        (bindir / "git").chmod(0o755)
    if git is None:
        assert shutil.which("git", path=str(bindir)) is None
    return str(bindir)


def _run_in(
    script: Path,
    command: str,
    tmp_path: Path,
    cwd: Path,
    path_env: str | None = None,
    extra_env: dict | None = None,
):
    env = {
        k: v
        for k, v in os.environ.items()
        if k
        not in (
            "MIRA_ALLOW_RM",
            "CLAUDE_TOOL_INPUT",
            "GIT_DIR",
            "GIT_WORK_TREE",
            "CLAUDE_PROJECT_DIR",
        )
    }
    env["HOME"] = str(tmp_path / "home")
    if path_env is not None:
        env["PATH"] = path_env
    if extra_env:
        env.update(extra_env)
    return subprocess.run(
        [_BASH, str(script)],
        input=_payload(command),
        capture_output=True,
        text=True,
        cwd=str(cwd),
        env=env,
        timeout=60,
    )


@pytest.mark.parametrize("git", ["fail", "notrepo", None])
def test_failed_root_lookup_in_a_checkout_denies_deleting_the_repo_root(tmp_path, git):
    co = _checkout(tmp_path)
    script = _hook_copy(tmp_path, "real")
    proc = _run_in(script, "rm -rf .", tmp_path, co, _bin_with(tmp_path, "bin", git=git))
    d = _decision(proc)
    assert d is not None and d["permissionDecision"] == "deny", proc.stderr
    assert "repository root" in proc.stderr


def test_failed_root_lookup_in_a_checkout_denies_a_scoped_cleanup_too(tmp_path):
    # Without the root, the guard cannot tell a scoped target from the root,
    # so any recursive+force delete is undecidable there. It says so.
    co = _checkout(tmp_path)
    script = _hook_copy(tmp_path, "real")
    proc = _run_in(
        script, "rm -rf node_modules", tmp_path, co, _bin_with(tmp_path, "bin", git="fail")
    )
    d = _decision(proc)
    assert d is not None and d["permissionDecision"] == "deny"


def test_control_failed_root_lookup_outside_any_repo_still_allows_scoped_cleanup(tmp_path):
    plain = tmp_path / "plain"
    (plain / "build").mkdir(parents=True)
    probe = plain
    while probe != probe.parent:  # precondition: no repository marker above it
        assert not (probe / ".git").exists(), f"test precondition: {probe} has a .git"
        probe = probe.parent
    script = _hook_copy(tmp_path, "real")
    proc = _run_in(script, "rm -rf build", tmp_path, plain, _bin_with(tmp_path, "bin", git="fail"))
    assert proc.returncode == 0 and _decision(proc) is None, proc.stderr


def test_control_failed_root_lookup_outside_any_repo_still_denies_root_with_its_reason(tmp_path):
    plain = tmp_path / "plain"
    plain.mkdir()
    script = _hook_copy(tmp_path, "real")
    proc = _run_in(script, "rm -rf /", tmp_path, plain, _bin_with(tmp_path, "bin", git="fail"))
    d = _decision(proc)
    assert d is not None and "root filesystem" in d["permissionDecisionReason"]


def test_control_failed_root_lookup_never_blocks_a_command_without_recursive_force_rm(tmp_path):
    co = _checkout(tmp_path)
    script = _hook_copy(tmp_path, "real")
    path = _bin_with(tmp_path, "bin", git="fail")
    for cmd in ("rm notes.txt", "git rm -r --cached x", "ls -la"):
        proc = _run_in(script, cmd, tmp_path, co, path)
        assert proc.returncode == 0 and _decision(proc) is None, (cmd, proc.stderr)


def test_control_working_git_in_a_checkout_denies_root_and_allows_scoped(tmp_path):
    co = _checkout(tmp_path)
    script = _hook_copy(tmp_path, "real")
    path = _bin_with(tmp_path, "bin-realgit", git="real")
    (Path(path) / "git").symlink_to(shutil.which("git"))
    root = _decision(_run_in(script, "rm -rf .", tmp_path, co, path))
    assert root is not None and "repository root" in root["permissionDecisionReason"]
    assert _decision(_run_in(script, "rm -rf node_modules", tmp_path, co, path)) is None


def test_git_toplevel_timeout_inside_a_checkout_is_unknown(tmp_path, monkeypatch):
    co = _checkout(tmp_path)

    def boom(*a, **k):
        raise subprocess.TimeoutExpired(cmd="git", timeout=5)

    monkeypatch.setattr(rm_guard.subprocess, "run", boom)
    monkeypatch.delenv("GIT_DIR", raising=False)
    monkeypatch.delenv("GIT_WORK_TREE", raising=False)
    assert rm_guard._git_toplevel(str(co)) is None
    plain = tmp_path / "plain"
    plain.mkdir()
    assert rm_guard._git_toplevel(str(plain)) == ""


def test_git_toplevel_failure_with_git_dir_set_is_unknown(tmp_path, monkeypatch):
    plain = tmp_path / "plain"
    plain.mkdir()

    def fail(*a, **k):
        return subprocess.CompletedProcess(a, 1, b"", b"simulated")

    monkeypatch.setattr(rm_guard.subprocess, "run", fail)
    monkeypatch.setenv("GIT_DIR", str(tmp_path / "elsewhere.git"))
    assert rm_guard._git_toplevel(str(plain)) is None


def test_git_toplevel_unreadable_ancestor_is_unknown_not_no_repo(tmp_path, monkeypatch):
    real_lstat = os.lstat

    def denied(p, *a, **k):
        if str(p).endswith(".git"):
            raise PermissionError(13, "simulated", str(p))
        return real_lstat(p, *a, **k)

    def fail(*a, **k):
        return subprocess.CompletedProcess(a, 1, b"", b"simulated")

    plain = tmp_path / "plain"
    plain.mkdir()
    monkeypatch.setattr(rm_guard.subprocess, "run", fail)
    monkeypatch.setattr(rm_guard.os, "lstat", denied)
    monkeypatch.delenv("GIT_DIR", raising=False)
    monkeypatch.delenv("GIT_WORK_TREE", raising=False)
    assert rm_guard._git_toplevel(str(plain)) is None


def test_control_git_toplevel_returns_the_real_root(tmp_path):
    co = _checkout(tmp_path)
    (co / "sub").mkdir()
    assert os.path.realpath(rm_guard._git_toplevel(str(co / "sub"))) == os.path.realpath(str(co))


def test_git_toplevel_success_with_empty_output_inside_a_checkout_is_unknown(tmp_path, monkeypatch):
    co = _checkout(tmp_path)

    def empty(*a, **k):
        return subprocess.CompletedProcess(a, 0, b"\n", b"")

    monkeypatch.setattr(rm_guard.subprocess, "run", empty)
    monkeypatch.delenv("GIT_DIR", raising=False)
    monkeypatch.delenv("GIT_WORK_TREE", raising=False)
    assert rm_guard._git_toplevel(str(co)) is None


# --------------------------------------------------------------------------- #
# #6256 round 1 review.
# --------------------------------------------------------------------------- #


def _git_fail_env(tmp_path: Path) -> str:
    return _bin_with(tmp_path, "bin", git="fail")


@pytest.mark.parametrize("operand", ['"$(pwd)"', "`pwd`", '"$(touch EXECUTED)"'])
def test_unknown_root_unresolved_operand_is_denied_and_never_executed(tmp_path, operand):
    # F1: with the root unknown, an operand only known at run time could be the root.
    co = _checkout(tmp_path)
    script = _hook_copy(tmp_path, "real")
    proc = _run_in(script, f"rm -rf {operand}", tmp_path, co, _git_fail_env(tmp_path))
    d = _decision(proc)
    assert d is not None and d["permissionDecision"] == "deny", proc.stderr
    assert not (co / "EXECUTED").exists() and not (tmp_path / "EXECUTED").exists()


def test_control_known_root_unresolved_operand_keeps_the_existing_behavior(tmp_path):
    co = _checkout(tmp_path)
    script = _hook_copy(tmp_path, "real")
    path = _bin_with(tmp_path, "bin-realgit", git="real")
    (Path(path) / "git").symlink_to(shutil.which("git"))
    proc = _run_in(script, 'rm -rf "$(touch EXECUTED)"', tmp_path, co, path)
    assert proc.returncode == 0 and _decision(proc) is None, proc.stderr
    assert not (co / "EXECUTED").exists()


def _space_checkout(tmp_path: Path) -> Path:
    co = tmp_path / "checkout "
    co.mkdir()
    subprocess.run(["git", "init", "-q", str(co)], check=True, timeout=30)
    (co / "node_modules").mkdir()
    return co


@pytest.mark.skipif(os.name == "nt", reason="ordinary Windows paths cannot keep a trailing space")
def test_checkout_path_ending_in_a_space_keeps_its_root_protection(tmp_path):
    # F2: only the record terminator may be removed from git's output.
    co = _space_checkout(tmp_path)
    script = _hook_copy(tmp_path, "real")
    path = _bin_with(tmp_path, "bin-realgit", git="real")
    (Path(path) / "git").symlink_to(shutil.which("git"))
    real = os.path.realpath(str(co))
    assert real.endswith(" "), "test precondition: the checkout name ends in a space"
    d = _decision(_run_in(script, f"rm -rf '{real}'", tmp_path, co, path))
    assert d is not None and "repository root" in d["permissionDecisionReason"]
    assert _decision(_run_in(script, f"rm -rf '{real}/node_modules'", tmp_path, co, path)) is None


def test_git_toplevel_keeps_trailing_whitespace_of_the_path(tmp_path, monkeypatch):
    def out(*a, **k):
        return subprocess.CompletedProcess(a, 0, b"/x/checkout \n", b"")

    # Parsing only: the containment and marker checks are covered by their own tests.
    monkeypatch.setattr(rm_guard, "_root_contains_cwd", lambda root, cwd: True)
    monkeypatch.setattr(rm_guard, "_nearer_marker", lambda root, cwd: False)
    monkeypatch.setattr(rm_guard.subprocess, "run", out)
    assert rm_guard._git_toplevel(str(tmp_path)) == "/x/checkout "


def _main_with(monkeypatch, capsys, cwd: Path, command: str, run) -> tuple[int, str, int]:
    import io

    calls = []

    def recording(*a, **k):
        calls.append(a)
        return run(*a, **k)

    monkeypatch.setattr(rm_guard.subprocess, "run", recording)
    monkeypatch.setattr(rm_guard.sys, "stdin", io.StringIO(command))
    monkeypatch.chdir(cwd)
    monkeypatch.delenv("GIT_DIR", raising=False)
    monkeypatch.delenv("GIT_WORK_TREE", raising=False)
    monkeypatch.delenv("CLAUDE_PROJECT_DIR", raising=False)
    rc = rm_guard.main()
    return rc, capsys.readouterr().out, len(calls)


def _undecodable(*a, **k):
    raise UnicodeDecodeError("utf-8", b"\xff", 0, 1, "simulated undecodable git output")


def test_undecodable_git_output_does_not_block_a_command_without_recursive_force_rm(
    tmp_path, monkeypatch, capsys
):
    # F3: a command that never needs the root must not depend on the lookup.
    co = _checkout(tmp_path)
    rc, out, calls = _main_with(monkeypatch, capsys, co, "git rm --cached sample.txt", _undecodable)
    assert (rc, out) == (0, "")
    assert calls == 0, "the root lookup must not run for a command that does not need it"


def test_undecodable_git_output_keeps_a_recursive_force_delete_protected(
    tmp_path, monkeypatch, capsys
):
    co = _checkout(tmp_path)
    rc, out, calls = _main_with(monkeypatch, capsys, co, "rm -rf node_modules", _undecodable)
    assert rc == 3 and out == "" and calls == 1


def test_git_toplevel_undecodable_bytes_never_raise(tmp_path, monkeypatch):
    def out(*a, **k):
        return subprocess.CompletedProcess(a, 0, b"/x/\xff\xfeco\n", b"")

    # Parsing only: the containment and marker checks are covered by their own tests.
    monkeypatch.setattr(rm_guard, "_root_contains_cwd", lambda root, cwd: True)
    monkeypatch.setattr(rm_guard, "_nearer_marker", lambda root, cwd: False)
    monkeypatch.setattr(rm_guard.subprocess, "run", out)
    got = rm_guard._git_toplevel(str(tmp_path))
    if os.name == "nt":
        assert got is None or got.startswith("/x/")
    else:
        # A lossy decode would hand the guard a different path than git named.
        assert isinstance(got, str) and os.fsencode(got) == b"/x/\xff\xfeco"


@pytest.mark.parametrize(
    "os_name,want",
    [("posix", "/x/checkout\r"), ("nt", "/x/checkout")],
)
def test_git_toplevel_crlf_only_on_windows(tmp_path, monkeypatch, os_name, want):
    def out(*a, **k):
        return subprocess.CompletedProcess(a, 0, b"/x/checkout\r\n", b"")

    # Parsing only: the containment and marker checks are covered by their own tests.
    monkeypatch.setattr(rm_guard, "_root_contains_cwd", lambda root, cwd: True)
    monkeypatch.setattr(rm_guard, "_nearer_marker", lambda root, cwd: False)
    monkeypatch.setattr(rm_guard.subprocess, "run", out)
    monkeypatch.setattr(rm_guard.os, "name", os_name)
    assert rm_guard._git_toplevel(str(tmp_path)) == want


def test_root_lookup_runs_once_per_command(tmp_path, monkeypatch, capsys):
    co = _checkout(tmp_path)
    root = os.path.realpath(str(co)).encode() + b"\n"

    def ok(*a, **k):
        return subprocess.CompletedProcess(a, 0, root, b"")

    rc, out, calls = _main_with(monkeypatch, capsys, co, "rm -rf node_modules a b && rm -rf c", ok)
    assert (rc, out) == (0, "") and calls == 1


# --------------------------------------------------------------------------- #
# #6256 round 2 review: a successful lookup must name a root that contains
# the hook's working directory before it is trusted.
# --------------------------------------------------------------------------- #


def _other_repo(tmp_path: Path) -> Path:
    other = tmp_path / "other"
    other.mkdir()
    subprocess.run(["git", "init", "-q", str(other)], check=True, timeout=30)
    return other


def test_git_selecting_another_worktree_does_not_clear_deleting_this_checkout(tmp_path):
    co = _checkout(tmp_path)
    other = _other_repo(tmp_path)
    script = _hook_copy(tmp_path, "real")
    extra = {"GIT_DIR": str(other / ".git"), "GIT_WORK_TREE": str(other)}
    reported = subprocess.run(
        ["git", "rev-parse", "--show-toplevel"],
        cwd=str(co),
        env={**os.environ, **extra},
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert reported.returncode == 0, "test precondition: git succeeds under the inherited settings"
    assert os.path.realpath(reported.stdout.rstrip("\n")) == os.path.realpath(str(other)), (
        "test precondition: git reports the OTHER worktree"
    )
    real = os.path.realpath(str(co))
    d = _decision(_run_in(script, f"rm -rf '{real}'", tmp_path, co, extra_env=extra))
    assert d is not None and d["permissionDecision"] == "deny"


def test_control_git_work_tree_naming_this_checkout_is_trusted(tmp_path):
    co = _checkout(tmp_path)
    script = _hook_copy(tmp_path, "real")
    extra = {"GIT_DIR": str(co / ".git"), "GIT_WORK_TREE": str(co)}
    real = os.path.realpath(str(co))
    d = _decision(_run_in(script, f"rm -rf '{real}'", tmp_path, co, extra_env=extra))
    assert d is not None and "repository root" in d["permissionDecisionReason"]
    assert _decision(_run_in(script, "rm -rf node_modules", tmp_path, co, extra_env=extra)) is None


@pytest.mark.parametrize(
    "stdout",
    [
        pytest.param(lambda root: b"/x/diagnostic\n" + root + b"\n", id="diagnostic-before-root"),
        pytest.param(lambda root: b"/nonexistent/elsewhere\n", id="nonexistent-root"),
        pytest.param(lambda root: b".\n", id="relative-root"),
    ],
)
def test_git_toplevel_rejects_a_root_that_does_not_contain_cwd(tmp_path, monkeypatch, stdout):
    co = _checkout(tmp_path)
    root = os.fsencode(os.path.realpath(str(co)))

    def out(*a, **k):
        return subprocess.CompletedProcess(a, 0, stdout(root), b"")

    monkeypatch.setattr(rm_guard.subprocess, "run", out)
    monkeypatch.delenv("GIT_DIR", raising=False)
    monkeypatch.delenv("GIT_WORK_TREE", raising=False)
    # From inside the checkout, a relative "." would name it; git never
    # answers with a relative root, so that answer is not trusted either.
    monkeypatch.chdir(co)
    assert rm_guard._git_toplevel(str(co)) is None


def test_malformed_success_output_denies_deleting_the_checkout(tmp_path, monkeypatch, capsys):
    co = _checkout(tmp_path)
    root = os.fsencode(os.path.realpath(str(co)))

    def out(*a, **k):
        return subprocess.CompletedProcess(a, 0, b"/x/diagnostic\n" + root + b"\n", b"")

    rc, stdout, _calls = _main_with(monkeypatch, capsys, co, "rm -rf " + os.fsdecode(root), out)
    assert rc == 3 or "deny" in stdout


def test_control_git_toplevel_accepts_a_root_through_a_symlinked_cwd(tmp_path, monkeypatch):
    co = _checkout(tmp_path)
    (co / "sub").mkdir()
    link = tmp_path / "link"
    link.symlink_to(co / "sub")
    root = os.fsencode(os.path.realpath(str(co)))

    def out(*a, **k):
        return subprocess.CompletedProcess(a, 0, root + b"\n", b"")

    monkeypatch.setattr(rm_guard.subprocess, "run", out)
    assert rm_guard._git_toplevel(str(link)) == os.fsdecode(root)


def test_control_git_toplevel_accepts_a_symlinked_root(tmp_path, monkeypatch):
    co = _checkout(tmp_path)
    (co / "sub").mkdir()
    link = tmp_path / "root-link"
    link.symlink_to(co)

    def out(*a, **k):
        return subprocess.CompletedProcess(a, 0, os.fsencode(str(link)) + b"\n", b"")

    monkeypatch.setattr(rm_guard.subprocess, "run", out)
    assert rm_guard._git_toplevel(os.path.realpath(str(co / "sub"))) == str(link)


# --------------------------------------------------------------------------- #
# #6256 round 3 review (Mike-authorized fix before one post-cap round 4).
# F5: a nearer checkout marker conflicts with an enclosing root git reports.
# F7: the configured project root is protected even when cwd is outside it.
# --------------------------------------------------------------------------- #


def _nested_checkout(tmp_path: Path) -> tuple[Path, Path]:
    outer = tmp_path / "outer"
    outer.mkdir()
    subprocess.run(["git", "init", "-q", str(outer)], check=True, timeout=30)
    inner = outer / "inner"
    inner.mkdir()
    subprocess.run(["git", "init", "-q", str(inner)], check=True, timeout=30)
    (inner / "node_modules").mkdir()
    return outer, inner


def test_git_reporting_an_enclosing_worktree_does_not_clear_deleting_the_nested_checkout(tmp_path):
    outer, inner = _nested_checkout(tmp_path)
    script = _hook_copy(tmp_path, "real")
    extra = {"GIT_DIR": str(outer / ".git"), "GIT_WORK_TREE": str(outer)}
    reported = subprocess.run(
        ["git", "rev-parse", "--show-toplevel"],
        cwd=str(inner),
        env={**os.environ, **extra},
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert reported.returncode == 0, "test precondition: git succeeds under the inherited settings"
    assert os.path.realpath(reported.stdout.rstrip("\n")) == os.path.realpath(str(outer)), (
        "test precondition: git reports the ENCLOSING worktree"
    )
    real = os.path.realpath(str(inner))
    d = _decision(_run_in(script, f"rm -rf '{real}'", tmp_path, inner, extra_env=extra))
    assert d is not None and d["permissionDecision"] == "deny"


def test_control_nested_checkout_with_normal_discovery_denies_root_and_allows_scoped(tmp_path):
    _outer, inner = _nested_checkout(tmp_path)
    script = _hook_copy(tmp_path, "real")
    real = os.path.realpath(str(inner))
    d = _decision(_run_in(script, f"rm -rf '{real}'", tmp_path, inner))
    assert d is not None and "repository root" in d["permissionDecisionReason"]
    assert _decision(_run_in(script, "rm -rf node_modules", tmp_path, inner)) is None


def _enclosing_root_answer(monkeypatch, root: Path) -> None:
    def out(*a, **k):
        return subprocess.CompletedProcess(
            a, 0, os.fsencode(os.path.realpath(str(root))) + b"\n", b""
        )

    monkeypatch.setattr(rm_guard.subprocess, "run", out)
    monkeypatch.delenv("GIT_DIR", raising=False)
    monkeypatch.delenv("GIT_WORK_TREE", raising=False)


@pytest.mark.parametrize("marker", ["dir", "file"])
def test_git_toplevel_nearer_marker_conflicts_with_an_enclosing_root(tmp_path, monkeypatch, marker):
    # A linked worktree's .git is a FILE; both kinds name a nearer checkout.
    outer = tmp_path / "outer"
    work = outer / "a" / "b"
    work.mkdir(parents=True)
    (outer / ".git").mkdir()
    if marker == "dir":
        (outer / "a" / ".git").mkdir()
    else:
        (outer / "a" / ".git").write_text("gitdir: /elsewhere/.git/worktrees/a\n")
    _enclosing_root_answer(monkeypatch, outer)
    assert rm_guard._git_toplevel(str(work)) is None


@pytest.mark.skipif(
    os.name == "nt" or (hasattr(os, "geteuid") and os.geteuid() == 0),
    reason="needs POSIX permissions as non-root",
)
def test_git_toplevel_unreadable_marker_between_cwd_and_root_is_unknown(tmp_path, monkeypatch):
    outer = tmp_path / "outer"
    work = outer / "locked" / "work"
    work.mkdir(parents=True)
    (outer / ".git").mkdir()
    _enclosing_root_answer(monkeypatch, outer)
    real_lstat = os.lstat
    locked_marker = os.path.join(os.path.realpath(str(outer / "locked")), ".git")

    def lstat(p, *a, **k):
        if os.fspath(p) == locked_marker:
            raise PermissionError(13, "simulated", p)
        return real_lstat(p, *a, **k)

    monkeypatch.setattr(rm_guard.os, "lstat", lstat)
    assert rm_guard._git_toplevel(str(work)) is None


def test_control_git_toplevel_accepts_an_enclosing_root_with_no_nearer_marker(
    tmp_path, monkeypatch
):
    outer = tmp_path / "outer"
    work = outer / "a" / "b"
    work.mkdir(parents=True)
    (outer / ".git").mkdir()
    (work / "x.git").mkdir()  # a lookalike name is not a marker
    _enclosing_root_answer(monkeypatch, outer)
    assert rm_guard._git_toplevel(str(work)) == os.path.realpath(str(outer))


def _project(tmp_path: Path) -> tuple[Path, Path]:
    proj = tmp_path / "proj"
    proj.mkdir()
    subprocess.run(["git", "init", "-q", str(proj)], check=True, timeout=30)
    (proj / "node_modules").mkdir()
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "build").mkdir()
    return proj, elsewhere


def test_project_root_is_protected_when_the_hook_runs_outside_it(tmp_path):
    proj, elsewhere = _project(tmp_path)
    script = _hook_copy(tmp_path, "real")
    real = os.path.realpath(str(proj))
    extra = {"CLAUDE_PROJECT_DIR": str(proj)}
    d = _decision(_run_in(script, f"rm -rf '{real}'", tmp_path, elsewhere, extra_env=extra))
    assert d is not None and "project root" in d["permissionDecisionReason"]
    # An ancestor of the project is equally fatal to it.
    d = _decision(
        _run_in(script, f"rm -rf '{os.path.dirname(real)}'", tmp_path, elsewhere, extra_env=extra)
    )
    assert d is not None and d["permissionDecision"] == "deny"


def test_control_project_dir_does_not_block_scoped_cleanup(tmp_path):
    proj, elsewhere = _project(tmp_path)
    script = _hook_copy(tmp_path, "real")
    extra = {"CLAUDE_PROJECT_DIR": str(proj)}
    real = os.path.realpath(str(proj))
    assert _decision(_run_in(script, "rm -rf build", tmp_path, elsewhere, extra_env=extra)) is None
    assert (
        _decision(
            _run_in(script, f"rm -rf '{real}/node_modules'", tmp_path, elsewhere, extra_env=extra)
        )
        is None
    )


def test_control_relative_project_dir_is_ignored(tmp_path):
    # Only an absolute configured path is a project root; a relative value
    # would resolve against whatever cwd the hook happens to run in.
    proj, elsewhere = _project(tmp_path)
    script = _hook_copy(tmp_path, "real")
    extra = {"CLAUDE_PROJECT_DIR": "build"}
    assert _decision(_run_in(script, "rm -rf build", tmp_path, elsewhere, extra_env=extra)) is None


def test_project_root_given_through_a_symlink_is_still_protected(tmp_path):
    proj, elsewhere = _project(tmp_path)
    link = tmp_path / "proj-link"
    link.symlink_to(proj)
    script = _hook_copy(tmp_path, "real")
    real = os.path.realpath(str(proj))
    d = _decision(
        _run_in(
            script,
            f"rm -rf '{real}'",
            tmp_path,
            elsewhere,
            extra_env={"CLAUDE_PROJECT_DIR": str(link)},
        )
    )
    assert d is not None and "project root" in d["permissionDecisionReason"]


def test_nearer_marker_walk_that_never_reaches_root_is_a_conflict(tmp_path):
    # Defensive: only a containing root is ever passed, but if one is not,
    # the walk must not report "no conflict".
    assert rm_guard._nearer_marker(str(tmp_path / "not-an-ancestor"), str(tmp_path)) is True
