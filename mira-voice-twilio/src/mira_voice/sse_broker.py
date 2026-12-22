"""Continuous SSE broker with uniform safety headers, 10s heartbeat, and <=250ms revocation."""

from __future__ import annotations

import asyncio
import json
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, AsyncIterator, Callable, Optional, Sequence

from mira_voice.interfaces import ACLRole, IncidentRecord, SafetyTier

DEFAULT_HEARTBEAT_INTERVAL_S = 10.0

CANONICAL_SSE_EVENTS: tuple[str, ...] = (
    "snapshot",
    "safety_hold_updated",
    "equipment_confirmed",
    "observation_recorded",
    "citation_verified",
    "content_confirmed",
    "release_state_changed",
    "heartbeat",
    "session_revoked",
)


@dataclass(frozen=True)
class SafetyHeader:
    """Uniform safety header included on every emitted SSE frame."""

    safety_tier: int
    safety_version: int
    job_revision: int
    hazard_active: bool = False

    @classmethod
    def from_incident(cls, incident: IncidentRecord) -> SafetyHeader:
        return cls(
            safety_tier=int(incident.safety_tier),
            safety_version=incident.safety_version,
            job_revision=incident.job_revision,
            hazard_active=incident.hazard_active,
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "safety_tier": self.safety_tier,
            "safety_tier_name": SafetyTier(self.safety_tier).name,
            "safety_version": self.safety_version,
            "job_revision": self.job_revision,
            "hazard_active": self.hazard_active,
        }


def format_sse_frame(
    event_name: str, payload: dict[str, Any], event_id: Optional[str] = None
) -> str:
    """Format a canonical Server-Sent Events frame."""
    if event_name not in CANONICAL_SSE_EVENTS:
        raise ValueError(f"Non-canonical SSE event: {event_name!r}")
    lines = []
    if event_id:
        lines.append(f"id: {event_id}")
    lines.append(f"event: {event_name}")
    lines.append(f"data: {json.dumps(payload, separators=(',', ':'))}")
    return "\n".join(lines) + "\n\n"


@dataclass
class _Subscriber:
    sub_id: str
    job_id: str
    role: ACLRole
    session_hmac: str
    queue: asyncio.Queue[Optional[str]] = field(default_factory=asyncio.Queue)
    closed: bool = False


class SSEBroker:
    """In-memory continuous SSE fan-out broker with <= 250 ms session revocation kill."""

    def __init__(self, *, heartbeat_interval_s: float = DEFAULT_HEARTBEAT_INTERVAL_S) -> None:
        self.heartbeat_interval_s = heartbeat_interval_s
        self._subscribers: dict[str, _Subscriber] = {}
        self._latest_safety: dict[str, SafetyHeader] = {}

    def active_subscriber_count(self, job_id: Optional[str] = None) -> int:
        if job_id is None:
            return len(self._subscribers)
        return sum(1 for sub in self._subscribers.values() if sub.job_id == job_id)

    def _build_envelope(
        self,
        event_name: str,
        safety_header: SafetyHeader,
        data: dict[str, Any],
    ) -> dict[str, Any]:
        return {
            "event": event_name,
            "safety_tier": safety_header.safety_tier,
            "safety_version": safety_header.safety_version,
            "job_revision": safety_header.job_revision,
            "hazard_active": safety_header.hazard_active,
            "ts_utc": datetime.now(timezone.utc).isoformat(),
            "data": data,
        }

    def publish(
        self,
        job_id: str,
        event_name: str,
        safety_header: SafetyHeader,
        data: dict[str, Any],
        *,
        target_roles: Optional[Sequence[ACLRole]] = None,
    ) -> int:
        """Publish a canonical SSE event with uniform safety header to matching subscribers."""
        if event_name not in CANONICAL_SSE_EVENTS:
            raise ValueError(f"Non-canonical SSE event: {event_name!r}")
        self._latest_safety[job_id] = safety_header
        envelope = self._build_envelope(event_name, safety_header, data)
        frame = format_sse_frame(event_name, envelope, event_id=uuid.uuid4().hex)

        delivered = 0
        allowed = set(target_roles) if target_roles is not None else None
        for sub in list(self._subscribers.values()):
            if sub.closed or sub.job_id != job_id:
                continue
            if allowed is not None and sub.role not in allowed:
                continue
            sub.queue.put_nowait(frame)
            delivered += 1
        return delivered

    def revoke(
        self,
        job_id: str,
        *,
        role: Optional[ACLRole] = None,
        session_hmac: Optional[str] = None,
        safety_header: Optional[SafetyHeader] = None,
        reason: str = "audience_revoked",
    ) -> int:
        """Push terminal `session_revoked` frame and close matching streams (<= 250 ms)."""
        header = safety_header or self._latest_safety.get(
            job_id, SafetyHeader(safety_tier=0, safety_version=0, job_revision=0)
        )
        envelope = self._build_envelope(
            "session_revoked",
            header,
            {"job_id": job_id, "reason": reason, "role": role.value if role else None},
        )
        frame = format_sse_frame("session_revoked", envelope, event_id=uuid.uuid4().hex)

        killed = 0
        for sub in list(self._subscribers.values()):
            if sub.job_id != job_id:
                continue
            if role is not None and sub.role != role:
                continue
            if session_hmac is not None and sub.session_hmac != session_hmac:
                continue
            if not sub.closed:
                sub.closed = True
                sub.queue.put_nowait(frame)
                sub.queue.put_nowait(None)  # terminal sentinel
                killed += 1
        return killed

    async def subscribe(
        self,
        *,
        job_id: str,
        role: ACLRole,
        session_hmac: str,
        initial_snapshot: dict[str, Any],
        safety_header: SafetyHeader,
        safety_header_provider: Optional[Callable[[], SafetyHeader]] = None,
        max_events: Optional[int] = None,
    ) -> AsyncIterator[str]:
        """Async generator yielding snapshot, live events, heartbeats, and revocation kill."""
        sub = _Subscriber(
            sub_id=uuid.uuid4().hex,
            job_id=job_id,
            role=role,
            session_hmac=session_hmac,
        )
        self._subscribers[sub.sub_id] = sub
        self._latest_safety[job_id] = safety_header

        emitted = 0
        try:
            init_envelope = self._build_envelope("snapshot", safety_header, initial_snapshot)
            yield format_sse_frame("snapshot", init_envelope, event_id=uuid.uuid4().hex)
            emitted += 1
            if max_events is not None and emitted >= max_events:
                return

            while True:
                try:
                    item = await asyncio.wait_for(
                        sub.queue.get(), timeout=self.heartbeat_interval_s
                    )
                except asyncio.TimeoutError:
                    current_header = (
                        safety_header_provider()
                        if safety_header_provider is not None
                        else self._latest_safety.get(job_id, safety_header)
                    )
                    hb_envelope = self._build_envelope(
                        "heartbeat",
                        current_header,
                        {"job_id": job_id, "role": role.value},
                    )
                    yield format_sse_frame("heartbeat", hb_envelope, event_id=uuid.uuid4().hex)
                    emitted += 1
                    if max_events is not None and emitted >= max_events:
                        return
                    continue

                if item is None:
                    return

                yield item
                emitted += 1
                if max_events is not None and emitted >= max_events:
                    return
        finally:
            sub.closed = True
            self._subscribers.pop(sub.sub_id, None)
