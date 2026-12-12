"""Read-only ALLDATA OEM pack lookup and cross-vendor Rosetta Stone engine for mira-mcp.

Strictly read-only (SQLite ``?mode=ro``), deterministic (zero LLM tokens), and
gated by ``mira_safety_guard.evaluate`` before any database access.
"""

from __future__ import annotations

import hashlib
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
_SHA_CACHE: dict[tuple[str, int, int], str] = {}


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


def _tokenize(text: str) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for tok in _TOKEN_RE.findall((text or "").lower()):
        if tok in _COMMON_WORDS or tok in seen:
            continue
        seen.add(tok)
        out.append(tok)
        if len(out) >= 12:
            break
    return out


def _build_fts_expr(tokens: list[str], cols: list[str], *, include_body: bool = False) -> str:
    base_cols = ("doc_id", "manufacturer", "series", "code", "title", "concepts")
    wanted_cols = (*base_cols, "body", "excerpt") if include_body else base_cols
    wanted = [c for c in wanted_cols if c in cols]
    prefix = f"{{{' '.join(wanted)}}}: " if wanted else ""
    terms = " AND ".join(f'"{t}"' for t in tokens)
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
    }
    weights = [weight_map.get(c, "0") for c in cols]
    return f"bm25(pack_items_fts, {', '.join(weights)})" if weights else "bm25(pack_items_fts)"


def _format_hit(row: sqlite3.Row, *, external: bool = False) -> dict[str, Any]:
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
    }
    if not external:
        # Body and excerpt both can include source prose. Keep them internal.
        hit["body"] = row["body"] or ""
        hit["verbatim_excerpt"] = row["excerpt"] or ""
    return hit


def _format_pair(row: sqlite3.Row, *, external: bool = False) -> dict[str, Any]:
    pair = dict(row)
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

    tokens = _tokenize(combined)
    if not tokens:
        return {
            "status": "not_found",
            "pack_sha256": _pack_sha256(path),
            "safety_notice": safety_notice,
            "hits": [],
            "advisory": advisory,
        }

    bounded_limit = max(1, min(int(limit), 20))
    code_norm = code.strip().lower()
    mfg_norm = _escape_like(manufacturer.strip().lower())
    model_norm = _escape_like(model.strip().lower())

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
        bm25_sql = _bm25_expr(cols)
        kind_placeholders = ", ".join("?" for _ in kinds)
        sql = f"""
            SELECT i.doc_id, i.manufacturer, i.series, i.kind, i.code, i.title,
                   i.body, i.pdf_page, i.printed_page, i.excerpt,
                   i.provenance_tier, m.trust_tier
            FROM pack_items_fts
            JOIN pack_items AS i ON i.id = pack_items_fts.rowid
            JOIN pack_manifests AS m ON m.doc_id = i.doc_id
            WHERE pack_items_fts MATCH ?
              AND i.kind IN ({kind_placeholders})
              AND (? = '' OR instr(' ' || replace(replace(lower(i.code), ',', ' '), '/', ' ') || ' ', ' ' || ? || ' ') > 0)
              AND (? = '' OR lower(i.manufacturer) LIKE ? ESCAPE '\\' OR lower(i.series) LIKE ? ESCAPE '\\')
              AND (? = '' OR lower(i.series) LIKE ? ESCAPE '\\' OR lower(i.doc_id) LIKE ? ESCAPE '\\')
            ORDER BY
              CASE WHEN i.provenance_tier = 'manual_cited' AND
                (nullif(trim(i.printed_page), '') IS NOT NULL
                 OR nullif(trim(i.pdf_page), '') IS NOT NULL)
                THEN 0 ELSE 1 END,
              {bm25_sql}, i.id
            LIMIT ?
        """

        def _run_fts(*, include_body: bool) -> list[sqlite3.Row]:
            fts_expr = _build_fts_expr(tokens, cols, include_body=include_body)
            params: list[Any] = [
                fts_expr,
                *kinds,
                code_norm,
                code_norm,
                mfg_norm,
                f"%{mfg_norm}%",
                f"%{mfg_norm}%",
                model_norm,
                f"%{model_norm}%",
                f"%{model_norm}%",
                bounded_limit,
            ]
            return conn.execute(sql, params).fetchall()

        # Precision first (metadata + code + title + Rosetta concepts), then fall back
        # to full-row FTS5 (including body + excerpt) so protocol/symptom queries hit.
        rows = _run_fts(include_body=False)
        if not rows:
            rows = _run_fts(include_body=True)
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
    limit: int = 5,
    db_path: str | Path | None = None,
) -> dict[str, Any]:
    """Look up cite-verified OEM technical specs, parameters, and safety cautions (read-only)."""
    return _search_kinds(
        query=query,
        kinds=("spec", "parameter", "safety_caution"),
        manufacturer=manufacturer,
        model=model,
        code="",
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
    src_like = f"%{_escape_like(src.lower())}%"
    tgt_like = f"%{_escape_like(tgt.lower())}%"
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
        rows = conn.execute(
            """
            WITH mappings AS (
              SELECT c.concept_id, c.kind, c.label,
                     s.doc_id AS source_doc_id, s.series AS source_series,
                     s.code AS source_code, s.title AS source_title,
                     s.page_ref AS source_page, s.excerpt AS source_excerpt,
                     t.doc_id AS target_doc_id, t.series AS target_series,
                     t.code AS target_code, t.title AS target_title,
                     t.page_ref AS target_page, t.excerpt AS target_excerpt,
                     row_number() OVER (
                       PARTITION BY c.concept_id
                       ORDER BY
                         CASE WHEN nullif(trim(s.page_ref), '') IS NOT NULL
                               AND nullif(trim(t.page_ref), '') IS NOT NULL
                              THEN 0 ELSE 1 END,
                         s.id, t.id
                     ) AS rk
              FROM concept_mappings AS s
              JOIN concept_mappings AS t ON t.concept_id = s.concept_id
              JOIN canonical_concepts AS c ON c.concept_id = s.concept_id
              WHERE (lower(s.series) LIKE ? ESCAPE '\\' OR lower(s.doc_id) LIKE ? ESCAPE '\\')
                AND (lower(t.series) LIKE ? ESCAPE '\\' OR lower(t.doc_id) LIKE ? ESCAPE '\\')
                AND s.doc_id != t.doc_id
                AND (? = '' OR instr(' ' || replace(replace(lower(s.code), ',', ' '), '/', ' ') || ' ', ' ' || ? || ' ') > 0)
            )
            SELECT concept_id, kind, label,
                   source_doc_id, source_series, source_code, source_title, source_page, source_excerpt,
                   target_doc_id, target_series, target_code, target_title, target_page, target_excerpt
            FROM mappings
            WHERE rk = 1
            ORDER BY kind, label
            LIMIT 50
            """,
            (
                src_like,
                src_like,
                tgt_like,
                tgt_like,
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
    return {
        "status": "ok" if pairs else "not_found",
        "pack_sha256": _pack_sha256(path),
        "safety_notice": safety_notice,
        "pairs": pairs,
        "advisory": advisory,
    }
