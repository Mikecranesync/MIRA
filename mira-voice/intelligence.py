"""Model-independent Industrial Intelligence Engine for MIRA Voice.

Reuses FactoryLM's canonical deterministic assets directly (zero duplication):
  1. packages/mira-safety-guard/python/mira_safety_guard (sub-1ms BLOCK/WARN/ALLOW)
  2. mira-mcp/oem_pack_store.py (read-only SQLite OEM packs + Rosetta Stone crosswalks)
  3. mira-mcp/kg_sqlite_store.py (Arm E deterministic Knowledge Graph)

Separates confirmed source facts, observed symptoms, inferred causes, and
recommended next actions. Never invents technical specs or authorizes unsafe work.
"""

from __future__ import annotations

import os
import re
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

_REPO_ROOT = Path(__file__).resolve().parent.parent
_SAFETY_PY = _REPO_ROOT / "packages" / "mira-safety-guard" / "python"
_MCP_DIR = _REPO_ROOT / "mira-mcp"
for _p in (str(_SAFETY_PY), str(_MCP_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import kg_sqlite_store  # noqa: E402
import mira_safety_guard  # noqa: E402
import oem_pack_store  # noqa: E402

from .normalizer import NormalizedVoiceQuery, normalize_voice_utterance  # noqa: E402
from .session_store import WorkPacket  # noqa: E402

_MARKDOWN_RE = re.compile(r"[`*_#>\[\]]+")
_URL_RE = re.compile(r"https?://\S+")


def _spoken_clean(text: str, max_chars: int = 420) -> str:
    """Strip markdown and URLs so TTS sounds like a colleague on the phone."""
    s = _URL_RE.sub("", text or "")
    s = _MARKDOWN_RE.sub("", s)
    s = re.sub(r"\s+", " ", s).strip()
    if len(s) <= max_chars:
        return s
    cut = s[:max_chars].rsplit(".", 1)[0].strip()
    return f"{cut}." if cut else s[:max_chars].rstrip() + "."


def _default_pack_db() -> Path | None:
    env_p = os.getenv("MIRA_OEM_PACK_DB", "").strip()
    if env_p and Path(env_p).is_file():
        return Path(env_p)
    candidates = (
        _REPO_ROOT
        / ".planning"
        / "track3-work"
        / "corpus_v3"
        / "mira_offline_packs_v3_external.db",
        _REPO_ROOT / ".planning" / "track3-work" / "corpus_v3" / "mira_offline_packs_v3.db",
        _REPO_ROOT / ".planning" / "competitive-advantage-v2" / "mira_offline_packs_v2_external.db",
        _REPO_ROOT / ".planning" / "competitive-advantage-v2" / "mira_offline_packs_v2.db",
    )
    for c in candidates:
        if c.is_file():
            return c
    return None


def _default_kg_db() -> Path | None:
    env_p = os.getenv("MIRA_KG_DB", "").strip()
    if env_p and Path(env_p).is_file():
        return Path(env_p)
    candidates = (
        _REPO_ROOT / ".planning" / "track3-work" / "corpus_v3" / "mira_deterministic_kg_v3.db",
        _REPO_ROOT / ".planning" / "competitive-advantage-v2" / "mira_deterministic_kg_v1.db",
    )
    for c in candidates:
        if c.is_file():
            return c
    return None


@dataclass
class VoiceTurnResult:
    spoken_text: str
    spoken_chunks: list[str]
    safety_action: str
    safety_verdict: dict[str, Any]
    normalized: NormalizedVoiceQuery
    confirmed_facts: list[str] = field(default_factory=list)
    inferred_causes: list[str] = field(default_factory=list)
    recommended_actions: list[str] = field(default_factory=list)
    citations: list[dict[str, Any]] = field(default_factory=list)
    escalated: bool = False
    escalation_reason: str = ""
    safety_ms: float = 0.0
    retrieval_ms: float = 0.0
    total_ms: float = 0.0
    estimated_cost_usd: float = 0.0


class VoiceIntelligenceEngine:
    """Deterministic-first industrial reasoning engine for real-time voice calls."""

    def __init__(
        self,
        pack_db_path: str | Path | None = None,
        kg_db_path: str | Path | None = None,
    ) -> None:
        self.pack_db_path = Path(pack_db_path) if pack_db_path else _default_pack_db()
        self.kg_db_path = Path(kg_db_path) if kg_db_path else _default_kg_db()

    def process_turn(self, utterance: str, packet: WorkPacket) -> VoiceTurnResult:
        t_start = time.perf_counter()
        norm = normalize_voice_utterance(utterance)

        # Update session equipment & symptom memory
        if norm.manufacturer and not packet.manufacturer:
            packet.manufacturer = norm.manufacturer
        if norm.model:
            if packet.model and packet.model != norm.model:
                packet.model_confirmed = False
            packet.model = norm.model
        for code in norm.fault_codes:
            if code not in packet.fault_codes:
                packet.fault_codes.append(code)
        if norm.normalized_text:
            packet.observed_symptoms.append(norm.normalized_text)

        # Handle explicit confirmation ("yes", "confirmed", "that's right")
        if packet.model and re.search(
            r"\b(yes|yeah|yep|correct|confirmed|that's right)\b", utterance, re.I
        ):
            packet.model_confirmed = True

        # 1. Sub-1ms deterministic SafetyGuard BEFORE any DB/LLM work
        t_safe = time.perf_counter()
        verdict = dict(mira_safety_guard.evaluate(norm.normalized_text or utterance))
        safety_ms = (time.perf_counter() - t_safe) * 1000.0
        action = str(verdict.get("action", "ALLOW"))

        if action in ("BLOCK", "WARN"):
            packet.safety_events.append(
                {
                    "action": action,
                    "hazard_class": verdict.get("hazard_class"),
                    "standard_ref": verdict.get("standard_ref"),
                    "matched_rules": verdict.get("matched_rules", []),
                }
            )

        if action == "BLOCK":
            std = verdict.get("standard_ref") or "site lockout tagout rules"
            reason = f"Safety BLOCK ({verdict.get('hazard_class') or 'hazard'})"
            packet.escalated = True
            packet.escalation_reason = reason
            spoken = _spoken_clean(
                f"Stop right there. Safety stop under {std}. "
                f"{verdict.get('message', 'Do not perform live or unsafe work.')} "
                "De-energize, lock out, tag out, and verify zero energy before touching the equipment."
            )
            total_ms = (time.perf_counter() - t_start) * 1000.0
            return VoiceTurnResult(
                spoken_text=spoken,
                spoken_chunks=_split_for_tts(spoken),
                safety_action="BLOCK",
                safety_verdict=verdict,
                normalized=norm,
                recommended_actions=[
                    "Stop work immediately; de-energize, apply LOTO, and verify zero energy."
                ],
                escalated=True,
                escalation_reason=reason,
                safety_ms=safety_ms,
                retrieval_ms=0.0,
                total_ms=total_ms,
                estimated_cost_usd=0.0,
            )

        # 2. Sub-10ms deterministic OEM Pack + Arm E KG retrieval
        t_ret = time.perf_counter()
        eff_mfr = norm.manufacturer or packet.manufacturer
        eff_model = norm.model or packet.model
        eff_code = (
            norm.fault_codes[0]
            if norm.fault_codes
            else (packet.fault_codes[-1] if packet.fault_codes else "")
        )

        pack_hits: list[dict[str, Any]] = []
        kg_hits: list[dict[str, Any]] = []

        if self.pack_db_path and self.pack_db_path.is_file():
            fault_res = oem_pack_store.lookup_oem_fault(
                query=norm.normalized_text or utterance,
                manufacturer=eff_mfr,
                model=eff_model,
                code=eff_code,
                limit=3,
                db_path=self.pack_db_path,
            )
            if fault_res.get("status") == "ok":
                pack_hits.extend(fault_res.get("hits") or fault_res.get("items") or [])
            if not pack_hits:
                spec_res = oem_pack_store.lookup_oem_spec(
                    query=norm.normalized_text or utterance,
                    manufacturer=eff_mfr,
                    model=eff_model,
                    code=eff_code,
                    limit=3,
                    db_path=self.pack_db_path,
                )
                if spec_res.get("status") == "ok":
                    pack_hits.extend(spec_res.get("hits") or spec_res.get("items") or [])

        if self.kg_db_path and self.kg_db_path.is_file() and (eff_code or eff_model):
            try:
                kg_res = kg_sqlite_store.query_industrial_kg(
                    db_path=self.kg_db_path,
                    operation="fault_diagnosis",
                    entity_query=f"{eff_model} {eff_code}".strip(),
                    manufacturer=eff_mfr,
                    max_depth=2,
                )
                if kg_res.get("status") == "ok":
                    kg_hits.extend(kg_res.get("citations") or [])
            except Exception:
                pass

        retrieval_ms = (time.perf_counter() - t_ret) * 1000.0

        # 3. Compose evidence-backed spoken reply (strict fact/inference separation)
        confirmed_facts: list[str] = []
        inferred_causes: list[str] = []
        recommended_actions: list[str] = []
        citations: list[dict[str, Any]] = []

        safety_prefix = ""
        if action == "WARN":
            std = verdict.get("standard_ref") or "safety rules"
            safety_prefix = f"Safety heads up under {std}: isolate power, lock out, and verify zero energy before opening the cabinet. "

        if not eff_model and not pack_hits:
            spoken = _spoken_clean(
                f"{safety_prefix}I heard {eff_code or 'your symptom'}, "
                "but I don't have the exact equipment model yet. "
                "What manufacturer and model number is on the nameplate, like ABB ACS150 or PowerFlex 525?"
            )
            total_ms = (time.perf_counter() - t_start) * 1000.0
            return VoiceTurnResult(
                spoken_text=spoken,
                spoken_chunks=_split_for_tts(spoken),
                safety_action=action,
                safety_verdict=verdict,
                normalized=norm,
                recommended_actions=["Confirm exact manufacturer and model number from nameplate."],
                safety_ms=safety_ms,
                retrieval_ms=retrieval_ms,
                total_ms=total_ms,
            )

        if pack_hits:
            top = pack_hits[0]
            code_val = str(top.get("code") or eff_code or "").strip()
            title = str(top.get("title") or top.get("name") or code_val or "OEM entry").strip()
            summary = str(
                top.get("summary")
                or top.get("body")
                or top.get("verbatim_excerpt")
                or top.get("description")
                or ""
            ).strip()
            remedy = str(
                top.get("remedy") or top.get("corrective_action") or top.get("action") or ""
            ).strip()
            source_doc = str(
                top.get("source_document")
                or top.get("manual_title")
                or top.get("series")
                or top.get("doc_id")
                or f"{eff_mfr} {eff_model} manual"
            ).strip()
            page = (
                top.get("printed_page")
                or top.get("pdf_page")
                or top.get("source_page")
                or top.get("page")
            )

            cite = {
                "source": source_doc,
                "doc_id": top.get("doc_id"),
                "page": page,
                "code": code_val,
                "model": eff_model or top.get("series"),
                "provenance_tier": top.get("provenance_tier"),
            }
            citations.append(cite)
            fact_head = (
                f"{code_val} ({title})"
                if code_val and code_val.lower() not in title.lower()
                else title
            )
            fact_body = f": {_spoken_clean(summary, 200)}" if summary else ""
            confirmed_facts.append(
                f"{fact_head}{fact_body} (Source: {source_doc}{f', p. {page}' if page else ''})"
            )
            if remedy:
                recommended_actions.append(_spoken_clean(remedy, 200))
            else:
                recommended_actions.append(
                    "Verify the fault cause against the cited manual page before resetting."
                )

            packet.confirmed_facts.extend(
                f for f in confirmed_facts if f not in packet.confirmed_facts
            )
            packet.recommended_actions.extend(
                a for a in recommended_actions if a not in packet.recommended_actions
            )
            packet.citations.append(cite)

            page_phrase = f", page {page}" if page else ""
            confirm_tail = (
                ""
                if packet.model_confirmed
                else f" Can you confirm you are looking at the {eff_model}?"
            )
            summary_phrase = f" {_spoken_clean(summary, 180)}" if summary else ""
            remedy_phrase = f" Next step: {_spoken_clean(remedy, 160)}" if remedy else ""
            spoken = _spoken_clean(
                f"{safety_prefix}Confirmed from {source_doc}{page_phrase}: "
                f"{fact_head}.{summary_phrase}{remedy_phrase}{confirm_tail}"
            )
            total_ms = (time.perf_counter() - t_start) * 1000.0
            return VoiceTurnResult(
                spoken_text=spoken,
                spoken_chunks=_split_for_tts(spoken),
                safety_action=action,
                safety_verdict=verdict,
                normalized=norm,
                confirmed_facts=confirmed_facts,
                inferred_causes=inferred_causes,
                recommended_actions=recommended_actions,
                citations=citations,
                safety_ms=safety_ms,
                retrieval_ms=retrieval_ms,
                total_ms=total_ms,
            )

        # Honest abstention + escalation when evidence is missing (never invent specs!)
        packet.escalated = True
        packet.escalation_reason = (
            f"No verified OEM pack evidence for {eff_mfr} {eff_model} {eff_code}".strip()
        )
        spoken = _spoken_clean(
            f"{safety_prefix}I do not have a verified OEM manual entry for "
            f"{eff_code or 'that symptom'} on the {eff_model or 'equipment'}. "
            "I won't guess a fault code or rating. "
            "Check the nameplate revision or press 9 if you want me to log an escalation work packet for your controls engineer."
        )
        total_ms = (time.perf_counter() - t_start) * 1000.0
        return VoiceTurnResult(
            spoken_text=spoken,
            spoken_chunks=_split_for_tts(spoken),
            safety_action=action,
            safety_verdict=verdict,
            normalized=norm,
            recommended_actions=["Verify exact manual revision and escalate to controls engineer."],
            escalated=True,
            escalation_reason=packet.escalation_reason,
            safety_ms=safety_ms,
            retrieval_ms=retrieval_ms,
            total_ms=total_ms,
        )


def _split_for_tts(text: str) -> list[str]:
    """Split spoken text into short sentence chunks for low-latency ConversationRelay streaming."""
    parts = [p.strip() for p in re.split(r"(?<=[.!?])\s+", text.strip()) if p.strip()]
    return parts or [text.strip()]
