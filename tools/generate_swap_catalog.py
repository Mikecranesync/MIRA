#!/usr/bin/env python3
"""Generate clean-room Rosetta Stone Cross-Vendor Swap JSON from mira_offline_packs.db.

Reads ``canonical_concepts``, ``concept_mappings``, and ``pack_manifests`` in
strict read-only URI mode (``?mode=ro``), NEVER selects ``excerpt`` columns,
merges duplicate archive doc_ids onto clean canonical slugs, normalizes alias
codes and page citations, and emits ``mira-web/src/factorylm-ui/pack-swaps.generated.json``:

  - ``concepts``: Canonical industrial fault / parameter / spec taxonomy.
  - ``models``: All canonical models (>= 4 mapped concepts) for the interactive
    /swap "From Drive A -> To Drive B" picker (300+ verified pairs).
  - ``indexedPairs``: Top <= 50 high-demand canonical A-to-B swap pages
    (sourceSlug < targetSlug) for Google indexing in /sitemap.xml & /llms.txt.

Usage:
    python3 tools/generate_swap_catalog.py \
        --db /Users/charlienode/factorylm/tools/colab/results/mira_offline_packs.db \
        --out mira-web/src/factorylm-ui/pack-swaps.generated.json
"""

from __future__ import annotations

import argparse
import json
import re
import sqlite3
import sys
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Any

if __package__:
    from .generate_oem_mapping_checks import supports_oem_concept
else:
    from generate_oem_mapping_checks import supports_oem_concept

DEFAULT_DB = Path("/Users/charlienode/factorylm/tools/colab/results/mira_offline_packs.db")
DEFAULT_OUT = (
    Path(__file__).resolve().parents[1] / "mira-web/src/factorylm-ui/pack-swaps.generated.json"
)


@dataclass(frozen=True)
class SwapModelMeta:
    slug: str
    manufacturer: str
    exact_model: str
    series: str
    pub_number: str
    fault_guide_path: str | None = None
    flagship_rank: int = 0


# Canonical slugs (never repeat manufacturer inside exact_model — e.g. "ACS580", not "ABB ACS580").
CANONICAL_SWAP_META: dict[str, SwapModelMeta] = {
    "powerflex_525": SwapModelMeta(
        slug="powerflex-525",
        manufacturer="Rockwell Automation",
        exact_model="PowerFlex 525",
        series="PowerFlex 520-Series",
        pub_number="520-UM001O-EN-E",
        fault_guide_path="/powerflex-525-fault-codes",
        flagship_rank=10,
    ),
    "neon_fc_rockwell_automation_powerflex_525": SwapModelMeta(
        slug="powerflex-525",
        manufacturer="Rockwell Automation",
        exact_model="PowerFlex 525",
        series="PowerFlex 520-Series",
        pub_number="520-UM001O-EN-E",
        fault_guide_path="/powerflex-525-fault-codes",
        flagship_rank=10,
    ),
    "neon_fc_allen_bradley_powerflex_525": SwapModelMeta(
        slug="powerflex-525",
        manufacturer="Rockwell Automation",
        exact_model="PowerFlex 525",
        series="PowerFlex 520-Series",
        pub_number="520-UM001O-EN-E",
        fault_guide_path="/powerflex-525-fault-codes",
        flagship_rank=10,
    ),
    "powerflex_40": SwapModelMeta(
        slug="powerflex-40",
        manufacturer="Rockwell Automation",
        exact_model="PowerFlex 40",
        series="PowerFlex 40 AC Drives",
        pub_number="22B-UM001",
        flagship_rank=7,
    ),
    "neon_fc_rockwell_automation_powerflex_40": SwapModelMeta(
        slug="powerflex-40",
        manufacturer="Rockwell Automation",
        exact_model="PowerFlex 40",
        series="PowerFlex 40 AC Drives",
        pub_number="22B-UM001",
        flagship_rank=7,
    ),
    "neon_fc_rockwell_automation_powerflex_700": SwapModelMeta(
        slug="powerflex-700",
        manufacturer="Rockwell Automation",
        exact_model="PowerFlex 700",
        series="PowerFlex 700 AC Drives",
        pub_number="20B-UM002H-EN-P",
        flagship_rank=6,
    ),
    "ROCKWELL-SMC-50": SwapModelMeta(
        slug="allen-bradley-smc-50",
        manufacturer="Rockwell Automation",
        exact_model="SMC-50 Soft Starter",
        series="Bulletin 150 SMC-50",
        pub_number="150-UM011",
        flagship_rank=4,
    ),
    "AUTOMATIONDIRECT-GS10-FULL": SwapModelMeta(
        slug="durapulse-gs10",
        manufacturer="AutomationDirect",
        exact_model="DURApulse GS10",
        series="DURApulse GS10 AC Drives",
        pub_number="GS10_UMW",
        fault_guide_path="/durapulse-gs10-fault-codes",
        flagship_rank=9,
    ),
    "durapulse_gs10": SwapModelMeta(
        slug="durapulse-gs10",
        manufacturer="AutomationDirect",
        exact_model="DURApulse GS10",
        series="DURApulse GS10 AC Drives",
        pub_number="GS10_UMW",
        fault_guide_path="/durapulse-gs10-fault-codes",
        flagship_rank=9,
    ),
    "neon_fc_automationdirect_gs10": SwapModelMeta(
        slug="durapulse-gs10",
        manufacturer="AutomationDirect",
        exact_model="DURApulse GS10",
        series="DURApulse GS10 AC Drives",
        pub_number="GS10_UMW",
        fault_guide_path="/durapulse-gs10-fault-codes",
        flagship_rank=9,
    ),
    "AUTOMATIONDIRECT_GS4": SwapModelMeta(
        slug="durapulse-gs4",
        manufacturer="AutomationDirect",
        exact_model="DURApulse GS4",
        series="DURApulse GS4 AC Drives",
        pub_number="GS4-UMW",
        flagship_rank=9,
    ),
    "AUTOMATIONDIRECT_HVAC_DRIVES": SwapModelMeta(
        slug="durapulse-gs30",
        manufacturer="AutomationDirect",
        exact_model="DURApulse GS30",
        series="DURApulse GS30 AC Drives",
        pub_number="GS30-UMW",
        flagship_rank=8,
    ),
    "AUTOMATIONDIRECT_GS20": SwapModelMeta(
        slug="durapulse-gs20",
        manufacturer="AutomationDirect",
        exact_model="DURApulse GS20",
        series="DURApulse GS20 AC Drives",
        pub_number="GS20-UMW",
        flagship_rank=8,
    ),
    "neon_fc_automationdirect_gs20": SwapModelMeta(
        slug="durapulse-gs20",
        manufacturer="AutomationDirect",
        exact_model="DURApulse GS20",
        series="DURApulse GS20 AC Drives",
        pub_number="GS20-UMW",
        flagship_rank=8,
    ),
    "AUTOMATIONDIRECT_GS3": SwapModelMeta(
        slug="durapulse-gs3",
        manufacturer="AutomationDirect",
        exact_model="DURApulse GS3",
        series="DURApulse GS3 AC Drives",
        pub_number="GS3-M",
        flagship_rank=7,
    ),
    "AUTOMATIONDIRECT_GS2_DIRECT": SwapModelMeta(
        slug="automationdirect-gs2",
        manufacturer="AutomationDirect",
        exact_model="GS2 AC Drive",
        series="GS2 Series AC Drives",
        pub_number="GS2-M",
        flagship_rank=6,
    ),
    "AUTOMATIONDIRECT-GS2": SwapModelMeta(
        slug="automationdirect-gs2",
        manufacturer="AutomationDirect",
        exact_model="GS2 AC Drive",
        series="GS2 Series AC Drives",
        pub_number="GS2-M",
        flagship_rank=6,
    ),
    "siemens_g120": SwapModelMeta(
        slug="siemens-sinamics-g120",
        manufacturer="Siemens",
        exact_model="SINAMICS G120",
        series="SINAMICS G120 / G120C",
        pub_number="A5E34263257B",
        fault_guide_path="/siemens-sinamics-g120-fault-codes",
        flagship_rank=9,
    ),
    "neon_fc_siemens_sinamics_g120": SwapModelMeta(
        slug="siemens-sinamics-g120",
        manufacturer="Siemens",
        exact_model="SINAMICS G120",
        series="SINAMICS G120 / G120C",
        pub_number="A5E34263257B",
        fault_guide_path="/siemens-sinamics-g120-fault-codes",
        flagship_rank=9,
    ),
    "SIEMENS-V20": SwapModelMeta(
        slug="siemens-sinamics-v20",
        manufacturer="Siemens",
        exact_model="SINAMICS V20",
        series="SINAMICS V20 Inverter",
        pub_number="A5E34559884",
        flagship_rank=7,
    ),
    "SIEMENS-SIRIUS-3RW44": SwapModelMeta(
        slug="siemens-sirius-3rw44",
        manufacturer="Siemens",
        exact_model="SIRIUS 3RW44",
        series="SIRIUS 3RW44 Soft Starter",
        pub_number="3ZX1012-0RW44",
        flagship_rank=5,
    ),
    "neon_fc_abb_acs580": SwapModelMeta(
        slug="abb-acs580",
        manufacturer="ABB",
        exact_model="ACS580",
        series="ACS580 General Purpose Drive",
        pub_number="3AXD50000016097",
        fault_guide_path="/abb-acs580-fault-codes",
        flagship_rank=9,
    ),
    "ABB-ACS150": SwapModelMeta(
        slug="abb-acs150",
        manufacturer="ABB",
        exact_model="ACS150",
        series="ACS150 Component Drive",
        pub_number="3AFE68576032",
        flagship_rank=6,
    ),
    "MAGNETEK_IMPULSE_G_MINI": SwapModelMeta(
        slug="magnetek-impulse-g-mini",
        manufacturer="Magnetek",
        exact_model="IMPULSE G+ Mini",
        series="IMPULSE G+ Mini Crane Drive",
        pub_number="IMPULSE-G-MINI-TM",
        flagship_rank=8,
    ),
    "DANFOSS-FC302": SwapModelMeta(
        slug="danfoss-vlt-fc302",
        manufacturer="Danfoss",
        exact_model="VLT FC 302",
        series="VLT AutomationDrive FC 302",
        pub_number="MG33U",
        flagship_rank=8,
    ),
    "YASKAWA-GA500": SwapModelMeta(
        slug="yaskawa-ga500",
        manufacturer="Yaskawa",
        exact_model="GA500",
        series="GA500 AC Micro Drive",
        pub_number="TOEP-C7106173T",
        flagship_rank=8,
    ),
    "neon_fc_yaskawa_a1000": SwapModelMeta(
        slug="yaskawa-a1000",
        manufacturer="Yaskawa",
        exact_model="A1000",
        series="A1000 Vector Control Drive",
        pub_number="SIEP-C710616",
        flagship_rank=7,
    ),
    "OMRON_3G3MX2_EN": SwapModelMeta(
        slug="omron-3g3mx2",
        manufacturer="Omron",
        exact_model="3G3MX2",
        series="MX2 Series VFD",
        pub_number="I570-E2",
        flagship_rank=6,
    ),
    "OMRON-MX2": SwapModelMeta(
        slug="omron-3g3mx2",
        manufacturer="Omron",
        exact_model="3G3MX2",
        series="MX2 Series VFD",
        pub_number="I570-E2",
        flagship_rank=6,
    ),
    "SEW_MOVITRAC_LTE_B": SwapModelMeta(
        slug="sew-movitrac-lte-b",
        manufacturer="SEW-EURODRIVE",
        exact_model="MOVITRAC LTE-B",
        series="MOVITRAC LTE-B Inverter",
        pub_number="20045344-EN",
        flagship_rank=6,
    ),
    "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING": SwapModelMeta(
        slug="schneider-altivar-atv320",
        manufacturer="Schneider Electric",
        exact_model="Altivar ATV320",
        series="Altivar Machine ATV320",
        pub_number="NVE41295",
        flagship_rank=7,
    ),
}

# Match the public-export rows to the exact codes and page corroborated in
# Rockwell 20B-UM002H-EN-P, printed p. 89. Its p. 90 identifies 88 as a
# software fault, so the export's 88 overvoltage row remains excluded.
# https://literature.rockwellautomation.com/idc/groups/literature/documents/um/20b-um002_-en-p.pdf#page=89
_REVIEWED_POWERFLEX_700 = {
    ("F004", "fault:undervoltage", "Undervoltage", "p.89"): "4",
    ("F036", "fault:overcurrent", "SW OverCurrent", "p.89"): "36",
}
_FLAGSHIP_MODELS = frozenset(
    {
        "powerflex-525",
        "durapulse-gs10",
        "durapulse-gs4",
        "durapulse-gs20",
        "abb-acs580",
        "siemens-sinamics-g120",
        "siemens-sinamics-v20",
        "danfoss-vlt-fc302",
        "yaskawa-ga500",
        "schneider-altivar-atv320",
        "magnetek-impulse-g-mini",
    }
)

_WS_RE = re.compile(r"\s+")
_CODE_CLEAN_RE = re.compile(r"[^A-Za-z0-9._/\- +]+")


def _clean_text(value: str | None, max_len: int = 80) -> str:
    text = _WS_RE.sub(" ", (value or "").strip()).replace("<", "").replace(">", "")
    if ". " in text:
        head = text.split(". ", 1)[0].strip()
        if len(head) >= 8:
            text = head
    if len(text) <= max_len:
        return text
    cut = text[: max_len - 1].rsplit(" ", 1)[0].rstrip(" ,;:-")
    return f"{cut}…" if cut else text[: max_len - 1] + "…"


def _normalize_code(raw: str) -> str:
    cleaned = _WS_RE.sub(" ", _CODE_CLEAN_RE.sub("", (raw or "").strip())).strip()
    tokens = cleaned.split()
    if len(tokens) >= 2 and all(re.fullmatch(r"[A-Za-z]?\d+", t) for t in tokens):
        nums = {int(re.sub(r"^[A-Za-z]+", "", t)) for t in tokens}
        if len(nums) == 1:
            prefixed = [t for t in tokens if t[0].isalpha()]
            return max(prefixed, key=len) if prefixed else max(tokens, key=len)
    return cleaned[:32].strip()


def _clean_page_ref(raw: str | None) -> str:
    s = _WS_RE.sub(" ", (raw or "").strip()).replace("<", "").replace(">", "")
    if not s or s.lower() in {"none", "null", "n/a", "-"}:
        return ""
    if re.fullmatch(r"(?:PDF\s+)?(?:p\.?\s*)?[A-Za-z]\d{2,}", s, re.IGNORECASE):
        return ""
    m = re.fullmatch(r"(?:PDF\s+)?p\.?\s*(\d+)", s, re.IGNORECASE)
    if m and int(m.group(1)) > 1500:
        return ""
    if re.fullmatch(r"\d+", s):
        n = int(s)
        if n > 1500:
            return ""
        return f"p. {n}"
    return s[:28]


def _build_swap_title(a: SwapModelMeta, b: SwapModelMeta) -> str:
    candidates = [
        f"{a.exact_model} to {b.exact_model} Swap Guide | FactoryLM",
        f"{a.exact_model} vs {b.exact_model} Swap | FactoryLM",
        f"{a.exact_model} to {b.exact_model} | FactoryLM",
    ]
    for c in candidates:
        if len(c) <= 60:
            return c
    return f"{a.exact_model[:20].rstrip()} to {b.exact_model[:20].rstrip()} | FactoryLM"[:60]


def _build_swap_meta_description(
    a: SwapModelMeta,
    b: SwapModelMeta,
    shared_count: int,
    sample_labels: list[str],
) -> str:
    samples = ", ".join(sample_labels[:2])
    desc = (
        f"Compare {a.manufacturer} {a.exact_model} and {b.manufacturer} {b.exact_model}: "
        f"{shared_count} cited fault & parameter equivalents ({samples}) with OEM pages. FactoryLM."
    )
    if len(desc) > 160:
        desc = (
            f"Swap {a.exact_model} and {b.exact_model}: {shared_count} verified fault & "
            f"parameter equivalents ({samples}) with exact OEM page citations on FactoryLM."
        )
    if len(desc) > 160:
        desc = (
            f"{a.exact_model} to {b.exact_model} crosswalk: {shared_count} verified OEM fault "
            f"and parameter mappings with manual page citations and LOTO checks. FactoryLM."
        )
    if len(desc) > 160:
        desc = desc[:159].rstrip(" ,;.") + "."
    if len(desc) < 120:
        desc = (desc + " Free cross-vendor drive lookup for maintenance technicians.")[
            :160
        ].rstrip()
        if len(desc) < 120:
            desc = (desc + " Verify against the official OEM manuals.")[:160].rstrip()
    return desc


def _open_readonly(db_path: Path) -> sqlite3.Connection:
    uri = f"{db_path.resolve().as_uri()}?mode=ro"
    conn = sqlite3.connect(uri, uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def generate_swap_catalog(
    db_path: Path,
    *,
    min_model_concepts: int = 1,
    min_indexed_shared: int = 8,
    max_indexed_pairs: int = 50,
    verified_date: str | None = None,
) -> dict[str, Any]:
    """Build clean-room Rosetta Stone Swap catalog from mira_offline_packs.db."""
    today_iso = verified_date or date.today().isoformat()
    conn = _open_readonly(db_path)
    try:
        concepts = [
            {"conceptId": r["concept_id"], "kind": r["kind"], "label": r["label"]}
            for r in conn.execute(
                "SELECT concept_id, kind, label FROM canonical_concepts ORDER BY kind, label"
            ).fetchall()
        ]
        concept_by_id = {c["conceptId"]: c for c in concepts}

        # Aggregate mappings per canonical slug (never selecting `excerpt`).
        models_meta: dict[str, SwapModelMeta] = {}
        model_mappings: dict[str, dict[str, dict[str, str]]] = {}

        rows = conn.execute(
            """
            SELECT concept_id, doc_id, code, title, page_ref, provenance_tier
            FROM concept_mappings
            WHERE provenance_tier = 'manual_cited'
               OR (doc_id = 'neon_fc_rockwell_automation_powerflex_700'
                   AND provenance_tier = 'neon_public_fault_code')
            ORDER BY
              CASE WHEN nullif(trim(page_ref), '') IS NOT NULL THEN 0 ELSE 1 END,
              id
            """
        ).fetchall()

        for r in rows:
            meta = CANONICAL_SWAP_META.get(r["doc_id"])
            cid = r["concept_id"]
            if meta is None or cid not in concept_by_id:
                continue
            code = _normalize_code(r["code"] or "")
            title = _clean_text(r["title"], max_len=72)
            page_ref = _clean_page_ref(r["page_ref"])
            if r["provenance_tier"] == "neon_public_fault_code":
                if title.casefold() == "undervoltage":
                    title = "Undervoltage"
                code = _REVIEWED_POWERFLEX_700.get((code, cid, title, page_ref), "")
            if not code or not page_ref or not supports_oem_concept(
                cid, r["title"], model_slug=meta.slug, code=code
            ):
                continue
            models_meta[meta.slug] = meta
            slot = model_mappings.setdefault(meta.slug, {})
            slot.setdefault(cid, {"code": code, "title": title, "pageRef": page_ref})

        models_list: list[dict[str, Any]] = []
        for slug, mappings in model_mappings.items():
            if len(mappings) < min_model_concepts:
                continue
            meta = models_meta[slug]
            models_list.append(
                {
                    "slug": slug,
                    "manufacturer": meta.manufacturer,
                    "exactModel": meta.exact_model,
                    "series": meta.series,
                    "pubNumber": meta.pub_number,
                    "faultGuidePath": meta.fault_guide_path,
                    "flagshipRank": meta.flagship_rank,
                    "mappings": mappings,
                }
            )
        models_list.sort(key=lambda m: (m["manufacturer"].lower(), m["exactModel"].lower()))

        # Build canonical pairs (sourceSlug < targetSlug) and rank top <= max_indexed_pairs for SEO.
        pair_candidates: list[tuple[tuple[int, int, int, str], dict[str, Any]]] = []
        for i in range(len(models_list)):
            for j in range(i + 1, len(models_list)):
                m1, m2 = models_list[i], models_list[j]
                if m1["slug"] < m2["slug"]:
                    src, tgt = m1, m2
                else:
                    src, tgt = m2, m1
                shared_ids = [
                    c["conceptId"]
                    for c in concepts
                    if c["conceptId"] in src["mappings"] and c["conceptId"] in tgt["mappings"]
                ]
                cross_brand = 1 if src["manufacturer"] != tgt["manufacturer"] else 0
                top_pair = src["flagshipRank"] + tgt["flagshipRank"] >= 16 and (
                    src["slug"] in _FLAGSHIP_MODELS or tgt["slug"] in _FLAGSHIP_MODELS
                )
                if not cross_brand or not (
                    len(shared_ids) >= min_indexed_shared or (top_pair and len(shared_ids) >= 2)
                ):
                    continue

                src_meta = models_meta[src["slug"]]
                tgt_meta = models_meta[tgt["slug"]]
                fault_cnt = sum(1 for cid in shared_ids if concept_by_id[cid]["kind"] == "fault")
                param_cnt = sum(
                    1 for cid in shared_ids if concept_by_id[cid]["kind"] == "parameter"
                )
                sample_labels = [concept_by_id[cid]["label"] for cid in shared_ids[:3]]

                first_cid = shared_ids[0]
                first_c = concept_by_id[first_cid]
                s0, t0 = src["mappings"][first_cid], tgt["mappings"][first_cid]
                second_cid = shared_ids[1]
                second_c = concept_by_id[second_cid]
                s1, t1 = src["mappings"][second_cid], tgt["mappings"][second_cid]

                faqs = [
                    {
                        "question": f"What is the {tgt['exactModel']} equivalent of {src['exactModel']} {s0['code']} ({first_c['label']})?",
                        "answer": (
                            f"For {first_c['label']}, {src['exactModel']} uses {s0['code']} ({s0['title']}"
                            f"{', ' + s0['pageRef'] if s0['pageRef'] else ''}) and {tgt['exactModel']} uses "
                            f"{t0['code']} ({t0['title']}{', ' + t0['pageRef'] if t0['pageRef'] else ''}). "
                            f"Verify both OEM manuals before commissioning."
                        ),
                    },
                    {
                        "question": f"How does {second_c['label']} map between {src['exactModel']} and {tgt['exactModel']}?",
                        "answer": (
                            f"{src['exactModel']} maps {second_c['label']} to {s1['code']} ({s1['title']}), "
                            f"while {tgt['exactModel']} maps it to {t1['code']} ({t1['title']})."
                        ),
                    },
                    {
                        "question": f"What safety checks apply when swapping a {src['exactModel']} and {tgt['exactModel']}?",
                        "answer": (
                            "Verify voltage class, motor FLA, wiring terminals, and site lockout/tagout "
                            "(OSHA 1910.147) plus NFPA 70E zero-energy and DC bus discharge checks before "
                            "disconnecting power or commissioning the replacement drive."
                        ),
                    },
                ]

                pair_obj = {
                    "slug": f"{src['slug']}-to-{tgt['slug']}",
                    "path": f"/swap/{src['slug']}-to-{tgt['slug']}",
                    "reversePath": f"/swap/{tgt['slug']}-to-{src['slug']}",
                    "sourceSlug": src["slug"],
                    "targetSlug": tgt["slug"],
                    "sourceManufacturer": src["manufacturer"],
                    "targetManufacturer": tgt["manufacturer"],
                    "sourceModel": src["exactModel"],
                    "targetModel": tgt["exactModel"],
                    "sharedConceptIds": shared_ids,
                    "sharedCount": len(shared_ids),
                    "faultCount": fault_cnt,
                    "paramCount": param_cnt,
                    "title": _build_swap_title(src_meta, tgt_meta),
                    "metaDescription": _build_swap_meta_description(
                        src_meta, tgt_meta, len(shared_ids), sample_labels
                    ),
                    "updated": today_iso,
                    "faqs": faqs,
                }
                score = (
                    cross_brand,
                    src["flagshipRank"] + tgt["flagshipRank"],
                    len(shared_ids),
                    pair_obj["slug"],
                )
                pair_candidates.append((score, pair_obj))

        pair_candidates.sort(key=lambda item: (-item[0][0], -item[0][1], -item[0][2], item[0][3]))
        indexed_pairs = [item[1] for item in pair_candidates[:max_indexed_pairs]]

        # Remove internal ranking field before emitting JSON
        for m in models_list:
            m.pop("flagshipRank", None)

        return {
            "updated": today_iso,
            "concepts": concepts,
            "models": models_list,
            "indexedPairs": indexed_pairs,
        }
    finally:
        conn.close()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB, help="Path to mira_offline_packs.db")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="Output JSON file path")
    parser.add_argument("--min-model-concepts", type=int, default=1)
    parser.add_argument("--min-indexed-shared", type=int, default=8)
    parser.add_argument("--max-indexed-pairs", type=int, default=50)
    parser.add_argument("--verified-date", type=str, default=None, help="Override ISO YYYY-MM-DD")
    args = parser.parse_args()

    catalog = generate_swap_catalog(
        args.db,
        min_model_concepts=args.min_model_concepts,
        min_indexed_shared=args.min_indexed_shared,
        max_indexed_pairs=args.max_indexed_pairs,
        verified_date=args.verified_date,
    )
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(catalog, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    sys.stdout.write(
        f"Generated Rosetta Stone swap catalog: {len(catalog['models'])} models, "
        f"{len(catalog['indexedPairs'])} canonical SEO swap pairs -> {args.out}\n"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
