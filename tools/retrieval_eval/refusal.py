"""Notebook chat's honest-refusal classifier, ported for offline scoring.

Source of truth is ``isRefusal`` in
``mira-hub/src/capabilities/answer-shape.ts``. The pattern
strings below must equal that file's regex literals byte for byte;
``tests/retrieval_eval/test_refusal_drift.py`` fails the moment they diverge,
so this copy can never silently score refusals differently from production.
"""

from __future__ import annotations

import re

ANSWER_SHAPE_TS = "mira-hub/src/capabilities/answer-shape.ts"

PATTERNS: dict[str, str] = {
    "REFUSAL_PHRASE_RE": (
        r"\b(could|couldn'?t|can'?t|cannot|do(?:es)? not|don'?t)\b[^.]*\b(find|contain|include|have|see|"
        r"specify|state|list|give|provide|mention|show|cover)\b"
    ),
    "EVIDENCE_SUBJECT_REFUSAL_RE": (
        r"\b(excerpts?|sources?|references?|documents?|documentation|manuals?|pages?|data ?sheets?|"
        r"materials?)\s+(?:[a-z'-]+\s+){0,2}(?:do(?:es)? not|don't|doesn't|did not|didn't)\s+"
        r"(?:[a-z'-]+\s+){0,2}(?:say|define|identify|confirm|describe|explain|indicate)\b"
    ),
    "NOT_IN_MANUAL_RE": (
        r"\b(?:not|(?:is|are|was|were)n't)\s+(?:(?:listed|documented|covered|shown|specified|"
        r"mentioned|included|found)\s+)?(?:in|by)\s+(?:(?:the|these|this|those|any|a|selected|"
        r"provided|supplied|loaded|available)\s+){0,3}(?:manuals?|excerpts?|sources?|references?|"
        r"documents?|documentation|data\s*sheets?)\b"
    ),
    "FIRST_PERSON_REFUSAL_RE": (
        r"\b(?:i|we)\s+(?:can't|cannot|could not|couldn't|am unable to|was unable to|'m unable to)\s+"
        r"(?:[a-z'-]+\s+){0,2}(?:say|define|identify|confirm|describe|explain|indicate)\b"
    ),
    "EVIDENCE_PHRASE_RE": (
        r"\b(excerpts?|sources?|references?|documents?|documentation|manuals?|data ?sheets?|ratings?|"
        r"specifications?|specs?|provided|supplied|selected|information)\b"
    ),
    "IMPERATIVE_NEGATION_RE": r"^(?:please\s+)?(?:do not|don't|never)\b",
}
# Match JavaScript's ASCII word boundaries and digits and its whitespace set.
_ASCII_B = r"(?:(?<![A-Za-z0-9_])(?=[A-Za-z0-9_])|(?<=[A-Za-z0-9_])(?![A-Za-z0-9_]))"
_JS_SPACE = r"[ \t\v\f\r\n\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]"


def _js_to_py(pattern: str) -> str:
    return pattern.replace(r"\b", _ASCII_B).replace(r"\d", "[0-9]").replace(r"\s", _JS_SPACE)


_RE = {k: re.compile(_js_to_py(v)) for k, v in PATTERNS.items()}
_SENTENCE_SPLIT = re.compile(_js_to_py(r"(?<=[.!?])\s+"))
# Same pattern as PROVIDER_CITATION in answer-shape.ts: a provider marker sits on one line (#6471).
_PROVIDER_CITATION = re.compile(_js_to_py(r"【[ \t]*(\d+)[ \t]*(?:†[^】\n]*)?】"))
_NUMERIC_CITATION = re.compile(_js_to_py(r"\[\d+\]"))
_HORIZONTAL_SPACE = re.compile(r"[ \t]+")
_JS_TRIM = re.compile(rf"^{_JS_SPACE}+|{_JS_SPACE}+\Z")
MAX_REFUSAL_CHARS = 400


def _fold(text: str) -> str:
    text = _PROVIDER_CITATION.sub(r"[\1]", text)
    text = _NUMERIC_CITATION.sub(" ", text)
    text = _JS_TRIM.sub("", _HORIZONTAL_SPACE.sub(" ", text))
    return re.sub("[‘’ʼ]", "'", text.lower())


def _phrase_in(folded: str) -> bool:
    for raw in _SENTENCE_SPLIT.split(folded):
        s = _RE["IMPERATIVE_NEGATION_RE"].sub("", _JS_TRIM.sub("", raw), count=1)
        if (
            _RE["REFUSAL_PHRASE_RE"].search(s)
            or _RE["EVIDENCE_SUBJECT_REFUSAL_RE"].search(s)
            or _RE["NOT_IN_MANUAL_RE"].search(s)
            or _RE["FIRST_PERSON_REFUSAL_RE"].search(s)
        ):
            return True
    return False


def is_refusal(answer: str) -> bool:
    a = _fold(answer)
    if _RE["NOT_IN_MANUAL_RE"].search(a):
        return True
    js_length = (
        len(a.encode("utf-16-le", errors="surrogatepass")) // 2
    )  # JavaScript's length: an emoji counts 2
    return (
        _phrase_in(a)
        and bool(_RE["EVIDENCE_PHRASE_RE"].search(a))
        and js_length < MAX_REFUSAL_CHARS
    )
