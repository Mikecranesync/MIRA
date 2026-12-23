"""Integer micro-USD (uUSD) budget guard and 11-minute watchdog for Integrated Voice.

Default spend is $0 (`INTEGRATED_VOICE_ENABLED=false`). Enforces per-attempt,
user/day, tenant/day, global, and concurrency limits atomically in SQLite WAL.
"""

from __future__ import annotations

import os
import sqlite3
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Callable, Optional

from mira_voice.db import transaction

DEFAULT_MAX_DURATION_SECONDS = 660  # 11-minute hard watchdog
DEFAULT_INTEGRATED_RATE_UUSD_PER_MIN = 97_000  # ~$0.097/min worst-case (VoIP + Relay + LLM)
DEFAULT_ATTEMPT_RESERVE_UUSD = 11 * DEFAULT_INTEGRATED_RATE_UUSD_PER_MIN  # 1_067_000 uUSD

LIVEKIT_GEMINI4_RATE_UUSD_PER_MIN = 35_000  # $0.035/min worst-case ceiling (audio + 1 FPS video)
LIVEKIT_GEMINI_LIVE1_RATE_UUSD_PER_MIN = (
    40_000  # $0.040/min worst-case ceiling (uncached audio + 1 FPS video)
)
LIVEKIT_VERTEX_GEMINI38_RATE_UUSD_PER_MIN = (
    38_500  # $0.0385/min worst-case ceiling (+10% Vertex regional surcharge)
)

VALID_VOICE_TRANSPORTS = frozenset({"twilio", "livekit"})

_LIVEKIT_MODEL_RATES_UUSD_PER_MIN: dict[str, int] = {
    "gemini-4-live": LIVEKIT_GEMINI4_RATE_UUSD_PER_MIN,
    "gemini-live-1": LIVEKIT_GEMINI_LIVE1_RATE_UUSD_PER_MIN,
    "gemini-3.8-live": LIVEKIT_VERTEX_GEMINI38_RATE_UUSD_PER_MIN,
}

# Verified Dec 2026 settlement components: (audio_uusd_per_min, video_1fps_uusd_per_min)
_LIVEKIT_SETTLEMENT_RATES_UUSD_PER_MIN: dict[str, tuple[int, int]] = {
    "gemini-4-live": (22_500, 2_000),  # $0.0225/min audio + $0.002/min 1 FPS video
    "gemini-live-1": (22_500, 15_000),  # $0.0225/min uncached audio + $0.015/min 1 FPS video
    "gemini-3.8-live": (24_750, 2_200),  # +10% Vertex regional surcharge
}


def resolve_voice_transport(explicit: Optional[str] = None) -> str:
    """Resolve and validate voice transport ('twilio' default or 'livekit'), failing closed."""
    if explicit is not None:
        norm = explicit.strip().lower()
        if norm not in VALID_VOICE_TRANSPORTS:
            raise ValueError(
                f"Unsupported voice transport {explicit!r}; "
                f"expected one of {sorted(VALID_VOICE_TRANSPORTS)}"
            )
        return norm
    raw = os.environ.get("MIRA_VOICE_TRANSPORT", "").strip().lower()
    if not raw:
        return "twilio"
    if raw not in VALID_VOICE_TRANSPORTS:
        raise ValueError(
            f"Unsupported MIRA_VOICE_TRANSPORT {raw!r}; "
            f"expected one of {sorted(VALID_VOICE_TRANSPORTS)}"
        )
    return raw


def rate_uusd_per_min_for_transport(transport: str, model: str = "gemini-4-live") -> int:
    """Return conservative all-in micro-USD/min ceiling for the given transport and model."""
    norm_transport = resolve_voice_transport(transport)
    if norm_transport == "twilio":
        return DEFAULT_INTEGRATED_RATE_UUSD_PER_MIN
    norm_model = (model or "gemini-4-live").strip().lower()
    return _LIVEKIT_MODEL_RATES_UUSD_PER_MIN.get(norm_model, LIVEKIT_GEMINI4_RATE_UUSD_PER_MIN)


def estimate_livekit_cost_uusd(
    duration_seconds: float,
    video_seconds: float = 0.0,
    model: str = "gemini-4-live",
) -> int:
    """Estimate integer micro-USD spend for a completed LiveKit + Gemini Live session.

    Uses verified Dec 2026 per-model audio and 1 FPS video settlement rates:
    - gemini-4-live: 22,500 uUSD/min audio + 2,000 uUSD/min 1 FPS video
    - gemini-live-1: 22,500 uUSD/min uncached audio + 15,000 uUSD/min 1 FPS video
    - gemini-3.8-live (Vertex): 24,750 uUSD/min audio + 2,200 uUSD/min 1 FPS video
    """
    eff_duration = max(0.0, float(duration_seconds))
    if eff_duration <= 0.0:
        return 0
    eff_video = min(eff_duration, max(0.0, float(video_seconds)))
    norm_model = (model or "gemini-4-live").strip().lower()
    audio_rate, video_rate = _LIVEKIT_SETTLEMENT_RATES_UUSD_PER_MIN.get(
        norm_model, _LIVEKIT_SETTLEMENT_RATES_UUSD_PER_MIN["gemini-4-live"]
    )
    raw_uusd = (eff_duration / 60.0) * audio_rate + (eff_video / 60.0) * video_rate
    return max(1, int(round(raw_uusd)))


def is_integrated_voice_enabled(explicit: Optional[bool] = None) -> bool:
    """Return True only when INTEGRATED_VOICE_ENABLED or MIRA_INTEGRATED_ENABLED is enabled."""
    if explicit is not None:
        return bool(explicit)
    for var in ("INTEGRATED_VOICE_ENABLED", "MIRA_INTEGRATED_ENABLED"):
        raw = os.environ.get(var, "").strip().lower()
        if raw in ("1", "true", "yes", "on"):
            return True
    return False


class IntegratedBudgetError(Exception):
    """Structured budget or accounting denial with HTTP status and machine code."""

    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


@dataclass(frozen=True)
class IntegratedBudgetConfig:
    """Configured micro-USD ceilings for integrated voice (all must be > 0 when enabled)."""

    per_attempt_cap_uusd: int = DEFAULT_ATTEMPT_RESERVE_UUSD
    user_daily_cap_uusd: int = 3_000_000  # $3.00/day
    tenant_daily_cap_uusd: int = 10_000_000  # $10.00/day
    global_cap_uusd: int = 20_000_000  # $20.00 total
    max_concurrent_calls: int = 5
    max_duration_seconds: int = DEFAULT_MAX_DURATION_SECONDS
    attempt_reserve_uusd: int = DEFAULT_ATTEMPT_RESERVE_UUSD
    accounting_healthy: bool = True

    @classmethod
    def from_env(cls) -> IntegratedBudgetConfig:
        """Build budget config from environment variables, preserving safe defaults when unset."""

        def _env_int(name: str, default: int) -> int:
            raw = os.environ.get(name, "").strip()
            if not raw:
                return default
            return int(raw)

        transport = resolve_voice_transport(None)
        model = os.environ.get("MIRA_GEMINI_LIVE_MODEL", "gemini-4-live").strip() or "gemini-4-live"
        default_attempt_uusd = 11 * rate_uusd_per_min_for_transport(transport, model)
        per_attempt = _env_int("MIRA_PER_ATTEMPT_CAP_UUSD", default_attempt_uusd)
        default_reserve = min(default_attempt_uusd, per_attempt)
        return cls(
            per_attempt_cap_uusd=per_attempt,
            user_daily_cap_uusd=_env_int("MIRA_USER_DAILY_CAP_UUSD", 3_000_000),
            tenant_daily_cap_uusd=_env_int("MIRA_TENANT_DAILY_CAP_UUSD", 10_000_000),
            global_cap_uusd=_env_int("MIRA_GLOBAL_CAP_UUSD", 20_000_000),
            max_concurrent_calls=_env_int("MIRA_MAX_CONCURRENT_CALLS", 5),
            max_duration_seconds=_env_int(
                "MIRA_MAX_DURATION_SECONDS", DEFAULT_MAX_DURATION_SECONDS
            ),
            attempt_reserve_uusd=_env_int("MIRA_ATTEMPT_RESERVE_UUSD", default_reserve),
        )


@dataclass(frozen=True)
class IntegratedBudgetReservation:
    entry_id: str
    attempt_id: str
    reserved_uusd: int


class IntegratedBudgetGuard:
    """Atomic integer micro-USD budget & 11-minute watchdog enforcer."""

    def __init__(
        self,
        conn: sqlite3.Connection,
        *,
        config: Optional[IntegratedBudgetConfig] = None,
        clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
    ) -> None:
        self._conn = conn
        self.config = config or IntegratedBudgetConfig()
        self._clock = clock

    def _now(self) -> datetime:
        return self._clock().astimezone(timezone.utc)

    def _utc_iso(self, now: Optional[datetime] = None) -> str:
        dt = self._now() if now is None else now.astimezone(timezone.utc)
        return dt.replace(microsecond=0).isoformat().replace("+00:00", "Z")

    def _validate_limits_configured(self) -> None:
        cfg = self.config
        if not cfg.accounting_healthy:
            raise IntegratedBudgetError(
                503, "ACCOUNTING_UNCERTAIN", "Budget accounting is stale or unavailable"
            )
        if (
            cfg.per_attempt_cap_uusd <= 0
            or cfg.user_daily_cap_uusd <= 0
            or cfg.tenant_daily_cap_uusd <= 0
            or cfg.global_cap_uusd <= 0
            or cfg.max_concurrent_calls <= 0
            or cfg.max_duration_seconds <= 0
            or cfg.max_duration_seconds > DEFAULT_MAX_DURATION_SECONDS
            or cfg.attempt_reserve_uusd <= 0
        ):
            raise IntegratedBudgetError(
                503,
                "BUDGET_LIMITS_UNCONFIGURED",
                "Integrated voice budget limits are missing or invalid",
            )

    def _committed_uusd_locked(
        self,
        *,
        tenant_id: Optional[str] = None,
        user_id: Optional[str] = None,
        utc_day_prefix: Optional[str] = None,
    ) -> int:
        clauses = ["entry_type = 'reservation'"]
        params: list[object] = []
        if tenant_id is not None:
            clauses.append("tenant_id = ?")
            params.append(tenant_id)
        if user_id is not None:
            clauses.append("user_id = ?")
            params.append(user_id)
        if utc_day_prefix is not None:
            clauses.append("substr(created_at, 1, 10) = ?")
            params.append(utc_day_prefix)

        sql = (
            "SELECT COALESCE(SUM(CASE "
            "WHEN settlement_status IN ('PENDING_SETTLEMENT', 'QUARANTINED') THEN reserved_uusd "
            "WHEN settlement_status = 'SETTLED' THEN COALESCE(settled_uusd, reserved_uusd) "
            "ELSE 0 END), 0) AS committed "
            f"FROM integrated_budget_ledger WHERE {' AND '.join(clauses)};"
        )
        row = self._conn.execute(sql, params).fetchone()
        return int(row["committed"]) if row is not None else 0

    def reserve_attempt_locked(
        self,
        *,
        tenant_id: str,
        user_id: str,
        attempt_id: str,
        reserve_uusd: Optional[int] = None,
        now: Optional[datetime] = None,
    ) -> IntegratedBudgetReservation:
        """Reserve micro-USD inside an already-open BEGIN IMMEDIATE transaction."""
        self._validate_limits_configured()
        cfg = self.config
        amount = int(cfg.attempt_reserve_uusd if reserve_uusd is None else reserve_uusd)
        if amount <= 0 or amount > cfg.per_attempt_cap_uusd:
            raise IntegratedBudgetError(
                429,
                "PER_ATTEMPT_CAP_EXCEEDED",
                f"Requested reservation {amount} uUSD exceeds per-attempt cap",
            )

        active_row = self._conn.execute(
            """
            SELECT COUNT(*) AS cnt
            FROM integrated_sessions
            WHERE state IN ('reserved', 'connecting', 'bound', 'ending');
            """
        ).fetchone()
        if active_row is not None and int(active_row["cnt"]) >= cfg.max_concurrent_calls:
            raise IntegratedBudgetError(
                429,
                "CONCURRENCY_CAP_EXCEEDED",
                "Maximum concurrent integrated voice sessions reached",
            )

        ts = self._utc_iso(now)
        day_prefix = ts[:10]

        user_committed = self._committed_uusd_locked(
            tenant_id=tenant_id, user_id=user_id, utc_day_prefix=day_prefix
        )
        if user_committed + amount > cfg.user_daily_cap_uusd:
            raise IntegratedBudgetError(
                429, "USER_DAILY_CAP_EXCEEDED", "User daily micro-USD budget cap reached"
            )

        tenant_committed = self._committed_uusd_locked(
            tenant_id=tenant_id, utc_day_prefix=day_prefix
        )
        if tenant_committed + amount > cfg.tenant_daily_cap_uusd:
            raise IntegratedBudgetError(
                429, "TENANT_DAILY_CAP_EXCEEDED", "Tenant daily micro-USD budget cap reached"
            )

        global_committed = self._committed_uusd_locked()
        if global_committed + amount > cfg.global_cap_uusd:
            raise IntegratedBudgetError(
                429, "GLOBAL_CAP_EXCEEDED", "Global micro-USD budget cap reached"
            )

        entry_id = f"ibud_{uuid.uuid4().hex[:16]}"
        self._conn.execute(
            """
            INSERT INTO integrated_budget_ledger (
                entry_id, tenant_id, user_id, attempt_id, entry_type,
                reserved_uusd, settlement_status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, 'reservation', ?, 'PENDING_SETTLEMENT', ?, ?);
            """,
            (entry_id, tenant_id, user_id, attempt_id, amount, ts, ts),
        )
        return IntegratedBudgetReservation(
            entry_id=entry_id,
            attempt_id=attempt_id,
            reserved_uusd=amount,
        )

    def release_unused_reservation(
        self,
        *,
        attempt_id: str,
        now: Optional[datetime] = None,
    ) -> bool:
        """Release a pending reservation after proven unused reconciliation."""
        ts = self._utc_iso(now)
        with transaction(self._conn, immediate=True):
            cur = self._conn.execute(
                """
                UPDATE integrated_budget_ledger
                SET settlement_status = 'RELEASED', settled_uusd = 0, updated_at = ?
                WHERE attempt_id = ? AND entry_type = 'reservation'
                  AND settlement_status = 'PENDING_SETTLEMENT';
                """,
                (ts, attempt_id),
            )
            return cur.rowcount > 0

    def settle_attempt(
        self,
        *,
        attempt_id: str,
        call_sid: Optional[str],
        openai_gross_uusd: int,
        openai_credit_applied_uusd: int,
        openai_residual_cash_uusd: int,
        twilio_settled_all_in_uusd: int,
        now: Optional[datetime] = None,
    ) -> dict[str, int]:
        """Settle a completed call with the 4-number settlement breakdown."""
        ts = self._utc_iso(now)
        total_settled = int(openai_residual_cash_uusd) + int(twilio_settled_all_in_uusd)
        with transaction(self._conn, immediate=True):
            self._conn.execute(
                """
                UPDATE integrated_budget_ledger
                SET call_sid = COALESCE(?, call_sid),
                    settled_uusd = ?,
                    openai_gross_uusd = ?,
                    openai_credit_applied_uusd = ?,
                    openai_residual_cash_uusd = ?,
                    twilio_settled_all_in_uusd = ?,
                    settlement_status = 'SETTLED',
                    updated_at = ?
                WHERE attempt_id = ? AND entry_type = 'reservation';
                """,
                (
                    call_sid,
                    total_settled,
                    int(openai_gross_uusd),
                    int(openai_credit_applied_uusd),
                    int(openai_residual_cash_uusd),
                    int(twilio_settled_all_in_uusd),
                    ts,
                    attempt_id,
                ),
            )
        return {
            "settled_uusd": total_settled,
            "openai_gross_uusd": int(openai_gross_uusd),
            "openai_credit_applied_uusd": int(openai_credit_applied_uusd),
            "openai_residual_cash_uusd": int(openai_residual_cash_uusd),
            "twilio_settled_all_in_uusd": int(twilio_settled_all_in_uusd),
        }

    def enforce_watchdog(self, *, now: Optional[datetime] = None) -> list[str]:
        """Terminate any active sessions that exceeded the 11-minute watchdog deadline."""
        ts = self._utc_iso(now)
        terminated: list[str] = []
        with transaction(self._conn, immediate=True):
            rows = self._conn.execute(
                """
                SELECT attempt_id FROM integrated_sessions
                WHERE state IN ('reserved', 'connecting', 'bound')
                  AND watchdog_deadline_at <= ?;
                """,
                (ts,),
            ).fetchall()
            for row in rows:
                attempt_id = str(row["attempt_id"])
                self._conn.execute(
                    """
                    UPDATE integrated_sessions
                    SET state = 'ending',
                        media_status = 'watchdog_terminated',
                        updated_at = ?
                    WHERE attempt_id = ?;
                    """,
                    (ts, attempt_id),
                )
                terminated.append(attempt_id)
        return terminated
