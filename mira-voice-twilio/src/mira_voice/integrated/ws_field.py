"""Dedicated /integrated/field authenticated WebSocket broker.

Completely separate from ConversationRelay `/ws/voice` and public SSE `/api/field/...`.
Enforces first-frame single-use ticket auth (no query credentials), snapshot/delta
envelopes, strict `sheet_ack` renewal with 17-tuple `mediaBoundaryProof`, and
bound `suppression_ack` handling for two-phase `offline_correction_lease`.
"""

from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable, Optional, Sequence

from fastapi import WebSocket, WebSocketDisconnect

from mira_voice.integrated.auth import compute_media_boundary_proof
from mira_voice.integrated.ledger import IntegratedLedger
from mira_voice.integrated.sessions import IntegratedSessionService

GRANTED_AUDIO_TTL_MS = 3000
GRANTED_DISPLAY_TTL_MS = 5000
AUTH_FIRST_FRAME_TIMEOUT_S = 5.0


@dataclass
class ConnectedFieldClient:
    websocket: WebSocket
    session_id: str
    attempt_id: str
    tenant_id: str
    user_id: str
    device_id: str
    job_id: str
    last_renewal_seq: int = 0
    server_lease_expires_at_ms: int = 0
    acked_watermarks: Optional[tuple[int, ...]] = None


class IntegratedFieldBroker:
    """Manages authenticated `/integrated/field` WebSocket sessions and delta broadcasts."""

    def __init__(
        self,
        *,
        ledger: IntegratedLedger,
        sessions: IntegratedSessionService,
        hmac_secret: bytes,
        allowed_origins: Optional[Sequence[str]] = None,
        clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
        on_sheet_ack_granted: Optional[Callable[[str], Awaitable[Any]]] = None,
    ) -> None:
        self._ledger = ledger
        self._sessions = sessions
        self._hmac_secret = hmac_secret
        self._allowed_origins = set(allowed_origins) if allowed_origins else None
        self._clock = clock
        self._on_sheet_ack_granted = on_sheet_ack_granted
        self._clients: dict[str, ConnectedFieldClient] = {}

    def set_on_sheet_ack_granted(
        self, callback: Optional[Callable[[str], Awaitable[Any]]]
    ) -> None:
        """Register async callback invoked with session_id after sheet_ack_granted is sent."""
        self._on_sheet_ack_granted = callback

    def _now_ms(self) -> int:
        return int(self._clock().astimezone(timezone.utc).timestamp() * 1000)

    def has_valid_sheet_ack(self, *, session_id: str, snap: dict[str, Any]) -> bool:
        """Return True iff session holds an unexpired sheet_ack matching current watermarks."""
        client = self._clients.get(session_id)
        if client is None:
            return False
        if self._now_ms() >= client.server_lease_expires_at_ms:
            return False
        if (
            str(snap.get("effective_hold") or "") != "NONE"
            or str(snap.get("lease_state") or "") != "none"
            or bool(snap.get("unresolved_correction_fence"))
        ):
            return False
        expected_wm = (
            int(snap["safety_version"]),
            int(snap["site_hold_version"]),
            int(snap["asset_hold_version"]),
            int(snap["external_latch_version"]),
            int(snap["correction_fence_version"]),
            int(snap["lease_epoch"]),
            int(snap["asset_epoch"]),
            int(snap["fact_epoch"]),
        )
        return client.acked_watermarks == expected_wm

    def active_peer_sessions_for_job(
        self, *, tenant_id: str, job_id: str, exclude_device_id: Optional[str] = None
    ) -> list[str]:
        peers: list[str] = []
        for client in self._clients.values():
            if client.tenant_id == tenant_id and client.job_id == job_id:
                if exclude_device_id and client.device_id == exclude_device_id:
                    continue
                peers.append(client.session_id)
        return sorted(peers)

    async def broadcast_to_job(
        self, *, tenant_id: str, job_id: str, message: dict[str, Any]
    ) -> int:
        sent = 0
        for sid, client in list(self._clients.items()):
            if client.tenant_id == tenant_id and client.job_id == job_id:
                try:
                    await client.websocket.send_json(message)
                    sent += 1
                except Exception:
                    self._clients.pop(sid, None)
        return sent

    async def handle_websocket(self, websocket: WebSocket) -> None:
        # 1. Reject query-string credentials unconditionally.
        if "token" in websocket.query_params or "ticket" in websocket.query_params:
            await websocket.close(code=1008, reason="query_credentials_prohibited")
            return

        # 2. Enforce origin allowlist when configured.
        if self._allowed_origins is not None:
            origin = websocket.headers.get("origin") or ""
            if origin not in self._allowed_origins:
                await websocket.close(code=1008, reason="origin_not_allowed")
                return

        await websocket.accept()

        # 3. Require first-frame auth with single-use hashed-at-rest ticket within 5s.
        try:
            raw_first = await asyncio.wait_for(
                websocket.receive_text(), timeout=AUTH_FIRST_FRAME_TIMEOUT_S
            )
            first_frame = json.loads(raw_first)
        except Exception:
            await websocket.close(code=1008, reason="auth_timeout_or_invalid_frame")
            return

        if not isinstance(first_frame, dict) or first_frame.get("type") != "auth":
            await websocket.close(code=1008, reason="auth_frame_required")
            return

        ticket = str(first_frame.get("ticket") or "")
        meta = self._sessions.consume_ws_ticket(raw_ticket=ticket)
        if meta is None:
            await websocket.close(code=1008, reason="invalid_or_consumed_ticket")
            return

        client = ConnectedFieldClient(
            websocket=websocket,
            session_id=meta["session_id"],
            attempt_id=meta["attempt_id"],
            tenant_id=meta["tenant_id"],
            user_id=meta["user_id"],
            device_id=meta["authenticated_device_id"],
            job_id=meta["job_id"],
        )
        self._clients[client.session_id] = client

        try:
            # 4. Send initial authoritative snapshot.
            snap = self._ledger.get_snapshot(
                tenant_id=client.tenant_id,
                job_id=client.job_id,
                session_id=client.session_id,
            )
            await websocket.send_json(snap)

            # 5. Process subsequent frames.
            while True:
                raw_msg = await websocket.receive_text()
                try:
                    msg = json.loads(raw_msg)
                except json.JSONDecodeError:
                    await websocket.send_json({"type": "error", "code": "INVALID_JSON"})
                    continue

                if not isinstance(msg, dict):
                    continue
                mtype = msg.get("type")

                if mtype == "request_snapshot":
                    fresh = self._ledger.get_snapshot(
                        tenant_id=client.tenant_id,
                        job_id=client.job_id,
                        session_id=client.session_id,
                    )
                    await websocket.send_json(fresh)

                elif mtype == "sheet_ack":
                    reply = self._process_sheet_ack(client, msg)
                    await websocket.send_json(reply)
                    if (
                        reply.get("type") == "sheet_ack_granted"
                        and self._on_sheet_ack_granted is not None
                    ):
                        await self._on_sheet_ack_granted(client.session_id)

                elif mtype == "suppression_ack":
                    reply = self._process_suppression_ack(client, msg)
                    await websocket.send_json(reply)

                elif mtype == "ping":
                    await websocket.send_json({"type": "pong", "server_ms": self._now_ms()})

        except WebSocketDisconnect:
            pass
        finally:
            self._clients.pop(client.session_id, None)

    def _process_sheet_ack(
        self, client: ConnectedFieldClient, msg: dict[str, Any]
    ) -> dict[str, Any]:
        """Validate sheet_ack against current authoritative state and mint mediaBoundaryProof."""
        # Identity binding check
        if (
            str(msg.get("session_id") or "") != client.session_id
            or str(msg.get("attempt_id") or "") != client.attempt_id
            or str(msg.get("job_id") or "") != client.job_id
            or str(msg.get("tenant_id") or "") != client.tenant_id
        ):
            return {"type": "sheet_ack_rejected", "code": "IDENTITY_MISMATCH"}

        try:
            renewal_seq = int(msg["renewal_seq"])
            readiness_gen = int(msg["readiness_generation"])
        except (KeyError, TypeError, ValueError):
            return {"type": "sheet_ack_rejected", "code": "MISSING_REQUIRED_FIELDS"}

        if renewal_seq <= client.last_renewal_seq:
            return {"type": "sheet_ack_rejected", "code": "STALE_RENEWAL_SEQ"}

        snap = self._ledger.get_snapshot(
            tenant_id=client.tenant_id,
            job_id=client.job_id,
            session_id=client.session_id,
        )

        # Unconditional fail-closed gates (for every participant including lease holder)
        if snap["effective_hold"] != "NONE" or str(msg.get("effective_hold") or "") != "NONE":
            return {"type": "sheet_ack_rejected", "code": "EFFECTIVE_HOLD_ACTIVE"}
        if snap["lease_state"] != "none" or str(msg.get("lease_state") or "") != "none":
            return {"type": "sheet_ack_rejected", "code": "LEASE_ACTIVE_OR_RESERVED"}
        if snap["unresolved_correction_fence"] or bool(msg.get("unresolved_correction_fence")):
            return {"type": "sheet_ack_rejected", "code": "CORRECTION_FENCE_ACTIVE"}

        # Watermark / epoch equality check
        if (
            str(msg.get("site_id") or "") != str(snap["site"])
            or str(msg.get("asset_id") or "") != str(snap["asset_id"])
            or int(msg.get("job_revision", -1)) != int(snap["job_revision"])
            or int(msg.get("safety_version", -1)) != int(snap["safety_version"])
            or int(msg.get("site_hold_version", -1)) != int(snap["site_hold_version"])
            or int(msg.get("asset_hold_version", -1)) != int(snap["asset_hold_version"])
            or int(msg.get("external_latch_version", -1)) != int(snap["external_latch_version"])
            or int(msg.get("correction_fence_version", -1)) != int(snap["correction_fence_version"])
            or int(msg.get("lease_epoch", -1)) != int(snap["lease_epoch"])
            or int(msg.get("asset_epoch", -1)) != int(snap["asset_epoch"])
            or int(msg.get("fact_epoch", -1)) != int(snap["fact_epoch"])
        ):
            return {"type": "sheet_ack_rejected", "code": "STALE_READINESS_WATERMARK"}

        now_ms = self._now_ms()
        expires_at_ms = now_ms + GRANTED_DISPLAY_TTL_MS
        client.last_renewal_seq = renewal_seq
        client.server_lease_expires_at_ms = expires_at_ms
        client.acked_watermarks = (
            int(snap["safety_version"]),
            int(snap["site_hold_version"]),
            int(snap["asset_hold_version"]),
            int(snap["external_latch_version"]),
            int(snap["correction_fence_version"]),
            int(snap["lease_epoch"]),
            int(snap["asset_epoch"]),
            int(snap["fact_epoch"]),
        )

        proof = compute_media_boundary_proof(
            secret_key=self._hmac_secret,
            attempt_id=client.attempt_id,
            tenant_id=client.tenant_id,
            site_id=str(snap["site"]),
            asset_id=str(snap["asset_id"]),
            readiness_generation=readiness_gen,
            job_revision=int(snap["job_revision"]),
            safety_version=int(snap["safety_version"]),
            site_hold_version=int(snap["site_hold_version"]),
            asset_hold_version=int(snap["asset_hold_version"]),
            external_latch_version=int(snap["external_latch_version"]),
            effective_hold="NONE",
            correction_fence_version=int(snap["correction_fence_version"]),
            unresolved_correction_fence=False,
            lease_epoch=int(snap["lease_epoch"]),
            lease_state="none",
            asset_epoch=int(snap["asset_epoch"]),
            fact_epoch=int(snap["fact_epoch"]),
        )
        return {
            "type": "sheet_ack_granted",
            "renewal_seq": renewal_seq,
            "readiness_generation": readiness_gen,
            "granted_audio_ttl_ms": GRANTED_AUDIO_TTL_MS,
            "granted_display_ttl_ms": GRANTED_DISPLAY_TTL_MS,
            "server_lease_expires_at_ms": expires_at_ms,
            "mediaBoundaryProof": proof,
        }

    def _process_suppression_ack(
        self, client: ConnectedFieldClient, msg: dict[str, Any]
    ) -> dict[str, Any]:
        """Validate bound suppression_ack and advance lease_reserved -> lease_active."""
        try:
            job_id = str(msg["job_id"])
            reservation_epoch = int(msg["reservation_epoch"])
            peer_session_id = str(msg["peer_session_id"])
            readiness_generation = int(msg["readiness_generation"])
            device_id = str(msg["device_id"])
            lease_epoch = int(msg["lease_epoch"])
        except (KeyError, TypeError, ValueError):
            return {
                "type": "suppression_ack_result",
                "accepted": False,
                "reason": "INVALID_PAYLOAD",
            }

        if (
            job_id != client.job_id
            or peer_session_id != client.session_id
            or device_id != client.device_id
        ):
            return {
                "type": "suppression_ack_result",
                "accepted": False,
                "reason": "IDENTITY_MISMATCH",
            }

        res = self._ledger.record_suppression_ack(
            tenant_id=client.tenant_id,
            job_id=job_id,
            reservation_epoch=reservation_epoch,
            peer_session_id=peer_session_id,
            readiness_generation=readiness_generation,
            device_id=device_id,
            lease_epoch=lease_epoch,
        )
        return {"type": "suppression_ack_result", **res}
