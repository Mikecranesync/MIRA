"""Single Outbound Sender Gate for Twilio ConversationRelay speech framing."""

from __future__ import annotations

import threading
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from enum import IntEnum
from typing import Any, Callable, Optional, Sequence


class OutboundPriority(IntEnum):
    """P5 -> P1 outbound speech priority lattice (higher value preempts lower)."""

    P1_NORMAL_REPLY = 1
    P2_TYPED_EDIT_BRIDGE = 2
    P3_CONFIRMATION_GATE = 3
    P4_BARGE_IN_CANCEL = 4
    P5_SAFETY_STOP = 5


P1 = OutboundPriority.P1_NORMAL_REPLY
P2 = OutboundPriority.P2_TYPED_EDIT_BRIDGE
P3 = OutboundPriority.P3_CONFIRMATION_GATE
P4 = OutboundPriority.P4_BARGE_IN_CANCEL
P5 = OutboundPriority.P5_SAFETY_STOP


@dataclass(frozen=True)
class DualStartClock:
    """Paired wall-clock UTC and monotonic nanosecond timestamps."""

    wall_start_utc: str
    mono_start_ns: int

    def elapsed_ms(self, now_mono_ns: Optional[int] = None) -> float:
        current = time.monotonic_ns() if now_mono_ns is None else now_mono_ns
        return max(0.0, (current - self.mono_start_ns) / 1_000_000.0)


@dataclass(frozen=True)
class ActiveUtterance:
    """In-flight outbound utterance tracked by the sender gate."""

    utterance_id: str
    generation: int
    priority: OutboundPriority
    clock: DualStartClock
    source_event_id: Optional[str] = None
    chunks_sent: int = 0


@dataclass(frozen=True)
class SendDecision:
    """Outcome of attempting to admit or emit outbound speech through the gate."""

    admitted: bool
    discarded: bool
    preempted_utterance_id: Optional[str] = None
    stop_correlation_id: Optional[str] = None
    utterance_id: Optional[str] = None
    generation: int = 0
    priority: OutboundPriority = P1
    frames_sent: int = 0
    reason: str = ""
    clock: Optional[DualStartClock] = None


@dataclass(frozen=True)
class DiscardRecord:
    """Explicitly discarded outbound request (never queued)."""

    priority: OutboundPriority
    active_priority: OutboundPriority
    active_utterance_id: str
    reason: str
    wall_utc: str
    mono_ns: int


@dataclass
class GateMetrics:
    """Observable counters for sender-gate verification and telemetry."""

    admitted_count: int = 0
    discarded_count: int = 0
    preemption_count: int = 0
    frames_emitted: int = 0
    stale_chunk_rejections: int = 0
    stop_correlations: list[dict[str, Any]] = field(default_factory=list)
    discard_log: list[DiscardRecord] = field(default_factory=list)


def _now_dual_clock(
    wall_fn: Callable[[], datetime],
    mono_fn: Callable[[], int],
) -> DualStartClock:
    return DualStartClock(
        wall_start_utc=wall_fn().astimezone(timezone.utc).isoformat(),
        mono_start_ns=mono_fn(),
    )


class SingleOutboundSenderGate:
    """Thread-safe single outbound sender gate with P5->P1 preemption and zero queueing."""

    def __init__(
        self,
        emit_fn: Optional[Callable[[dict[str, Any]], None]] = None,
        *,
        wall_clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
        mono_clock: Callable[[], int] = time.monotonic_ns,
    ) -> None:
        self._lock = threading.RLock()
        self._emit_fn = emit_fn
        self._wall_clock = wall_clock
        self._mono_clock = mono_clock
        self.session_clock = _now_dual_clock(self._wall_clock, self._mono_clock)
        self._active: Optional[ActiveUtterance] = None
        self._generation = 0
        self._preempted_ids: set[str] = set()
        self.emitted_frames: list[dict[str, Any]] = []
        self.metrics = GateMetrics()

    @property
    def active_utterance(self) -> Optional[ActiveUtterance]:
        with self._lock:
            return self._active

    @property
    def current_generation(self) -> int:
        with self._lock:
            return self._generation

    def _emit(self, frame: dict[str, Any]) -> None:
        self.emitted_frames.append(frame)
        self.metrics.frames_emitted += 1
        if self._emit_fn is not None:
            self._emit_fn(frame)

    def _record_preemption_locked(
        self,
        *,
        preempting_priority: OutboundPriority,
        reason: str,
        clock: DualStartClock,
    ) -> tuple[str, str]:
        assert self._active is not None
        victim = self._active
        self._preempted_ids.add(victim.utterance_id)
        stop_correlation_id = f"stop-{uuid.uuid4().hex[:12]}"
        self._generation += 1
        stop_frame = {
            "type": "clear",
            "stop_correlation_id": stop_correlation_id,
            "preempted_utterance_id": victim.utterance_id,
            "preempted_priority": int(victim.priority),
            "preempting_priority": int(preempting_priority),
            "generation": self._generation,
            "reason": reason,
            "wall_utc": clock.wall_start_utc,
            "mono_ns": clock.mono_start_ns,
            "elapsed_ms": victim.clock.elapsed_ms(clock.mono_start_ns),
        }
        self._emit(stop_frame)
        self.metrics.preemption_count += 1
        self.metrics.stop_correlations.append(stop_frame)
        self._active = None
        return victim.utterance_id, stop_correlation_id

    def begin_utterance(
        self,
        priority: OutboundPriority,
        *,
        source_event_id: Optional[str] = None,
        reason: str = "outbound_speech",
    ) -> SendDecision:
        """Admit a new utterance if idle or strictly higher priority; otherwise discard."""
        with self._lock:
            clock = _now_dual_clock(self._wall_clock, self._mono_clock)
            preempted_id: Optional[str] = None
            stop_corr_id: Optional[str] = None

            if self._active is not None:
                if priority <= self._active.priority:
                    discard_reason = (
                        f"discarded_lower_or_equal_priority:{priority.name}"
                        f"<=active:{self._active.priority.name}"
                    )
                    self.metrics.discarded_count += 1
                    self.metrics.discard_log.append(
                        DiscardRecord(
                            priority=priority,
                            active_priority=self._active.priority,
                            active_utterance_id=self._active.utterance_id,
                            reason=discard_reason,
                            wall_utc=clock.wall_start_utc,
                            mono_ns=clock.mono_start_ns,
                        )
                    )
                    return SendDecision(
                        admitted=False,
                        discarded=True,
                        utterance_id=None,
                        generation=self._generation,
                        priority=priority,
                        reason=discard_reason,
                        clock=clock,
                    )
                preempted_id, stop_corr_id = self._record_preemption_locked(
                    preempting_priority=priority,
                    reason=reason,
                    clock=clock,
                )

            self._generation += 1
            utterance_id = f"utt-{uuid.uuid4().hex[:12]}"
            self._active = ActiveUtterance(
                utterance_id=utterance_id,
                generation=self._generation,
                priority=priority,
                clock=clock,
                source_event_id=source_event_id,
            )
            self.metrics.admitted_count += 1
            return SendDecision(
                admitted=True,
                discarded=False,
                preempted_utterance_id=preempted_id,
                stop_correlation_id=stop_corr_id,
                utterance_id=utterance_id,
                generation=self._generation,
                priority=priority,
                reason="admitted",
                clock=clock,
            )

    def send_chunk(
        self,
        utterance_id: str,
        generation: int,
        token: str,
        *,
        last: bool,
        metadata: Optional[dict[str, Any]] = None,
    ) -> bool:
        """Emit a single ConversationRelay text frame iff utterance is still active and current."""
        with self._lock:
            if (
                self._active is None
                or utterance_id in self._preempted_ids
                or self._active.utterance_id != utterance_id
                or self._active.generation != generation
            ):
                self.metrics.stale_chunk_rejections += 1
                return False

            now_mono = self._mono_clock()
            frame: dict[str, Any] = {
                "type": "text",
                "token": token,
                "last": bool(last),
                "utterance_id": utterance_id,
                "generation": generation,
                "priority": int(self._active.priority),
                "elapsed_ms": self._active.clock.elapsed_ms(now_mono),
            }
            if metadata:
                frame["metadata"] = dict(metadata)
            self._emit(frame)

            if last:
                self._active = None
            else:
                self._active = ActiveUtterance(
                    utterance_id=self._active.utterance_id,
                    generation=self._active.generation,
                    priority=self._active.priority,
                    clock=self._active.clock,
                    source_event_id=self._active.source_event_id,
                    chunks_sent=self._active.chunks_sent + 1,
                )
            return True

    def send_chunks(
        self,
        priority: OutboundPriority,
        chunks: Sequence[str],
        *,
        source_event_id: Optional[str] = None,
        reason: str = "outbound_speech",
        metadata: Optional[dict[str, Any]] = None,
    ) -> SendDecision:
        """Atomically admit and frame multi-chunk speech with last:false..last:true."""
        non_empty = [c for c in chunks if c != ""]
        if not non_empty:
            non_empty = [""]

        decision = self.begin_utterance(priority, source_event_id=source_event_id, reason=reason)
        if not decision.admitted or decision.utterance_id is None:
            return decision

        sent = 0
        total = len(non_empty)
        for idx, chunk in enumerate(non_empty):
            is_last = idx == total - 1
            ok = self.send_chunk(
                decision.utterance_id,
                decision.generation,
                chunk,
                last=is_last,
                metadata=metadata,
            )
            if not ok:
                break
            sent += 1

        return SendDecision(
            admitted=True,
            discarded=False,
            preempted_utterance_id=decision.preempted_utterance_id,
            stop_correlation_id=decision.stop_correlation_id,
            utterance_id=decision.utterance_id,
            generation=decision.generation,
            priority=priority,
            frames_sent=sent,
            reason="sent" if sent == total else "preempted_mid_stream",
            clock=decision.clock,
        )

    def send_typed_edit_bridge(
        self,
        summary_text: str,
        *,
        job_revision: int,
        source_event_id: str,
    ) -> SendDecision:
        """Emit a P2 typed-edit audio bridge (preempts P1; discarded if P3..P5 is active)."""
        bridge_text = f"Updated note revision {job_revision}: {summary_text.strip()}"
        return self.send_chunks(
            P2,
            [bridge_text],
            source_event_id=source_event_id,
            reason="typed_edit_audio_bridge",
            metadata={"bridge": "typed_edit", "job_revision": job_revision},
        )

    def preempt_or_stop(
        self,
        *,
        priority: OutboundPriority = P4,
        reason: str = "barge_in",
    ) -> Optional[str]:
        """Stop an in-flight utterance of lower/equal priority and return stop_correlation_id."""
        with self._lock:
            if self._active is None:
                return None
            if priority < self._active.priority:
                return None
            clock = _now_dual_clock(self._wall_clock, self._mono_clock)
            _, stop_corr_id = self._record_preemption_locked(
                preempting_priority=priority,
                reason=reason,
                clock=clock,
            )
            return stop_corr_id
