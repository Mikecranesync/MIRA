#!/usr/bin/env python3
"""
Continuous OEM Fault-Code Verification & Quarantine Auditor for FactoryLM.

Reuses existing MIRA pack infrastructure (`pack-equipment-guides.generated.json`,
`mira-web/src/factorylm-ui/fault-verification.ts`, and optional read-only
`mira_offline_packs_v2.db`) to verify every published fault entry and enforce
that zero unverified, pub-mismatched, or non-fault rows reach public search.

Usage:
    python3 tools/verify_fault_catalog.py [--db /path/to/mira_offline_packs_v2.db] [--out report.json]
"""

from __future__ import annotations

import argparse
import collections
import json
import pathlib
import re
import sqlite3
import sys

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
GEN_GUIDES_PATH = REPO_ROOT / "mira-web/src/factorylm-ui/pack-equipment-guides.generated.json"
FAULT_VERIF_TS = REPO_ROOT / "mira-web/src/factorylm-ui/fault-verification.ts"
DEFAULT_DB = REPO_ROOT / ".planning/competitive-advantage-v2/mira_offline_packs_v2.db"

NON_FAULT_TYPES = {"parameter", "specification", "safety caution"}
PLACEHOLDER_RE = re.compile(r"^(?:no fault|none|reserved|n/a|unknown|spare)$", re.I)
LEADING_ZERO_PAGE_RE = re.compile(r"\bp\.?\s*0\d+\b", re.I)


def load_quarantined_slugs() -> set[str]:
    text = FAULT_VERIF_TS.read_text(encoding="utf-8")
    block = text.split("QUARANTINED_PACK_GUIDES", 1)[1].split("PRIMARY_PDF_VERIFIED_SLUGS", 1)[0]
    return set(re.findall(r'slug:\s*"([^"]+)"', block))


def is_circular_name(code: str, name: str) -> bool:
    c, n = code.strip(), name.strip()
    if not c or not n:
        return True
    return bool(re.match(rf"^(?:fault|error|alarm)\s+{re.escape(c)}$", n, re.I))


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Audit FactoryLM OEM fault catalog provenance and quarantine gate."
    )
    parser.add_argument(
        "--db",
        type=pathlib.Path,
        default=DEFAULT_DB,
        help="Optional path to mira_offline_packs_v2.db",
    )
    parser.add_argument(
        "--out", type=pathlib.Path, default=None, help="Optional JSON report output path"
    )
    args = parser.parse_args()

    guides = json.loads(GEN_GUIDES_PATH.read_text(encoding="utf-8"))
    quarantined_slugs = load_quarantined_slugs()

    manifests: dict[str, dict[str, str]] = {}
    if args.db and args.db.exists():
        conn = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
        for doc_id, mfg, series, sha, tier, src in conn.execute(
            "SELECT doc_id, manufacturer, series, pdf_sha256, trust_tier, source_file FROM pack_manifests"
        ):
            manifests[doc_id] = {
                "manufacturer": mfg or "",
                "series": series or "",
                "pdf_sha256": sha or "",
                "trust_tier": tier or "",
                "source_file": src or "",
            }
        conn.close()

    counts = collections.Counter()
    per_guide = []
    unquarantined_violations = []

    for g in guides:
        slug = g["slug"]
        is_q = slug in quarantined_slugs
        g_counts = collections.Counter()
        for f in g["faults"]:
            ft = f["faultType"].strip().lower()
            code = f["code"].strip()
            name = f["name"].strip()
            page = f["pageRef"].strip()
            if is_q:
                disp = "quarantined_guide"
            elif ft in NON_FAULT_TYPES:
                disp = "excluded_non_fault"
            elif (
                PLACEHOLDER_RE.match(name)
                or is_circular_name(code, name)
                or not re.search(r"[1-9]", page)
                or LEADING_ZERO_PAGE_RE.search(page)
            ):
                disp = "quarantined_row"
            else:
                disp = "verified_pack_fault"
            g_counts[disp] += 1
            counts[disp] += 1

        # Cross-check against DB when available: no neon_public_fault_code-only guide may remain unquarantined
        if manifests and not is_q and slug != "powerflex-40":
            norm_slug = re.sub(r"[^a-z0-9]", "", slug.lower())
            norm_pub = re.sub(r"[^a-z0-9]", "", g["source"]["publicationNumber"].lower())
            matched = [
                (did, m)
                for did, m in manifests.items()
                if (norm_pub and norm_pub in re.sub(r"[^a-z0-9]", "", did.lower()))
                or (norm_slug and norm_slug in re.sub(r"[^a-z0-9]", "", did.lower()))
            ]
            if matched and all(
                m["trust_tier"].startswith("neon_") and not m["pdf_sha256"] for _, m in matched
            ):
                unquarantined_violations.append(
                    f"{slug}: backed only by unhashed neon_public_fault_code"
                )

        per_guide.append(
            {
                "slug": slug,
                "manufacturer": g["manufacturer"],
                "exactModel": g["exactModel"],
                "publicationNumber": g["source"]["publicationNumber"],
                "officialUrl": g["source"].get("officialUrl"),
                "quarantined": is_q,
                "totalRows": len(g["faults"]),
                "dispositions": dict(g_counts),
            }
        )

    report = {
        "packGuidesTotal": len(guides),
        "quarantinedGuideSlugs": sorted(quarantined_slugs),
        "packRowTotals": dict(counts),
        "dbCrossChecked": bool(manifests),
        "unquarantinedViolations": unquarantined_violations,
        "guides": per_guide,
    }

    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    print(json.dumps({k: v for k, v in report.items() if k != "guides"}, indent=2))
    if unquarantined_violations:
        print(
            "FAIL: unquarantined unverified guides detected:",
            unquarantined_violations,
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
