"""Industrial speech normalizer for MIRA Voice.

Converts noisy telephony ASR transcripts ("power flex five twenty five",
"A C S one fifty", "fault F triple zero one", "sinamics F three zero zero zero one")
into canonical equipment models, fault codes, and parameters before deterministic
OEM pack and Knowledge Graph retrieval.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

_DIGIT_WORDS = {
    "zero": "0",
    "oh": "0",
    "o": "0",
    "one": "1",
    "two": "2",
    "three": "3",
    "four": "4",
    "for": "4",
    "five": "5",
    "six": "6",
    "seven": "7",
    "eight": "8",
    "nine": "9",
}

_MULTIPLIERS = {
    "double": 2,
    "triple": 3,
}

_MODEL_ALIASES: tuple[tuple[re.Pattern[str], str, str], ...] = (
    (
        re.compile(r"\bpower\s*flex\s*(?:five\s*twenty\s*five|525)\b|\bpf\s*-?\s*525\b", re.I),
        "Allen-Bradley",
        "PowerFlex 525",
    ),
    (
        re.compile(r"\bpower\s*flex\s*(?:four\s*hundred|400|forty|40)\b|\bpf\s*-?\s*40\b", re.I),
        "Allen-Bradley",
        "PowerFlex 40",
    ),
    (
        re.compile(r"\bpower\s*flex\s*(?:seven\s*fifty\s*five|755)\b|\bpf\s*-?\s*755\b", re.I),
        "Allen-Bradley",
        "PowerFlex 755",
    ),
    (re.compile(r"\b(?:a\s*c\s*s|acs)\s*-?\s*(?:one\s*fifty|150)\b", re.I), "ABB", "ACS150"),
    (
        re.compile(r"\b(?:a\s*c\s*s|acs)\s*-?\s*(?:three\s*fifty\s*five|355)\b", re.I),
        "ABB",
        "ACS355",
    ),
    (re.compile(r"\b(?:a\s*c\s*s|acs)\s*-?\s*(?:five\s*eighty|580)\b", re.I), "ABB", "ACS580"),
    (re.compile(r"\b(?:a\s*c\s*s|acs)\s*-?\s*(?:eight\s*eighty|880)\b", re.I), "ABB", "ACS880"),
    (
        re.compile(r"\b(?:g\s*s|gs)\s*-?\s*(?:ten|10)\b|\bdurapulse\s*gs\s*10\b", re.I),
        "AutomationDirect",
        "GS10",
    ),
    (
        re.compile(r"\b(?:g\s*s|gs)\s*-?\s*(?:twenty|20)\b|\bdurapulse\s*gs\s*20\b", re.I),
        "AutomationDirect",
        "GS20",
    ),
    (re.compile(r"\b(?:g\s*s|gs)\s*-?\s*(?:two|2)\b", re.I), "AutomationDirect", "GS2"),
    (
        re.compile(r"\bsinamics\s*(?:g\s*one\s*twenty\s*c|g120c)\b|\bg120c\b", re.I),
        "Siemens",
        "SINAMICS G120C",
    ),
    (
        re.compile(r"\bsinamics\s*(?:g\s*one\s*twenty|g120)\b|\bg120\b", re.I),
        "Siemens",
        "SINAMICS G120",
    ),
    (re.compile(r"\bsinamics\s*(?:v\s*twenty|v20)\b|\bv20\b", re.I), "Siemens", "SINAMICS V20"),
    (
        re.compile(r"\bsinamics\s*(?:s\s*two\s*hundred|s200)\b|\bs200\b", re.I),
        "Siemens",
        "SINAMICS S200",
    ),
    (re.compile(r"\bmicro\s*(?:eight\s*ten|810)\b", re.I), "Allen-Bradley", "Micro810"),
    (re.compile(r"\bmicro\s*(?:eight\s*twenty|820)\b", re.I), "Allen-Bradley", "Micro820"),
    (
        re.compile(r"\baltivar\s*(?:three\s*twenty|320)\b|\batv\s*320\b", re.I),
        "Schneider Electric",
        "ATV320",
    ),
)

_SPOKEN_CODE_RE = re.compile(
    r"\b(?:eff|f|ay|a|ee|e|cee|c|pee|p)\s+"
    r"(?:(?:double|triple)\s+)?(?:zero|oh|o|one|two|three|four|five|six|seven|eight|nine|\d)"
    r"(?:\s+(?:(?:double|triple)\s+)?(?:zero|oh|o|one|two|three|four|five|six|seven|eight|nine|\d)){1,5}\b",
    re.I,
)

_EXPLICIT_CODE_RE = re.compile(
    r"\b([FAECP]\d{2,5}|[A-Za-z]{1,2}\d{1,3}\.\d{1,3}|0x[0-9A-Fa-f]{2,6})\b"
)

_LETTER_WORD = {
    "eff": "F",
    "f": "F",
    "ay": "A",
    "a": "A",
    "ee": "E",
    "e": "E",
    "cee": "C",
    "c": "C",
    "pee": "P",
    "p": "P",
}


@dataclass(frozen=True)
class NormalizedVoiceQuery:
    raw_text: str
    normalized_text: str
    manufacturer: str
    model: str
    fault_codes: tuple[str, ...]
    voltage_mentions: tuple[str, ...]


def _decode_spoken_code(match: re.Match[str]) -> str:
    tokens = match.group(0).lower().split()
    prefix = _LETTER_WORD.get(tokens[0], tokens[0].upper())
    digits: list[str] = []
    i = 1
    while i < len(tokens):
        tok = tokens[i]
        if tok in _MULTIPLIERS and i + 1 < len(tokens):
            count = _MULTIPLIERS[tok]
            nxt = tokens[i + 1]
            d = _DIGIT_WORDS.get(nxt, nxt if nxt.isdigit() else "")
            if d:
                digits.append(d * count)
            i += 2
            continue
        if tok in _DIGIT_WORDS:
            digits.append(_DIGIT_WORDS[tok])
        elif tok.isdigit():
            digits.append(tok)
        i += 1
    return f"{prefix}{''.join(digits)}" if digits else match.group(0)


def normalize_voice_utterance(text: str) -> NormalizedVoiceQuery:
    """Normalize a spoken technician utterance into canonical industrial tokens."""
    cleaned = (text or "").strip()
    if not cleaned:
        return NormalizedVoiceQuery(
            raw_text="",
            normalized_text="",
            manufacturer="",
            model="",
            fault_codes=(),
            voltage_mentions=(),
        )

    normalized = _SPOKEN_CODE_RE.sub(_decode_spoken_code, cleaned)
    normalized = re.sub(r"\bfour\s+eighty\s+volts?\b", "480V", normalized, flags=re.I)
    normalized = re.sub(r"\btwo\s+forty\s+volts?\b", "240V", normalized, flags=re.I)
    normalized = re.sub(r"\btwenty\s+four\s+volts?\b", "24V", normalized, flags=re.I)

    manufacturer = ""
    model = ""
    for pattern, mfr, mdl in _MODEL_ALIASES:
        if pattern.search(normalized):
            manufacturer = mfr
            model = mdl
            normalized = pattern.sub(mdl, normalized)
            break

    codes: list[str] = []
    seen: set[str] = set()
    for m in _EXPLICIT_CODE_RE.finditer(normalized):
        tok = m.group(1).upper()
        if tok == model.upper().replace(" ", ""):
            continue
        if tok not in seen:
            seen.add(tok)
            codes.append(tok)

    voltages = tuple(sorted(set(re.findall(r"\b\d{2,4}\s*V(?:AC|DC)?\b", normalized, flags=re.I))))

    return NormalizedVoiceQuery(
        raw_text=cleaned,
        normalized_text=normalized,
        manufacturer=manufacturer,
        model=model,
        fault_codes=tuple(codes),
        voltage_mentions=voltages,
    )
