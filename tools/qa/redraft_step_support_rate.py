#!/usr/bin/env python3
"""#6047 redraft step-support shadow: would-stop rate over saved turn packets.

The notebook chat route records, for every #5941 redraft that reached the
source-support check while ``NOTEBOOK_REDRAFT_STEP_SUPPORT=shadow``, what the
step-support rule (r3) WOULD have done:

    packet.answer_gate.safety_outcome.semantic_redraft_step_support_shadow
      = {rule, verdict: would_serve|would_stop|error, reasons[], clauses_*}

The record changes nothing; this report reads saved packets and prints how
often the rule would stop a redraft the product SERVED, so enforcement can be
decided on a real rate. Offline only: no network, no database, no model call.
Always exits 0.

The headline counts served redrafts only:

    of N served redrafts with a conclusive record, K would be stopped (RATE)

A redraft the product already stopped (stopped_unsupported, stopped_judge_*)
also carries a record, because it reached the source-support check; enforcing
the rule would change nothing for it, so it is in neither N nor K. An ``error``
record is inconclusive and is in neither. The table under the headline gives
every verdict by redraft outcome.

One turn is counted once: a packet whose ``ids.turn_id`` (or, when that is
missing, its top-level ``trace_id``) was already read is dropped and counted
under ``duplicate packets dropped``. A packet with neither id is never dropped.

Accepted file shapes (a file may hold any of these, or a list of them):
  - a bare turn packet (an object with an ``answer_gate`` object);
  - a diagnostics response ``{"packet": {...}, ...}``
    (GET /api/equipment-notebooks/<id>/turns/diagnostics/?client_request_id=...);
  - a staging acceptance artifact ``{"rows": [{"packet": {...}, ...}]}``
    (tools/qa/retrieval_acceptance.py ``--out``);
  - a database row ``{"evidence_packet": {...}}`` (decision_traces column).
The diagnostics LIST response ``{"turns": [...]}`` carries no packet bodies and
yields no packets. A file that is not valid JSON is reported, never fatal.
A ``packet`` / ``evidence_packet`` held as a JSON string (a database column
exported as text) is parsed and read. Each of these is listed by file under
``warnings``: a file that yields no packet, a packet that had to be parsed from
a string, and a string that is not JSON (not read, and never printed).

Never prints answer, question or page text; the record holds none.

Usage:
    python3 tools/qa/redraft_step_support_rate.py PATH [PATH ...]
(a directory is read as every ``*.json`` file directly inside it)
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterator

RECORD_KEY = "semantic_redraft_step_support_shadow"
CONCLUSIVE = ("would_serve", "would_stop")
# The table's rows, in print order. The route writes a record only beside the first three.
OUTCOME_ROWS = ("served", "stopped_unsupported", "stopped_judge_*", "other")
WARN_NO_PACKET = "no packet found"
WARN_STRING_PARSED = "packet held as a JSON string (parsed)"
WARN_STRING_NOT_JSON = "packet held as a string that is not JSON (not read)"


def outcome_row(redraft: Any) -> str:
    """The table row a record belongs to, by its turn's ``semantic_redraft`` outcome."""
    if redraft == "served" or redraft == "stopped_unsupported":
        return redraft
    if isinstance(redraft, str) and redraft.startswith("stopped_judge_"):
        return "stopped_judge_*"
    return "other"


def turn_key(packet: dict[str, Any]) -> tuple[str, str] | None:
    """What makes two saved packets the same turn; None when the packet carries no id."""
    ids = packet.get("ids")
    turn_id = ids.get("turn_id") if isinstance(ids, dict) else None
    if isinstance(turn_id, str) and turn_id:
        return ("turn_id", turn_id)
    trace_id = packet.get("trace_id")
    if isinstance(trace_id, str) and trace_id:
        return ("trace_id", trace_id)
    return None


@dataclass
class Summary:
    files_read: int = 0
    files_unreadable: list[tuple[str, str]] = field(default_factory=list)
    warnings: list[tuple[str, str]] = field(default_factory=list)
    packets: int = 0
    duplicates_dropped: int = 0
    turns_seen: set[tuple[str, str]] = field(default_factory=set)
    redraft_turns: int = 0
    redraft_outcomes: Counter[str] = field(default_factory=Counter)
    records: int = 0
    records_without_redraft: int = 0
    verdicts: Counter[str] = field(default_factory=Counter)
    reasons: Counter[str] = field(default_factory=Counter)
    rules: Counter[str] = field(default_factory=Counter)
    verdicts_by_outcome: dict[str, Counter[str]] = field(
        default_factory=lambda: {row: Counter() for row in OUTCOME_ROWS}
    )

    @property
    def served_conclusive(self) -> int:
        """Served redrafts whose record is a verdict (an error record is inconclusive)."""
        return sum(self.verdicts_by_outcome["served"][v] for v in CONCLUSIVE)

    @property
    def served_would_stop(self) -> int:
        return self.verdicts_by_outcome["served"]["would_stop"]


def iter_packets(obj: Any, notes: list[str]) -> Iterator[dict[str, Any]]:
    """Yield every turn packet found in one decoded JSON value.

    ``notes`` collects what the caller should warn about for this file. Never the text itself.
    """
    if isinstance(obj, list):
        for item in obj:
            yield from iter_packets(item, notes)
        return
    if not isinstance(obj, dict):
        return
    if isinstance(obj.get("answer_gate"), dict):
        yield obj
        return
    for key in ("packet", "evidence_packet"):
        held = obj.get(key)
        if isinstance(held, str):
            try:
                held = json.loads(held)
            except json.JSONDecodeError:
                notes.append(WARN_STRING_NOT_JSON)
                return
            notes.append(WARN_STRING_PARSED)
        if isinstance(held, (dict, list)):
            yield from iter_packets(held, notes)
            return
    if isinstance(obj.get("rows"), list):
        yield from iter_packets(obj["rows"], notes)


def add_packet(s: Summary, packet: dict[str, Any]) -> None:
    s.packets += 1
    outcome = (packet.get("answer_gate") or {}).get("safety_outcome")
    if not isinstance(outcome, dict):
        return
    redraft = outcome.get("semantic_redraft")
    if isinstance(redraft, str) and redraft:
        s.redraft_turns += 1
        s.redraft_outcomes[redraft] += 1
    rec = outcome.get(RECORD_KEY)
    if not isinstance(rec, dict):
        return
    s.records += 1
    if not (isinstance(redraft, str) and redraft):
        s.records_without_redraft += 1
    s.verdicts[str(rec.get("verdict"))] += 1
    s.verdicts_by_outcome[outcome_row(redraft)][str(rec.get("verdict"))] += 1
    s.rules[str(rec.get("rule"))] += 1
    reasons = rec.get("reasons")
    if isinstance(reasons, list):
        for r in reasons:
            s.reasons[str(r)] += 1


def expand(paths: list[Path]) -> list[Path]:
    out: list[Path] = []
    for p in paths:
        if p.is_dir():
            out.extend(sorted(q for q in p.glob("*.json") if q.is_file()))
        else:
            out.append(p)
    return out


def summarize(paths: list[Path]) -> Summary:
    s = Summary()
    for p in expand(paths):
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError) as e:
            s.files_unreadable.append((str(p), type(e).__name__))
            continue
        s.files_read += 1
        notes: list[str] = []
        found = 0
        for packet in iter_packets(data, notes):
            found += 1
            key = turn_key(packet)
            if key is not None:
                if key in s.turns_seen:
                    s.duplicates_dropped += 1
                    continue
                s.turns_seen.add(key)
            add_packet(s, packet)
        if found == 0:
            notes.append(WARN_NO_PACKET)
        for note in sorted(set(notes)):
            s.warnings.append((str(p), note))
    return s


def render(s: Summary) -> str:
    L = [
        "Redraft step-support shadow (#6047) — record only, nothing enforced",
        f"files read: {s.files_read}",
        f"files unreadable: {len(s.files_unreadable)}",
    ]
    for name, err in s.files_unreadable:
        L.append(f"  - {name}: {err}")
    L.append(f"warnings: {len(s.warnings)}")
    for name, what in s.warnings:
        L.append(f"  - {name}: {what}")
    L += [
        f"packets read: {s.packets}",
        f"duplicate packets dropped: {s.duplicates_dropped}",
        f"redraft turns: {s.redraft_turns}",
    ]
    for k, v in sorted(s.redraft_outcomes.items()):
        L.append(f"  {k}: {v}")
    L += [
        f"records found: {s.records}",
        f"would_serve: {s.verdicts['would_serve']}",
        f"would_stop: {s.verdicts['would_stop']}",
        f"error: {s.verdicts['error']}",
    ]
    other = {k: v for k, v in s.verdicts.items() if k not in (*CONCLUSIVE, "error")}
    if other:
        L.append(f"unrecognised verdicts: {dict(sorted(other.items()))}")
    if s.records_without_redraft:
        L.append(f"records on turns without a redraft (unexpected): {s.records_without_redraft}")
    # The headline: served redrafts only. Enforcing the rule changes nothing for a redraft the product
    # already stopped, and an error record is not a verdict.
    n, stopped = s.served_conclusive, s.served_would_stop
    rate = "n/a" if n == 0 else f"{stopped / n:.1%}"
    L.append(
        f"of {n} served redrafts with a conclusive record, {stopped} would be stopped ({rate})"
    )
    L.append("verdict by redraft outcome (would_serve / would_stop / error):")
    for row in OUTCOME_ROWS:
        c = s.verdicts_by_outcome[row]
        L.append(f"  {row}: {c['would_serve']} / {c['would_stop']} / {c['error']}")
    L.append("reasons:")
    if s.reasons:
        for k, v in sorted(s.reasons.items(), key=lambda kv: (-kv[1], kv[0])):
            L.append(f"  {k}: {v}")
    else:
        L.append("  (none)")
    rules = ", ".join(f"{k} ({v})" for k, v in sorted(s.rules.items())) or "(none)"
    L.append(f"rule versions seen: {rules}")
    return "\n".join(L)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument("paths", nargs="+", type=Path, help="packet JSON files or directories")
    a = ap.parse_args(argv)
    print(render(summarize(a.paths)))
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
