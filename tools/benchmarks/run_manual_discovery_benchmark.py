#!/usr/bin/env python3
"""100-Model Manual Discovery Benchmark Runner.

Reuses the existing `POST /manual-discovery/search` contract in
`mira-bots/ask_api/manual_discovery.py` without introducing a competing search
pipeline.

Usage:
    # Stage A ($0): validate dataset schema & counts, no network calls
    python3 tools/benchmarks/run_manual_discovery_benchmark.py --dry-run

    # Stage B (live staging): run 10-model smoke or full 100-model baseline
    MANUAL_DISCOVERY_API_KEY=... python3 tools/benchmarks/run_manual_discovery_benchmark.py \
        --live --base-url https://staging.example.com --limit 10 \
        --out-json .planning/benchmarks/baseline-10.json \
        --out-md .planning/benchmarks/baseline-10.md
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import statistics
import sys
import time
import urllib.error
import urllib.request
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

DEFAULT_DATASET = Path(__file__).resolve().parent / "manual_discovery_100.json"
EXPECTED_CATEGORY_COUNTS = {
    "vfd": 35,
    "plc_io": 25,
    "controls_hmi": 20,
    "edge_ambiguous": 8,
    "edge_sibling": 6,
    "edge_missing": 6,
}
VALID_OUTCOMES = frozenset({"exact_match", "honest_miss", "review_only"})
SERPER_EST_USD_PER_QUERY = 0.001
# A hit on an expected-match case: the auto-verified manual, or for a part-only lookup (no
# manufacturer, so never auto-verified) the right manual held for review.
EXPECTED_MATCH_HITS = frozenset({"exact_match", "correct_document_reviewable"})
# The endpoint may spend 10 s on the OEM request-link probe and MANUAL_DISCOVERY_TIMEOUT (default
# 50 s) on the search (mira-bots/ask_api/manual_discovery.py). The client must outlast both, or a
# slow success is scored as an infrastructure miss. Raise --timeout if the server budget grows.
DEFAULT_LIVE_TIMEOUT_S = 70.0


@dataclass
class CaseResult:
    id: str
    category: str
    expected_outcome: str
    classification: str
    found: bool
    validated: bool
    oem_host: bool
    trusted_distributor_host: bool
    reason: str
    candidate_url: str | None
    candidate_title: str | None
    candidate_host: str | None
    latency_ms: float
    provider_queries: int | None
    quota_denied: str | None
    notes: str = ""


def load_dataset(path: Path) -> list[dict[str, Any]]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    entries = raw.get("entries")
    if not isinstance(entries, list):
        raise ValueError(f"{path}: expected top-level 'entries' list")
    return entries


def validate_dataset(entries: list[dict[str, Any]]) -> list[str]:
    """Return a list of schema/integrity errors (empty list == valid)."""
    errors: list[str] = []
    if len(entries) != 100:
        errors.append(f"Expected 100 entries, found {len(entries)}")

    seen_ids: set[str] = set()
    counts: dict[str, int] = {k: 0 for k in EXPECTED_CATEGORY_COUNTS}

    for idx, entry in enumerate(entries):
        eid = entry.get("id")
        if not isinstance(eid, str) or not eid.strip():
            errors.append(f"Entry #{idx}: missing non-empty string 'id'")
        elif eid in seen_ids:
            errors.append(f"Duplicate entry id: {eid}")
        else:
            seen_ids.add(eid)

        cat = entry.get("category")
        if cat not in EXPECTED_CATEGORY_COUNTS:
            errors.append(f"{eid}: invalid category {cat!r}")
        else:
            counts[cat] += 1

        exp = entry.get("expected_outcome")
        if exp not in VALID_OUTCOMES:
            errors.append(f"{eid}: invalid expected_outcome {exp!r}")

        if not (entry.get("model") or entry.get("catalog_number")):
            errors.append(f"{eid}: must provide at least 'model' or 'catalog_number'")

        for list_field in (
            "expected_oem_domains",
            "expected_doc_tokens",
            "forbidden_sibling_tokens",
        ):
            val = entry.get(list_field)
            if not isinstance(val, list) or not all(isinstance(x, str) for x in val):
                errors.append(f"{eid}: {list_field!r} must be a list of strings")

    for cat, expected_count in EXPECTED_CATEGORY_COUNTS.items():
        actual = counts.get(cat, 0)
        if actual != expected_count:
            errors.append(f"Category {cat!r}: expected {expected_count}, found {actual}")

    return errors


def _host_matches(host: str | None, allowed_domains: list[str]) -> bool:
    if not host or not allowed_domains:
        return False
    h = host.lower().strip()
    return any(h == d.lower() or h.endswith("." + d.lower()) for d in allowed_domains)


def _contains_any(haystack: str, tokens: list[str]) -> bool:
    h = haystack.lower()
    return any(t.lower() in h for t in tokens if t)


_PARTIAL_OR_QS_RE = re.compile(
    r"(/qs/|-\s*qs\d|quick\s*start|quickstart|/ch\d+\.pdf|\bchapter\s+\d+\b)",
    re.IGNORECASE,
)


def _is_partial_or_quickstart(url: str | None, title: str | None) -> bool:
    haystack = f"{url or ''} {title or ''}"
    return bool(_PARTIAL_OR_QS_RE.search(haystack))


# OEM documents that are real and validated but are not the manual: a datasheet, a catalog, a
# brochure. "Catalog number" in a manual's title is not one of these.
_NON_MANUAL_DOC_RE = re.compile(
    r"(teddatasheet|data\s*sheet|document(?:id|name)=ds\."
    r"|catalog(?:ue)?(?!\s*(?:number|no\b|#))"
    r"|\bbrochure\b|\bflyer\b|\bselection\s+guide\b|\bproduct\s+profile\b)",
    re.IGNORECASE,
)


def _is_non_manual_document(url: str | None, title: str | None) -> bool:
    return bool(_NON_MANUAL_DOC_RE.search(f"{url or ''} {title or ''}"))


def _is_part_only(entry: dict[str, Any]) -> bool:
    """A lookup that names no manufacturer: the API cannot assert OEM trust for it."""
    return not str(entry.get("manufacturer") or "").strip()


def classify_response(
    entry: dict[str, Any],
    response: dict[str, Any],
    latency_ms: float,
) -> CaseResult:
    """Classify one `POST /manual-discovery/search` response against ground truth."""
    found = bool(response.get("found"))
    validated = bool(response.get("validated"))
    oem_host = bool(response.get("oem_host"))
    trusted_dist = bool(response.get("trusted_distributor_host"))
    reason = str(response.get("reason") or "")
    candidate = response.get("candidate") if isinstance(response.get("candidate"), dict) else None
    cand_url = candidate.get("url") if candidate else None
    cand_title = candidate.get("title") if candidate else None
    cand_host = candidate.get("host") if candidate else None

    stats = response.get("search_stats") if isinstance(response.get("search_stats"), dict) else {}
    provider_queries = stats.get("provider_queries")
    quota_denied = stats.get("quota_denied")

    haystack = f"{cand_title or ''} {cand_url or ''}"
    expected_outcome = entry["expected_outcome"]
    forbidden = entry.get("forbidden_sibling_tokens") or []
    expected_tokens = entry.get("expected_doc_tokens") or []
    expected_domains = entry.get("expected_oem_domains") or []

    # 1. Infra / quota failures are NEVER conflated with honest misses.
    if reason in {"quota_exceeded", "search_unavailable", "http_error"} or quota_denied:
        classification = "infra_or_quota_miss"
    # 2. Honest-miss ground truth cases
    elif expected_outcome == "honest_miss":
        if not found:
            classification = "honest_miss_correct"
        elif validated and oem_host:
            classification = "wrong_model_auto_verified"
        else:
            classification = "false_positive_unvalidated"
    # 3. Found & auto-verified (validated + oem_host)
    elif found and validated and oem_host:
        has_forbidden = _contains_any(haystack, forbidden)
        has_expected_token = (not expected_tokens) or _contains_any(haystack, expected_tokens)
        domain_ok = (not expected_domains) or _host_matches(cand_host, expected_domains)
        if _is_partial_or_quickstart(cand_url, cand_title) and domain_ok and not has_forbidden:
            classification = "partial_or_quickstart"
        elif has_forbidden or not has_expected_token or not domain_ok:
            classification = "wrong_model_auto_verified"
        elif _is_non_manual_document(cand_url, cand_title):
            classification = "non_manual_document"
        elif expected_outcome == "review_only":
            classification = "overconfident_ambiguous"
        else:
            classification = "exact_match"
    # 4. Found but unvalidated or non-OEM host (human review path)
    elif found:
        if expected_outcome == "review_only":
            classification = "review_only_correct"
        elif validated and _is_part_only(entry):
            # With no manufacturer the API returns oem_host=false by design, so the case can never
            # be auto-verified. Score the document it found: right manual, held for review.
            right_document = (
                ((not expected_tokens) or _contains_any(haystack, expected_tokens))
                and ((not expected_domains) or _host_matches(cand_host, expected_domains))
                and not _contains_any(haystack, forbidden)
                and not _is_partial_or_quickstart(cand_url, cand_title)
                and not _is_non_manual_document(cand_url, cand_title)
            )
            classification = (
                "correct_document_reviewable" if right_document else "wrong_document_reviewable"
            )
        else:
            classification = "unvalidated_candidate"
    # 5. Not found on an expected-match case
    else:
        classification = "missed_manual"

    return CaseResult(
        id=entry["id"],
        category=entry["category"],
        expected_outcome=expected_outcome,
        classification=classification,
        found=found,
        validated=validated,
        oem_host=oem_host,
        trusted_distributor_host=trusted_dist,
        reason=reason,
        candidate_url=cand_url,
        candidate_title=cand_title,
        candidate_host=cand_host,
        latency_ms=round(latency_ms, 1),
        provider_queries=provider_queries if isinstance(provider_queries, int) else None,
        quota_denied=str(quota_denied) if quota_denied else None,
    )


def summarize_results(results: list[CaseResult]) -> dict[str, Any]:
    total = len(results)
    counts: dict[str, int] = {}
    for r in results:
        counts[r.classification] = counts.get(r.classification, 0) + 1

    latencies = sorted(r.latency_ms for r in results)
    p50 = round(statistics.median(latencies), 1) if latencies else 0.0
    p95_idx = max(0, min(len(latencies) - 1, int(round(0.95 * (len(latencies) - 1)))))
    p95 = round(latencies[p95_idx], 1) if latencies else 0.0

    known_queries = [r.provider_queries for r in results if r.provider_queries is not None]
    total_queries = sum(known_queries)
    est_cost_usd = round(total_queries * SERPER_EST_USD_PER_QUERY, 4)

    expected_matches = [r for r in results if r.expected_outcome == "exact_match"]
    exact_hits = sum(1 for r in expected_matches if r.classification in EXPECTED_MATCH_HITS)
    expected_misses = [r for r in results if r.expected_outcome == "honest_miss"]
    honest_miss_hits = sum(1 for r in expected_misses if r.classification == "honest_miss_correct")
    wrong_auto = counts.get("wrong_model_auto_verified", 0)

    return {
        "total_cases": total,
        "classification_counts": counts,
        "exact_match_rate": round(exact_hits / len(expected_matches), 4)
        if expected_matches
        else 0.0,
        "exact_match_numerator": exact_hits,
        "exact_match_denominator": len(expected_matches),
        "honest_miss_rate": round(honest_miss_hits / len(expected_misses), 4)
        if expected_misses
        else 0.0,
        "honest_miss_numerator": honest_miss_hits,
        "honest_miss_denominator": len(expected_misses),
        "wrong_model_auto_verified_count": wrong_auto,
        "infra_or_quota_miss_count": counts.get("infra_or_quota_miss", 0),
        "latency_p50_ms": p50,
        "latency_p95_ms": p95,
        "total_provider_queries": total_queries,
        "estimated_serper_cost_usd": est_cost_usd,
    }


def render_markdown(summary: dict[str, Any], results: list[CaseResult]) -> str:
    lines = [
        "# 100-Model Manual Discovery Benchmark Scorecard",
        "",
        "| Metric | Value |",
        "|---|---|",
        f"| Total cases run | {summary['total_cases']} |",
        f"| Exact OEM match rate | {summary['exact_match_numerator']}/{summary['exact_match_denominator']} ({summary['exact_match_rate'] * 100:.1f}%) |",
        f"| Wrong-model auto-verified (target: 0) | **{summary['wrong_model_auto_verified_count']}** |",
        f"| Honest-miss accuracy | {summary['honest_miss_numerator']}/{summary['honest_miss_denominator']} ({summary['honest_miss_rate'] * 100:.1f}%) |",
        f"| Infra / quota misses | {summary['infra_or_quota_miss_count']} |",
        f"| Latency p50 / p95 | {summary['latency_p50_ms']} ms / {summary['latency_p95_ms']} ms |",
        f"| Provider queries / est. Serper cost | {summary['total_provider_queries']} / ${summary['estimated_serper_cost_usd']:.4f} |",
        "",
        "## Classification Breakdown",
        "",
    ]
    for cls, cnt in sorted(summary["classification_counts"].items()):
        lines.append(f"- `{cls}`: {cnt}")

    failures = [
        r
        for r in results
        if r.classification
        not in (EXPECTED_MATCH_HITS | {"honest_miss_correct", "review_only_correct"})
    ]
    if failures:
        lines.extend(
            [
                "",
                "## Non-Passing Cases",
                "",
                "| ID | Category | Class | Reason | Candidate Host |",
                "|---|---|---|---|---|",
            ]
        )
        for r in failures:
            lines.append(
                f"| `{r.id}` | `{r.category}` | `{r.classification}` | `{r.reason}` | `{r.candidate_host or '-'}` |"
            )
    return "\n".join(lines) + "\n"


def run_live_case(
    base_url: str,
    api_key: str,
    tenant_id: str,
    user_id: str,
    entry: dict[str, Any],
    timeout_s: float,
) -> CaseResult:
    url = base_url.rstrip("/") + "/manual-discovery/search"
    payload = json.dumps(
        {
            "manufacturer": entry.get("manufacturer"),
            "model": entry.get("model"),
            "catalog_number": entry.get("catalog_number"),
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-Mira-Key": api_key,
            "X-Mira-Tenant": tenant_id,
            "X-Mira-User": user_id,
        },
    )
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            body = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = {"found": False, "reason": "http_error", "detail": f"HTTP {exc.code}"}
    except Exception as exc:  # noqa: BLE001
        body = {"found": False, "reason": "search_unavailable", "detail": str(exc)}
    latency_ms = (time.perf_counter() - t0) * 1000.0
    return classify_response(entry, body, latency_ms)


def run_direct_cases(
    entries: list[dict[str, Any]],
    api_key: str,
    tenant_id: str,
    user_id: str,
) -> list[CaseResult]:
    """Invoke `ask_api.manual_discovery.manual_discovery_search` directly in-process."""
    repo_root = Path(__file__).resolve().parent.parent.parent
    mira_bots_dir = str(repo_root / "mira-bots")
    if mira_bots_dir not in sys.path:
        sys.path.insert(0, mira_bots_dir)

    from ask_api.manual_discovery import (  # type: ignore[import-not-found]
        ManualSearchRequest,
        manual_discovery_search,
    )

    async def _run_all() -> list[CaseResult]:
        out: list[CaseResult] = []
        for idx, entry in enumerate(entries, 1):
            req = ManualSearchRequest(
                manufacturer=entry.get("manufacturer"),
                model=entry.get("model"),
                catalog_number=entry.get("catalog_number"),
            )
            t0 = time.perf_counter()
            try:
                body = await manual_discovery_search(
                    req,
                    x_mira_key=api_key,
                    x_mira_tenant=tenant_id,
                    x_mira_user=user_id,
                )
            except Exception as exc:  # noqa: BLE001
                body = {"found": False, "reason": "search_unavailable", "detail": str(exc)}
            latency_ms = (time.perf_counter() - t0) * 1000.0
            res = classify_response(entry, body, latency_ms)
            out.append(res)
            print(
                f"[{idx}/{len(entries)}] {res.id} -> {res.classification} "
                f"({res.latency_ms:.0f}ms, queries={res.provider_queries}, host={res.candidate_host or '-'})",
                file=sys.stderr,
                flush=True,
            )
        return out

    return asyncio.run(_run_all())


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="100-Model Manual Discovery Benchmark")
    parser.add_argument("--dataset", type=Path, default=DEFAULT_DATASET)
    parser.add_argument(
        "--dry-run", action="store_true", help="Validate dataset only ($0, no HTTP calls)"
    )
    parser.add_argument(
        "--live", action="store_true", help="Run live HTTP queries against /manual-discovery/search"
    )
    parser.add_argument(
        "--direct",
        action="store_true",
        help="Invoke ask_api.manual_discovery.manual_discovery_search directly in-process",
    )
    parser.add_argument("--base-url", default=os.environ.get("MIRA_ASK_URL", ""))
    parser.add_argument("--tenant-id", default=os.environ.get("BENCH_TENANT_ID", "bench-discovery"))
    parser.add_argument("--user-id", default=os.environ.get("BENCH_USER_ID", "bench-runner"))
    parser.add_argument(
        "--limit", type=int, default=100, help="Max cases to run in --live/--direct mode"
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_LIVE_TIMEOUT_S,
        help="Per-request client timeout in seconds for --live; keep it above the endpoint's "
        "probe (10 s) plus search (MANUAL_DISCOVERY_TIMEOUT, default 50 s) budget",
    )
    parser.add_argument("--out-json", type=Path, default=None)
    parser.add_argument("--out-md", type=Path, default=None)
    args = parser.parse_args(argv)

    entries = load_dataset(args.dataset)
    errors = validate_dataset(entries)
    if errors:
        print("DATASET VALIDATION FAILED:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    if (not args.live and not args.direct) or args.dry_run:
        print(
            f"DRY-RUN OK: {len(entries)} entries validated across {len(EXPECTED_CATEGORY_COUNTS)} categories ($0 spent)."
        )
        return 0

    api_key = os.environ.get("MANUAL_DISCOVERY_API_KEY", "").strip()
    if not api_key:
        print("ERROR: --live/--direct requires MANUAL_DISCOVERY_API_KEY env var.", file=sys.stderr)
        return 2

    subset = entries[: max(1, min(args.limit, len(entries)))]
    if args.direct:
        results = run_direct_cases(subset, api_key, args.tenant_id, args.user_id)
    else:
        if not args.base_url:
            print("ERROR: --live requires --base-url (or MIRA_ASK_URL).", file=sys.stderr)
            return 2
        results = [
            run_live_case(args.base_url, api_key, args.tenant_id, args.user_id, entry, args.timeout)
            for entry in subset
        ]
    summary = summarize_results(results)
    md = render_markdown(summary, results)
    print(md)

    if args.out_json:
        args.out_json.parent.mkdir(parents=True, exist_ok=True)
        args.out_json.write_text(
            json.dumps({"summary": summary, "results": [asdict(r) for r in results]}, indent=2),
            encoding="utf-8",
        )
    if args.out_md:
        args.out_md.parent.mkdir(parents=True, exist_ok=True)
        args.out_md.write_text(md, encoding="utf-8")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
