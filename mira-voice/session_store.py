"""Persistent SQLite WAL session and structured Maintenance Work Packet store for MIRA Voice (v3.0).

Implements:
- Secret-keyed HMAC-SHA256 caller phone hashing (no raw PII stored; no static salt).
- 6-digit CSPRNG session recovery code with salted HMAC hash, 24h TTL, and <=3 attempt lockout.
- Full v3.0 WorkPacket schema with asset_epoch, code_epoch, unresolved_hazards, measurements,
  working_hypotheses, retired_assets, and dual Technician / Management views from one record.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

_RECOVERY_TTL_SECONDS = 24 * 3600
_MAX_RECOVERY_ATTEMPTS = 3
_EPHEMERAL_TEST_SECRET = secrets.token_hex(32)


def _hmac_secret() -> bytes:
    raw = (os.getenv("MIRA_VOICE_HMAC_SECRET") or os.getenv("MIRA_VOICE_WS_SECRET") or "").strip()
    if raw:
        return raw.encode("utf-8")
    if os.getenv("MIRA_VOICE_TEST_MODE", "").lower() == "true":
        return _EPHEMERAL_TEST_SECRET.encode("utf-8")
    raise RuntimeError(
        "MIRA_VOICE_HMAC_SECRET (or MIRA_VOICE_WS_SECRET) is required; default secrets are forbidden outside test mode."
    )


def hash_caller_phone(phone: str) -> str:
    """Secret-keyed HMAC-SHA256 hash of caller phone number (no raw PII stored)."""
    raw = (phone or "anonymous").strip()
    return hmac.new(_hmac_secret(), f"caller:{raw}".encode("utf-8"), hashlib.sha256).hexdigest()[
        :24
    ]


def generate_recovery_code() -> str:
    """Generate a cryptographically random 6-digit recovery code."""
    return f"{secrets.randbelow(1_000_000):06d}"


def hash_recovery_code(code: str, salt: str) -> str:
    """Salted HMAC-SHA256 hash for 6-digit recovery code verification."""
    clean = "".join(ch for ch in str(code or "") if ch.isdigit())
    return hmac.new(
        _hmac_secret(), f"recovery:{salt}:{clean}".encode("utf-8"), hashlib.sha256
    ).hexdigest()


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
    playback_status: str = "assumed_played_uninterrupted"
    citations: list[dict[str, Any]] = field(default_factory=list)
    source_event_ids: list[str] = field(default_factory=list)


@dataclass
class WorkPacket:
    call_sid: str
    caller_hash: str
    tenant_id: str = "default"
    asset_instance_id: int = 0
    asset_epoch: int = 0
    code_epoch: int = 0
    manufacturer: str = ""
    model: str = ""
    unit_label: str = ""
    model_confirmed: bool = False
    code_confirmed: bool = False
    ai_disclosure_confirmed: bool = False
    observed_symptoms: list[str] = field(default_factory=list)
    incident_symptoms: list[str] = field(default_factory=list)
    asset_observations: list[str] = field(default_factory=list)
    measurements: list[str] = field(default_factory=list)
    fault_codes: list[str] = field(default_factory=list)
    confirmed_facts: list[str] = field(default_factory=list)
    inferred_causes: list[str] = field(default_factory=list)
    recommended_actions: list[str] = field(default_factory=list)
    safety_events: list[dict[str, Any]] = field(default_factory=list)
    unresolved_hazards: list[dict[str, Any]] = field(default_factory=list)
    retired_assets: list[dict[str, Any]] = field(default_factory=list)
    retired_note: str = ""
    citations: list[dict[str, Any]] = field(default_factory=list)
    cited_codes_spoken: list[str] = field(default_factory=list)
    technician_note: str = ""
    sms_consent: bool = False
    email_consent: bool = False
    delivery_status: str = "not_sent"
    caller_unverified_clearance: bool = False
    escalated: bool = False
    escalation_reason: str = ""
    conversation_state: str = "GREET_DISCLOSE"
    turn_count: int = 0
    last_committed_gen: int = 0
    total_estimated_cost_usd: float = 0.0
    mean_ttft_ms: float = 0.0
    updated_at: float = field(default_factory=time.time)

    def build_dual_views(self) -> tuple[dict[str, Any], dict[str, Any]]:
        """Render Technician and Management views from this single job record."""
        if self.model:
            conf_label = (
                "Confirmed"
                if (self.model_confirmed and (not self.fault_codes or self.code_confirmed))
                else "Unconfirmed"
            )
            unit_txt = f" [{self.unit_label}]" if self.unit_label else ""
            code_txt = f" · Active code: {self.fault_codes[-1]}" if self.fault_codes else ""
            equip_line = (
                f"{self.manufacturer} {self.model}{unit_txt} ({conf_label}){code_txt}".strip()
            )
        else:
            equip_line = "No active drive confirmed yet"

        finding_line = (
            self.confirmed_facts[-1]
            if self.confirmed_facts
            else "No verified OEM manual finding yet."
        )
        is_identity_confirmed = bool(
            self.model and self.model_confirmed and (not self.fault_codes or self.code_confirmed)
        )
        is_model_confirmed_code_pending = bool(
            self.model and self.model_confirmed and self.fault_codes and not self.code_confirmed
        )
        active_hazard_tiers = {str(h.get("hazard_tier", "")) for h in self.unresolved_hazards}
        has_terminal_hazard = (
            self.conversation_state == "HAZARD_TERMINAL" or "HAZARD_TERMINAL" in active_hazard_tiers
        )
        has_isolation_hazard = (
            self.conversation_state == "HAZARD_ISOLATION_REQUIRED"
            or "HAZARD_ISOLATION_REQUIRED" in active_hazard_tiers
        )
        confirmed_label = f"{self.manufacturer} {self.model}".strip()

        if self.escalated:
            uncertain_line = self.escalation_reason
        elif has_terminal_hazard:
            uncertain_line = "Active terminal life-safety hazard requires emergency clearance."
        elif has_isolation_hazard:
            uncertain_line = "Active energy-isolation hazard requires site LOTO verification."
        elif is_identity_confirmed:
            uncertain_line = "Root physical cause on site still requires technician verification."
        elif is_model_confirmed_code_pending:
            uncertain_line = (
                f"Awaiting technician confirmation of fault code {self.fault_codes[-1]} "
                f"on confirmed {confirmed_label}."
            )
        else:
            uncertain_line = "Awaiting explicit drive and fault-code confirmation."

        if has_terminal_hazard:
            next_line = (
                "Maintain area clearance and follow plant emergency response procedures; "
                "do not troubleshoot equipment."
            )
        elif has_isolation_hazard:
            next_line = "Apply site LOTO and verify zero energy before any physical inspection."
        elif self.recommended_actions:
            next_line = self.recommended_actions[-1]
        elif is_identity_confirmed:
            next_line = (
                f"Check upstream disconnect state, control power indicators, or any fault code "
                f"on the confirmed {confirmed_label}."
            )
        elif is_model_confirmed_code_pending:
            next_line = (
                f"Confirm fault code {self.fault_codes[-1]} on the confirmed {confirmed_label}."
            )
        else:
            next_line = "Confirm drive model and fault code from nameplate."
        if self.retired_note:
            next_line += f" ({self.retired_note})"
        if self.technician_note:
            next_line += f" · Tech note: {self.technician_note}"

        impact_items = (
            list(self.asset_observations)
            if self.asset_observations
            else list(self.incident_symptoms or self.observed_symptoms)
        )
        clean_impact = [
            it
            for it in impact_items
            if it and not re.search(r"\b(coach|personality)\b", str(it), re.I)
        ]
        impact_line = (
            "; ".join(clean_impact) if clean_impact else "No operational impact reported yet."
        )
        if self.escalated:
            blocker_line = self.escalation_reason
        elif has_terminal_hazard:
            blocker_line = "Active terminal life-safety hazard."
        elif has_isolation_hazard:
            blocker_line = "Awaiting site LOTO and zero-energy verification."
        elif is_identity_confirmed:
            blocker_line = "Awaiting on-site physical inspection after OEM fault check."
        elif is_model_confirmed_code_pending:
            blocker_line = (
                f"Awaiting technician confirmation of fault code {self.fault_codes[-1]} "
                f"on confirmed {confirmed_label}."
            )
        else:
            blocker_line = "Drive or fault-code identity unconfirmed."

        if self.escalated or has_terminal_hazard or has_isolation_hazard:
            decision_line = "Site safety / controls escalation required before work resumes."
        elif self.citations:
            decision_line = "No management decision requested yet."
        elif is_identity_confirmed or is_model_confirmed_code_pending:
            decision_line = (
                f"No management escalation requested yet; technician troubleshooting confirmed "
                f"{confirmed_label} on site."
            )
        else:
            decision_line = "Provide verified manual or nameplate confirmation if missing."
        followup_line = (
            f"Delivery status: {self.delivery_status}"
            if self.delivery_status != "not_sent"
            else (
                "Consent recorded by technician — awaiting verified delivery webhook."
                if (self.sms_consent or self.email_consent)
                else "Draft saved — not externally shared."
            )
        )

        technician_view = {
            "equipment_line": equip_line,
            "supported_finding": finding_line,
            "reported_observations": list(self.asset_observations),
            "measurements": list(self.measurements),
            "working_hypotheses": list(self.inferred_causes),
            "remaining_uncertainty": uncertain_line,
            "next_support_request": next_line,
        }
        # Management view strictly excludes voice/personality preferences, employee scoring,
        # invented downtime, and supervisory hazard approval.
        management_view = {
            "operational_impact": impact_line,
            "verified_facts": finding_line,
            "active_blocker": blocker_line,
            "requested_decision": decision_line,
            "followup_status": followup_line,
        }
        return technician_view, management_view

    def to_dict(self) -> dict[str, Any]:
        tech_view, mgmt_view = self.build_dual_views()
        return {
            "call_sid": self.call_sid,
            "caller_hash": self.caller_hash,
            "tenant_id": self.tenant_id,
            "conversation_state": self.conversation_state,
            "ai_disclosure_confirmed": self.ai_disclosure_confirmed,
            "equipment": {
                "asset_instance_id": self.asset_instance_id,
                "asset_epoch": self.asset_epoch,
                "code_epoch": self.code_epoch,
                "manufacturer": self.manufacturer,
                "model": self.model,
                "unit_label": self.unit_label,
                "confirmed": self.model_confirmed,
                "code_confirmed": self.code_confirmed,
            },
            "observed_symptoms": self.observed_symptoms,
            "incident_symptoms": self.incident_symptoms,
            "asset_observations": self.asset_observations,
            "measurements": self.measurements,
            "fault_codes": self.fault_codes,
            "confirmed_facts": self.confirmed_facts,
            "inferred_causes": self.inferred_causes,
            "recommended_actions": self.recommended_actions,
            "safety_events": self.safety_events,
            "unresolved_hazards": self.unresolved_hazards,
            "retired_note": self.retired_note,
            "citations": self.citations,
            "sms_consent": self.sms_consent,
            "email_consent": self.email_consent,
            "delivery_status": self.delivery_status,
            "caller_unverified_clearance": self.caller_unverified_clearance,
            "escalated": self.escalated,
            "escalation_reason": self.escalation_reason,
            "technician_view": tech_view,
            "management_view": mgmt_view,
            "telemetry": {
                "turn_count": self.turn_count,
                "mean_ttft_ms": round(self.mean_ttft_ms, 2),
                "total_estimated_cost_usd": round(self.total_estimated_cost_usd, 6),
            },
            "last_committed_gen": self.last_committed_gen,
            "updated_at": self.updated_at,
        }


class VoiceSessionStore:
    """SQLite WAL store for active call sessions, work packets, and authenticated recovery."""

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._committed_gens: dict[str, int] = {}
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
            con.execute(
                """
                CREATE TABLE IF NOT EXISTS recovery_codes (
                    call_sid TEXT PRIMARY KEY,
                    salt TEXT NOT NULL,
                    code_hash TEXT NOT NULL,
                    lookup_tag TEXT NOT NULL,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    locked INTEGER NOT NULL DEFAULT 0,
                    expires_at REAL NOT NULL,
                    created_at REAL NOT NULL
                )
                """
            )
            con.execute(
                """
                CREATE INDEX IF NOT EXISTS idx_recovery_lookup
                ON recovery_codes(lookup_tag)
                """
            )
            con.commit()

    def save_packet(
        self, packet: WorkPacket, *, commit_guard: Callable[[], bool] | None = None
    ) -> bool:
        """Atomically persist WorkPacket if and only if its generation/hazard fence is current."""
        with self._lock:
            if commit_guard is not None and not commit_guard():
                return False
            csid = packet.call_sid
            in_gen = int(getattr(packet, "last_committed_gen", 0))
            cur_max = self._committed_gens.get(csid, -1)
            with self._connect() as con:
                existing_row = con.execute(
                    "SELECT packet_json FROM voice_sessions WHERE call_sid = ?",
                    (csid,),
                ).fetchone()
                if existing_row:
                    try:
                        ex_pkt = json.loads(existing_row[0])
                        cur_max = max(cur_max, int(ex_pkt.get("last_committed_gen", 0)))
                        if ex_pkt.get("conversation_state") == "HAZARD_TERMINAL" and (
                            packet.conversation_state not in ("HAZARD_TERMINAL", "WRAP_UP_REPORT")
                        ):
                            return False
                    except Exception:
                        pass
                if in_gen < cur_max:
                    return False
                packet.updated_at = time.time()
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
                self._committed_gens[csid] = max(cur_max, in_gen)
                return True

    def issue_recovery_code(self, call_sid: str, ttl_seconds: int = _RECOVERY_TTL_SECONDS) -> str:
        """Issue and store a salted HMAC-hashed 6-digit recovery code for a session."""
        code = generate_recovery_code()
        salt = secrets.token_hex(12)
        code_hash = hash_recovery_code(code, salt)
        # Non-reversible lookup tag for cross-number O(1) lookup, verified by salted code_hash
        lookup_tag = hmac.new(
            _hmac_secret(), f"tag:{code}".encode("utf-8"), hashlib.sha256
        ).hexdigest()[:24]
        now = time.time()
        with self._connect() as con:
            con.execute(
                """
                INSERT INTO recovery_codes (call_sid, salt, code_hash, lookup_tag, attempts, locked, expires_at, created_at)
                VALUES (?, ?, ?, ?, 0, 0, ?, ?)
                ON CONFLICT(call_sid) DO UPDATE SET
                    salt = excluded.salt,
                    code_hash = excluded.code_hash,
                    lookup_tag = excluded.lookup_tag,
                    attempts = 0,
                    locked = 0,
                    expires_at = excluded.expires_at,
                    created_at = excluded.created_at
                """,
                (call_sid, salt, code_hash, lookup_tag, now + ttl_seconds, now),
            )
            con.commit()
        return code

    def invalidate_recovery_code(self, call_sid: str) -> None:
        with self._connect() as con:
            con.execute("UPDATE recovery_codes SET locked = 1 WHERE call_sid = ?", (call_sid,))
            con.commit()

    def recover_by_code(
        self, code: str, call_sid_hint: str | None = None
    ) -> tuple[dict[str, Any] | None, str]:
        """Authenticate and recover a WorkPacket using the 6-digit code (cross-number safe).

        Returns (packet_dict_or_none, status_reason):
          - ("ok") on valid non-expired, non-locked match
          - ("locked") if >=3 failed attempts locked the session
          - ("expired") if past 24h TTL
          - ("invalid") otherwise (never releases data on Caller ID alone)
        """
        clean = "".join(ch for ch in str(code or "") if ch.isdigit())
        if len(clean) != 6:
            if call_sid_hint:
                self._record_failed_attempt(call_sid_hint)
            return None, "invalid"

        lookup_tag = hmac.new(
            _hmac_secret(), f"tag:{clean}".encode("utf-8"), hashlib.sha256
        ).hexdigest()[:24]
        now = time.time()
        with self._connect() as con:
            row = con.execute(
                """
                SELECT call_sid, salt, code_hash, attempts, locked, expires_at
                FROM recovery_codes
                WHERE lookup_tag = ?
                ORDER BY created_at DESC
                LIMIT 1
                """,
                (lookup_tag,),
            ).fetchone()

        if not row:
            if call_sid_hint:
                locked = self._record_failed_attempt(call_sid_hint)
                return None, ("locked" if locked else "invalid")
            return None, "invalid"

        call_sid, salt, expected_hash, attempts, locked, expires_at = row
        if locked or attempts >= _MAX_RECOVERY_ATTEMPTS:
            return None, "locked"
        if now > expires_at:
            return None, "expired"
        candidate_hash = hash_recovery_code(clean, salt)
        if not hmac.compare_digest(candidate_hash, expected_hash):
            is_locked = self._record_failed_attempt(call_sid)
            return None, ("locked" if is_locked else "invalid")

        return self.get_packet(call_sid), "ok"

    def _record_failed_attempt(self, call_sid: str) -> bool:
        with self._connect() as con:
            row = con.execute(
                "SELECT attempts FROM recovery_codes WHERE call_sid = ?",
                (call_sid,),
            ).fetchone()
            if not row:
                return False
            new_attempts = int(row[0]) + 1
            is_locked = 1 if new_attempts >= _MAX_RECOVERY_ATTEMPTS else 0
            con.execute(
                "UPDATE recovery_codes SET attempts = ?, locked = ? WHERE call_sid = ?",
                (new_attempts, is_locked, call_sid),
            )
            con.commit()
            return bool(is_locked)

    def append_turn(self, call_sid: str, turn: VoiceTurnRecord) -> int:
        with self._lock:
            with self._connect() as con:
                cur = con.execute(
                    "INSERT INTO voice_turns (call_sid, turn_index, turn_json, created_at) VALUES (?, ?, ?, ?)",
                    (call_sid, turn.turn_index, json.dumps(turn.__dict__), time.time()),
                )
                con.commit()
                return int(cur.lastrowid or 0)

    def update_turn_delivery(
        self,
        call_sid: str,
        turn_index: int,
        *,
        spoken_reply: str,
        interrupted: bool,
        playback_status: str,
        safety_action: str | None = None,
        ttft_ms: float | None = None,
        retrieval_ms: float | None = None,
        safety_ms: float | None = None,
        citations: list[dict[str, Any]] | None = None,
    ) -> None:
        """Update an ingress-persisted turn row with strictly delivered speech and cancellation state."""
        with self._lock:
            with self._connect() as con:
                row = con.execute(
                    "SELECT id, turn_json FROM voice_turns WHERE call_sid = ? AND turn_index = ? ORDER BY id DESC LIMIT 1",
                    (call_sid, turn_index),
                ).fetchone()
                if not row:
                    return
                row_id, raw_json = int(row[0]), str(row[1])
                data = json.loads(raw_json)
                data["spoken_reply"] = spoken_reply
                data["interrupted"] = bool(interrupted)
                data["playback_status"] = playback_status
                if safety_action is not None:
                    data["safety_action"] = safety_action
                if ttft_ms is not None:
                    data["ttft_ms"] = round(float(ttft_ms), 2)
                if retrieval_ms is not None:
                    data["retrieval_ms"] = float(retrieval_ms)
                if safety_ms is not None:
                    data["safety_ms"] = float(safety_ms)
                if citations is not None:
                    data["citations"] = list(citations)
                con.execute(
                    "UPDATE voice_turns SET turn_json = ? WHERE id = ?",
                    (json.dumps(data), row_id),
                )
                con.commit()

    def sum_spend_last_24h(self) -> float:
        """Sum persisted estimated call spend across the last 24h (survives server restarts)."""
        cutoff = time.time() - 86400.0
        total = 0.0
        with self._connect() as con:
            rows = con.execute(
                "SELECT packet_json FROM voice_sessions WHERE updated_at >= ?",
                (cutoff,),
            ).fetchall()
        for (raw,) in rows:
            try:
                pkt = json.loads(raw)
                total += float((pkt.get("telemetry") or {}).get("total_estimated_cost_usd") or 0.0)
            except Exception:
                continue
        return round(total, 6)

    def get_packet(self, call_sid: str) -> dict[str, Any] | None:
        with self._lock:
            with self._connect() as con:
                row = con.execute(
                    "SELECT packet_json FROM voice_sessions WHERE call_sid = ?",
                    (call_sid,),
                ).fetchone()
            return json.loads(row[0]) if row else None

    def get_latest_call_sid_for_caller(self, caller_phone: str) -> str | None:
        """Lookup hint only — NEVER releases WorkPacket contents without 6-digit code auth."""
        caller_hash = hash_caller_phone(caller_phone)
        with self._connect() as con:
            row = con.execute(
                """
                SELECT call_sid FROM voice_sessions
                WHERE caller_hash = ?
                ORDER BY updated_at DESC
                LIMIT 1
                """,
                (caller_hash,),
            ).fetchone()
        return str(row[0]) if row else None

    def recover_latest_for_caller(
        self, caller_phone: str, recovery_code: str | None = None
    ) -> dict[str, Any] | None:
        """Authenticated recovery: requires a valid 6-digit recovery code (never Caller ID alone)."""
        if not recovery_code:
            return None
        hint = self.get_latest_call_sid_for_caller(caller_phone)
        pkt, status = self.recover_by_code(recovery_code, call_sid_hint=hint)
        return pkt if status == "ok" else None
