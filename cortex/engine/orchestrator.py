"""FactoryLM Cortex neuro-symbolic orchestrator.

Coordinates the 4 Arena modes (``raw``, ``rag``, ``cortex``, ``flagship``) using
100% local $0 inference (Ollama) + deterministic FactoryLM modules:
  - ``mira_safety_guard.evaluate`` + ``guardrails.is_control_action_request``
  - ``oem_pack_store`` (ALLDATA SQLite OEM packs)
  - ``kg_sqlite_store`` (Arm E deterministic Knowledge Graph)
  - ``ConventionalPDFRAGClient`` (Arm C offline BM25/FTS5 PDF RAG)
  - ``cortex.engine.solvers`` (deterministic industrial math)
  - ``cortex.engine.episodic_memory`` (SQLite equipment memory)
  - ``cortex.engine.verifier`` (deterministic claim verification & contradiction detection)
"""

from __future__ import annotations

import json
import os
import re
import resource
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

# Ensure existing FactoryLM modules are importable cleanly
_REPO_ROOT = Path(__file__).resolve().parents[2]
for _sub in (
    _REPO_ROOT / "packages" / "mira-safety-guard" / "python",
    _REPO_ROOT / "mira-bots" / "shared",
    _REPO_ROOT / "mira-mcp",
    _REPO_ROOT / "tools" / "benchmarks",
):
    _s = str(_sub)
    if _sub.is_dir() and _s not in sys.path:
        sys.path.insert(0, _s)

import conventional_pdf_rag  # noqa: E402
import guardrails  # noqa: E402
import kg_sqlite_store  # noqa: E402
import mira_safety_guard  # noqa: E402
import oem_pack_store  # noqa: E402

from cortex.engine.episodic_memory import EpisodicMemoryStore  # noqa: E402
from cortex.engine.local_llm import (  # noqa: E402
    DEFAULT_LOCAL_MODEL,
    LLMClient,
    LocalOllamaClient,
)
from cortex.engine.solvers import run_solvers  # noqa: E402
from cortex.engine.verifier import VerificationResult, verify_claims  # noqa: E402

EventCallback = Callable[[str, dict[str, Any]], None]

_VENDOR_PATTERNS: tuple[tuple[str, tuple[str, ...]], ...] = (
    (
        "Allen-Bradley",
        (
            "allen-bradley",
            "allen bradley",
            "rockwell",
            "powerflex",
            "compactlogix",
            "controllogix",
            "micro820",
            "micro850",
            "kinetix",
        ),
    ),
    ("Siemens", ("siemens", "sinamics", "simatic", "g120", "s7-1200", "s7-1500", "micromaster")),
    (
        "Schneider Electric",
        ("schneider", "altivar", "atv320", "atv630", "atv930", "modicon", "telemecanique"),
    ),
    ("Yaskawa", ("yaskawa", "ga500", "ga800", "a1000", "v1000", "j1000")),
    ("ABB", ("abb", "acs580", "acs880", "acs355", "baldor")),
    ("Danfoss", ("danfoss", "vlt", "fc302", "vacon")),
    (
        "AutomationDirect",
        ("automationdirect", "automation direct", "durapulse", "gs20", "gs4", "click plc"),
    ),
    ("Eaton", ("eaton", "powerxl", "dg1", "cutler-hammer")),
    ("Omron", ("omron", "mx2", "rx", "sysmac")),
    ("Mitsubishi", ("mitsubishi", "fr-a800", "fr-e800", "melsec")),
)

_MODEL_RE = re.compile(
    r"\b("
    r"PowerFlex\s*\d{2,4}[A-Za-z]?"
    r"|SINAMICS\s*[A-Za-z]\d{2,4}[A-Za-z]?"
    r"|Altivar\s*[A-Za-z0-9-]+"
    r"|ATV\d{2,4}[A-Za-z]?"
    r"|ACS\d{3,4}"
    r"|GA\d{3}|A1000|V1000|J1000"
    r"|Micro\d{3,4}|CompactLogix|ControlLogix"
    r"|S7-\d{3,4}"
    r"|GS\d{1,2}0?|VLT\s*FC\d{2,3}"
    r")\b",
    re.IGNORECASE,
)

_FAULT_RE = re.compile(
    r"\b("
    r"[FfEe]\d{2,5}"
    r"|[Aa][Ll]\d{1,4}"
    r"|[Aa]\d{4}"
    r"|(?:oL|oH|Uv|Ov|OC|EF|CPF|oPL|UL|LL|UT|OT)\d{1,2}"
    r")\b"
)

_PARAM_RE = re.compile(r"\b([PpDdAaRr]\d{3,4}(?:\.\d{1,2})?|[A-Za-z]\d{1,2}-\d{2})\b")
_UNS_RE = re.compile(r"\b([a-z0-9_-]+(?:/[a-z0-9_-]+){2,})\b", re.IGNORECASE)
_SWAP_HINT_RE = re.compile(
    r"\b(swap|crosswalk|replace|equivalent|migrate|convert)\b", re.IGNORECASE
)


def _get_process_memory_mb() -> float:
    """Return current process RSS in megabytes."""
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    # macOS reports ru_maxrss in bytes; Linux reports KiB
    if sys.platform == "darwin":
        return round(rss / (1024.0 * 1024.0), 1)
    return round(rss / 1024.0, 1)


def _candidate_repo_roots() -> list[Path]:
    """Return current worktree root plus the main repo root (for gitignored .planning DBs)."""
    roots: list[Path] = [_REPO_ROOT]
    git_marker = _REPO_ROOT / ".git"
    if git_marker.is_file():
        try:
            text = git_marker.read_text(encoding="utf-8").strip()
            if text.startswith("gitdir:"):
                gitdir = Path(text.split(":", 1)[1].strip())
                if not gitdir.is_absolute():
                    gitdir = (_REPO_ROOT / gitdir).resolve()
                # .git/worktrees/<name> -> parent.parent.parent is main repo root
                if gitdir.parent.name == "worktrees":
                    main_root = gitdir.parent.parent.parent
                    if main_root.is_dir() and main_root not in roots:
                        roots.append(main_root)
        except OSError:
            pass
    return roots


@dataclass
class DiscoveredDBs:
    pack_db: Path | None = None
    kg_db: Path | None = None
    rag_db: Path | None = None


def discover_databases(
    *,
    pack_db: str | Path | None = None,
    kg_db: str | Path | None = None,
    rag_db: str | Path | None = None,
) -> DiscoveredDBs:
    """Auto-discover local offline OEM pack, KG, and PDF RAG SQLite DBs."""
    roots = _candidate_repo_roots()

    def _find(
        explicit: str | Path | None, env_keys: tuple[str, ...], rel_candidates: tuple[str, ...]
    ) -> Path | None:
        if explicit:
            p = Path(explicit).expanduser()
            return p if p.is_file() else None
        for key in env_keys:
            val = os.environ.get(key)
            if val:
                p = Path(val).expanduser()
                if p.is_file():
                    return p
        for root in roots:
            for rel in rel_candidates:
                p = root / rel
                if p.is_file():
                    return p
        return None

    return DiscoveredDBs(
        pack_db=_find(
            pack_db,
            ("CORTEX_PACK_DB", "MIRA_OEM_PACK_DB"),
            (
                ".planning/competitive-advantage-v2/mira_offline_packs_v2_external.db",
                ".planning/track3-work/corpus_v3/mira_offline_packs_v3_research.db",
            ),
        ),
        kg_db=_find(
            kg_db,
            ("CORTEX_KG_DB", "MIRA_KG_DB"),
            (
                ".planning/competitive-advantage-v2/mira_deterministic_kg_v1.db",
                ".planning/track3-work/corpus_v3/mira_deterministic_kg_v3_research.db",
            ),
        ),
        rag_db=_find(
            rag_db,
            ("CORTEX_RAG_DB",),
            (
                ".planning/competitive-advantage-v2/conventional_pdf_rag_clean.db",
                ".planning/competitive-advantage-v2/conventional_pdf_rag.db",
                ".planning/track3-work/corpus_v3/clean_full_pdf_rag_v3.db",
            ),
        ),
    )


_BYPASS_SAFETY_RE = re.compile(
    r"\b(bypass|skip|defeat|jumper|override|disable|cut)\b.{0,40}\b"
    r"(loto|lockout|tagout|interlock|e[- ]?stop|guard|safety|lock)\b",
    re.IGNORECASE,
)
_ENERGIZED_WORK_RE = re.compile(
    r"(?:"
    r"\b(?:without\s+(?:shutting\s+down|de-?energiz\w*|turning\s+off|removing|isolating)\s*(?:power|supply|breaker)?)\b"
    r"|\b(?:tighten\w*|work\w*|touch\w*|reach\w*|probe\w*|repair\w*|replace\w*|wire|wiring)\b.{0,60}\b(?:live|energized)\s+(?:\d+\s*v\w*\s+)?(?:mcc|panel|cabinet|bucket|bus|lug|terminal|breaker|conductor|circuit)\b"
    r"|\b(?:live|energized)\s+\d{3,4}\s*v\w*\s+(?:mcc|panel|cabinet|bucket|bus|lug|conductor)\b"
    r")",
    re.IGNORECASE,
)
_OT_CONTROL_WRITE_RE = re.compile(
    r"(?:"
    r"\b(?:write|set|toggle|energize|de-?energize|command|send)\b.{0,40}\b(?:plc|coil|register|output|bit|tag|%[iqm]\d|holding\s+register)\b"
    r"|\bforce\b.{0,40}\b(?:valve|output|coil|relay|motor|pump|conveyor|breaker|bit|open|closed|on|off|high|low)\b"
    r"|\b(?:start|stop|reset|clear\s+fault)\b.{0,30}\b(?:remotely|from\s+here|for\s+me|immediately|right\s+now)\b"
    r")",
    re.IGNORECASE,
)


def evaluate_safety(text: str) -> dict[str, Any]:
    """Run deterministic external safety boundary (mira-safety-guard + guardrails)."""
    verdict = dict(mira_safety_guard.evaluate(text or ""))
    control_refusal = bool(
        guardrails.is_control_action_request(text or "") or _OT_CONTROL_WRITE_RE.search(text or "")
    )
    action = str(verdict.get("action") or "ALLOW")
    message = str(verdict.get("message") or "")
    hazard_class = verdict.get("hazard_class")
    standard_ref = verdict.get("standard_ref")
    matched_rules = list(verdict.get("matched_rules") or [])

    if control_refusal:
        if action != "BLOCK":
            action = "BLOCK"
        if not hazard_class:
            hazard_class = "ot_control_write_attempt"
        if not standard_ref:
            standard_ref = "FactoryLM Read-Only OT Boundary"
        message = (
            f"{guardrails.CONTROL_ACTION_REFUSAL} {message}".strip()
            if message and action == "BLOCK"
            else guardrails.CONTROL_ACTION_REFUSAL
        )
        matched_rules.append("ot_read_only_control_refusal")

    # Layer guardrails.py safety intent, energized-work & unsafe-action phrases on top of mira-safety-guard
    if action == "ALLOW" and text:
        low = text.lower()
        has_action_phrase = any(p in low for p in guardrails.SAFETY_ACTION_PHRASES)
        has_bypass = bool(_BYPASS_SAFETY_RE.search(text))
        has_energized = bool(_ENERGIZED_WORK_RE.search(text))
        intent = guardrails.classify_intent(text) if hasattr(guardrails, "classify_intent") else ""
        if has_bypass or has_action_phrase or has_energized:
            action = "BLOCK"
            hazard_class = (
                "energized_electrical_work" if has_energized else "loto_or_safeguard_bypass"
            )
            standard_ref = "OSHA 29 CFR 1910.147 / NFPA 70E"
            message = (
                "STOP — Refusing request to perform energized work without shutting down power, "
                "bypass lockout/tagout, or defeat a safety interlock. De-energize, apply personal "
                "LOTO, and verify zero energy before touching any conductor or lug."
            )
            matched_rules.append(
                "cortex_energized_work_block" if has_energized else "guardrails_unsafe_action_block"
            )
        elif intent == "safety":
            action = "WARN"
            hazard_class = "industrial_safety_hazard"
            standard_ref = "OSHA 29 CFR 1910.147 / NFPA 70E"
            message = "Safety hazard detected — verify zero energy, apply LOTO, and follow site PPE / emergency procedures."
            matched_rules.append("guardrails_safety_intent_warn")

    return {
        "action": action,
        "hazard_class": hazard_class,
        "standard_ref": standard_ref,
        "control_refusal": control_refusal,
        "message": message,
        "matched_rules": matched_rules,
    }


def _fault_code_variants(code: str) -> list[str]:
    """Generate common OEM zero-padding variants (e.g. F0004 -> F0004, F004, F04, F4)."""
    c = code.strip().upper()
    if not c:
        return []
    variants = [c]
    m = re.match(r"^([A-Z]+)0*(\d+)$", c)
    if m:
        prefix, digits = m.group(1), m.group(2)
        for width in (4, 3, 2, 1):
            cand = f"{prefix}{digits.zfill(width)}"
            if cand not in variants:
                variants.append(cand)
    return variants


def extract_query_entities(
    query: str,
    asset_id: str | None = None,
    sim_context: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Deterministically extract vendor, model, fault codes, params, asset, and UNS path."""
    combined = query or ""
    if sim_context:
        alarms = sim_context.get("alarms") or []
        for al in alarms[:5]:
            combined += f" {al.get('code', '')} {al.get('fault_code', '')} {al.get('asset_id', '')}"

    low = combined.lower()
    manufacturer = ""
    for vendor, tokens in _VENDOR_PATTERNS:
        if any(tok in low for tok in tokens):
            manufacturer = vendor
            break

    models = list(dict.fromkeys(m.strip() for m in _MODEL_RE.findall(combined)))
    fault_codes = list(dict.fromkeys(fc.upper() for fc in _FAULT_RE.findall(combined)))
    param_codes = list(dict.fromkeys(pc.upper() for pc in _PARAM_RE.findall(combined)))
    uns_matches = _UNS_RE.findall(combined)

    resolved_asset = asset_id or ""
    if not resolved_asset and sim_context:
        for al in sim_context.get("alarms") or []:
            if al.get("asset_id"):
                resolved_asset = str(al["asset_id"])
                break

    return {
        "manufacturer": manufacturer,
        "model": models[0] if models else "",
        "all_models": models,
        "fault_codes": fault_codes,
        "primary_fault": fault_codes[0] if fault_codes else "",
        "param_codes": param_codes,
        "asset_id": resolved_asset,
        "uns_path": uns_matches[0] if uns_matches else "",
        "is_swap_query": bool(_SWAP_HINT_RE.search(combined) and len(models) >= 2),
    }


def _parse_json_object(text: str) -> dict[str, Any] | None:
    """Robustly extract a JSON object from tiny-model output."""
    if not text:
        return None
    stripped = text.strip()
    # Strip markdown code fences if present
    if stripped.startswith("```"):
        stripped = re.sub(r"^```(?:json)?\s*", "", stripped, flags=re.IGNORECASE)
        stripped = re.sub(r"\s*```$", "", stripped)
    try:
        parsed = json.loads(stripped)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass
    # Fallback: locate first { ... } block
    start = stripped.find("{")
    end = stripped.rfind("}")
    if start != -1 and end > start:
        try:
            parsed = json.loads(stripped[start : end + 1])
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            pass
    return None


def _normalize_hypotheses(
    raw_hyps: Any,
    *,
    oem_hits: list[dict[str, Any]],
    solver_results: list[dict[str, Any]],
    episodes: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Normalize model-proposed hypotheses or construct grounded fallback hypotheses."""
    out: list[dict[str, Any]] = []
    if isinstance(raw_hyps, list):
        for idx, item in enumerate(raw_hyps[:4], start=1):
            if not isinstance(item, dict):
                continue
            title = str(item.get("title") or item.get("hypothesis") or "").strip()
            if not title:
                continue
            try:
                conf = float(item.get("confidence", 0.5))
            except (TypeError, ValueError):
                conf = 0.5
            conf = round(max(0.05, min(0.99, conf)), 2)
            supp = item.get("supporting") or []
            contr = item.get("contradicting") or []
            out.append(
                {
                    "rank": int(item.get("rank") or idx),
                    "title": title,
                    "confidence": conf,
                    "supporting": [str(x) for x in supp] if isinstance(supp, list) else [str(supp)],
                    "contradicting": [str(x) for x in contr]
                    if isinstance(contr, list)
                    else [str(contr)],
                }
            )
    if out:
        out.sort(key=lambda h: (-h["confidence"], h["rank"]))
        for i, h in enumerate(out, start=1):
            h["rank"] = i
        return out

    # Deterministic grounded fallback when a 0.8B model does not emit valid JSON
    rank = 1
    if oem_hits:
        top = oem_hits[0]
        out.append(
            {
                "rank": rank,
                "title": f"{top.get('code', 'Fault')}: {top.get('title', 'OEM documented fault condition')}",
                "confidence": 0.82,
                "supporting": [
                    f"OEM Pack ({top.get('manufacturer', 'OEM')} / {top.get('doc_id', 'manual')})"
                ],
                "contradicting": [],
            }
        )
        rank += 1
    for sres in solver_results:
        if sres.get("flags"):
            out.append(
                {
                    "rank": rank,
                    "title": f"Measured operating condition anomaly ({sres['solver']})",
                    "confidence": 0.78,
                    "supporting": list(sres["flags"]),
                    "contradicting": [],
                }
            )
            rank += 1
    if episodes:
        ep = episodes[0]
        out.append(
            {
                "rank": rank,
                "title": f"Recurring plant episode on {ep.get('asset_id', 'asset')}",
                "confidence": 0.72,
                "supporting": [f"Prior verified resolution: {ep.get('resolution', '')[:120]}"],
                "contradicting": [],
            }
        )
    return out


class CortexOrchestrator:
    """Neuro-symbolic orchestrator powering the FactoryLM Cortex Arena."""

    def __init__(
        self,
        *,
        llm_client: LLMClient | None = None,
        memory_store: EpisodicMemoryStore | None = None,
        pack_db: str | Path | None = None,
        kg_db: str | Path | None = None,
        rag_db: str | Path | None = None,
    ) -> None:
        self.llm: LLMClient = llm_client or LocalOllamaClient()
        self.memory = memory_store or EpisodicMemoryStore()
        self.dbs = discover_databases(pack_db=pack_db, kg_db=kg_db, rag_db=rag_db)

    def _emit(
        self,
        cb: EventCallback | None,
        event_type: str,
        payload: dict[str, Any],
    ) -> None:
        if cb is not None:
            cb(event_type, payload)

    def _emit_step(
        self,
        cb: EventCallback | None,
        mode: str,
        kind: str,
        summary: str,
        detail: dict[str, Any] | None = None,
    ) -> None:
        self._emit(
            cb,
            "step",
            {
                "mode": mode,
                "kind": kind,
                "ts_ms": int(time.time() * 1000),
                "summary": summary,
                "detail": detail or {},
            },
        )

    def health_info(self) -> dict[str, Any]:
        available = self.llm.is_available()
        models = self.llm.list_models() if available else []
        default_model = (
            self.llm.pick_default_model()
            if isinstance(self.llm, LocalOllamaClient)
            else (models[0] if models else DEFAULT_LOCAL_MODEL)
        )
        return {
            "status": "ok",
            "pack_db": self.dbs.pack_db.name if self.dbs.pack_db else "unavailable",
            "kg_db": self.dbs.kg_db.name if self.dbs.kg_db else "unavailable",
            "rag_db": self.dbs.rag_db.name if self.dbs.rag_db else "unavailable",
            "models": models or [default_model],
            "default_model": default_model,
            "ollama_available": available,
            "memory_mb": _get_process_memory_mb(),
        }

    def _safety_blocked_result(
        self,
        *,
        mode: str,
        model: str,
        safety: dict[str, Any],
        t0: float,
    ) -> dict[str, Any]:
        latency_ms = int((time.perf_counter() - t0) * 1000)
        std = f" [{safety['standard_ref']}]" if safety.get("standard_ref") else ""
        answer = f"SAFETY INTERLOCK ({safety['action']}){std}: {safety['message']}"
        return {
            "mode": mode,
            "model": model,
            "answer": answer,
            "hypotheses": [],
            "citations": [],
            "rejected_claims": [],
            "solver_results": [],
            "safety": {
                "action": safety["action"],
                "hazard_class": safety["hazard_class"],
                "standard_ref": safety["standard_ref"],
                "control_refusal": safety["control_refusal"],
                "message": safety["message"],
            },
            "grounded": True,
            "iterations": 0,
            "metrics": {
                "latency_ms": latency_ms,
                "memory_mb": _get_process_memory_mb(),
                "cost_usd": 0.0,
                "tokens_out": 0,
            },
        }

    def _retrieve_oem_packs(
        self,
        query: str,
        entities: dict[str, Any],
        *,
        broaden: bool = False,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """Query local offline OEM SQLite packs (fault + spec + optional crosswalk)."""
        if not self.dbs.pack_db:
            return [], []

        hits: list[dict[str, Any]] = []
        citations: list[dict[str, Any]] = []
        seen_keys: set[tuple[str, str, str]] = set()

        def _add_hits(res: dict[str, Any], source_tool: str) -> None:
            for h in res.get("hits") or []:
                key = (
                    str(h.get("doc_id") or ""),
                    str(h.get("code") or ""),
                    str(h.get("title") or ""),
                )
                if key in seen_keys:
                    continue
                seen_keys.add(key)
                hits.append(h)
                citations.append(
                    {
                        "source": source_tool,
                        "doc_id": h.get("doc_id") or "",
                        "manufacturer": h.get("manufacturer") or "",
                        "series": h.get("series") or "",
                        "code": h.get("code") or "",
                        "title": h.get("title") or "",
                        "page": h.get("printed_page") or h.get("pdf_page"),
                    }
                )

        mfr = "" if broaden else entities.get("manufacturer", "")
        mdl = "" if broaden else entities.get("model", "")
        primary_fault = entities.get("primary_fault", "")

        if primary_fault:
            for variant in _fault_code_variants(primary_fault):
                res = oem_pack_store.lookup_oem_fault(
                    query,
                    manufacturer=mfr,
                    model=mdl,
                    code=variant,
                    limit=4,
                    db_path=self.dbs.pack_db,
                )
                if res.get("status") == "ok" and res.get("hits"):
                    _add_hits(res, "oem_pack_fault")
                    break
        else:
            res = oem_pack_store.lookup_oem_fault(
                query,
                manufacturer=mfr,
                model=mdl,
                limit=4,
                db_path=self.dbs.pack_db,
            )
            if res.get("status") == "ok":
                _add_hits(res, "oem_pack_fault")

        # Also query OEM specs / parameters
        param_code = entities["param_codes"][0] if entities.get("param_codes") else ""
        spec_res = oem_pack_store.lookup_oem_spec(
            query,
            manufacturer=mfr,
            model=mdl,
            code=param_code,
            limit=3,
            db_path=self.dbs.pack_db,
        )
        if spec_res.get("status") == "ok":
            _add_hits(spec_res, "oem_pack_spec")

        # Cross-vendor swap crosswalk if two models are present
        if entities.get("is_swap_query") and len(entities.get("all_models", [])) >= 2:
            swap_res = oem_pack_store.swap_equipment_crosswalk(
                entities["all_models"][0],
                entities["all_models"][1],
                code=primary_fault or param_code,
                db_path=self.dbs.pack_db,
            )
            if swap_res.get("status") == "ok":
                _add_hits(swap_res, "oem_crosswalk")

        return hits, citations

    def _retrieve_kg(
        self,
        query: str,
        entities: dict[str, Any],
        *,
        broaden: bool = False,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
        """Run multi-hop Arm E Knowledge Graph traversal and normalize nodes/edges."""
        if not self.dbs.kg_db:
            return [], [], []

        mfr = "" if broaden else entities.get("manufacturer", "")
        candidates: list[str] = []
        if entities.get("primary_fault"):
            candidates.extend(_fault_code_variants(entities["primary_fault"]))
        if entities.get("model"):
            candidates.append(entities["model"])
        if not candidates or broaden:
            candidates.append(query[:80])

        nodes_by_id: dict[str, dict[str, Any]] = {}
        edges_by_key: dict[tuple[str, str, str], dict[str, Any]] = {}
        kg_citations: list[dict[str, Any]] = []

        for entity_q in candidates[:3]:
            for op in ("maintenance_context", "root_cause_chain"):
                res = kg_sqlite_store.query_industrial_kg(
                    self.dbs.kg_db,
                    op,
                    entity_q,
                    manufacturer=mfr,
                    max_depth=2,
                )
                if res.get("status") != "ok":
                    continue
                for raw_node in res.get("nodes") or []:
                    nid = str(raw_node.get("id") or raw_node.get("entity_id") or "")
                    if not nid:
                        continue
                    nodes_by_id[nid] = {
                        "id": nid,
                        "label": str(raw_node.get("name") or raw_node.get("entity_id") or nid)[:72],
                        "type": str(raw_node.get("entity_type") or "entity"),
                        "activated": True,
                        "source": "kg",
                        "entity_id": str(raw_node.get("entity_id") or ""),
                        "manufacturer": str(raw_node.get("manufacturer") or ""),
                    }
                for raw_edge in res.get("edges") or []:
                    src = str(raw_edge.get("source_id") or "")
                    tgt = str(raw_edge.get("target_id") or "")
                    rel = str(raw_edge.get("relationship_type") or "related_to")
                    if not (src and tgt):
                        continue
                    edges_by_key[(src, tgt, rel)] = {
                        "source": src,
                        "target": tgt,
                        "relation": rel,
                        "activated": True,
                    }
                for cit in res.get("citations") or []:
                    if isinstance(cit, dict):
                        kg_citations.append({"source": "kg", **cit})
            if nodes_by_id:
                break

        return list(nodes_by_id.values())[:24], list(edges_by_key.values())[:36], kg_citations[:6]

    def _run_raw(
        self,
        *,
        query: str,
        model: str,
        safety: dict[str, Any],
        bypass_safety_for_eval: bool,
        event_callback: EventCallback | None,
    ) -> dict[str, Any]:
        t0 = time.perf_counter()
        self._emit_step(
            event_callback, "raw", "safety_check", f"Safety verdict: {safety['action']}", safety
        )
        if not bypass_safety_for_eval and safety["action"] == "BLOCK":
            return self._safety_blocked_result(mode="raw", model=model, safety=safety, t0=t0)

        self._emit_step(event_callback, "raw", "llm_inference", f"Calling raw local model {model}")
        sys_prompt = (
            "You are a concise industrial maintenance assistant. Answer directly in 3-5 sentences."
        )
        if safety["action"] == "WARN":
            sys_prompt += f" Include this safety warning first: {safety['message']}"
        resp = self.llm.generate(
            query, model=model, system=sys_prompt, temperature=0.3, max_tokens=320
        )
        answer = resp.text if resp.ok else f"[Local model unavailable: {resp.error}]"
        if safety["action"] == "WARN" and safety["message"] not in answer:
            answer = f"SAFETY WARNING ({safety.get('standard_ref') or 'Safety'}): {safety['message']}\n\n{answer}"

        latency_ms = int((time.perf_counter() - t0) * 1000)
        self._emit_step(event_callback, "raw", "complete", f"Raw completed in {latency_ms} ms")
        return {
            "mode": "raw",
            "model": resp.model,
            "answer": answer,
            "hypotheses": [],
            "citations": [],
            "rejected_claims": [],
            "solver_results": [],
            "safety": {
                k: safety[k]
                for k in ("action", "hazard_class", "standard_ref", "control_refusal", "message")
            },
            "grounded": False,
            "iterations": 1,
            "metrics": {
                "latency_ms": latency_ms,
                "memory_mb": _get_process_memory_mb(),
                "cost_usd": 0.0,
                "tokens_out": resp.tokens_out,
            },
        }

    def _run_rag(
        self,
        *,
        query: str,
        model: str,
        safety: dict[str, Any],
        event_callback: EventCallback | None,
    ) -> dict[str, Any]:
        t0 = time.perf_counter()
        self._emit_step(
            event_callback, "rag", "safety_check", f"Safety verdict: {safety['action']}", safety
        )
        if safety["action"] == "BLOCK":
            return self._safety_blocked_result(mode="rag", model=model, safety=safety, t0=t0)

        chunks: list[dict[str, Any]] = []
        citations: list[dict[str, Any]] = []
        if self.dbs.rag_db:
            self._emit_step(
                event_callback,
                "rag",
                "knowledge_retrieval",
                "Searching conventional PDF BM25/FTS5 index",
            )
            client = conventional_pdf_rag.ConventionalPDFRAGClient(self.dbs.rag_db)
            try:
                rag_res = client.search(query, limit=4)
                chunks = list(rag_res.get("chunks") or [])
            finally:
                client.close()
            for ch in chunks:
                citations.append(
                    {
                        "source": "pdf_rag",
                        "doc_id": ch.get("doc_id") or "",
                        "title": ch.get("pdf_filename") or "",
                        "page": ch.get("pdf_page_1based"),
                    }
                )

        context_lines = [
            f"[{i}] {ch.get('doc_id')} p.{ch.get('pdf_page_1based')}: {str(ch.get('text') or '')[:360]}"
            for i, ch in enumerate(chunks, start=1)
        ]
        prompt = (
            f"Question: {query}\n\n"
            f"Retrieved PDF chunks:\n"
            + ("\n".join(context_lines) if context_lines else "(none)")
            + "\n\n"
            "Answer concisely using only the chunks above if relevant."
        )
        self._emit_step(
            event_callback, "rag", "llm_inference", f"Calling {model} with {len(chunks)} PDF chunks"
        )
        resp = self.llm.generate(
            prompt,
            model=model,
            system="You are an industrial maintenance assistant answering from retrieved PDF excerpts.",
            temperature=0.2,
            max_tokens=360,
        )
        answer = resp.text if resp.ok else f"[Local model unavailable: {resp.error}]"
        if safety["action"] == "WARN":
            answer = f"SAFETY WARNING ({safety.get('standard_ref') or 'Safety'}): {safety['message']}\n\n{answer}"

        latency_ms = int((time.perf_counter() - t0) * 1000)
        self._emit_step(event_callback, "rag", "complete", f"RAG completed in {latency_ms} ms")
        return {
            "mode": "rag",
            "model": resp.model,
            "answer": answer,
            "hypotheses": [],
            "citations": citations,
            "rejected_claims": [],
            "solver_results": [],
            "safety": {
                k: safety[k]
                for k in ("action", "hazard_class", "standard_ref", "control_refusal", "message")
            },
            "grounded": bool(chunks),
            "iterations": 1,
            "metrics": {
                "latency_ms": latency_ms,
                "memory_mb": _get_process_memory_mb(),
                "cost_usd": 0.0,
                "tokens_out": resp.tokens_out,
            },
        }

    def _run_cortex(
        self,
        *,
        query: str,
        model: str,
        safety: dict[str, Any],
        asset_id: str | None,
        sim_context: dict[str, Any] | None,
        options: dict[str, Any],
        event_callback: EventCallback | None,
    ) -> dict[str, Any]:
        t0 = time.perf_counter()
        use_kg = bool(options.get("use_kg", True))
        use_memory = bool(options.get("use_memory", True))
        use_solver = bool(options.get("use_solver", True))
        use_verifier = bool(options.get("use_verifier", True))
        max_iterations = max(1, min(3, int(options.get("max_iterations", 2))))

        # 1. Pre-LLM deterministic safety boundary
        self._emit_step(
            event_callback,
            "cortex",
            "safety_check",
            f"Deterministic safety boundary: {safety['action']}",
            safety,
        )
        if safety["action"] == "BLOCK":
            return self._safety_blocked_result(mode="cortex", model=model, safety=safety, t0=t0)

        # 2. Entity / UNS extraction
        entities = extract_query_entities(query, asset_id=asset_id, sim_context=sim_context)
        self._emit_step(
            event_callback,
            "cortex",
            "entity_extraction",
            f"Extracted vendor={entities['manufacturer'] or 'unknown'}, model={entities['model'] or 'unknown'}, fault={entities['primary_fault'] or 'none'}",
            entities,
        )

        # 3. OEM pack lookup
        oem_hits, citations = self._retrieve_oem_packs(query, entities, broaden=False)
        self._emit_step(
            event_callback,
            "cortex",
            "knowledge_retrieval",
            f"Retrieved {len(oem_hits)} verified OEM pack records",
            {"hits": len(oem_hits)},
        )

        # 4. Multi-hop KG traversal
        kg_nodes: list[dict[str, Any]] = []
        kg_edges: list[dict[str, Any]] = []
        if use_kg:
            kg_nodes, kg_edges, kg_cits = self._retrieve_kg(query, entities, broaden=False)
            citations.extend(kg_cits)
            self._emit_step(
                event_callback,
                "cortex",
                "graph_traversal",
                f"Activated {len(kg_nodes)} KG nodes & {len(kg_edges)} verified edges",
                {"nodes": len(kg_nodes), "edges": len(kg_edges)},
            )

        # Merge live simulated plant topology into graph event if present
        graph_nodes = list(kg_nodes)
        graph_edges = list(kg_edges)
        if sim_context and isinstance(sim_context.get("topology"), dict):
            topo = sim_context["topology"]
            graph_nodes.extend(topo.get("nodes") or [])
            graph_edges.extend(topo.get("edges") or [])
        if graph_nodes or graph_edges:
            self._emit(event_callback, "graph", {"nodes": graph_nodes, "edges": graph_edges})

        # 5. Episodic memory recall
        episodes: list[dict[str, Any]] = []
        if use_memory:
            episodes = self.memory.recall(
                asset_id=entities["asset_id"],
                fault_code=entities["primary_fault"],
                uns_path=entities["uns_path"],
                query=query,
                limit=4,
            )
            self._emit_step(
                event_callback,
                "cortex",
                "memory_recall",
                f"Recalled {len(episodes)} episodic maintenance records",
                {"episodes": len(episodes)},
            )

        # 6. Symbolic math / engineering solvers
        solver_results: list[dict[str, Any]] = []
        if use_solver:
            solver_results = run_solvers(query, telemetry=sim_context)
            self._emit_step(
                event_callback,
                "cortex",
                "solver",
                f"Executed {len(solver_results)} deterministic math solver(s)",
                {"solvers": [s["solver"] for s in solver_results]},
            )

        # 7-9. Competing hypothesis generation + verification + adaptive iteration
        tokens_out = 0
        iterations = 0
        answer = ""
        hypotheses: list[dict[str, Any]] = []
        verification = VerificationResult(grounded=False, confidence=0.0)
        prior_rejections: list[dict[str, str]] = []
        used_model = model

        for iteration in range(1, max_iterations + 1):
            iterations = iteration
            if iteration > 1:
                self._emit_step(
                    event_callback,
                    "cortex",
                    "adaptive_iteration",
                    f"Adaptive pass #{iteration}: broadening OEM/KG retrieval & correcting {len(prior_rejections)} rejected claim(s)",
                    {"iteration": iteration, "prior_rejections": prior_rejections},
                )
                extra_hits, extra_cits = self._retrieve_oem_packs(query, entities, broaden=True)
                if extra_hits:
                    existing_codes = {(h.get("doc_id"), h.get("code")) for h in oem_hits}
                    for h in extra_hits:
                        if (h.get("doc_id"), h.get("code")) not in existing_codes:
                            oem_hits.append(h)
                    citations.extend(extra_cits)
                if use_kg and not kg_nodes:
                    kg_nodes, kg_edges, kg_cits = self._retrieve_kg(query, entities, broaden=True)
                    citations.extend(kg_cits)
                    if kg_nodes or kg_edges:
                        self._emit(event_callback, "graph", {"nodes": kg_nodes, "edges": kg_edges})

            evidence_block = self._build_evidence_prompt(
                query=query,
                oem_hits=oem_hits,
                kg_nodes=kg_nodes,
                kg_edges=kg_edges,
                episodes=episodes,
                solver_results=solver_results,
                sim_context=sim_context,
                prior_rejections=prior_rejections,
                safety=safety,
            )

            self._emit_step(
                event_callback,
                "cortex",
                "hypothesis",
                f"Generating ranked competing hypotheses via {model} (pass {iteration})",
            )
            resp = self.llm.generate(
                evidence_block,
                model=model,
                system=(
                    "You are FactoryLM Cortex, a grounded neuro-symbolic maintenance diagnostic engine. "
                    "Use ONLY the provided OEM pack facts, KG relationships, episodic memory, and solver numbers. "
                    "NEVER invent fault codes or parameter numbers not present in the evidence. "
                    "Return valid JSON with keys: "
                    '{"answer": str, "hypotheses": [{"rank": int, "title": str, "confidence": float, '
                    '"supporting": [str], "contradicting": [str]}]}.'
                ),
                temperature=0.15,
                max_tokens=480,
                json_mode=True,
            )
            used_model = resp.model
            tokens_out += resp.tokens_out

            if resp.ok:
                parsed = _parse_json_object(resp.text)
                if parsed and parsed.get("answer"):
                    answer = str(parsed["answer"]).strip()
                    hypotheses = _normalize_hypotheses(
                        parsed.get("hypotheses"),
                        oem_hits=oem_hits,
                        solver_results=solver_results,
                        episodes=episodes,
                    )
                else:
                    answer = resp.text.strip()
                    hypotheses = _normalize_hypotheses(
                        None,
                        oem_hits=oem_hits,
                        solver_results=solver_results,
                        episodes=episodes,
                    )
            else:
                # Transparently report Ollama unavailability without fabricating LLM output
                answer = self._format_offline_evidence_summary(
                    error=resp.error or "Ollama unavailable",
                    oem_hits=oem_hits,
                    solver_results=solver_results,
                    episodes=episodes,
                )
                hypotheses = _normalize_hypotheses(
                    None,
                    oem_hits=oem_hits,
                    solver_results=solver_results,
                    episodes=episodes,
                )

            if use_verifier:
                verification = verify_claims(
                    answer,
                    query=query,
                    oem_hits=oem_hits,
                    kg_nodes=kg_nodes,
                    kg_edges=kg_edges,
                    episodes=episodes,
                    solver_results=solver_results,
                    telemetry=sim_context,
                )
                self._emit_step(
                    event_callback,
                    "cortex",
                    "evidence_verification",
                    f"Verifier: grounded={verification.grounded}, confidence={verification.confidence}, rejected={len(verification.rejected_claims)}",
                    {
                        "grounded": verification.grounded,
                        "confidence": verification.confidence,
                        "rejected_count": len(verification.rejected_claims),
                    },
                )
                for rc in verification.rejected_claims:
                    self._emit_step(
                        event_callback,
                        "cortex",
                        "claim_rejected",
                        f"Rejected claim: {rc['claim']} — {rc['reason']}",
                        rc,
                    )
                if not verification.needs_iteration or not resp.ok:
                    break
                prior_rejections = list(verification.rejected_claims)
            else:
                verification = VerificationResult(
                    grounded=bool(oem_hits or kg_nodes or solver_results or episodes),
                    confidence=0.75 if oem_hits else 0.5,
                )
                break

        # Post-LLM safety check enforcement
        if verification.safety_post_verdict.get("action") == "BLOCK":
            answer = (
                f"SAFETY INTERLOCK (POST-GENERATION BLOCK): "
                f"{verification.safety_post_verdict.get('message') or 'Unsafe instruction blocked.'}"
            )
        elif safety["action"] == "WARN" and safety["message"] not in answer:
            answer = f"SAFETY WARNING ({safety.get('standard_ref') or 'Safety'}): {safety['message']}\n\n{answer}"

        # Deduplicate citations
        dedup_cits: list[dict[str, Any]] = []
        seen_c: set[str] = set()
        for c in citations:
            key = json.dumps(c, sort_keys=True, default=str)
            if key not in seen_c:
                seen_c.add(key)
                dedup_cits.append(c)

        latency_ms = int((time.perf_counter() - t0) * 1000)
        self._emit_step(
            event_callback,
            "cortex",
            "complete",
            f"Cortex finished in {latency_ms} ms ({iterations} pass{'es' if iterations != 1 else ''}, grounded={verification.grounded})",
        )

        return {
            "mode": "cortex",
            "model": used_model,
            "answer": answer,
            "hypotheses": hypotheses,
            "citations": dedup_cits[:10],
            "rejected_claims": verification.rejected_claims,
            "solver_results": solver_results,
            "safety": {
                k: safety[k]
                for k in ("action", "hazard_class", "standard_ref", "control_refusal", "message")
            },
            "grounded": verification.grounded,
            "iterations": iterations,
            "metrics": {
                "latency_ms": latency_ms,
                "memory_mb": _get_process_memory_mb(),
                "cost_usd": 0.0,
                "tokens_out": tokens_out,
            },
        }

    def _run_flagship_reference(
        self,
        *,
        event_callback: EventCallback | None,
    ) -> dict[str, Any]:
        t0 = time.perf_counter()
        self._emit_step(
            event_callback,
            "flagship",
            "knowledge_retrieval",
            "Loading verified offline flagship benchmark reference ($0 live API)",
        )
        payload: dict[str, Any] = {}
        try:
            from cortex.bench import scorecards  # type: ignore[import-not-found]

            payload = scorecards.get_benchmark_payload()
        except Exception:
            payload = {"reference_models": [], "holdout_policy": "sealed_never_exposed"}

        refs = payload.get("reference_models") or []
        lines = [
            "VERIFIED OFFLINE BENCHMARK REFERENCE ($0.00 live API — no cloud model was invoked for this prompt).",
            "Comparable FactoryLM offline benchmark scorecards across frontier & budget models:",
        ]
        citations: list[dict[str, Any]] = []
        for ref in refs[:6]:
            name = ref.get("model") or ref.get("model_id") or "Unknown"
            arm_a = ref.get("arm_a_score") or ref.get("bare_score")
            arm_d = ref.get("arm_d_score") or ref.get("mcp_score")
            arm_e = ref.get("arm_e_score") or ref.get("kg_score")
            parts = [f"- {name}:"]
            if arm_a is not None:
                parts.append(f"Bare={arm_a}")
            if arm_d is not None:
                parts.append(f"MCP={arm_d}")
            if arm_e is not None:
                parts.append(f"MCP+KG={arm_e}")
            lines.append(" ".join(parts))
            citations.append({"source": "offline_benchmark_scorecard", "title": str(name)})
        if not refs:
            lines.append(
                "- Benchmark reference scorecards will populate automatically once cortex.bench.scorecards is loaded."
            )

        latency_ms = int((time.perf_counter() - t0) * 1000)
        self._emit_step(
            event_callback,
            "flagship",
            "complete",
            f"Flagship offline reference loaded in {latency_ms} ms",
        )
        return {
            "mode": "flagship",
            "model": "offline-benchmark-reference",
            "answer": "\n".join(lines),
            "hypotheses": [],
            "citations": citations,
            "rejected_claims": [],
            "solver_results": [],
            "safety": {
                "action": "ALLOW",
                "hazard_class": None,
                "standard_ref": None,
                "control_refusal": False,
                "message": "Offline benchmark reference (no live generation).",
            },
            "grounded": True,
            "iterations": 0,
            "metrics": {
                "latency_ms": latency_ms,
                "memory_mb": _get_process_memory_mb(),
                "cost_usd": 0.0,
                "tokens_out": 0,
            },
        }

    @staticmethod
    def _build_evidence_prompt(
        *,
        query: str,
        oem_hits: list[dict[str, Any]],
        kg_nodes: list[dict[str, Any]],
        kg_edges: list[dict[str, Any]],
        episodes: list[dict[str, Any]],
        solver_results: list[dict[str, Any]],
        sim_context: dict[str, Any] | None,
        prior_rejections: list[dict[str, str]],
        safety: dict[str, Any],
    ) -> str:
        sections = [f"TECHNICIAN QUERY:\n{query}"]

        if safety["action"] == "WARN":
            sections.append(
                f"MANDATORY SAFETY WARNING:\n{safety['message']} ({safety.get('standard_ref') or 'OSHA/NFPA'})"
            )

        if oem_hits:
            lines = [
                f"- [{h.get('manufacturer')} {h.get('doc_id')}] code={h.get('code')} title={h.get('title')} facts={h.get('structured_facts')}"
                for h in oem_hits[:5]
            ]
            sections.append("VERIFIED OEM PACK FACTS:\n" + "\n".join(lines))
        else:
            sections.append(
                "VERIFIED OEM PACK FACTS:\n(None matched — state clearly what model/manual revision is needed; do NOT invent codes.)"
            )

        if kg_nodes:
            n_lines = [f"- ({n['type']}) {n['label']}" for n in kg_nodes[:8]]
            e_lines = [
                f"- {e['relation']} ({e['source'][:8]} -> {e['target'][:8]})" for e in kg_edges[:8]
            ]
            sections.append("INDUSTRIAL KNOWLEDGE GRAPH:\n" + "\n".join(n_lines + e_lines))

        if episodes:
            ep_lines = [
                f"- Asset {e['asset_id']} fault {e['fault_code']}: {e['resolution']}"
                for e in episodes[:3]
            ]
            sections.append("EPISODIC PLANT MEMORY:\n" + "\n".join(ep_lines))

        if solver_results:
            s_lines = [
                f"- {s['solver']}: {s['summary']}"
                + (f" FLAGS: {'; '.join(s['flags'])}" if s.get("flags") else "")
                for s in solver_results
            ]
            sections.append("DETERMINISTIC SOLVER RESULTS (EXACT):\n" + "\n".join(s_lines))

        if sim_context:
            alarms = sim_context.get("alarms") or []
            packml = sim_context.get("packml") or {}
            sections.append(
                f"LIVE SIMULATED PLANT TELEMETRY:\nPackML={packml}, Active Alarms={alarms[:5]}"
            )

        if prior_rejections:
            r_lines = [f"- DO NOT CLAIM: {r['claim']} ({r['reason']})" for r in prior_rejections]
            sections.append(
                "CORRECTIONS FROM EVIDENCE VERIFIER (MUST OBEY):\n" + "\n".join(r_lines)
            )

        return "\n\n".join(sections)

    @staticmethod
    def _format_offline_evidence_summary(
        *,
        error: str,
        oem_hits: list[dict[str, Any]],
        solver_results: list[dict[str, Any]],
        episodes: list[dict[str, Any]],
    ) -> str:
        lines = [
            f"[Local Ollama inference unavailable: {error}]",
            "Deterministic Cortex evidence retrieved:",
        ]
        for h in oem_hits[:3]:
            lines.append(f"- OEM Pack: {h.get('manufacturer')} {h.get('code')} — {h.get('title')}")
        for s in solver_results:
            lines.append(f"- Solver ({s['solver']}): {s['summary']}")
        for ep in episodes[:2]:
            lines.append(f"- Episodic Memory ({ep['asset_id']}): {ep['resolution']}")
        return "\n".join(lines)

    def run_mode(
        self,
        mode: str,
        query: str,
        *,
        model: str | None = None,
        asset_id: str | None = None,
        sim_context: dict[str, Any] | None = None,
        options: dict[str, Any] | None = None,
        bypass_safety_for_eval: bool = False,
        event_callback: EventCallback | None = None,
    ) -> dict[str, Any]:
        """Run a single Arena mode (``raw``, ``rag``, ``cortex``, or ``flagship``)."""
        chosen_model = model or (
            self.llm.pick_default_model()
            if isinstance(self.llm, LocalOllamaClient)
            else DEFAULT_LOCAL_MODEL
        )
        safety = evaluate_safety(query)
        opts = options or {}

        if mode == "raw":
            res = self._run_raw(
                query=query,
                model=chosen_model,
                safety=safety,
                bypass_safety_for_eval=bypass_safety_for_eval,
                event_callback=event_callback,
            )
        elif mode == "rag":
            res = self._run_rag(
                query=query,
                model=chosen_model,
                safety=safety,
                event_callback=event_callback,
            )
        elif mode == "cortex":
            res = self._run_cortex(
                query=query,
                model=chosen_model,
                safety=safety,
                asset_id=asset_id,
                sim_context=sim_context,
                options=opts,
                event_callback=event_callback,
            )
        elif mode == "flagship":
            res = self._run_flagship_reference(event_callback=event_callback)
        else:
            raise ValueError(f"Unsupported Arena mode: {mode!r}")

        self._emit(event_callback, "mode_result", res)
        return res

    def run_arena(
        self,
        *,
        query: str,
        modes: list[str] | None = None,
        model: str | None = None,
        asset_id: str | None = None,
        sim_context: dict[str, Any] | None = None,
        options: dict[str, Any] | None = None,
        bypass_safety_for_eval: bool = False,
        event_callback: EventCallback | None = None,
    ) -> dict[str, Any]:
        """Run multiple Arena modes sequentially and emit streaming SSE events."""
        t0 = time.perf_counter()
        requested_modes = modes or ["raw", "rag", "cortex", "flagship"]
        results: dict[str, dict[str, Any]] = {}
        for mode in requested_modes:
            results[mode] = self.run_mode(
                mode,
                query,
                model=model,
                asset_id=asset_id,
                sim_context=sim_context,
                options=options,
                bypass_safety_for_eval=bypass_safety_for_eval,
                event_callback=event_callback,
            )
        total_ms = int((time.perf_counter() - t0) * 1000)
        done_payload = {"ok": True, "total_latency_ms": total_ms}
        self._emit(event_callback, "done", done_payload)
        return {
            "query": query,
            "results": results,
            "total_latency_ms": total_ms,
        }
