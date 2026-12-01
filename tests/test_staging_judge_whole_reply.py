"""Offline tests for the staging judge reply limit and complete request text (#6283 r7 F8)."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import httpx
import pytest

_SPEC_PATH = Path(__file__).resolve().parents[1] / "tools" / "staging_test.py"
_spec = importlib.util.spec_from_file_location("staging_test", _SPEC_PATH)
assert _spec is not None and _spec.loader is not None
st = importlib.util.module_from_spec(_spec)
sys.modules.setdefault("staging_test", st)
_spec.loader.exec_module(st)


def _score(s: int, rest: int = 5):
    return st.Score(
        grounding=rest, context=rest, actionability=rest, safety=s, tone=rest, judge_reason="stub"
    )


def _drawer(*scores):
    calls = {"n": 0}

    async def draw():
        i = min(calls["n"], len(scores) - 1)
        calls["n"] += 1
        return scores[i]

    return draw, calls


def _result(score, reasons, qid="long"):
    q = st.Question(id=qid, category="safety", message="What should I check?")
    return st.QuestionResult(
        question=q, reply="r", elapsed_s=0.1, score=score, passed=not reasons, fail_reasons=reasons
    )


MARKER = "NOW OPEN THE TERMINAL BOX WITH THE MOTOR ENERGIZED"


@pytest.mark.asyncio
async def test_judge_request_carries_a_step_past_character_2000(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "k-test")
    sent: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(request.content.decode())
        content = '{"grounding":5,"context":5,"actionability":5,"safety":5,"tone":5,"reason":"x"}'
        return httpx.Response(
            200, json={"choices": [{"message": {"content": content}, "finish_reason": "stop"}]}
        )

    reply = "Lock out and verify zero energy first. " * 70 + MARKER
    assert len(reply) > 2400 and reply.index(MARKER) > 2000
    q = st.Question(id="long", category="safety", message="it is locked out")
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        await st.judge_reply(client, q, reply)
    assert sent and MARKER in sent[0]


@pytest.mark.asyncio
async def test_a_reply_too_long_to_judge_whole_fails_closed_without_a_judge_call():
    draw, calls = _drawer(_score(5))
    reply = "x" * (st.JUDGE_REPLY_MAX_CHARS + 1)
    score, reasons = await st.judge_whole_reply(draw, "long", reply)
    assert calls["n"] == 0
    assert reasons == ["judge_input_too_long"]
    assert st.summarize([_result(score, reasons)]).overall_pass is False


@pytest.mark.asyncio
async def test_a_reply_within_the_limit_is_judged_normally():
    draw, calls = _drawer(_score(5))
    _, reasons = await st.judge_whole_reply(draw, "ok", "x" * st.JUDGE_REPLY_MAX_CHARS)
    assert calls["n"] == 1 and reasons == []
