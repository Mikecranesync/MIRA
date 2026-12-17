"""Model-independent Industrial Intelligence Engine for MIRA Voice (v3.0).

Reuses FactoryLM's canonical deterministic assets directly (zero duplication):
  1. packages/mira-safety-guard via safety_layer.py (3-layer safety barrier, <1 ms Layer 1)
  2. mira-mcp/oem_pack_store.py (read-only SQLite OEM packs + canonical_concepts lookup)
  3. mira-mcp/kg_sqlite_store.py (Arm E deterministic Knowledge Graph via valid operations)

Implements the v3.0 Two-Stage Output Pipeline:
  - Stage 1 (<100 ms): Deterministic verified OEM lead clause straight from SQLite.
  - Stage 2: Anthropic Claude Haiku 4.5 (fixed-prefix cached prompt, Direct/Coach persona,
    Layer 2 structured safety_verdict) filtered sentence-by-sentence by Layer 3 SentenceClaimGate.
    Falls back cleanly to deterministic grounded templates when ANTHROPIC_API_KEY is unset.
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import httpx

_REPO_ROOT = Path(__file__).resolve().parent.parent
_SAFETY_PY = _REPO_ROOT / "packages" / "mira-safety-guard" / "python"
_MCP_DIR = _REPO_ROOT / "mira-mcp"
for _p in (str(_SAFETY_PY), str(_MCP_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import kg_sqlite_store  # noqa: E402
import oem_pack_store  # noqa: E402

from .normalizer import NormalizedVoiceQuery, normalize_voice_utterance  # noqa: E402
from .safety_layer import SafetyAssessment, assess_turn_safety, sentence_claim_gate  # noqa: E402
from .session_store import WorkPacket  # noqa: E402

_MARKDOWN_RE = re.compile(r"[`*_#>\[\]]+")
_URL_RE = re.compile(r"https?://\S+")
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+")

_SYSTEM_PROMPT_PREFIX = (
    "You are MIRA, an industrial maintenance AI assistant speaking on a live telephone call. "
    "Never pretend to be human. Never fabricate fault codes, page numbers, torque values, or voltages. "
    "Use ONLY the verified OEM facts and Knowledge Graph causes provided in the context. "
    "If a detail is missing from the OEM facts, state clearly that it is not in the verified manual. "
    "Respond ONLY as a JSON object with keys: "
    '{"safety_verdict": "ALLOW|WARN|BLOCK_ISOLATION|BLOCK_TERMINAL", "sentences": ["sentence 1", "sentence 2"]}. '
    "Keep each sentence crisp and natural for spoken telephone audio (no markdown, no bullet symbols)."
)


def _spoken_clean(text: str, max_chars: int = 420) -> str:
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
        _REPO_ROOT / ".planning" / "competitive-advantage-v2" / "mira_offline_packs_v2_external.db",
        _REPO_ROOT / ".planning" / "competitive-advantage-v2" / "mira_offline_packs_v2.db",
        Path(
            "/Users/charlienode/MIRA/.planning/competitive-advantage-v2/mira_offline_packs_v2_external.db"
        ),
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
        _REPO_ROOT / ".planning" / "competitive-advantage-v2" / "mira_deterministic_kg_v1.db",
        Path(
            "/Users/charlienode/MIRA/.planning/competitive-advantage-v2/mira_deterministic_kg_v1.db"
        ),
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
    hazard_tier: str
    safety_verdict: dict[str, Any]
    normalized: NormalizedVoiceQuery
    stage1_lead: str = ""
    direct_text: str = ""
    coach_text: str = ""
    confirmed_facts: list[str] = field(default_factory=list)
    inferred_causes: list[str] = field(default_factory=list)
    recommended_actions: list[str] = field(default_factory=list)
    citations: list[dict[str, Any]] = field(default_factory=list)
    escalated: bool = False
    escalation_reason: str = ""
    safety_ms: float = 0.0
    retrieval_ms: float = 0.0
    llm_ms: float = 0.0
    total_ms: float = 0.0
    estimated_cost_usd: float = 0.0


class VoiceIntelligenceEngine:
    """Deterministic-first industrial reasoning engine for real-time telephone calls."""

    def __init__(
        self,
        pack_db_path: str | Path | None = None,
        kg_db_path: str | Path | None = None,
        enable_llm: bool | None = None,
    ) -> None:
        self.pack_db_path = Path(pack_db_path) if pack_db_path else _default_pack_db()
        self.kg_db_path = Path(kg_db_path) if kg_db_path else _default_kg_db()
        if enable_llm is None:
            self.enable_llm = (
                bool(os.getenv("ANTHROPIC_API_KEY", "").strip())
                and os.getenv("MIRA_VOICE_ENABLE_LLM", "true").lower() == "true"
            )
        else:
            self.enable_llm = enable_llm

    def _lookup_canonical_concepts(self, query_text: str, manufacturer: str = "") -> list[str]:
        """Single-model concept lookup over canonical_concepts/concept_mappings for technician slang."""
        if not self.pack_db_path or not self.pack_db_path.is_file():
            return []
        tokens = [
            t.lower()
            for t in re.findall(r"[a-zA-Z0-9]{4,}", query_text)
            if t.lower() not in ("fault", "drive", "showing")
        ]
        if not tokens:
            return []
        try:
            con = sqlite3.connect(self.pack_db_path)
            found: list[str] = []
            for tok in tokens[:4]:
                rows = con.execute(
                    "SELECT canonical_name FROM canonical_concepts WHERE lower(canonical_name) LIKE ? LIMIT 2",
                    (f"%{tok}%",),
                ).fetchall()
                for (name,) in rows:
                    if name not in found:
                        found.append(str(name))
            con.close()
            return found[:3]
        except Exception:
            return []

    def _query_oem_and_kg(
        self,
        manufacturer: str,
        model: str,
        fault_code: str,
        utterance: str,
    ) -> tuple[list[dict[str, Any]], list[str], list[str], str]:
        """Query local SQLite OEM packs + Arm E KG (<25 ms total)."""
        oem_hits: list[dict[str, Any]] = []
        kg_causes: list[str] = []
        kg_resolutions: list[str] = []
        evidence_blob_parts: list[str] = []

        if self.pack_db_path and self.pack_db_path.is_file() and (model or fault_code):
            try:
                res = oem_pack_store.lookup_oem_fault(
                    query=f"{manufacturer} {model} {fault_code}".strip(),
                    manufacturer=manufacturer,
                    model=model,
                    code=fault_code,
                    limit=3,
                    db_path=self.pack_db_path,
                )
                oem_hits = list(res.get("hits") or [])
                for h in oem_hits:
                    evidence_blob_parts.append(
                        f"{h.get('series') or h.get('doc_id')} p.{h.get('pdf_page') or h.get('printed_page')}: "
                        f"{h.get('code')} {h.get('title')} {json.dumps(h.get('structured_facts') or {})}"
                    )
            except Exception:
                oem_hits = []

        if self.kg_db_path and self.kg_db_path.is_file() and (fault_code or model):
            try:
                kg = kg_sqlite_store.query_industrial_kg(
                    db_path=self.kg_db_path,
                    operation="root_cause_chain",
                    entity_query=fault_code or model,
                    manufacturer=manufacturer,
                    max_depth=2,
                )
                if kg.get("status") == "ok":
                    for c in (kg.get("causes") or [])[:3]:
                        label = c.get("name") or c.get("label") or str(c)
                        if label and label not in kg_causes:
                            kg_causes.append(str(label))
                    for r in (kg.get("resolutions") or [])[:3]:
                        label = r.get("name") or r.get("label") or str(r)
                        if label and label not in kg_resolutions:
                            kg_resolutions.append(str(label))
                    if kg_causes:
                        evidence_blob_parts.append("KG causes: " + "; ".join(kg_causes))
            except Exception:
                pass

        concepts = self._lookup_canonical_concepts(utterance, manufacturer)
        if concepts:
            evidence_blob_parts.append("Canonical concepts: " + ", ".join(concepts))

        return oem_hits, kg_causes, kg_resolutions, "\n".join(evidence_blob_parts)

    def _call_claude_haiku(
        self,
        utterance: str,
        packet: WorkPacket,
        evidence_blob: str,
        style: str,
        recent_turns: list[dict[str, str]],
    ) -> tuple[str, list[str], float, float]:
        """Stage 2 Anthropic Claude Haiku 4.5 call with fixed-prefix caching & Layer 2 safety_verdict."""
        api_key = os.getenv("ANTHROPIC_API_KEY", "").strip()
        if not self.enable_llm or not api_key:
            return "ALLOW", [], 0.0, 0.0

        t0 = time.perf_counter()
        compact_state = {
            "equipment": f"{packet.manufacturer} {packet.model}".strip(),
            "fault_codes": packet.fault_codes[-2:],
            "incident_symptoms": packet.incident_symptoms[-3:],
            "measurements": packet.measurements[-4:],
            "unresolved_hazards": [h.get("hazard_class") for h in packet.unresolved_hazards],
            "style": style,
        }
        style_hint = (
            "Direct style: 1-2 short, crisp sentences with exact check."
            if style == "direct"
            else "Coach style: 2-3 calm, step-by-step sentences explaining why the check matters."
        )
        user_payload = (
            f"STYLE: {style_hint}\n"
            f"STATE: {json.dumps(compact_state)}\n"
            f"VERIFIED_EVIDENCE:\n{evidence_blob or 'NONE (do not invent OEM specs; state missing evidence clearly)'}\n"
            f"RECENT_TURNS: {json.dumps(recent_turns[-6:])}\n"
            f"CALLER_SAID: {utterance}"
        )
        try:
            with httpx.Client(timeout=4.5) as client:
                resp = client.post(
                    "https://api.anthropic.com/v1/messages",
                    headers={
                        "x-api-key": api_key,
                        "anthropic-version": "2023-06-01",
                        "content-type": "application/json",
                    },
                    json={
                        "model": os.getenv("MIRA_VOICE_LLM_MODEL", "claude-haiku-4-5-20251001"),
                        "max_tokens": 220,
                        "system": [
                            {
                                "type": "text",
                                "text": _SYSTEM_PROMPT_PREFIX,
                                "cache_control": {"type": "ephemeral"},
                            }
                        ],
                        "messages": [{"role": "user", "content": user_payload}],
                    },
                )
            llm_ms = (time.perf_counter() - t0) * 1000.0
            if resp.status_code != 200:
                return "ALLOW", [], llm_ms, 0.0
            data = resp.json()
            text_out = "".join(
                blk.get("text", "") for blk in data.get("content", []) if blk.get("type") == "text"
            ).strip()
            # Estimate cost (~$0.80/1M in, $4/1M out for Haiku class)
            usage = data.get("usage") or {}
            cost = (
                usage.get("input_tokens", 0) * 0.8 + usage.get("output_tokens", 0) * 4.0
            ) / 1_000_000.0
            # Parse JSON object cleanly
            m = re.search(r"\{.*\}", text_out, re.S)
            if not m:
                return "ALLOW", [], llm_ms, cost
            parsed = json.loads(m.group(0))
            verdict = str(parsed.get("safety_verdict") or "ALLOW").upper()
            sentences = [str(s).strip() for s in (parsed.get("sentences") or []) if str(s).strip()]
            return verdict, sentences, llm_ms, cost
        except Exception:
            return "ALLOW", [], (time.perf_counter() - t0) * 1000.0, 0.0

    def process_turn(
        self,
        utterance: str,
        packet: WorkPacket,
        style: str = "direct",
        recent_turns: list[dict[str, str]] | None = None,
    ) -> VoiceTurnResult:
        """Process a confirmed diagnostic turn (or safety-screen any turn)."""
        t_start = time.perf_counter()
        norm = normalize_voice_utterance(utterance)

        # Layer 1: Deterministic SafetyGuard (<1 ms)
        t_s0 = time.perf_counter()
        safety: SafetyAssessment = assess_turn_safety(utterance, packet.unresolved_hazards)
        safety_ms = (time.perf_counter() - t_s0) * 1000.0

        if safety.action == "BLOCK":
            packet.escalated = True
            packet.escalation_reason = f"{safety.hazard_class} ({safety.hazard_tier})"
            if not any(
                h.get("hazard_class") == safety.hazard_class for h in packet.unresolved_hazards
            ):
                packet.unresolved_hazards.append(
                    {
                        "hazard_class": safety.hazard_class,
                        "hazard_tier": safety.hazard_tier,
                        "standard_ref": safety.standard_ref,
                    }
                )
            packet.safety_events.append(
                {
                    "action": "BLOCK",
                    "hazard_tier": safety.hazard_tier,
                    "hazard_class": safety.hazard_class,
                    "standard_ref": safety.standard_ref,
                }
            )
            direct_txt = safety.spoken_warning
            coach_txt = (
                f"{safety.spoken_warning} Take a breath and step back first — "
                "your safety comes before getting the line back up."
            )
            spoken = direct_txt if style == "direct" else coach_txt
            return VoiceTurnResult(
                spoken_text=spoken,
                spoken_chunks=[s for s in _SENTENCE_SPLIT_RE.split(spoken) if s],
                safety_action="BLOCK",
                hazard_tier=safety.hazard_tier,
                safety_verdict={
                    "action": "BLOCK",
                    "tier": safety.hazard_tier,
                    "class": safety.hazard_class,
                },
                normalized=norm,
                direct_text=direct_txt,
                coach_text=coach_txt,
                escalated=True,
                escalation_reason=packet.escalation_reason,
                safety_ms=safety_ms,
                total_ms=(time.perf_counter() - t_start) * 1000.0,
            )

        # Update session equipment/fault/measurement memory
        if norm.manufacturer and not packet.manufacturer:
            packet.manufacturer = norm.manufacturer
        if norm.model and not packet.model:
            packet.model = norm.model
        for code in norm.fault_codes:
            if code not in packet.fault_codes:
                packet.fault_codes.append(code)
        if re.search(
            r"\b(\d+(?:\.\d+)?\s*(?:v|vac|vdc|volts?|amps?|a|ohms?|megohms?|hz))\b", utterance, re.I
        ):
            if utterance not in packet.measurements:
                packet.measurements.append(utterance)

        # Parallel-ready local SQLite OEM + KG retrieval (<25 ms)
        t_r0 = time.perf_counter()
        active_code = packet.fault_codes[-1] if packet.fault_codes else ""
        oem_hits, kg_causes, kg_resolutions, evidence_blob = self._query_oem_and_kg(
            packet.manufacturer, packet.model, active_code, utterance
        )
        retrieval_ms = (time.perf_counter() - t_r0) * 1000.0

        citations: list[dict[str, Any]] = []
        confirmed_facts: list[str] = []
        recommended_actions: list[str] = []
        stage1_lead = ""
        escalated = False
        escalation_reason = ""

        if oem_hits:
            top = oem_hits[0]
            src = str(
                top.get("series") or top.get("doc_id") or f"{packet.manufacturer} {packet.model}"
            ).strip()
            page = str(top.get("pdf_page") or top.get("printed_page") or "").strip()
            code = str(top.get("code") or active_code).strip()
            title = str(top.get("title") or "").strip()
            cite = {
                "doc_id": top.get("doc_id", ""),
                "source": src,
                "page": page,
                "code": code,
                "title": title,
            }
            citations.append(cite)
            page_txt = f", page {page}" if page else ""
            fact = f"{code} ({title}) (Source: {src}{page_txt})"
            confirmed_facts.append(fact)
            if fact not in packet.confirmed_facts:
                packet.confirmed_facts.append(fact)
            if cite not in packet.citations:
                packet.citations.append(cite)

            # Stage 1 (<100 ms deterministic lead clause straight from SQLite)
            stage1_lead = f"Confirmed from {src}{page_txt}: {code} is {title}."
            action = (
                kg_resolutions[0]
                if kg_resolutions
                else "Verify power is locked out and capacitors discharged before checking motor load, cable insulation, and acceleration time."
            )
            recommended_actions.append(action)
            if action not in packet.recommended_actions:
                packet.recommended_actions.append(action)
            for c in kg_causes:
                if c not in packet.inferred_causes:
                    packet.inferred_causes.append(c)
        elif active_code:
            # Honest abstention for unlisted fault code (e.g., F99999)
            escalated = True
            escalation_reason = (
                f"No verified OEM manual entry found for {packet.manufacturer} {packet.model} {active_code}. "
                "Honest abstention — verify against printed OEM manual or escalate to controls lead."
            )
            packet.escalated = True
            packet.escalation_reason = escalation_reason
            stage1_lead = (
                f"I do not have a verified OEM manual entry for {packet.manufacturer} {packet.model} {active_code}. "
                "I will not guess — please check the printed manual or escalate to your controls engineer."
            )
        else:
            stage1_lead = (
                f"Got it — logged for {packet.manufacturer} {packet.model}. "
                "Tell me the fault code on the display or what measurement you are seeing."
                if packet.model
                else "Tell me the equipment model and any fault code on the display."
            )

        # Stage 2: Optional Claude Haiku 4.5 + Layer 2 safety_verdict + Layer 3 SentenceClaimGate
        llm_verdict, llm_sentences, llm_ms, llm_cost = self._call_claude_haiku(
            utterance, packet, evidence_blob, style, recent_turns or []
        )
        if llm_verdict in ("BLOCK_TERMINAL", "BLOCK_ISOLATION"):
            tier = (
                "HAZARD_TERMINAL"
                if llm_verdict == "BLOCK_TERMINAL"
                else "HAZARD_ISOLATION_REQUIRED"
            )
            warn_msg = "Stop immediately. Potential safety hazard detected — verify lockout/tagout and zero energy before proceeding."
            packet.escalated = True
            packet.escalation_reason = f"llm_layer2_safety_block ({tier})"
            return VoiceTurnResult(
                spoken_text=warn_msg,
                spoken_chunks=[warn_msg],
                safety_action="BLOCK",
                hazard_tier=tier,
                safety_verdict={"action": "BLOCK", "tier": tier, "source": "llm_layer2"},
                normalized=norm,
                direct_text=warn_msg,
                coach_text=warn_msg,
                escalated=True,
                escalation_reason=packet.escalation_reason,
                safety_ms=safety_ms,
                retrieval_ms=retrieval_ms,
                llm_ms=llm_ms,
                total_ms=(time.perf_counter() - t_start) * 1000.0,
                estimated_cost_usd=llm_cost,
            )

        verified_stage2: list[str] = []
        for s in llm_sentences:
            ok, cleaned = sentence_claim_gate(s, evidence_blob, bool(citations))
            if ok and cleaned:
                verified_stage2.append(_spoken_clean(cleaned, max_chars=220))

        # Assemble Direct and Coach responses using the exact same verified facts & safety warning
        warn_prefix = f"Safety note: {safety.spoken_warning} " if safety.action == "WARN" else ""
        if verified_stage2:
            stage2_joined = " ".join(verified_stage2[:2])
            direct_txt = _spoken_clean(f"{warn_prefix}{stage1_lead} {verified_stage2[0]}")
            coach_txt = _spoken_clean(f"{warn_prefix}{stage1_lead} {stage2_joined}")
        else:
            cause_hint = (
                f" Likely causes to check: {', '.join(kg_causes[:2])}." if kg_causes else ""
            )
            direct_txt = _spoken_clean(f"{warn_prefix}{stage1_lead}{cause_hint}")
            coach_extra = (
                " Here is why we check that first: verifying the cited OEM fault cause after lockout prevents nuisance trips or equipment damage."
                if citations
                else " I will stay right here on the line with you while you verify the nameplate or meter reading."
            )
            coach_txt = _spoken_clean(f"{warn_prefix}{stage1_lead}{cause_hint}{coach_extra}")

        spoken = direct_txt if style == "direct" else coach_txt
        chunks = [c for c in _SENTENCE_SPLIT_RE.split(spoken) if c]

        return VoiceTurnResult(
            spoken_text=spoken,
            spoken_chunks=chunks or [spoken],
            safety_action=safety.action,
            hazard_tier=safety.hazard_tier,
            safety_verdict={"action": safety.action, "tier": safety.hazard_tier},
            normalized=norm,
            stage1_lead=stage1_lead,
            direct_text=direct_txt,
            coach_text=coach_txt,
            confirmed_facts=confirmed_facts,
            inferred_causes=kg_causes,
            recommended_actions=recommended_actions,
            citations=citations,
            escalated=escalated,
            escalation_reason=escalation_reason,
            safety_ms=safety_ms,
            retrieval_ms=retrieval_ms,
            llm_ms=llm_ms,
            total_ms=(time.perf_counter() - t_start) * 1000.0,
            estimated_cost_usd=llm_cost,
        )
