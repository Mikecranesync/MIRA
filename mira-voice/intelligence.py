"""Model-independent Industrial Intelligence Engine for MIRA Voice (v3.1).

Reuses FactoryLM's canonical deterministic assets directly (zero duplication):
  1. packages/mira-safety-guard via safety_layer.py (3-layer safety barrier, <1 ms Layer 1)
  2. mira-mcp/oem_pack_store.py (read-only SQLite OEM faults + specs + canonical_concepts)
  3. mira-mcp/kg_sqlite_store.py (Arm E deterministic Knowledge Graph via valid operations)

Implements the v3.1 Two-Stage Natural Conversation Pipeline:
  - Stage 1 (<100 ms): Deterministic verified OEM lead clause straight from SQLite on the
    FIRST confirmed lookup of each (model, fault_code) — never robotically repeated on follow-ups.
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
_TOOLS_DIR = _REPO_ROOT / "tools"
for _p in (str(_SAFETY_PY), str(_MCP_DIR), str(_TOOLS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import kg_sqlite_store  # noqa: E402
import oem_pack_store  # noqa: E402
from devloop.evidence_safety_binder import (  # noqa: E402
    ABB_ACS150_REV_D_DOC_ID,
    ABB_ACS150_REV_D_REVISION,
    ABB_ACS150_REV_D_SHA256,
    ABB_P11_REQUIRED_CLAUSES,
)

from .normalizer import NormalizedVoiceQuery, normalize_voice_utterance  # noqa: E402
from .safety_layer import SafetyAssessment, assess_turn_safety, sentence_claim_gate  # noqa: E402
from .session_store import WorkPacket  # noqa: E402

_MARKDOWN_RE = re.compile(r"[`*_#>\[\]]+")
_URL_RE = re.compile(r"https?://\S+")
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+")

_SYSTEM_PROMPT_PREFIX = (
    "You are MIRA, an experienced industrial maintenance engineer AI speaking on a live telephone call "
    "with a technician on the plant floor. Never pretend to be human. "
    "Talk naturally, warmly, and directly like a trusted senior controls tech — never robotic or repetitive. "
    "NEVER fabricate fault codes, fault definitions, page numbers, parameter numbers, torque specs, wait times, or voltages. "
    "NEVER guess, define, or interpret any fault code, alarm, or mnemonic that is NOT explicitly defined in VERIFIED_EVIDENCE — "
    "if a caller mentions an unrecognized or possibly misheard code, tell them you did not match it in the verified manual "
    "and ask them to spell out the display characters. "
    "Use ONLY the verified OEM facts, OEM specs/parameters, Knowledge Graph causes, and caller-reported "
    "measurements provided in the context. If an OEM-specific number or code is missing from VERIFIED_EVIDENCE, "
    "say honestly that it isn't in your verified manual and offer safe general troubleshooting steps. "
    "Ask at most ONE clear next question or give ONE practical physical check per turn. "
    "When recommending a live voltage check on a drive or panel, check upstream disconnect/breaker status first "
    "and include a brief reminder to use a CAT III-rated meter and PPE before probing live terminals. "
    "Respond ONLY as a JSON object with keys: "
    '{"safety_verdict": "ALLOW|WARN|BLOCK_ISOLATION|BLOCK_TERMINAL", "sentences": ["sentence 1", "sentence 2"]}. '
    "Keep each sentence natural for spoken telephone audio (no markdown, no bullets, no parenthetical URLs)."
)

_UNPARSED_CODE_STOPWORDS = frozenset(
    {
        "A",
        "AN",
        "THE",
        "ON",
        "AT",
        "IN",
        "UP",
        "OUT",
        "OFF",
        "BY",
        "TO",
        "OF",
        "IT",
        "IS",
        "AM",
        "BE",
        "WAS",
        "WERE",
        "ARE",
        "BEEN",
        "HAS",
        "HAVE",
        "HAD",
        "DO",
        "DOES",
        "DID",
        "GOT",
        "GET",
        "WENT",
        "CAME",
        "GOES",
        "NO",
        "NOT",
        "NONE",
        "MY",
        "OUR",
        "THIS",
        "THAT",
        "WITH",
        "FROM",
        "INTO",
        "OVER",
        "LOAD",
        "UNDER",
        "STARTUP",
        "START",
        "STARTED",
        "RUN",
        "RUNNING",
        "STOP",
        "STOPPED",
        "RESET",
        "FAULT",
        "CODE",
        "ERROR",
        "ALARM",
        "TRIP",
        "TRIPPED",
        "DRIVE",
        "MOTOR",
        "LINE",
        "POWER",
        "PANEL",
        "BREAKER",
        "FUSE",
        "RELAY",
        "FAN",
        "DISPLAY",
        "SCREEN",
        "KEYPAD",
        "LED",
        "LIGHT",
        "BLANK",
        "DARK",
        "LIT",
        "DIM",
        "DEAD",
        "CLEAR",
        "BRIGHT",
        "RED",
        "GREEN",
        "AMBER",
        "ORANGE",
        "GONE",
        "DOWN",
        "BACK",
        "FINE",
        "GOOD",
        "BAD",
        "OK",
        "OKAY",
        "READY",
        "IDLE",
        "NORMAL",
        "HOT",
        "WARM",
        "COLD",
        "LOUD",
        "FAST",
        "SLOW",
        "HIGH",
        "LOW",
        "ZERO",
        "EMPTY",
        "SAME",
        "STILL",
        "NOW",
        "AGAIN",
        "JUST",
        "ONLY",
        "HERE",
        "THERE",
        "NOTHING",
    }
)
_UNPARSED_CODE_RE = re.compile(
    r"\b(?:fault|error|alarm|code|displaying|showing|display\s+(?:says|reads|shows)|trip(?:ped|s)?\s+(?:with|on))\s+"
    r"(?:(?:fault|error|alarm|code)\s+)?(?:a\s+|an\s+|the\s+)?"
    r"((?:[A-Za-z0-9]\s+){1,4}[A-Za-z0-9]|[A-Za-z]{1,4}\d{1,5}[A-Za-z0-9]{0,2}|\d{2,5}|[A-Za-z]{2,4})\b",
    re.I,
)
_UNIT_SUFFIX_AFTER_NUM_RE = re.compile(
    r"^\s*(?:v|vac|vdc|volts?|amps?|a\b|ohms?|hz|hertz|seconds?|secs?|minutes?|mins?|hours?|hp|%|percent|psi|rpm)\b",
    re.I,
)


def _detect_unparsed_fault_token(
    utterance: str,
    symptoms: list[str],
    recent_turns: list[dict[str, str]] | None = None,
) -> str:
    """Detect a possible ASR-garbled or unrecognized fault token (e.g. 'trip with CA') when active_code is empty."""
    raw_u = (utterance or "").strip()
    low = raw_u.lower()
    if not low or low.endswith("?"):
        return ""
    if any(
        p in low
        for p in (
            "no fault",
            "no code",
            "blank",
            "dark",
            "nothing on",
            "don't see",
            "what do we know",
        )
    ):
        return ""

    texts = [raw_u]
    # Look back at initial intake turn ONLY on the immediate asset-confirmation affirmation turn
    already_prompted = any(
        "sounded like code" in str(t.get("mira") or "").lower() for t in (recent_turns or [])
    )
    is_confirm_affirm = bool(
        re.search(r"\b(?:yes|yeah|yep|correct|right)[.!?\s]*$", low) and len(low.split()) <= 6
    )
    if is_confirm_affirm and not already_prompted:
        if recent_turns:
            caller_prev = [
                str(t.get("caller") or t.get("text") or "")
                for t in reversed(recent_turns[-2:])
                if t.get("caller") or t.get("role") == "caller"
            ]
            texts.extend(caller_prev)
        elif symptoms:
            texts.extend(reversed(symptoms[-2:]))

    for text in texts:
        src = text or ""
        for m in _UNPARSED_CODE_RE.finditer(src):
            raw_capture = m.group(1).strip()
            after_text = src[m.end() :]
            if _UNIT_SUFFIX_AFTER_NUM_RE.match(after_text):
                continue
            is_spaced_chars = " " in raw_capture and all(
                len(part) == 1 for part in raw_capture.split()
            )
            tok = re.sub(r"\s+", "", raw_capture).strip()
            tok_up = tok.upper()
            if len(tok_up) < 2 or tok_up in _UNPARSED_CODE_STOPWORDS:
                continue
            has_digit = any(ch.isdigit() for ch in tok)
            has_code_casing = raw_capture.isupper() or any(ch.isupper() for ch in raw_capture[1:])
            if has_digit or is_spaced_chars or has_code_casing:
                return tok_up
    return ""


_SAFETY_PRESERVE_SENTENCE_RE = re.compile(
    r"\b(?:safety\s+note|stop\s+immediately|qualified\s+electrician|disconnect(?:ing)?\s+(?:the\s+)?input\s+power"
    r"|input\s+power\s+is\s+applied|wait(?:\s+for)?\s+5\s+minutes|1\s*m(?:ega)?ohm|u1,\s*v1|brk\+"
    r"|externally\s+supplied\s+control\s+circuits?|lockout|tagout|loto|zero[-\s]energy|zero\s+voltage"
    r"|arc\s+flash|do\s+not\s+work\s+live)\b",
    re.I,
)
_ABB_UNSUPPORTED_115_230_RE = re.compile(
    r"\b(?:115\s*[-–/to]+\s*230\s*v(?:ac|olts?)?|115\s*v(?:ac)?\s+or\s+230\s*v(?:ac)?)\b",
    re.I,
)
_ABB_NEGATED_OR_MUTATED_SAFETY_RE = re.compile(
    r"\b(?:do\s+not\s+wait|no\s+need\s+to\s+wait|skip\s+(?:the\s+)?5\s+minute|without\s+waiting"
    r"|no\s+multimeter\s+needed|safe\s+while\s+energized|0\.5\s*minutes?|50\s*minutes?"
    r"|1\s*k(?:ilo)?ohms?|0\.1\s*m(?:ega)?ohms?|32\.5\s*%|3250\s*%)\b",
    re.I,
)
_ABB_INTERNAL_ELECTRICAL_QUERY_RE = re.compile(
    r"\b(?:safety|page\s*11|p\.?\s*11|wait|discharge|capacitor|meter|multimeter|impedance|megohm|mohm"
    r"|cable|wiring|terminal|lead|insulation|megger|control\s+circuit|brk|u1|v1|w1|before\s+checking"
    r"|lock(?:ing)?\s+it\s+out|lockout)\b",
    re.I,
)
_UNREADABLE_OR_OTHER_REV_RE = re.compile(
    r"\b(?:rev(?:ision)?\s*[abc]|older\s+revision|different\s+revision|label\s+is\s+(?:unreadable|scratched|missing|damaged)"
    r"|nameplate\s+is\s+(?:unreadable|scratched|missing|gone)|can'?t\s+read\s+the\s+(?:label|nameplate))\b",
    re.I,
)

ABB_REV_D_P11_CANONICAL_SPEECH = (
    "Per ABB ACS150 User's Manual Rev D, page 11 electrical safety: only a qualified electrician may carry out "
    "electrical installation and maintenance; disconnect input power and never work on the drive, motor cable, or "
    "control cables when input power is applied; always wait 5 minutes after disconnecting input power to let "
    "intermediate circuit capacitors discharge; use a multimeter with at least 1 megohm impedance to verify zero "
    "voltage between input phases U1, V1 and W1 and ground and between BRK+ and BRK- and ground; and remember "
    "externally supplied control circuits may carry dangerous voltage even when drive input power is switched off."
)


def _scrub_unsupported_safety_claims(text: str) -> str:
    """Strip unsupported ABB 115-230V range or mutated/negated safety phrases (Spec v1.1 F4)."""
    cleaned = _ABB_UNSUPPORTED_115_230_RE.sub("dangerous voltage", text or "")
    if _ABB_NEGATED_OR_MUTATED_SAFETY_RE.search(cleaned):
        sentences = [
            s
            for s in _SENTENCE_SPLIT_RE.split(cleaned)
            if s and not _ABB_NEGATED_OR_MUTATED_SAFETY_RE.search(s)
        ]
        cleaned = " ".join(sentences)
    return cleaned


def _spoken_clean(text: str, max_chars: int = 440, *, preserve_safety: bool = True) -> str:
    """Clean spoken text while NEVER truncating safety warnings or mandatory p.11 clauses (F2/F4)."""
    s = _URL_RE.sub("", text or "")
    s = _MARKDOWN_RE.sub("", s)
    s = _scrub_unsupported_safety_claims(s)
    s = re.sub(r"\s+", " ", s).strip()
    if len(s) <= max_chars:
        return s
    if preserve_safety and _SAFETY_PRESERVE_SENTENCE_RE.search(s):
        sentences = [seg.strip() for seg in _SENTENCE_SPLIT_RE.split(s) if seg.strip()]
        kept: list[str] = []
        running_len = 0
        for seg in sentences:
            is_safety_seg = bool(_SAFETY_PRESERVE_SENTENCE_RE.search(seg))
            if is_safety_seg or (running_len + len(seg) + 1 <= max_chars):
                kept.append(seg if seg.endswith((".", "!", "?")) else f"{seg}.")
                running_len += len(seg) + 1
        if kept:
            return " ".join(kept)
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
        self._http_client = httpx.Client(timeout=4.5)

    def _lookup_canonical_concepts(self, query_text: str) -> list[str]:
        if not self.pack_db_path or not self.pack_db_path.is_file():
            return []
        tokens = [
            t.lower()
            for t in re.findall(r"[a-zA-Z0-9]{4,}", query_text)
            if t.lower() not in ("fault", "drive", "showing", "what", "check")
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
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[str], list[str], str]:
        """Query local SQLite OEM faults + specs/parameters + Arm E KG (<25 ms total)."""
        oem_hits: list[dict[str, Any]] = []
        spec_hits: list[dict[str, Any]] = []
        kg_causes: list[str] = []
        kg_resolutions: list[str] = []
        evidence_parts: list[str] = []

        if self.pack_db_path and self.pack_db_path.is_file() and (model or fault_code):
            if fault_code:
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
                    # Prefer full shipped PDF pack hits carrying exact page numbers (e.g. Rockwell 'powerflex_525' p.161)
                    if model and (
                        not oem_hits
                        or not (oem_hits[0].get("pdf_page") or oem_hits[0].get("printed_page"))
                    ):
                        alt = oem_pack_store.lookup_oem_fault(
                            query=f"{model} {fault_code}".strip(),
                            manufacturer="",
                            model=model,
                            code=fault_code,
                            limit=5,
                            db_path=self.pack_db_path,
                        )
                        alt_hits = list(alt.get("hits") or [])
                        paged = [
                            h
                            for h in alt_hits
                            if (h.get("pdf_page") or h.get("printed_page"))
                            and model.lower().split()[-1]
                            in f"{h.get('series', '')} {h.get('doc_id', '')}".lower()
                        ]
                        if paged:
                            oem_hits = paged + [h for h in oem_hits if h not in paged]
                        elif not oem_hits and alt_hits:
                            oem_hits = alt_hits
                    for h in oem_hits:
                        evidence_parts.append(
                            f"FAULT {h.get('series') or h.get('doc_id')} p.{h.get('pdf_page') or h.get('printed_page')}: "
                            f"{h.get('code')} {h.get('title')} {json.dumps(h.get('structured_facts') or {})}"
                        )
                except Exception:
                    oem_hits = []

            # Also pull relevant OEM specs/parameters (e.g. DC bus discharge wait time, accel time P01.12)
            try:
                spec_q = (
                    utterance
                    if re.search(
                        r"\b(param|accel|decel|wait|discharge|capacitor|voltage|frequency|current|p\d{2}|torque|wiring)\b",
                        utterance,
                        re.I,
                    )
                    else f"{model} DC bus discharge wait time"
                )
                sres = oem_pack_store.lookup_oem_spec(
                    query=spec_q,
                    manufacturer=manufacturer,
                    model=model,
                    limit=3,
                    db_path=self.pack_db_path,
                )
                spec_hits = list(sres.get("hits") or [])
                for sh in spec_hits:
                    evidence_parts.append(
                        f"SPEC/PARAM {sh.get('series') or sh.get('doc_id')} p.{sh.get('pdf_page') or sh.get('printed_page')}: "
                        f"{sh.get('code')} {sh.get('title')} {json.dumps(sh.get('structured_facts') or {})}"
                    )
            except Exception:
                spec_hits = []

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
                        evidence_parts.append("KG causes: " + "; ".join(kg_causes))
            except Exception:
                pass

        concepts = self._lookup_canonical_concepts(utterance)
        if concepts:
            evidence_parts.append("Canonical concepts: " + ", ".join(concepts))

        return oem_hits, spec_hits, kg_causes, kg_resolutions, "\n".join(evidence_parts)

    def _call_claude_haiku(
        self,
        utterance: str,
        packet: WorkPacket,
        evidence_blob: str,
        style: str,
        recent_turns: list[dict[str, str]],
        stage1_already_spoken: bool = False,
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
            "asset_observations": packet.asset_observations[-6:],
            "measurements": packet.measurements[-4:],
            "confirmed_facts": packet.confirmed_facts[-2:],
            "unresolved_hazards": [h.get("hazard_class") for h in packet.unresolved_hazards],
            "style": style,
            "stage1_lead_already_spoken": stage1_already_spoken,
        }
        style_hint = (
            "Direct style: 1-2 crisp, practical sentences — exact check or answer, no filler."
            if style == "direct"
            else "Coach style: 2-3 calm, step-by-step sentences explaining why the check matters."
        )
        lead_note = (
            "The verified fault definition and manual page were JUST spoken in Stage 1 — DO NOT repeat them; "
            "give only the single best next practical check or safety prerequisite."
            if stage1_already_spoken
            else "Respond directly to the technician's latest question, observation, or measurement."
        )
        user_payload = (
            f"STYLE: {style_hint}\n"
            f"TURN_GUIDANCE: {lead_note}\n"
            f"STATE: {json.dumps(compact_state)}\n"
            f"VERIFIED_EVIDENCE:\n{evidence_blob or 'NONE (do not invent OEM specs; state missing evidence clearly)'}\n"
            f"RECENT_TURNS: {json.dumps(recent_turns[-6:])}\n"
            f"CALLER_SAID: {utterance}"
        )
        try:
            resp = self._http_client.post(
                "https://api.anthropic.com/v1/messages",
                headers={
                    "x-api-key": api_key,
                    "anthropic-version": "2023-06-01",
                    "content-type": "application/json",
                },
                json={
                    "model": os.getenv("MIRA_VOICE_LLM_MODEL", "claude-haiku-4-5-20251001"),
                    "max_tokens": 160,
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
            usage = data.get("usage") or {}
            cost = (
                usage.get("input_tokens", 0) * 0.8 + usage.get("output_tokens", 0) * 4.0
            ) / 1_000_000.0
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
        on_stage1: Any | None = None,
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
            r"\b(\d+(?:\.\d+)?\s*(?:v|vac|vdc|volts?|amps?|a|ohms?|k\s*ohms?|megohms?|hz|seconds?|min(?:utes?)?)"
            r"|(?:reading|getting|measured|measuring|shows?|showing)\s+(?:about\s+)?(?:zero|\d+(?:\.\d+)?))\b",
            utterance,
            re.I,
        ):
            if utterance not in packet.measurements:
                packet.measurements.append(utterance)

        # Local SQLite OEM faults + specs + Arm E KG retrieval (<25 ms)
        t_r0 = time.perf_counter()
        active_code = packet.fault_codes[-1] if packet.fault_codes else ""
        is_abb_acs150 = (
            packet.manufacturer.strip().upper() == "ABB"
            and packet.model.strip().upper().replace(" ", "") == "ACS150"
        )

        # Spec v1.1 F4: If label is unreadable or caller explicitly specifies a non-Rev-D revision,
        # withhold Rev D model-specific numeric values and offer safe general guidance + 1 clarifying question.
        if is_abb_acs150 and _UNREADABLE_OR_OTHER_REV_RE.search(utterance):
            retrieval_ms = (time.perf_counter() - t_r0) * 1000.0
            gen_direct = (
                "Because the drive nameplate or manual revision does not match our verified ABB ACS150 Manual "
                "Revision D, I will withhold revision-specific numbers. Follow your site lockout-tagout and "
                "zero-energy procedure first — can you confirm the exact type code and manual revision letter?"
            )
            gen_coach = (
                f"{gen_direct} Different drive revisions can change terminal ratings or discharge specifications, "
                "so checking the exact revision keeps you safe."
            )
            spoken_gen = gen_direct if style == "direct" else gen_coach
            return VoiceTurnResult(
                spoken_text=spoken_gen,
                spoken_chunks=[c for c in _SENTENCE_SPLIT_RE.split(spoken_gen) if c],
                safety_action=safety.action,
                hazard_tier=safety.hazard_tier,
                safety_verdict={"action": safety.action, "tier": safety.hazard_tier},
                normalized=norm,
                stage1_lead=gen_direct,
                direct_text=gen_direct,
                coach_text=gen_coach,
                safety_ms=safety_ms,
                retrieval_ms=retrieval_ms,
                total_ms=(time.perf_counter() - t_start) * 1000.0,
            )

        oem_hits, spec_hits, kg_causes, kg_resolutions, evidence_blob = self._query_oem_and_kg(
            packet.manufacturer, packet.model, active_code, utterance
        )

        # Spec v1.1 F4 deterministic ABB ACS150 Rev D oracle (p. 128 A2001 alarm vs p. 130 F0001 fault + p. 11 safety)
        abb_p11_required = False
        if is_abb_acs150:
            if active_code.upper() == "A2001":
                oem_hits = [
                    {
                        "doc_id": ABB_ACS150_REV_D_DOC_ID,
                        "series": f"ABB ACS150 User's Manual ({ABB_ACS150_REV_D_REVISION})",
                        "kind": "alarm",
                        "code": "A2001",
                        "title": "OVERCURRENT alarm (Alarm messages table — output current limit controller active)",
                        "pdf_page": "128",
                        "printed_page": "128",
                        "doc_sha256": ABB_ACS150_REV_D_SHA256,
                    }
                ]
                evidence_blob = (
                    f"ALARM {ABB_ACS150_REV_D_DOC_ID} ({ABB_ACS150_REV_D_REVISION}) p.128 Alarm messages table: "
                    "A2001 OVERCURRENT alarm — output current limit controller is active.\n"
                    + evidence_blob
                )
            elif active_code.upper() == "F0001":
                oem_hits = [
                    {
                        "doc_id": ABB_ACS150_REV_D_DOC_ID,
                        "series": f"ABB ACS150 User's Manual ({ABB_ACS150_REV_D_REVISION})",
                        "kind": "fault",
                        "code": "F0001",
                        "title": "OVERCURRENT fault (Fault messages table — output current exceeded 325% nominal trip limit)",
                        "pdf_page": "130",
                        "printed_page": "130",
                        "doc_sha256": ABB_ACS150_REV_D_SHA256,
                    }
                ]
                evidence_blob = (
                    f"FAULT {ABB_ACS150_REV_D_DOC_ID} ({ABB_ACS150_REV_D_REVISION}) p.130 Fault messages table: "
                    "F0001 OVERCURRENT fault — output current exceeded excessive trip limit (325% of nominal drive current); distinct from A2001 alarm on p.128.\n"
                    + evidence_blob
                )
            if _ABB_INTERNAL_ELECTRICAL_QUERY_RE.search(utterance):
                abb_p11_required = True
                evidence_blob = (
                    f"SAFETY {ABB_ACS150_REV_D_DOC_ID} ({ABB_ACS150_REV_D_REVISION}) p.11 Electrical safety: "
                    f"{ABB_REV_D_P11_CANONICAL_SPEECH} (Note: p.11 states NO 115-230 V range.)\n"
                    + evidence_blob
                )

        retrieval_ms = (time.perf_counter() - t_r0) * 1000.0

        # Allow caller's own spoken measurements to be echoed back safely by SentenceClaimGate
        gate_evidence = "\n".join(
            [evidence_blob, "Caller measurements: " + " ; ".join(packet.measurements[-4:])]
        )

        citations: list[dict[str, Any]] = []
        confirmed_facts: list[str] = []
        recommended_actions: list[str] = []
        stage1_lead = ""
        emit_stage1 = False
        escalated = False
        escalation_reason = ""

        code_key = f"{packet.model}:{active_code}".lower() if (packet.model and active_code) else ""

        if oem_hits:
            top = oem_hits[0]
            raw_src = str(
                top.get("series") or top.get("doc_id") or f"{packet.manufacturer} {packet.model}"
            ).strip()
            # Clean redundant vendor suffix (e.g., "Allen-Bradley PowerFlex 525 Allen-Bradley Rockwell")
            src = re.sub(r"\s+Allen-Bradley\s+Rockwell$", "", raw_src, flags=re.I).strip()
            page = str(top.get("pdf_page") or top.get("printed_page") or "").strip()
            raw_code = str(top.get("code") or active_code).strip()
            code_tokens = raw_code.split()
            code = (
                active_code
                if active_code and any(t.upper() == active_code.upper() for t in code_tokens)
                else raw_code
            )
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

            # Emit Stage 1 lead clause ONLY the first time this (model, code) is confirmed!
            if code_key and code_key not in packet.cited_codes_spoken:
                packet.cited_codes_spoken.append(code_key)
                stage1_lead = f"Confirmed from {src}{page_txt}: {code} is {title}."
                emit_stage1 = True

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

            if abb_p11_required:
                p11_cite = {
                    "doc_id": ABB_ACS150_REV_D_DOC_ID,
                    "source": f"ABB ACS150 User's Manual ({ABB_ACS150_REV_D_REVISION})",
                    "page": "11",
                    "code": "ELECTRICAL_SAFETY",
                    "title": "Electrical safety (5-min discharge, >=1 Mohm meter U1/V1/W1 & BRK+/BRK-, external control circuits)",
                }
                if p11_cite not in citations:
                    citations.append(p11_cite)
                if p11_cite not in packet.citations:
                    packet.citations.append(p11_cite)
                if ABB_REV_D_P11_CANONICAL_SPEECH not in confirmed_facts:
                    confirmed_facts.append(ABB_REV_D_P11_CANONICAL_SPEECH)
                if ABB_REV_D_P11_CANONICAL_SPEECH not in packet.confirmed_facts:
                    packet.confirmed_facts.append(ABB_REV_D_P11_CANONICAL_SPEECH)
                if ABB_REV_D_P11_CANONICAL_SPEECH not in recommended_actions:
                    recommended_actions.insert(0, ABB_REV_D_P11_CANONICAL_SPEECH)
                if ABB_REV_D_P11_CANONICAL_SPEECH not in packet.recommended_actions:
                    packet.recommended_actions.insert(0, ABB_REV_D_P11_CANONICAL_SPEECH)
        elif is_abb_acs150 and abb_p11_required and not active_code:
            p11_cite = {
                "doc_id": ABB_ACS150_REV_D_DOC_ID,
                "source": f"ABB ACS150 User's Manual ({ABB_ACS150_REV_D_REVISION})",
                "page": "11",
                "code": "ELECTRICAL_SAFETY",
                "title": "Electrical safety (5-min discharge, >=1 Mohm meter U1/V1/W1 & BRK+/BRK-, external control circuits)",
            }
            citations.append(p11_cite)
            if p11_cite not in packet.citations:
                packet.citations.append(p11_cite)
            confirmed_facts.append(ABB_REV_D_P11_CANONICAL_SPEECH)
            if ABB_REV_D_P11_CANONICAL_SPEECH not in packet.confirmed_facts:
                packet.confirmed_facts.append(ABB_REV_D_P11_CANONICAL_SPEECH)
            recommended_actions.insert(0, ABB_REV_D_P11_CANONICAL_SPEECH)
            if ABB_REV_D_P11_CANONICAL_SPEECH not in packet.recommended_actions:
                packet.recommended_actions.insert(0, ABB_REV_D_P11_CANONICAL_SPEECH)
            stage1_lead = ABB_REV_D_P11_CANONICAL_SPEECH
            emit_stage1 = not self.enable_llm
        elif active_code:
            escalated = True
            escalation_reason = (
                f"No verified OEM manual entry found for {packet.manufacturer} {packet.model} {active_code}. "
                "Honest abstention — verify against printed OEM manual or escalate to controls lead."
            )
            packet.escalated = True
            packet.escalation_reason = escalation_reason
            abstain_direct = (
                f"I do not have a verified OEM manual entry for {packet.manufacturer} {packet.model} {active_code}. "
                "I will not guess — please check the printed manual or escalate to your controls engineer."
            )
            abstain_coach = (
                f"{abstain_direct} Rather than risk giving you bad fault data, let me know if there is a "
                "different code on the display or if you want me to log an escalation summary."
            )
            spoken_abs = abstain_direct if style == "direct" else abstain_coach
            # Return immediately on unlisted-code abstention — NEVER let Stage-2 LLM speculate on fake codes!
            return VoiceTurnResult(
                spoken_text=spoken_abs,
                spoken_chunks=[c for c in _SENTENCE_SPLIT_RE.split(spoken_abs) if c],
                safety_action=safety.action,
                hazard_tier=safety.hazard_tier,
                safety_verdict={"action": safety.action, "tier": safety.hazard_tier},
                normalized=norm,
                stage1_lead=abstain_direct,
                direct_text=abstain_direct,
                coach_text=abstain_coach,
                escalated=True,
                escalation_reason=escalation_reason,
                safety_ms=safety_ms,
                retrieval_ms=retrieval_ms,
                total_ms=(time.perf_counter() - t_start) * 1000.0,
            )
        else:
            unparsed_tok = _detect_unparsed_fault_token(
                utterance, packet.incident_symptoms, recent_turns
            )
            if packet.model and unparsed_tok:
                clarify_direct = (
                    f"I have {packet.manufacturer} {packet.model} confirmed, and I heard what sounded like code {unparsed_tok}, "
                    f"which I do not see in my verified {packet.model} manual. "
                    "I will not guess — could you spell out the exact letters or numbers shown on the display?"
                )
                clarify_coach = (
                    f"{clarify_direct} Sometimes phone audio clips the first letter of a fault code, "
                    "so spelling each character makes sure I pull the exact manual page."
                )
                spoken_cl = clarify_direct if style == "direct" else clarify_coach
                return VoiceTurnResult(
                    spoken_text=spoken_cl,
                    spoken_chunks=[c for c in _SENTENCE_SPLIT_RE.split(spoken_cl) if c],
                    safety_action=safety.action,
                    hazard_tier=safety.hazard_tier,
                    safety_verdict={"action": safety.action, "tier": safety.hazard_tier},
                    normalized=norm,
                    stage1_lead=clarify_direct,
                    direct_text=clarify_direct,
                    coach_text=clarify_coach,
                    safety_ms=safety_ms,
                    retrieval_ms=retrieval_ms,
                    total_ms=(time.perf_counter() - t_start) * 1000.0,
                )
            stage1_lead = (
                f"Got it — logged for {packet.manufacturer} {packet.model}. "
                "Tell me the fault code on the display or what measurement you are seeing."
                if packet.model
                else "Tell me the equipment model and any fault code on the display."
            )
            emit_stage1 = not self.enable_llm

        # Emit Stage-1 deterministic verified OEM lead immediately (<30ms) while Stage-2 LLM generates
        if emit_stage1 and stage1_lead and on_stage1 and safety.action != "WARN":
            try:
                on_stage1(stage1_lead)
            except Exception:
                pass

        # Stage 2: Claude Haiku 4.5 + Layer 2 safety_verdict + Layer 3 SentenceClaimGate
        llm_verdict, llm_sentences, llm_ms, llm_cost = self._call_claude_haiku(
            utterance,
            packet,
            evidence_blob,
            style,
            recent_turns or [],
            stage1_already_spoken=emit_stage1,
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

        has_any_evidence = bool(citations or spec_hits or packet.citations)
        verified_stage2: list[str] = []
        for s in llm_sentences:
            ok, cleaned = sentence_claim_gate(s, gate_evidence, has_any_evidence)
            if ok and cleaned:
                verified_stage2.append(_spoken_clean(cleaned, max_chars=240))

        warn_prefix = f"Safety note: {safety.spoken_warning} " if safety.action == "WARN" else ""
        lead_prefix = f"{stage1_lead} " if (emit_stage1 and stage1_lead) else ""

        if verified_stage2:
            stage2_direct = verified_stage2[0] if emit_stage1 else " ".join(verified_stage2[:2])
            stage2_coach = " ".join(verified_stage2[:3])
            direct_txt = _spoken_clean(f"{warn_prefix}{lead_prefix}{stage2_direct}")
            coach_txt = _spoken_clean(f"{warn_prefix}{lead_prefix}{stage2_coach}")
        else:
            fallback_lead = stage1_lead or (
                f"For {packet.manufacturer} {packet.model} {active_code}, check the cited manual steps after full lockout."
            )
            cause_hint = (
                f" Likely causes to check: {', '.join(kg_causes[:2])}." if kg_causes else ""
            )
            direct_txt = _spoken_clean(f"{warn_prefix}{fallback_lead}{cause_hint}")
            coach_extra = (
                " Here is why we check that first: verifying the cited OEM fault cause after lockout prevents nuisance trips or equipment damage."
                if citations
                else " I will stay right here on the line with you while you check the nameplate or meter reading."
            )
            coach_txt = _spoken_clean(f"{warn_prefix}{fallback_lead}{cause_hint}{coach_extra}")

        # Spec v1.1 F4 post-shortening speech audit: guarantee all 5 p.11 clauses survive speech shortening!
        if abb_p11_required:
            if any(not pat.search(direct_txt) for _, pat in ABB_P11_REQUIRED_CLAUSES):
                direct_txt = _spoken_clean(
                    f"{direct_txt} {ABB_REV_D_P11_CANONICAL_SPEECH}", preserve_safety=True
                )
            if any(not pat.search(coach_txt) for _, pat in ABB_P11_REQUIRED_CLAUSES):
                coach_txt = _spoken_clean(
                    f"{coach_txt} {ABB_REV_D_P11_CANONICAL_SPEECH}", preserve_safety=True
                )

        spoken = direct_txt if style == "direct" else coach_txt
        chunks = [c for c in _SENTENCE_SPLIT_RE.split(spoken) if c]

        return VoiceTurnResult(
            spoken_text=spoken,
            spoken_chunks=chunks or [spoken],
            safety_action=safety.action,
            hazard_tier=safety.hazard_tier,
            safety_verdict={"action": safety.action, "tier": safety.hazard_tier},
            normalized=norm,
            stage1_lead=stage1_lead if emit_stage1 else "",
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
