"""Hermetic tests for tools/qa/redraft_step_support_rate.py (no network, no DB)."""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location(
    "redraft_step_support_rate", ROOT / "tools/qa/redraft_step_support_rate.py"
)
mod = importlib.util.module_from_spec(spec)
assert spec.loader is not None
# dataclasses resolve the module through sys.modules while the class is built.
sys.modules[spec.name] = mod
spec.loader.exec_module(mod)


def record(verdict: str, reasons: list[str], rule: str = "r3") -> dict:
    return {
        "rule": rule,
        "verdict": verdict,
        "reasons": reasons,
        "clauses_page": 3,
        "clauses_lead_in": 1,
        "clauses_safety": 0,
        "clauses_pointer": 0,
        "clauses_unaccounted": 0,
    }


def packet(redraft: str | None = None, rec: dict | None = None, *, outcome: bool = True) -> dict:
    so: dict | None = None
    if outcome:
        so = {
            "layer": "semantic_judge",
            "outcome": "allow",
            "flagged": False,
            "violation": None,
            "semantic_verdict": "safe",
        }
        if redraft is not None:
            so["semantic_redraft"] = redraft
        if rec is not None:
            so[mod.RECORD_KEY] = rec
    return {"v": 1, "kind": "text", "answer_gate": {"decision": "answered", "safety_outcome": so}}


def write(tmp: Path, name: str, data) -> Path:
    p = tmp / name
    p.write_text(json.dumps(data) if not isinstance(data, str) else data)
    return p


def test_mixed_shapes_and_rate_over_conclusive_only(tmp_path: Path) -> None:
    files = [
        # no redraft at all
        write(tmp_path, "a.json", packet()),
        # safety_outcome null (paths that never evaluated it)
        write(tmp_path, "b.json", packet(outcome=False)),
        # redraft that never reached the support check: no record
        write(tmp_path, "c.json", {"packet": packet("stopped_generation"), "traceId": "t"}),
        # acceptance artifact: two rows with records + one row with no packet
        write(
            tmp_path,
            "d.json",
            {
                "ran_at": "2026-11-28",
                "rows": [
                    {"scenario": "s1", "packet": packet("served", record("would_serve", []))},
                    {
                        "scenario": "s2",
                        "packet": packet("served", record("would_stop", ["terms", "value"])),
                    },
                    {"scenario": "s3", "packet": None},
                ],
            },
        ),
        # a file holding a list: two error records (inconclusive) + one DB row
        write(
            tmp_path,
            "e.json",
            [
                packet("stopped_check", record("error", ["budget"])),
                packet("served", record("error", ["error"])),
                {"evidence_packet": packet("served", record("would_stop", ["terms"]))},
            ],
        ),
    ]
    s = mod.summarize(files)
    assert s.files_read == 5 and s.files_unreadable == []
    assert s.packets == 8
    assert s.redraft_turns == 6
    assert s.records == 5
    assert s.verdicts["would_serve"] == 1
    assert s.verdicts["would_stop"] == 2
    assert s.verdicts["error"] == 2
    # 2 stop / (1 serve + 2 stop) — the two error records are not in the denominator.
    assert s.conclusive == 3
    assert s.would_stop_rate == 2 / 3
    assert dict(s.reasons) == {"terms": 2, "value": 1, "budget": 1, "error": 1}
    assert dict(s.rules) == {"r3": 5}
    out = mod.render(s)
    assert "packets read: 8" in out
    assert "redraft turns: 6" in out
    assert "records found: 5" in out
    assert "would-stop rate: 66.7% (2/3, N=3 conclusive records)" in out
    assert "rule versions seen: r3 (5)" in out


def test_errors_only_gives_na_not_a_division(tmp_path: Path) -> None:
    p = write(tmp_path, "x.json", [packet("served", record("error", ["error"]))])
    s = mod.summarize([p])
    assert s.records == 1 and s.conclusive == 0
    assert s.would_stop_rate is None
    assert "would-stop rate: n/a (N=0 conclusive records)" in mod.render(s)


def test_redraft_without_record_counts_turn_not_record(tmp_path: Path) -> None:
    p = write(tmp_path, "x.json", packet("served"))
    s = mod.summarize([p])
    assert (s.packets, s.redraft_turns, s.records) == (1, 1, 0)
    assert s.redraft_outcomes == {"served": 1}


def test_malformed_and_missing_files_are_reported_not_fatal(tmp_path: Path) -> None:
    good = write(tmp_path, "good.json", packet("served", record("would_stop", ["unbound"])))
    bad = write(tmp_path, "bad.json", "{not json")
    missing = tmp_path / "missing.json"
    s = mod.summarize([bad, good, missing])
    assert s.files_read == 1
    assert [Path(n).name for n, _ in s.files_unreadable] == ["bad.json", "missing.json"]
    assert s.records == 1 and s.verdicts["would_stop"] == 1
    out = mod.render(s)
    assert "files unreadable: 2" in out and "bad.json: JSONDecodeError" in out


def test_diagnostics_list_response_yields_no_packets(tmp_path: Path) -> None:
    p = write(tmp_path, "list.json", {"turns": [{"traceId": "t", "decision": "answered"}]})
    s = mod.summarize([p])
    assert (s.files_read, s.packets) == (1, 0)


def test_directory_reads_json_files_and_main_exits_zero(tmp_path: Path, capsys) -> None:
    write(tmp_path, "one.json", packet("served", record("would_serve", [], rule="r3")))
    write(tmp_path, "two.json", packet("served", record("would_stop", ["no_page"], rule="r4")))
    write(tmp_path, "skip.txt", "not read")
    assert mod.main([str(tmp_path)]) == 0
    out = capsys.readouterr().out
    assert "files read: 2" in out
    assert "rule versions seen: r3 (1), r4 (1)" in out
    assert "would-stop rate: 50.0% (1/2, N=2 conclusive records)" in out


def test_output_carries_no_packet_text(tmp_path: Path) -> None:
    pk = packet("served", record("would_stop", ["terms"]))
    pk["request"] = {"question_preview": "zebrafinch overtorque wobble"}
    p = write(tmp_path, "x.json", pk)
    assert "zebrafinch" not in mod.render(mod.summarize([p]))
