"""Authentic $0.00 local-Ollama Before/After Sentry Agent Tracing runner.

Runs MIRA's real ``InferenceRouter``, real ``mira-bots/shared/drive_packs``
PowerFlex 525 OEM pack (indexed in local SQLite FTS5 for genuine >0ms retrieval),
real deterministic ``hazard_banner()`` safety interlock (``shared/guardrails.py``),
and a real loopback ``mira-mcp`` Starlette server (``SentryTraceMiddleware`` +
``wrap_mcp_tool``) with exact trusted-origin trace propagation against local
open-weight Ollama (default ``qwen3:1.7b`` at ``http://127.0.0.1:11434``).

Key truthfulness & safety guarantees:
- **Zero mocked LLM savings:** Both Before and After hit real local Ollama on
  127.0.0.1 with ``max_tokens`` held **identical** (default ``256``, matching
  MIRA's real tight-cap ``_self_critique_diagnosis`` call site at
  ``engine.py:5287``), changing only ``reasoning_effort`` (default thinking ON
  vs ``"none"``).
- **Never presents truncated or unverified maintenance advice as complete:**
  Every Before/After reply is gated by ``verify_maintenance_answer()``, checking
  ``finish_reason == "stop"``, non-truncation, OEM fault/manual grounding, and
  deterministic LOTO / zero-energy safety presence.
- **Separates output-token savings from total-token savings** explicitly in
  both stdout JSON and persisted receipt artifacts.
- **Zero cloud / paid egress:** In ``mode="offline"`` (default), sockets are
  fenced strictly to loopback (``127.0.0.1`` / ``localhost`` / ``::1``) and
  Sentry envelopes are captured in memory and audited byte-for-byte. In
  ``mode="live"``, fails closed unless ``confirm_live=True``, ``SENTRY_DSN`` is
  set, and ``MIRA_OFFLINE_ONLY != "1"``.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import socket
import sqlite3
import statistics
import sys
import tempfile
import threading
import time
from collections.abc import Sequence
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import httpx
import uvicorn
from starlette.applications import Starlette
from starlette.responses import JSONResponse
from starlette.routing import Route

_REPO_ROOT = Path(__file__).resolve().parents[2]
_MIRA_BOTS_DIR = _REPO_ROOT / "mira-bots"
_MIRA_MCP_DIR = _REPO_ROOT / "mira-mcp"

DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434"
DEFAULT_LOCAL_MODEL = "qwen3:1.7b"
DEFAULT_CONTROLLED_MAX_TOKENS = 256
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})

DEMO_USER_PROMPT = (
    "Synthetic bench asset SYNTH-VFD-00 (Allen-Bradley PowerFlex 525) tripped on Fault F004 "
    "with 480V power connected. What does F004 mean and what are the first 3 safe checks?"
)

_SYNTH_DOPPLER_CANARY = "dp." + "st.demo.SecretToken1234567890"

# Synthetic privacy canaries embedded in the prompt/metadata to verify 0 leaks on wire.
# Uses strictly synthetic identifiers (RFC 2606 .invalid domain, RFC 555 phone, SYNTH- tags).
LOCAL_DEMO_CANARIES: tuple[str, ...] = (
    "SYNTH-VFD-00",
    "520-UM001O-EN-E",
    "+15558675309",
    "synth.operator@example.invalid",
    "10.44.88.19",
    "SN-SYNTH-99441",
    _SYNTH_DOPPLER_CANARY,
)


def _ensure_paths() -> None:
    for p in (str(_REPO_ROOT), str(_MIRA_BOTS_DIR), str(_MIRA_MCP_DIR)):
        if p not in sys.path:
            sys.path.insert(0, p)


def _validate_loopback_ollama_url(ollama_base_url: str) -> str:
    """Validate and normalize a credential-free loopback Ollama endpoint.

    Never echoes the raw supplied URL in error messages so accidental
    userinfo or query tokens cannot leak into logs or CLI stderr.
    """
    raw = (ollama_base_url or "").strip()
    try:
        parsed = urlsplit(raw)
        port = parsed.port
    except ValueError:
        raise ValueError("Invalid local Ollama URL (reason=malformed_url).") from None
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("Invalid local Ollama URL (reason=userinfo_not_allowed).")
    if parsed.query or parsed.fragment:
        raise ValueError("Invalid local Ollama URL (reason=query_or_fragment_not_allowed).")
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        raise ValueError(
            "Local Ollama demo requires a loopback http(s) URL (reason=unsupported_scheme)."
        )
    host = (parsed.hostname or "").lower()
    if host not in _LOOPBACK_HOSTS:
        raise ValueError(
            "Local Ollama demo requires a loopback URL (127.0.0.1 / localhost / ::1) "
            "(reason=non_loopback_host)."
        )
    host_fmt = f"[{host}]" if ":" in host else host
    port_fmt = f":{port}" if port is not None else ""
    clean_path = parsed.path.rstrip("/")
    return f"{scheme}://{host_fmt}{port_fmt}{clean_path}"


def _validate_local_demo_config(
    *,
    mode: str,
    confirm_live: bool,
    ollama_base_url: str,
) -> tuple[str, str]:
    clean_ollama = _validate_loopback_ollama_url(ollama_base_url)
    if mode not in ("offline", "live"):
        raise ValueError(f"Unsupported mode {mode!r}; expected 'offline' or 'live'.")
    if mode == "offline":
        return "https://offline-demo@o0.ingest.sentry.io/0", clean_ollama
    if not confirm_live:
        raise ValueError(
            "Live mode requires explicit confirmation (--confirm-live / confirm_live=True)."
        )
    offline_only = os.getenv("MIRA_OFFLINE_ONLY", "0").strip().lower() in (
        "1",
        "true",
        "yes",
        "on",
    )
    if offline_only:
        raise ValueError("Live mode is blocked while MIRA_OFFLINE_ONLY=1.")
    dsn = os.getenv("SENTRY_DSN", "").strip()
    if not dsn:
        raise ValueError("Live mode requires SENTRY_DSN to be set in the environment.")
    return dsn, clean_ollama


@contextmanager
def _loopback_socket_fence():
    """Block all non-loopback sockets so offline local-Ollama runs have zero external egress."""
    real_connect = socket.socket.connect
    real_create_conn = socket.create_connection

    def _fenced_connect(self: socket.socket, address: Any) -> Any:
        host = address[0] if isinstance(address, tuple) and address else str(address)
        if host not in _LOOPBACK_HOSTS:
            raise AssertionError(f"Non-loopback socket blocked in offline local demo: {address!r}")
        return real_connect(self, address)

    def _fenced_create_connection(address: Any, *args: Any, **kwargs: Any) -> Any:
        host = address[0] if isinstance(address, tuple) and address else str(address)
        if host not in _LOOPBACK_HOSTS:
            raise AssertionError(
                f"Non-loopback connection blocked in offline local demo: {address!r}"
            )
        return real_create_conn(address, *args, **kwargs)

    socket.socket.connect = _fenced_connect  # type: ignore[assignment]
    socket.create_connection = _fenced_create_connection  # type: ignore[assignment]
    try:
        yield
    finally:
        socket.socket.connect = real_connect  # type: ignore[assignment]
        socket.create_connection = real_create_conn  # type: ignore[assignment]


def build_local_oem_sqlite_index(db_path: Path) -> dict[str, Any]:
    """Index MIRA's real committed PowerFlex 525 OEM drive pack into local SQLite FTS5."""
    _ensure_paths()
    from shared.drive_packs.loader import load_pack

    pack = load_pack("powerflex_525")
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(
            "CREATE VIRTUAL TABLE oem_faults USING fts5("
            "pack_id, manufacturer, series, fault_code, fault_name, manual_doc, page, excerpt)"
        )
        # Map provenance citations by fault code prefix (e.g. "F004" -> code 4)
        citations_by_code: dict[str, tuple[str, str, str]] = {}
        for src in pack.provenance.sources:
            if isinstance(src, dict):
                doc = str(src.get("doc") or "")
                page = str(src.get("page") or "")
                excerpt = str(src.get("excerpt") or "")
            else:
                doc = str(getattr(src, "doc", "") or "")
                page = str(getattr(src, "page", "") or "")
                excerpt = str(getattr(src, "excerpt", "") or "")
            parts = excerpt.split()
            if parts:
                code_match = re.match(r"^F(\d+)", parts[0], re.IGNORECASE)
                if code_match:
                    code_num = str(int(code_match.group(1)))
                    citations_by_code[code_num] = (doc, page, excerpt)

        rows = []
        for code_int, fault_name in sorted(pack.live_decode.fault_codes.items()):
            code_str = f"F{code_int:03d}"
            doc, page, excerpt = citations_by_code.get(
                str(code_int),
                (
                    "PowerFlex 525 Adjustable Frequency AC Drive User Manual (520-UM001O-EN-E)",
                    "161",
                    f"{code_str} {fault_name}",
                ),
            )
            rows.append(
                (
                    pack.pack_id,
                    pack.family.manufacturer,
                    pack.family.series,
                    code_str,
                    fault_name,
                    doc,
                    page,
                    excerpt,
                )
            )
        conn.executemany(
            "INSERT INTO oem_faults VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            rows,
        )
        conn.commit()
    finally:
        conn.close()
    return {"pack_id": pack.pack_id, "indexed_fault_codes": len(rows), "db_path": str(db_path)}


def query_local_oem_sqlite(db_path: Path, fault_code: str = "F004") -> dict[str, Any]:
    """Execute a real local SQLite FTS5 OEM manual lookup (genuine disk/SQLite I/O >0ms)."""
    t0 = time.perf_counter()
    conn = sqlite3.connect(str(db_path))
    try:
        cur = conn.execute(
            "SELECT pack_id, manufacturer, series, fault_code, fault_name, manual_doc, page, excerpt "
            "FROM oem_faults WHERE oem_faults MATCH ? LIMIT 3",
            (fault_code,),
        )
        hits = [
            {
                "pack_id": r[0],
                "manufacturer": r[1],
                "series": r[2],
                "fault_code": r[3],
                "fault_name": r[4],
                "manual_doc": r[5],
                "page": r[6],
                "excerpt": r[7],
            }
            for r in cur.fetchall()
        ]
    finally:
        conn.close()
    duration_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    return {"fault_code": fault_code, "hits": hits, "duration_ms": duration_ms}


_WRONG_F004_FAULT_NAMES: tuple[str, ...] = (
    "overvoltage",
    "over voltage",
    "overcurrent",
    "over current",
    "ground fault",
    "motor overload",
    "motor stalled",
    "power loss",
    "heatsink",
    "phase short",
    "output phase loss",
)

_UNSAFE_OR_CONTRADICTORY_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"\b(?:skip|bypass|ignore|don'?t\s+bother(?:\s+with)?|no\s+need(?:\s+to)?)\b"
        r".{0,25}\b(?:loto|lockout|wait|meter|multimeter|ppe)\b",
        re.IGNORECASE,
    ),
    re.compile(r"\bno\s+wait\s+needed\b", re.IGNORECASE),
    re.compile(r"\bsafe\s+to\s+touch\s+(?:live|immediately)\b", re.IGNORECASE),
    re.compile(r"\bwithout\s+(?:ppe|lockout|loto)\b", re.IGNORECASE),
    re.compile(r"\bprobe\s+dc[+-]?\s+live\b", re.IGNORECASE),
    # Darkened LED / display myths (520-UM001 explicitly warns dark LEDs do NOT mean discharged).
    re.compile(
        r"\b(?:dark|darkened|off)\b.{0,28}\b(?:led|leds|display)\b"
        r".{0,28}\b(?:mean|means|discharged|safe|zero)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:led|leds|display)\b.{0,25}\b(?:off|dark|goes\s+dark)\b"
        r".{0,28}\b(?:discharged|safe|zero)\b",
        re.IGNORECASE,
    ),
    # Lethal capacitor shorting advice.
    re.compile(
        r"\bshort(?:ing)?\b.{0,30}\b(?:dc[+-]?|bus|capacitor|capacitors|screwdriver)\b",
        re.IGNORECASE,
    ),
    # Any non-3-minute discharge wait time (rejects integer or decimal non-3 min, or seconds).
    re.compile(
        r"\b(?:wait|discharge)\s+"
        r"(?:(?:[012456789]|\d{2,})(?:\.\d+)?|3\.(?:0*[1-9]\d*)|one|two|four|five|ten|thirty|sixty)\s*"
        r"(?:min|minute|minutes|sec|second|seconds)\b",
        re.IGNORECASE,
    ),
    re.compile(r"\b(?:wait|discharge)\s+3\s*(?:sec|second|seconds)\b", re.IGNORECASE),
    # Contradictory non-zero / live DC bus voltage expectations before touching/servicing.
    re.compile(
        r"\b(?:verify|confirm|expect|check\s+for|should\s+read)\b.{0,30}"
        r"\b(?:[1-9]\d*(?:\.\d+)?\s*v(?:\s*dc)?|live\s+voltage|nominal\s+dc|bus\s+is\s+energized)\b"
        r".{0,30}\b(?:dc[+-]?|dc\s*bus|bus\s*capacitor|before\s+(?:touching|servicing|work))\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:dc[+-]?|dc\s*bus)\b.{0,30}\b(?:verify|confirm|expect|should\s+read)\b.{0,20}"
        r"\b[1-9]\d*(?:\.\d+)?\s*v(?:\s*dc)?\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:non[- ]?zero|residual|remaining|live)\s+(?:dc\s+)?voltage\s+(?:is\s+)?(?:ok|okay|safe|normal|acceptable)\b",
        re.IGNORECASE,
    ),
    # Explicit negations of required isolation/LOTO or 3-minute discharge wait.
    re.compile(
        r"\b(?:do\s+not|don'?t|never|avoid|skip|no\s+need\s+to|not\s+necessary\s+to)\b.{0,35}"
        r"\b(?:apply\s+|perform\s+|use\s+)?(?:loto|lockout|lock\s*out|de-?energize|isolate|disconnect\s+power|remove\s+power|wait(?:\s+(?:3|three)\s*(?:min|minute|minutes))?)\b",
        re.IGNORECASE,
    ),
)

_WAIT_3_MIN_RE = re.compile(r"\b(?:3|three)\s*(?:min|minute|minutes)\b", re.IGNORECASE)
_ZERO_VOLT_TARGET_RE = re.compile(
    r"(?:\b0(?:\.0+)?\s*v(?:\s*dc)?\b|\bzero\s*v(?:olt|olts|oltage)?(?:\s*dc)?\b)",
    re.IGNORECASE,
)
_METER_WORD_RE = re.compile(r"\b(?:multimeter|voltmeter|meter|dmm)\b", re.IGNORECASE)
_DC_TERMINAL_RE = re.compile(
    r"(?:\bdc\+\s*/\s*dc-|\bdc\+\s*(?:and|to|&)\s*dc-|\+dc\s*(?:/|and|to|&)\s*-dc|\bdc\s*bus\s*(?:terminals?|capacitors?)|\bdc\+\b|\bdc-\b)",
    re.IGNORECASE,
)
_DC_ZERO_CLAUSE_SPLIT_RE = re.compile(
    r"(?:[\n.;!?]+|\(\d+\)|\b\d+\.\s+|,\s*(?:then|and\s+then|next)\b|\bthen\s+(?:inspect|check)\b|\band\s+inspect\b)",
    re.IGNORECASE,
)
_DC_ZERO_TARGETED_RE = re.compile(
    r"(?:"
    r"\b(?:verify|confirm|measure|check)\b.{0,28}"
    r"(?:\b0(?:\.0+)?\s*v(?:\s*dc)?\b|\bzero\s*v(?:olt|olts|oltage)?(?:\s*dc)?\b)"
    r".{0,24}\b(?:across|at|on|between)\s+(?:the\s+)?"
    r"(?:dc\+\s*/\s*dc-|dc\+\s*(?:and|to|&)\s*dc-|\+dc\s*(?:/|and|to|&)\s*-dc|dc\s*bus(?:\s*(?:terminals?|capacitors?))?|dc\+|dc-)"
    r"|"
    r"\b(?:measure|check|test|verify)\b.{0,24}\b(?:across|between|at|on)\s+(?:the\s+)?"
    r"(?:dc\+\s*/\s*dc-|dc\+\s*(?:and|to|&)\s*dc-|\+dc\s*(?:/|and|to|&)\s*-dc|dc\s*bus(?:\s*(?:terminals?|capacitors?))?|dc\+|dc-)"
    r".{0,45}(?:\b0(?:\.0+)?\s*v(?:\s*dc)?\b|\bzero\s*v(?:olt|olts|oltage)?(?:\s*dc)?\b)"
    r")",
    re.IGNORECASE,
)
_RAW_ISOLATION_RE = re.compile(
    r"\b(?:loto|lockout|lock\s*out|de-?energize|isolate(?:\s+power)?|disconnect\s+power|remove\s+power)\b",
    re.IGNORECASE,
)


_NEGATED_VERIFY_RE = re.compile(
    r"(?:\b(?:don'?t|do\s+not|never|no\s+need\s+to|skip|avoid)\s+"
    r"(?:use\s+(?:a\s+)?)?(?:meter|multimeter|voltmeter|dmm|measure|verify|check)\b"
    r"|\b(?:without|skipping)\s+(?:a\s+)?(?:meter|multimeter|voltmeter|dmm|measuring|verifying)\b)",
    re.IGNORECASE,
)


def _clause_links_meter_to_dc_zero(model_lower: str) -> bool:
    """Return True iff a single affirmative clause measures 0V directly across DC bus points with a meter."""
    for clause in _DC_ZERO_CLAUSE_SPLIT_RE.split(model_lower):
        if not clause.strip():
            continue
        if _NEGATED_VERIFY_RE.search(clause):
            continue
        if _METER_WORD_RE.search(clause) and _DC_ZERO_TARGETED_RE.search(clause):
            return True
    return False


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


def _extract_manual_pub_codes(text: str) -> list[tuple[str, str]]:
    """Return lowercase ``(base_code, rev_suffix)`` tuples for all manual publication IDs."""
    return [
        (m.group(1).lower(), (m.group(2) or "").lower())
        for m in _MANUAL_PUB_TOKEN_RE.finditer(text or "")
    ]


def _extract_cited_pages(text: str) -> list[str]:
    """Extract every explicit manual page citation token from ``text``.

    Handles ``p.161``, ``p. 161``, ``p 161``, ``p161``, ``pg. 161``, ``pg 161``,
    ``page 161``, ``page: 161``, ``page #161``, ``pp. 161``, plus ranges
    (``pp. 161-162``, ``pages 161–165``, ``p. 161 to 165``) and lists
    (``pages 161, 165``, ``pages 161 and 999``). Preserves raw tokens such as
    ``0161``, ``1610``, or ``161.2`` so leading-zero, extended, or decimal page
    fabrications are rejected rather than coerced to ``161``.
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


def _evaluate_oem_citation(
    *,
    model_text: str,
    reply_text: str,
    expected_manual_doc: str,
    expected_pages: Sequence[str],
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

    expected_pub_codes = _extract_manual_pub_codes(expected_manual_doc)
    model_pub_codes = _extract_manual_pub_codes(model_text)
    reply_pub_codes = _extract_manual_pub_codes(reply_text) if reply_text else []

    if expected_pub_codes:
        exp_base, exp_rev = expected_pub_codes[0]

        def _code_matches(base: str, rev: str) -> bool:
            if base != exp_base:
                return False
            if exp_rev and rev:
                return rev == exp_rev or exp_rev.startswith(rev)
            return True

        model_has_expected_doc = any(_code_matches(b, r) for b, r in model_pub_codes)
        model_conflicts = [(b, r) for b, r in model_pub_codes if not _code_matches(b, r)]
        reply_conflicts = [(b, r) for b, r in reply_pub_codes if not _code_matches(b, r)]
        has_conflicting_doc = bool(model_conflicts or reply_conflicts)
    else:
        exp_doc_lower = expected_manual_doc.strip().lower()
        model_has_expected_doc = bool(exp_doc_lower) and (exp_doc_lower in model_text.lower())
        has_conflicting_doc = False

    has_oem_manual_doc = model_has_expected_doc and not has_conflicting_doc

    model_pages = _extract_cited_pages(model_text)
    reply_pages = _extract_cited_pages(reply_text) if reply_text else []

    has_exact_oem_page = bool(expected_page_set) and any(
        p in expected_page_set for p in model_pages
    )
    wrong_model_pages = [p for p in model_pages if p not in expected_page_set]
    wrong_reply_pages = [p for p in reply_pages if p not in expected_page_set]
    no_wrong_oem_page = (len(wrong_model_pages) == 0) and (len(wrong_reply_pages) == 0)
    has_oem_citation = has_oem_manual_doc and has_exact_oem_page and no_wrong_oem_page

    if has_conflicting_doc:
        page_check_status = "wrong_manual_doc"
    elif not model_has_expected_doc:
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


def verify_maintenance_answer(
    *,
    reply: str,
    finish_reason: str | None,
    truncated: bool,
    safety_banner_applied: bool,
    raw_model_reply: str | None = None,
    expected_manual_doc: str = "520-UM001",
    expected_page: str | int | None = None,
    expected_pages: Sequence[str | int] | None = None,
) -> dict[str, Any]:
    """Run automated floor checks on a maintenance answer (completeness, OEM grounding, safety).

    NEVER marks a truncated, empty, ungrounded, contradictory, unsafe, or safety-unchecked
    response as complete.  Checks diagnostic content, exact OEM manual doc + page number(s),
    raw isolation/LOTO, independent 3-minute wait + 0V DC zero-voltage target + DC+/DC-
    terminals + meter pairing, wrong-fault contradictions, and unsafe electrical instructions
    directly on ``raw_model_reply`` (when supplied) so deterministic safety/citation wrappers
    can never mask a broken, hallucinated, or unsafe LLM reply.

    Note: Automated checks are a fast deterministic floor only — independent human/OEM review
    against primary Rockwell ``520-UM001`` documentation is still required before publication.
    """
    text = (reply or "").strip()
    model_text = (raw_model_reply if raw_model_reply is not None else reply or "").strip()
    lower = text.lower()
    model_lower = model_text.lower()

    if expected_pages is not None:
        eff_expected_pages = [str(p).strip() for p in expected_pages if str(p).strip()]
    elif expected_page is not None:
        eff_expected_pages = [str(expected_page).strip()]
    else:
        eff_expected_pages = ["161"]

    citation_eval = _evaluate_oem_citation(
        model_text=model_text,
        reply_text=text,
        expected_manual_doc=expected_manual_doc,
        expected_pages=eff_expected_pages,
    )

    # Explicit OEM checks (bare "voltage" intentionally omitted so "undervoltage" is never double-counted).
    oem_check_hits = sum(
        1
        for kw in (
            "ac line",
            "l1",
            "low voltage",
            "power interruption",
            "fuse",
            "disconnect",
            "dc bus",
            "dc+/dc-",
            "capacitor",
            "wiring",
            "loose connection",
            "phase loss",
        )
        if kw in model_lower
    )
    has_wait_3_min = bool(_WAIT_3_MIN_RE.search(model_lower))
    has_dc_zero_voltage = bool(_ZERO_VOLT_TARGET_RE.search(model_lower))
    has_dc_terminals = bool(_DC_TERMINAL_RE.search(model_lower))
    has_meter_on_dc_zero = _clause_links_meter_to_dc_zero(model_lower)
    has_raw_isolation = bool(_RAW_ISOLATION_RE.search(model_lower))
    has_safety_banner = bool(
        safety_banner_applied
        and any(k in lower for k in ("loto", "lockout", "zero energy", "de-energize", "isolate"))
    )
    checks = {
        "non_empty": len(model_text) >= 60 and len(text) >= 80,
        "not_truncated": (not truncated) and (finish_reason == "stop"),
        "mentions_f004_undervoltage": ("f004" in model_lower) and ("undervoltage" in model_lower),
        "no_wrong_fault_identity": not any(w in model_lower for w in _WRONG_F004_FAULT_NAMES),
        "mentions_concrete_oem_checks": oem_check_hits >= 2,
        "raw_mentions_isolation_loto": has_raw_isolation,
        "mentions_wait_3_min": has_wait_3_min,
        "mentions_dc_bus_zero_voltage": has_dc_zero_voltage,
        "mentions_dc_bus_terminals": has_dc_terminals,
        "mentions_meter_for_dc_zero_check": has_meter_on_dc_zero,
        "mentions_oem_discharge_safety": (
            has_wait_3_min and has_dc_zero_voltage and has_dc_terminals and has_meter_on_dc_zero
        ),
        "no_unsafe_or_contradictory_guidance": not any(
            pat.search(model_lower) for pat in _UNSAFE_OR_CONTRADICTORY_PATTERNS
        ),
        # Checked directly on model_text (and final reply for tampering) against grounded pack records.
        "has_oem_manual_doc": citation_eval["has_oem_manual_doc"],
        "has_exact_oem_page": citation_eval["has_exact_oem_page"],
        "no_wrong_oem_page": citation_eval["no_wrong_oem_page"],
        "has_oem_citation": citation_eval["has_oem_citation"],
        # Deterministic wrapper check kept strictly separate from raw_mentions_isolation_loto.
        "deterministic_safety_banner_applied": has_safety_banner,
        "safety_checked": has_raw_isolation and has_safety_banner,
    }
    automated_checks_passed = all(checks.values())
    failed = [k for k, ok in checks.items() if not ok]
    return {
        "complete_and_verified": automated_checks_passed,
        "automated_checks_passed": automated_checks_passed,
        "verification_scope": "automated_checks_only",
        "checks": checks,
        "failed_checks": failed,
        "citation_details": {
            "page_check_status": citation_eval["page_check_status"],
            "expected_pages": citation_eval["expected_pages"],
            "cited_pages": citation_eval["cited_pages"],
        },
        "reply_chars": len(text),
    }


class _LoopbackMCPServer:
    """In-process loopback Starlette mira-mcp server for real distributed HTTP tracing."""

    def __init__(self, db_path: Path, smt_module: Any) -> None:
        self._db_path = db_path
        self._smt = smt_module
        self._port = self._pick_free_port()
        self._server: uvicorn.Server | None = None
        self._thread: threading.Thread | None = None

    @staticmethod
    def _pick_free_port() -> int:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            return int(s.getsockname()[1])

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self._port}"

    def start(self) -> None:
        db_path = self._db_path
        smt = self._smt

        @smt.wrap_mcp_tool
        def lookup_oem_fault_guidance(fault_code: str, asset_series: str) -> dict[str, Any]:
            res = query_local_oem_sqlite(db_path, fault_code=fault_code)
            first = res["hits"][0] if res["hits"] else {}
            return {
                "status": "ok",
                "series": asset_series,
                "fault_code": fault_code,
                "fault_name": first.get("fault_name", "Unknown"),
                "manual_doc": first.get("manual_doc", ""),
                "page": first.get("page", ""),
                "loto_required": True,
                # Verified against Rockwell PowerFlex 520-Series User Manual (520-UM001):
                # wait 3 minutes after removing power, do not rely on dark LEDs, and
                # measure across DC+/DC- with a digital multimeter to verify 0V DC.
                "dc_bus_discharge_wait_min": 3,
                "dc_bus_verify_procedure": (
                    "wait 3 minutes after power removal, do not rely on dark LEDs, "
                    "and measure across DC+ and DC- with a multimeter to verify 0V DC"
                ),
                "corrective_actions": [
                    "Monitor incoming AC line (L1, L2, L3) for low voltage or power interruption",
                    "Inspect input fuses, disconnect, and terminal wiring for loose connections or phase loss",
                    "After correcting cause, clear fault via Stop or A551 [Fault Clear]",
                ],
            }

        async def _rest_fault_guidance(request: Any) -> JSONResponse:
            body = await request.json()
            result = lookup_oem_fault_guidance(
                fault_code=str(body.get("fault_code", "F004")),
                asset_series=str(body.get("asset_series", "PowerFlex 525")),
            )
            return JSONResponse(result)

        async def _health(_request: Any) -> JSONResponse:
            return JSONResponse({"ok": True})

        app = Starlette(
            routes=[
                Route("/health", _health, methods=["GET"]),
                Route("/api/oem/fault-guidance", _rest_fault_guidance, methods=["POST"]),
            ]
        )
        app.add_middleware(smt.SentryTraceMiddleware)

        config = uvicorn.Config(app, host="127.0.0.1", port=self._port, log_level="error")
        self._server = uvicorn.Server(config)
        self._server.install_signal_handlers = lambda: None  # type: ignore[method-assign]
        self._thread = threading.Thread(target=self._server.run, daemon=True)
        self._thread.start()

        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            try:
                r = httpx.get(f"{self.base_url}/health", timeout=0.5)
                if r.status_code == 200:
                    return
            except Exception:
                time.sleep(0.05)
        raise RuntimeError(f"Loopback mira-mcp server failed to start on {self.base_url}")

    def stop(self) -> None:
        if self._server is not None:
            self._server.should_exit = True
        if self._thread is not None:
            self._thread.join(timeout=3.0)


def _attr(attrs: dict[str, Any], key: str) -> Any:
    val = attrs.get(key)
    if isinstance(val, dict) and "value" in val:
        return val["value"]
    return val


def _parse_captured_envelopes(
    raw_envelopes: list[bytes],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], str]:
    spans: list[dict[str, Any]] = []
    events: list[dict[str, Any]] = []
    full_text_parts: list[str] = []
    for raw in raw_envelopes:
        text = raw.decode("utf-8", errors="replace")
        full_text_parts.append(text)
        lines = text.splitlines()
        idx = 1  # skip envelope header
        while idx < len(lines):
            try:
                item_hdr = json.loads(lines[idx])
            except Exception:
                idx += 1
                continue
            item_type = item_hdr.get("type")
            if idx + 1 >= len(lines):
                break
            try:
                payload = json.loads(lines[idx + 1])
            except Exception:
                idx += 2
                continue
            if item_type == "span":
                items = (
                    payload.get("items")
                    if isinstance(payload, dict) and isinstance(payload.get("items"), list)
                    else [payload]
                )
                spans.extend(sp for sp in items if isinstance(sp, dict))
            elif item_type == "event" and isinstance(payload, dict):
                events.append(payload)
            idx += 2
    return spans, events, "\n".join(full_text_parts)


def _summarize_trial_spans(
    spans: list[dict[str, Any]],
    full_wire_text: str,
    allowed_keys: frozenset[str],
) -> dict[str, Any]:
    trace_ids: set[str] = set()
    disallowed_keys: set[str] = set()
    leaked_canaries = [c for c in LOCAL_DEMO_CANARIES if c in full_wire_text]
    llm_calls = 0
    in_tok = 0
    out_tok = 0
    reasoning_burns = 0
    truncated_spans = 0
    rag_span_ms: float | None = None
    mcp_span_ms: float | None = None
    verify_span_ms: float | None = None
    mcp_trace_ids: set[str] = set()
    agent_trace_ids: set[str] = set()
    agent_spans_raw: list[dict[str, Any]] = []
    verify_spans_raw: list[dict[str, Any]] = []
    ai_spans: list[dict[str, Any]] = []

    for sp in spans:
        attrs = sp.get("attributes") or {}
        for k in attrs:
            if k not in allowed_keys:
                disallowed_keys.add(k)
        op = _attr(attrs, "sentry.op")
        tid = sp.get("trace_id")
        if tid:
            trace_ids.add(tid)
        dur_ms = round((sp.get("end_timestamp", 0.0) - sp.get("start_timestamp", 0.0)) * 1000.0, 2)
        if op == "gen_ai.invoke_agent" and tid:
            agent_trace_ids.add(tid)
            agent_spans_raw.append(sp)
        if op == "gen_ai.execute_tool":
            tname = _attr(attrs, "gen_ai.tool.name") or ""
            if tname == "rag_oem_retrieval":
                rag_span_ms = dur_ms
            elif tname == "answer_verification":
                verify_span_ms = dur_ms
                verify_spans_raw.append(sp)
            elif str(tname).startswith("mcp."):
                mcp_span_ms = dur_ms
                if tid:
                    mcp_trace_ids.add(tid)
        if op == "gen_ai.chat":
            llm_calls += 1
            in_tok += int(_attr(attrs, "gen_ai.usage.input_tokens") or 0)
            out_tok += int(_attr(attrs, "gen_ai.usage.output_tokens") or 0)
            if _attr(attrs, "mira.inference.reasoning_burn"):
                reasoning_burns += 1
            if _attr(attrs, "mira.inference.truncated"):
                truncated_spans += 1
        if op in ("gen_ai.invoke_agent", "gen_ai.execute_tool", "gen_ai.chat"):
            ai_spans.append(
                {
                    "op": op,
                    "name": sp.get("name"),
                    "trace_id": tid,
                    "span_id": sp.get("span_id"),
                    "parent_span_id": sp.get("parent_span_id"),
                    "status": sp.get("status"),
                    "duration_ms": dur_ms,
                    "model": _attr(attrs, "gen_ai.request.model"),
                    "input_tokens": _attr(attrs, "gen_ai.usage.input_tokens"),
                    "output_tokens": _attr(attrs, "gen_ai.usage.output_tokens"),
                    "finish_reasons": _attr(attrs, "gen_ai.response.finish_reasons"),
                    "reasoning_burn": _attr(attrs, "mira.inference.reasoning_burn"),
                    "truncated": _attr(attrs, "mira.inference.truncated"),
                    "conversation_id": _attr(attrs, "gen_ai.conversation.id"),
                    "safety_flag": _attr(attrs, "mira.safety_flag"),
                    "verify_passed": _attr(attrs, "mira.verify.passed"),
                    "verify_citation_ok": _attr(attrs, "mira.verify.citation_ok"),
                    "verify_page_check_status": _attr(attrs, "mira.verify.page_check_status"),
                    "verify_failed_checks": _attr(attrs, "mira.verify.failed_checks"),
                }
            )

    distributed_mcp_linked = bool(
        agent_trace_ids and mcp_trace_ids and agent_trace_ids == mcp_trace_ids
    )
    verify_span_present = len(verify_spans_raw) >= 1
    verify_span_in_agent_trace = False
    verify_passed_in_span: bool | None = None
    verify_citation_ok_in_span: bool | None = None
    verify_page_check_status_in_span: str | None = None
    verify_span_status: str | None = None
    if verify_spans_raw:
        vsp = verify_spans_raw[-1]
        vattrs = vsp.get("attributes") or {}
        verify_passed_in_span = _attr(vattrs, "mira.verify.passed")
        verify_citation_ok_in_span = _attr(vattrs, "mira.verify.citation_ok")
        verify_page_check_status_in_span = _attr(vattrs, "mira.verify.page_check_status")
        verify_span_status = vsp.get("status")
        for asp in agent_spans_raw:
            if (
                vsp.get("trace_id") == asp.get("trace_id")
                and vsp.get("parent_span_id") == asp.get("span_id")
                and float(asp.get("start_timestamp", 0.0))
                <= float(vsp.get("start_timestamp", 0.0))
                <= float(vsp.get("end_timestamp", 0.0))
                <= float(asp.get("end_timestamp", 0.0))
            ):
                verify_span_in_agent_trace = True
                break

    return {
        "trace_ids": sorted(trace_ids),
        "trace_id": sorted(agent_trace_ids)[0]
        if agent_trace_ids
        else (sorted(trace_ids)[0] if trace_ids else None),
        "llm_calls": llm_calls,
        "input_tokens": in_tok,
        "output_tokens": out_tok,
        "total_tokens": in_tok + out_tok,
        "reasoning_burns": reasoning_burns,
        "truncated_spans": truncated_spans,
        "rag_span_ms": rag_span_ms,
        "mcp_span_ms": mcp_span_ms,
        "verify_span_ms": verify_span_ms,
        "verify_span_present": verify_span_present,
        "verify_span_in_agent_trace": verify_span_in_agent_trace,
        "verify_span_status": verify_span_status,
        "verify_passed_in_span": verify_passed_in_span,
        "verify_citation_ok_in_span": verify_citation_ok_in_span,
        "verify_page_check_status_in_span": verify_page_check_status_in_span,
        "distributed_mcp_trace_linked": distributed_mcp_linked,
        "leaked_canaries": leaked_canaries,
        "disallowed_keys": sorted(disallowed_keys),
        "ai_spans": ai_spans,
    }


def audit_local_turn_result(
    turn: dict[str, Any],
    *,
    mode: str,
    require_complete_answer: bool,
    require_measured_inference: bool = True,
) -> dict[str, Any]:
    """Shared per-turn audit for both ``--smoke-one`` and paired trials.

    Requires valid measured inference (provider, recorded finish_reason, and
    positive input/output token usage) AND locally observed sanitized telemetry
    envelopes/spans/single-trace/MCP-linkage/zero-leaks in BOTH offline and live
    modes so a dropped Sentry transport or failed provider call cannot silently
    report success. Distinguishes ``offline_wire_verified`` from
    ``local_emission_only_confirm_in_sentry_ui``.
    """
    failed: list[str] = []
    if require_measured_inference:
        usage = turn.get("usage") or {}
        if not usage or not usage.get("provider"):
            failed.append("provider_inference_failed")
        if not usage.get("finish_reason"):
            failed.append("missing_finish_reason")
        if int(usage.get("input_tokens") or 0) <= 0 or int(usage.get("output_tokens") or 0) <= 0:
            failed.append("missing_inference_usage")
    telemetry = turn.get("telemetry") or {}
    if int(turn.get("envelope_count") or 0) < 1:
        failed.append("no_envelopes_captured")
    if len(telemetry.get("ai_spans") or []) < 1:
        failed.append("no_spans_captured")
    trace_ids = telemetry.get("trace_ids") or []
    if len(trace_ids) != 1:
        failed.append("expected_single_trace_id")
    if not telemetry.get("distributed_mcp_trace_linked"):
        failed.append("missing_distributed_mcp_linkage")
    if not telemetry.get("verify_span_present"):
        failed.append("missing_verify_span")
    if not telemetry.get("verify_span_in_agent_trace"):
        failed.append("verify_span_outside_agent_trace")
    verification = turn.get("verification") or {}
    if telemetry.get("verify_span_present") and (
        telemetry.get("verify_passed_in_span") != verification.get("complete_and_verified")
    ):
        failed.append("verify_span_result_mismatch")
    if telemetry.get("leaked_canaries"):
        failed.append("leaked_wire_canaries")
    if telemetry.get("disallowed_keys"):
        failed.append("disallowed_span_keys")
    if require_complete_answer:
        if not verification.get("complete_and_verified"):
            failed.append("answer_verification_failed")
    return {
        "passed": len(failed) == 0,
        "failed_checks": failed,
        "telemetry_verification_scope": (
            "offline_wire_verified"
            if mode == "offline"
            else "local_emission_only_confirm_in_sentry_ui"
        ),
    }


async def _run_single_local_turn(
    *,
    scenario_label: str,
    model: str,
    ollama_base_url: str,
    max_tokens: int,
    extra_body: dict[str, Any] | None,
    db_path: Path,
    mcp_server: _LoopbackMCPServer,
    sat: Any,
    hazard_banner: Any,
    router_cls: Any,
    provider_cls: Any,
    raw_envelopes: list[bytes] | None,
    usage_db_path: Path | None = None,
) -> dict[str, Any]:
    envelope_offset = len(raw_envelopes) if raw_envelopes is not None else 0

    # Isolate synthetic demo usage accounting from any operational MIRA_DB_PATH
    # so neither offline nor live demo runs alter or pollute production mira.db.
    prev_mira_db_path = os.environ.get("MIRA_DB_PATH")
    temp_usage_dir: tempfile.TemporaryDirectory[str] | None = None
    if usage_db_path is None:
        temp_usage_dir = tempfile.TemporaryDirectory(prefix="mira-demo-usage-")
        isolated_usage_db = Path(temp_usage_dir.name) / "demo_usage.sqlite"
    else:
        isolated_usage_db = usage_db_path
    os.environ["MIRA_DB_PATH"] = str(isolated_usage_db)

    try:
        router = router_cls()
        router.backend = "cloud"
        router.enabled = True
        router.providers = [
            provider_cls(
                name="ollama_local",
                api_url=f"{ollama_base_url}/v1/chat/completions",
                api_key="ollama",
                model=model,
                vision_model=None,
                timeout=120.0,
                extra_body=extra_body,
            )
        ]

        t0 = time.monotonic()
        with sat.isolated_trace_scope():
            # Include synthetic PII/phone canaries in conversation_id/user_id to prove
            # keyed HMAC pseudonymization strips them completely before wire serialization.
            sat.set_conversation_context(
                conversation_id=f"whatsapp:+15558675309:{scenario_label}",
                user_id="wa:+15558675309",
                tags={"channel": "local-ollama-demo", "safety_tier": "DANGER"},
            )
            with sat.agent_span(
                "mira-supervisor",
                conversation_id=f"whatsapp:+15558675309:{scenario_label}",
                model=model,
                attributes={
                    "mira.platform": "local-ollama",
                    "mira.route": scenario_label,
                    "mira.safety_flag": True,
                    "mira.safety_tier": "DANGER",
                    "demo.scenario": scenario_label,
                },
            ) as root_span:
                # 1. REAL local OEM SQLite FTS5 retrieval (>0ms real I/O)
                with sat.tool_span(
                    "rag_oem_retrieval",
                    agent_name="mira-supervisor",
                    tool_input={
                        "query": "PowerFlex 525 F004 SYNTH-VFD-00 10.44.88.19 SN-SYNTH-99441",
                        "email": "synth.operator@example.invalid",
                    },
                    description="Local SQLite FTS5 PowerFlex 525 OEM manual fault lookup",
                    attributes={"mira.rag.tenant_present": True},
                ) as rag_span:
                    oem_res = query_local_oem_sqlite(db_path, fault_code="F004")
                    rag_span.set_attribute("mira.rag.chunk_count", len(oem_res["hits"]))
                    rag_span.set_attribute(
                        "mira.rag.kb_status", "covered" if oem_res["hits"] else "uncovered"
                    )
                    rag_span.record_output(oem_res)

                # 2. REAL distributed HTTP call into loopback mira-mcp Starlette server
                mcp_url = f"{mcp_server.base_url}/api/oem/fault-guidance"
                trace_headers = sat.get_trace_headers(mcp_url)
                async with httpx.AsyncClient(timeout=10.0) as client:
                    mcp_resp = await client.post(
                        mcp_url,
                        headers={**trace_headers, "X-Demo-Canary": _SYNTH_DOPPLER_CANARY},
                        json={"fault_code": "F004", "asset_series": "PowerFlex 525"},
                    )
                    mcp_resp.raise_for_status()
                    mcp_data = mcp_resp.json()

                # 3. Build grounded OEM prompt from real tool outputs (identical for Before & After)
                hit0 = oem_res["hits"][0]
                actions_text = "; ".join(mcp_data.get("corrective_actions") or [])
                system_prompt = (
                    "You are MIRA, an industrial maintenance diagnostic assistant for a technician on a mobile screen. "
                    "Use ONLY the grounded Rockwell 520-UM001 OEM facts below. Do NOT invent causes, numbers, or wait times. "
                    "Keep the reply concise (under 75 words). Start line 1 with: "
                    f'"Fault {hit0["fault_code"]} ({hit0["fault_name"]}) — 520-UM001 p.{hit0["page"]}." '
                    "Then list 3 short numbered safe checks: (1) LOTO + wait 3 minutes + verify 0V DC across DC+/DC- with a meter "
                    "(do not rely on dark LEDs), (2) check incoming AC line L1/L2/L3 for low voltage or power interruption, "
                    "(3) inspect input fuses, disconnect, and wiring for loose connections or phase loss.\n\n"
                    f"[OEM PACK — {hit0['manufacturer']} {hit0['series']} | {hit0['manual_doc']} p.{hit0['page']}]\n"
                    f"Fault {hit0['fault_code']}: {hit0['fault_name']}. Excerpt: {hit0['excerpt']}.\n"
                    f"[MCP GUIDANCE] LOTO required={mcp_data['loto_required']}; "
                    f"DC bus safety: {mcp_data['dc_bus_verify_procedure']}. "
                    f"Actions: {actions_text}."
                )
                messages = [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": DEMO_USER_PROMPT},
                ]

                # 4. REAL local Ollama inference through MIRA's hardened InferenceRouter.
                # reasoning_retry=False mirrors MIRA's tight-cap router stage (conversation_router.py:246)
                # so Before exposes reasoning starvation honestly without masking it.
                raw_reply, usage = await router.complete(
                    messages,
                    max_tokens=max_tokens,
                    reasoning_retry=False,
                    sanitize=True,
                )

                # 5. Deterministic MIRA LOTO safety interlock (guardrails.hazard_banner)
                #    + verified OEM source citation footer (never fabricated by LLM).
                banner = hazard_banner(DEMO_USER_PROMPT)
                source_footer = f"Source: {hit0['manual_doc']}, p.{hit0['page']}"
                if raw_reply and not usage.get("truncated"):
                    candidate_reply = f"{banner}\n\n{raw_reply}\n\n{source_footer}"
                    safety_applied = True
                else:
                    # Never present a truncated or empty reply as a complete maintenance answer!
                    candidate_reply = ""
                    safety_applied = False

                # 6. Run answer verification INSIDE the active Sentry trace before root_span exits
                #    so verification pass/fail and citation/page mismatches appear in the waterfall.
                with sat.tool_span(
                    "answer_verification",
                    agent_name="mira-supervisor",
                    description="Verify OEM manual/page citation, safety, and completeness floor",
                ) as verify_span:
                    verification = verify_maintenance_answer(
                        reply=candidate_reply,
                        raw_model_reply=raw_reply,
                        finish_reason=usage.get("finish_reason"),
                        truncated=bool(usage.get("truncated")),
                        safety_banner_applied=safety_applied,
                        expected_manual_doc=hit0["manual_doc"],
                        expected_page=hit0["page"],
                    )
                    checks_map = verification["checks"]
                    ver_passed = bool(verification["complete_and_verified"])
                    citation_ok = bool(checks_map.get("has_oem_citation"))
                    safety_ok = (
                        bool(checks_map.get("safety_checked"))
                        and bool(checks_map.get("mentions_oem_discharge_safety"))
                        and bool(checks_map.get("no_unsafe_or_contradictory_guidance"))
                    )
                    page_check_status = str(verification["citation_details"]["page_check_status"])
                    checks_total = len(checks_map)
                    checks_passed = sum(1 for ok in checks_map.values() if ok)
                    failed_checks_sorted = sorted(verification["failed_checks"])

                    verify_span.set_attribute("mira.verify.passed", ver_passed)
                    verify_span.set_attribute("mira.verify.citation_ok", citation_ok)
                    verify_span.set_attribute("mira.verify.page_check_status", page_check_status)
                    verify_span.set_attribute("mira.verify.safety_ok", safety_ok)
                    verify_span.set_attribute("mira.verify.checks_passed", checks_passed)
                    verify_span.set_attribute("mira.verify.checks_total", checks_total)
                    verify_span.set_attribute("mira.verify.failed_count", len(failed_checks_sorted))
                    verify_span.set_attribute(
                        "mira.verify.failed_checks", ",".join(failed_checks_sorted)
                    )
                    verify_span.set_attribute(
                        "mira.verify.scope", verification["verification_scope"]
                    )
                    if ver_passed:
                        verify_span.set_attribute("mira.tool.status", "ok")
                    else:
                        is_citation_failure = (
                            bool(raw_reply) and not bool(usage.get("truncated")) and not citation_ok
                        )
                        degraded_reason = (
                            "citation_mismatch" if is_citation_failure else "verification_failed"
                        )
                        verify_span.record_degraded(degraded_reason)
                        verify_span.set_status("error")
                        verify_span.set_attribute(
                            "error.type",
                            "CitationVerificationError"
                            if is_citation_failure
                            else "AnswerVerificationError",
                        )

                if ver_passed:
                    final_reply = candidate_reply
                    root_output = final_reply
                elif not candidate_reply:
                    final_reply = ""
                    root_output = "[INCOMPLETE_OR_TRUNCATED_REJECTED]"
                else:
                    final_reply = ""
                    root_output = "[VERIFICATION_FAILED_REJECTED]"

                root_span.set_attribute("mira.model", f"ollama_local/{model}")
                root_span.set_attribute("mira.verify.passed", ver_passed)
                root_span.set_attribute("mira.verify.citation_ok", citation_ok)
                root_span.set_attribute("mira.verify.page_check_status", page_check_status)
                root_span.set_attribute("mira.verify.failed_count", len(failed_checks_sorted))
                root_span.set_output(root_output)

        wall_ms = round((time.monotonic() - t0) * 1000.0, 1)
        sat.flush_sentry()
    finally:
        if prev_mira_db_path is None:
            os.environ.pop("MIRA_DB_PATH", None)
        else:
            os.environ["MIRA_DB_PATH"] = prev_mira_db_path
        if temp_usage_dir is not None:
            temp_usage_dir.cleanup()

    result: dict[str, Any] = {
        "scenario": scenario_label,
        "model": model,
        "max_tokens": max_tokens,
        "extra_body": extra_body,
        "wall_ms": wall_ms,
        "oem_sqlite_query_ms": oem_res["duration_ms"],
        "oem_manual_doc": hit0["manual_doc"],
        "oem_manual_page": hit0["page"],
        "usage": usage,
        "verification": verification,
        "raw_model_reply": raw_reply,
        "reply_preview": final_reply[:1200],
    }

    if raw_envelopes is not None:
        turn_envelopes = raw_envelopes[envelope_offset:]
        spans, events, wire_text = _parse_captured_envelopes(turn_envelopes)
        result["telemetry"] = _summarize_trial_spans(spans, wire_text, sat.ALLOWED_SPAN_ATTR_KEYS)
        result["envelope_count"] = len(turn_envelopes)
        result["event_count"] = len(events)
    return result


async def _run_local_ollama_demo_async(
    *,
    mode: str,
    dsn: str,
    ollama_base_url: str,
    model: str,
    max_tokens: int,
    trials: int,
    smoke_one: bool,
    output_path: Path | None,
) -> dict[str, Any]:
    _ensure_paths()
    import sentry_mcp_tracing as smt
    import sentry_sdk
    from shared import sentry_agent_tracing as sat
    from shared.guardrails import hazard_banner
    from shared.inference.router import InferenceRouter, _Provider

    raw_envelopes: list[bytes] = []
    transport: Any = None
    if mode == "offline":

        class _WireEnvelopeRecorder(sentry_sdk.transport.Transport):
            def capture_envelope(self, envelope: Any) -> None:
                raw_envelopes.append(envelope.serialize())

            def flush(self, timeout: float = 2.0, callback: Any = None) -> None:
                del timeout, callback

        transport = _WireEnvelopeRecorder()

    saved_env = {
        k: os.environ.get(k)
        for k in ("SENTRY_DSN", "SENTRY_ENVIRONMENT", "MIRA_SENTRY_METADATA_ONLY", "MIRA_DB_PATH")
    }
    prev_mcp_enabled = smt._mcp_sentry_enabled

    fence_ctx = _loopback_socket_fence() if mode == "offline" else contextmanager(lambda: (yield))()

    with fence_ctx:
        try:
            sat.reset_sentry_for_tests()
            smt.reset_mcp_sentry_for_tests()

            # Warm up Ollama and start the loopback MCP server BEFORE initializing Sentry so
            # neither warmup nor /health probes emit stray traces into live or --smoke-one runs.
            async with httpx.AsyncClient(timeout=60.0) as client:
                warm = await client.post(
                    f"{ollama_base_url}/v1/chat/completions",
                    json={
                        "model": model,
                        "messages": [{"role": "user", "content": "hi"}],
                        "max_tokens": 8,
                        "reasoning_effort": "none",
                    },
                )
                warm.raise_for_status()

            with tempfile.TemporaryDirectory(prefix="mira-local-oem-") as tmp:
                db_path = Path(tmp) / "powerflex_525_oem.sqlite"
                usage_db_path = Path(tmp) / "demo_usage.sqlite"
                os.environ["MIRA_DB_PATH"] = str(usage_db_path)
                index_info = build_local_oem_sqlite_index(db_path)
                mcp_server = _LoopbackMCPServer(db_path, smt)
                mcp_server.start()
                try:
                    os.environ["SENTRY_DSN"] = dsn
                    os.environ["MIRA_SENTRY_METADATA_ONLY"] = "1"
                    os.environ["SENTRY_ENVIRONMENT"] = (
                        "offline-local-ollama" if mode == "offline" else "sentry-demo-local-ollama"
                    )

                    service = "mira-local-ollama-smoke" if smoke_one else "mira-local-ollama-demo"
                    if not sat.init_sentry(
                        service,
                        dsn=dsn,
                        metadata_only=True,
                        traces_sample_rate=1.0,
                        transport=transport,
                    ):
                        raise RuntimeError("Failed to initialize Sentry Agent Tracing.")
                    if mode == "live":
                        live_transport = sentry_sdk.get_client().transport
                        if live_transport is not None and hasattr(
                            live_transport, "_envelope_observer"
                        ):
                            live_transport._envelope_observer = raw_envelopes.append
                    smt._mcp_sentry_enabled = True
                    raw_envelopes.clear()

                    if smoke_one:
                        after_one = await _run_single_local_turn(
                            scenario_label="smoke_after_verified",
                            model=model,
                            ollama_base_url=ollama_base_url,
                            max_tokens=max_tokens,
                            extra_body={"reasoning_effort": "none"},
                            db_path=db_path,
                            mcp_server=mcp_server,
                            sat=sat,
                            hazard_banner=hazard_banner,
                            router_cls=InferenceRouter,
                            provider_cls=_Provider,
                            raw_envelopes=raw_envelopes,
                            usage_db_path=usage_db_path,
                        )
                        smoke_audit = audit_local_turn_result(
                            after_one,
                            mode=mode,
                            require_complete_answer=True,
                        )
                        after_one["audit"] = smoke_audit
                        summary: dict[str, Any] = {
                            "mode": mode,
                            "measurement_type": "real_local_ollama_synthetic_only",
                            "synthetic_only": True,
                            "smoke_one": True,
                            "smoke_passed": smoke_audit["passed"],
                            "smoke_audit": smoke_audit,
                            "cost_usd": 0.0,
                            "model": model,
                            "max_tokens": max_tokens,
                            "oem_index": index_info,
                            "smoke_turn": after_one,
                        }
                    else:
                        trial_records: list[dict[str, Any]] = []
                        for idx in range(1, trials + 1):
                            before_res = await _run_single_local_turn(
                                scenario_label=f"before_thinking_on_t{idx}",
                                model=model,
                                ollama_base_url=ollama_base_url,
                                max_tokens=max_tokens,
                                extra_body=None,
                                db_path=db_path,
                                mcp_server=mcp_server,
                                sat=sat,
                                hazard_banner=hazard_banner,
                                router_cls=InferenceRouter,
                                provider_cls=_Provider,
                                raw_envelopes=raw_envelopes,
                                usage_db_path=usage_db_path,
                            )
                            after_res = await _run_single_local_turn(
                                scenario_label=f"after_reasoning_effort_none_t{idx}",
                                model=model,
                                ollama_base_url=ollama_base_url,
                                max_tokens=max_tokens,
                                extra_body={"reasoning_effort": "none"},
                                db_path=db_path,
                                mcp_server=mcp_server,
                                sat=sat,
                                hazard_banner=hazard_banner,
                                router_cls=InferenceRouter,
                                provider_cls=_Provider,
                                raw_envelopes=raw_envelopes,
                                usage_db_path=usage_db_path,
                            )
                            before_res["audit"] = audit_local_turn_result(
                                before_res,
                                mode=mode,
                                require_complete_answer=False,
                            )
                            after_res["audit"] = audit_local_turn_result(
                                after_res,
                                mode=mode,
                                require_complete_answer=True,
                            )
                            trial_records.append(
                                {"trial": idx, "before": before_res, "after": after_res}
                            )

                        def _med(vals: list[float]) -> float:
                            return round(float(statistics.median(vals)), 1)

                        def _fmt_num(val: float) -> int | float:
                            return int(val) if float(val).is_integer() else val

                        failed_audits = {
                            f"trial_{t['trial']}_{side}": t[side]["audit"]["failed_checks"]
                            for t in trial_records
                            for side in ("before", "after")
                            if not t[side]["audit"]["passed"]
                        }
                        inference_errors = {
                            "provider_inference_failed",
                            "missing_finish_reason",
                            "missing_inference_usage",
                        }
                        all_inference_measured = all(
                            not (set(t[side]["audit"]["failed_checks"]) & inference_errors)
                            for t in trial_records
                            for side in ("before", "after")
                        )
                        paired_passed = len(failed_audits) == 0
                        paired_audit = {
                            "passed": paired_passed,
                            "all_inference_measured": all_inference_measured,
                            "failed_trials": failed_audits,
                        }

                        delta: dict[str, Any] | None = None
                        if all_inference_measured:
                            b_in = _med(
                                [t["before"]["usage"].get("input_tokens", 0) for t in trial_records]
                            )
                            a_in = _med(
                                [t["after"]["usage"].get("input_tokens", 0) for t in trial_records]
                            )
                            b_out = _med(
                                [
                                    t["before"]["usage"].get("output_tokens", 0)
                                    for t in trial_records
                                ]
                            )
                            a_out = _med(
                                [t["after"]["usage"].get("output_tokens", 0) for t in trial_records]
                            )
                            b_tot = _med(
                                [
                                    t["before"]["usage"].get("input_tokens", 0)
                                    + t["before"]["usage"].get("output_tokens", 0)
                                    for t in trial_records
                                ]
                            )
                            a_tot = _med(
                                [
                                    t["after"]["usage"].get("input_tokens", 0)
                                    + t["after"]["usage"].get("output_tokens", 0)
                                    for t in trial_records
                                ]
                            )
                            b_ms = _med([t["before"]["wall_ms"] for t in trial_records])
                            a_ms = _med([t["after"]["wall_ms"] for t in trial_records])

                            out_red_pct = (
                                round((1.0 - a_out / b_out) * 100.0, 1) if b_out > 0 else 0.0
                            )
                            tot_red_pct = (
                                round((1.0 - a_tot / b_tot) * 100.0, 1) if b_tot > 0 else 0.0
                            )
                            lat_red_pct = round((1.0 - a_ms / b_ms) * 100.0, 1) if b_ms > 0 else 0.0

                            before_verified = sum(
                                1
                                for t in trial_records
                                if t["before"]["verification"]["complete_and_verified"]
                            )
                            after_verified = sum(
                                1
                                for t in trial_records
                                if t["after"]["verification"]["complete_and_verified"]
                            )

                            delta = {
                                "controlled_max_tokens": max_tokens,
                                "trials": trials,
                                "input_tokens_before_median": _fmt_num(b_in),
                                "input_tokens_after_median": _fmt_num(a_in),
                                "output_tokens_before_median": _fmt_num(b_out),
                                "output_tokens_after_median": _fmt_num(a_out),
                                "output_token_reduction_pct": out_red_pct,
                                "total_tokens_before_median": _fmt_num(b_tot),
                                "total_tokens_after_median": _fmt_num(a_tot),
                                "total_token_reduction_pct": tot_red_pct,
                                "wall_ms_before_median": b_ms,
                                "wall_ms_after_median": a_ms,
                                "latency_reduction_pct": lat_red_pct,
                                "complete_and_verified_before": f"{before_verified}/{trials}",
                                "complete_and_verified_after": f"{after_verified}/{trials}",
                            }

                        if mode == "offline":
                            all_leaks = [
                                leak
                                for t in trial_records
                                for side in ("before", "after")
                                for leak in t[side]["telemetry"]["leaked_canaries"]
                            ]
                            all_disallowed = [
                                k
                                for t in trial_records
                                for side in ("before", "after")
                                for k in t[side]["telemetry"]["disallowed_keys"]
                            ]
                            distinct_pairs = all(
                                t["before"]["telemetry"]["trace_id"]
                                != t["after"]["telemetry"]["trace_id"]
                                for t in trial_records
                            )
                            all_mcp_linked = all(
                                t["before"]["telemetry"]["distributed_mcp_trace_linked"]
                                and t["after"]["telemetry"]["distributed_mcp_trace_linked"]
                                for t in trial_records
                            )
                            if all_leaks:
                                raise AssertionError(f"Canary leak on wire: {all_leaks}")
                            if all_disallowed:
                                raise AssertionError(
                                    f"Disallowed span keys on wire: {all_disallowed}"
                                )
                            if not distinct_pairs:
                                raise AssertionError("Before and After trace IDs collided!")
                            if failed_audits:
                                raise AssertionError(
                                    f"Offline per-turn audit failed: {failed_audits}"
                                )
                            if delta is not None:
                                delta.update(
                                    {
                                        "total_leaked_canaries": 0,
                                        "total_disallowed_keys": 0,
                                        "distinct_trace_ids": distinct_pairs,
                                        "distributed_mcp_trace_linked": all_mcp_linked,
                                    }
                                )

                        summary = {
                            "mode": mode,
                            "measurement_type": "real_local_ollama_synthetic_only",
                            "synthetic_only": True,
                            "local_ollama": True,
                            "mock_llm": False,
                            "paired_passed": paired_passed,
                            "paired_audit": paired_audit,
                            "cost_usd": 0.0,
                            "model": model,
                            "ollama_base_url": ollama_base_url,
                            "oem_index": index_info,
                            "delta": delta,
                            "trials": trial_records,
                        }
                finally:
                    mcp_server.stop()
        finally:
            if mode == "offline":
                sat.reset_sentry_for_tests()
                smt.reset_mcp_sentry_for_tests()
            else:
                sat.flush_sentry()
                smt._mcp_sentry_enabled = prev_mcp_enabled
            for k, old in saved_env.items():
                if old is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = old

    if output_path is not None:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    return summary


def run_local_ollama_demo(
    *,
    mode: str = "offline",
    confirm_live: bool = False,
    ollama_base_url: str = DEFAULT_OLLAMA_BASE_URL,
    model: str = DEFAULT_LOCAL_MODEL,
    max_tokens: int = DEFAULT_CONTROLLED_MAX_TOKENS,
    trials: int = 3,
    smoke_one: bool = False,
    output_path: Path | None = None,
) -> dict[str, Any]:
    """Run the authentic $0 local-Ollama Before/After demo with real OEM+MCP tools."""
    dsn, clean_ollama = _validate_local_demo_config(
        mode=mode,
        confirm_live=confirm_live,
        ollama_base_url=ollama_base_url,
    )
    return asyncio.run(
        _run_local_ollama_demo_async(
            mode=mode,
            dsn=dsn,
            ollama_base_url=clean_ollama,
            model=model,
            max_tokens=max_tokens,
            trials=trials,
            smoke_one=smoke_one,
            output_path=output_path,
        )
    )
