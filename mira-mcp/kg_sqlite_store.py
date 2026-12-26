"""Read-only deterministic Knowledge Graph SQLite query engine for mira-mcp (Arm E).

Strictly Python standard library (zero third-party runtime dependencies), strictly
read-only (SQLite ``?mode=ro``), strictly ``approval_state = 'verified'`` on every
entity and relationship query, and gated by ``mira_safety_guard.evaluate`` BEFORE
opening SQLite on every call.

Canonical schema parity:
  - 14 ``ENTITY_TYPES`` and 19 ``RELATIONSHIP_TYPES`` matching
    ``mira-hub/src/lib/knowledge-graph/types.ts``.
  - Deterministic UUIDv5 IDs matching ``tools/load_manifest_to_kg.py``.
  - 4 cycle-protected multi-hop traversal operations matching
    ``mira-mcp/kg_client.py`` and ``mira-hub/src/lib/knowledge-graph/traversal.ts``:
    ``maintenance_context``, ``root_cause_chain``, ``impact_analysis``, ``traverse_chain``.
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import re
import sqlite3
import sys
import uuid
from collections import deque
from collections.abc import Sequence
from pathlib import Path
from typing import Any

_THIS_DIR = Path(__file__).resolve().parent
_SAFETY_GUARD_DIR = _THIS_DIR.parent / "packages" / "mira-safety-guard" / "python"
for _p in (_THIS_DIR, _SAFETY_GUARD_DIR):
    _ps = str(_p)
    if _p.is_dir() and _ps not in sys.path:
        sys.path.insert(0, _ps)

import equipment_isolation  # noqa: E402
import oem_pack_store  # noqa: E402

logger = logging.getLogger(__name__)

# Exact canonical 14 ENTITY_TYPES from mira-hub/src/lib/knowledge-graph/types.ts:10-28
ENTITY_TYPES: tuple[str, ...] = (
    "equipment",
    "equipment_tag",
    "work_order",
    "manual",
    "fault_code",
    "part",
    "plant",
    "area",
    "line",
    "component",
    "resolution",
    "technician",
    "pm_task",
    "electrical_component",
)
ENTITY_TYPES_SET: frozenset[str] = frozenset(ENTITY_TYPES)

# Exact canonical 19 RELATIONSHIP_TYPES from mira-hub/src/lib/knowledge-graph/types.ts:32-55
RELATIONSHIP_TYPES: tuple[str, ...] = (
    "mentioned_tag",
    "exhibited_fault",
    "requires_part",
    "has_work_order",
    "has_pm",
    "located_at",
    "parent_of",
    "has_component",
    "feeds",
    "caused_by",
    "resolved_by",
    "triggered_pm",
    "maintained_by",
    "had_fault",
    "similar_to",
    "electrically_connected",
    "controls",
    "protects",
    "references_drawing",
)
RELATIONSHIP_TYPES_SET: frozenset[str] = frozenset(RELATIONSHIP_TYPES)

VALID_OPERATIONS: tuple[str, ...] = (
    "maintenance_context",
    "root_cause_chain",
    "impact_analysis",
    "traverse_chain",
)

ROOT_CAUSE_REL_TYPES: tuple[str, ...] = (
    "had_fault",
    "exhibited_fault",
    "caused_by",
    "resolved_by",
)

IMPACT_REL_TYPES: tuple[str, ...] = (
    "feeds",
    "controls",
    "protects",
    "parent_of",
    "has_component",
    "electrically_connected",
)

# Exact deterministic UUIDv5 namespace & seed tenant from tools/load_manifest_to_kg.py:41,76-80
KG_UUID_NAMESPACE = uuid.UUID("12345678-1234-5678-1234-567812345678")
DEFAULT_TENANT_ID = "00000000-0000-0000-0000-000000000000"

EXTERNAL_ADVISORY = oem_pack_store.EXTERNAL_ADVISORY

FORBIDDEN_PROSE_KEYS: frozenset[str] = frozenset(
    {
        "body",
        "excerpt",
        "verbatim_excerpt",
        "raw_text",
        "prose",
        "source_excerpt",
        "target_excerpt",
        "raw_body",
        "full_text",
        "source_file",
        "file_path",
        "pdf_path",
        "local_path",
        "source_path",
        "host_path",
        "disk_path",
        "absolute_path",
    }
)
FORBIDDEN_PROSE_COMPACT_KEYS: frozenset[str] = frozenset(
    k.replace("_", "") for k in FORBIDDEN_PROSE_KEYS
)
PROTO_POLLUTION_KEYS: frozenset[str] = frozenset(
    {"__proto__", "constructor", "prototype", "tostring", "valueof", "hasownproperty"}
)
_ACRONYM_SPLIT_RE = re.compile(r"([A-Z]+)([A-Z][a-z])")
_CAMEL_TO_SNAKE_RE = re.compile(r"([a-z0-9])([A-Z])")
_KEY_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")
HOST_PATH_RE = re.compile(
    r"""(?:^|[\s"'(=:\[{,;])(?:/(?:Users|home|tmp|private|var|opt|etc|root|Volumes|content/drive)/|[A-Za-z]:[/\\]|file://)""",
    re.IGNORECASE,
)
_ACTION_SEVERITY: dict[str, int] = {"ALLOW": 0, "WARN": 1, "BLOCK": 2}
_TOKEN_RE = re.compile(r"[A-Za-z0-9]+")
_SHA_CACHE: dict[tuple[str, int, int], str] = {}

_KG_STOPWORDS: frozenset[str] = frozenset(
    {
        "a",
        "an",
        "and",
        "are",
        "at",
        "by",
        "can",
        "does",
        "for",
        "from",
        "get",
        "how",
        "i",
        "in",
        "is",
        "it",
        "my",
        "of",
        "on",
        "or",
        "please",
        "show",
        "the",
        "to",
        "what",
        "when",
        "where",
        "which",
        "why",
        "with",
    }
)

MAX_NODES_RETURNED = 120
MAX_EDGES_RETURNED = 200
MAX_PATHS_RETURNED = 60
MAX_SIMILAR_EDGES = 15


def deterministic_entity_uuid(
    entity_type: str,
    entity_id: str,
    tenant_id: str = DEFAULT_TENANT_ID,
) -> str:
    """Return canonical deterministic UUIDv5 matching ``tools/load_manifest_to_kg.py``."""
    tenant_ns = uuid.uuid5(KG_UUID_NAMESPACE, tenant_id)
    return str(uuid.uuid5(tenant_ns, f"{entity_type}:{entity_id}"))


def deterministic_relationship_uuid(
    source_id: str,
    target_id: str,
    relationship_type: str,
    tenant_id: str = DEFAULT_TENANT_ID,
) -> str:
    """Return canonical deterministic UUIDv5 for a directed KG relationship."""
    tenant_ns = uuid.uuid5(KG_UUID_NAMESPACE, tenant_id)
    return str(uuid.uuid5(tenant_ns, f"rel:{source_id}:{relationship_type}:{target_id}"))


def _normalize_clean_room_key(key: str) -> str:
    cleaned = str(key or "").replace("\x00", "").strip()
    split_acronyms = _ACRONYM_SPLIT_RE.sub(r"\1_\2", cleaned)
    split_camel = _CAMEL_TO_SNAKE_RE.sub(r"\1_\2", split_acronyms)
    return _KEY_NON_ALNUM_RE.sub("_", split_camel.lower()).strip("_")


def is_forbidden_clean_room_key(key: str) -> bool:
    """Return True if a dict key matches any forbidden prose/path or prototype-pollution key."""
    cleaned = str(key or "").replace("\x00", "").strip()
    if not cleaned or len(cleaned) > 64:
        return True
    if cleaned.lower() in PROTO_POLLUTION_KEYS:
        return True
    if HOST_PATH_RE.search(cleaned):
        return True
    normalized = _normalize_clean_room_key(cleaned)
    if not normalized or normalized in PROTO_POLLUTION_KEYS:
        return True
    if normalized in FORBIDDEN_PROSE_KEYS:
        return True
    return normalized.replace("_", "") in FORBIDDEN_PROSE_COMPACT_KEYS


def _strip_host_paths(text: str) -> str:
    """Return clean text if free of host filesystem paths, else empty string."""
    s = " ".join(str(text or "").replace("\x00", "").split()).strip()
    if not s or HOST_PATH_RE.search(s):
        return ""
    return s


def sanitize_clean_room_value(value: Any, *, max_str: int = 180) -> Any:
    """Recursively strip forbidden prose keys and host paths from structured JSON values."""
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, str):
        cleaned = _strip_host_paths(value)
        return cleaned[:max_str] if cleaned else None
    if isinstance(value, list):
        out_list: list[Any] = []
        for item in value[:24]:
            san = sanitize_clean_room_value(item, max_str=max_str)
            if san not in (None, "", [], {}):
                out_list.append(san)
        return out_list
    if isinstance(value, dict):
        out_dict: dict[str, Any] = {}
        for k, v in list(value.items())[:32]:
            ks = str(k).replace("\x00", "").strip()
            if not ks or is_forbidden_clean_room_key(ks):
                continue
            san = sanitize_clean_room_value(v, max_str=max_str)
            if san not in (None, "", [], {}):
                out_dict[ks[:48]] = san
        return out_dict
    return None


def sanitize_clean_room_dict(raw: Any) -> dict[str, Any]:
    """Parse JSON string or dict and defensively strip forbidden prose keys & host paths."""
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
    san = sanitize_clean_room_value(parsed)
    return san if isinstance(san, dict) else {}


def resolve_kg_db_path(db_path: str | Path | None = None) -> Path | None:
    """Resolve the read-only KG SQLite path from explicit argument or ``MIRA_KG_DB``."""
    raw = str(db_path).strip() if db_path is not None else os.environ.get("MIRA_KG_DB", "").strip()
    if not raw:
        return None
    p = Path(raw)
    return p if p.is_file() else None


def _kg_sha256(path: Path) -> str:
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
    conn = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def _clamp_depth(raw: Any, default: int = 3) -> int:
    if isinstance(raw, bool) or not isinstance(raw, int):
        return default
    return max(1, min(5, raw))


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _normalize_label(text: str) -> str:
    return " ".join(_TOKEN_RE.findall((text or "").lower()))


def _tokenize_query(text: str) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for tok in _TOKEN_RE.findall((text or "").lower()):
        if tok in _KG_STOPWORDS or tok in seen:
            continue
        seen.add(tok)
        out.append(tok)
        if len(out) >= 12:
            break
    return out


def _build_mfg_clause(manufacturer: str) -> tuple[str, list[str]]:
    stripped = (manufacturer or "").strip()
    if not stripped:
        return "1 = 1", []
    aliases = oem_pack_store._manufacturer_aliases(stripped)
    if not aliases:
        esc = f"%{_escape_like(stripped.lower())}%"
        return (
            "(lower(e.manufacturer) LIKE ? ESCAPE '\\' OR lower(e.series) LIKE ? ESCAPE '\\')",
            [esc, esc],
        )
    norm_mfg = "replace(replace(lower(e.manufacturer), '-', ' '), '_', ' ')"
    norm_ser = "replace(replace(lower(e.series), '-', ' '), '_', ' ')"
    norm_doc = "replace(replace(lower(e.source_doc_id), '-', ' '), '_', ' ')"
    preds: list[str] = []
    params: list[str] = []
    for alias in aliases:
        esc = f"%{_escape_like(alias)}%"
        preds.append(
            f"({norm_mfg} LIKE ? ESCAPE '\\' OR {norm_ser} LIKE ? ESCAPE '\\' OR {norm_doc} LIKE ? ESCAPE '\\')"
        )
        params.extend([esc, esc, esc])
    return "(" + " OR ".join(preds) + ")", params


def _format_entity(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "entity_type": str(row["entity_type"]),
        "entity_id": _strip_host_paths(str(row["entity_id"])),
        "name": _strip_host_paths(str(row["name"]))[:180],
        "manufacturer": _strip_host_paths(str(row["manufacturer"] or "")),
        "series": _strip_host_paths(str(row["series"] or "")),
        "source_doc_id": _strip_host_paths(str(row["source_doc_id"] or "")),
        "source_page": _strip_host_paths(str(row["source_page"] or "")),
        "approval_state": str(row["approval_state"]),
        "properties": sanitize_clean_room_dict(row["properties"]),
    }


def _format_relationship(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "source_id": str(row["source_id"]),
        "target_id": str(row["target_id"]),
        "relationship_type": str(row["relationship_type"]),
        "confidence": round(float(row["confidence"]), 4),
        "source_doc_id": _strip_host_paths(str(row["source_doc_id"] or "")),
        "source_page": _strip_host_paths(str(row["source_page"] or "")),
        "approval_state": str(row["approval_state"]),
        "properties": sanitize_clean_room_dict(row["properties"]),
    }


def _collect_citations(
    nodes: Sequence[dict[str, Any]],
    edges: Sequence[dict[str, Any]],
) -> list[dict[str, str]]:
    seen: set[tuple[str, str]] = set()
    citations: list[dict[str, str]] = []
    for item in (*nodes, *edges):
        doc_id = str(item.get("source_doc_id") or "").strip()
        page = str(item.get("source_page") or "").strip()
        if not doc_id or equipment_isolation.is_quarantined_doc(doc_id):
            continue
        key = (doc_id, page)
        if key not in seen:
            seen.add(key)
            citations.append(
                {
                    "source_doc_id": doc_id,
                    "source_page": page,
                    "viewer_url": equipment_isolation.build_viewer_url(doc_id, page),
                }
            )
    citations.sort(key=lambda c: (c["source_doc_id"], c["source_page"]))
    for idx, cit in enumerate(citations, start=1):
        cit["evidence_id"] = f"E{idx}"
    return citations


def _collect_safety_prerequisites(nodes: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
    seen: set[str] = set()
    out: list[dict[str, Any]] = []
    for node in nodes:
        prereqs = (node.get("properties") or {}).get("safety_prerequisites")
        if not isinstance(prereqs, list):
            continue
        for item in prereqs:
            if isinstance(item, dict):
                key = str(item.get("id") or json.dumps(item, sort_keys=True))
                if key not in seen:
                    seen.add(key)
                    out.append(item)
            elif isinstance(item, str) and item not in seen:
                seen.add(item)
                out.append({"id": item})
    return out


def _operation_type_priority(operation: str) -> dict[str, int]:
    if operation == "root_cause_chain":
        return {
            "fault_code": 0,
            "equipment": 1,
            "electrical_component": 2,
            "component": 3,
            "resolution": 4,
        }
    if operation == "maintenance_context":
        return {
            "equipment": 0,
            "electrical_component": 1,
            "line": 2,
            "area": 3,
            "plant": 4,
            "component": 5,
            "fault_code": 6,
        }
    if operation == "impact_analysis":
        return {
            "electrical_component": 0,
            "equipment": 1,
            "component": 2,
            "line": 3,
            "area": 4,
            "plant": 5,
            "fault_code": 6,
        }
    return {
        "equipment": 0,
        "electrical_component": 1,
        "fault_code": 2,
        "component": 3,
    }


def _resolve_anchor(
    conn: sqlite3.Connection,
    *,
    entity_query: str,
    manufacturer: str,
    operation: str,
    first_rel_type: str | None = None,
) -> tuple[sqlite3.Row | None, list[sqlite3.Row]]:
    """Resolve the best verified anchor entity via exact ID -> exact name -> guarded FTS5."""
    q = (entity_query or "").strip()
    if not q:
        return None, []
    mfg_sql, mfg_params = _build_mfg_clause(manufacturer)
    type_prio = _operation_type_priority(operation)

    def _rank_rows(rows: list[sqlite3.Row]) -> list[sqlite3.Row]:
        if not rows:
            return []
        q_low = q.lower()
        q_norm = _normalize_label(q)
        explicit_codes = {c.lower() for c in oem_pack_store._extract_explicit_codes(q)}
        has_first_rel_ids: set[str] = set()
        if first_rel_type:
            ids = [str(r["id"]) for r in rows]
            ph = ",".join("?" for _ in ids)
            rel_rows = conn.execute(
                f"""
                SELECT DISTINCT source_id
                FROM kg_relationships
                WHERE source_id IN ({ph})
                  AND relationship_type = ?
                  AND approval_state = 'verified'
                """,
                [*ids, first_rel_type],
            ).fetchall()
            has_first_rel_ids = {str(r["source_id"]) for r in rel_rows}

        def _score(idx_row: tuple[int, sqlite3.Row]) -> tuple[Any, ...]:
            idx, r = idx_row
            eid_low = str(r["entity_id"] or "").lower()
            name_low = str(r["name"] or "").lower()
            eid_suffix = eid_low.rsplit(":", 1)[-1]
            eid_suffix_tokens = set(re.split(r"[\s,/]+", eid_suffix))
            exact_id_rank = 0 if (str(r["id"]).lower() == q_low or eid_low == q_low) else 1
            exact_name_rank = 0 if (_normalize_label(name_low) == q_norm) else 1
            code_match_rank = (
                0
                if (
                    explicit_codes
                    and (
                        eid_suffix in explicit_codes
                        or bool(explicit_codes.intersection(eid_suffix_tokens))
                    )
                )
                else 1
            )
            rel_match_rank = 0 if (first_rel_type and str(r["id"]) in has_first_rel_ids) else 1
            etype_rank = type_prio.get(str(r["entity_type"]), 10)
            page_rank = 0 if str(r["source_page"] or "").strip() else 1
            return (
                exact_id_rank,
                exact_name_rank,
                rel_match_rank,
                code_match_rank,
                etype_rank,
                page_rank,
                idx,
            )

        ranked = sorted(enumerate(rows), key=_score)
        return [r for _, r in ranked]

    # Pass 1: Exact UUID or exact entity_id match (strictly approval_state = 'verified')
    exact_rows = conn.execute(
        f"""
        SELECT *
        FROM kg_entities AS e
        WHERE e.approval_state = 'verified'
          AND (lower(e.id) = ? OR lower(e.entity_id) = ?)
          AND {mfg_sql}
        LIMIT 10
        """,
        [q.lower(), q.lower(), *mfg_params],
    ).fetchall()
    if exact_rows:
        ranked = _rank_rows(list(exact_rows))
        return ranked[0], ranked[:5]

    # Fail closed if caller passed an explicit structured entity_id (e.g. 'CV-101:M1')
    # that is unverified ('proposed') or absent — never fuzzy-fallback to its parent!
    if ":" in q and " " not in q:
        return None, []

    # Pass 2: Exact case-insensitive name match (strictly approval_state = 'verified')
    name_rows = conn.execute(
        f"""
        SELECT *
        FROM kg_entities AS e
        WHERE e.approval_state = 'verified'
          AND lower(trim(e.name)) = ?
          AND {mfg_sql}
        LIMIT 10
        """,
        [q.lower(), *mfg_params],
    ).fetchall()
    if name_rows:
        ranked = _rank_rows(list(name_rows))
        return ranked[0], ranked[:5]

    # Pass 3: FTS5 search strictly filtered to approval_state = 'verified'
    tokens = _tokenize_query(q)
    if not tokens:
        return None, []

    def _run_fts(fts_tokens: list[str], operator: str = "AND") -> list[sqlite3.Row]:
        if not fts_tokens:
            return []
        joiner = " OR " if operator == "OR" else " AND "
        expr = joiner.join(f'"{t}"' for t in fts_tokens)
        return list(
            conn.execute(
                f"""
                SELECT e.*
                FROM kg_entities_fts
                JOIN kg_entities AS e ON e.rowid = kg_entities_fts.rowid
                WHERE kg_entities_fts MATCH ?
                  AND e.approval_state = 'verified'
                  AND {mfg_sql}
                ORDER BY bm25(kg_entities_fts, 8.0, 6.0, 2.0, 3.0, 4.0, 2.0, 1.0)
                LIMIT 25
                """,
                [expr, *mfg_params],
            ).fetchall()
        )

    fts_rows = _run_fts(tokens, operator="AND")

    # Pass 4: Core tokens (strip manufacturer/series filler words) if AND missed
    if not fts_rows:
        core_tokens = [
            t
            for t in tokens
            if t not in oem_pack_store._SERIES_FILLER_TOKENS
            and t not in oem_pack_store._MFG_NAME_TOKENS
        ]
        if core_tokens and core_tokens != tokens:
            fts_rows = _run_fts(core_tokens, operator="AND")

    # Pass 5: Guarded OR-fallback for natural-language multi-word queries.
    # If query names any explicit OEM code or device tag (e.g. F99999, P88.42, M1, CB1),
    # REQUIRE every explicit code/tag via AND while relaxing only descriptive tokens via OR
    # so we NEVER drop an unverified/nonexistent code or tag and fall back to its parent!
    if not fts_rows and len(tokens) >= 2:
        explicit_codes: list[str] = []
        seen_ec: set[str] = set()
        for ec in oem_pack_store._extract_explicit_codes(q):
            ecl = ec.lower()
            if ecl not in seen_ec:
                seen_ec.add(ecl)
                explicit_codes.append(ecl)
        for tok in tokens:
            if re.match(r"^[a-z]{1,4}\d{1,5}$", tok) and tok not in seen_ec:
                seen_ec.add(tok)
                explicit_codes.append(tok)

        if not oem_pack_store._is_solely_explicit_code(q):
            or_tokens = [
                t
                for t in tokens
                if t not in seen_ec
                and t not in oem_pack_store._SERIES_FILLER_TOKENS
                and t not in oem_pack_store._MFG_NAME_TOKENS
                and t not in oem_pack_store._OR_FALLBACK_NOISE_WORDS
                and len(t) >= 2
            ]
            if explicit_codes and or_tokens:
                # Split dotted codes like P01.12 into unicode61 FTS tokens
                req_terms: list[str] = []
                for ec in explicit_codes:
                    for part in _TOKEN_RE.findall(ec):
                        if part and part not in req_terms:
                            req_terms.append(part)
                if req_terms:
                    req_expr = " AND ".join(f'"{t}"' for t in req_terms)
                    opt_expr = " OR ".join(f'"{t}"' for t in or_tokens)
                    hybrid_expr = f"({req_expr}) AND ({opt_expr})"
                    fts_rows = list(
                        conn.execute(
                            f"""
                            SELECT e.*
                            FROM kg_entities_fts
                            JOIN kg_entities AS e ON e.rowid = kg_entities_fts.rowid
                            WHERE kg_entities_fts MATCH ?
                              AND e.approval_state = 'verified'
                              AND {mfg_sql}
                            ORDER BY bm25(kg_entities_fts, 8.0, 6.0, 2.0, 3.0, 4.0, 2.0, 1.0)
                            LIMIT 25
                            """,
                            [hybrid_expr, *mfg_params],
                        ).fetchall()
                    )
            elif not explicit_codes and len(or_tokens) >= 2:
                fts_rows = _run_fts(or_tokens, operator="OR")

    if not fts_rows:
        return None, []
    ranked = _rank_rows(fts_rows)
    return ranked[0], ranked[:5]


def _fetch_entities_by_ids(
    conn: sqlite3.Connection, ids: Sequence[str]
) -> dict[str, dict[str, Any]]:
    unique_ids = list(dict.fromkeys(str(i) for i in ids if i))
    if not unique_ids:
        return {}
    ph = ",".join("?" for _ in unique_ids)
    rows = conn.execute(
        f"""
        SELECT *
        FROM kg_entities
        WHERE id IN ({ph})
          AND approval_state = 'verified'
        """,
        unique_ids,
    ).fetchall()
    return {str(r["id"]): _format_entity(r) for r in rows}


def _fetch_edges_by_ids(conn: sqlite3.Connection, ids: Sequence[str]) -> dict[str, dict[str, Any]]:
    unique_ids = list(dict.fromkeys(str(i) for i in ids if i))
    if not unique_ids:
        return {}
    ph = ",".join("?" for _ in unique_ids)
    rows = conn.execute(
        f"""
        SELECT r.*
        FROM kg_relationships AS r
        JOIN kg_entities AS s ON s.id = r.source_id AND s.approval_state = 'verified'
        JOIN kg_entities AS t ON t.id = r.target_id AND t.approval_state = 'verified'
        WHERE r.id IN ({ph})
          AND r.approval_state = 'verified'
        """,
        unique_ids,
    ).fetchall()
    return {str(r["id"]): _format_relationship(r) for r in rows}


def _fetch_similar_neighbors(
    conn: sqlite3.Connection,
    source_ids: Sequence[str],
    *,
    limit: int = MAX_SIMILAR_EDGES,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Fetch bounded verified ``similar_to`` Rosetta Stone edges and target nodes."""
    seed_ids = list(dict.fromkeys(str(i) for i in source_ids if i))[:20]
    if not seed_ids:
        return [], []
    ph = ",".join("?" for _ in seed_ids)
    rows = conn.execute(
        f"""
        SELECT r.id AS rel_id, r.source_id, r.target_id, r.relationship_type,
               r.confidence, r.source_doc_id AS rel_doc_id, r.source_page AS rel_page,
               r.approval_state AS rel_state, r.properties AS rel_props,
               e.id, e.entity_type, e.entity_id, e.name, e.manufacturer, e.series,
               e.source_doc_id, e.source_page, e.approval_state, e.properties
        FROM kg_relationships AS r
        JOIN kg_entities AS src ON src.id = r.source_id AND src.approval_state = 'verified'
        JOIN kg_entities AS e ON e.id = r.target_id AND e.approval_state = 'verified'
        WHERE r.source_id IN ({ph})
          AND r.relationship_type = 'similar_to'
          AND r.approval_state = 'verified'
        ORDER BY r.confidence DESC, e.manufacturer, e.series, e.entity_id
        LIMIT ?
        """,
        [*seed_ids, limit],
    ).fetchall()
    sim_nodes: list[dict[str, Any]] = []
    sim_edges: list[dict[str, Any]] = []
    seen_nodes: set[str] = set()
    for r in rows:
        nid = str(r["id"])
        if nid not in seen_nodes:
            seen_nodes.add(nid)
            sim_nodes.append(_format_entity(r))
        sim_edges.append(
            {
                "id": str(r["rel_id"]),
                "source_id": str(r["source_id"]),
                "target_id": str(r["target_id"]),
                "relationship_type": str(r["relationship_type"]),
                "confidence": round(float(r["confidence"]), 4),
                "source_doc_id": _strip_host_paths(str(r["rel_doc_id"] or "")),
                "source_page": _strip_host_paths(str(r["rel_page"] or "")),
                "approval_state": str(r["rel_state"]),
                "properties": sanitize_clean_room_dict(r["rel_props"]),
            }
        )
    return sim_nodes, sim_edges


def _walk_recursive_allowed(
    conn: sqlite3.Connection,
    *,
    anchor_id: str,
    rel_types: Sequence[str],
    max_depth: int,
    direction: str = "outgoing",
    limit: int = MAX_EDGES_RETURNED,
) -> list[sqlite3.Row]:
    """Run a cycle-protected, approval_state='verified' recursive CTE walk."""
    ph = ",".join("?" for _ in rel_types)
    if direction == "incoming":
        join_rel = "r.target_id = w.id"
        join_ent = "e.id = r.source_id"
    else:
        join_rel = "r.source_id = w.id"
        join_ent = "e.id = r.target_id"

    sql = f"""
        WITH RECURSIVE walk(id, depth, path, edge_path, rel_path, cum_conf) AS (
            SELECT e.id, 0, '|' || e.id || '|', '', '', 1.0
            FROM kg_entities AS e
            WHERE e.id = ?
              AND e.approval_state = 'verified'
            UNION ALL
            SELECT e.id,
                   w.depth + 1,
                   w.path || e.id || '|',
                   CASE WHEN w.edge_path = '' THEN r.id ELSE w.edge_path || ',' || r.id END,
                   CASE WHEN w.rel_path = '' THEN r.relationship_type
                        ELSE w.rel_path || '->' || r.relationship_type END,
                   w.cum_conf * COALESCE(r.confidence, 1.0)
            FROM walk AS w
            JOIN kg_relationships AS r
              ON {join_rel}
             AND r.relationship_type IN ({ph})
             AND r.approval_state = 'verified'
            JOIN kg_entities AS e
              ON {join_ent}
             AND e.approval_state = 'verified'
            WHERE w.depth < ?
              AND instr(w.path, '|' || e.id || '|') = 0
        )
        SELECT id, depth, path, edge_path, rel_path, cum_conf
        FROM walk
        WHERE depth > 0
        ORDER BY depth ASC, cum_conf DESC, id ASC
        LIMIT ?
    """
    return list(conn.execute(sql, [anchor_id, *rel_types, max_depth, limit]).fetchall())


def _walk_traverse_chain(
    conn: sqlite3.Connection,
    *,
    anchor_id: str,
    relationship_chain: Sequence[str],
    max_depth: int,
    limit: int = MAX_EDGES_RETURNED,
) -> list[sqlite3.Row]:
    """Run a cycle-protected recursive CTE following caller-specified exact edge types per hop."""
    cap = min(max_depth, len(relationship_chain))
    values_sql = ", ".join("(?, ?)" for _ in range(cap))
    step_params: list[Any] = []
    for idx in range(cap):
        step_params.extend([idx, relationship_chain[idx]])

    sql = f"""
        WITH RECURSIVE
        chain_steps(step_idx, rel_type) AS (
            VALUES {values_sql}
        ),
        walk(id, depth, path, edge_path, rel_path, cum_conf) AS (
            SELECT e.id, 0, '|' || e.id || '|', '', '', 1.0
            FROM kg_entities AS e
            WHERE e.id = ?
              AND e.approval_state = 'verified'
            UNION ALL
            SELECT e.id,
                   w.depth + 1,
                   w.path || e.id || '|',
                   CASE WHEN w.edge_path = '' THEN r.id ELSE w.edge_path || ',' || r.id END,
                   CASE WHEN w.rel_path = '' THEN r.relationship_type
                        ELSE w.rel_path || '->' || r.relationship_type END,
                   w.cum_conf * COALESCE(r.confidence, 1.0)
            FROM walk AS w
            JOIN chain_steps AS cs
              ON cs.step_idx = w.depth
            JOIN kg_relationships AS r
              ON r.source_id = w.id
             AND r.relationship_type = cs.rel_type
             AND r.approval_state = 'verified'
            JOIN kg_entities AS e
              ON e.id = r.target_id
             AND e.approval_state = 'verified'
            WHERE w.depth < ?
              AND instr(w.path, '|' || e.id || '|') = 0
        )
        SELECT id, depth, path, edge_path, rel_path, cum_conf
        FROM walk
        WHERE depth > 0
        ORDER BY depth DESC, cum_conf DESC, id ASC
        LIMIT ?
    """
    return list(conn.execute(sql, [*step_params, anchor_id, cap, limit]).fetchall())


def _materialize_walk(
    conn: sqlite3.Connection,
    anchor: dict[str, Any],
    walk_rows: Sequence[sqlite3.Row],
) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]], list[dict[str, Any]]]:
    node_ids: list[str] = [anchor["id"]]
    edge_ids: list[str] = []
    for r in walk_rows:
        for nid in str(r["path"]).strip("|").split("|"):
            if nid:
                node_ids.append(nid)
        for eid in str(r["edge_path"]).split(","):
            if eid:
                edge_ids.append(eid)

    unique_node_ids = list(dict.fromkeys(node_ids))
    unique_edge_ids = list(dict.fromkeys(edge_ids))
    nodes_map = _fetch_entities_by_ids(conn, unique_node_ids[:MAX_NODES_RETURNED])
    nodes_map.setdefault(anchor["id"], anchor)
    edges_map = _fetch_edges_by_ids(conn, unique_edge_ids[:MAX_EDGES_RETURNED])

    paths: list[dict[str, Any]] = []
    for r in walk_rows[:MAX_PATHS_RETURNED]:
        step_node_ids = [nid for nid in str(r["path"]).strip("|").split("|") if nid]
        step_rels = [rel for rel in str(r["rel_path"]).split("->") if rel]
        target_node = nodes_map.get(str(r["id"]))
        if target_node is None:
            continue
        paths.append(
            {
                "depth": int(r["depth"]),
                "confidence": round(float(r["cum_conf"]), 4),
                "target_entity_id": target_node["entity_id"],
                "target_entity_type": target_node["entity_type"],
                "target_name": target_node["name"],
                "relationships": step_rels,
                "node_entity_ids": [
                    nodes_map[nid]["entity_id"] for nid in step_node_ids if nid in nodes_map
                ],
            }
        )
    return nodes_map, edges_map, paths


def _run_maintenance_context(
    conn: sqlite3.Connection,
    anchor: dict[str, Any],
    *,
    max_depth: int,
    include_similar: bool,
) -> dict[str, Any]:
    anchor_id = anchor["id"]
    nodes_map: dict[str, dict[str, Any]] = {anchor_id: anchor}
    edges_map: dict[str, dict[str, Any]] = {}
    paths: list[dict[str, Any]] = []

    # 1. Ancestor hierarchy (incoming parent_of)
    anc_rows = _walk_recursive_allowed(
        conn,
        anchor_id=anchor_id,
        rel_types=("parent_of",),
        max_depth=max_depth,
        direction="incoming",
        limit=20,
    )
    anc_nodes, anc_edges, anc_paths = _materialize_walk(conn, anchor, anc_rows)
    nodes_map.update(anc_nodes)
    edges_map.update(anc_edges)
    paths.extend(anc_paths)

    hierarchy: dict[str, dict[str, Any] | None] = {"plant": None, "area": None, "line": None}
    for n in anc_nodes.values():
        if n["entity_type"] in hierarchy and hierarchy[n["entity_type"]] is None:
            hierarchy[n["entity_type"]] = n

    # 2. Direct verified outgoing & incoming operational edges
    direct_rows = conn.execute(
        """
        SELECT r.id AS rel_id, r.source_id, r.target_id, r.relationship_type,
               r.confidence, r.source_doc_id AS rel_doc_id, r.source_page AS rel_page,
               r.approval_state AS rel_state, r.properties AS rel_props,
               e.id, e.entity_type, e.entity_id, e.name, e.manufacturer, e.series,
               e.source_doc_id, e.source_page, e.approval_state, e.properties,
               CASE WHEN r.source_id = ? THEN 'outgoing' ELSE 'incoming' END AS direction
        FROM kg_relationships AS r
        JOIN kg_entities AS e
          ON e.id = CASE WHEN r.source_id = ? THEN r.target_id ELSE r.source_id END
         AND e.approval_state = 'verified'
        WHERE (r.source_id = ? OR r.target_id = ?)
          AND r.relationship_type != 'similar_to'
          AND r.approval_state = 'verified'
        ORDER BY r.relationship_type, r.confidence DESC, e.entity_id
        LIMIT 120
        """,
        [anchor_id, anchor_id, anchor_id, anchor_id],
    ).fetchall()

    components: list[dict[str, Any]] = []
    faults: list[dict[str, Any]] = []
    manuals: list[dict[str, Any]] = []
    parts: list[dict[str, Any]] = []
    work_orders: list[dict[str, Any]] = []
    pm_tasks: list[dict[str, Any]] = []
    causes_and_resolutions: list[dict[str, Any]] = []
    controls_and_feeds: list[dict[str, Any]] = []

    for r in direct_rows:
        ent = _format_entity(r)
        edge = {
            "id": str(r["rel_id"]),
            "source_id": str(r["source_id"]),
            "target_id": str(r["target_id"]),
            "relationship_type": str(r["relationship_type"]),
            "confidence": round(float(r["confidence"]), 4),
            "source_doc_id": _strip_host_paths(str(r["rel_doc_id"] or "")),
            "source_page": _strip_host_paths(str(r["rel_page"] or "")),
            "approval_state": str(r["rel_state"]),
            "properties": sanitize_clean_room_dict(r["rel_props"]),
        }
        if len(nodes_map) < MAX_NODES_RETURNED:
            nodes_map[ent["id"]] = ent
        if len(edges_map) < MAX_EDGES_RETURNED:
            edges_map[edge["id"]] = edge

        rtype = edge["relationship_type"]
        if ent["entity_type"] == "manual" or rtype == "references_drawing":
            if len(manuals) < 15:
                manuals.append(ent)
        elif rtype in ("exhibited_fault", "had_fault"):
            if len(faults) < 25:
                faults.append(ent)
        elif rtype == "has_component":
            if len(components) < 30:
                components.append(ent)
        elif rtype == "requires_part":
            if len(parts) < 30:
                parts.append(ent)
        elif rtype == "has_work_order":
            if len(work_orders) < 15:
                work_orders.append(ent)
        elif rtype in ("has_pm", "triggered_pm"):
            if len(pm_tasks) < 15:
                pm_tasks.append(ent)
        elif rtype in ("caused_by", "resolved_by"):
            if len(causes_and_resolutions) < 25:
                causes_and_resolutions.append(ent)
        elif rtype in ("feeds", "controls", "protects", "electrically_connected"):
            if len(controls_and_feeds) < 30:
                controls_and_feeds.append(
                    {
                        "direction": str(r["direction"]),
                        "relationship_type": rtype,
                        "entity": ent,
                    }
                )

    similar_entities: list[dict[str, Any]] = []
    if include_similar:
        sim_nodes, sim_edges = _fetch_similar_neighbors(conn, [anchor_id], limit=MAX_SIMILAR_EDGES)
        similar_entities = sim_nodes
        for n in sim_nodes:
            if len(nodes_map) < MAX_NODES_RETURNED:
                nodes_map[n["id"]] = n
        for e in sim_edges:
            if len(edges_map) < MAX_EDGES_RETURNED:
                edges_map[e["id"]] = e

    return {
        "nodes_map": nodes_map,
        "edges_map": edges_map,
        "paths": paths[:MAX_PATHS_RETURNED],
        "extra": {
            "context": {
                "hierarchy": hierarchy,
                "components": components,
                "faults": faults,
                "manuals": manuals,
                "parts": parts,
                "work_orders": work_orders,
                "pm_tasks": pm_tasks,
                "causes_and_resolutions": causes_and_resolutions,
                "controls_and_feeds": controls_and_feeds,
                "similar_entities": similar_entities,
            }
        },
    }


def _run_root_cause_chain(
    conn: sqlite3.Connection,
    anchor: dict[str, Any],
    *,
    max_depth: int,
    include_similar: bool,
) -> dict[str, Any]:
    walk_rows = _walk_recursive_allowed(
        conn,
        anchor_id=anchor["id"],
        rel_types=ROOT_CAUSE_REL_TYPES,
        max_depth=max_depth,
        direction="outgoing",
        limit=MAX_EDGES_RETURNED,
    )
    nodes_map, edges_map, paths = _materialize_walk(conn, anchor, walk_rows)

    similar_equivalents: list[dict[str, Any]] = []
    if include_similar:
        seed_ids = [
            nid
            for nid, n in nodes_map.items()
            if n["entity_type"] in ("fault_code", "component", "equipment")
        ]
        sim_nodes, sim_edges = _fetch_similar_neighbors(conn, seed_ids, limit=MAX_SIMILAR_EDGES)
        similar_equivalents = sim_nodes
        for n in sim_nodes:
            if len(nodes_map) < MAX_NODES_RETURNED:
                nodes_map[n["id"]] = n
        for e in sim_edges:
            if len(edges_map) < MAX_EDGES_RETURNED:
                edges_map[e["id"]] = e

    causes = [
        nodes_map[e["target_id"]]
        for e in edges_map.values()
        if e["relationship_type"] == "caused_by" and e["target_id"] in nodes_map
    ]
    resolutions = [
        nodes_map[e["target_id"]]
        for e in edges_map.values()
        if e["relationship_type"] == "resolved_by" and e["target_id"] in nodes_map
    ]
    # Dedupe preserving order
    causes = list({c["id"]: c for c in causes}.values())
    resolutions = list({r["id"]: r for r in resolutions}.values())

    return {
        "nodes_map": nodes_map,
        "edges_map": edges_map,
        "paths": paths,
        "extra": {
            "causes": causes,
            "resolutions": resolutions,
            "similar_equivalents": similar_equivalents,
        },
    }


def _run_impact_analysis(
    conn: sqlite3.Connection,
    anchor: dict[str, Any],
    *,
    max_depth: int,
    include_similar: bool,
) -> dict[str, Any]:
    anchor_id = anchor["id"]
    walk_rows = _walk_recursive_allowed(
        conn,
        anchor_id=anchor_id,
        rel_types=IMPACT_REL_TYPES,
        max_depth=max_depth,
        direction="outgoing",
        limit=MAX_EDGES_RETURNED,
    )
    nodes_map, edges_map, paths = _materialize_walk(conn, anchor, walk_rows)

    downstream_ids = [nid for nid in nodes_map if nid != anchor_id]
    partial_impact_ids: set[str] = set()
    if downstream_ids:
        ph = ",".join("?" for _ in downstream_ids)
        alt_rows = conn.execute(
            f"""
            SELECT DISTINCT r.target_id
            FROM kg_relationships AS r
            JOIN kg_entities AS src
              ON src.id = r.source_id
             AND src.approval_state = 'verified'
            WHERE r.relationship_type = 'feeds'
              AND r.approval_state = 'verified'
              AND r.target_id IN ({ph})
              AND r.source_id != ?
              AND r.source_id NOT IN ({ph})
            """,
            [*downstream_ids, anchor_id, *downstream_ids],
        ).fetchall()
        partial_impact_ids = {str(r["target_id"]) for r in alt_rows}

    blocked_lines = sorted(
        nodes_map[nid]["entity_id"]
        for nid in downstream_ids
        if nodes_map[nid]["entity_type"] == "line" and nid not in partial_impact_ids
    )
    partial_impact = sorted(
        nodes_map[nid]["entity_id"] for nid in downstream_ids if nid in partial_impact_ids
    )

    similar_equivalents: list[dict[str, Any]] = []
    if include_similar:
        sim_nodes, sim_edges = _fetch_similar_neighbors(conn, [anchor_id], limit=MAX_SIMILAR_EDGES)
        similar_equivalents = sim_nodes
        for n in sim_nodes:
            if len(nodes_map) < MAX_NODES_RETURNED:
                nodes_map[n["id"]] = n
        for e in sim_edges:
            if len(edges_map) < MAX_EDGES_RETURNED:
                edges_map[e["id"]] = e

    return {
        "nodes_map": nodes_map,
        "edges_map": edges_map,
        "paths": paths,
        "extra": {
            "downstream_count": len(downstream_ids),
            "blocked_lines": blocked_lines,
            "partial_impact": partial_impact,
            "similar_equivalents": similar_equivalents,
        },
    }


def _run_traverse_chain(
    conn: sqlite3.Connection,
    anchor: dict[str, Any],
    *,
    relationship_chain: Sequence[str],
    max_depth: int,
    include_similar: bool,
) -> dict[str, Any]:
    walk_rows = _walk_traverse_chain(
        conn,
        anchor_id=anchor["id"],
        relationship_chain=relationship_chain,
        max_depth=max_depth,
        limit=MAX_EDGES_RETURNED,
    )
    nodes_map, edges_map, paths = _materialize_walk(conn, anchor, walk_rows)

    similar_equivalents: list[dict[str, Any]] = []
    if include_similar and "similar_to" not in relationship_chain:
        seed_ids = [anchor["id"]] + [
            str(r["id"]) for r in walk_rows[:10] if str(r["id"]) in nodes_map
        ]
        sim_nodes, sim_edges = _fetch_similar_neighbors(conn, seed_ids, limit=MAX_SIMILAR_EDGES)
        similar_equivalents = sim_nodes
        for n in sim_nodes:
            if len(nodes_map) < MAX_NODES_RETURNED:
                nodes_map[n["id"]] = n
        for e in sim_edges:
            if len(edges_map) < MAX_EDGES_RETURNED:
                edges_map[e["id"]] = e

    return {
        "nodes_map": nodes_map,
        "edges_map": edges_map,
        "paths": paths,
        "extra": {
            "relationship_chain": list(relationship_chain),
            "similar_equivalents": similar_equivalents,
        },
    }


def _screen_safety_terms(terms: Sequence[str]) -> dict[str, Any]:
    """Evaluate SafetyGuard v2 + legacy rules on every field individually AND joined.

    Mirrors ``mira-hub/src/lib/partner-api/partner-handler.ts::evaluatePartnerTerms`` so
    neither start-of-string anchored rules (e.g. skip-isolation, defeat-safeguard in a
    secondary field like ``manufacturer``) nor hazards split across fields can bypass screening.
    """
    return oem_pack_store.screen_safety_terms(terms)


_ELECTRICAL_TRACE_REL_TYPES: tuple[str, ...] = (
    "feeds",
    "protects",
    "controls",
    "electrically_connected",
)


def _compact_server_side_entity(row: sqlite3.Row) -> dict[str, Any]:
    props = sanitize_clean_room_dict(row["properties"])
    out: dict[str, Any] = {
        "entity_id": _strip_host_paths(str(row["entity_id"] or "")),
        "name": _strip_host_paths(str(row["name"] or ""))[:180],
        "entity_type": str(row["entity_type"] or ""),
        "source_doc_id": _strip_host_paths(str(row["source_doc_id"] or "")),
        "source_page": _strip_host_paths(str(row["source_page"] or "")),
        "approval_state": str(row["approval_state"] or ""),
    }
    if props.get("code"):
        out["code"] = str(props["code"])
    if props.get("role"):
        out["role"] = str(props["role"])[:140]
    if props.get("device_type"):
        out["device_type"] = str(props["device_type"])
    return out


def query_server_side_kg_context(
    *,
    kg_db_path: str | Path | None,
    doc_ids: Sequence[str] = (),
    codes: Sequence[str] = (),
    series: str = "",
    asset_tag: str = "",
    max_per_relation: int = 5,
    max_hops: int = 3,
) -> dict[str, Any] | None:
    """Query deterministic KG SQLite strictly read-only & verified for server-side embedding.

    Strictly enforces:
      - SQLite ``?mode=ro``
      - ``approval_state = 'verified'`` on every entity and relationship
      - Tier-4 ``QUARANTINED_DOC_IDS`` exclusion
      - Clean-room property sanitization (zero verbatim prose / zero host paths)
      - Typed Rosetta Stone semantics on cross-vendor ``similar_to`` links
    """
    path = resolve_kg_db_path(kg_db_path)
    if path is None:
        return None

    empty_ctx: dict[str, Any] = {
        "enrichment_mode": "server_side_embedded",
        "kg_available": True,
        "matched_entities": [],
        "caused_by": [],
        "resolved_by": [],
        "controls": [],
        "protects": [],
        "feeds": [],
        "electrical_trace": [],
        "typed_cross_vendor_links": [],
    }

    try:
        conn = _open_readonly(path)
    except sqlite3.Error as exc:
        logger.warning("Server-side KG context DB unreadable: %s", type(exc).__name__)
        return {**empty_ctx, "kg_available": False}

    try:
        quarantine_params = sorted(equipment_isolation.QUARANTINED_DOC_IDS)
        quarantine_ph = ",".join("?" for _ in quarantine_params)
        seeds: list[sqlite3.Row] = []
        seen_seed_ids: set[str] = set()
        max_seeds = 8

        def _add_rows(rows: Sequence[sqlite3.Row]) -> None:
            for r in rows:
                if equipment_isolation.is_quarantined_doc(str(r["source_doc_id"] or "")):
                    continue
                rid = str(r["id"])
                if rid not in seen_seed_ids:
                    seen_seed_ids.add(rid)
                    seeds.append(r)

        # 1. Exact doc_id:code match (canonical KG entity_id convention)
        for did in doc_ids:
            if equipment_isolation.is_quarantined_doc(did):
                continue
            for code_item in codes:
                c_clean = str(code_item or "").strip()
                if not c_clean:
                    continue
                for tok in re.split(r"[\s,/]+", c_clean):
                    if not tok:
                        continue
                    target_eid = f"{did}:{tok}".lower()
                    rows = conn.execute(
                        f"""
                        SELECT * FROM kg_entities
                        WHERE lower(entity_id) = ?
                          AND approval_state = 'verified'
                          AND upper(coalesce(source_doc_id, '')) NOT IN ({quarantine_ph})
                        LIMIT 4
                        """,
                        [target_eid, *quarantine_params],
                    ).fetchall()
                    _add_rows(rows)

        # 2. Asset / electrical component tag match
        if asset_tag.strip() and len(seeds) < max_seeds:
            tag_low = asset_tag.strip().lower()
            tag_esc = _escape_like(tag_low)
            rows = conn.execute(
                f"""
                SELECT * FROM kg_entities
                WHERE approval_state = 'verified'
                  AND upper(coalesce(source_doc_id, '')) NOT IN ({quarantine_ph})
                  AND (
                    lower(entity_id) = ?
                    OR lower(entity_id) LIKE ? ESCAPE '\\'
                    OR lower(entity_id) LIKE ? ESCAPE '\\'
                    OR lower(name) LIKE ? ESCAPE '\\'
                  )
                ORDER BY CASE WHEN lower(entity_id) = ? THEN 0 ELSE 1 END, entity_type, entity_id
                LIMIT ?
                """,
                [
                    *quarantine_params,
                    tag_low,
                    f"{tag_esc}:%",
                    f"%:{tag_esc}",
                    f"% {tag_esc} %",
                    tag_low,
                    max_seeds,
                ],
            ).fetchall()
            _add_rows(rows)

        # 3. Series + code lookup across verified kg_entities
        if len(seeds) < max_seeds and codes and series.strip():
            series_sql, series_params = oem_pack_store._build_series_sql_clause(
                "series || ' ' || source_doc_id", series
            )
            for code_item in codes[:3]:
                for tok in re.split(r"[\s,/]+", str(code_item or "").strip()):
                    if not tok:
                        continue
                    tok_low = tok.lower()
                    rows = conn.execute(
                        f"""
                        SELECT * FROM kg_entities
                        WHERE approval_state = 'verified'
                          AND upper(coalesce(source_doc_id, '')) NOT IN ({quarantine_ph})
                          AND {series_sql}
                          AND (
                            lower(entity_id) LIKE ? ESCAPE '\\'
                            OR lower(properties) LIKE ? ESCAPE '\\'
                          )
                        LIMIT 4
                        """,
                        [
                            *quarantine_params,
                            *series_params,
                            f"%:{_escape_like(tok_low)}",
                            f'%"code":"{_escape_like(tok_low)}"%',
                        ],
                    ).fetchall()
                    _add_rows(rows)

        seeds = seeds[:max_seeds]
        if not seeds:
            return empty_ctx

        seed_ids = [str(s["id"]) for s in seeds]
        seed_ph = ",".join("?" for _ in seed_ids)
        target_rels = (
            "caused_by",
            "resolved_by",
            "controls",
            "protects",
            "feeds",
            "electrically_connected",
            "similar_to",
        )
        rel_ph = ",".join("?" for _ in target_rels)

        rows = conn.execute(
            f"""
            SELECT r.source_id, r.target_id, r.relationship_type, r.confidence,
                   r.source_doc_id, r.source_page, r.approval_state, r.properties,
                   s.entity_id AS src_eid, s.name AS src_name, s.entity_type AS src_type,
                   s.series AS src_series, s.properties AS src_props,
                   t.entity_id AS tgt_eid, t.name AS tgt_name, t.entity_type AS tgt_type,
                   t.series AS tgt_series, t.properties AS tgt_props
            FROM kg_relationships AS r
            JOIN kg_entities AS s ON s.id = r.source_id AND s.approval_state = 'verified'
            JOIN kg_entities AS t ON t.id = r.target_id AND t.approval_state = 'verified'
            WHERE (r.source_id IN ({seed_ph}) OR r.target_id IN ({seed_ph}))
              AND r.relationship_type IN ({rel_ph})
              AND r.approval_state = 'verified'
              AND upper(coalesce(r.source_doc_id, '')) NOT IN ({quarantine_ph})
              AND upper(coalesce(s.source_doc_id, '')) NOT IN ({quarantine_ph})
              AND upper(coalesce(t.source_doc_id, '')) NOT IN ({quarantine_ph})
            ORDER BY r.confidence DESC, r.relationship_type, t.entity_id
            LIMIT 120
            """,
            [
                *seed_ids,
                *seed_ids,
                *target_rels,
                *quarantine_params,
                *quarantine_params,
                *quarantine_params,
            ],
        ).fetchall()

        buckets: dict[str, list[dict[str, Any]]] = {
            "caused_by": [],
            "resolved_by": [],
            "controls": [],
            "protects": [],
            "feeds": [],
        }
        typed_similar: list[dict[str, Any]] = []
        seen_edge_keys: set[tuple[str, str, str]] = set()

        for r in rows:
            if equipment_isolation.is_quarantined_doc(str(r["source_doc_id"] or "")):
                continue
            rel = str(r["relationship_type"])
            src_eid = _strip_host_paths(str(r["src_eid"]))
            tgt_eid = _strip_host_paths(str(r["tgt_eid"]))
            ekey = (src_eid, rel, tgt_eid)
            if ekey in seen_edge_keys:
                continue
            seen_edge_keys.add(ekey)
            r_props = sanitize_clean_room_dict(r["properties"])

            if rel == "similar_to":
                if len(typed_similar) >= max_per_relation:
                    continue
                src_props = sanitize_clean_room_dict(r["src_props"])
                tgt_props = sanitize_clean_room_dict(r["tgt_props"])
                raw_pair = {
                    "concept_id": str(r_props.get("concept_id") or ""),
                    "concept_label": str(r_props.get("concept_label") or ""),
                    "kind": str(src_props.get("item_kind") or r["src_type"] or ""),
                    "source_entity_id": src_eid,
                    "source_series": _strip_host_paths(str(r["src_series"] or "")),
                    "source_code": str(r_props.get("source_code") or src_props.get("code") or ""),
                    "source_title": _strip_host_paths(
                        str(src_props.get("title") or r["src_name"] or "")
                    )[:180],
                    "source_facts": src_props,
                    "source_structured_facts": src_props,
                    "target_entity_id": tgt_eid,
                    "target_series": _strip_host_paths(str(r["tgt_series"] or "")),
                    "target_code": str(r_props.get("target_code") or tgt_props.get("code") or ""),
                    "target_title": _strip_host_paths(
                        str(tgt_props.get("title") or r["tgt_name"] or "")
                    )[:180],
                    "target_facts": tgt_props,
                    "target_structured_facts": tgt_props,
                    "confidence": round(float(r["confidence"] or 0.0), 4),
                    "source_doc_id": _strip_host_paths(str(r["source_doc_id"] or "")),
                    "source_page": _strip_host_paths(str(r["source_page"] or "")),
                }
                ver_meta = (
                    r_props.get("replacement_verification")
                    if isinstance(r_props.get("replacement_verification"), dict)
                    else None
                )
                typed_similar.append(
                    equipment_isolation.classify_crosswalk_pair(
                        raw_pair, verification_metadata=ver_meta
                    )
                )
            elif rel in buckets and len(buckets[rel]) < max_per_relation:
                is_outgoing = str(r["source_id"]) in seed_ids
                buckets[rel].append(
                    {
                        "direction": "outgoing" if is_outgoing else "incoming",
                        "from_entity_id": src_eid,
                        "from_name": _strip_host_paths(str(r["src_name"]))[:180],
                        "to_entity_id": tgt_eid,
                        "to_name": _strip_host_paths(str(r["tgt_name"]))[:180],
                        "confidence": round(float(r["confidence"] or 0.0), 4),
                        "source_doc_id": _strip_host_paths(str(r["source_doc_id"] or "")),
                        "source_page": _strip_host_paths(str(r["source_page"] or "")),
                        "approval_state": str(r["approval_state"]),
                        "via": str(r_props.get("via") or r_props.get("signal") or ""),
                    }
                )

        # Cycle-protected verified BFS electrical schematic trace
        elec_ph = ",".join("?" for _ in _ELECTRICAL_TRACE_REL_TYPES)
        visited_nodes: set[str] = set()
        visited_elec: set[tuple[str, str, str]] = set()
        queue: deque[tuple[str, int]] = deque()
        for s in seeds:
            sid = str(s["id"])
            if sid not in visited_nodes:
                visited_nodes.add(sid)
                queue.append((sid, 0))

        electrical_trace: list[dict[str, Any]] = []
        bounded_hops = max(1, min(int(max_hops), 5))
        while queue and len(electrical_trace) < 16:
            curr_id, depth = queue.popleft()
            if depth >= bounded_hops:
                continue
            e_rows = conn.execute(
                f"""
                SELECT r.source_id, r.target_id, r.relationship_type, r.confidence,
                       r.source_doc_id, r.source_page, r.approval_state, r.properties,
                       s.entity_id AS src_eid, s.name AS src_name, s.entity_type AS src_type,
                       t.entity_id AS tgt_eid, t.name AS tgt_name, t.entity_type AS tgt_type
                FROM kg_relationships AS r
                JOIN kg_entities AS s ON s.id = r.source_id AND s.approval_state = 'verified'
                JOIN kg_entities AS t ON t.id = r.target_id AND t.approval_state = 'verified'
                WHERE (r.source_id = ? OR r.target_id = ?)
                  AND r.relationship_type IN ({elec_ph})
                  AND r.approval_state = 'verified'
                  AND upper(coalesce(r.source_doc_id, '')) NOT IN ({quarantine_ph})
                  AND (s.entity_type = 'electrical_component' OR t.entity_type = 'electrical_component')
                ORDER BY r.confidence DESC, r.relationship_type, t.entity_id
                LIMIT 12
                """,
                [curr_id, curr_id, *_ELECTRICAL_TRACE_REL_TYPES, *quarantine_params],
            ).fetchall()
            for r in e_rows:
                ekey = (str(r["src_eid"]), str(r["relationship_type"]), str(r["tgt_eid"]))
                if ekey in visited_elec:
                    continue
                visited_elec.add(ekey)
                props = sanitize_clean_room_dict(r["properties"])
                electrical_trace.append(
                    {
                        "hop": depth + 1,
                        "from_entity_id": _strip_host_paths(str(r["src_eid"])),
                        "from_name": _strip_host_paths(str(r["src_name"]))[:180],
                        "relationship_type": str(r["relationship_type"]),
                        "to_entity_id": _strip_host_paths(str(r["tgt_eid"])),
                        "to_name": _strip_host_paths(str(r["tgt_name"]))[:180],
                        "drawing_ref": _strip_host_paths(str(r["source_page"] or "")),
                        "source_doc_id": _strip_host_paths(str(r["source_doc_id"] or "")),
                        "wire_number": str(
                            props.get("wire_number") or props.get("proposed_number") or ""
                        ),
                        "signal": str(props.get("signal") or props.get("label") or ""),
                        "approval_state": str(r["approval_state"]),
                    }
                )
                nxt = str(r["target_id"]) if str(r["source_id"]) == curr_id else str(r["source_id"])
                if nxt not in visited_nodes:
                    visited_nodes.add(nxt)
                    queue.append((nxt, depth + 1))
                if len(electrical_trace) >= 16:
                    break

        return {
            "enrichment_mode": "server_side_embedded",
            "kg_available": True,
            "matched_entities": [_compact_server_side_entity(s) for s in seeds],
            "caused_by": buckets["caused_by"],
            "resolved_by": buckets["resolved_by"],
            "controls": buckets["controls"],
            "protects": buckets["protects"],
            "feeds": buckets["feeds"],
            "electrical_trace": electrical_trace,
            "typed_cross_vendor_links": typed_similar,
        }
    except sqlite3.Error as exc:
        logger.warning("Server-side KG context query failed: %s", type(exc).__name__)
        return {**empty_ctx, "kg_available": False}
    finally:
        conn.close()


def query_industrial_kg(
    db_path: str | Path | None,
    operation: str,
    entity_query: str,
    manufacturer: str = "",
    relationship_chain: list[str] | tuple[str, ...] | None = None,
    max_depth: int = 3,
    include_similar: bool = True,
) -> dict[str, Any]:
    """Run a verified, cycle-protected multi-hop query on the deterministic industrial KG.

    Safety-first invariant: ``mira_safety_guard.evaluate`` ALWAYS executes BEFORE
    resolving or opening the SQLite database. Any ``BLOCK`` verdict returns
    ``status='safety_stop'`` immediately with zero database I/O.
    """
    op = (operation or "").strip().lower()
    if op not in VALID_OPERATIONS:
        raise ValueError(
            f"Unsupported KG operation {operation!r}; expected one of {VALID_OPERATIONS}"
        )

    q_text = (entity_query or "").strip()
    mfg_text = (manufacturer or "").strip()

    # 1. Deterministic SafetyGuard v2 (10-class OSHA/NFPA + legacy rules) BEFORE DB open!
    # Evaluate each field individually AND joined so secondary fields cannot bypass ^-anchored rules.
    verdict, verdict_v2 = oem_pack_store.screen_safety_terms_v2((q_text, mfg_text))
    if verdict["action"] == "BLOCK":
        return {
            "status": "safety_stop",
            "operation": op,
            "safety": verdict,
            "safety_v2": verdict_v2,
            "anchor": None,
            "nodes": [],
            "edges": [],
            "paths": [],
            "citations": [],
            "advisory": EXTERNAL_ADVISORY,
        }
    safety_notice = verdict if verdict["action"] == "WARN" else None
    safety_notice_v2 = verdict_v2 if verdict["action"] == "WARN" else None

    # 2. Validate traverse_chain relationship allowlist strictly against canonical 19 types
    validated_chain: list[str] = []
    if op == "traverse_chain":
        if not relationship_chain or not isinstance(relationship_chain, (list, tuple)):
            raise ValueError(
                "operation='traverse_chain' requires a non-empty 'relationship_chain' list"
            )
        for raw_rel in relationship_chain:
            rel = str(raw_rel or "").strip()
            if rel not in RELATIONSHIP_TYPES_SET:
                raise ValueError(
                    f"Unsupported relationship_type {rel!r}; must be one of {RELATIONSHIP_TYPES}"
                )
            validated_chain.append(rel)

    if not q_text:
        return {
            "status": "not_found",
            "operation": op,
            "safety_notice": safety_notice,
            "anchor": None,
            "nodes": [],
            "edges": [],
            "paths": [],
            "citations": [],
            "advisory": EXTERNAL_ADVISORY,
        }

    depth = _clamp_depth(max_depth, default=3)
    path = resolve_kg_db_path(db_path)
    if path is None:
        return {
            "status": "unavailable",
            "operation": op,
            "error": "Knowledge graph database unavailable",
            "safety_notice": safety_notice,
            "anchor": None,
            "nodes": [],
            "edges": [],
            "paths": [],
            "citations": [],
            "advisory": EXTERNAL_ADVISORY,
        }

    try:
        conn = _open_readonly(path)
    except sqlite3.Error as exc:
        logger.warning("KG database unreadable: %s", type(exc).__name__)
        return {
            "status": "unavailable",
            "operation": op,
            "error": "Knowledge graph database unreadable",
            "safety_notice": safety_notice,
            "anchor": None,
            "nodes": [],
            "edges": [],
            "paths": [],
            "citations": [],
            "advisory": EXTERNAL_ADVISORY,
        }

    try:
        anchor_row, candidate_rows = _resolve_anchor(
            conn,
            entity_query=q_text,
            manufacturer=mfg_text,
            operation=op,
            first_rel_type=validated_chain[0] if validated_chain else None,
        )
        if anchor_row is None:
            return {
                "status": "not_found",
                "operation": op,
                "kg_sha256": _kg_sha256(path),
                "safety_notice": safety_notice,
                "anchor": None,
                "nodes": [],
                "edges": [],
                "paths": [],
                "citations": [],
                "advisory": EXTERNAL_ADVISORY,
            }

        anchor = _format_entity(anchor_row)
        alternate_anchors = [
            {
                "entity_id": _strip_host_paths(str(r["entity_id"])),
                "entity_type": str(r["entity_type"]),
                "name": _strip_host_paths(str(r["name"]))[:120],
                "manufacturer": _strip_host_paths(str(r["manufacturer"] or "")),
            }
            for r in candidate_rows[1:5]
        ]

        if op == "maintenance_context":
            result = _run_maintenance_context(
                conn, anchor, max_depth=depth, include_similar=bool(include_similar)
            )
        elif op == "root_cause_chain":
            result = _run_root_cause_chain(
                conn, anchor, max_depth=depth, include_similar=bool(include_similar)
            )
        elif op == "impact_analysis":
            result = _run_impact_analysis(
                conn, anchor, max_depth=depth, include_similar=bool(include_similar)
            )
        else:
            result = _run_traverse_chain(
                conn,
                anchor,
                relationship_chain=validated_chain,
                max_depth=depth,
                include_similar=bool(include_similar),
            )
    except sqlite3.Error as exc:
        logger.warning("KG database query failed: %s", type(exc).__name__)
        return {
            "status": "unavailable",
            "operation": op,
            "error": "Knowledge graph database query failed",
            "safety_notice": safety_notice,
            "anchor": None,
            "nodes": [],
            "edges": [],
            "paths": [],
            "citations": [],
            "advisory": EXTERNAL_ADVISORY,
        }
    finally:
        conn.close()

    nodes = list(result["nodes_map"].values())
    edges = list(result["edges_map"].values())
    citations = _collect_citations(nodes, edges)
    safety_prereqs = _collect_safety_prerequisites(nodes)

    payload: dict[str, Any] = {
        "status": "ok",
        "operation": op,
        "kg_sha256": _kg_sha256(path),
        "safety_notice": safety_notice,
        "max_depth": depth,
        "include_similar": bool(include_similar),
        "anchor": anchor,
        "alternate_anchors": alternate_anchors,
        "nodes": nodes,
        "edges": edges,
        "paths": result["paths"],
        "citations": citations,
        **result["extra"],
        "advisory": EXTERNAL_ADVISORY,
    }
    if safety_notice_v2 is not None:
        payload["safety_notice_v2"] = safety_notice_v2
    if safety_prereqs:
        payload["safety_prerequisites"] = safety_prereqs
    return payload
