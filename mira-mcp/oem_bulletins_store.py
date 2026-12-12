"""Read-only exact-model OEM bulletin lookup for the external MCP profile."""

from __future__ import annotations

import os
import re
import time
from collections import OrderedDict
from collections.abc import Callable
from datetime import date, datetime
from typing import Any

_TTL_SECONDS = 15 * 60
_MAX_KEYS = 256
_SLUG = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
_MANUFACTURER = re.compile(r"[a-z0-9]+(?:[ -][a-z0-9]+)*")
_MANUFACTURER_ALIASES = {
    "allen-bradley": "rockwell automation",
    "allen bradley": "rockwell automation",
    "automation direct": "automationdirect",
    "schneider": "schneider electric",
}
# These catalog slug prefixes differ from the advisory table's manufacturer name.
_MANUFACTURER_SLUG_PREFIXES = {
    "automationdirect": ("automationdirect", "durapulse"),
    "rockwell automation": ("allen-bradley",),
    "schneider electric": ("schneider", "schneider-altivar"),
}
EXTERNAL_ADVISORY = (
    "Confirm the bulletin applies to the exact model, revision and serial range. "
    "Follow site safety procedures and the official OEM advisory."
)

_QUERY = """
    SELECT title, official_url, published_at
    FROM oem_bulletins
    WHERE is_active AND matched_slugs && %s::text[]
      AND (%s = '' OR lower(manufacturer) = %s)
    ORDER BY published_at DESC, bulletin_id
    LIMIT 5
"""


def _evaluate(text: str) -> dict[str, Any]:
    from mira_safety_guard import evaluate

    return dict(evaluate(text))


def _read_bulletins(slug: str, manufacturer: str) -> list[tuple[str, str, datetime]]:
    url = os.environ.get("NEON_DATABASE_URL")
    if not url:
        return []
    import psycopg

    candidates = [slug]
    if manufacturer:
        prefixes = _MANUFACTURER_SLUG_PREFIXES.get(manufacturer, (manufacturer.replace(" ", "-"),))
        candidates.extend(
            f"{prefix}-{slug}" for prefix in prefixes if not slug.startswith(prefix + "-")
        )
    with psycopg.connect(
        url,
        connect_timeout=2,
        options="-c default_transaction_read_only=on -c statement_timeout=750",
    ) as conn:
        return conn.execute(_QUERY, (candidates, manufacturer, manufacturer)).fetchall()


class OemBulletinStore:
    def __init__(
        self,
        read: Callable = _read_bulletins,
        evaluate: Callable = _evaluate,
        now: Callable[[], float] = time.monotonic,
    ):
        self._read = read
        self._evaluate = evaluate
        self._now = now
        self._cache: OrderedDict[tuple[str, str], tuple[float, list[dict[str, str]]]] = (
            OrderedDict()
        )

    def lookup(self, manufacturer: str = "", model: str = "", limit: int = 5) -> dict:
        if not isinstance(manufacturer, str) or not isinstance(model, str):
            return {"bulletins": [], "advisory": EXTERNAL_ADVISORY}
        try:
            verdict = self._evaluate(f"{manufacturer} {model}".strip())
        except Exception:
            return {"bulletins": [], "advisory": EXTERNAL_ADVISORY}
        if verdict.get("action") != "ALLOW":
            return {"bulletins": [], "advisory": verdict.get("message") or EXTERNAL_ADVISORY}

        slug = "-".join(model.strip().lower().split())
        manufacturer = " ".join(manufacturer.lower().split())
        manufacturer = _MANUFACTURER_ALIASES.get(manufacturer, manufacturer)
        if not (
            len(slug) <= 80
            and _SLUG.fullmatch(slug)
            and len(manufacturer) <= 80
            and (not manufacturer or _MANUFACTURER.fullmatch(manufacturer))
            and type(limit) is int
            and limit > 0
        ):
            return {"bulletins": [], "advisory": EXTERNAL_ADVISORY}
        key = (slug, manufacturer)
        entry = self._cache.get(key)
        if entry is None or entry[0] <= self._now():
            self._cache.pop(key, None)
            try:
                rows = self._read(slug, manufacturer)
                projected = [
                    {
                        "title": title,
                        "official_url": official_url,
                        "published_at": published_at.isoformat(),
                    }
                    for title, official_url, published_at in rows
                    if official_url.startswith("https://") and isinstance(published_at, date)
                ]
            except Exception:
                projected = []
            entry = (self._now() + _TTL_SECONDS, projected)
            self._cache[key] = entry
            if len(self._cache) > _MAX_KEYS:
                self._cache.popitem(last=False)
        return {
            "bulletins": [row.copy() for row in entry[1][: min(limit, 5)]],
            "advisory": EXTERNAL_ADVISORY,
        }


_store = OemBulletinStore()


def lookup_oem_bulletins(manufacturer: str = "", model: str = "", limit: int = 5) -> dict:
    """Return current official notices for a model and manufacturer or an exact slug."""
    return _store.lookup(manufacturer, model, limit)
