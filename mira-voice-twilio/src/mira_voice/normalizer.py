"""Voice utterance normalizer for noisy industrial plant speech."""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass

_PUNCT_TRANSLATION = str.maketrans({"‘": "'", "’": "'", "“": '"', "”": '"', "–": "-", "—": "-"})

_DIGIT_WORDS: dict[str, str] = {
    "zero": "0",
    "oh": "0",
    "o": "0",
    "one": "1",
    "won": "1",
    "two": "2",
    "three": "3",
    "four": "4",
    "five": "5",
    "six": "6",
    "seven": "7",
    "eight": "8",
    "nine": "9",
    "niner": "9",
}

_TWO_DIGIT_WORDS: dict[str, str] = {
    "ten": "10",
    "eleven": "11",
    "twelve": "12",
    "thirteen": "13",
    "fourteen": "14",
    "fifteen": "15",
    "sixteen": "16",
    "seventeen": "17",
    "eighteen": "18",
    "nineteen": "19",
    "twenty": "20",
    "thirty": "30",
    "forty": "40",
    "fifty": "50",
    "sixty": "60",
    "seventy": "70",
    "eighty": "80",
    "ninety": "90",
}

_LETTER_WORDS: dict[str, str] = {
    "a": "A",
    "ay": "A",
    "alpha": "A",
    "c": "C",
    "charlie": "C",
    "d": "D",
    "delta": "D",
    "e": "E",
    "echo": "E",
    "f": "F",
    "eff": "F",
    "foxtrot": "F",
    "h": "H",
    "hotel": "H",
    "l": "L",
    "lima": "L",
    "p": "P",
    "papa": "P",
    "u": "U",
    "uniform": "U",
    "al": "AL",
    "err": "ERR",
}

_NOISE_TAGS_RE = re.compile(
    r"\[(?:noise|static|inaudible|crosstalk|beep|hum|machinery|background[^\]]*)\]"
    r"|\((?:noise|static|inaudible|crosstalk|beep|hum|machinery|background[^)]*)\)",
    re.IGNORECASE,
)

_FILLER_RE = re.compile(
    r"(?:^|(?<=\s))(?:uh+|um+|erm+|hmm+|ah+)(?=\s|[,.!?]|$)",
    re.IGNORECASE,
)

_WHITESPACE_RE = re.compile(r"\s+")

_DIGIT_TOKEN_PATTERN = (
    r"(?:double\s+(?:zero|oh|one|won|two|three|four|five|six|seven|eight|niner|nine|o|\d)"
    r"|triple\s+(?:zero|oh|one|won|two|three|four|five|six|seven|eight|niner|nine|o|\d)"
    r"|zero|oh|one|won|two|three|four|five|six|seven|eight|niner|nine"
    r"|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen"
    r"|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety"
    r"|o|\d+)"
)

_LETTER_PREFIX_PATTERN = (
    r"(?:alpha|charlie|delta|echo|foxtrot|hotel|lima|papa|uniform|eff|ay|al|err|[a-z])"
)

_INLINE_SPOKEN_CODE_RE = re.compile(
    rf"\b(?:(?:fault|alarm|code|error)\s+)?"
    rf"(?P<prefix>{_LETTER_PREFIX_PATTERN})"
    rf"(?:[\s-]+(?P<digits>{_DIGIT_TOKEN_PATTERN}(?:[\s-]+{_DIGIT_TOKEN_PATTERN})*))\b",
    re.IGNORECASE,
)

_COMPACT_CODE_RE = re.compile(r"\b([A-Z]{1,3}\d{1,5})\b")

_UNIT_REPLACEMENTS: tuple[tuple[re.Pattern[str], str, str], ...] = (
    (
        re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:volts?\s*d\.?c\.?|v\s*d\.?c\.?|vdc)\b", re.I),
        r"\1 VDC",
        "VDC",
    ),
    (
        re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:volts?\s*a\.?c\.?|v\s*a\.?c\.?|vac)\b", re.I),
        r"\1 VAC",
        "VAC",
    ),
    (re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:volts?|v)\b", re.I), r"\1 V", "V"),
    (re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:milli\s*amps?|milliamperes?|ma)\b", re.I), r"\1 mA", "mA"),
    (re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:amps?|amperes?|a)\b", re.I), r"\1 A", "A"),
    (re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:hertz|hz)\b", re.I), r"\1 Hz", "Hz"),
    (
        re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:pounds?\s+per\s+square\s+inch|p\.?s\.?i\.?)\b", re.I),
        r"\1 PSI",
        "PSI",
    ),
    (
        re.compile(
            r"\b(\d+(?:\.\d+)?)\s*(?:revs?\s+per\s+minute|revolutions?\s+per\s+minute|rpm)\b", re.I
        ),
        r"\1 RPM",
        "RPM",
    ),
    (re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:kilowatts?|kw)\b", re.I), r"\1 kW", "kW"),
    (re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:horse\s*power|hp)\b", re.I), r"\1 HP", "HP"),
    (re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:ohms?)\b", re.I), r"\1 ohm", "ohm"),
    (
        re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:degrees?\s*fahrenheit|deg\s*f)\b", re.I),
        r"\1 degF",
        "degF",
    ),
    (
        re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:degrees?\s*celsius|deg\s*c)\b", re.I),
        r"\1 degC",
        "degC",
    ),
)

_EQUIPMENT_PATTERNS: tuple[tuple[re.Pattern[str], str, str], ...] = (
    (
        re.compile(
            r"\b(?:power\s*flex|pf)\s*-?\s*(?:5\s*25|five\s+twenty[\s-]?five|five\s+two\s+five)\b",
            re.I,
        ),
        "PowerFlex 525",
        "PF525",
    ),
    (
        re.compile(
            r"\b(?:power\s*flex|pf)\s*-?\s*(?:7\s*55|seven\s+fifty[\s-]?five|seven\s+five\s+five)\b",
            re.I,
        ),
        "PowerFlex 755",
        "PF755",
    ),
    (
        re.compile(
            r"\b(?:a\s*c\s*s|acs)\s*-?\s*(?:1\s*50|one\s+fifty|one\s+five\s+(?:zero|oh)|150)\b",
            re.I,
        ),
        "ACS150",
        "ACS150",
    ),
    (
        re.compile(
            r"\b(?:a\s*c\s*s|acs)\s*-?\s*(?:5\s*80|five\s+eighty|five\s+eight\s+(?:zero|oh)|580)\b",
            re.I,
        ),
        "ACS580",
        "ACS580",
    ),
    (
        re.compile(
            r"\b(?:a\s*c\s*s|acs)\s*-?\s*(?:8\s*80|eight\s+eighty|eight\s+eight\s+(?:zero|oh)|880)\b",
            re.I,
        ),
        "ACS880",
        "ACS880",
    ),
)

_RESUME_PHRASE_RE = re.compile(
    r"\b(?:i'?m\s+back|im\s+back|i\s+am\s+back|back\s+now|back\s+on\s+the\s+line)\b",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class NormalizedVoiceQuery:
    """Structured output of noisy industrial voice utterance normalization."""

    raw_text: str
    normalized_text: str
    fault_codes: tuple[str, ...]
    units: tuple[str, ...]
    equipment_tokens: tuple[str, ...]
    is_resume_phrase: bool = False
    noise_stripped: bool = False


def _decode_digit_sequence(raw_digits: str) -> str:
    tokens = [tok for tok in re.split(r"[\s-]+", raw_digits.strip().lower()) if tok]
    out: list[str] = []
    idx = 0
    while idx < len(tokens):
        tok = tokens[idx]
        if tok in ("double", "triple") and idx + 1 < len(tokens):
            repeat = 2 if tok == "double" else 3
            nxt = tokens[idx + 1]
            if nxt in _DIGIT_WORDS:
                out.append(_DIGIT_WORDS[nxt] * repeat)
                idx += 2
                continue
            if nxt.isdigit():
                out.append(nxt * repeat)
                idx += 2
                continue
        if tok in _DIGIT_WORDS:
            out.append(_DIGIT_WORDS[tok])
        elif tok in _TWO_DIGIT_WORDS:
            out.append(_TWO_DIGIT_WORDS[tok])
        elif tok.isdigit():
            out.append(tok)
        else:
            return ""
        idx += 1
    return "".join(out)


def decode_spoken_code(text: str) -> str:
    """Decode a spoken industrial fault/alarm/parameter code (e.g. 'F-zero-zero-one' -> 'F001')."""
    if not text or not text.strip():
        return ""
    cleaned = unicodedata.normalize("NFKC", text).translate(_PUNCT_TRANSLATION).strip()
    cleaned = re.sub(r"\s+(?:dash|hyphen)\s+", "-", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"^(?:fault|alarm|code|error)\s+", "", cleaned, flags=re.IGNORECASE).strip()

    compact = re.fullmatch(r"([A-Za-z]{1,3})[\s-]*(\d{1,5})", cleaned)
    if compact:
        prefix = compact.group(1).upper()
        if prefix.lower() in _LETTER_WORDS:
            prefix = _LETTER_WORDS[prefix.lower()]
        return f"{prefix}{compact.group(2)}"

    match = _INLINE_SPOKEN_CODE_RE.search(cleaned)
    if match:
        prefix_raw = match.group("prefix").lower()
        prefix = _LETTER_WORDS.get(prefix_raw, prefix_raw.upper())
        digits = _decode_digit_sequence(match.group("digits"))
        if digits:
            return f"{prefix}{digits}"

    return cleaned.upper()


def _replace_inline_codes(text: str, found_codes: list[str]) -> str:
    def _sub(match: re.Match[str]) -> str:
        prefix_raw = match.group("prefix").lower()
        if prefix_raw not in _LETTER_WORDS:
            return match.group(0)
        # Avoid falsely converting normal English phrases like "a 20 amp breaker" or "a one inch"
        # unless the prefix is a fault prefix or the phrasing explicitly has fault/alarm/code/dash.
        full = match.group(0)
        digits_raw = match.group("digits")
        digit_tokens = [tok for tok in re.split(r"[\s-]+", digits_raw.strip().lower()) if tok]
        has_explicit_cue = bool(
            re.match(r"^(?:fault|alarm|code|error)\s+", full, re.IGNORECASE)
            or "-" in full
            or prefix_raw in ("f", "eff", "foxtrot", "e", "echo", "al", "err")
        )
        if not has_explicit_cue and len(digit_tokens) < 2:
            return full
        digits = _decode_digit_sequence(digits_raw)
        if not digits:
            return full
        prefix = _LETTER_WORDS[prefix_raw]
        code = f"{prefix}{digits}"
        if code not in found_codes:
            found_codes.append(code)
        return code

    return _INLINE_SPOKEN_CODE_RE.sub(_sub, text)


_EQUIPMENT_TOKENS = frozenset({"PF525", "ACS150", "ACS580", "ACS880"})


def normalize_voice_utterance(text: str) -> NormalizedVoiceQuery:
    """Normalize noisy plant speech, spoken fault codes, equipment names, and engineering units."""
    raw = text or ""
    normalized = unicodedata.normalize("NFKC", raw).translate(_PUNCT_TRANSLATION)

    before_noise = normalized
    normalized = _NOISE_TAGS_RE.sub(" ", normalized)
    normalized = _FILLER_RE.sub("", normalized)
    noise_stripped = normalized != before_noise

    found_equipment: list[str] = []
    for pattern, canonical_name, equip_token in _EQUIPMENT_PATTERNS:
        if pattern.search(normalized):
            normalized = pattern.sub(canonical_name, normalized)
            if equip_token not in found_equipment:
                found_equipment.append(equip_token)

    found_codes: list[str] = []
    normalized = re.sub(
        rf"\b({_LETTER_PREFIX_PATTERN})\s+(?:dash|hyphen)\s+",
        r"\1-",
        normalized,
        flags=re.IGNORECASE,
    )
    normalized = _replace_inline_codes(normalized, found_codes)

    for compact_match in _COMPACT_CODE_RE.finditer(normalized):
        code = compact_match.group(1)
        if code not in _EQUIPMENT_TOKENS and code not in found_codes:
            found_codes.append(code)

    found_units: list[str] = []
    for pattern, replacement, unit_label in _UNIT_REPLACEMENTS:
        if pattern.search(normalized):
            normalized = pattern.sub(replacement, normalized)
            if unit_label not in found_units:
                found_units.append(unit_label)

    normalized = _WHITESPACE_RE.sub(" ", normalized).strip()
    is_resume = bool(_RESUME_PHRASE_RE.search(normalized))

    return NormalizedVoiceQuery(
        raw_text=raw,
        normalized_text=normalized,
        fault_codes=tuple(found_codes),
        units=tuple(found_units),
        equipment_tokens=tuple(found_equipment),
        is_resume_phrase=is_resume,
        noise_stripped=noise_stripped,
    )
