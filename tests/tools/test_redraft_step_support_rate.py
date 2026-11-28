"""Hermetic tests for tools/qa/redraft_step_support_rate.py (no network, no DB).

What the report must say (#6047 review, items D1-D3). Asserted on the PRINTED text, because
the printed text is what the owner reads to decide on enforcement:

  D1  The headline is about SERVED redrafts only:
          of N served redrafts with a conclusive record, K would be stopped (RATE)
      RATE is a percentage with one decimal, or ``n/a`` when N is 0. A redraft the product
      already stopped (stopped_unsupported, stopped_judge_*) is never in N or K.
      Below it, the verdicts by redraft outcome, always these four rows in this order:
          verdict by redraft outcome (would_serve / would_stop / error):
            served: A / B / C
            stopped_unsupported: A / B / C
            stopped_judge_*: A / B / C
            other: A / B / C
  D2  One turn is counted once. The key is the packet's own ``ids.turn_id``; when that is
      null or missing, its top-level ``trace_id``; a packet with neither is never dropped.
      ``packets read: N`` counts the packets KEPT; ``duplicate packets dropped: K`` the rest.
      Per file, under a ``warnings: N`` line:
          - <file>: no packet found
          - <file>: packet held as a JSON string (parsed)
          - <file>: packet held as a string that is not JSON (not read)
  D3  The fixtures pair a record only with a redraft outcome the route can produce for it
      (served, stopped_unsupported, stopped_judge_*); the one deliberate exception is the
      test of the ``other`` row.
"""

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

TABLE_HEADER = "verdict by redraft outcome (would_serve / would_stop / error):"
NO_PACKET = "no packet found"
STRING_PARSED = "packet held as a JSON string (parsed)"
STRING_NOT_JSON = "packet held as a string that is not JSON (not read)"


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


def packet(
    redraft: str | None = None,
    rec: dict | None = None,
    *,
    outcome: bool = True,
    turn_id: str | None = None,
    trace_id: str | None = None,
) -> dict:
    """A turn packet. With no ``turn_id`` and no ``trace_id`` it has no identity at all."""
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
    return {
        "v": "2",
        "kind": "chat",
        "trace_id": trace_id,
        "ids": {"tenant_id": "t", "turn_id": turn_id, "client_request_id": None},
        "answer_gate": {"decision": "answered", "safety_outcome": so},
    }


def write(tmp: Path, name: str, data) -> Path:
    p = tmp / name
    p.write_text(json.dumps(data) if not isinstance(data, str) else data)
    return p


def report(paths: list[Path]) -> str:
    return mod.render(mod.summarize(paths))


def lines_of(out: str) -> list[str]:
    return out.splitlines()


def headline(out: str) -> str:
    """The one headline line. Exactly one line of the report may be a headline."""
    found = [ln for ln in lines_of(out) if "served redrafts with a conclusive record" in ln]
    assert len(found) == 1, f"expected one headline line, found {found!r} in:\n{out}"
    return found[0].strip()


def table(out: str) -> list[str]:
    """The four rows under the table header, stripped."""
    ls = lines_of(out)
    assert ls.count(TABLE_HEADER) == 1, f"expected one table header in:\n{out}"
    at = ls.index(TABLE_HEADER)
    return [ln.strip() for ln in ls[at + 1 : at + 5]]


def warning_lines(out: str) -> list[str]:
    return [ln.strip() for ln in lines_of(out) if ln.strip().startswith("- ") and ": " in ln]


def has_warning(out: str, file_name: str, phrase: str) -> bool:
    return any(file_name in ln and ln.endswith(phrase) for ln in warning_lines(out))


# ── D1 + D3 ───────────────────────────────────────────────────────────────────


def mixed_files(tmp_path: Path) -> list[Path]:
    """Every accepted shape, and every pairing of outcome and verdict the route can write."""
    return [
        # no redraft at all
        write(tmp_path, "a.json", packet()),
        # safety_outcome null (paths that never evaluated it)
        write(tmp_path, "b.json", packet(outcome=False)),
        # a redraft that never reached the support check: no record
        write(tmp_path, "c.json", {"packet": packet("stopped_generation"), "traceId": "t"}),
        # acceptance artifact: two served rows with records + one row with no packet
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
        # a file holding a list. Redrafts the PRODUCT stopped still carry a record (they
        # reached the support check): three conclusive ones here, none of them served.
        write(
            tmp_path,
            "e.json",
            [
                packet("stopped_unsupported", record("would_stop", ["terms"])),
                packet("served", record("error", ["error"])),
                {
                    "evidence_packet": packet(
                        "stopped_judge_unsafe", record("would_stop", ["unbound"])
                    )
                },
                packet("stopped_unsupported", record("error", ["budget"])),
                packet("stopped_judge_undecided", record("would_serve", [])),
            ],
        ),
    ]


def test_mixed_shapes_headline_is_served_only_and_table_is_by_outcome(tmp_path: Path) -> None:
    s = mod.summarize(mixed_files(tmp_path))
    assert s.files_read == 5 and s.files_unreadable == []
    assert s.packets == 10
    assert s.redraft_turns == 8
    assert s.records == 7
    assert s.verdicts["would_serve"] == 2
    assert s.verdicts["would_stop"] == 3
    assert s.verdicts["error"] == 2
    assert dict(s.reasons) == {"terms": 2, "value": 1, "unbound": 1, "budget": 1, "error": 1}
    assert dict(s.rules) == {"r3": 7}
    out = mod.render(s)
    assert "packets read: 10" in out
    assert "duplicate packets dropped: 0" in out
    assert "redraft turns: 8" in out
    assert "records found: 7" in out
    assert "rule versions seen: r3 (7)" in out
    # Served redrafts: one would_serve, one would_stop, one error (inconclusive, not in N).
    # Over ALL conclusive records it would be 3 of 5 (60.0%): that is NOT the headline.
    assert (
        headline(out) == "of 2 served redrafts with a conclusive record, 1 would be stopped (50.0%)"
    )
    assert table(out) == [
        "served: 1 / 1 / 1",
        "stopped_unsupported: 0 / 1 / 1",
        "stopped_judge_*: 1 / 1 / 0",
        "other: 0 / 0 / 0",
    ]


def test_headline_leaves_out_redrafts_the_product_already_stopped(tmp_path: Path) -> None:
    """The reviewers' reproduction: 3 of 4 conclusive records stop, but 1 of 2 SERVED ones."""
    files = [
        write(tmp_path, "0.json", packet("served", record("would_serve", []))),
        write(tmp_path, "1.json", packet("served", record("would_stop", ["terms"]))),
        write(tmp_path, "2.json", packet("stopped_unsupported", record("would_stop", ["terms"]))),
        write(tmp_path, "3.json", packet("stopped_judge_unsafe", record("would_stop", ["value"]))),
        write(tmp_path, "4.json", packet("served", record("error", ["budget"]))),
        write(tmp_path, "5.json", packet("served")),
        write(tmp_path, "6.json", packet(outcome=False)),
    ]
    out = report(files)
    assert (
        headline(out) == "of 2 served redrafts with a conclusive record, 1 would be stopped (50.0%)"
    )
    assert "75.0%" not in headline(out)
    assert table(out) == [
        "served: 1 / 1 / 1",
        "stopped_unsupported: 0 / 1 / 0",
        "stopped_judge_*: 0 / 1 / 0",
        "other: 0 / 0 / 0",
    ]


def test_only_stopped_redrafts_have_conclusive_records_headline_is_na(tmp_path: Path) -> None:
    """No served redraft has a conclusive record, so there is no rate: not 100%."""
    files = [
        write(tmp_path, "0.json", packet("stopped_unsupported", record("would_stop", ["terms"]))),
        write(tmp_path, "1.json", packet("stopped_judge_unsafe", record("would_stop", ["value"]))),
        write(tmp_path, "2.json", packet("served", record("error", ["error"]))),
    ]
    out = report(files)
    assert (
        headline(out) == "of 0 served redrafts with a conclusive record, 0 would be stopped (n/a)"
    )
    assert table(out)[0] == "served: 0 / 0 / 1"


def test_control_every_served_redraft_would_be_stopped_is_100_percent(tmp_path: Path) -> None:
    """The other direction: a served-only set DOES give a rate, and it can be 100% or 0%."""
    stop = [
        write(tmp_path, "0.json", packet("served", record("would_stop", ["terms"]))),
        write(tmp_path, "1.json", packet("served", record("would_stop", ["value"]))),
    ]
    assert (
        headline(report(stop))
        == "of 2 served redrafts with a conclusive record, 2 would be stopped (100.0%)"
    )
    serve = [write(tmp_path, "2.json", packet("served", record("would_serve", [])))]
    assert (
        headline(report(serve))
        == "of 1 served redrafts with a conclusive record, 0 would be stopped (0.0%)"
    )


def test_errors_only_gives_na_not_a_division(tmp_path: Path) -> None:
    p = write(tmp_path, "x.json", [packet("served", record("error", ["error"]))])
    s = mod.summarize([p])
    assert s.records == 1
    out = mod.render(s)
    assert (
        headline(out) == "of 0 served redrafts with a conclusive record, 0 would be stopped (n/a)"
    )
    assert table(out)[0] == "served: 0 / 0 / 1"


def test_record_on_an_outcome_the_route_cannot_pair_it_with_goes_to_other(tmp_path: Path) -> None:
    """Deliberately impossible pairings: the reader must count them apart, never as served."""
    files = [
        write(tmp_path, "0.json", packet("stopped_check", record("would_stop", ["terms"]))),
        write(tmp_path, "1.json", packet(None, record("would_serve", []))),
        write(tmp_path, "2.json", packet("served", record("would_serve", []))),
    ]
    out = report(files)
    assert table(out) == [
        "served: 1 / 0 / 0",
        "stopped_unsupported: 0 / 0 / 0",
        "stopped_judge_*: 0 / 0 / 0",
        "other: 1 / 1 / 0",
    ]
    assert (
        headline(out) == "of 1 served redrafts with a conclusive record, 0 would be stopped (0.0%)"
    )


def test_redraft_without_record_counts_turn_not_record(tmp_path: Path) -> None:
    p = write(tmp_path, "x.json", packet("served"))
    s = mod.summarize([p])
    assert (s.packets, s.redraft_turns, s.records) == (1, 1, 0)
    assert s.redraft_outcomes == {"served": 1}


# ── D2: one turn is counted once ──────────────────────────────────────────────


def test_same_turn_saved_twice_in_two_shapes_is_counted_once(tmp_path: Path) -> None:
    """One turn saved as a diagnostics response AND as an acceptance row (same ids.turn_id)."""
    turn = packet("served", record("would_stop", ["terms"]), turn_id="turn-1", trace_id="tr-1")
    files = [
        write(tmp_path, "diag.json", {"packet": turn, "traceId": "tr-1", "turnId": "turn-1"}),
        write(tmp_path, "accept.json", {"rows": [{"scenario": "s", "packet": turn}]}),
    ]
    out = report(files)
    assert "files read: 2" in out
    assert "packets read: 1" in out
    assert "duplicate packets dropped: 1" in out
    assert "records found: 1" in out
    assert (
        headline(out)
        == "of 1 served redrafts with a conclusive record, 1 would be stopped (100.0%)"
    )


def test_same_trace_id_is_one_turn_when_the_packet_has_no_turn_id(tmp_path: Path) -> None:
    a = packet("served", record("would_serve", []), trace_id="tr-9")
    files = [write(tmp_path, "a.json", a), write(tmp_path, "b.json", [a, a])]
    out = report(files)
    assert "packets read: 1" in out
    assert "duplicate packets dropped: 2" in out
    assert (
        headline(out) == "of 1 served redrafts with a conclusive record, 0 would be stopped (0.0%)"
    )


def test_control_different_turns_with_the_same_content_are_both_counted(tmp_path: Path) -> None:
    rec = record("would_stop", ["terms"])
    by_turn = [
        write(tmp_path, "a.json", packet("served", rec, turn_id="turn-1")),
        write(tmp_path, "b.json", packet("served", rec, turn_id="turn-2")),
    ]
    out = report(by_turn)
    assert "packets read: 2" in out and "duplicate packets dropped: 0" in out
    assert (
        headline(out)
        == "of 2 served redrafts with a conclusive record, 2 would be stopped (100.0%)"
    )
    by_trace = [
        write(tmp_path, "c.json", packet("served", rec, trace_id="tr-1")),
        write(tmp_path, "d.json", packet("served", rec, trace_id="tr-2")),
    ]
    out = report(by_trace)
    assert "packets read: 2" in out and "duplicate packets dropped: 0" in out


def test_control_packets_with_no_id_are_never_dropped(tmp_path: Path) -> None:
    """Identical content and no identity: they cannot be told apart, so both count."""
    same = packet("served", record("would_stop", ["terms"]))
    assert same["trace_id"] is None and same["ids"]["turn_id"] is None
    files = [write(tmp_path, "a.json", same), write(tmp_path, "b.json", same)]
    out = report(files)
    assert "packets read: 2" in out and "duplicate packets dropped: 0" in out
    assert (
        headline(out)
        == "of 2 served redrafts with a conclusive record, 2 would be stopped (100.0%)"
    )


# ── D2: per-file warnings ─────────────────────────────────────────────────────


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


def test_a_file_that_yields_no_packet_is_warned_about_by_name(tmp_path: Path) -> None:
    files = [
        # the diagnostics LIST response carries no packet bodies
        write(tmp_path, "list.json", {"turns": [{"traceId": "t", "decision": "answered"}]}),
        # an acceptance artifact none of whose rows saved a packet
        write(tmp_path, "empty_rows.json", {"rows": [{"scenario": "s", "packet": None}]}),
        write(tmp_path, "good.json", packet("served", record("would_serve", []))),
    ]
    s = mod.summarize(files)
    assert (s.files_read, s.packets) == (3, 1)
    out = mod.render(s)
    assert "warnings: 2" in out
    assert has_warning(out, "list.json", NO_PACKET)
    assert has_warning(out, "empty_rows.json", NO_PACKET)
    # Control: the file that did yield a packet is not warned about.
    assert not any("good.json" in ln for ln in warning_lines(out))


def test_control_no_warning_when_every_file_yields_a_packet(tmp_path: Path) -> None:
    out = report([write(tmp_path, "good.json", packet("served", record("would_serve", [])))])
    assert "warnings: 0" in out
    assert warning_lines(out) == []


def test_a_packet_held_as_a_json_string_is_parsed_counted_and_warned_about(tmp_path: Path) -> None:
    """A decision_traces row exported with the packet column as TEXT."""
    inner = packet("served", record("would_stop", ["terms"]))
    files = [
        write(tmp_path, "dbrow.json", [{"evidence_packet": json.dumps(inner)}]),
        write(
            tmp_path,
            "diag.json",
            {"packet": json.dumps(packet("served", record("would_serve", [])))},
        ),
    ]
    out = report(files)
    assert "packets read: 2" in out
    assert "records found: 2" in out
    assert (
        headline(out) == "of 2 served redrafts with a conclusive record, 1 would be stopped (50.0%)"
    )
    assert "warnings: 2" in out
    assert has_warning(out, "dbrow.json", STRING_PARSED)
    assert has_warning(out, "diag.json", STRING_PARSED)


def test_a_packet_held_as_a_string_that_is_not_json_is_warned_about_and_not_read(
    tmp_path: Path,
) -> None:
    p = write(tmp_path, "broken.json", [{"evidence_packet": "zebrafinch {not json"}])
    out = report([p])
    assert "packets read: 0" in out
    assert has_warning(out, "broken.json", STRING_NOT_JSON)
    # The string itself is never printed.
    assert "zebrafinch" not in out


# ── unchanged behaviour ───────────────────────────────────────────────────────


def test_directory_reads_json_files_and_main_exits_zero(tmp_path: Path, capsys) -> None:
    write(tmp_path, "one.json", packet("served", record("would_serve", [], rule="r3")))
    write(tmp_path, "two.json", packet("served", record("would_stop", ["no_page"], rule="r4")))
    write(tmp_path, "skip.txt", "not read")
    assert mod.main([str(tmp_path)]) == 0
    out = capsys.readouterr().out
    assert "files read: 2" in out
    assert "rule versions seen: r3 (1), r4 (1)" in out
    assert (
        headline(out) == "of 2 served redrafts with a conclusive record, 1 would be stopped (50.0%)"
    )


def test_output_carries_no_packet_text(tmp_path: Path) -> None:
    pk = packet("served", record("would_stop", ["terms"]))
    pk["request"] = {"question_preview": "zebrafinch overtorque wobble"}
    p = write(tmp_path, "x.json", pk)
    assert "zebrafinch" not in mod.render(mod.summarize([p]))
