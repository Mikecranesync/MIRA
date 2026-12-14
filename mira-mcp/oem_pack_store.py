"""Read-only ALLDATA OEM pack lookup and cross-vendor Rosetta Stone engine for mira-mcp.

Strictly read-only (SQLite ``?mode=ro``), deterministic (zero LLM tokens), and
gated by ``mira_safety_guard.evaluate`` before any database access.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import sqlite3
import sys
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

ADVISORY = (
    "Confirm the exact equipment model and manual revision before acting. "
    "Follow your site lockout/tagout (LOTO) and zero-energy verification procedure."
)

EXTERNAL_ADVISORY = (
    "Structured technical facts extracted from public OEM documentation for "
    "interoperability; FactoryLM is not affiliated with or endorsed by the OEM. "
    "Confirm the exact equipment model and manual revision before acting, and "
    "follow your site lockout/tagout (LOTO) and zero-energy verification procedure."
)


def _is_external_projection() -> bool:
    """Return True when running under MIRA_MCP_PROFILE=external_readonly."""
    from mcp_profile import active_profile

    return active_profile() == "external_readonly"


_COMMON_WORDS = frozenset(
    {
        "a",
        "an",
        "and",
        "at",
        "can",
        "code",
        "does",
        "drive",
        "fault",
        "for",
        "get",
        "how",
        "i",
        "in",
        "is",
        "it",
        "lookup",
        "mean",
        "meaning",
        "my",
        "of",
        "on",
        "parameter",
        "please",
        "show",
        "spec",
        "the",
        "to",
        "what",
        "with",
    }
)

_TOKEN_RE = re.compile(r"[A-Za-z0-9]+")
# Explicit OEM code patterns used to prevent Pass 5 OR-fallback from fabricating hits
# when the caller asks for a specific nonexistent fault or parameter code.
_RE_DOTTED_PARAM_CODE = re.compile(r"^[A-Za-z]{1,2}\d{1,3}\.\d{1,3}$")
_RE_EXPLICIT_OEM_CODE = re.compile(
    r"\b("
    r"[A-Za-z]{1,2}\d{1,3}\.\d{1,3}"
    r"|[prPR]\d{4}(?:\.\d{1,2})?"
    r"|[FAfa]\d{3,5}"
    r"|(?:Uv|oPL|oL|oH|oPE|CPF|EF|UL|LL|UT|OT|Ce|cF)\d{1,3}"
    r")\b"
)
_RE_EXPLICIT_ERROR_NUM = re.compile(
    r"\b(?:error|fault|alarm)\s+(?:code\s+(\d{1,5})|(\d{2,5}))\b", re.I
)
_SHA_CACHE: dict[tuple[str, int, int], str] = {}

# Canonical manufacturer synonym groups so OEM aliases never cause false not_found misses.
_MANUFACTURER_ALIAS_GROUPS: tuple[tuple[str, ...], ...] = (
    ("allen-bradley", "allen bradley", "rockwell", "rockwell automation", "ab"),
    ("automationdirect", "automation direct", "durapulse", "adc"),
    ("schneider electric", "schneider", "telemecanique", "square d", "altivar"),
    ("siemens", "sinamics", "simatic"),
    ("magnetek", "columbus mckinnon", "cmco"),
    ("yaskawa",),
    ("omron",),
    ("abb", "baldor", "asea brown boveri"),
    ("emerson", "ge fanuc", "ge intelligent platforms", "pacsystems"),
    ("wago",),
    ("interroll",),
    ("danfoss", "vacon"),
    ("eaton", "cutler-hammer", "cutler hammer", "moeller"),
    ("smc",),
    ("skf",),
    ("demag", "konecranes"),
    ("fuji electric", "fuji"),
    ("mitsubishi", "mitsubishi electric"),
)

_SERIES_FILLER_TOKENS = frozenset(
    {
        "ac",
        "analog",
        "automation",
        "brand",
        "component",
        "control",
        "controller",
        "converter",
        "crane",
        "dc",
        "drive",
        "drives",
        "durapulse",
        "electric",
        "family",
        "full",
        "guide",
        "handbook",
        "industrial",
        "instructions",
        "interface",
        "inverter",
        "list",
        "machine",
        "machinery",
        "manual",
        "micro",
        "model",
        "motor",
        "operating",
        "panel",
        "plc",
        "programming",
        "reference",
        "series",
        "soft",
        "softstarter",
        "starter",
        "system",
        "unit",
        "user",
        "vfd",
    }
)

_MFG_NAME_TOKENS = frozenset(
    tok for grp in _MANUFACTURER_ALIAS_GROUPS for alias in grp for tok in _TOKEN_RE.findall(alias)
)
_PRODUCT_FAMILY_MFG_TOKENS = frozenset({"altivar", "sinamics", "simatic", "pacsystems"})
_RE_ALTIVAR_SERIES = re.compile(
    r"\baltivar(?:[\s_-]+(?:machine|process|lift|easy|solar|plus))?[\s_-]*(?:atv[\s_-]*)?(\d{2,4}[a-z0-9]*)\b",
    re.I,
)
_RE_ATV_SPACED = re.compile(r"\batv[\s_-]+(\d{2,4}[a-z0-9]*)\b", re.I)
_RE_ATV_CANONICAL = re.compile(r"^atv(\d{2,4}[a-z]?)$", re.I)


def _normalize_model_aliases(text: str) -> str:
    """Canonicalize commercial model spellings (e.g. 'Altivar 320' -> 'atv320', 'Altivar 340' -> 'atv340')."""
    norm = _RE_ALTIVAR_SERIES.sub(r"atv\1", text or "")
    norm = _RE_ATV_SPACED.sub(r"atv\1", norm)
    return norm


# Clean-room structured fact extractors (strictly non-copyrightable numeric/enum metadata, zero prose).
_RE_DEFAULT = re.compile(
    r"(?:factory\s+)?(?:default|factory\s+setting|preset)\s*[:=]?\s*"
    r"([A-Za-z0-9.\-+/%°]+(?:\s*(?:sec(?:onds?)?|s|ms|min|hz|khz|a|arms|v|vdc|vac|ma|%|in|°c|c|bar|psi|rpm))?)",
    re.I,
)
_RE_RANGE = re.compile(
    r"(?:setting\s+|allowable\s+)?range\s*[:=]?\s*"
    r"([0-9.\-+]+\s*(?:to|–|-|\.\.\.)\s*[0-9.\-+]+(?:\s*(?:sec(?:onds?)?|s|ms|hz|khz|a|arms|v|%|in|°c|c|bar|psi|rpm))?)",
    re.I,
)
_RE_WAIT = re.compile(
    r"(?:wait|delay|reset\s+in|after)\s+([0-9]+(?:[.\-–][0-9]+)?\s*(?:sec(?:onds?)?|s|min(?:utes?)?|ms))",
    re.I,
)
_RE_THRESHOLD = re.compile(
    r"(\d+(?:\.\d+)?\s*%\s*(?:of\s+)?(?:rated\s+current|tfr|hsp|in|nominal|per\s*°?c)?|"
    r"\d+(?:\.\d+)?\s*°?c\b|\d+(?:\.\d+)?\s*(?:vdc|vac|arms|khz|hz|ma|psig|bar)\b)",
    re.I,
)
_RE_PARAM_REFS = re.compile(r"\b([PpRrBbLlAaFf]\d{2,5}(?:\.\d{1,2})?|[A-Z]{2,4}\d?)\b")
_RE_SUBCODE = re.compile(r"\b(?:r0949|fault\s+value|arg(?:ument)?)\s*[:=]?\s*(\d{1,5})\b", re.I)


def _manufacturer_aliases(manufacturer: str) -> list[str]:
    norm = " ".join(_TOKEN_RE.findall((manufacturer or "").lower()))
    if not norm:
        return []
    for grp in _MANUFACTURER_ALIAS_GROUPS:
        norm_grp = [" ".join(_TOKEN_RE.findall(a.lower())) for a in grp]
        if norm in norm_grp or (
            len(norm) >= 3 and any(norm in g or g in norm for g in norm_grp if len(g) >= 3)
        ):
            return list(dict.fromkeys(norm_grp))
    return [norm]


def _series_match_tokens(model_text: str) -> list[str]:
    """Extract distinctive model/series tokens, expanding hyphenated/suffixed/range variants."""
    raw = _normalize_model_aliases((model_text or "").lower())
    # Strip parenthetical/range bounds (e.g. 'PST(B)30...1050' -> 'pst', 'ACS580-01/04' -> 'acs580')
    raw = re.sub(r"\([^)]{1,4}\)\s*\d+\s*(?:\.\.\.|-|–|to)\s*\d+", " ", raw)
    raw = re.sub(r"\b(\d{1,4})\s*(?:\.\.\.|–)\s*(\d{2,5})\b", " ", raw)
    # Strip short slash variant suffixes after a product family name (e.g. 'MultiControl AI/BI' -> 'multicontrol')
    raw = re.sub(r"\b([a-z][a-z0-9]{3,})\s+[a-z0-9]{1,2}/[a-z0-9]{1,2}\b", r"\1", raw)
    raw_tokens = _TOKEN_RE.findall(raw)
    out: list[str] = []
    for tok in raw_tokens:
        if tok in _SERIES_FILLER_TOKENS or tok in _MFG_NAME_TOKENS:
            continue
        # Normalize family/variant suffixes: CU240E-2 -> cu240, PST300/PSTB -> pst,
        # GS20X -> gs20, ATV320U07M2C -> atv320
        m_cu = re.match(r"^(cu\d{3})[a-z]?$", tok)
        m_gs = re.match(r"^(gs\d{2})x$", tok)
        m_atv = re.match(r"^(atv\d{3})[a-z0-9]{2,}$", tok)
        if m_cu:
            tok = m_cu.group(1)
        elif m_gs:
            tok = m_gs.group(1)
        elif m_atv:
            tok = m_atv.group(1)
        elif re.match(r"^pstb?\d{2,4}$", tok) or tok == "pstb":
            tok = "pst"
        elif tok in {"2", "1"} and out and out[-1].startswith("cu"):
            continue
        if len(tok) == 1 and not tok.isdigit():
            continue
        if tok not in out:
            out.append(tok)
    if out and all(t.isdigit() for t in out):
        # Preserve product-family tokens when remaining tokens are purely numeric so we
        # never reduce a family+number model name to an unanchored bare number.
        family_toks = [t for t in raw_tokens if t in _PRODUCT_FAMILY_MFG_TOKENS and t not in out]
        if family_toks:
            out = family_toks + out
    if not out:
        # Fall back to non-filler tokens (e.g. if user passed "Altivar" or "SINAMICS")
        out = [t for t in raw_tokens if t not in _SERIES_FILLER_TOKENS]
    return out[:6]


def _build_series_sql_clause(col_expr: str, model_text: str) -> tuple[str, list[str]]:
    """Return a normalized whole-token AND SQL predicate preventing GS2->GS20 / GS1->GS10 bleed."""
    stripped = (model_text or "").strip()
    if not stripped:
        return "1 = 1", []
    tokens = _series_match_tokens(stripped)
    if not tokens:
        # Non-empty input containing only wildcards/punctuation (e.g. '%') must fail closed.
        esc = f"%{_escape_like(stripped.lower())}%"
        return f"lower({col_expr}) LIKE ? ESCAPE '\\'", [esc]
    # Normalize punctuation (-, _, +, /, (, ), ,, .) to spaces inside SQLite so
    # 'Altivar-ATV320' matches ' atv320 ' while ' gs2 ' NEVER matches ' gs20 '!
    norm_col = (
        f"(' ' || replace(replace(replace(replace(replace(replace(replace(replace("
        f"lower({col_expr}), '-', ' '), '_', ' '), '+', ' '), '/', ' '), '(', ' '), ')', ' '), ',', ' '), '.', ' ') || ' ')"
    )
    preds: list[str] = []
    params: list[str] = []
    for tok in tokens:
        m_atv = _RE_ATV_CANONICAL.match(tok)
        if m_atv:
            num = _escape_like(m_atv.group(1))
            atv_tok = _escape_like(tok)
            alt_tok = _escape_like(f"altivar{m_atv.group(1)}")
            preds.append(
                f"({norm_col} LIKE ? ESCAPE '\\' OR {norm_col} LIKE ? ESCAPE '\\' "
                f"OR ({norm_col} LIKE '% altivar %' ESCAPE '\\' AND {norm_col} LIKE ? ESCAPE '\\'))"
            )
            params.extend([f"% {atv_tok} %", f"% {alt_tok} %", f"% {num} %"])
        else:
            escaped = _escape_like(tok)
            preds.append(f"{norm_col} LIKE ? ESCAPE '\\'")
            params.append(f"% {escaped} %")
    return "(" + " AND ".join(preds) + ")", params


def _build_mfg_sql_clause(manufacturer: str) -> tuple[str, list[str]]:
    stripped = (manufacturer or "").strip()
    if not stripped:
        return "1 = 1", []
    aliases = _manufacturer_aliases(stripped)
    if not aliases:
        esc = f"%{_escape_like(stripped.lower())}%"
        return (
            "(lower(i.manufacturer) LIKE ? ESCAPE '\\' OR lower(i.series) LIKE ? ESCAPE '\\')",
            [esc, esc],
        )
    norm_mfg = "replace(replace(lower(i.manufacturer), '-', ' '), '_', ' ')"
    norm_ser = "replace(replace(lower(i.series), '-', ' '), '_', ' ')"
    norm_doc = "replace(replace(lower(i.doc_id), '-', ' '), '_', ' ')"
    preds: list[str] = []
    params: list[str] = []
    for alias in aliases:
        esc = f"%{_escape_like(alias)}%"
        preds.append(
            f"({norm_mfg} LIKE ? ESCAPE '\\' OR {norm_ser} LIKE ? ESCAPE '\\' OR {norm_doc} LIKE ? ESCAPE '\\')"
        )
        params.extend([esc, esc, esc])
    return "(" + " OR ".join(preds) + ")", params


def _table_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    rows = conn.execute(f"PRAGMA table_info({table})").fetchall()
    return {str(r["name"]) for r in rows}


_FORBIDDEN_PROSE_FACT_KEYS = frozenset({"body", "excerpt", "verbatim_excerpt", "raw_text", "prose"})
_RE_HOST_PATH = re.compile(r"(?:/Users/|/private/tmp/|/tmp/|/content/drive/)")
_OR_FALLBACK_NOISE_WORDS = frozenset(
    {
        "about",
        "above",
        "after",
        "alarm",
        "alarms",
        "all",
        "are",
        "before",
        "behavior",
        "below",
        "between",
        "description",
        "details",
        "error",
        "errors",
        "explain",
        "find",
        "from",
        "give",
        "have",
        "info",
        "information",
        "issue",
        "issues",
        "list",
        "manual",
        "meanings",
        "normal",
        "problem",
        "problems",
        "procedure",
        "question",
        "tell",
        "that",
        "this",
        "troubleshoot",
        "troubleshooting",
        "warning",
        "warnings",
        "when",
        "where",
        "which",
        "why",
    }
)


def _sanitize_structured_facts(raw: Any) -> dict[str, Any]:
    """Strip any forbidden prose keys and enforce clean-room size caps on structured_facts."""
    parsed = raw
    if isinstance(raw, str):
        if not raw.strip():
            return {}
        try:
            parsed = json.loads(raw)
        except (json.JSONDecodeError, TypeError):
            return {}
    if not isinstance(parsed, dict):
        return {}
    clean: dict[str, Any] = {}
    for k, v in parsed.items():
        ks = str(k).strip()
        if not ks or ks.lower() in _FORBIDDEN_PROSE_FACT_KEYS or v in (None, "", [], {}):
            continue
        if isinstance(v, dict):
            sub = {
                str(sk).strip()[:32]: str(sv).strip()[:120]
                for sk, sv in list(v.items())[:16]
                if str(sk).strip()
                and str(sk).strip().lower() not in _FORBIDDEN_PROSE_FACT_KEYS
                and str(sv).strip()
                and not _RE_HOST_PATH.search(str(sv))
            }
            if sub:
                clean[ks] = sub
        elif isinstance(v, list):
            items = [
                str(x).strip()[:80]
                for x in v[:12]
                if str(x).strip() and not _RE_HOST_PATH.search(str(x))
            ]
            if items:
                clean[ks] = items
        elif isinstance(v, (int, float, bool)):
            clean[ks] = v
        elif isinstance(v, str):
            s = v.strip()
            if s and not _RE_HOST_PATH.search(s):
                clean[ks] = s[:120]
    return clean


def extract_clean_room_facts(
    *,
    kind: str,
    code: str,
    title: str,
    body: str,
    existing_json: str | None = None,
) -> dict[str, Any]:
    """Return strictly non-copyrightable structured numeric/code facts (zero verbatim prose)."""
    if existing_json:
        sanitized = _sanitize_structured_facts(existing_json)
        if sanitized:
            return sanitized

    src = f"{title or ''} ; {body or ''}"
    facts: dict[str, Any] = {}
    if kind:
        facts["item_kind"] = kind
    if code:
        facts["code"] = code

    m_def = _RE_DEFAULT.search(src)
    if m_def:
        facts["default_value"] = m_def.group(1).strip()
    m_rng = _RE_RANGE.search(src)
    if m_rng:
        facts["setting_range"] = m_rng.group(1).strip()
    m_wait = _RE_WAIT.search(src)
    if m_wait:
        facts["wait_or_delay"] = m_wait.group(1).strip()

    low = src.lower()
    if "manual reset" in low and ("auto" in low and "clear" in low or "auto-reset" in low):
        facts["reset_mode"] = "configurable_manual_or_auto"
    elif "manual reset" in low:
        facts["reset_mode"] = "manual"
    elif "auto-clear" in low or "auto clear" in low or "automatically cleared" in low:
        facts["reset_mode"] = "auto_clear"

    thresholds = []
    for tm in _RE_THRESHOLD.finditer(src):
        val = " ".join(tm.group(1).split())
        if val and val not in thresholds:
            thresholds.append(val)
        if len(thresholds) >= 6:
            break
    if thresholds:
        facts["numeric_values"] = thresholds

    subcodes = list(dict.fromkeys(m.group(1) for m in _RE_SUBCODE.finditer(src)))[:5]
    if subcodes:
        facts["subcodes"] = subcodes

    rel_codes = []
    code_up = (code or "").upper()
    for pm in _RE_PARAM_REFS.finditer(src):
        tok = pm.group(1)
        if tok.upper() == code_up or len(tok) < 2:
            continue
        if re.match(r"^[PpRrBbLlAaFf]\d{2,5}(?:\.\d{1,2})?$", tok) or re.match(
            r"^[A-Z]{2,4}\d?$", tok
        ):
            if tok not in rel_codes and tok not in {
                "THE",
                "AND",
                "FOR",
                "MAX",
                "MIN",
                "NOT",
                "OFF",
                "VAC",
                "VDC",
            }:
                rel_codes.append(tok)
        if len(rel_codes) >= 8:
            break
    if rel_codes:
        facts["related_codes"] = rel_codes

    return facts


def _load_safety_evaluator():
    """Import shared ``mira_safety_guard.evaluate`` from installed package or monorepo path."""
    try:
        from mira_safety_guard import evaluate

        return evaluate
    except ImportError:
        repo_pkg = (
            Path(__file__).resolve().parent.parent / "packages" / "mira-safety-guard" / "python"
        )
        if repo_pkg.is_dir() and str(repo_pkg) not in sys.path:
            sys.path.insert(0, str(repo_pkg))
        from mira_safety_guard import evaluate

        return evaluate


def screen_safety(text: str) -> dict[str, Any]:
    """Run deterministic OSHA 1910.147 / NFPA 70E / fuel-gas safety screening."""
    evaluate = _load_safety_evaluator()
    return dict(evaluate(text))


def resolve_pack_db_path(db_path: str | Path | None = None) -> Path | None:
    """Return the configured read-only OEM pack SQLite path if it exists."""
    raw = str(db_path) if db_path is not None else os.environ.get("MIRA_OEM_PACK_DB", "").strip()
    if raw:
        p = Path(raw)
        return p if p.is_file() else None
    repo_default = (
        Path(__file__).resolve().parent.parent
        / "mira-mobile"
        / "public"
        / "assets"
        / "databases"
        / "mira_offline_packs.db"
    )
    return repo_default if repo_default.is_file() else None


def _pack_sha256(path: Path) -> str:
    st = path.stat()
    key = (str(path.resolve()), st.st_size, st.st_mtime_ns)
    cached = _SHA_CACHE.get(key)
    if cached:
        return cached
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    digest = h.hexdigest()
    _SHA_CACHE[key] = digest
    return digest


def _open_readonly(path: Path) -> sqlite3.Connection:
    # Use Path.as_uri() so special characters like '#', '?', and '%' are percent-encoded
    # and cannot truncate the '?mode=ro' query string.
    conn = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _fts_columns(conn: sqlite3.Connection) -> list[str]:
    rows = conn.execute("PRAGMA table_info(pack_items_fts)").fetchall()
    return [str(r["name"]) for r in rows]


def _extract_explicit_error_nums(text: str) -> list[str]:
    """Return explicit numeric fault/error codes (e.g. 'Error 90', 'Error Code 4') from text."""
    seen: set[str] = set()
    out: list[str] = []
    for m in _RE_EXPLICIT_ERROR_NUM.finditer(text or ""):
        tok = (m.group(1) or m.group(2) or "").strip()
        if tok and tok not in seen:
            seen.add(tok)
            out.append(tok)
    return out


def _build_error_num_sql_clause(error_num: str) -> tuple[str, list[str]]:
    """Require i.code to match an explicit numeric error/fault code (e.g. '90', 'Error Code 4', 'F004')."""
    n_clean = error_num.strip()
    n_stripped = n_clean.lstrip("0") or "0"
    candidates: list[str] = []
    for base in dict.fromkeys([n_clean, n_stripped]):
        candidates.append(base)
        for prefix in ("f", "a", "e", "err"):
            candidates.append(f"{prefix}{base}")
            if len(base) < 4:
                for width in range(len(base) + 1, 5):
                    candidates.append(f"{prefix}{base.zfill(width)}")
    unique_candidates = list(dict.fromkeys(candidates))
    norm_code = (
        "(' ' || replace(replace(replace(lower(i.code), ',', ' '), '/', ' '), '-', ' ') || ' ')"
    )
    preds = [f"instr({norm_code}, ' ' || ? || ' ') > 0" for _ in unique_candidates]
    return "(" + " OR ".join(preds) + ")", unique_candidates


def _extract_explicit_codes(text: str) -> list[str]:
    """Return explicit OEM parameter/fault code tokens present in query text."""
    seen: set[str] = set()
    out: list[str] = []
    for m in _RE_EXPLICIT_OEM_CODE.finditer(text or ""):
        tok = m.group(1).strip()
        key = tok.lower()
        if key not in seen:
            seen.add(key)
            out.append(tok)
    for m in _RE_EXPLICIT_ERROR_NUM.finditer(text or ""):
        tok = (m.group(1) or m.group(2) or "").strip()
        key = tok.lower()
        if tok and key not in seen:
            seen.add(key)
            out.append(tok)
    return out


def _is_solely_explicit_code(query_text: str) -> bool:
    """Return True if query contains only explicit OEM code token(s) and punctuation."""
    stripped = (query_text or "").strip()
    if not stripped:
        return False
    codes = _extract_explicit_codes(stripped)
    if not codes:
        return False
    rem = _RE_EXPLICIT_OEM_CODE.sub(" ", stripped)
    rem = _RE_EXPLICIT_ERROR_NUM.sub(" ", rem)
    rem = re.sub(r"[^A-Za-z0-9]+", "", rem)
    return rem == ""


def _tokenize(text: str) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for tok in _TOKEN_RE.findall(_normalize_model_aliases((text or "").lower())):
        if tok in _COMMON_WORDS or tok in seen:
            continue
        seen.add(tok)
        out.append(tok)
        if len(out) >= 12:
            break
    return out


def _build_fts_expr(
    tokens: list[str],
    cols: list[str],
    *,
    include_body: bool = False,
    operator: str = "AND",
) -> str:
    base_cols = (
        "doc_id",
        "manufacturer",
        "series",
        "code",
        "title",
        "concepts",
        "structured_facts",
    )
    wanted_cols = (*base_cols, "body", "excerpt") if include_body else base_cols
    wanted = [c for c in wanted_cols if c in cols]
    prefix = f"{{{' '.join(wanted)}}}: " if wanted else ""
    joiner = " OR " if operator.upper() == "OR" else " AND "

    def _fts_term(tok: str) -> str:
        m_atv = _RE_ATV_CANONICAL.match(tok)
        if m_atv:
            num = m_atv.group(1)
            return f'("{tok}" OR "altivar{num}" OR ("altivar" AND "{num}"))'
        return f'"{tok}"'

    terms = joiner.join(_fts_term(t) for t in tokens)
    return f"{prefix}({terms})"


def _bm25_expr(cols: list[str]) -> str:
    weight_map = {
        "doc_id": "0",
        "manufacturer": "4",
        "series": "4",
        "code": "7",
        "title": "5",
        "body": "1",
        "excerpt": "1",
        "concepts": "3",
        "structured_facts": "2",
    }
    weights = [weight_map.get(c, "0") for c in cols]
    return f"bm25(pack_items_fts, {', '.join(weights)})" if weights else "bm25(pack_items_fts)"


def _format_hit(row: sqlite3.Row, *, external: bool = False) -> dict[str, Any]:
    row_keys = set(row.keys())
    existing_sf = row["structured_facts"] if "structured_facts" in row_keys else None
    facts = extract_clean_room_facts(
        kind=str(row["kind"] or ""),
        code=str(row["code"] or ""),
        title=str(row["title"] or ""),
        body=str(row["body"] or ""),
        existing_json=existing_sf,
    )
    hit: dict[str, Any] = {
        "doc_id": row["doc_id"],
        "manufacturer": row["manufacturer"] or "",
        "series": row["series"] or "",
        "kind": row["kind"],
        "code": row["code"] or "",
        "title": row["title"] or "",
        "pdf_page": row["pdf_page"] or None,
        "printed_page": row["printed_page"] or None,
        "provenance_tier": row["provenance_tier"] or "",
        "trust_tier": row["trust_tier"] or "",
        "structured_facts": facts,
    }
    if not external:
        # Body and excerpt both can include source prose. Keep them internal.
        hit["body"] = row["body"] or ""
        hit["verbatim_excerpt"] = row["excerpt"] or ""
    return hit


def _format_pair(row: sqlite3.Row, *, external: bool = False) -> dict[str, Any]:
    pair = dict(row)
    src_sf = pair.pop("source_structured_facts", None)
    tgt_sf = pair.pop("target_structured_facts", None)
    if src_sf:
        clean_src = _sanitize_structured_facts(src_sf)
        if clean_src:
            pair["source_facts"] = clean_src
    if tgt_sf:
        clean_tgt = _sanitize_structured_facts(tgt_sf)
        if clean_tgt:
            pair["target_facts"] = clean_tgt
    if external:
        pair.pop("source_excerpt", None)
        pair.pop("target_excerpt", None)
    return pair


def _search_kinds(
    *,
    query: str,
    kinds: tuple[str, ...],
    manufacturer: str = "",
    model: str = "",
    code: str = "",
    limit: int = 5,
    db_path: str | Path | None = None,
) -> dict[str, Any]:
    external = _is_external_projection()
    advisory = EXTERNAL_ADVISORY if external else ADVISORY

    combined = " ".join(part for part in (manufacturer, model, code, query) if part).strip()
    if not combined:
        return {"status": "not_found", "hits": [], "advisory": advisory}

    verdict = screen_safety(combined)
    if verdict["action"] == "BLOCK":
        return {
            "status": "safety_stop",
            "safety": verdict,
            "hits": [],
            "advisory": advisory,
        }

    safety_notice = verdict if verdict["action"] == "WARN" else None

    path = resolve_pack_db_path(db_path)
    if path is None:
        return {
            "status": "unavailable",
            "error": (
                "OEM pack database unavailable"
                if external
                else "OEM pack database not configured (set MIRA_OEM_PACK_DB)"
            ),
            "safety_notice": safety_notice,
            "hits": [],
            "advisory": advisory,
        }

    model_norm_tokens = _series_match_tokens(model) if model.strip() else []
    fts_model = " ".join(model_norm_tokens) if model_norm_tokens else model
    fts_combined = " ".join(part for part in (manufacturer, fts_model, code, query) if part).strip()
    tokens = _tokenize(fts_combined)
    if not tokens:
        return {
            "status": "not_found",
            "pack_sha256": _pack_sha256(path),
            "safety_notice": safety_notice,
            "hits": [],
            "advisory": advisory,
        }

    bounded_limit = max(1, min(int(limit), 20))
    q_stripped = (query or "").strip()
    code_norm = code.strip().lower()
    # If caller searches lookup_oem_spec with ONLY a dotted parameter code (e.g. 'P9.99',
    # 'P99.99', 'P88.42', 'A99.99'), bind it as an exact code constraint so unrelated rows
    # mentioning that sentinel in prose/title cannot masquerade as the parameter itself.
    if not code_norm and "parameter" in kinds and _RE_DOTTED_PARAM_CODE.fullmatch(q_stripped):
        code_norm = q_stripped.lower()
    explicit_query_codes = _extract_explicit_codes(query)
    explicit_error_nums = _extract_explicit_error_nums(query)
    err_num_sql, err_num_params = (
        _build_error_num_sql_clause(explicit_error_nums[0])
        if (not code_norm and "fault" in kinds and len(explicit_error_nums) == 1)
        else ("1 = 1", [])
    )
    exact_boost_codes = list(
        dict.fromkeys(
            [c.lower() for c in explicit_query_codes] + ([code_norm] if code_norm else [])
        )
    )
    mfg_sql, mfg_params = _build_mfg_sql_clause(manufacturer)
    model_sql, model_params = _build_series_sql_clause("i.series || ' ' || i.doc_id", model)
    manifest_model_sql, manifest_model_params = (
        _build_series_sql_clause("m.series", model) if model.strip() else ("0 = 1", [])
    )

    try:
        conn = _open_readonly(path)
    except sqlite3.Error as exc:
        logger.warning("OEM pack database unreadable: %s", exc)
        return {
            "status": "unavailable",
            "error": (
                "OEM pack database unreadable"
                if external
                else f"OEM pack database unreadable: {exc}"
            ),
            "safety_notice": safety_notice,
            "hits": [],
            "advisory": advisory,
        }
    try:
        cols = _fts_columns(conn)
        item_cols = _table_columns(conn, "pack_items")
        has_sf = "structured_facts" in item_cols
        sf_select = ", i.structured_facts" if has_sf else ""
        bm25_sql = _bm25_expr(cols)
        kind_placeholders = ", ".join("?" for _ in kinds)
        exact_code_boost_sql = ""
        exact_code_boost_params: list[str] = []
        if exact_boost_codes:
            ec_placeholders = ", ".join("?" for _ in exact_boost_codes)
            exact_code_boost_sql = (
                f" - CASE WHEN lower(trim(i.code)) IN ({ec_placeholders}) THEN 10.0 ELSE 0.0 END"
            )
            exact_code_boost_params = exact_boost_codes
        # Modest ranking tie-breaker favoring rows with substantive clean-room structured_facts
        # (concrete defaults/ranges/enums/r0949/triggers/offsets), exact code matches, and exact
        # manifest series match over empty-facts application-preset or alias rows.
        if has_sf:
            sf_rich_cond = (
                "(i.structured_facts LIKE '%\"default_value\"%' "
                "OR i.structured_facts LIKE '%\"setting_range\"%' "
                "OR i.structured_facts LIKE '%\"enum_values\"%' "
                "OR i.structured_facts LIKE '%\"fault_values_r0949\"%' "
                "OR i.structured_facts LIKE '%\"trigger_tags\"%' "
                "OR i.structured_facts LIKE '%\"param_conditions\"%' "
                "OR i.structured_facts LIKE '%\"module_offset_formula\"%' "
                "OR i.structured_facts LIKE '%\"affected_component\"%' "
                "OR i.structured_facts LIKE '%\"derating_rule\"%' "
                "OR i.structured_facts LIKE '%\"formula\"%' "
                "OR i.structured_facts LIKE '%\"value\"%')"
            )
            sf_concrete_def_cond = (
                "(i.structured_facts LIKE '%\"default_value\"%' "
                'AND lower(i.structured_facts) NOT LIKE \'%"default_value": "model dependent"%\')'
            )
            sf_nonempty_cond = (
                "(nullif(trim(coalesce(i.structured_facts, '')), '') IS NOT NULL "
                "AND trim(i.structured_facts) != '{}')"
            )
            fts_rank_expr = (
                f"({bm25_sql}"
                f"{exact_code_boost_sql}"
                f" - CASE WHEN {manifest_model_sql} THEN 1.5 ELSE 0.0 END"
                f" - CASE WHEN {sf_rich_cond} THEN 4.0 WHEN {sf_nonempty_cond} THEN 1.0 ELSE 0.0 END"
                f" - CASE WHEN {sf_concrete_def_cond} THEN 1.5 ELSE 0.0 END)"
            )
            exact_rich_order = (
                f"CASE WHEN {manifest_model_sql} THEN 0 ELSE 1 END, "
                f"CASE WHEN {sf_concrete_def_cond} THEN 0 WHEN {sf_rich_cond} THEN 1 "
                f"WHEN {sf_nonempty_cond} THEN 2 ELSE 3 END, "
            )
        else:
            fts_rank_expr = (
                f"({bm25_sql}"
                f"{exact_code_boost_sql}"
                f" - CASE WHEN {manifest_model_sql} THEN 1.5 ELSE 0.0 END)"
            )
            exact_rich_order = f"CASE WHEN {manifest_model_sql} THEN 0 ELSE 1 END, "

        sql = f"""
            SELECT i.doc_id, i.manufacturer, i.series, i.kind, i.code, i.title,
                   i.body, i.pdf_page, i.printed_page, i.excerpt,
                   i.provenance_tier, m.trust_tier{sf_select}
            FROM pack_items_fts
            JOIN pack_items AS i ON i.id = pack_items_fts.rowid
            JOIN pack_manifests AS m ON m.doc_id = i.doc_id
            WHERE pack_items_fts MATCH ?
              AND i.kind IN ({kind_placeholders})
              AND (? = '' OR instr(' ' || replace(replace(lower(i.code), ',', ' '), '/', ' ') || ' ', ' ' || ? || ' ') > 0)
              AND {err_num_sql}
              AND {mfg_sql}
              AND {model_sql}
            ORDER BY
              CASE WHEN i.provenance_tier = 'manual_cited' AND
                (nullif(trim(i.printed_page), '') IS NOT NULL
                 OR nullif(trim(i.pdf_page), '') IS NOT NULL)
                THEN 0 ELSE 1 END,
              {fts_rank_expr}, i.id
            LIMIT ?
        """

        def _run_fts(
            *,
            include_body: bool,
            fts_tokens: list[str] | None = None,
            operator: str = "AND",
        ) -> list[sqlite3.Row]:
            toks = fts_tokens if fts_tokens is not None else tokens
            if not toks:
                return []
            fts_expr = _build_fts_expr(toks, cols, include_body=include_body, operator=operator)
            params: list[Any] = [
                fts_expr,
                *kinds,
                code_norm,
                code_norm,
                *err_num_params,
                *mfg_params,
                *model_params,
                *exact_code_boost_params,
                *manifest_model_params,
                bounded_limit,
            ]
            return conn.execute(sql, params).fetchall()

        # Pass 1: Precision FTS5 on metadata + code + title + Rosetta concepts + clean-room structured_facts
        rows = _run_fts(include_body=False)
        # Pass 2: Full-row FTS5 (no-op on clean-room external DBs where body & excerpt are empty on disk)
        if not rows:
            rows = _run_fts(include_body=True)
        # Pass 3: Exact code + strict manufacturer/model token lookup (prevents noisy query words
        # or marketing aliases like 'DURApulse GS20' from breaking exact-code hits while NEVER
        # relaxing equipment identity constraints).
        if not rows and code_norm:
            exact_sql = f"""
                SELECT i.doc_id, i.manufacturer, i.series, i.kind, i.code, i.title,
                       i.body, i.pdf_page, i.printed_page, i.excerpt,
                       i.provenance_tier, m.trust_tier{sf_select}
                FROM pack_items AS i
                JOIN pack_manifests AS m ON m.doc_id = i.doc_id
                WHERE i.kind IN ({kind_placeholders})
                  AND instr(' ' || replace(replace(lower(i.code), ',', ' '), '/', ' ') || ' ', ' ' || ? || ' ') > 0
                  AND {mfg_sql}
                  AND {model_sql}
                ORDER BY
                  CASE WHEN lower(trim(i.code)) = ? THEN 0 ELSE 1 END,
                  CASE WHEN i.provenance_tier = 'manual_cited' AND
                    (nullif(trim(i.printed_page), '') IS NOT NULL
                     OR nullif(trim(i.pdf_page), '') IS NOT NULL)
                    THEN 0 ELSE 1 END,
                  {exact_rich_order}
                  i.id
                LIMIT ?
            """
            rows = conn.execute(
                exact_sql,
                [
                    *kinds,
                    code_norm,
                    *mfg_params,
                    *model_params,
                    code_norm,
                    *manifest_model_params,
                    bounded_limit,
                ],
            ).fetchall()
        # Pass 4: When query includes extra filler/brand words alongside a distinctive model/code
        # token (e.g. 'DURApulse GS20 dEb'), retry FTS with normalized model+code+query core tokens.
        if not rows:
            core_tokens = [
                t for t in tokens if t not in _SERIES_FILLER_TOKENS and t not in _MFG_NAME_TOKENS
            ]
            if core_tokens and core_tokens != tokens:
                rows = _run_fts(include_body=False, fts_tokens=core_tokens)
                if not rows:
                    rows = _run_fts(include_body=True, fts_tokens=core_tokens)
        # Pass 5: Ranked OR-fallback for multi-word clean-room queries strictly constrained by
        # manufacturer and/or model/series. Fails closed whenever query is solely a code or
        # contains any explicit OEM code token absent from the scoped pack (prevents dotted-code
        # split fabrications like 'P88.42' -> 'p88 OR 42' or 'F99999 STOP A' -> 'STOP').
        if not rows and (manufacturer.strip() or model.strip()):
            explicit_codes = explicit_query_codes
            skip_or_for_missing_code = _is_solely_explicit_code(query)
            if not skip_or_for_missing_code and explicit_codes:
                for ec in explicit_codes:
                    ec_low = ec.lower()
                    ec_esc = _escape_like(ec_low)
                    # Purely numeric error codes (e.g. 'Error 24') must match i.code tokens,
                    # not arbitrary numeric substrings inside structured_facts (like '24 V').
                    check_sf = has_sf and not ec_low.isdigit()
                    sf_check = "OR lower(i.structured_facts) LIKE ? ESCAPE '\\'" if check_sf else ""
                    ec_params: list[Any] = [
                        *kinds,
                        *mfg_params,
                        *model_params,
                        ec_low,
                        ec_low,
                    ]
                    if check_sf:
                        ec_params.append(f"%{ec_esc}%")
                    found_ec = conn.execute(
                        f"""
                        SELECT 1 FROM pack_items AS i
                        WHERE i.kind IN ({kind_placeholders})
                          AND {mfg_sql}
                          AND {model_sql}
                          AND (
                            instr(' ' || replace(replace(lower(i.code), ',', ' '), '/', ' ') || ' ', ' ' || ? || ' ') > 0
                            OR lower(trim(i.code)) = ?
                            {sf_check}
                          )
                        LIMIT 1
                        """,
                        ec_params,
                    ).fetchone()
                    if found_ec is None:
                        skip_or_for_missing_code = True
                        break
            if not skip_or_for_missing_code:
                equip_tokens = set(_tokenize(f"{manufacturer} {model}"))
                query_tokens = _tokenize(f"{code} {query}")
                or_tokens = [
                    t
                    for t in query_tokens
                    if t not in equip_tokens
                    and t not in _SERIES_FILLER_TOKENS
                    and t not in _MFG_NAME_TOKENS
                    and t not in _OR_FALLBACK_NOISE_WORDS
                    and not (len(t) == 1 and not t.isdigit())
                ]
                if len(or_tokens) >= 2 or (len(or_tokens) == 1 and len(tokens) >= 2):
                    rows = _run_fts(include_body=False, fts_tokens=or_tokens, operator="OR")
                    if not rows and not external:
                        rows = _run_fts(include_body=True, fts_tokens=or_tokens, operator="OR")
    except sqlite3.Error as exc:
        logger.warning("OEM pack database query failed: %s", exc)
        return {
            "status": "unavailable",
            "error": (
                "OEM pack database query failed"
                if external
                else f"OEM pack database query failed: {exc}"
            ),
            "safety_notice": safety_notice,
            "hits": [],
            "advisory": advisory,
        }
    finally:
        conn.close()

    hits = [_format_hit(r, external=external) for r in rows]
    # Audit #275 MEDIUM: align external stdio projection with hosted MCP/REST —
    # when a verified-citation row (printed_page or pdf_page present) exists for a
    # (manufacturer, series, code) tuple, drop uncitable legacy null-page duplicates.
    if external and hits:
        cited_keys = {
            (
                (h.get("manufacturer") or "").strip().lower(),
                (h.get("series") or "").strip().lower(),
                (h.get("code") or "").strip().lower(),
            )
            for h in hits
            if (h.get("code") or "").strip()
            and (
                str(h.get("printed_page") or "").strip()
                or str(h.get("pdf_page") or "").strip()
            )
        }
        if cited_keys:
            hits = [
                h
                for h in hits
                if (
                    str(h.get("printed_page") or "").strip()
                    or str(h.get("pdf_page") or "").strip()
                    or (
                        (h.get("manufacturer") or "").strip().lower(),
                        (h.get("series") or "").strip().lower(),
                        (h.get("code") or "").strip().lower(),
                    )
                    not in cited_keys
                )
            ]
    return {
        "status": "ok" if hits else "not_found",
        "pack_sha256": _pack_sha256(path),
        "safety_notice": safety_notice,
        "hits": hits,
        "advisory": advisory,
    }


def lookup_oem_fault(
    query: str,
    manufacturer: str = "",
    model: str = "",
    code: str = "",
    limit: int = 5,
    db_path: str | Path | None = None,
) -> dict[str, Any]:
    """Look up cite-verified OEM fault codes and troubleshooting steps (read-only)."""
    return _search_kinds(
        query=query,
        kinds=("fault", "safety_caution", "guide"),
        manufacturer=manufacturer,
        model=model,
        code=code,
        limit=limit,
        db_path=db_path,
    )


def lookup_oem_spec(
    query: str,
    manufacturer: str = "",
    model: str = "",
    code: str = "",
    limit: int = 5,
    db_path: str | Path | None = None,
) -> dict[str, Any]:
    """Look up cite-verified OEM technical specs, parameters, and safety cautions (read-only)."""
    return _search_kinds(
        query=query,
        kinds=("spec", "parameter", "safety_caution"),
        manufacturer=manufacturer,
        model=model,
        code=code,
        limit=limit,
        db_path=db_path,
    )


def swap_equipment_crosswalk(
    source_model: str,
    target_model: str,
    code: str = "",
    db_path: str | Path | None = None,
) -> dict[str, Any]:
    """Map equivalent fault codes and commissioning parameters between two OEM models."""
    external = _is_external_projection()
    advisory = EXTERNAL_ADVISORY if external else ADVISORY

    src = source_model.strip()
    tgt = target_model.strip()
    if not src or not tgt:
        return {"status": "not_found", "pairs": [], "advisory": advisory}

    verdict = screen_safety(f"Swap {src} to {tgt} {code}".strip())
    if verdict["action"] == "BLOCK":
        return {
            "status": "safety_stop",
            "safety": verdict,
            "pairs": [],
            "advisory": advisory,
        }
    safety_notice = verdict if verdict["action"] == "WARN" else None

    path = resolve_pack_db_path(db_path)
    if path is None:
        return {
            "status": "unavailable",
            "error": (
                "OEM pack database unavailable"
                if external
                else "OEM pack database not configured (set MIRA_OEM_PACK_DB)"
            ),
            "safety_notice": safety_notice,
            "pairs": [],
            "advisory": advisory,
        }

    code_norm = code.strip().lower()
    src_sql, src_params = _build_series_sql_clause("s.series || ' ' || s.doc_id", src)
    tgt_sql, tgt_params = _build_series_sql_clause("t.series || ' ' || t.doc_id", tgt)
    try:
        conn = _open_readonly(path)
    except sqlite3.Error as exc:
        logger.warning("OEM pack database unreadable: %s", exc)
        return {
            "status": "unavailable",
            "error": (
                "OEM pack database unreadable"
                if external
                else f"OEM pack database unreadable: {exc}"
            ),
            "safety_notice": safety_notice,
            "pairs": [],
            "advisory": advisory,
        }
    try:
        item_cols = _table_columns(conn, "pack_items")
        has_sf = "structured_facts" in item_cols
        sf_join = (
            """
            LEFT JOIN pack_items AS si ON si.id = s.item_id
            LEFT JOIN pack_items AS ti ON ti.id = t.item_id
            """
            if has_sf
            else ""
        )
        sf_cols = (
            ", si.structured_facts AS source_structured_facts, ti.structured_facts AS target_structured_facts"
            if has_sf
            else ""
        )
        sf_out = ", source_structured_facts, target_structured_facts" if has_sf else ""
        rows = conn.execute(
            f"""
            WITH mappings AS (
              SELECT c.concept_id, c.kind, c.label,
                     s.doc_id AS source_doc_id, s.series AS source_series,
                     s.code AS source_code, s.title AS source_title,
                     s.page_ref AS source_page, s.excerpt AS source_excerpt,
                     t.doc_id AS target_doc_id, t.series AS target_series,
                     t.code AS target_code, t.title AS target_title,
                     t.page_ref AS target_page, t.excerpt AS target_excerpt{sf_cols},
                     row_number() OVER (
                       PARTITION BY c.concept_id, lower(trim(s.code)), lower(trim(t.code))
                       ORDER BY
                         CASE WHEN nullif(trim(s.page_ref), '') IS NOT NULL
                               AND nullif(trim(t.page_ref), '') IS NOT NULL
                              THEN 0 ELSE 1 END,
                         s.id, t.id
                     ) AS rk
              FROM concept_mappings AS s
              JOIN concept_mappings AS t ON t.concept_id = s.concept_id
              JOIN canonical_concepts AS c ON c.concept_id = s.concept_id
              {sf_join}
              WHERE {src_sql}
                AND {tgt_sql}
                AND s.doc_id != t.doc_id
                AND (
                  ? = ''
                  OR instr(' ' || replace(replace(lower(s.code), ',', ' '), '/', ' ') || ' ', ' ' || ? || ' ') > 0
                  OR instr(' ' || replace(replace(lower(t.code), ',', ' '), '/', ' ') || ' ', ' ' || ? || ' ') > 0
                )
            )
            SELECT concept_id, kind, label,
                   source_doc_id, source_series, source_code, source_title, source_page, source_excerpt,
                   target_doc_id, target_series, target_code, target_title, target_page, target_excerpt{sf_out}
            FROM mappings
            WHERE rk = 1
            ORDER BY kind, label, source_code, target_code
            LIMIT 50
            """,
            (
                *src_params,
                *tgt_params,
                code_norm,
                code_norm,
                code_norm,
            ),
        ).fetchall()
    except sqlite3.Error as exc:
        logger.warning("OEM pack database query failed: %s", exc)
        return {
            "status": "unavailable",
            "error": (
                "OEM pack database query failed"
                if external
                else f"OEM pack database query failed: {exc}"
            ),
            "safety_notice": safety_notice,
            "pairs": [],
            "advisory": advisory,
        }
    finally:
        conn.close()

    pairs = [_format_pair(r, external=external) for r in rows]
    # Audit #275 HIGH (GS10 P06.00): defend at query time against misclassified
    # voltage/DC-bus/threshold/stall-prevention parameters in legacy SQLite packs
    # mapped under acceleration/deceleration ramp time concepts.
    _RAMP_EXCLUDE_RE = re.compile(
        r"\b(dc[- ]?bus|voltage|over[- ]?voltage|under[- ]?voltage|threshold|level|trip|braking|stall\s+prevention)\b",
        re.IGNORECASE,
    )
    filtered_pairs = []
    for pair in pairs:
        if pair.get("concept_id") in ("param:accel_time_1", "param:decel_time_1"):
            src_title = str(pair.get("source_title") or "")
            tgt_title = str(pair.get("target_title") or "")
            if _RAMP_EXCLUDE_RE.search(src_title) or _RAMP_EXCLUDE_RE.search(tgt_title):
                continue
        filtered_pairs.append(pair)
    pairs = filtered_pairs
    return {
        "status": "ok" if pairs else "not_found",
        "pack_sha256": _pack_sha256(path),
        "safety_notice": safety_notice,
        "pairs": pairs,
        "advisory": advisory,
    }
