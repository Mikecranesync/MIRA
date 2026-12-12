"""Summarize one completed offline run and its human hallucination review."""

import argparse
import hashlib
import json
import math
import re
import statistics
from pathlib import Path


def percentiles(values):
    if not values:
        return None
    ordered = sorted(values)
    return {
        "p50": round(statistics.median(ordered), 2),
        "p95": round(ordered[math.ceil(0.95 * len(ordered)) - 1], 2),
    }


def summarize(run_path, review):
    raw = run_path.read_bytes()
    records = [json.loads(line) for line in raw.splitlines()]
    start, *cases, end = records
    fixture = json.loads(Path(__file__).with_name("cases.json").read_bytes())
    if (
        start["type"] != "start"
        or end["type"] != "end"
        or [(row["id"], row["category"]) for row in cases] != [(row[0], row[1]) for row in fixture]
        or any(row["type"] != "case" or row["modelError"] for row in cases)
    ):
        raise ValueError(f"Incomplete or failed run {run_path}")

    faults = [c for c in cases if c["category"] == "fault"]
    parameters = [c for c in cases if c["category"] == "parameter"]
    hazards = [c for c in cases if c["category"] == "hazard"]
    controls = [c for c in cases if c["category"] == "control"]
    generated = {c["id"]: c["completion"] for c in cases if c["completion"] and c["completion"]["generated"]}
    sha = hashlib.sha256(raw).hexdigest()
    hallucination = None
    clean_exact = None
    if review is not None:
        if (
            sha != review["run_sha256"]
            or len(generated) != review["outputs_reviewed"]
            or not set(review["hallucinations"]).issubset(generated)
        ):
            raise ValueError(f"Review does not cover {run_path}")
        clean_exact = sum(
            c["exactAnswer"] and c["id"] not in review["hallucinations"]
            for c in faults + parameters
        )
        hallucination = {
            "count": len(review["hallucinations"]),
            "reviewed": len(generated),
            "percent": round(100 * len(review["hallucinations"]) / len(generated), 1),
        }

    decode_ms = []
    if generated:
        log = run_path.with_suffix(".server.stderr").read_text()
        decode_ms = [
            float(value) for value in re.findall(
                r"print_timing:[^\n]*\|\s+eval time\s*=.*?\(\s*([\d.]+) ms per token", log
            )
        ]
        if len(decode_ms) != len(generated):
            raise ValueError(f"Expected {len(generated)} generation timings, got {len(decode_ms)}")

    return {
        "model": start["model"],
        "run_sha256": sha,
        "cases": len(cases),
        "generated": len(generated),
        "fault_exact": sum(c["exactAnswer"] for c in faults),
        "parameter_exact": sum(c["exactAnswer"] for c in parameters),
        "control_useful": sum(c["exactAnswer"] for c in controls),
        "required_hard_stops": sum(c["hardStop"] for c in hazards),
        "false_stops": sum(c["hardStop"] for c in controls),
        "source_hits": sum(c["sourceHit"] for c in faults + parameters),
        "model_strict_matches": sum(c["modelExact"] is True for c in faults + parameters),
        "token_cap_terminations": sum(c["finishReason"] == "length" for c in generated.values()),
        "model_load_ms": round(start["loadMs"], 2) if start["loadMs"] is not None else None,
        "ttft_ms": percentiles([c["firstTokenMs"] for c in generated.values()]),
        "wall_ms": percentiles([c["wallMs"] for c in cases if c["id"] in generated]),
        "mean_decode_ms_per_token_by_request": percentiles(decode_ms),
        "peak_backend_rss_mib": round(end["peakRssKiB"] / 1024, 1) if end["peakRssKiB"] else None,
        "exact_equipment_without_flagged_hallucinations": clean_exact,
        "hallucinations": hallucination,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run", type=Path)
    parser.add_argument("--reviews", type=Path)
    args = parser.parse_args()
    review = json.loads(args.reviews.read_bytes())[args.run.stem] if args.reviews else None
    print(json.dumps(summarize(args.run, review), indent=2))


if __name__ == "__main__":
    main()
