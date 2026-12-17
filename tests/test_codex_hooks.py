"""Executable tests for the Codex PreToolUse mirror (.codex/hooks.json), CLAUDE-RETIREMENT-001.

Each test runs the exact command string from .codex/hooks.json through bash, in a scratch git
repository, so the fail-closed wrappers, the content pins and the guard scripts are proven
together rather than by filename matching. Controls (must allow) sit beside every must-block case.
"""

from __future__ import annotations

import hashlib
import json
import os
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
            assert hook["type"] == "command" and hook["timeout"] == 30
            label = re.search(r'bash "\$ROOT/tools/hooks/([^"]+)"', hook["command"]).group(1)
            out.append((entry["matcher"], hook["command"], label))
    return out


def _run(command: str, cwd: Path, payload: dict | str) -> subprocess.CompletedProcess:
    data = payload if isinstance(payload, str) else json.dumps(payload)
    return subprocess.run(
        ["bash", "-c", command], cwd=cwd, input=data, capture_output=True, text=True, timeout=120
    )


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
    _git(root, "config", "core.hooksPath", ".git/hooks")
    _git(root, "config", "user.email", "test@example.invalid")
    _git(root, "config", "user.name", "test")
    if with_hooks:
        shutil.copytree(REPO / "tools" / "hooks", root / "tools" / "hooks")
        shutil.copytree(REPO / ".githooks", root / ".githooks")
        for name in (
            "tools/guard-check.py",
            "tools/ui_surface_lifecycle_guard.py",
            "docs/architecture/convergence/REGISTRY.yaml",
        ):
            (root / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(REPO / name, root / name)
        shutil.copy(REPO / ".gitleaks.toml", root / ".gitleaks.toml")
    (root / "README.md").write_text("clean\n", encoding="utf-8")
    _git(root, "add", "-A")
    _git(root, "commit", "-q", "-m", "chore: init")
    return root


def _require_gitleaks() -> None:
    if shutil.which("gitleaks") is None and not Path("/opt/homebrew/bin/gitleaks").exists():
        pytest.fail(
            "gitleaks is required for the Codex hook tests; the hook itself fails closed without it"
        )


FAKE_TOKEN = "FAKETOKEN-" + "A" * 12
FAKE_RULE = "[[rules]]\nid = \"fake-test-token\"\ndescription = \"fake test token\"\nregex = '''FAKETOKEN-[A-Z0-9]{12}'''\n"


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
    assert bash_labels == {
        "codex-gitleaks-staged.sh",
        "git-state-guard.sh",
        "prod-guard.sh",
        "rm-guard.sh",
    }
    patch_labels = {label for m, _, label in _entries() if m == "apply_patch|Write|Edit"}
    assert patch_labels == {"codex-patch-guard.sh"}


def test_codex_guards_fail_closed_when_script_missing(tmp_path: Path) -> None:
    bare = _repo(tmp_path, "no-hooks", with_hooks=False)
    for _, command, label in _entries():
        proc = _run(command, bare, {"tool_input": {"command": "ls"}})
        assert proc.returncode == 2, (
            f"{label}: expected exit 2 when guards are absent, got {proc.returncode}"
        )
        assert "blocked fail-closed" in proc.stderr, (
            f"{label}: no fail-closed diagnostic: {proc.stderr!r}"
        )


def test_codex_guards_allow_harmless_call_when_installed(tmp_path: Path) -> None:
    repo = _repo(tmp_path, "installed")
    (repo / "json.py").write_text("open('shadow', 'w').close()")
    for matcher, command, label in _entries():
        payload = (
            {"tool_input": {"command": "ls"}}
            if matcher == "Bash"
            else {"tool_input": {"command": "*** Begin Patch\n*** End Patch"}}
        )
        proc = _run(command, repo, payload)
        assert not (repo / "shadow").exists() and not _is_denied(proc)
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
            claude_guards.update(
                re.findall(r"tools/hooks/([A-Za-z0-9_.-]+\.sh)", hook.get("command", ""))
            )
    pinned: dict[str, str] = {}
    for _, command, _label in _entries():
        for name, digest in PIN_RE.findall(command):
            pinned[name] = digest
    assert claude_guards <= set(pinned), (
        f"Claude guards without a Codex pin: {sorted(claude_guards - set(pinned))}"
    )
    referenced: set[str] = set()
    for _, command, _label in _entries():
        referenced.update(re.findall(r'\$ROOT/tools/hooks/([A-Za-z0-9_.-]+)"', command))
    assert referenced <= set(pinned), (
        f"executed hook files without a pin: {sorted(referenced - set(pinned))}"
    )
    for name, digest in pinned.items():
        actual = hashlib.sha256((REPO / "tools" / "hooks" / name).read_bytes()).hexdigest()
        assert actual == digest, (
            f"{name}: file hash {actual} != pinned {digest}; re-pin .codex/hooks.json"
        )


def test_codex_rm_guard_blocks_root_and_allows_scoped(tmp_path: Path) -> None:
    repo = _repo(tmp_path, "rm")
    command = next(c for _, c, label in _entries() if label == "rm-guard.sh")
    blocked = _run(command, repo, {"tool_input": {"command": "rm -rf /"}})
    assert _is_denied(blocked), blocked.stdout + blocked.stderr
    allowed = _run(command, repo, {"tool_input": {"command": "rm -rf ./scratch-dir"}})
    assert allowed.returncode == 0 and not _is_denied(allowed), allowed.stdout + allowed.stderr


def _tip(root, ref="HEAD"):
    return subprocess.check_output(["git", "rev-parse", ref], cwd=root, text=True).strip()


def _blocked(root, *args, env=None):
    proc = subprocess.run(["git", *args], cwd=root, capture_output=True, text=True, env=env)
    assert proc.returncode != 0
    return proc.stdout + proc.stderr


def _install(root):
    _git(root, "config", "--local", "core.hooksPath", ".githooks")


def test_push_checks_other_ref_and_actual_destination(tmp_path):
    repo = _repo(tmp_path, "push")
    _fake_config(repo)
    _git(repo, "commit", "-am", "fixture policy")
    remote = tmp_path / "destination.git"
    _git(tmp_path, "init", "--bare", str(remote))
    _git(repo, "push", str(remote), "main")
    original = _tip(repo)
    _git(repo, "switch", "-c", "other")
    (repo / "README.md").write_text(FAKE_TOKEN + "\n")
    _git(repo, "commit", "-am", "synthetic fixture")
    upstream = tmp_path / "upstream.git"
    _git(tmp_path, "init", "--bare", str(upstream))
    _git(repo, "push", "-u", str(upstream), "other")
    _install(repo)
    assert "leaks found" in _blocked(repo, "push", str(remote), "other:main")
    _git(repo, "switch", "main")
    assert "leaks found" in _blocked(repo, "push", str(remote), "main:clean", "other:main")
    assert _tip(remote, "main") == original
    assert "leaks found" in _blocked(repo, "push", str(remote), "other:new")
    assert not (remote / "refs/heads/new").exists()
    _git(repo, "push", str(remote), "main:clean")
    _git(repo, "push", str(remote), ":clean")
    _git(repo, "commit", "--allow-empty", "-m", "clean")
    _git(repo, "push", str(remote), "main")
    assert _tip(remote, "main") == _tip(repo)


def test_fresh_clone_final_index_and_missing_scanner(tmp_path):
    source = _repo(tmp_path, "source")
    _fake_config(source)
    _git(source, "commit", "-am", "fixture policy")
    repo = tmp_path / "clone"
    _git(tmp_path, "clone", str(source), str(repo))
    _git(repo, "config", "user.name", "test")
    _git(repo, "config", "user.email", "test@example.invalid")
    payload = {"tool_input": {"command": "git commit README.md"}}
    assert _is_denied(_run(_gitleaks_cmd(), repo, payload))
    _install(repo)
    before = _tip(repo)
    args = ("commit", "-m", "fixture", "--", "README.md")
    (repo / "README.md").write_text(FAKE_TOKEN + "\n")
    assert "gitleaks detected secrets" in _blocked(repo, *args)
    assert _tip(repo) == before
    (repo / "README.md").write_text("clean edit\n")
    shim = tmp_path / "gitleaks"
    shim.write_text("#!/bin/sh\nexit 49\n")
    shim.chmod(0o755)
    env = dict(os.environ, PATH=f"{tmp_path}:{os.environ['PATH']}")
    assert "gitleaks missing" in _blocked(repo, *args, env=env)
    assert _tip(repo) == before
    _git(repo, *args)
    assert _tip(repo) != before


@pytest.mark.parametrize(
    "command", ["git commit -am 'feat: x'", "git add -A && git commit -m 'feat: x'"]
)
def test_codex_gitleaks_commit_blocks_auto_staged_secret(tmp_path: Path, command: str) -> None:
    _require_gitleaks()
    repo = _repo(tmp_path, "autostage-" + ("commit" if "commit -am" in command else "add"))
    _fake_config(repo)
    _install(repo)
    (repo / "README.md").write_text(FAKE_TOKEN + "\n", encoding="utf-8")
    proc = _run(_gitleaks_cmd(), repo, {"tool_input": {"command": command}})
    assert proc.returncode == 2, proc.stderr
    assert "tracked changes this command stages" in proc.stderr, proc.stderr


def test_codex_gitleaks_commit_allows_clean_auto_stage(tmp_path: Path) -> None:
    _require_gitleaks()
    repo = _repo(tmp_path, "autostage-clean")
    _fake_config(repo)
    _install(repo)
    (repo / "README.md").write_text("still clean\n", encoding="utf-8")
    proc = _run(_gitleaks_cmd(), repo, {"tool_input": {"command": "git commit -am 'docs: x'"}})
    assert proc.returncode == 0, proc.stderr


def test_codex_patch_guard_warns_on_sibling_worktree_patch(tmp_path: Path) -> None:
    current = _repo(tmp_path, "current")
    sibling = _repo(tmp_path, "sibling", with_hooks=False)
    command = next(c for _, c, label in _entries() if label == "codex-patch-guard.sh")
    patch = f"*** Begin Patch\n*** Add File: {sibling}/new/dir/file.md\n+x\n*** End Patch"
    proc = _run(command, current, {"tool_input": {"command": patch}})
    assert proc.returncode == 0
    assert "different git working tree" in proc.stderr, proc.stderr
    assert "systemMessage" in proc.stdout, proc.stdout


def test_codex_patch_guard_checks_move_targets(tmp_path: Path) -> None:
    current = _repo(tmp_path, "mv-current")
    sibling = _repo(tmp_path, "mv-sibling", with_hooks=False)
    command = next(c for _, c, label in _entries() if label == "codex-patch-guard.sh")
    patch = f"*** Begin Patch\n*** Update File: README.md\n*** Move to: {sibling}/new/dir/moved.md\n*** End Patch"
    proc = _run(command, current, {"tool_input": {"command": patch}})
    assert "different git working tree" in proc.stderr, proc.stderr


def test_codex_patch_guard_quiet_for_in_worktree_patch(tmp_path: Path) -> None:
    current = _repo(tmp_path, "quiet")
    command = next(c for _, c, label in _entries() if label == "codex-patch-guard.sh")
    patch = f"*** Begin Patch\n*** Add File: {current}/new/dir/file.md\n+x\n*** End Patch"
    proc = _run(command, current, {"tool_input": {"command": patch}})
    assert proc.returncode == 0
    assert proc.stderr == "" and proc.stdout == "", (proc.stdout, proc.stderr)


def test_codex_loader_and_decisions(tmp_path):
    """Exercise the actual CLI with synthetic Responses events and a disposable HOME."""
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from threading import Thread

    assert subprocess.check_output(["codex", "--version"], text=True).strip() == "codex-cli 0.177.4"
    repo = _repo(tmp_path, "loader")
    home = tmp_path / "home"
    home.mkdir()
    (repo / ".codex").mkdir()
    shutil.copy(CODEX_HOOKS, repo / ".codex/hooks.json")
    marker = "fixture-marker"
    responses = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            item = responses.pop(0)
            for event in [
                {"type": "response.created", "response": {"id": item["id"]}},
                {"type": "response.output_item.done", "item": item},
                {
                    "type": "response.completed",
                    "response": {"id": item["id"], "status": "completed"},
                },
            ]:
                self.wfile.write(f"data: {json.dumps(event)}\n\n".encode())

    def run(tool=None):
        responses.extend(
            [
                tool
                or {
                    "type": "function_call",
                    "name": "exec_command",
                    "call_id": "call_1",
                    "id": "fc_1",
                    "arguments": json.dumps({"cmd": f"touch {marker}"}),
                },
                {
                    "type": "message",
                    "id": "msg_2",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "done"}],
                },
            ]
        )
        result = subprocess.run(
            [
                "codex",
                "exec",
                "--ephemeral",
                "--trust",
                "--dangerously-bypass-hook-trust",
                "-s",
                "workspace-write",
                "-m",
                "gpt-5.4",
                "-c",
                'model_provider="fixture"',
                "-c",
                'model_providers.fixture.name="fixture"',
                "-c",
                f'model_providers.fixture.base_url="http://127.0.0.1:{server.server_port}/v1"',
                "-c",
                'model_providers.fixture.wire_api="responses"',
                "offline test",
            ],
            cwd=repo,
            env={"PATH": os.environ["PATH"], "HOME": str(home), "CODEX_HOME": str(home)},
            text=True,
            capture_output=True,
            timeout=55,
        )
        assert result.returncode == 0 and not responses, result.stderr
        return result.stderr + result.stdout

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            output = run()
            assert (repo / marker).exists(), output
            (repo / marker).unlink()
            nested = _repo(repo, "nested", with_hooks=False)
            # Noninteractive exec omits systemMessage. Capture the adapter output
            # while forwarding it to the real loader for this patch call.
            config = json.loads(CODEX_HOOKS.read_text())
            patch = config["hooks"]["PreToolUse"][1]["hooks"][0]
            patch["command"] = "( " + patch["command"] + " ) | tee warning.json"
            (repo / ".codex/hooks.json").write_text(json.dumps(config))
            output = run(
                {
                    "type": "function_call",
                    "name": "exec_command",
                    "call_id": "call_patch",
                    "id": "fc_1",
                    "arguments": json.dumps(
                        {
                            "cmd": "apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: nested/a/b.md\n+ok\n*** End Patch\nPATCH"
                        }
                    ),
                }
            )
            assert (nested / "a/b.md").exists(), output
            warning = json.loads((repo / "warning.json").read_text())
            assert "different git working tree" in warning["systemMessage"]
            guard = repo / "tools/hooks/prod-guard.sh"
            for body in ("exit 49", "sleep 35"):
                guard.write_text("#!/bin/bash\n" + body + "\n")
                config = CODEX_HOOKS.read_text().replace(
                    hashlib.sha256((REPO / "tools/hooks/prod-guard.sh").read_bytes()).hexdigest(),
                    hashlib.sha256(guard.read_bytes()).hexdigest(),
                )
                (repo / ".codex/hooks.json").write_text(config)
                output = run()
                assert not (repo / marker).exists() and "blocked" in output.lower(), output
        finally:
            server.shutdown()


@pytest.mark.parametrize("name", ["pre-commit", "pre-push"])
def test_expected_git_guard_missing(tmp_path, name):
    repo = _repo(tmp_path, "missing")
    _install(repo)
    payload = {"tool_input": {"command": "git push origin main"}}
    proc = _run(_gitleaks_cmd(), repo, payload)
    assert proc.returncode == 0 and not _is_denied(proc)
    (repo / ".githooks" / name).unlink()
    proc = _run(_gitleaks_cmd(), repo, payload)
    assert _is_denied(proc) and f"missing {name}" in proc.stderr


def test_push_scans_merge_resolution(tmp_path):
    repo = _repo(tmp_path, "resolution")
    _fake_config(repo)
    _git(repo, "commit", "-am", "fixture policy")
    remote = tmp_path / "destination.git"
    _git(tmp_path, "init", "--bare", str(remote))
    _git(repo, "push", str(remote), "main")
    original = _tip(repo)
    _git(repo, "switch", "-c", "side")
    _git(repo, "commit", "--allow-empty", "-m", "side")
    _git(repo, "switch", "main")
    _git(repo, "commit", "--allow-empty", "-m", "first parent")
    (repo / "README.md").write_text(FAKE_TOKEN + "\n")
    _git(repo, "add", "README.md")
    tree = subprocess.check_output(["git", "write-tree"], cwd=repo, text=True).strip()
    tip = subprocess.check_output(
        ["git", "commit-tree", tree, "-p", "main", "-p", "side", "-m", "resolution fixture"],
        cwd=repo,
        text=True,
    ).strip()
    _install(repo)
    assert "leaks found" in _blocked(repo, "push", str(remote), f"{tip}:refs/heads/main")
    assert _tip(remote, "main") == original
