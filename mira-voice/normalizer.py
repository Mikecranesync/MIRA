"""Industrial speech normalizer for MIRA Voice (v3.1 — ABB, Rockwell, Siemens, AutomationDirect GS10/GS20).

Converts noisy telephony ASR transcripts ("power flex five twenty five",
"A C S one fifty", "fault F triple zero one", "G S ten showing O C A",
"sinamics F three zero zero zero one") into canonical equipment models,
fault codes, parameters, and voltages before deterministic OEM pack & KG lookup.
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
        re.compile(
            r"\bpower\s*flex\s*(?:five\s*twenty\s*five|5\s*2\s*5|5\s*25)\b|\bpf\s*-?\s*5\s*2\s*5\b",
            re.I,
        ),
        "Allen-Bradley",
        "PowerFlex 525",
    ),
    (
        re.compile(r"\bpower\s*flex\s*(?:four\s*hundred|4\s*00|forty|40)\b|\bpf\s*-?\s*40\b", re.I),
        "Allen-Bradley",
        "PowerFlex 40",
    ),
    (
        re.compile(
            r"\bpower\s*flex\s*(?:seven\s*fifty\s*five|7\s*5\s*5|7\s*55)\b|\bpf\s*-?\s*7\s*5\s*5\b",
            re.I,
        ),
        "Allen-Bradley",
        "PowerFlex 755",
    ),
    (
        re.compile(r"\b(?:a\s*c\s*s|acs)\s*-?\s*(?:one\s*fifty|1\s*5\s*0|1\s*50)\b", re.I),
        "ABB",
        "ACS150",
    ),
    (
        re.compile(r"\b(?:a\s*c\s*s|acs)\s*-?\s*(?:three\s*fifty\s*five|3\s*5\s*5|3\s*55)\b", re.I),
        "ABB",
        "ACS355",
    ),
    (
        re.compile(r"\b(?:a\s*c\s*s|acs)\s*-?\s*(?:five\s*eighty|5\s*8\s*0|5\s*80)\b", re.I),
        "ABB",
        "ACS580",
    ),
    (
        re.compile(r"\b(?:a\s*c\s*s|acs)\s*-?\s*(?:eight\s*eighty|8\s*8\s*0|8\s*80)\b", re.I),
        "ABB",
        "ACS880",
    ),
    (
        re.compile(
            r"\b(?:dura\s*pulse\s*)?(?:g\s*s|gs|jee\s*ess)\s*-?\s*(?:ten|1\s*0)\b|\bdura\s*pulse\s*gs\s*1\s*0\b",
            re.I,
        ),
        "AutomationDirect",
        "GS10",
    ),
    (
        re.compile(
            r"\b(?:dura\s*pulse\s*)?(?:g\s*s|gs)\s*-?\s*(?:twenty|2\s*0)\b|\bdura\s*pulse\s*gs\s*2\s*0\b",
            re.I,
        ),
        "AutomationDirect",
        "GS20",
    ),
    (
        re.compile(r"\b(?:dura\s*pulse\s*)?(?:g\s*s|gs)\s*-?\s*(?:four|4)\b", re.I),
        "AutomationDirect",
        "GS4",
    ),
    (re.compile(r"\b(?:g\s*s|gs)\s*-?\s*(?:two|2)\b", re.I), "AutomationDirect", "GS2"),
    (
        re.compile(
            r"\bsinamics\s*(?:g\s*one\s*twenty\s*c|g\s*1\s*2\s*0\s*c)\b|\bg\s*1\s*2\s*0\s*c\b", re.I
        ),
        "Siemens",
        "SINAMICS G120C",
    ),
    (
        re.compile(
            r"\bsinamics\s*(?:g\s*one\s*twenty|g\s*1\s*2\s*0|g\s*1\s*20)\b|\bg\s*1\s*2\s*0\b", re.I
        ),
        "Siemens",
        "SINAMICS G120",
    ),
    (
        re.compile(r"\bsinamics\s*(?:v\s*twenty|v\s*2\s*0)\b|\bv\s*2\s*0\b", re.I),
        "Siemens",
        "SINAMICS V20",
    ),
    (
        re.compile(r"\bsinamics\s*(?:s\s*two\s*hundred|s\s*2\s*00)\b|\bs\s*2\s*00\b", re.I),
        "Siemens",
        "SINAMICS S200",
    ),
    (re.compile(r"\bmicro\s*(?:eight\s*ten|8\s*1\s*0)\b", re.I), "Allen-Bradley", "Micro810"),
    (re.compile(r"\bmicro\s*(?:eight\s*twenty|8\s*2\s*0)\b", re.I), "Allen-Bradley", "Micro820"),
    (
        re.compile(r"\baltivar\s*(?:three\s*twenty|3\s*2\s*0)\b|\batv\s*3\s*2\s*0\b", re.I),
        "Schneider Electric",
        "ATV320",
    ),
)

# Spoken/mnemonic AutomationDirect DURApulse GS10/GS20/GS4 fault codes -> canonical casing
_MNEMONIC_CODE_ALIASES: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\b(?:o\s*c\s*a|oca)\b", re.I), "ocA"),
    (re.compile(r"\b(?:o\s*c\s*d|ocd)\b", re.I), "ocd"),
    (re.compile(r"\b(?:o\s*c\s*n|ocn)\b", re.I), "ocn"),
    (re.compile(r"\b(?:o\s*c\s*s|ocs)\b", re.I), "ocS"),
    (re.compile(r"\b(?:g\s*f\s*f|gff)\b", re.I), "GFF"),
    (re.compile(r"\b(?:b\s*4\s*g\s*f|b4gf)\b", re.I), "b4GF"),
    (re.compile(r"\b(?:o\s*v\s*a|ova)\b", re.I), "ovA"),
    (re.compile(r"\b(?:o\s*v\s*d|ovd)\b", re.I), "ovd"),
    (re.compile(r"\b(?:o\s*v\s*n|ovn)\b", re.I), "ovn"),
    (re.compile(r"\b(?:o\s*v\s*s|ovs)\b", re.I), "ovS"),
    (re.compile(r"\b(?:l\s*v\s*a|lva)\b", re.I), "LvA"),
    (re.compile(r"\b(?:l\s*v\s*d|lvd)\b", re.I), "Lvd"),
    (re.compile(r"\b(?:l\s*v\s*n|lvn)\b", re.I), "Lvn"),
    (re.compile(r"\b(?:l\s*v\s*s|lvs)\b", re.I), "LvS"),
    (re.compile(r"\b(?:o\s*r\s*p|orp)\b", re.I), "orP"),
    (re.compile(r"\b(?:o\s*h\s*(?:one|1)|oh1)\b", re.I), "oH1"),
    (re.compile(r"\b(?:o\s*h\s*(?:three|3)|oh3)\b", re.I), "oH3"),
    (re.compile(r"\b(?:e\s*o\s*l\s*(?:one|1)|eol1)\b", re.I), "EoL1"),
    (re.compile(r"\b(?:e\s*o\s*l\s*(?:two|2)|eol2)\b", re.I), "EoL2"),
    (
        re.compile(
            r"\b(?:o\s+l|ol)\b(?=\s*(?:fault|trip|code|alarm|error|overload|$|[.,!?]))", re.I
        ),
        "oL",
    ),
    (
        re.compile(r"\b(?:fault|code|alarm|showing|display(?:ing)?)\s+(?:o\s*l|ol)\b", re.I),
        "fault oL",
    ),
    (
        re.compile(
            r"\b(?:e\s+f|ef)\b(?=\s*(?:fault|trip|code|alarm|error|external|$|[.,!?]))", re.I
        ),
        "EF",
    ),
    (
        re.compile(r"\b(?:fault|code|alarm|showing|display(?:ing)?)\s+(?:e\s*f|ef)\b", re.I),
        "fault EF",
    ),
    (re.compile(r"\b(?:c\s*e\s*(?:ten|10)|ce10)\b", re.I), "CE10"),
    (re.compile(r"\b(?:c\s*e\s*(?:one|1)|ce1)\b", re.I), "CE1"),
    (re.compile(r"\b(?:c\s*e\s*(?:two|2)|ce2)\b", re.I), "CE2"),
    (re.compile(r"\b(?:c\s*e\s*(?:three|3)|ce3)\b", re.I), "CE3"),
    (re.compile(r"\b(?:c\s*e\s*(?:four|4)|ce4)\b", re.I), "CE4"),
    (re.compile(r"\b(?:d\s*e\s*b|deb)\b", re.I), "dEb"),
    (re.compile(r"\b(?:d\s*e\s*v|dev)\b", re.I), "dEv"),
    (re.compile(r"\b(?:s\s*e\s*(?:one|1)|se1)\b", re.I), "SE1"),
    (re.compile(r"\b(?:s\s*e\s*(?:two|2)|se2)\b", re.I), "SE2"),
)

_CANONICAL_MNEMONIC_SET = {
    "ocA",
    "ocd",
    "ocn",
    "ocS",
    "GFF",
    "b4GF",
    "ovA",
    "ovd",
    "ovn",
    "ovS",
    "LvA",
    "Lvd",
    "Lvn",
    "LvS",
    "orP",
    "oH1",
    "oH3",
    "oL",
    "EoL1",
    "EoL2",
    "EF",
    "CE1",
    "CE2",
    "CE3",
    "CE4",
    "CE10",
    "dEb",
    "dEv",
    "SE1",
    "SE2",
}

_SPOKEN_CODE_RE = re.compile(
    r"\b(?:eff|f|ay|a|ee|e|cee|c|pee|p)\s+"
    r"(?:(?:double|triple)\s+)?(?:zero|oh|o|one|two|three|four|five|six|seven|eight|nine|\d{1,5})"
    r"(?:\s+(?:(?:double|triple)\s+)?(?:zero|oh|o|one|two|three|four|five|six|seven|eight|nine|\d{1,5})){0,5}\b",
    re.I,
)

_EXPLICIT_CODE_RE = re.compile(
    r"\b([FAECP]\d{1,5}|[A-Za-z]{1,2}\d{1,3}\.\d{1,3}|0x[0-9A-Fa-f]{2,6})\b"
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


_NON_CODE_AFTER_A_RE = re.compile(
    r"^\s*(?:volts?|vac|vdc|v\b|amps?|ampere|ohms?|k\s*ohms?|megohms?|hz|hertz|watts?|hp|horsepower|"
    r"seconds?|secs?|minutes?|mins?|hours?|phase|pole|wire|relay|breaker|fuse|motor|drive|panel|"
    r"percent|degrees?|psi|rpm|mm|inches?|feet|foot|meters?)\b",
    re.I,
)
_FAULT_CONTEXT_BEFORE_A_RE = re.compile(
    r"(?:fault|alarm|warning|code|error|showing|display(?:ing)?|trip(?:ped|s)?(?:\s+(?:with|on))?|"
    r"says|reads|parameter|switching\s+to|meant)\s*$",
    re.I,
)


def _decode_spoken_code(match: re.Match[str], full_text: str = "") -> str:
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
    # Guard against English article "a <number>" (e.g., "a 120 volts at the coil", "a 24 volt relay")
    if tokens[0] == "a":
        after = full_text[match.end() :] if full_text else ""
        before = full_text[: match.start()] if full_text else ""
        if _NON_CODE_AFTER_A_RE.match(after):
            return match.group(0)
        if not _FAULT_CONTEXT_BEFORE_A_RE.search(before):
            return match.group(0)
    # Avoid turning ordinary "a one" or "a two" into fault code A1/A2 unless multi-digit or F-prefix
    if prefix == "A" and len("".join(digits)) < 2:
        return match.group(0)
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

    normalized = _SPOKEN_CODE_RE.sub(lambda m: _decode_spoken_code(m, cleaned), cleaned)
    normalized = re.sub(r"\bfour\s+eighty\s+volts?\b", "480V", normalized, flags=re.I)
    normalized = re.sub(r"\btwo\s+forty\s+volts?\b", "240V", normalized, flags=re.I)
    normalized = re.sub(r"\btwo\s+oh\s+eight\s+volts?\b", "208V", normalized, flags=re.I)
    normalized = re.sub(r"\bone\s+twenty\s+volts?\b", "120V", normalized, flags=re.I)
    normalized = re.sub(r"\btwenty\s+four\s+volts?\b", "24V", normalized, flags=re.I)

    manufacturer = ""
    model = ""
    for pattern, mfr, mdl in _MODEL_ALIASES:
        if pattern.search(normalized):
            manufacturer = mfr
            model = mdl
            normalized = pattern.sub(mdl, normalized)
            break

    # Apply mnemonic fault-code normalization (GS10/GS20/GS4)
    mnemonic_found: list[str] = []
    for pat, canon in _MNEMONIC_CODE_ALIASES:
        if pat.search(normalized):
            normalized = pat.sub(canon, normalized)
            code_tok = canon.split()[-1]
            if code_tok in _CANONICAL_MNEMONIC_SET and code_tok not in mnemonic_found:
                mnemonic_found.append(code_tok)

    codes: list[str] = list(mnemonic_found)
    seen: set[str] = set(c.upper() for c in mnemonic_found)
    for m in _EXPLICIT_CODE_RE.finditer(normalized):
        tok = m.group(1).upper()
        if tok == model.upper().replace(" ", ""):
            continue
        # Skip single-letter false positives like "A1" unless F-prefix or 2+ digits
        if len(tok) == 2 and tok[0] in ("A", "C", "E", "P"):
            continue
        if tok not in seen:
            seen.add(tok)
            codes.append(tok)

    voltages = tuple(
        sorted(
            set(re.findall(r"\b\d+(?:\.\d+)?\s*(?:v(?:ac|dc)?|volts?)\b", normalized, flags=re.I))
        )
    )

    return NormalizedVoiceQuery(
        raw_text=cleaned,
        normalized_text=normalized,
        manufacturer=manufacturer,
        model=model,
        fault_codes=tuple(codes),
        voltage_mentions=voltages,
    )
