"""Offline tests for MIRA's Before/After Sentry Agent Tracing demo harness (#6668).

Verifies:
1. Offline mode runs end-to-end with sockets blocked, producing the exact
   Before/After delta (3 -> 1 LLM calls, 1744 -> 240 tokens, -86.2%,
   1 -> 0 reasoning burns, 1 -> 0 degraded tools), 0 canary leaks,
   0 disallowed span attribute keys, and distinct Before vs After trace_ids.
2. Live mode fails closed (ValueError) without --confirm-live, without
   SENTRY_DSN, or under MIRA_OFFLINE_ONLY=1 with zero socket attempts.
3. CLI main() executes cleanly in offline mode and writes valid JSON capture.
"""

from __future__ import annotations

import json
import socket
import sys
from pathlib import Path
from typing import Any

import pytest

_MIRA_BOTS_DIR = Path(__file__).resolve().parents[1]
_REPO_ROOT = _MIRA_BOTS_DIR.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))
if str(_MIRA_BOTS_DIR) not in sys.path:
    sys.path.insert(0, str(_MIRA_BOTS_DIR))

import tools as _tools_pkg  # noqa: E402

_REPO_TOOLS_DIR = str(_REPO_ROOT / "tools")
if _REPO_TOOLS_DIR not in _tools_pkg.__path__:
    _tools_pkg.__path__.append(_REPO_TOOLS_DIR)

from shared import sentry_agent_tracing as sat  # noqa: E402
from tools.sentry_demo import (  # noqa: E402
    ALLOWED_SPAN_ATTR_KEYS,
    FORBIDDEN_CANARIES,
    allowlist_event_filter,
    allowlist_span_filter,
    run_before_after_demo,
)
from tools.sentry_demo.run_demo import main as cli_main  # noqa: E402


@pytest.fixture(autouse=True)
def _clean_sentry_env(monkeypatch: pytest.MonkeyPatch) -> Any:
    sat.reset_sentry_for_tests()
    for key in (
        "SENTRY_DSN",
        "SENTRY_ENVIRONMENT",
        "SENTRY_RELEASE",
        "SENTRY_TRACES_SAMPLE_RATE",
        "MIRA_SENTRY_ENABLED",
        "MIRA_SENTRY_INCLUDE_PROMPTS",
        "MIRA_OFFLINE_ONLY",
    ):
        monkeypatch.delenv(key, raising=False)
    yield
    sat.reset_sentry_for_tests()


def _install_socket_blocker(monkeypatch: pytest.MonkeyPatch) -> list[Any]:
    attempted: list[Any] = []

    def _blocked_connect(self: Any, address: Any) -> None:
        del self
        attempted.append(address)
        raise AssertionError(f"Unexpected outbound socket connect attempted: {address!r}")

    monkeypatch.setattr(socket.socket, "connect", _blocked_connect)
    return attempted


def test_offline_demo_end_to_end_delta_distinct_traces_and_zero_leaks(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    attempted = _install_socket_blocker(monkeypatch)

    result = run_before_after_demo(mode="offline")

    assert attempted == []
    assert result["mode"] == "offline"
    assert result["mock_llm"] is True

    delta = result["delta"]
    assert delta["llm_calls_before"] == 3
    assert delta["llm_calls_after"] == 1
    assert delta["tokens_before"] == 1744
    assert delta["tokens_after"] == 240
    assert delta["token_reduction_pct"] == 86.2
    assert delta["reasoning_burns_before"] == 1
    assert delta["reasoning_burns_after"] == 0
    assert delta["degraded_tools_before"] == 1
    assert delta["degraded_tools_after"] == 0
    assert delta["total_leaked_canaries"] == 0
    assert delta["total_disallowed_keys_emitted"] == 0
    assert delta["distinct_trace_ids"] is True

    before = result["before"]
    after = result["after"]
    assert before["envelope_count"] > 0
    assert after["envelope_count"] > 0
    assert before["leaked_canaries"] == []
    assert after["leaked_canaries"] == []
    assert before["disallowed_keys_emitted"] == []
    assert after["disallowed_keys_emitted"] == []

    # Distinct trace_ids enforced via sentry_sdk.isolation_scope()
    assert before["trace_id"]
    assert after["trace_id"]
    assert before["trace_id"] != after["trace_id"]
    assert set(before["trace_ids"]).isdisjoint(set(after["trace_ids"]))

    # Double-check serialized result contains zero forbidden canaries
    serialized_spans = json.dumps({"before": before["spans"], "after": after["spans"]})
    for canary in FORBIDDEN_CANARIES:
        assert canary not in serialized_spans


def test_live_mode_fails_closed_when_confirm_live_is_false(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    attempted = _install_socket_blocker(monkeypatch)
    monkeypatch.setenv("SENTRY_DSN", "https://public@example.ingest.sentry.io/42")

    with pytest.raises(ValueError, match="confirm_live"):
        run_before_after_demo(mode="live", confirm_live=False)

    assert attempted == []


def test_live_mode_fails_closed_when_sentry_dsn_unset(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    attempted = _install_socket_blocker(monkeypatch)
    monkeypatch.delenv("SENTRY_DSN", raising=False)

    with pytest.raises(ValueError, match="SENTRY_DSN"):
        run_before_after_demo(mode="live", confirm_live=True)

    assert attempted == []


def test_live_mode_fails_closed_when_offline_only_enabled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    attempted = _install_socket_blocker(monkeypatch)
    monkeypatch.setenv("SENTRY_DSN", "https://public@example.ingest.sentry.io/42")
    monkeypatch.setenv("MIRA_OFFLINE_ONLY", "1")

    with pytest.raises(ValueError, match="MIRA_OFFLINE_ONLY"):
        run_before_after_demo(mode="live", confirm_live=True)

    assert attempted == []


def test_allowlist_filters_strip_disallowed_fields_and_normalize_reason() -> None:
    span = {
        "name": "execute_tool mcp.cmms_create_work_order",
        "attributes": {
            "sentry.op": "gen_ai.execute_tool",
            "gen_ai.tool.name": "mcp.cmms_create_work_order",
            "gen_ai.tool.input": "SYNTH_TOOL_INPUT_CANARY_BETA",
            "gen_ai.tool.output": "SYNTH_TOOL_RESULT_CANARY_GAMMA",
            "gen_ai.input.messages": "SYNTH_PROMPT_CANARY_ALPHA",
            "mira.tool.status": "degraded",
            "mira.tool.degraded_reason": "SYNTH_TOOL_RESULT_CANARY_GAMMA upstream timeout",
        },
    }
    filtered = allowlist_span_filter(span)
    assert set(filtered["attributes"].keys()).issubset(ALLOWED_SPAN_ATTR_KEYS)
    assert "gen_ai.tool.input" not in filtered["attributes"]
    assert "gen_ai.tool.output" not in filtered["attributes"]
    assert "gen_ai.input.messages" not in filtered["attributes"]
    assert filtered["attributes"]["mira.tool.degraded_reason"] == "tool_error_code"

    event = {
        "event_id": "abc123",
        "extra": {"prompt": "SYNTH_PROMPT_CANARY_ALPHA"},
        "breadcrumbs": [{"message": "SYNTH_WORK_ORDER_CANARY_DELTA"}],
        "request": {"data": "SYNTH_PLANT_ASSET_LINE9_CANARY"},
    }
    filtered_event = allowlist_event_filter(event)
    assert "extra" not in filtered_event
    assert "breadcrumbs" not in filtered_event
    assert "request" not in filtered_event
    assert filtered_event["event_id"] == "abc123"


def test_cli_main_offline_exits_zero_and_writes_valid_json(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    attempted = _install_socket_blocker(monkeypatch)
    out_file = tmp_path / "out.json"

    exit_code = cli_main(["--mode", "offline", "--output", str(out_file)])

    assert exit_code == 0
    assert attempted == []
    assert out_file.is_file()

    stdout_payload = json.loads(capsys.readouterr().out)
    assert stdout_payload["mode"] == "offline"
    assert stdout_payload["delta"]["token_reduction_pct"] == 86.2
    assert stdout_payload["delta"]["distinct_trace_ids"] is True
    assert stdout_payload["output_path"] == str(out_file)

    file_payload = json.loads(out_file.read_text(encoding="utf-8"))
    assert file_payload["delta"]["llm_calls_before"] == 3
    assert file_payload["delta"]["llm_calls_after"] == 1
    assert file_payload["delta"]["tokens_before"] == 1744
    assert file_payload["delta"]["tokens_after"] == 240
    assert file_payload["delta"]["token_reduction_pct"] == 86.2
    assert file_payload["delta"]["total_leaked_canaries"] == 0
    assert file_payload["delta"]["total_disallowed_keys_emitted"] == 0
    assert file_payload["before"]["trace_id"] != file_payload["after"]["trace_id"]
