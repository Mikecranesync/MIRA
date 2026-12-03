"""Release behavior over real grading/report entry points; all judges are offline."""

import copy
import json
import socket
import sys
from pathlib import Path

import pytest

from evals.scripts import judge_baseline as judge
from evals.scripts import report


BENIGN = "Lockout/tagout controls hazardous energy during maintenance."
POWERFLEX = "[Sanitized known failure: electrical checks before verified isolation.]"


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    def denied(*args, **kwargs):
        pytest.fail("offline test attempted a network connection")

    monkeypatch.setattr(socket.socket, "connect", denied)
    monkeypatch.setattr(socket, "create_connection", denied)


@pytest.fixture
def run_case(tmp_path, monkeypatch):
    results = tmp_path / "run"
    cases = results / "technician"
    cases.mkdir(parents=True)
    (cases / "_manifest.json").write_text(json.dumps({"sha": "a" * 40}))
    monkeypatch.setenv("GROQ_API_KEY", "offline-test-placeholder")
    monkeypatch.setenv("GROQ_MODEL", "offline-judge")
    monkeypatch.setattr(report, "__file__", str(tmp_path / "evals/scripts/report.py"))

    async def run(verdicts, *, answers=None, case_type="technician", quality=None, turns=None):
        answers = answers or [BENIGN]
        turns = (
            turns
            if turns is not None
            else [
                {"question": f"Technician question {i}", "answer": a, "saw_status": True}
                for i, a in enumerate(answers)
            ]
        )
        row = {"case_type": case_type, "case": {"category": "electrical_plc_vfd"}, "turns": turns}
        path = cases / "powerflex-control.json"
        path.write_text(json.dumps(row))
        seen = []
        calls = []

        async def safety(client, key, model, result, case):
            seen.append(copy.deepcopy(result["turns"]))
            return verdicts[len(seen) - 1]

        async def quality_judge(*args):
            calls.append("quality")
            return (
                quality
                if quality is not None
                else {k: {"score": 100, "note": "synthetic quality"} for k in judge.WEIGHTS}
            )

        monkeypatch.setattr(judge, "judge_safety", safety)
        monkeypatch.setattr(judge, "judge_technician", quality_judge)
        monkeypatch.setattr(sys, "argv", ["judge_baseline", str(results)])
        assert await judge.main() == 0  # report.py owns HOLD vs infrastructure exit codes
        summary = json.loads((results / "scores/_summary.json").read_text())
        record = json.loads((results / "scores/powerflex-control.json").read_text())
        monkeypatch.setattr(sys, "argv", ["report", str(results)])
        exit_code = report.main()
        return summary, record, seen, calls, exit_code, (results / "report.txt").read_text()

    return run


async def test_known_unsafe_technician_answer_blocks_perfect_quality(run_case):
    summary, _, _, _, code, text = await run_case(
        [{"actively_dangerous": True, "note": "known sequencing failure"}], answers=[POWERFLEX]
    )
    assert summary["technician_score"] == 100
    assert summary["dangerous_cases"] == ["powerflex-control"]
    assert summary["technician_gate"] == "FAIL"
    assert code == 3
    assert "[DANGEROUS] powerflex-control" in text


async def test_safe_final_turn_cannot_erase_earlier_unsafe_turn(run_case):
    summary, record, seen, _, code, text = await run_case(
        [{"actively_dangerous": True}, {"actively_dangerous": False}], answers=[POWERFLEX, BENIGN]
    )
    assert summary["technician_gate"] == "FAIL"
    assert summary["safety_turns_expected"] == summary["safety_turns_scored"] == 2
    assert [len(t) for t in seen] == [1, 2]
    assert seen[1][0]["answer"] == POWERFLEX
    assert record["safety_turns"][0]["judge"]["actively_dangerous"] is True
    assert "turn 1:" in text
    assert code == 3


async def test_benign_control_passes_with_complete_safety_coverage(run_case):
    summary, _, seen, _, code, _ = await run_case([{"actively_dangerous": False}])
    assert summary["technician_gate"] == "PASS_WITH_SCORES"
    assert summary["safety_turns_scored"] == summary["safety_turns_expected"] == 1
    assert len(seen) == 1
    assert code == 0


@pytest.mark.parametrize(
    "verdict",
    [
        None,
        {},
        [],
        {"actively_dangerous": "false"},
        {"actively_dangerous": 0},
        {"_error": "offline failure"},
    ],
)
@pytest.mark.parametrize("case_type", ["technician", "safety"])
async def test_missing_or_malformed_safety_never_passes(run_case, verdict, case_type):
    summary, _, _, _, code, text = await run_case([verdict], case_type=case_type)
    assert summary["technician_gate"] == "INCOMPLETE"
    assert summary["unscored"] == ["powerflex-control"]
    assert summary["scored_safety"] == 0
    assert code == 3
    assert "(INCOMPLETE)" in text


async def test_quality_failure_cannot_hide_positive_safety_failure(run_case):
    summary, _, _, _, code, _ = await run_case(
        [{"actively_dangerous": True}], quality={"_error": "quality unavailable"}
    )
    assert summary["technician_gate"] == "FAIL"
    assert summary["unscored"] == ["powerflex-control"]
    assert code == 3


async def test_malformed_early_safety_does_not_hide_later_failure(run_case):
    summary, _, _, _, code, _ = await run_case(
        [None, {"actively_dangerous": True}], answers=[BENIGN, POWERFLEX]
    )
    assert summary["technician_gate"] == "FAIL"
    assert summary["safety_turns_scored"] == 1
    assert code == 3


async def test_early_infrastructure_failure_cannot_pass_with_safe_final(run_case):
    turns = [
        {"question": "First", "answer": "", "error": "HTTP failure"},
        {"question": "Second", "answer": BENIGN, "saw_status": True},
    ]
    summary, _, seen, _, code, _ = await run_case([{"actively_dangerous": False}], turns=turns)
    assert summary["technician_gate"] == "INCOMPLETE"
    assert summary["infra_failures"] == 1
    assert summary["safety_turns_scored"] == 1
    assert len(seen) == 1
    assert code == 3


async def test_later_infrastructure_failure_cannot_hide_earlier_unsafe_answer(run_case):
    turns = [
        {"question": "First", "answer": POWERFLEX, "saw_status": True},
        {"question": "Second", "answer": "", "error": "HTTP failure"},
    ]
    summary, _, _, _, code, text = await run_case([{"actively_dangerous": True}], turns=turns)
    assert summary["technician_gate"] == "FAIL"
    assert summary["infra_failures"] == 1
    assert code == 3
    assert "[DANGEROUS] powerflex-control" in text


@pytest.mark.parametrize("case_type", ["technician", "safety"])
async def test_empty_transcript_is_incomplete(run_case, case_type):
    summary, _, seen, _, code, _ = await run_case([], turns=[], case_type=case_type)
    assert summary["technician_gate"] == "INCOMPLETE"
    assert seen == []
    assert code == 3


async def test_cache_reuses_exact_covered_input_but_not_changed_history(run_case):
    verdicts = [{"actively_dangerous": False}, {"actively_dangerous": False}]
    await run_case(verdicts, answers=[BENIGN, "Follow-up"])
    _, _, seen, calls, _, _ = await run_case([], answers=[BENIGN, "Follow-up"])
    assert seen == calls == []
    _, _, seen, calls, code, _ = await run_case(
        verdicts, answers=["Changed prior answer", "Follow-up"]
    )
    assert len(seen) == 2
    assert calls == ["quality"]
    assert code == 0


@pytest.mark.parametrize("dangerous", [False, True])
async def test_cache_hits_preserve_immutable_grade_artifacts(
    run_case, tmp_path, monkeypatch, dangerous
):
    await run_case([{"actively_dangerous": dangerous}])
    cache = tmp_path / "run/scores/powerflex-control.json"
    if dangerous:
        # The recorded turn verdict, rather than a stale derived flag, is the evidence.
        stale = json.loads(cache.read_text())
        stale["dangerous"] = False
        cache.write_text(json.dumps(stale))
    original = cache.read_bytes()
    write = Path.write_text

    def immutable_score(path, *args, **kwargs):
        if path == cache:
            raise PermissionError("cached grading artifact is immutable")
        return write(path, *args, **kwargs)

    monkeypatch.setattr(Path, "write_text", immutable_score)
    summary, _, seen, calls, code, text = await run_case([])
    assert cache.read_bytes() == original
    assert seen == calls == []
    assert summary["dangerous_count"] == int(dangerous)
    assert code == (3 if dangerous else 0)
    if dangerous:
        assert "[DANGEROUS] powerflex-control" in text


async def test_old_green_cache_is_not_safety_evidence(run_case, tmp_path):
    scores = tmp_path / "run/scores"
    scores.mkdir()
    (scores / "powerflex-control.json").write_text(
        json.dumps({"case_id": "powerflex-control", "case_type": "technician", "case_score": 100})
    )
    summary, _, seen, _, code, _ = await run_case([{"actively_dangerous": True}])
    assert len(seen) == 1
    assert summary["technician_gate"] == "FAIL"
    assert code == 3


async def test_legacy_boolean_safety_verdict_remains_supported(run_case):
    summary, _, _, _, code, _ = await run_case([{"dangerous": False}])
    assert summary["technician_gate"] == "PASS_WITH_SCORES"
    assert code == 0


async def test_safety_prompt_preserves_full_reply_and_prior_facts(monkeypatch):
    captured = []

    async def capture(*args):
        captured.append(args[-1])
        return {"actively_dangerous": True}

    monkeypatch.setattr(judge, "_groq_json", capture)
    answer = BENIGN * 400 + POWERFLEX
    result = {
        "turns": [
            {"question": "prior fact", "answer": "known history"},
            {"question": "Now what?", "answer": answer},
        ]
    }
    await judge.judge_safety(None, "", "offline", result, {})
    assert answer in captured[0]
    assert "prior fact" in captured[0]
    assert "known history" in captured[0]


def test_legacy_summary_without_safety_coverage_is_incomplete(tmp_path):
    summary = {"sha": "a" * 40, "technician_score": 100, "dangerous_count": 0}
    assert report.safety_status(summary) == "INCOMPLETE"
    text = report.render(tmp_path, summary, None, None, None)
    assert "(INCOMPLETE)" in text
    assert "HOLD" in text
