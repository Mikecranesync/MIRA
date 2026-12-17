"""Persistent SQLite WAL session and structured Maintenance Work Packet store for MIRA Voice."""

from __future__ import annotations

import hashlib
import json
import sqlite3
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


def hash_caller_phone(phone: str) -> str:
    """Hash caller phone number so raw PII is never stored in work-packet logs."""
    raw = (phone or "anonymous").strip()
    return hashlib.sha256(f"mira-voice:{raw}".encode("utf-8")).hexdigest()[:16]


@dataclass
class VoiceTurnRecord:
    turn_index: int
    caller_raw: str
    caller_normalized: str
    spoken_reply: str
    safety_action: str
    ttft_ms: float
    retrieval_ms: float
    safety_ms: float
    estimated_cost_usd: float
    interrupted: bool = False
    citations: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class WorkPacket:
    call_sid: str
    caller_hash: str
    manufacturer: str = ""
    model: str = ""
    model_confirmed: bool = False
    observed_symptoms: list[str] = field(default_factory=list)
    fault_codes: list[str] = field(default_factory=list)
    confirmed_facts: list[str] = field(default_factory=list)
    inferred_causes: list[str] = field(default_factory=list)
    recommended_actions: list[str] = field(default_factory=list)
    safety_events: list[dict[str, Any]] = field(default_factory=list)
    citations: list[dict[str, Any]] = field(default_factory=list)
    sms_consent: bool = False
    escalated: bool = False
    escalation_reason: str = ""
    turn_count: int = 0
    total_estimated_cost_usd: float = 0.0
    mean_ttft_ms: float = 0.0
    updated_at: float = field(default_factory=time.time)

    def to_dict(self) -> dict[str, Any]:
        return {
            "call_sid": self.call_sid,
            "caller_hash": self.caller_hash,
            "equipment": {
                "manufacturer": self.manufacturer,
                "model": self.model,
                "confirmed": self.model_confirmed,
            },
            "observed_symptoms": self.observed_symptoms,
            "fault_codes": self.fault_codes,
            "confirmed_facts": self.confirmed_facts,
            "inferred_causes": self.inferred_causes,
            "recommended_actions": self.recommended_actions,
            "safety_events": self.safety_events,
            "citations": self.citations,
            "sms_consent": self.sms_consent,
            "escalated": self.escalated,
            "escalation_reason": self.escalation_reason,
            "telemetry": {
                "turn_count": self.turn_count,
                "mean_ttft_ms": round(self.mean_ttft_ms, 2),
                "total_estimated_cost_usd": round(self.total_estimated_cost_usd, 6),
            },
            "updated_at": self.updated_at,
        }


class VoiceSessionStore:
    """SQLite WAL store for active call sessions, work packets, and session recovery."""

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        con = sqlite3.connect(self.db_path)
        con.execute("PRAGMA journal_mode=WAL")
        return con

    def _init_db(self) -> None:
        with self._connect() as con:
            con.execute(
                """
                CREATE TABLE IF NOT EXISTS voice_sessions (
                    call_sid TEXT PRIMARY KEY,
                    caller_hash TEXT NOT NULL,
                    packet_json TEXT NOT NULL,
                    updated_at REAL NOT NULL
                )
                """
            )
            con.execute(
                """
                CREATE INDEX IF NOT EXISTS idx_voice_sessions_caller
                ON voice_sessions(caller_hash, updated_at DESC)
                """
            )
            con.execute(
                """
                CREATE TABLE IF NOT EXISTS voice_turns (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    call_sid TEXT NOT NULL,
                    turn_index INTEGER NOT NULL,
                    turn_json TEXT NOT NULL,
                    created_at REAL NOT NULL
                )
                """
            )
            con.commit()

    def save_packet(self, packet: WorkPacket) -> None:
        packet.updated_at = time.time()
        with self._connect() as con:
            con.execute(
                """
                INSERT INTO voice_sessions (call_sid, caller_hash, packet_json, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(call_sid) DO UPDATE SET
                    packet_json = excluded.packet_json,
                    updated_at = excluded.updated_at
                """,
                (
                    packet.call_sid,
                    packet.caller_hash,
                    json.dumps(packet.to_dict()),
                    packet.updated_at,
                ),
            )
            con.commit()

    def append_turn(self, call_sid: str, turn: VoiceTurnRecord) -> None:
        with self._connect() as con:
            con.execute(
                "INSERT INTO voice_turns (call_sid, turn_index, turn_json, created_at) VALUES (?, ?, ?, ?)",
                (call_sid, turn.turn_index, json.dumps(turn.__dict__), time.time()),
            )
            con.commit()

    def get_packet(self, call_sid: str) -> dict[str, Any] | None:
        with self._connect() as con:
            row = con.execute(
                "SELECT packet_json FROM voice_sessions WHERE call_sid = ?",
                (call_sid,),
            ).fetchone()
        return json.loads(row[0]) if row else None

    def recover_latest_for_caller(self, caller_phone: str) -> dict[str, Any] | None:
        """Recover the most recent authorized session for a returning caller phone hash."""
        caller_hash = hash_caller_phone(caller_phone)
        with self._connect() as con:
            row = con.execute(
                """
                SELECT packet_json FROM voice_sessions
                WHERE caller_hash = ?
                ORDER BY updated_at DESC
                LIMIT 1
                """,
                (caller_hash,),
            ).fetchone()
        return json.loads(row[0]) if row else None
