"""Read-only, safety-gated OEM technical bulletins store for mira-mcp.

Consumes official, zero-login government and OEM technical advisories
produced by ``tools/poll_oem_bulletins.py`` (JSON snapshot or injected DB
query callable backed by ``oem_bulletins``, migration 123).

Design contract (Equipment Intelligence Handoff Plan — Lane 2 / PR 5C-2):
  - Stdlib-only plus ``mira_safety_guard.evaluate``; zero extra runtime deps.
  - Safety-first: every query is screened by ``mira_safety_guard.evaluate``
    BEFORE any filesystem or database read. A ``BLOCK`` verdict returns
    ``status="safety_stop"`` immediately without touching storage; if the
    safety guard cannot be imported, lookup fails closed.
  - Clean-room projection: emits only validated ``update_advisory_only``
    metadata and strict ``https://`` official URLs — never OEM manual prose
    or unvalidated fields.
  - Fail-open with sanitized errors: missing store, ``42P01`` missing table,
    or read errors return ``status="unavailable"`` with empty ``bulletins``
    and never leak raw file paths or database errors under ``external_readonly``.
"""

from __future__ import annotations

import json
import logging
import os
import re
import sys
from collections.abc import Callable, Iterable, Mapping
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

logger = logging.getLogger(__name__)

BULLETIN_POLICY = "update_advisory_only"
EXTERNAL_ADVISORY = (
    "Official Source Advisory (update_advisory_only). Sourced from official "
    "OEM or government feeds; does not replace verified OEM manuals or site "
    "lockout/tagout procedures."
)

DEFAULT_LIMIT = 5
MAX_LIMIT = 20

VALID_ADVISORY_TYPES = frozenset(
    {"recall", "safety_bulletin", "firmware_advisory", "security_advisory"}
)
VALID_SEVERITIES = frozenset({"critical", "high", "medium", "low", "info"})
VALID_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,127}$")
_CONTROL_OR_SPACE_RE = re.compile(r"[\x00-\x1f\x7f\s]")
_TOKEN_SEP_RE = re.compile(r"[^a-z0-9]+")


def _load_safety_evaluator() -> Callable[[str], Mapping[str, Any]] | None:
    """Import ``mira_safety_guard.evaluate``, resolving the monorepo path if needed."""
    try:
        from mira_safety_guard import evaluate  # type: ignore[import-not-found]

        return evaluate
    except Exception:
        try:
            parents = Path(__file__).resolve().parents
            if len(parents) < 2:
                return None
            pkg_dir = parents[1] / "packages" / "mira-safety-guard" / "python"
            if pkg_dir.is_dir():
                pkg_str = str(pkg_dir)
                if pkg_str not in sys.path:
                    sys.path.insert(0, pkg_str)
                from mira_safety_guard import evaluate  # type: ignore[import-not-found]

                return evaluate
        except Exception:
            return None
        return None


def _fail_closed_verdict(reason: str = "safety_guard_unavailable") -> dict[str, Any]:
    return {
        "action": "BLOCK",
        "hazard_class": reason,
        "standard_ref": None,
        "message": "Safety screening module unavailable; advisory lookup blocked.",
        "matched_rules": [reason],
    }


def _evaluate_safety(text: str) -> dict[str, Any]:
    """Run deterministic safety screening; fail closed if the guard cannot load or raises."""
    evaluator = _load_safety_evaluator()
    if evaluator is None:
        return _fail_closed_verdict("safety_guard_unavailable")
    try:
        verdict = evaluator(text)
    except Exception:
        logger.warning("Safety guard evaluation failed; failing closed")
        return _fail_closed_verdict("safety_guard_error")
    if not isinstance(verdict, Mapping):
        return _fail_closed_verdict("safety_guard_invalid_verdict")
    return {
        "action": str(verdict.get("action", "BLOCK")),
        "hazard_class": verdict.get("hazard_class"),
        "standard_ref": verdict.get("standard_ref"),
        "message": str(verdict.get("message", "")),
        "matched_rules": list(verdict.get("matched_rules", [])),
    }


def sanitize_https_url(raw: Any) -> str | None:
    """Return a clean ``https://`` URL with a non-empty hostname and no userinfo."""
    if not isinstance(raw, str):
        return None
    trimmed = raw.strip()
    if not trimmed or _CONTROL_OR_SPACE_RE.search(trimmed):
        return None
    parsed = urlsplit(trimmed)
    if (
        parsed.scheme.lower() != "https"
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
    ):
        return None
    return trimmed


def _clamp_text(raw: Any, max_len: int) -> str:
    if not isinstance(raw, str):
        return ""
    compact = " ".join(raw.split())
    if len(compact) <= max_len:
        return compact
    return f"{compact[: max_len - 1].rstrip()}…"


def _normalize_iso(raw: Any) -> str | None:
    parsed: datetime
    if isinstance(raw, datetime):
        parsed = raw
    elif isinstance(raw, str):
        trimmed = raw.strip()
        if not trimmed:
            return None
        candidate = trimmed[:-1] + "+00:00" if trimmed.endswith("Z") else trimmed
        try:
            parsed = datetime.fromisoformat(candidate)
        except ValueError:
            return None
    else:
        return None

    try:
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        utc_dt = parsed.astimezone(timezone.utc)
    except (ValueError, OverflowError):
        return None
    return utc_dt.isoformat()


def _normalize_slugs(raw: Any) -> list[str]:
    if not isinstance(raw, (list, tuple)):
        return []
    seen: set[str] = set()
    out: list[str] = []
    for entry in raw:
        if not isinstance(entry, str):
            continue
        slug = entry.strip().lower()
        if VALID_SLUG_RE.match(slug) and slug not in seen:
            seen.add(slug)
            out.append(slug)
    return out


def normalize_bulletin(row: Mapping[str, Any]) -> dict[str, Any] | None:
    """Project a raw bulletin record into the clean-room external schema."""
    if not isinstance(row, Mapping):
        return None

    bulletin_id = _clamp_text(row.get("bulletin_id") or row.get("bulletinId"), 128)
    source_feed = _clamp_text(row.get("source_feed") or row.get("sourceFeed"), 64)
    external_id = _clamp_text(row.get("external_id") or row.get("externalId"), 256)
    manufacturer = _clamp_text(row.get("manufacturer"), 120)
    title = _clamp_text(row.get("title"), 240)
    summary = _clamp_text(row.get("summary"), 480)
    official_url = sanitize_https_url(row.get("official_url") or row.get("officialUrl"))
    published_at = _normalize_iso(row.get("published_at") or row.get("publishedAt"))

    advisory_type = str(row.get("advisory_type") or row.get("advisoryType") or "").strip()
    raw_severity = str(row.get("severity") or "info").strip().lower()

    if (
        not bulletin_id
        or not source_feed
        or not manufacturer
        or not title
        or official_url is None
        or published_at is None
    ):
        return None
    if advisory_type not in VALID_ADVISORY_TYPES:
        return None

    severity = raw_severity if raw_severity in VALID_SEVERITIES else "info"
    return {
        "bulletin_id": bulletin_id,
        "source_feed": source_feed,
        "external_id": external_id or bulletin_id,
        "advisory_type": advisory_type,
        "severity": severity,
        "manufacturer": manufacturer,
        "matched_slugs": _normalize_slugs(row.get("matched_slugs") or row.get("matchedSlugs")),
        "title": title,
        "summary": summary,
        "official_url": official_url,
        "published_at": published_at,
        "policy": BULLETIN_POLICY,
    }


def _parse_utc_timestamp(raw: str) -> float:
    candidate = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
    parsed = datetime.fromisoformat(candidate)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc).timestamp()


def _clamp_limit(limit: Any) -> int:
    if isinstance(limit, bool) or not isinstance(limit, int):
        return DEFAULT_LIMIT
    return max(1, min(MAX_LIMIT, limit))


def _fold_text(value: str) -> str:
    return _TOKEN_SEP_RE.sub(" ", value.lower()).strip()


def _token_contains(needle: str, haystack: str) -> bool:
    return f" {needle} " in f" {haystack} "


def _matches_query(
    item: Mapping[str, Any],
    *,
    slug_norm: str,
    mfr_fold: str,
    model_fold: str,
) -> bool:
    slugs = item.get("matched_slugs", [])
    if slug_norm and slug_norm not in slugs:
        return False

    slug_haystack = " ".join(_fold_text(s) for s in slugs)
    mfr_haystack = f"{_fold_text(str(item.get('manufacturer', '')))} {slug_haystack}".strip()
    if mfr_fold and not _token_contains(mfr_fold, mfr_haystack):
        return False

    if model_fold:
        model_haystack = " ".join(
            [
                slug_haystack,
                _fold_text(str(item.get("title", ""))),
                _fold_text(str(item.get("summary", ""))),
            ]
        )
        if not _token_contains(model_fold, model_haystack):
            return False

    return True


def _load_rows_from_json(path: Path) -> list[Mapping[str, Any]]:
    raw_text = path.read_text(encoding="utf-8")
    payload = json.loads(raw_text)
    if isinstance(payload, list):
        return [item for item in payload if isinstance(item, Mapping)]
    if isinstance(payload, Mapping):
        bulletins = payload.get("bulletins")
        if isinstance(bulletins, list):
            return [item for item in bulletins if isinstance(item, Mapping)]
    raise ValueError("Invalid OEM bulletins JSON payload structure")


def lookup_oem_bulletins(
    manufacturer: str = "",
    model: str = "",
    slug: str = "",
    limit: int = DEFAULT_LIMIT,
    *,
    json_path: str | Path | None = None,
    query_fn: Callable[[], Iterable[Mapping[str, Any]]] | None = None,
    external_readonly: bool = True,
) -> dict[str, Any]:
    """Search active OEM technical bulletins with safety screening and fail-open behavior.

    Runs ``mira_safety_guard.evaluate`` BEFORE touching any file or DB reader.
    Supports either an injected ``query_fn`` (e.g. Postgres ``oem_bulletins``
    reader) or a JSON snapshot written by ``tools/poll_oem_bulletins.py``
    (via ``json_path`` or ``MIRA_OEM_BULLETINS_JSON``).
    """
    mfr_clean = manufacturer.strip() if isinstance(manufacturer, str) else ""
    model_clean = model.strip() if isinstance(model, str) else ""
    slug_clean = slug.strip().lower() if isinstance(slug, str) else ""

    screen_text = " ".join(part for part in (mfr_clean, model_clean, slug_clean) if part)
    verdict = _evaluate_safety(screen_text)
    if verdict["action"] not in ("ALLOW", "WARN"):
        return {
            "status": "safety_stop",
            "policy": BULLETIN_POLICY,
            "advisory": EXTERNAL_ADVISORY,
            "safety_verdict": verdict,
            "count": 0,
            "total_matched": 0,
            "bulletins": [],
        }

    clamped_limit = _clamp_limit(limit)
    base_meta: dict[str, Any] = {
        "policy": BULLETIN_POLICY,
        "advisory": EXTERNAL_ADVISORY,
        "query": {
            "manufacturer": mfr_clean,
            "model": model_clean,
            "slug": slug_clean,
            "limit": clamped_limit,
        },
    }
    if verdict["action"] == "WARN":
        base_meta["safety_notice"] = verdict

    if slug_clean and not VALID_SLUG_RE.match(slug_clean):
        return {
            "status": "ok",
            **base_meta,
            "count": 0,
            "total_matched": 0,
            "bulletins": [],
        }

    raw_rows: list[Mapping[str, Any]]
    try:
        if query_fn is not None:
            raw_rows = list(query_fn())
        else:
            configured = (
                str(json_path)
                if json_path is not None
                else os.environ.get("MIRA_OEM_BULLETINS_JSON", "").strip()
            )
            if not configured:
                return {
                    "status": "unavailable",
                    "reason": "bulletins_store_not_configured",
                    **base_meta,
                    "count": 0,
                    "total_matched": 0,
                    "bulletins": [],
                }
            resolved_path = Path(configured)
            if not resolved_path.is_file():
                return {
                    "status": "unavailable",
                    "reason": "bulletins_store_not_found",
                    **base_meta,
                    "count": 0,
                    "total_matched": 0,
                    "bulletins": [],
                }
            raw_rows = _load_rows_from_json(resolved_path)
    except Exception as exc:
        logger.warning("OEM bulletins lookup failed open: %s", type(exc).__name__)
        unavailable: dict[str, Any] = {
            "status": "unavailable",
            "reason": "bulletins_store_unavailable",
            **base_meta,
            "count": 0,
            "total_matched": 0,
            "bulletins": [],
        }
        if not external_readonly:
            unavailable["detail"] = type(exc).__name__
        return unavailable

    mfr_fold = _fold_text(mfr_clean)
    model_fold = _fold_text(model_clean)

    matched: list[dict[str, Any]] = []
    for raw in raw_rows:
        item = normalize_bulletin(raw)
        if item is None:
            continue
        if _matches_query(
            item,
            slug_norm=slug_clean,
            mfr_fold=mfr_fold,
            model_fold=model_fold,
        ):
            matched.append(item)

    matched.sort(key=lambda b: (-_parse_utc_timestamp(b["published_at"]), b["bulletin_id"]))
    selected = matched[:clamped_limit]

    return {
        "status": "ok",
        **base_meta,
        "count": len(selected),
        "total_matched": len(matched),
        "bulletins": selected,
    }
