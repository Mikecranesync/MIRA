"""Executable tests for the Codex PreToolUse mirror (.codex/hooks.json), CLAUDE-RETIREMENT-001.

Each test runs the exact command string from .codex/hooks.json through bash, in a scratch git
repository, so the fail-closed wrappers, the content pins and the guard scripts are proven
together rather than by filename matching. Controls (must allow) sit beside every must-block case.
"""

from __future__ import annotations

import hashlib
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CODEX_HOOKS = REPO / ".codex" / "hooks.json"
SETTINGS = REPO / ".claude" / "settings.json"
PIN_RE = re.compile(r'shasum -a 256 "\$ROOT/tools/hooks/([A-Za-z0-9_.-]+)"[^=]*= "([0-9a-f]{64})"')


def _entries() -> list[tuple[str, str, str]]:
    """(matcher, command, label) for every Codex PreToolUse command, in file order."""
    doc = json.loads(CODEX_HOOKS.read_text(encoding="utf-8"))
    out = []
    for entry in doc["hooks"]["PreToolUse"]:
        for hook in entry["hooks"]:
            label = re.search(r'bash "\$ROOT/tools/hooks/([^"]+)"', hook["command"]).group(1)
            out.append((entry["matcher"], hook["command"], label))
    return out


def _run(command: str, cwd: Path, payload: dict | str) -> subprocess.CompletedProcess:
    data = payload if isinstance(payload, str) else json.dumps(payload)
    return subprocess.run(["bash", "-c", command], cwd=cwd, input=data, capture_output=True, text=True, timeout=120)


def _is_denied(proc: subprocess.CompletedProcess) -> bool:
    if proc.returncode == 2:
        return True
    try:
        decision = json.loads(proc.stdout).get("hookSpecificOutput", {}).get("permissionDecision")
    except (json.JSONDecodeError, AttributeError):
        return False
    return decision == "deny"


def _git(cwd: Path, *args: str) -> None:
    subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True)


def _repo(tmp: Path, name: str, with_hooks: bool = True) -> Path:
    root = tmp / name
    root.mkdir()
    _git(root, "init", "-q", "-b", "main")
    _git(root, "config", "user.email", "test@example.invalid")
    _git(root, "config", "user.name", "test")
    if with_hooks:
        shutil.copytree(REPO / "tools" / "hooks", root / "tools" / "hooks")
        shutil.copy(REPO / ".gitleaks.toml", root / ".gitleaks.toml")
    (root / "README.md").write_text("clean\n", encoding="utf-8")
    _git(root, "add", "-A")
    _git(root, "commit", "-q", "-m", "chore: init")
    return root


def _require_gitleaks() -> None:
    if shutil.which("gitleaks") is None and not Path("/opt/homebrew/bin/gitleaks").exists():
        pytest.fail("gitleaks is required for the Codex hook tests; the hook itself fails closed without it")


FAKE_TOKEN = "FAKETOKEN-ABCDEF123456"
FAKE_RULE = '[[rules]]\nid = "fake-test-token"\ndescription = "fake test token"\nregex = \'\'\'FAKETOKEN-[A-Z0-9]{12}\'\'\'\n'


def _fake_config(root: Path) -> None:
    (root / ".gitleaks.toml").write_text(FAKE_RULE, encoding="utf-8")


def _gitleaks_cmd() -> str:
    return next(c for _, c, label in _entries() if label == "codex-gitleaks-staged.sh")


def test_codex_hooks_json_events_and_matchers() -> None:
    doc = json.loads(CODEX_HOOKS.read_text(encoding="utf-8"))
    assert set(doc["hooks"]) == {"PreToolUse"}, "only PreToolUse is mirrored"
    by_matcher = {entry["matcher"]: entry for entry in doc["hooks"]["PreToolUse"]}
    assert set(by_matcher) == {"Bash", "apply_patch|Write|Edit"}, sorted(by_matcher)
    bash_labels = {label for m, _, label in _entries() if m == "Bash"}
    assert bash_labels == {"codex-gitleaks-staged.sh", "git-state-guard.sh", "prod-guard.sh", "rm-guard.sh"}
    patch_labels = {label for m, _, label in _entries() if m == "apply_patch|Write|Edit"}
    assert patch_labels == {"codex-patch-guard.sh"}


def test_codex_guards_fail_closed_when_script_missing(tmp_path: Path) -> None:
    bare = _repo(tmp_path, "no-hooks", with_hooks=False)
    for _, command, label in _entries():
        proc = _run(command, bare, {"tool_input": {"command": "ls"}})
        assert proc.returncode == 2, f"{label}: expected exit 2 when guards are absent, got {proc.returncode}"
        assert "blocked fail-closed" in proc.stderr, f"{label}: no fail-closed diagnostic: {proc.stderr!r}"


def test_codex_guards_allow_harmless_call_when_installed(tmp_path: Path) -> None:
    repo = _repo(tmp_path, "installed")
    for matcher, command, label in _entries():
        payload = {"tool_input": {"command": "ls"}} if matcher == "Bash" else {"tool_input": {"command": "*** Begin Patch\n*** End Patch"}}
        proc = _run(command, repo, payload)
        assert proc.returncode == 0, f"{label}: control call was blocked: {proc.stderr!r}"


def test_codex_guard_blocks_tampered_script_by_pin(tmp_path: Path) -> None:
    repo = _repo(tmp_path, "tampered")
    guard = repo / "tools" / "hooks" / "git-state-guard.sh"
    guard.write_text(guard.read_text(encoding="utf-8") + "\n# tampered\n", encoding="utf-8")
    command = next(c for _, c, label in _entries() if label == "git-state-guard.sh")
    proc = _run(command, repo, {"tool_input": {"command": "ls"}})
    assert proc.returncode == 2, proc.stderr
    assert "differs from its pin" in proc.stderr, proc.stderr


def test_codex_pins_match_files_and_cover_every_claude_guard() -> None:
    claude = json.loads(SETTINGS.read_text(encoding="utf-8"))
    claude_guards = set()
    for entry in claude["hooks"]["PreToolUse"]:
        for hook in entry["hooks"]:
            claude_guards.update(re.findall(r"tools/hooks/([A-Za-z0-9_.-]+\.sh)", hook.get("command", "")))
    pinned: dict[str, str] = {}
    for _, command, _label in _entries():
        for name, digest in PIN_RE.findall(command):
            pinned[name] = digest
    assert claude_guards <= set(pinned), f"Claude guards without a Codex pin: {sorted(claude_guards - set(pinned))}"
    referenced: set[str] = set()
    for _, command, _label in _entries():
        referenced.update(re.findall(r'\$ROOT/tools/hooks/([A-Za-z0-9_.-]+)"', command))
    assert referenced <= set(pinned), f"executed hook files without a pin: {sorted(referenced - set(pinned))}"
    for name, digest in pinned.items():
        actual = hashlib.sha256((REPO / "tools" / "hooks" / name).read_bytes()).hexdigest()
        assert actual == digest, f"{name}: file hash {actual} != pinned {digest}; re-pin .codex/hooks.json"


def test_codex_rm_guard_blocks_root_and_allows_scoped(tmp_path: Path) -> None:
    repo = _repo(tmp_path, "rm")
    command = next(c for _, c, label in _entries() if label == "rm-guard.sh")
    blocked = _run(command, repo, {"tool_input": {"command": "rm -rf /"}})
    assert _is_denied(blocked), blocked.stdout + blocked.stderr
    allowed = _run(command, repo, {"tool_input": {"command": "rm -rf ./scratch-dir"}})
    assert allowed.returncode == 0 and not _is_denied(allowed), allowed.stdout + allowed.stderr


def test_codex_gitleaks_push_blocks_outgoing_secret(tmp_path: Path) -> None:
    _require_gitleaks()
    repo = _repo(tmp_path, "push")
    _fake_config(repo)
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "-m", "chore: config")
    bare = tmp_path / "remote.git"
    _git(tmp_path, "init", "-q", "--bare", str(bare))
    _git(repo, "remote", "add", "origin", str(bare))
    _git(repo, "push", "-q", "-u", "origin", "main")
    (repo / "leak.txt").write_text(FAKE_TOKEN + "\n", encoding="utf-8")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "-m", "feat: leak")
    proc = _run(_gitleaks_cmd(), repo, {"tool_input": {"command": "git push origin main"}})
    assert proc.returncode == 2, proc.stderr
    assert "outgoing commits" in proc.stderr, proc.stderr


def test_codex_gitleaks_push_allows_clean_outgoing(tmp_path: Path) -> None:
    _require_gitleaks()
    repo = _repo(tmp_path, "push-clean")
    _fake_config(repo)
    bare = tmp_path / "remote-clean.git"
    _git(tmp_path, "init", "-q", "--bare", str(bare))
    _git(repo, "remote", "add", "origin", str(bare))
    _git(repo, "push", "-q", "-u", "origin", "main")
    (repo / "ok.txt").write_text("nothing here\n", encoding="utf-8")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "-m", "docs: ok")
    proc = _run(_gitleaks_cmd(), repo, {"tool_input": {"command": "git push origin main"}})
    assert proc.returncode == 0, proc.stderr


@pytest.mark.parametrize("command", ["git commit -am 'feat: x'", "git add -A && git commit -m 'feat: x'"])
def test_codex_gitleaks_commit_blocks_auto_staged_secret(tmp_path: Path, command: str) -> None:
    _require_gitleaks()
    repo = _repo(tmp_path, "autostage-" + ("commit" if "commit -am" in command else "add"))
    _fake_config(repo)
    (repo / "README.md").write_text(FAKE_TOKEN + "\n", encoding="utf-8")
    proc = _run(_gitleaks_cmd(), repo, {"tool_input": {"command": command}})
    assert proc.returncode == 2, proc.stderr
    assert "tracked changes this command stages" in proc.stderr, proc.stderr


def test_codex_gitleaks_commit_allows_clean_auto_stage(tmp_path: Path) -> None:
    _require_gitleaks()
    repo = _repo(tmp_path, "autostage-clean")
    _fake_config(repo)
    (repo / "README.md").write_text("still clean\n", encoding="utf-8")
    proc = _run(_gitleaks_cmd(), repo, {"tool_input": {"command": "git commit -am 'docs: x'"}})
    assert proc.returncode == 0, proc.stderr


def test_codex_patch_guard_warns_on_sibling_worktree_patch(tmp_path: Path) -> None:
    current = _repo(tmp_path, "current")
    sibling = _repo(tmp_path, "sibling", with_hooks=False)
    command = next(c for _, c, label in _entries() if label == "codex-patch-guard.sh")
    patch = f"*** Begin Patch\n*** Update File: {sibling}/README.md\n*** End Patch"
    proc = _run(command, current, {"tool_input": {"command": patch}})
    assert proc.returncode == 0
    assert "different git working tree" in proc.stderr, proc.stderr
    assert "systemMessage" in proc.stdout, proc.stdout


def test_codex_patch_guard_checks_move_targets(tmp_path: Path) -> None:
    current = _repo(tmp_path, "mv-current")
    sibling = _repo(tmp_path, "mv-sibling", with_hooks=False)
    command = next(c for _, c, label in _entries() if label == "codex-patch-guard.sh")
    patch = f"*** Begin Patch\n*** Update File: README.md\n*** Move to: {sibling}/moved.md\n*** End Patch"
    proc = _run(command, current, {"tool_input": {"command": patch}})
    assert "different git working tree" in proc.stderr, proc.stderr


def test_codex_patch_guard_quiet_for_in_worktree_patch(tmp_path: Path) -> None:
    current = _repo(tmp_path, "quiet")
    command = next(c for _, c, label in _entries() if label == "codex-patch-guard.sh")
    patch = f"*** Begin Patch\n*** Add File: {current}/new.md\n+x\n*** End Patch"
    proc = _run(command, current, {"tool_input": {"command": patch}})
    assert proc.returncode == 0
    assert proc.stderr == "" and proc.stdout == "", (proc.stdout, proc.stderr)
