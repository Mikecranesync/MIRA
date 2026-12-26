"""Local SQLite episodic equipment memory store for FactoryLM Cortex.

Stores verified maintenance resolutions keyed by ``asset_id``, ``fault_code``,
and ``uns_path`` so tiny local models retain persistent plant experience across
sessions without cloud dependencies.
"""

from __future__ import annotations

import os
import re
import sqlite3
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

_TOKEN_RE = re.compile(r"[a-z0-9]+")


def _default_episodes_db_path() -> Path:
    env_path = os.environ.get("CORTEX_EPISODES_DB")
    if env_path:
        return Path(env_path).expanduser()
    repo_root = Path(__file__).resolve().parents[2]
    return repo_root / ".planning" / "cortex_episodes.db"


class EpisodicMemoryStore:
    """Thread-safe local SQLite store for equipment fault/resolution episodes."""

    def __init__(self, db_path: str | Path | None = None) -> None:
        self.db_path = Path(db_path) if db_path is not None else _default_episodes_db_path()
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=5.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        return conn

    def _init_schema(self) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS episodes (
                    id TEXT PRIMARY KEY,
                    asset_id TEXT NOT NULL,
                    fault_code TEXT NOT NULL,
                    uns_path TEXT NOT NULL DEFAULT '',
                    symptom TEXT NOT NULL DEFAULT '',
                    resolution TEXT NOT NULL,
                    verified INTEGER NOT NULL DEFAULT 1,
                    confidence REAL NOT NULL DEFAULT 1.0,
                    source TEXT NOT NULL DEFAULT 'operator',
                    created_at TEXT NOT NULL
                )
                """
            )
            conn.execute("CREATE INDEX IF NOT EXISTS idx_episodes_asset ON episodes(asset_id)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_episodes_fault ON episodes(fault_code)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_episodes_uns ON episodes(uns_path)")

    @staticmethod
    def _row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "asset_id": row["asset_id"],
            "fault_code": row["fault_code"],
            "uns_path": row["uns_path"],
            "symptom": row["symptom"],
            "resolution": row["resolution"],
            "verified": bool(row["verified"]),
            "confidence": float(row["confidence"]),
            "source": row["source"],
            "created_at": row["created_at"],
        }

    def record(
        self,
        *,
        asset_id: str,
        fault_code: str,
        resolution: str,
        uns_path: str = "",
        symptom: str = "",
        verified: bool = True,
        confidence: float = 1.0,
        source: str = "operator",
    ) -> dict[str, Any]:
        """Persist a verified maintenance resolution episode."""
        ep_id = str(uuid.uuid4())
        now = datetime.now(timezone.utc).isoformat()
        clean_asset = (asset_id or "UNKNOWN_ASSET").strip()
        clean_fault = (fault_code or "").strip().upper()
        clean_uns = (uns_path or "").strip()
        clean_symptom = (symptom or "").strip()
        clean_res = (resolution or "").strip()
        if not clean_res:
            raise ValueError("resolution must not be empty")

        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO episodes (
                    id, asset_id, fault_code, uns_path, symptom,
                    resolution, verified, confidence, source, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    ep_id,
                    clean_asset,
                    clean_fault,
                    clean_uns,
                    clean_symptom,
                    clean_res,
                    1 if verified else 0,
                    max(0.0, min(1.0, float(confidence))),
                    source.strip() or "operator",
                    now,
                ),
            )
        return {
            "id": ep_id,
            "asset_id": clean_asset,
            "fault_code": clean_fault,
            "uns_path": clean_uns,
            "symptom": clean_symptom,
            "resolution": clean_res,
            "verified": bool(verified),
            "confidence": max(0.0, min(1.0, float(confidence))),
            "source": source.strip() or "operator",
            "created_at": now,
            "stored": True,
        }

    def recall(
        self,
        *,
        asset_id: str = "",
        fault_code: str = "",
        uns_path: str = "",
        query: str = "",
        limit: int = 5,
    ) -> list[dict[str, Any]]:
        """Recall matching equipment episodes ranked by exact key + token overlap."""
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM episodes ORDER BY verified DESC, created_at DESC LIMIT 200"
            ).fetchall()

        if not rows:
            return []

        norm_asset = asset_id.strip().lower()
        norm_fault = fault_code.strip().lower()
        norm_uns = uns_path.strip().lower()
        query_tokens = {t for t in _TOKEN_RE.findall(query.lower()) if len(t) >= 3}

        scored: list[tuple[float, dict[str, Any]]] = []
        for row in rows:
            ep = self._row_to_dict(row)
            score = 0.0
            ep_asset = ep["asset_id"].lower()
            ep_fault = ep["fault_code"].lower()
            ep_uns = ep["uns_path"].lower()

            if norm_asset and ep_asset == norm_asset:
                score += 4.0
            elif norm_asset and (norm_asset in ep_asset or ep_asset in norm_asset):
                score += 2.0

            if (
                norm_fault
                and ep_fault
                and (ep_fault == norm_fault or ep_fault.lstrip("f0") == norm_fault.lstrip("f0"))
            ):
                score += 4.0

            if norm_uns and ep_uns and (norm_uns in ep_uns or ep_uns in norm_uns):
                score += 3.0

            if query_tokens:
                hay = f"{ep_asset} {ep_fault} {ep_uns} {ep['symptom']} {ep['resolution']}".lower()
                hay_tokens = set(_TOKEN_RE.findall(hay))
                overlap = len(query_tokens & hay_tokens)
                score += min(3.0, overlap * 0.6)

            if score <= 0.0:
                continue
            if ep["verified"]:
                score += 0.5
            ep["match_score"] = round(score, 2)
            scored.append((score, ep))

        scored.sort(key=lambda item: (-item[0], item[1]["created_at"]), reverse=False)
        return [ep for _, ep in scored[: max(1, limit)]]

    def list_episodes(self, limit: int = 50) -> list[dict[str, Any]]:
        """Return most recent recorded episodes."""
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM episodes ORDER BY created_at DESC LIMIT ?",
                (max(1, limit),),
            ).fetchall()
        return [self._row_to_dict(r) for r in rows]

    def clear(self) -> None:
        """Delete all episodes (intended for unit tests)."""
        with self._lock, self._connect() as conn:
            conn.execute("DELETE FROM episodes")
