#!/usr/bin/env python3
# tools/hooks/rm_guard.py
# Deterministic safety FLOOR for destructive `rm -rf` — the hard backstop that
# complements (does NOT replace) the judgment-based doctrine in
# `.claude/rules/dangerous-commands-safety.md`.
#
# Why a hook AND doctrine (2026-07-14 insights report):
#   The doctrine ("print the resolved absolute path before rm -rf") covers the
#   *judgment* cases a hook cannot verify. But an insights report captured a real
#   incident — a mistyped path in an `rm -rf` deleted the wrong `.git` admin
#   directory. `permissions.deny: "Bash(rm -rf /*)"` only catches deletes from
#   `/`; a static glob can't catch `rm -rf "$REPO"`, a relative `..`, a symlink,
#   or a quoted path. This module RESOLVES variables + normalizes + follows
#   symlinks, so those all collapse to the same absolute path and get caught.
#
# Scope: catastrophic literals + `.git` only (deliberately narrow — near-zero
# false positives so legitimate `rm -rf .audit-worktrees/x` / `graphify-out/` /
# `node_modules` / `/tmp/...` cleanup keeps working). Denies a recursive+force
# `rm` whose target resolves to:
#   - the root filesystem `/` (or a root glob `/*`)
#   - the caller's home directory (or an ancestor of it)
#   - the git repository root (or an ancestor of it)
#   - any `.git` admin directory
#
# It NEVER executes the command or any `$(...)`/backtick substitution — it is a
# pure string+path analysis (only read-only `realpath`/`git rev-parse`).
#
# Override: MIRA_ALLOW_RM=1 (handled in rm-guard.sh, matching the MIRA_ALLOW_*
# convention of prod-guard.sh / git-state-guard.sh).
#
# The logic lives here (importable, unit-tested by tests/test_rm_guard.py);
# rm-guard.sh is the thin PreToolUse wrapper that extracts the command and emits
# the permission JSON.

from __future__ import annotations

import json
import os
import re
import shlex
import subprocess
import sys
from typing import Callable, Optional


class RootUnknown(Exception):
    """The repository root could not be established (#6252).

    A failed or timed-out `git rev-parse` is NOT the same as "not in a
    repository": treating it as such silently dropped the repo-root protection
    and let `rm -rf <repo root>` through. main() turns this into a non-zero exit,
    which rm-guard.sh denies (fail closed).
    """


# Shell separators that end one simple command and begin the next.
_SEP_TOKENS = {";", "&&", "||", "|", "&"}

# $VAR / ${VAR}
_VAR_RE = re.compile(r"\$\{(\w+)\}|\$(\w+)")
# command substitution — presence means we cannot resolve the operand safely.
_CMDSUB_RE = re.compile(r"\$\(|`")


def _tokenize(command: str) -> Optional[list]:
    """shlex-tokenize a command, keeping ;/&&/||/|/& as their own tokens.

    Returns None if the command can't be parsed (unbalanced quotes, etc.) — the
    caller then fails OPEN (allow), because a safety *floor* must not wedge the
    session; the doctrine + permission-deny still apply.
    """
    try:
        lex = shlex.shlex(command, posix=True, punctuation_chars=";&|<>")
        lex.whitespace_split = True
        return list(lex)
    except ValueError:
        return None


def _rm_invocations(tokens: list):
    """Yield (operand_tokens, inline_env) for each `rm` simple-command.

    inline_env = leading `VAR=val` assignments on that same simple command, so
    `REPO=/x rm -rf $REPO` resolves `$REPO` deterministically without executing.
    """
    segments: list = []
    cur: list = []
    for t in tokens:
        if t in _SEP_TOKENS:
            segments.append(cur)
            cur = []
        else:
            cur.append(t)
    segments.append(cur)

    for seg in segments:
        assigns: dict = {}
        i = 0
        while i < len(seg) and re.match(r"^\w+=", seg[i]):
            k, _, v = seg[i].partition("=")
            assigns[k] = v
            i += 1
        if i < len(seg) and os.path.basename(seg[i]) == "rm":
            yield seg[i + 1 :], assigns


def _flags_and_operands(tokens: list):
    """Split rm arguments into (recursive, force, operands), honoring `--`."""
    recursive = force = False
    operands: list = []
    end_flags = False
    for t in tokens:
        if not end_flags and t == "--":
            end_flags = True
            continue
        if not end_flags and t.startswith("-") and len(t) > 1:
            if t.startswith("--"):
                if t == "--recursive":
                    recursive = True
                elif t == "--force":
                    force = True
            else:
                body = t[1:]
                if "r" in body.lower():
                    recursive = True
                if "f" in body:
                    force = True
            continue
        operands.append(t)
    return recursive, force, operands


def _expand(operand: str, env: dict, home: str) -> Optional[str]:
    """Expand ~ and $VAR / ${VAR} using env (unset -> empty, like bash).

    Returns None if the operand contains command substitution — we never resolve
    (let alone execute) those; the doctrine covers that judgment case.
    """
    if _CMDSUB_RE.search(operand):
        return None
    if operand == "~":
        operand = home or operand
    elif operand.startswith("~/"):
        operand = (home or "~") + operand[1:]

    def repl(m: "re.Match") -> str:
        name = m.group(1) or m.group(2)
        return env.get(name, "")

    return _VAR_RE.sub(repl, operand)


#: MSYS/Cygwin drive prefixes, as Git Bash spells them. `/c/x` and
#: `/cygdrive/c/x` both mean `C:\x` to the `rm` that actually runs.
_MSYS_DRIVE_RE = re.compile(r"^/(?:cygdrive/)?([A-Za-z])(?:/(.*))?$")


def _decode_msys_drive(path: str) -> str:
    """Rewrite a Git Bash/MSYS drive path to its Windows form. Windows only.

    `os.path.realpath` does not know this spelling: it reads the leading "/" as
    "root of the current drive" and `c` as an ordinary directory, so
    `/c/Users/x` resolved to `C:\\c\\Users\\x` — a path that does not exist.
    The guard then compared that phantom against the repo root, correctly found
    no match, and ALLOWED, while Git Bash's `rm` decoded `/c/` to `C:\\` and
    deleted the real thing. Fail-open on the one guard whose job is to fail
    closed (#3827).

    `pwd` returns this form under Git Bash, so `rm -rf $(pwd)` at the repo root
    is the live case, not a hypothetical.

    Only the single-letter drive form is translated, so ordinary POSIX paths
    (`/tmp/scratch`, `/usr/lib`) are untouched. Gated on Windows: on Linux
    `/c/foo` is a legitimate absolute path and must keep resolving as one.
    """
    if os.name != "nt":
        return path
    match = _MSYS_DRIVE_RE.match(path.replace("\\", "/"))
    if not match:
        return path
    drive, rest = match.group(1), match.group(2) or ""
    return "{}:/{}".format(drive.upper(), rest)


def _resolve(path: str, cwd: str) -> str:
    """Absolute, normalized, symlink-resolved path (read-only; never executes)."""
    path = _decode_msys_drive(path)
    if not os.path.isabs(path):
        path = os.path.join(_decode_msys_drive(cwd), path)
    return os.path.realpath(path)


def _norm(p: str) -> str:
    """Separator- and case-normalized path for comparison ONLY.

    `os.path.realpath` returns native separators, so on Windows every path here
    is backslash-delimited. The containment test below used a hardcoded "/",
    which meant it never matched on Windows and the guard silently allowed
    `rm -rf /`, `rm -rf $HOME` and `rm -rf <repo root>` — fail-OPEN on a safety
    floor. Windows paths are also case-insensitive, so compare case-folded there.
    """
    p = p.replace("\\", "/")
    return p.lower() if os.name == "nt" else p


def _is_ancestor_or_equal(a: str, b: str) -> bool:
    """True if `a` is `b` or an ancestor directory of `b`."""
    a = _norm(a).rstrip("/") or "/"
    b = _norm(b).rstrip("/") or "/"
    return a == b or b.startswith(a + "/")


def _danger(p: str, home: str, repo_root: Optional[str], project_root: str = "") -> Optional[str]:
    pn = _norm(p)
    # A bare drive root ("c:/") is the Windows equivalent of "/" — both name an
    # entire filesystem. `rm -rf /` under Git Bash resolves to the MSYS install
    # root, which is equally catastrophic.
    if pn in ("/", "//") or re.fullmatch(r"[A-Za-z]:/?", pn):
        return "the root filesystem ({})".format(p)
    if home:
        home_r = os.path.realpath(home)
        if _is_ancestor_or_equal(p, home_r):
            return "your home directory ({})".format(home_r)
    if repo_root:
        repo_r = os.path.realpath(repo_root)
        if _is_ancestor_or_equal(p, repo_r):
            return "the repository root ({})".format(repo_r)
    if project_root:
        # The configured project (CLAUDE_PROJECT_DIR), protected even when the
        # hook runs outside it, where cwd-based discovery cannot see it.
        project_r = os.path.realpath(project_root)
        if _is_ancestor_or_equal(p, project_r):
            return "the project root ({})".format(project_r)
    if os.path.basename(pn.rstrip("/")) == ".git":
        return "a .git admin directory ({})".format(p)
    if repo_root is None:
        # Unknown root: p might be it, so this delete cannot be decided.
        raise RootUnknown(p)
    return None


def evaluate(
    command: str,
    *,
    cwd: str,
    env: Optional[dict] = None,
    home: Optional[str] = None,
    repo_root: Optional[str] = None,
    resolve_root: Optional[Callable[[], Optional[str]]] = None,
    project_root: str = "",
) -> Optional[str]:
    """Return a human-readable deny reason if `command` contains a catastrophic
    recursive+force `rm`, else None. Pure analysis — never executes anything.

    repo_root is a known root ("" for none). resolve_root, when given, is a
    lazy lookup used instead: called at most once, and only for a
    recursive+force rm that has operands. The root is unknown when it returns
    None. With the root unknown, any recursive+force
    target that is not denied for another reason, including an operand that
    cannot be resolved without executing it, raises RootUnknown. Commands
    without a recursive+force rm never trigger the lookup.
    """
    if not command or "rm" not in command:
        return None
    env = dict(env) if env is not None else dict(os.environ)
    home = home if home is not None else env.get("HOME", "")
    fixed_root = repo_root or ""
    looked_up: list = []

    def root() -> Optional[str]:
        if resolve_root is None:
            return fixed_root
        if not looked_up:
            looked_up.append(resolve_root())
        return looked_up[0]

    tokens = _tokenize(command)
    if tokens is None:
        return None  # unparseable -> fail open (doctrine + deny-glob still apply)

    for operand_tokens, inline_env in _rm_invocations(tokens):
        recursive, force, operands = _flags_and_operands(operand_tokens)
        if not (recursive and force):
            continue
        merged_env = dict(env)
        merged_env.update(inline_env)
        for op in operands:
            expanded = _expand(op, merged_env, home)
            if expanded is None:
                # Command substitution: never executed, so its target is
                # unknown. With a known root the doctrine covers it; with an
                # unknown root it might be the root, so it is undecidable.
                if root() is None:
                    raise RootUnknown(op)
                continue
            # Check the operand itself, plus the directory it globs (`/*`, `~/*`).
            candidates = [expanded]
            if expanded.endswith("*"):
                candidates.append(os.path.dirname(expanded) or ".")
            for cand in candidates:
                resolved = _resolve(cand, cwd)
                reason = _danger(resolved, home, root(), project_root)
                if reason:
                    return "'{}' resolves to {}".format(op, reason)
    return None


def _may_be_in_a_repo(cwd: str) -> bool:
    """True unless no ancestor of cwd can hold a repository marker.

    Deliberately independent of git (and of git's locale-dependent messages):
    walks up looking for a `.git` entry. An ancestor whose `.git` cannot be
    checked (permission error) counts as "may be a repo", never "no repo".
    """
    if os.environ.get("GIT_DIR") or os.environ.get("GIT_WORK_TREE"):
        return True
    d = os.path.realpath(cwd)
    while True:
        try:
            os.lstat(os.path.join(d, ".git"))
            return True
        except (FileNotFoundError, NotADirectoryError):
            pass
        except OSError:
            return True
        parent = os.path.dirname(d)
        if parent == d:
            return False
        d = parent


def _root_contains_cwd(root: str, cwd: str) -> bool:
    """True only if git's answer is an absolute path that contains cwd once
    both are resolved (#6256 r2). Inherited GIT_DIR/GIT_WORK_TREE can make git
    report a different worktree, and extra output lines yield a path that names
    nothing; neither may stand in for the checkout the hook runs in. (An
    ancestor of an existing cwd is always an existing directory, so no separate
    directory test is needed.)"""
    try:
        if not os.path.isabs(root):
            return False
        return _is_ancestor_or_equal(os.path.realpath(root), os.path.realpath(cwd))
    except (OSError, ValueError):
        return False


def _nearer_marker(root: str, cwd: str) -> bool:
    """True if a directory between cwd (inclusive) and root (exclusive) holds a
    `.git` entry, or one cannot be checked (#6256 r3). Git's own discovery
    stops at the nearest marker, so an answer above one comes from inherited
    settings (GIT_DIR/GIT_WORK_TREE) naming an enclosing worktree, and would
    hide the nearer checkout. A linked worktree's `.git` is a file; lstat sees
    both kinds."""
    root_r = _norm(os.path.realpath(root)).rstrip("/") or "/"
    d = os.path.realpath(cwd)
    while (_norm(d).rstrip("/") or "/") != root_r:
        try:
            os.lstat(os.path.join(d, ".git"))
            return True
        except (FileNotFoundError, NotADirectoryError):
            pass
        except OSError:
            return True
        parent = os.path.dirname(d)
        if parent == d:
            return True  # never reached root: not a containing answer
        d = parent
    return False


def _git_toplevel(cwd: str) -> Optional[str]:
    """The repository root; "" when cwd is confirmed outside any repository;
    None when the lookup failed (error, timeout, git missing, or an answer
    that does not contain cwd) inside what may be a repository (#6252)."""
    try:
        out = subprocess.run(
            ["git", "rev-parse", "--show-toplevel"],
            cwd=cwd,
            capture_output=True,
            timeout=5,
        )
        if out.returncode == 0:
            # Remove only the record terminator: a path may legitimately end
            # in whitespace. Bytes are decoded with the filesystem codec.
            raw = out.stdout[:-1] if out.stdout.endswith(b"\n") else out.stdout
            if os.name == "nt" and raw.endswith(b"\r"):
                # A CRLF terminator; a CR can never end a Windows file name.
                raw = raw[:-1]
            # Empty output decodes to "", which is not absolute, so it fails
            # the containment check like any other unusable answer.
            root = os.fsdecode(raw)
            if _root_contains_cwd(root, cwd) and not _nearer_marker(root, cwd):
                return root
    except (OSError, subprocess.SubprocessError, ValueError):
        # ValueError covers UnicodeDecodeError from an undecodable path.
        pass
    return None if _may_be_in_a_repo(cwd) else ""


def _project_root() -> str:
    """The configured project directory, if it is an absolute path; "" otherwise."""
    p = os.environ.get("CLAUDE_PROJECT_DIR", "")
    return p if os.path.isabs(p) else ""


def main() -> int:
    command = sys.stdin.read()
    if not command.strip():
        return 0
    cwd = os.getcwd()
    try:
        reason = evaluate(
            command,
            cwd=cwd,
            env=dict(os.environ),
            home=os.environ.get("HOME", ""),
            resolve_root=lambda: _git_toplevel(cwd),
            project_root=_project_root(),
        )
    except RootUnknown as exc:
        print(
            "rm_guard.py: could not establish the repository root for "
            + cwd
            + " (git rev-parse failed or timed out), so a recursive+force delete of "
            + str(exc)
            + " might target it; refusing to decide.",
            file=sys.stderr,
        )
        return 3
    if reason:
        msg = (
            "Blocked by tools/hooks/rm-guard.sh: this recursive+force `rm` targets "
            + reason
            + ". Print and confirm the exact resolved absolute path first "
            + "(see .claude/rules/dangerous-commands-safety.md), target a specific "
            + "subdirectory, or set MIRA_ALLOW_RM=1 per-shell if this is truly intended."
        )
        print(
            json.dumps(
                {
                    "hookSpecificOutput": {
                        "hookEventName": "PreToolUse",
                        "permissionDecision": "deny",
                        "permissionDecisionReason": msg,
                    }
                }
            )
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
