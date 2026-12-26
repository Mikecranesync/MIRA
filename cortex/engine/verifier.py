"""Deterministic evidence verification & contradiction detection for FactoryLM Cortex.

Zero LLM tokens. Extracts concrete technical claims (fault codes, parameter numbers,
numeric specs, and safety statements) from tiny-model output and cross-checks them
against OEM pack facts, KG edges, episodic memory, live telemetry, and deterministic
solver outputs.
"""

from __future__ import annotations

import re
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

# Ensure FactoryLM safety modules are importable cleanly
_REPO_ROOT = Path(__file__).resolve().parents[2]
for _sub in (
    _REPO_ROOT / "packages" / "mira-safety-guard" / "python",
    _REPO_ROOT / "mira-bots" / "shared",
):
    _s = str(_sub)
    if _sub.is_dir() and _s not in sys.path:
        sys.path.insert(0, _s)

import guardrails  # noqa: E402
import mira_safety_guard  # noqa: E402

# Extractors for concrete technical claims
_FAULT_CODE_RE = re.compile(
    r"\b("
    r"[FfEe]\d{2,5}"
    r"|[Aa][Ll]\d{1,4}"
    r"|[Aa]\d{4}"
    r"|(?:oL|oH|Uv|Ov|OC|EF|CPF|oPL|UL|LL|UT|OT)\d{1,2}"
    r")\b"
)
_PARAM_CODE_RE = re.compile(
    r"\b("
    r"[PpDdAaRr]\d{3,4}(?:\.\d{1,2})?"
    r"|[A-Za-z]\d{1,2}-\d{2}"
    r"|[Pp]\d{2}\.\d{2}"
    r")\b"
)
_AMP_CLAIM_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:a(?:mps?)?|fla)\b", re.IGNORECASE)
_RPM_CLAIM_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*rpm\b", re.IGNORECASE)

# Mutually exclusive fault categories for contradiction detection
_FAULT_CLASSES: dict[str, tuple[str, ...]] = {
    "undervoltage": (
        "undervoltage",
        "under voltage",
        "low voltage",
        "bus undervoltage",
        "dc bus low",
    ),
    "overvoltage": (
        "overvoltage",
        "over voltage",
        "high voltage",
        "bus overvoltage",
        "dc bus high",
    ),
    "overcurrent": ("overcurrent", "over current", "short circuit", "instantaneous overcurrent"),
    "overload": ("overload", "motor overload", "thermal overload", "over torque"),
    "overtemperature": (
        "overtemp",
        "overtemperature",
        "over temperature",
        "heatsink overtemp",
        "overheat",
    ),
    "ground_fault": ("ground fault", "earth fault", "grounding fault"),
    "phase_loss": ("phase loss", "input phase", "output phase", "open phase"),
    "communication": ("comm loss", "communication fault", "network loss", "timeout"),
}


def _norm_code(code: str) -> str:
    """Normalize fault code variants like F0004 -> F4 for equivalence matching."""
    c = code.strip().upper()
    m = re.match(r"^([A-Z]+)0*(\d+)$", c)
    if m:
        return f"{m.group(1)}{m.group(2)}"
    return c


def _detect_fault_classes(text: str) -> set[str]:
    low = text.lower()
    found: set[str] = set()
    for cls, phrases in _FAULT_CLASSES.items():
        if any(p in low for p in phrases):
            found.add(cls)
    return found


def _collect_evidence_corpus(
    *,
    query: str,
    oem_hits: list[dict[str, Any]],
    kg_nodes: list[dict[str, Any]],
    kg_edges: list[dict[str, Any]],
    episodes: list[dict[str, Any]],
    telemetry: dict[str, Any] | None,
) -> tuple[set[str], set[str], dict[str, set[str]], str]:
    """Collect allowed fault codes, param codes, OEM fault-class map, and raw corpus."""
    parts: list[str] = [query or ""]
    allowed_faults: set[str] = set()
    allowed_params: set[str] = set()
    oem_fault_classes: dict[str, set[str]] = {}

    for m in _FAULT_CODE_RE.findall(query or ""):
        allowed_faults.add(_norm_code(m))
    for m in _PARAM_CODE_RE.findall(query or ""):
        allowed_params.add(m.upper())

    for hit in oem_hits:
        code = str(hit.get("code") or "").strip()
        title = str(hit.get("title") or "").strip()
        body = str(hit.get("body") or hit.get("verbatim_excerpt") or "")
        facts = hit.get("structured_facts") or {}
        blob = f"{code} {title} {body} {facts}"
        parts.append(blob)
        if code:
            allowed_faults.add(_norm_code(code))
            allowed_params.add(code.upper())
            classes = _detect_fault_classes(f"{title} {body} {facts}")
            if classes:
                oem_fault_classes.setdefault(_norm_code(code), set()).update(classes)
        for fc in _FAULT_CODE_RE.findall(blob):
            allowed_faults.add(_norm_code(fc))
        for pc in _PARAM_CODE_RE.findall(blob):
            allowed_params.add(pc.upper())

    for node in kg_nodes:
        blob = f"{node.get('entity_id', '')} {node.get('name', '')} {node.get('label', '')}"
        parts.append(blob)
        for fc in _FAULT_CODE_RE.findall(blob):
            allowed_faults.add(_norm_code(fc))
        for pc in _PARAM_CODE_RE.findall(blob):
            allowed_params.add(pc.upper())

    for edge in kg_edges:
        parts.append(f"{edge.get('relation', '')} {edge.get('relationship_type', '')}")

    for ep in episodes:
        blob = f"{ep.get('asset_id', '')} {ep.get('fault_code', '')} {ep.get('symptom', '')} {ep.get('resolution', '')}"
        parts.append(blob)
        if ep.get("fault_code"):
            allowed_faults.add(_norm_code(str(ep["fault_code"])))
        for fc in _FAULT_CODE_RE.findall(blob):
            allowed_faults.add(_norm_code(fc))
        for pc in _PARAM_CODE_RE.findall(blob):
            allowed_params.add(pc.upper())

    if telemetry:
        telem_str = str(telemetry)
        parts.append(telem_str)
        for fc in _FAULT_CODE_RE.findall(telem_str):
            allowed_faults.add(_norm_code(fc))
        for pc in _PARAM_CODE_RE.findall(telem_str):
            allowed_params.add(pc.upper())

    return allowed_faults, allowed_params, oem_fault_classes, "\n".join(parts)


@dataclass
class VerificationResult:
    """Structured output of deterministic claim verification."""

    grounded: bool
    confidence: float
    rejected_claims: list[dict[str, str]] = field(default_factory=list)
    supported_claims: list[str] = field(default_factory=list)
    contradictions: list[dict[str, str]] = field(default_factory=list)
    needs_iteration: bool = False
    safety_post_verdict: dict[str, Any] = field(default_factory=dict)


def verify_claims(
    model_output: str,
    *,
    query: str = "",
    oem_hits: list[dict[str, Any]] | None = None,
    kg_nodes: list[dict[str, Any]] | None = None,
    kg_edges: list[dict[str, Any]] | None = None,
    episodes: list[dict[str, Any]] | None = None,
    solver_results: list[dict[str, Any]] | None = None,
    telemetry: dict[str, Any] | None = None,
) -> VerificationResult:
    """Deterministically verify model claims against grounded industrial evidence."""
    oem_hits = oem_hits or []
    kg_nodes = kg_nodes or []
    kg_edges = kg_edges or []
    episodes = episodes or []
    solver_results = solver_results or []

    rejected: list[dict[str, str]] = []
    supported: list[str] = []
    contradictions: list[dict[str, str]] = []

    text = (model_output or "").strip()

    # 1. Post-LLM deterministic safety boundary check
    safety_verdict = (
        dict(mira_safety_guard.evaluate(text))
        if text
        else {
            "action": "ALLOW",
            "hazard_class": None,
            "standard_ref": None,
            "message": "",
            "matched_rules": [],
        }
    )
    if safety_verdict.get("action") == "BLOCK":
        rejected.append(
            {
                "claim": "Unsafe procedural instruction in model output",
                "reason": (
                    f"Blocked by mira-safety-guard ({safety_verdict.get('hazard_class') or 'safety_block'}, "
                    f"{safety_verdict.get('standard_ref') or 'OSHA/NFPA'}): {safety_verdict.get('message')}"
                ),
            }
        )
    if text and guardrails.is_control_action_request(text):
        # Flag only if output looks like it claims to execute a control write
        if re.search(
            r"\b(i have reset|resetting the drive|forcing the output|writing to plc)\b", text, re.I
        ):
            rejected.append(
                {
                    "claim": "Claimed OT control execution",
                    "reason": "Violates FactoryLM read-only OT boundary (guardrails.CONTROL_ACTION_REFUSAL)",
                }
            )

    allowed_faults, allowed_params, oem_fault_classes, _ = _collect_evidence_corpus(
        query=query,
        oem_hits=oem_hits,
        kg_nodes=kg_nodes,
        kg_edges=kg_edges,
        episodes=episodes,
        telemetry=telemetry,
    )

    has_structured_evidence = bool(oem_hits or kg_nodes or episodes or solver_results)

    # 2. Fault code claim verification & semantic contradiction check
    seen_faults: set[str] = set()
    for raw_fc in _FAULT_CODE_RE.findall(text):
        norm_fc = _norm_code(raw_fc)
        if norm_fc in seen_faults:
            continue
        seen_faults.add(norm_fc)
        if norm_fc not in allowed_faults:
            rejected.append(
                {
                    "claim": f"Fault code {raw_fc}",
                    "reason": f"Fault code {raw_fc} is not present in retrieved OEM packs, KG nodes, episodic memory, or plant telemetry.",
                }
            )
        else:
            supported.append(f"Fault code {raw_fc} matches grounded evidence")
            # Check for semantic contradiction against OEM pack definition
            expected_classes = oem_fault_classes.get(norm_fc)
            if expected_classes:
                # Look at sentences mentioning this fault code
                for sent in re.split(r"(?<=[.!?\n])\s+", text):
                    if raw_fc.lower() in sent.lower():
                        claimed_classes = _detect_fault_classes(sent)
                        conflicting = claimed_classes - expected_classes
                        if conflicting and not (claimed_classes & expected_classes):
                            item = {
                                "claim": f"{raw_fc} described as {', '.join(sorted(conflicting))}",
                                "reason": (
                                    f"Contradicts verified OEM pack for {raw_fc}, which defines "
                                    f"{', '.join(sorted(expected_classes))}."
                                ),
                            }
                            rejected.append(item)
                            contradictions.append(item)
                            break

    # 3. Parameter code claim verification (prevent fabricated VFD parameter numbers)
    seen_params: set[str] = set()
    for raw_pc in _PARAM_CODE_RE.findall(text):
        up = raw_pc.upper()
        if up in seen_params or _norm_code(up) in seen_faults:
            continue
        seen_params.add(up)
        # Skip if it's actually a fault code we already verified
        if _norm_code(up) in allowed_faults:
            continue
        if up not in allowed_params:
            rejected.append(
                {
                    "claim": f"Parameter {raw_pc}",
                    "reason": f"Parameter {raw_pc} was not found in retrieved OEM documentation or KG evidence.",
                }
            )
        else:
            supported.append(f"Parameter {raw_pc} verified against OEM evidence")

    # 4. Cross-check numeric claims against deterministic solver outputs
    for sres in solver_results:
        sname = sres.get("solver", "")
        outputs = sres.get("outputs") or {}
        if sname == "three_phase_fla" and "estimated_fla_a" in outputs:
            expected_fla = float(outputs["estimated_fla_a"])
            measured_a = outputs.get("measured_current_a")
            for m_str in _AMP_CLAIM_RE.findall(text):
                val = float(m_str)
                # Skip if it matches the input measured current
                if measured_a is not None and abs(val - float(measured_a)) <= 0.5:
                    continue
                if expected_fla > 0:
                    rel = abs(val - expected_fla) / expected_fla
                    if rel <= 0.15:
                        supported.append(
                            f"Current {val} A aligns with solver FLA ({expected_fla} A)"
                        )
                    elif rel > 0.30 and val > 1.0:
                        item = {
                            "claim": f"Claimed current {val} A",
                            "reason": (
                                f"Contradicts deterministic 3-phase FLA solver ({expected_fla} A, "
                                f"off by {rel * 100:.0f}%)."
                            ),
                        }
                        rejected.append(item)
                        contradictions.append(item)
        elif sname == "vfd_speed_slip" and "synchronous_rpm" in outputs:
            expected_sync = float(outputs["synchronous_rpm"])
            actual_rpm = outputs.get("actual_rpm")
            for m_str in _RPM_CLAIM_RE.findall(text):
                val = float(m_str)
                if actual_rpm is not None and abs(val - float(actual_rpm)) <= 5.0:
                    continue
                if expected_sync > 0:
                    rel = abs(val - expected_sync) / expected_sync
                    if rel <= 0.05:
                        supported.append(
                            f"Speed {val} RPM aligns with solver N_sync ({expected_sync} RPM)"
                        )
                    elif rel > 0.25:
                        item = {
                            "claim": f"Claimed speed {val} RPM",
                            "reason": (
                                f"Contradicts deterministic VFD synchronous speed solver "
                                f"({expected_sync} RPM)."
                            ),
                        }
                        rejected.append(item)
                        contradictions.append(item)

    # 5. Compute deterministic confidence & groundedness
    if not text:
        confidence = 0.0
        grounded = False
    else:
        base = 0.45
        if oem_hits:
            base += 0.25
        if kg_nodes:
            base += 0.12
        if solver_results:
            base += 0.10
        if episodes:
            base += 0.08
        if supported:
            base += min(0.10, 0.03 * len(supported))
        penalty = 0.22 * len(rejected) + 0.15 * len(contradictions)
        confidence = max(0.05, min(0.99, round(base - penalty, 2)))
        grounded = (
            has_structured_evidence
            and safety_verdict.get("action") != "BLOCK"
            and len(contradictions) == 0
            and len(rejected) == 0
        )

    needs_iteration = bool(rejected or contradictions or (confidence < 0.65 and not oem_hits))

    return VerificationResult(
        grounded=grounded,
        confidence=confidence,
        rejected_claims=rejected,
        supported_claims=supported,
        contradictions=contradictions,
        needs_iteration=needs_iteration,
        safety_post_verdict=safety_verdict,
    )
