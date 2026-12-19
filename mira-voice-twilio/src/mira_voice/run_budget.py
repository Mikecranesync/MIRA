"""Fixed-point integer micro-dollar (uUSD) RunBudgetGuard implementing AT-12."""

from __future__ import annotations

import sqlite3
import threading
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import ROUND_UP, Decimal
from typing import Any, Callable, Mapping, Optional, Union

import httpx

from mira_voice.db import transaction
from mira_voice.interfaces import BudgetReservationResult, BudgetSettlementResult

UUSD_PER_USD = 1_000_000
G6_1LEG_ALL_IN_UUSD_PER_MIN = 102_175  # $0.102175/min exact
G6_11MIN_RESERVE_UUSD = 1_123_925  # 11 * 102_175 uUSD
DECLINED_1LEG_UUSD = 9_775  # $0.009775 exact

ACTIVE_TOTAL_CAP_UUSD = 19_500_000  # $19.50 active cap across all windows
ACTIVE_PAUSE_THRESHOLD_UUSD = 500_000  # $0.50 active remaining pause threshold
DECLINE_RESERVE_CAP_UUSD = 500_000  # $0.50 bounded decline reserve (51 legs = 498,525; 1,475 left)
DECLINE_RESERVE_COVERED_LEGS = 51
DECLINE_RESERVE_RESIDUAL_AFTER_51_UUSD = 1_475  # 500_000 - (51 * 9_775)
TWILIO_API_BASE_URL = "https://api.twilio.com/2010-04-01"

DEV_QA_WINDOW_CAP_UUSD = 4_000_000  # $4.00 ceiling for dev_qa
PRE_JUDGING_WINDOW_CAP_UUSD = 4_000_000  # $4.00 ceiling for pre_judging
OFFICIAL_JUDGING_WINDOW_CAP_UUSD = 16_000_000  # $16.00 ceiling (NOT guaranteed)

PRE_JUDGING_DAILY_HARD_CAP_UUSD = 1_250_000  # $1.25/day hard cap
OFFICIAL_JUDGING_DAILY_SOFT_ALERT_UUSD = 3_000_000  # $3.00/day soft alert only

CALL_G2_01_COST_UUSD = 494_140
CALL_G2_01_CAP_UUSD = 600_000
CALL_G3_COST_STOP_COST_UUSD = 243_380
CALL_G3_COST_STOP_CAP_UUSD = 400_000

VALID_WINDOWS = frozenset({"dev_qa", "pre_judging", "official_judging"})


class BudgetExceeded(RuntimeError):
    """Raised when a pre-dial budget reservation exceeds the active or paused cap."""

    def __init__(
        self,
        message: str,
        *,
        requested_uusd: int,
        remaining_uusd: int,
        reason: str = "budget_exceeded",
    ) -> None:
        super().__init__(message)
        self.requested_uusd = requested_uusd
        self.remaining_uusd = remaining_uusd
        self.reason = reason


def usd_to_uusd(amount: Union[Decimal, str, int]) -> int:
    """Convert USD to integer micro-dollars using Decimal ROUND_UP (never float)."""
    if isinstance(amount, float):
        raise TypeError("float is forbidden for currency math; pass Decimal, str, or int")
    dec = Decimal(str(amount))
    if dec < 0:
        raise ValueError("USD amount must be non-negative")
    scaled = (dec * Decimal(UUSD_PER_USD)).quantize(Decimal("1"), rounding=ROUND_UP)
    return int(scaled)


def compute_call_cost_uusd(
    minutes: int,
    rate_uusd_per_min: int = G6_1LEG_ALL_IN_UUSD_PER_MIN,
) -> int:
    """Compute exact integer micro-dollar call reservation cost."""
    if minutes <= 0:
        raise ValueError("minutes must be positive")
    if rate_uusd_per_min <= 0:
        raise ValueError("rate_uusd_per_min must be positive")
    return minutes * rate_uusd_per_min


@dataclass(frozen=True)
class DeclineLegResult:
    """Outcome of recording a declined 1-min leg against the bounded decline reserve."""

    entry_id: str
    billed_uusd: int
    total_declines_uusd: int
    raw_residual_uusd: int
    admitted_remaining_uusd: int
    in_flight_arrivals: int
    upstream_pause_triggered: bool


@dataclass(frozen=True)
class DIDPauseAttemptResult:
    """Outcome of an automated Twilio IncomingPhoneNumber DID-pause attempt."""

    attempted: bool
    succeeded: bool
    http_status: Optional[int]
    reason: str
    endpoint_url: str
    error: Optional[str] = None


class TwilioDIDPauseHook:
    """Twilio REST hook that clears VoiceUrl="" when RunBudgetGuard hits a pause threshold."""

    def __init__(
        self,
        *,
        account_sid: str,
        auth_token: str,
        phone_number_sid: str,
        http_transport: Optional[httpx.BaseTransport] = None,
        timeout_s: float = 5.0,
        api_base_url: str = TWILIO_API_BASE_URL,
    ) -> None:
        if not account_sid or not auth_token or not phone_number_sid:
            raise ValueError("account_sid, auth_token, and phone_number_sid are required")
        self.account_sid = account_sid
        self._auth_token = auth_token
        self.phone_number_sid = phone_number_sid
        self._transport = http_transport
        self.timeout_s = float(timeout_s)
        self.endpoint_url = (
            f"{api_base_url.rstrip('/')}/Accounts/{account_sid}"
            f"/IncomingPhoneNumbers/{phone_number_sid}.json"
        )

    def pause_did(self, *, reason: str = "budget_threshold_breached") -> DIDPauseAttemptResult:
        """POST VoiceUrl="" to Twilio IncomingPhoneNumbers API; fails honestly on errors."""
        try:
            with httpx.Client(transport=self._transport, timeout=self.timeout_s) as client:
                response = client.post(
                    self.endpoint_url,
                    auth=(self.account_sid, self._auth_token),
                    data={"VoiceUrl": ""},
                )
        except httpx.HTTPError as exc:
            return DIDPauseAttemptResult(
                attempted=True,
                succeeded=False,
                http_status=None,
                reason=reason,
                endpoint_url=self.endpoint_url,
                error=str(exc),
            )

        ok = 200 <= response.status_code < 300
        return DIDPauseAttemptResult(
            attempted=True,
            succeeded=ok,
            http_status=response.status_code,
            reason=reason,
            endpoint_url=self.endpoint_url,
            error=None if ok else f"twilio_http_{response.status_code}",
        )


class RunBudgetGuard:
    """SQLite-backed atomic integer micro-dollar BudgetGuard enforcing AT-12."""

    def __init__(
        self,
        conn: sqlite3.Connection,
        *,
        active_total_cap_uusd: int = ACTIVE_TOTAL_CAP_UUSD,
        decline_reserve_cap_uusd: int = DECLINE_RESERVE_CAP_UUSD,
        window_caps_uusd: Optional[Mapping[str, int]] = None,
        pre_judging_daily_hard_cap_uusd: int = PRE_JUDGING_DAILY_HARD_CAP_UUSD,
        official_judging_daily_soft_alert_uusd: int = OFFICIAL_JUDGING_DAILY_SOFT_ALERT_UUSD,
        rate_uusd_per_min: int = G6_1LEG_ALL_IN_UUSD_PER_MIN,
        g6_upstream_cutoff_verified: bool = False,
        did_pause_hook: Optional[TwilioDIDPauseHook] = None,
        clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
    ) -> None:
        self._conn = conn
        self._lock = threading.RLock()
        self.active_total_cap_uusd = int(active_total_cap_uusd)
        self.decline_reserve_cap_uusd = int(decline_reserve_cap_uusd)
        self.window_caps_uusd: dict[str, int] = {
            "dev_qa": DEV_QA_WINDOW_CAP_UUSD,
            "pre_judging": PRE_JUDGING_WINDOW_CAP_UUSD,
            "official_judging": OFFICIAL_JUDGING_WINDOW_CAP_UUSD,
        }
        if window_caps_uusd:
            for key, val in window_caps_uusd.items():
                if key not in VALID_WINDOWS:
                    raise ValueError(f"Invalid window_name: {key!r}")
                self.window_caps_uusd[key] = int(val)
        self.pre_judging_daily_hard_cap_uusd = int(pre_judging_daily_hard_cap_uusd)
        self.official_judging_daily_soft_alert_uusd = int(official_judging_daily_soft_alert_uusd)
        self.rate_uusd_per_min = int(rate_uusd_per_min)
        self.g6_upstream_cutoff_verified = bool(g6_upstream_cutoff_verified)
        self._did_pause_hook = did_pause_hook
        self._clock = clock
        self.daily_soft_alerts: list[dict[str, Any]] = []
        self.pause_attempts: list[DIDPauseAttemptResult] = []

    def _now(self) -> datetime:
        return self._clock().astimezone(timezone.utc)

    def _validate_window(self, window_name: str) -> None:
        if window_name not in VALID_WINDOWS:
            raise ValueError(f"Unknown budget window: {window_name!r}")

    def _committed_active_uusd_locked(
        self,
        *,
        window_name: Optional[str] = None,
        utc_day_prefix: Optional[str] = None,
    ) -> int:
        clauses = ["entry_type = 'reservation'"]
        params: list[Any] = []
        if window_name is not None:
            clauses.append("window_name = ?")
            params.append(window_name)
        if utc_day_prefix is not None:
            clauses.append("substr(created_at, 1, 10) = ?")
            params.append(utc_day_prefix)

        sql = (
            "SELECT COALESCE(SUM(CASE "
            "WHEN settlement_status = 'PENDING_SETTLEMENT' THEN reserved_uusd "
            "WHEN settlement_status = 'SETTLED' THEN COALESCE(settled_uusd, reserved_uusd) "
            "ELSE 0 END), 0) AS committed "
            f"FROM budget_ledger WHERE {' AND '.join(clauses)}"
        )
        row = self._conn.execute(sql, params).fetchone()
        return int(row["committed"]) if row is not None else 0

    def _committed_declines_uusd_locked(self) -> int:
        row = self._conn.execute(
            """
            SELECT COALESCE(SUM(amount_uusd), 0) AS total_declines
              FROM budget_ledger
             WHERE entry_type = 'decline_reserve'
            """
        ).fetchone()
        return int(row["total_declines"]) if row is not None else 0

    def _is_upstream_paused_locked(self) -> bool:
        row = self._conn.execute(
            """
            SELECT 1
              FROM budget_ledger
             WHERE upstream_pause_triggered = 1
             LIMIT 1
            """
        ).fetchone()
        if row is not None:
            return True
        raw_decline_rem = self.decline_reserve_cap_uusd - self._committed_declines_uusd_locked()
        return raw_decline_rem < DECLINED_1LEG_UUSD

    def _effective_limits_locked(
        self, window_name: str, now_dt: datetime
    ) -> dict[str, Optional[int]]:
        day_prefix = now_dt.strftime("%Y-%m-%d")
        total_committed = self._committed_active_uusd_locked()
        window_committed = self._committed_active_uusd_locked(window_name=window_name)
        daily_committed = self._committed_active_uusd_locked(
            window_name=window_name, utc_day_prefix=day_prefix
        )

        total_rem_raw = self.active_total_cap_uusd - total_committed
        window_cap = self.window_caps_uusd[window_name]
        window_rem_raw = window_cap - window_committed

        daily_hard_cap: Optional[int] = None
        daily_rem_raw: Optional[int] = None
        if window_name == "pre_judging":
            daily_hard_cap = self.pre_judging_daily_hard_cap_uusd
            daily_rem_raw = daily_hard_cap - daily_committed

        candidates = [total_rem_raw, window_rem_raw]
        if daily_rem_raw is not None:
            candidates.append(daily_rem_raw)
        effective_raw = min(candidates)

        return {
            "total_committed": total_committed,
            "window_committed": window_committed,
            "daily_committed": daily_committed,
            "total_rem_raw": total_rem_raw,
            "window_rem_raw": window_rem_raw,
            "daily_hard_cap": daily_hard_cap,
            "daily_rem_raw": daily_rem_raw,
            "effective_raw": effective_raw,
            "effective_clamped": max(0, effective_raw),
        }

    def is_upstream_paused(self) -> bool:
        """Return True if upstream DID pause has been triggered or decline reserve < 9,775 uUSD."""
        with self._lock:
            return self._is_upstream_paused_locked()

    def check_unattended_g6_readiness(self) -> dict[str, Any]:
        """Explicitly report unattended live G6 blocked unless upstream cutoff is verified."""
        if not self.g6_upstream_cutoff_verified:
            return {
                "allowed": False,
                "blocked": True,
                "g6_upstream_cutoff_verified": False,
                "reason": "unattended_g6_blocked_missing_verified_upstream_cutoff",
            }
        return {
            "allowed": not self.is_upstream_paused(),
            "blocked": self.is_upstream_paused(),
            "g6_upstream_cutoff_verified": True,
            "reason": "upstream_paused" if self.is_upstream_paused() else "ready",
        }

    def remaining_uusd(self, window_name: str) -> int:
        """Return clamped non-negative min(daily, window, total) remaining micro-dollars."""
        self._validate_window(window_name)
        with self._lock:
            if self._is_upstream_paused_locked():
                return 0
            limits = self._effective_limits_locked(window_name, self._now())
            return int(limits["effective_clamped"] or 0)

    def raw_decline_reserve_residual_uusd(self) -> int:
        """Return exact un-clamped decline reserve residual (preserved even if <= 0)."""
        with self._lock:
            return self.decline_reserve_cap_uusd - self._committed_declines_uusd_locked()

    def remaining_decline_reserve_uusd(self) -> int:
        """Return admission-clamped decline reserve remaining (>= 0)."""
        return max(0, self.raw_decline_reserve_residual_uusd())

    def _run_did_pause_hook_locked(
        self,
        *,
        call_sid: Optional[str],
        window_name: str,
        reason: str,
        residual_uusd: int,
        decline_entry_id: Optional[str] = None,
    ) -> DIDPauseAttemptResult:
        """Invoke TwilioDIDPauseHook and record honest status in budget_ledger."""
        assert self._did_pause_hook is not None
        attempt = self._did_pause_hook.pause_did(reason=reason)
        self.pause_attempts.append(attempt)

        now_iso = self._now().isoformat()
        pause_id = f"pse-{uuid.uuid4().hex[:12]}"
        triggered_flag = 1 if attempt.succeeded else 0
        status_value = "SETTLED" if attempt.succeeded else "PENDING_SETTLEMENT"
        decline_rem = self.decline_reserve_cap_uusd - self._committed_declines_uusd_locked()

        with transaction(self._conn, immediate=True):
            self._conn.execute(
                """
                INSERT INTO budget_ledger (
                    entry_id,
                    call_sid,
                    window_name,
                    entry_type,
                    amount_uusd,
                    reserved_uusd,
                    settled_uusd,
                    residual_uusd,
                    decline_reserve_uusd,
                    window_cap_uusd,
                    daily_cap_uusd,
                    upstream_pause_triggered,
                    settlement_status,
                    created_at
                ) VALUES (?, ?, ?, 'did_pause', 0, 0, 0, ?, ?, ?, NULL, ?, ?, ?)
                """,
                (
                    pause_id,
                    call_sid,
                    window_name,
                    residual_uusd,
                    decline_rem,
                    self.window_caps_uusd[window_name],
                    triggered_flag,
                    status_value,
                    now_iso,
                ),
            )
            if decline_entry_id is not None and attempt.succeeded:
                self._conn.execute(
                    """
                    UPDATE budget_ledger
                       SET upstream_pause_triggered = 1
                     WHERE entry_id = ?
                    """,
                    (decline_entry_id,),
                )
        return attempt

    def evaluate_and_trigger_did_pause(
        self,
        *,
        call_sid: Optional[str] = None,
        window_name: str = "official_judging",
    ) -> Optional[DIDPauseAttemptResult]:
        """Trigger TwilioDIDPauseHook if active < 500,000 uUSD or decline < 9,775 uUSD."""
        self._validate_window(window_name)
        if self._did_pause_hook is None:
            return None
        with self._lock:
            active_rem = self.active_total_cap_uusd - self._committed_active_uusd_locked()
            decline_rem = self.decline_reserve_cap_uusd - self._committed_declines_uusd_locked()
            if active_rem < ACTIVE_PAUSE_THRESHOLD_UUSD:
                return self._run_did_pause_hook_locked(
                    call_sid=call_sid,
                    window_name=window_name,
                    reason="active_budget_threshold_breached",
                    residual_uusd=active_rem,
                )
            if decline_rem < DECLINED_1LEG_UUSD:
                return self._run_did_pause_hook_locked(
                    call_sid=call_sid,
                    window_name=window_name,
                    reason="decline_reserve_threshold_breached",
                    residual_uusd=decline_rem,
                )
            return None

    def reserve_exact_uusd(
        self,
        call_sid: str,
        window_name: str,
        amount_uusd: int,
        *,
        allowed_minutes: int = 1,
        raise_on_exceeded: bool = False,
    ) -> BudgetReservationResult:
        """Atomically reserve an exact micro-dollar amount under min(daily, window, total)."""
        self._validate_window(window_name)
        if amount_uusd <= 0:
            raise ValueError("amount_uusd must be positive")

        with self._lock:
            now_dt = self._now()
            now_iso = now_dt.isoformat()
            with transaction(self._conn, immediate=True):
                if self._is_upstream_paused_locked():
                    if raise_on_exceeded:
                        raise BudgetExceeded(
                            "Upstream DID pause active; admission clamped to 0",
                            requested_uusd=amount_uusd,
                            remaining_uusd=0,
                            reason="upstream_paused",
                        )
                    return BudgetReservationResult(
                        admitted=False,
                        reservation_id=None,
                        reserved_uusd=0,
                        allowed_minutes=0,
                        remaining_uusd=0,
                        upstream_pause_triggered=True,
                        reason="upstream_paused",
                    )

                limits = self._effective_limits_locked(window_name, now_dt)
                effective_rem = int(limits["effective_clamped"] or 0)

                if amount_uusd > effective_rem:
                    reason = "budget_exceeded"
                    if limits["daily_rem_raw"] is not None and amount_uusd > max(
                        0, int(limits["daily_rem_raw"])
                    ):
                        reason = "pre_judging_daily_hard_cap_exceeded"
                    elif amount_uusd > max(0, int(limits["window_rem_raw"] or 0)):
                        reason = "window_cap_exceeded"
                    elif amount_uusd > max(0, int(limits["total_rem_raw"] or 0)):
                        reason = "active_total_cap_exceeded"

                    if raise_on_exceeded:
                        raise BudgetExceeded(
                            f"Refused pre-dial {call_sid}: requested {amount_uusd} uUSD > "
                            f"remaining {effective_rem} uUSD ({reason})",
                            requested_uusd=amount_uusd,
                            remaining_uusd=effective_rem,
                            reason=reason,
                        )
                    return BudgetReservationResult(
                        admitted=False,
                        reservation_id=None,
                        reserved_uusd=0,
                        allowed_minutes=0,
                        remaining_uusd=effective_rem,
                        upstream_pause_triggered=False,
                        reason=reason,
                    )

                reservation_id = f"res-{uuid.uuid4().hex[:12]}"
                daily_cap = limits["daily_hard_cap"]
                window_cap = self.window_caps_uusd[window_name]
                decline_rem = self.decline_reserve_cap_uusd - self._committed_declines_uusd_locked()

                self._conn.execute(
                    """
                    INSERT INTO budget_ledger (
                        entry_id,
                        call_sid,
                        window_name,
                        entry_type,
                        amount_uusd,
                        reserved_uusd,
                        settled_uusd,
                        residual_uusd,
                        decline_reserve_uusd,
                        window_cap_uusd,
                        daily_cap_uusd,
                        upstream_pause_triggered,
                        settlement_status,
                        created_at
                    ) VALUES (
                        ?, ?, ?, 'reservation', ?, ?, NULL, 0, ?, ?, ?, 0, 'PENDING_SETTLEMENT', ?
                    )
                    """,
                    (
                        reservation_id,
                        call_sid,
                        window_name,
                        amount_uusd,
                        amount_uusd,
                        decline_rem,
                        window_cap,
                        daily_cap,
                        now_iso,
                    ),
                )

                new_daily_committed = int(limits["daily_committed"] or 0) + amount_uusd
                reason_out = "admitted"
                if (
                    window_name == "official_judging"
                    and new_daily_committed > self.official_judging_daily_soft_alert_uusd
                ):
                    reason_out = "admitted_with_daily_soft_alert"
                    self.daily_soft_alerts.append(
                        {
                            "call_sid": call_sid,
                            "reservation_id": reservation_id,
                            "utc_day": now_dt.strftime("%Y-%m-%d"),
                            "daily_committed_uusd": new_daily_committed,
                            "soft_alert_uusd": self.official_judging_daily_soft_alert_uusd,
                        }
                    )

                new_remaining = max(0, effective_rem - amount_uusd)
                new_total_active_rem = self.active_total_cap_uusd - (
                    int(limits["total_committed"] or 0) + amount_uusd
                )

            upstream_paused = False
            if (
                self._did_pause_hook is not None
                and new_total_active_rem < ACTIVE_PAUSE_THRESHOLD_UUSD
            ):
                attempt = self._run_did_pause_hook_locked(
                    call_sid=call_sid,
                    window_name=window_name,
                    reason="active_budget_threshold_breached",
                    residual_uusd=new_total_active_rem,
                )
                upstream_paused = attempt.succeeded

            return BudgetReservationResult(
                admitted=True,
                reservation_id=reservation_id,
                reserved_uusd=amount_uusd,
                allowed_minutes=allowed_minutes,
                remaining_uusd=new_remaining,
                upstream_pause_triggered=upstream_paused,
                reason=reason_out,
            )

    def reserve_call(
        self,
        call_sid: str,
        window_name: str,
        minutes: int,
    ) -> BudgetReservationResult:
        """Reserve minutes at the configured 1-leg all-in micro-dollar rate (BudgetGuard API)."""
        required_uusd = compute_call_cost_uusd(minutes, self.rate_uusd_per_min)
        return self.reserve_exact_uusd(
            call_sid,
            window_name,
            required_uusd,
            allowed_minutes=minutes,
            raise_on_exceeded=False,
        )

    def settle_call(
        self,
        reservation_id: str,
        settled_uusd: int,
    ) -> BudgetSettlementResult:
        """Settle a reservation, preserving actual billed amounts and residuals in budget_ledger."""
        if settled_uusd < 0:
            raise ValueError("settled_uusd must be non-negative")

        with self._lock:
            now_iso = self._now().isoformat()
            with transaction(self._conn, immediate=True):
                row = self._conn.execute(
                    """
                    SELECT * FROM budget_ledger
                     WHERE entry_id = ? AND entry_type = 'reservation'
                    """,
                    (reservation_id,),
                ).fetchone()
                if row is None:
                    raise KeyError(f"Unknown reservation_id: {reservation_id}")

                reserved_uusd = int(row["reserved_uusd"])
                residual_uusd = reserved_uusd - settled_uusd
                status = "RELEASED" if settled_uusd == 0 else "SETTLED"

                self._conn.execute(
                    """
                    UPDATE budget_ledger
                       SET settled_uusd = ?,
                           residual_uusd = ?,
                           settlement_status = ?
                     WHERE entry_id = ?
                    """,
                    (settled_uusd, residual_uusd, status, reservation_id),
                )

                settlement_entry_id = f"set-{uuid.uuid4().hex[:12]}"
                self._conn.execute(
                    """
                    INSERT INTO budget_ledger (
                        entry_id,
                        call_sid,
                        window_name,
                        entry_type,
                        amount_uusd,
                        reserved_uusd,
                        settled_uusd,
                        residual_uusd,
                        decline_reserve_uusd,
                        window_cap_uusd,
                        daily_cap_uusd,
                        upstream_pause_triggered,
                        settlement_status,
                        created_at
                    ) VALUES (?, ?, ?, 'settlement', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        settlement_entry_id,
                        row["call_sid"],
                        row["window_name"],
                        settled_uusd,
                        reserved_uusd,
                        settled_uusd,
                        residual_uusd,
                        row["decline_reserve_uusd"],
                        row["window_cap_uusd"],
                        row["daily_cap_uusd"],
                        row["upstream_pause_triggered"],
                        status,
                        now_iso,
                    ),
                )

                return BudgetSettlementResult(
                    reservation_id=reservation_id,
                    settled_uusd=settled_uusd,
                    residual_uusd=residual_uusd,
                    settlement_status=status,
                    metadata={
                        "settlement_entry_id": settlement_entry_id,
                        "reserved_uusd": reserved_uusd,
                        "window_name": row["window_name"],
                    },
                )

    def record_declined_leg(
        self,
        *,
        call_sid: str,
        window_name: str = "official_judging",
        billed_uusd: int = DECLINED_1LEG_UUSD,
        in_flight_arrivals: int = 0,
    ) -> DeclineLegResult:
        """Record a declined leg; preserve actual residuals even when admission clamps to 0."""
        self._validate_window(window_name)
        if billed_uusd < 0:
            raise ValueError("billed_uusd must be non-negative")
        if in_flight_arrivals < 0:
            raise ValueError("in_flight_arrivals must be non-negative")

        with self._lock:
            now_iso = self._now().isoformat()
            with transaction(self._conn, immediate=True):
                prior_declines = self._committed_declines_uusd_locked()
                new_total_declines = prior_declines + billed_uusd
                raw_residual = self.decline_reserve_cap_uusd - new_total_declines
                effective_with_in_flight = raw_residual - (in_flight_arrivals * DECLINED_1LEG_UUSD)
                trigger_pause = effective_with_in_flight < DECLINED_1LEG_UUSD

                entry_id = f"dec-{uuid.uuid4().hex[:12]}"
                initial_pause_flag = 1 if (trigger_pause and self._did_pause_hook is None) else 0
                self._conn.execute(
                    """
                    INSERT INTO budget_ledger (
                        entry_id,
                        call_sid,
                        window_name,
                        entry_type,
                        amount_uusd,
                        reserved_uusd,
                        settled_uusd,
                        residual_uusd,
                        decline_reserve_uusd,
                        window_cap_uusd,
                        daily_cap_uusd,
                        upstream_pause_triggered,
                        settlement_status,
                        created_at
                    ) VALUES (?, ?, ?, 'decline_reserve', ?, 0, ?, ?, ?, ?, NULL, ?, 'DECLINED', ?)
                    """,
                    (
                        entry_id,
                        call_sid,
                        window_name,
                        billed_uusd,
                        billed_uusd,
                        raw_residual,
                        raw_residual,
                        self.window_caps_uusd[window_name],
                        initial_pause_flag,
                        now_iso,
                    ),
                )

                if trigger_pause and self._did_pause_hook is None:
                    pause_id = f"pse-{uuid.uuid4().hex[:12]}"
                    self._conn.execute(
                        """
                        INSERT INTO budget_ledger (
                            entry_id,
                            call_sid,
                            window_name,
                            entry_type,
                            amount_uusd,
                            reserved_uusd,
                            settled_uusd,
                            residual_uusd,
                            decline_reserve_uusd,
                            window_cap_uusd,
                            daily_cap_uusd,
                            upstream_pause_triggered,
                            settlement_status,
                            created_at
                        ) VALUES (?, ?, ?, 'did_pause', 0, 0, 0, ?, ?, ?, NULL, 1, 'DECLINED', ?)
                        """,
                        (
                            pause_id,
                            call_sid,
                            window_name,
                            raw_residual,
                            raw_residual,
                            self.window_caps_uusd[window_name],
                            now_iso,
                        ),
                    )

            upstream_pause_result = trigger_pause
            if trigger_pause and self._did_pause_hook is not None:
                attempt = self._run_did_pause_hook_locked(
                    call_sid=call_sid,
                    window_name=window_name,
                    reason="decline_reserve_threshold_breached",
                    residual_uusd=raw_residual,
                    decline_entry_id=entry_id,
                )
                upstream_pause_result = attempt.succeeded

            return DeclineLegResult(
                entry_id=entry_id,
                billed_uusd=billed_uusd,
                total_declines_uusd=new_total_declines,
                raw_residual_uusd=raw_residual,
                admitted_remaining_uusd=max(0, raw_residual),
                in_flight_arrivals=in_flight_arrivals,
                upstream_pause_triggered=upstream_pause_result,
            )
