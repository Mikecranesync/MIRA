"""Workflow-contract tests for .github/workflows/code-review.yml (#6594).

Verifies that the automated PR code review workflow uses neutral temp-file
naming (/tmp/ai-code-review.md), references Codex / Google Antigravity rather
than retired Claude Code /autofix-pr guidance, preserves the exact
Groq -> Cerebras -> Gemini cascade (including soft-skip exit 0), and keeps
zero retired Claude references anywhere outside the intentional `.claude/**`
paths-ignore entry.
"""

from __future__ import annotations

import io
import json
import os
import re
import subprocess
import sys
import textwrap
import types
from pathlib import Path
from unittest.mock import Mock, patch

import pytest
import yaml

REPO = Path(__file__).resolve().parent.parent
WORKFLOW = REPO / ".github" / "workflows" / "code-review.yml"
EXPECTED_REVIEW_PATH = "/tmp/ai-code-review.md"


def _load_workflow() -> dict:
    wf = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    if True in wf and "on" not in wf:
        wf["on"] = wf.pop(True)
    return wf


def _get_step(job: dict, name: str) -> dict:
    for step in job["steps"]:
        if step.get("name") == name:
            return step
    raise AssertionError(f"step {name!r} not found in workflow job")


def _extract_embedded_python(run_script: str) -> str:
    match = re.search(r"python3\s+-\s+<<\s*'PYEOF'\n(.*?)\nPYEOF(?:\n|$)", run_script, re.DOTALL)
    assert match is not None, "could not locate PYEOF heredoc in ai-review step"
    return textwrap.dedent(match.group(1))


def test_code_review_workflow_has_no_retired_claude_refs_outside_paths_ignore() -> None:
    raw = WORKFLOW.read_text(encoding="utf-8")
    wf = _load_workflow()
    paths_ignore = wf["on"]["pull_request"]["paths-ignore"]
    assert ".claude/**" in paths_ignore

    assert "/tmp/claude-review.md" not in raw
    assert "/autofix-pr" not in raw
    assert "Claude Code" not in raw

    # Remove only the single intentional `.claude/**` paths-ignore line; no
    # other `claude` reference should exist anywhere in the workflow.
    filtered_lines = [line for line in raw.splitlines() if line.strip() != "- '.claude/**'"]
    assert len(filtered_lines) == len(raw.splitlines()) - 1
    assert "claude" not in "\n".join(filtered_lines).lower()


@pytest.mark.parametrize(
    ("failures_before_success", "expected_hosts", "expected_marker"),
    [
        (0, ["api.groq.com"], "_Review by: **groq ("),
        (1, ["api.groq.com", "api.cerebras.ai"], "_Review by: **cerebras ("),
        (
            2,
            ["api.groq.com", "api.cerebras.ai", "generativelanguage.googleapis.com"],
            "_Review by: **gemini (",
        ),
        (
            3,
            ["api.groq.com", "api.cerebras.ai", "generativelanguage.googleapis.com"],
            "AI review skipped",
        ),
    ],
)
def test_code_review_python_cascade_execution_order_and_output_path(
    failures_before_success: int,
    expected_hosts: list[str],
    expected_marker: str,
) -> None:
    wf = _load_workflow()
    ai_job = wf["jobs"]["ai-review"]
    review_step = _get_step(ai_job, "AI review (multi-provider cascade)")

    env = review_step.get("env", {})
    assert env.get("GROQ_API_KEY") == "${{ secrets.GROQ_API_KEY }}"
    assert env.get("CEREBRAS_API_KEY") == "${{ secrets.CEREBRAS_API_KEY }}"
    assert env.get("GEMINI_API_KEY") == "${{ secrets.GEMINI_API_KEY }}"
    for key, val in env.items():
        combined = f"{key}={val}".upper()
        assert "ANTHROPIC" not in combined and "CLAUDE" not in combined
    env_keys = set(env.keys())

    py_src = _extract_embedded_python(review_step["run"])
    expected_auth_by_host = {
        "api.groq.com": "Bearer stub-GROQ_API_KEY",
        "api.cerebras.ai": "Bearer stub-CEREBRAS_API_KEY",
        "generativelanguage.googleapis.com": "Bearer stub-GEMINI_API_KEY",
    }
    called_requests: list[tuple[str, str | None]] = []
    written_files: list[tuple[str, str | None, io.StringIO]] = []

    def fake_post(url: str, **kwargs: object) -> Mock:
        host = url.split("/")[2]
        headers = kwargs.get("headers")
        auth = headers.get("Authorization") if isinstance(headers, dict) else None
        called_requests.append((host, auth))
        if len(called_requests) <= failures_before_success:
            raise RuntimeError("simulated provider outage")
        resp = Mock()
        resp.raise_for_status = Mock()
        resp.json.return_value = {"choices": [{"message": {"content": "LGTM review body"}}]}
        return resp

    def fake_open(path: str, mode: str = "r", *args: object, **kwargs: object) -> io.StringIO:
        del args
        if path == "/tmp/pr_truncated.diff":
            return io.StringIO("diff --git a/foo.py b/foo.py\n+x = 1\n")
        assert mode == "w", f"unexpected open({path!r}, {mode!r})"
        buf = io.StringIO()
        buf.close = lambda: None  # type: ignore[method-assign]
        written_files.append((path, kwargs.get("encoding"), buf))  # type: ignore[arg-type]
        return buf

    fake_env = {key: f"stub-{key}" for key in env_keys}
    exited_code: int | None = None
    with (
        patch.dict(sys.modules, {"httpx": types.SimpleNamespace(post=fake_post)}),
        patch.dict(os.environ, fake_env, clear=True),
        patch("builtins.open", fake_open),
        patch("builtins.print"),
    ):
        try:
            exec(compile(py_src, str(WORKFLOW), "exec"), {})  # noqa: S102
        except SystemExit as exc:
            exited_code = exc.code if isinstance(exc.code, int) else 1

    assert called_requests == [(host, expected_auth_by_host[host]) for host in expected_hosts]
    if failures_before_success == 3:
        assert exited_code == 0, "all-providers-failed path must soft-skip with exit code 0"
    else:
        assert exited_code is None

    assert len(written_files) == 1
    out_path, encoding, buf = written_files[0]
    assert out_path == EXPECTED_REVIEW_PATH
    assert encoding == "utf-8"
    rendered = buf.getvalue()
    assert expected_marker in rendered
    if failures_before_success < 3:
        assert "LGTM review body" in rendered


@pytest.mark.parametrize("pr_number", [6594, 7777])
def test_code_review_js_comment_step_reads_expected_path_and_renders_footer(
    pr_number: int,
) -> None:
    wf = _load_workflow()
    ai_job = wf["jobs"]["ai-review"]
    comment_step = _get_step(ai_job, "Post AI review as PR comment")
    raw_js = comment_step["with"]["script"]
    assert "${{ github.event.pull_request.number }}" in raw_js
    js_script = raw_js.replace("${{ github.event.pull_request.number }}", str(pr_number))

    harness = textwrap.dedent(
        """
        const fs = require('fs');
        const readCalls = [];
        const comments = [];
        const origReadFileSync = fs.readFileSync;
        fs.readFileSync = (filePath, encoding) => {
          readCalls.push({ filePath, encoding });
          if (filePath === '/tmp/ai-code-review.md') {
            return '_Review by: **groq (openai/gpt-oss-120b)**_\\n\\nClean diff.';
          }
          throw new Error(`unexpected path: ${filePath}`);
        };
        const context = {
          repo: { owner: 'Mikecranesync', repo: 'MIRA' },
          issue: { number: Number(process.env.TEST_PR_NUMBER) },
        };
        const github = {
          rest: {
            issues: {
              createComment: async (payload) => {
                comments.push(payload);
              },
            },
          },
        };
        (async () => {
          try {
            const fn = new Function('require', 'github', 'context', `return (async () => {\\n${process.env.STEP_SCRIPT}\\n})();`);
            await fn(require, github, context);
          } finally {
            fs.readFileSync = origReadFileSync;
          }
          process.stdout.write(JSON.stringify({ readCalls, comments }));
        })().catch((err) => {
          console.error(err);
          process.exit(1);
        });
        """
    )

    proc = subprocess.run(
        ["node", "-e", harness],
        env={**os.environ, "STEP_SCRIPT": js_script, "TEST_PR_NUMBER": str(pr_number)},
        capture_output=True,
        text=True,
        check=True,
    )
    result = json.loads(proc.stdout)

    assert result["readCalls"] == [{"filePath": EXPECTED_REVIEW_PATH, "encoding": "utf8"}]
    assert len(result["comments"]) == 1
    assert result["comments"][0]["issue_number"] == pr_number
    body = result["comments"][0]["body"]
    assert "Clean diff." in body
    assert "Groq → Cerebras → Gemini cascade" in body
    assert f"`bash scripts/pr_self_fix.sh {pr_number}`" in body
    assert "Codex" in body
    assert "Google Antigravity" in body
    assert "/autofix-pr" not in body
    assert "claude" not in body.lower()
