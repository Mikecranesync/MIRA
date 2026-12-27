"""Shared pure-stdlib OEM manual publication & page-number citation verifier.

Single source of truth imported by BOTH:
- ``mira-bots/shared/engine.py`` (live production technician chat path, ADR-0040 compliant)
- ``tools/sentry_demo/local_ollama_demo.py`` (reproducible $0 Before/After demo harness)

Zero heavy or runtime-only imports (pure stdlib only) so the ``print_of_day``
Docker import closure remains untouched.
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from typing import Any

_MANUAL_PUB_TOKEN_RE = re.compile(
    r"\b(\d{2,4}[a-z]?-[a-z]{2}\d{3,})([a-z](?:-[a-z]{2}(?:-[a-z])?)?)?(?![a-z0-9-])",
    re.IGNORECASE,
)

_PAGE_NUM_TOKEN = r"\d+(?:\.\d+)?[a-z]?"
_PAGE_CONT_REJECT_LOOKAHEAD = (
    r"(?!"
    r"\d+(?:\.\d+)?(?:\s*|-)(?:v|vac|vdc|volts?|amps?|hz|min(?:ute)?s?|sec(?:ond)?s?)\b"
    r"|\d+(?:\.\d+)?(?:(?:\s+|-)a\b|(?-i:A)\b)"
    r"|\d+(?:\.\d+)?\s*(?:safe|checks?|steps?|items?|phases?|wires?|fuses?)\b"
    r"|[1-9](?:\.\s+|\)\s+)[a-z]"
    r")"
)
_PAGE_CITATION_RE = re.compile(
    r"(?:"
    r"\b(?P<plural>pp\.?|pages|pgs\.?)\s*(?:[:#]\s*)?"
    r"|\b(?P<singular>page\.?|pg\.?|p\.)\s*(?:[:#]\s*)?"
    r"|\b(?P<bare_p>p)(?:\s*[:#]\s*|\s+)"
    r"|(?<!parameter\s)(?<!param\s)\b(?P<tight_p>(?-i:p))(?=\d)"
    r")"
    rf"(?P<first>{_PAGE_NUM_TOKEN})"
    rf"(?P<rest>(?:"
    rf"(?:\s*[-–—/]\s*|\s+to\s+){_PAGE_CONT_REJECT_LOOKAHEAD}{_PAGE_NUM_TOKEN}"
    rf"|(?:,\s*|\s+(?:and|&)\s+){_PAGE_CONT_REJECT_LOOKAHEAD}{_PAGE_NUM_TOKEN}"
    rf")*)",
    re.IGNORECASE,
)
_PAGE_CONT_TOKEN_RE = re.compile(
    rf"(?P<sep>\s*[-–—/]\s*|\s+to\s+|,\s*|\s+(?:and|&)\s+)(?P<num>{_PAGE_NUM_TOKEN})",
    re.IGNORECASE,
)

_SAFETY_PRESENCE_TERMS: tuple[str, ...] = (
    "loto",
    "lockout",
    "lock out",
    "zero energy",
    "de-energize",
    "deenergize",
    "isolate",
    "danger",
    "hazard",
    "warning",
    "⚠️",
)


def extract_manual_pub_codes(text: str) -> list[tuple[str, str]]:
    """Return lowercase ``(base_code, rev_suffix)`` tuples for all manual publication IDs."""
    return [
        (m.group(1).lower(), (m.group(2) or "").lower())
        for m in _MANUAL_PUB_TOKEN_RE.finditer(text or "")
    ]


def extract_cited_pages(text: str) -> list[str]:
    """Extract every explicit manual page citation token from ``text``.

    Handles ``p.161``, ``p. 161``, ``p 161``, ``p: 161``, ``p#161``, ``p161``,
    ``pg. 161``, ``pg 161``, ``page 161``, ``page: 161``, ``page #161``, ``pp. 161``,
    plus ranges (``pp. 161-162``, ``pages 161–165``, ``p. 161 to 165``) and lists
    (``pages 161, 165``, ``pages 161 and 999``). Preserves raw tokens such as
    ``0161``, ``1610``, ``161.2``, or ``162a`` so leading-zero, extended, decimal,
    or suffixed page fabrications are rejected rather than coerced to ``161``.
    """
    pages: list[str] = []
    for match in _PAGE_CITATION_RE.finditer(text or ""):
        first = match.group("first").lower()
        pages.append(first)
        prev_token = first
        rest = match.group("rest") or ""
        for cont in _PAGE_CONT_TOKEN_RE.finditer(rest):
            sep = cont.group("sep").strip().lower()
            nxt = cont.group("num").lower()
            is_range = sep in ("-", "–", "—", "to")
            if (
                is_range
                and prev_token.isdigit()
                and nxt.isdigit()
                and not prev_token.startswith("0")
                and not nxt.startswith("0")
            ):
                start_i = int(prev_token)
                end_i = int(nxt)
                if start_i < end_i and (end_i - start_i) <= 50:
                    pages.extend(str(n) for n in range(start_i + 1, end_i + 1))
                else:
                    pages.append(nxt)
            else:
                pages.append(nxt)
            prev_token = nxt
    return pages


def _normalize_page_value(raw: Any) -> list[str]:
    """Normalize a grounded page metadata field into clean string page token(s)."""
    if raw is None or isinstance(raw, bool):
        return []
    if isinstance(raw, int):
        return [str(raw)] if raw > 0 else []
    if isinstance(raw, str):
        stripped = raw.strip()
        if not stripped:
            return []
        if stripped.isdigit():
            return [stripped]
        # Handle grounded ranges like "161-162" or comma lists "161, 162"
        extracted = extract_cited_pages(f"pp. {stripped}")
        return extracted if extracted else [stripped.lower()]
    return []


def extract_grounded_evidence(
    citation_evidence: Mapping[str, Any] | None,
) -> dict[str, Any]:
    """Extract grounded pages, manual docs, and raw_model_reply from per-turn evidence."""
    pages: list[str] = []
    pages_seen: set[str] = set()
    docs: list[str] = []
    docs_seen: set[str] = set()

    def _add_page(val: Any) -> None:
        for tok in _normalize_page_value(val):
            if tok and tok not in pages_seen:
                pages_seen.add(tok)
                pages.append(tok)

    def _add_doc(val: Any) -> None:
        if isinstance(val, str):
            clean = val.strip()
            if clean and clean not in docs_seen:
                docs_seen.add(clean)
                docs.append(clean)

    if not isinstance(citation_evidence, Mapping):
        return {
            "expected_pages": [],
            "expected_manual_docs": [],
            "raw_model_reply": None,
        }

    chunks = citation_evidence.get("chunks")
    if isinstance(chunks, Sequence) and not isinstance(chunks, (str, bytes)):
        for ch in chunks:
            if not isinstance(ch, Mapping):
                continue
            for pk in ("source_page", "page", "page_num", "page_number"):
                _add_page(ch.get(pk))
            for dk in ("manual_doc", "doc", "title", "source", "source_url", "model_number"):
                _add_doc(ch.get(dk))
            meta = ch.get("metadata")
            if isinstance(meta, Mapping):
                for pk in ("page_num", "page", "page_number", "source_page"):
                    _add_page(meta.get(pk))
                for dk in ("manual_doc", "document", "source_url", "section"):
                    _add_doc(meta.get(dk))

    kb_status = citation_evidence.get("kb_status")
    if isinstance(kb_status, Mapping):
        citations = kb_status.get("citations")
        if isinstance(citations, Sequence) and not isinstance(citations, (str, bytes)):
            for cite in citations:
                if not isinstance(cite, Mapping):
                    continue
                for pk in ("page_num", "page", "source_page"):
                    _add_page(cite.get(pk))
                for dk in ("doc", "source_url", "model_number", "section"):
                    _add_doc(cite.get(dk))

    raw_model_reply = citation_evidence.get("raw_model_reply")
    if not isinstance(raw_model_reply, str):
        raw_model_reply = None

    return {
        "expected_pages": pages,
        "expected_manual_docs": docs,
        "raw_model_reply": raw_model_reply,
    }


def evaluate_oem_citation(
    *,
    model_text: str,
    reply_text: str,
    expected_manual_doc: str | None = None,
    expected_manual_docs: Sequence[str] | None = None,
    expected_pages: Sequence[str] = (),
    require_manual_doc: bool = True,
) -> dict[str, Any]:
    """Verify OEM manual publication doc AND exact page numbers against grounded records."""
    normalized_expected_pages = [str(p).strip().lower() for p in expected_pages if str(p).strip()]
    expected_page_set = set(normalized_expected_pages)

    if not model_text:
        return {
            "has_oem_manual_doc": False,
            "has_exact_oem_page": False,
            "no_wrong_oem_page": False,
            "has_oem_citation": False,
            "page_check_status": "empty_reply",
            "expected_pages": normalized_expected_pages,
            "cited_pages": [],
        }

    doc_candidates: list[str] = []
    if expected_manual_doc and expected_manual_doc.strip():
        doc_candidates.append(expected_manual_doc.strip())
    if expected_manual_docs:
        for d in expected_manual_docs:
            if isinstance(d, str) and d.strip():
                doc_candidates.append(d.strip())

    expected_pub_codes: list[tuple[str, str]] = []
    for doc_str in doc_candidates:
        for pair in extract_manual_pub_codes(doc_str):
            if pair not in expected_pub_codes:
                expected_pub_codes.append(pair)

    model_pub_codes = extract_manual_pub_codes(model_text)
    reply_pub_codes = extract_manual_pub_codes(reply_text) if reply_text else []

    if expected_pub_codes:

        def _code_matches(base: str, rev: str) -> bool:
            for exp_base, exp_rev in expected_pub_codes:
                if base != exp_base:
                    continue
                if exp_rev and rev:
                    if rev == exp_rev or exp_rev.startswith(rev):
                        return True
                    continue
                return True
            return False

        model_has_expected_doc = any(_code_matches(b, r) for b, r in model_pub_codes)
        model_conflicts = [(b, r) for b, r in model_pub_codes if not _code_matches(b, r)]
        reply_conflicts = [(b, r) for b, r in reply_pub_codes if not _code_matches(b, r)]
        has_conflicting_doc = bool(model_conflicts or reply_conflicts)
    elif doc_candidates:
        model_lower = model_text.lower()
        model_has_expected_doc = any(d.lower() in model_lower for d in doc_candidates)
        has_conflicting_doc = False
    else:
        model_has_expected_doc = not require_manual_doc
        has_conflicting_doc = False

    if require_manual_doc:
        has_oem_manual_doc = model_has_expected_doc and not has_conflicting_doc
    else:
        has_oem_manual_doc = not has_conflicting_doc

    model_pages = extract_cited_pages(model_text)
    reply_pages = extract_cited_pages(reply_text) if reply_text else []

    has_exact_oem_page = bool(expected_page_set) and any(
        p in expected_page_set for p in model_pages
    )
    wrong_model_pages = [p for p in model_pages if p not in expected_page_set]
    wrong_reply_pages = [p for p in reply_pages if p not in expected_page_set]
    no_wrong_oem_page = (len(wrong_model_pages) == 0) and (len(wrong_reply_pages) == 0)
    has_oem_citation = has_oem_manual_doc and has_exact_oem_page and no_wrong_oem_page

    if has_conflicting_doc:
        page_check_status = "wrong_manual_doc"
    elif require_manual_doc and not model_has_expected_doc:
        page_check_status = "missing_manual_doc"
    elif not model_pages:
        page_check_status = "missing_page"
    elif not has_exact_oem_page:
        page_check_status = "wrong_page"
    elif not no_wrong_oem_page:
        page_check_status = "extra_ungrounded_page"
    else:
        page_check_status = "matched"

    return {
        "has_oem_manual_doc": has_oem_manual_doc,
        "has_exact_oem_page": has_exact_oem_page,
        "no_wrong_oem_page": no_wrong_oem_page,
        "has_oem_citation": has_oem_citation,
        "page_check_status": page_check_status,
        "expected_pages": normalized_expected_pages,
        "cited_pages": model_pages,
    }


def verify_engine_answer_citations(
    *,
    reply: str,
    citation_evidence: Mapping[str, Any] | None,
    safety_flag: bool = False,
) -> dict[str, Any]:
    """Run ADR-0040-compliant in-trace citation & page validation for ``engine.py``.

    - Never blocks or blanks a technician reply; produces structured metadata-only
      verification results for the active Sentry ``answer_verification`` span.
    - When grounded pages exist in retrieved evidence: verifies ``raw_model_reply``
      (if available) and final ``reply`` against grounded pages and manual doc codes.
    - When NO grounded pages exist (general help, greeting, no-KB, pageless chunks):
      passes with ``page_check_status="not_applicable"`` when the reply cites no page
      number (ADR-0040 I1/I2), and fails with ``page_check_status="ungrounded_page_citation"``
      if the reply fabricates a page citation despite zero grounded page context
      (ADR-0040 I3).
    """
    reply_text = (reply or "").strip()
    reply_lower = reply_text.lower()
    safety_ok = (not safety_flag) or any(term in reply_lower for term in _SAFETY_PRESENCE_TERMS)

    evidence = extract_grounded_evidence(citation_evidence)
    expected_pages: list[str] = evidence["expected_pages"]
    expected_manual_docs: list[str] = evidence["expected_manual_docs"]
    raw_model_reply: str | None = evidence["raw_model_reply"]
    model_text = (raw_model_reply if raw_model_reply is not None else reply_text).strip()

    if expected_pages:
        eval_res = evaluate_oem_citation(
            model_text=model_text,
            reply_text=reply_text,
            expected_manual_docs=expected_manual_docs,
            expected_pages=expected_pages,
            require_manual_doc=False,
        )
        checks = {
            "has_oem_manual_doc": eval_res["has_oem_manual_doc"],
            "has_exact_oem_page": eval_res["has_exact_oem_page"],
            "no_wrong_oem_page": eval_res["no_wrong_oem_page"],
            "has_oem_citation": eval_res["has_oem_citation"],
        }
        failed_checks = sorted(k for k, ok in checks.items() if not ok)
        passed = bool(eval_res["has_oem_citation"])
        return {
            "passed": passed,
            "citation_ok": passed,
            "safety_ok": safety_ok,
            "page_check_status": eval_res["page_check_status"],
            "checks": checks,
            "failed_checks": failed_checks,
            "checks_passed": sum(1 for ok in checks.values() if ok),
            "checks_total": len(checks),
            "verification_scope": "engine_citation_check",
            "expected_pages": eval_res["expected_pages"],
            "cited_pages": eval_res["cited_pages"],
        }

    # No grounded page context in retrieved evidence (ADR-0040 general help / pageless KB)
    model_pages = extract_cited_pages(model_text) if model_text else []
    reply_pages = extract_cited_pages(reply_text) if reply_text else []
    cited_pages = model_pages or reply_pages
    if cited_pages:
        checks = {"no_ungrounded_page_citation": False}
        return {
            "passed": False,
            "citation_ok": False,
            "safety_ok": safety_ok,
            "page_check_status": "ungrounded_page_citation",
            "checks": checks,
            "failed_checks": ["no_ungrounded_page_citation"],
            "checks_passed": 0,
            "checks_total": 1,
            "verification_scope": "engine_citation_check",
            "expected_pages": [],
            "cited_pages": cited_pages,
        }

    checks = {"no_ungrounded_page_citation": True}
    return {
        "passed": True,
        "citation_ok": True,
        "safety_ok": safety_ok,
        "page_check_status": "not_applicable",
        "checks": checks,
        "failed_checks": [],
        "checks_passed": 1,
        "checks_total": 1,
        "verification_scope": "engine_citation_check",
        "expected_pages": [],
        "cited_pages": [],
    }
