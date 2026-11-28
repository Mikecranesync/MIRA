#!/usr/bin/env python3
"""#6047 redraft step-support shadow: would-stop rate over saved turn packets.

The notebook chat route records, for every #5941 redraft that reached the
source-support check while ``NOTEBOOK_REDRAFT_STEP_SUPPORT=shadow``, what the
step-support rule (r3) WOULD have done:

    packet.answer_gate.safety_outcome.semantic_redraft_step_support_shadow
      = {rule, verdict: would_serve|would_stop|error, reasons[], clauses_*}

The record changes nothing; this report reads saved packets and prints how
often the rule would stop a redraft, so enforcement can be decided on a real
rate. Offline only: no network, no database, no model call. Always exits 0.

Accepted file shapes (a file may hold any of these, or a list of them):
  - a bare turn packet (an object with an ``answer_gate`` object);
  - a diagnostics response ``{"packet": {...}, ...}``
    (GET /api/equipment-notebooks/<id>/turns/diagnostics/?client_request_id=...);
  - a staging acceptance artifact ``{"rows": [{"packet": {...}, ...}]}``
    (tools/qa/retrieval_acceptance.py ``--out``);
  - a database row ``{"evidence_packet": {...}}`` (decision_traces column).
The diagnostics LIST response ``{"turns": [...]}`` carries no packet bodies and
yields no packets. A file that is not valid JSON is reported, never fatal.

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


@dataclass
class Summary:
    files_read: int = 0
    files_unreadable: list[tuple[str, str]] = field(default_factory=list)
    packets: int = 0
    redraft_turns: int = 0
    redraft_outcomes: Counter[str] = field(default_factory=Counter)
    records: int = 0
    records_without_redraft: int = 0
    verdicts: Counter[str] = field(default_factory=Counter)
    reasons: Counter[str] = field(default_factory=Counter)
    rules: Counter[str] = field(default_factory=Counter)

    @property
    def conclusive(self) -> int:
        return sum(self.verdicts[v] for v in CONCLUSIVE)

    @property
    def would_stop_rate(self) -> float | None:
        """would_stop over CONCLUSIVE records only (error records are inconclusive)."""
        n = self.conclusive
        if n == 0:
            return None
        return self.verdicts["would_stop"] / n


def iter_packets(obj: Any) -> Iterator[dict[str, Any]]:
    """Yield every turn packet found in one decoded JSON value."""
    if isinstance(obj, list):
        for item in obj:
            yield from iter_packets(item)
        return
    if not isinstance(obj, dict):
        return
    if isinstance(obj.get("answer_gate"), dict):
        yield obj
        return
    for key in ("packet", "evidence_packet"):
        if isinstance(obj.get(key), (dict, list)):
            yield from iter_packets(obj[key])
            return
    if isinstance(obj.get("rows"), list):
        yield from iter_packets(obj["rows"])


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
        for packet in iter_packets(data):
            add_packet(s, packet)
    return s


def render(s: Summary) -> str:
    L = [
        "Redraft step-support shadow (#6047) — record only, nothing enforced",
        f"files read: {s.files_read}",
        f"files unreadable: {len(s.files_unreadable)}",
    ]
    for name, err in s.files_unreadable:
        L.append(f"  - {name}: {err}")
    L += [
        f"packets read: {s.packets}",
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
    rate = s.would_stop_rate
    if rate is None:
        L.append("would-stop rate: n/a (N=0 conclusive records)")
    else:
        L.append(
            f"would-stop rate: {rate:.1%} "
            f"({s.verdicts['would_stop']}/{s.conclusive}, N={s.conclusive} conclusive records)"
        )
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
