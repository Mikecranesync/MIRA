"""Dedicated /integrated/field authenticated WebSocket broker.

Completely separate from ConversationRelay `/ws/voice` and public SSE `/api/field/...`.
Enforces first-frame single-use ticket auth (no query credentials), snapshot/delta
envelopes, strict `sheet_ack` renewal with 17-tuple `mediaBoundaryProof`, and
bound `suppression_ack` handling for two-phase `offline_correction_lease`.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import os
import sqlite3
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable, Optional, Sequence

import httpx
from fastapi import WebSocket, WebSocketDisconnect

from mira_voice.db import transaction
from mira_voice.integrated.auth import compute_media_boundary_proof
from mira_voice.integrated.ledger import IntegratedLedger
from mira_voice.integrated.livekit_control import CONTROL_SECRET_HEADER, resolve_control_secret
from mira_voice.integrated.sessions import IntegratedSessionService

logger = logging.getLogger(__name__)

GRANTED_AUDIO_TTL_MS = 3000
GRANTED_DISPLAY_TTL_MS = 5000
AUTH_FIRST_FRAME_TIMEOUT_S = 5.0
INTERNAL_BROADCAST_TIMEOUT_S = 1.5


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
    last_sent_snapshot_order: tuple[int, int, int, int] = (-1, -1, -1, -1)
    sending: bool = False
    pending_snapshot: Optional[dict[str, Any]] = None
    pending_snapshot_order: tuple[int, int, int, int] = (-1, -1, -1, -1)
    pending_non_snapshots: list[dict[str, Any]] = field(default_factory=list)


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
        conn: Optional[sqlite3.Connection] = None,
        control_broadcast_url: Optional[str] = None,
        control_secret: Optional[str] = None,
        on_sheet_ack_granted: Optional[Callable[[str, str, str], Any]] = None,
    ) -> None:
        self._ledger = ledger
        self._sessions = sessions
        self._hmac_secret = hmac_secret
        self._allowed_origins = set(allowed_origins) if allowed_origins else None
        self._clock = clock
        self._conn: Optional[sqlite3.Connection] = (
            conn if conn is not None else getattr(ledger, "_conn", None)
        )
        self._explicit_broadcast_url = control_broadcast_url
        self._explicit_control_secret = control_secret
        self._on_sheet_ack_granted = on_sheet_ack_granted
        self._on_sheet_ack_session_granted: Optional[Callable[[str], Awaitable[Any]]] = None
        self._clients: dict[str, ConnectedFieldClient] = {}
        self._drain_tasks: set[asyncio.Task[Any]] = set()

    def set_on_sheet_ack_granted(self, callback: Optional[Callable[[str], Awaitable[Any]]]) -> None:
        """Register async callback invoked with session_id after sheet_ack_granted is sent."""
        self._on_sheet_ack_session_granted = callback

    def _now_ms(self) -> int:
        return int(self._clock().astimezone(timezone.utc).timestamp() * 1000)

    def _utc_iso(self) -> str:
        return (
            self._clock()
            .astimezone(timezone.utc)
            .replace(microsecond=0)
            .isoformat()
            .replace("+00:00", "Z")
        )

    def _resolve_broadcast_url(self) -> str:
        if self._explicit_broadcast_url is not None:
            return self._explicit_broadcast_url.strip().rstrip("/")
        return os.environ.get("MIRA_API_INTERNAL_URL", "").strip().rstrip("/")

    def _resolve_control_secret(self) -> str:
        return resolve_control_secret(self._explicit_control_secret)

    def _upsert_session_ack(
        self,
        *,
        session_id: str,
        tenant_id: str,
        job_id: str,
        expires_at_ms: int,
        watermarks: tuple[int, ...],
    ) -> None:
        if self._conn is None:
            return
        ts = self._utc_iso()
        with transaction(self._conn, immediate=True):
            self._conn.execute(
                """
                INSERT INTO integrated_field_acks (
                    session_id, tenant_id, job_id, expires_at_ms, watermarks_json, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(session_id) DO UPDATE SET
                    tenant_id = excluded.tenant_id,
                    job_id = excluded.job_id,
                    expires_at_ms = excluded.expires_at_ms,
                    watermarks_json = excluded.watermarks_json,
                    updated_at = excluded.updated_at;
                """,
                (
                    session_id,
                    tenant_id,
                    job_id,
                    int(expires_at_ms),
                    json.dumps(list(watermarks)),
                    ts,
                ),
            )

    def _delete_session_ack(self, session_id: str) -> None:
        if self._conn is None:
            return
        try:
            with transaction(self._conn, immediate=True):
                self._conn.execute(
                    "DELETE FROM integrated_field_acks WHERE session_id = ?;",
                    (session_id,),
                )
        except Exception:
            logger.warning("Failed to delete durable field ack for %s", session_id, exc_info=True)

    def invalidate_job_acks(self, tenant_id: str, job_id: str) -> int:
        """Invalidate both in-memory and durable SQLite WAL `sheet_ack` grants for a job."""
        cleared_local = 0
        for client in self._clients.values():
            if client.tenant_id == tenant_id and client.job_id == job_id:
                client.server_lease_expires_at_ms = 0
                client.acked_watermarks = None
                cleared_local += 1
        cleared_db = 0
        if self._conn is not None:
            with transaction(self._conn, immediate=True):
                cur = self._conn.execute(
                    """
                    DELETE FROM integrated_field_acks
                    WHERE tenant_id = ? AND job_id = ?;
                    """,
                    (tenant_id, job_id),
                )
                cleared_db = int(cur.rowcount or 0)
        return max(cleared_local, cleared_db)

    def has_valid_sheet_ack(self, *, session_id: str, snap: dict[str, Any]) -> bool:
        """Return True iff session holds an unexpired sheet_ack matching current watermarks."""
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
        now_ms = self._now_ms()

        client = self._clients.get(session_id)
        if client is not None:
            return (
                now_ms < client.server_lease_expires_at_ms
                and client.acked_watermarks == expected_wm
            )

        if self._conn is None:
            return False
        with transaction(self._conn, immediate=False):
            row = self._conn.execute(
                """
                SELECT tenant_id, job_id, expires_at_ms, watermarks_json
                FROM integrated_field_acks
                WHERE session_id = ?;
                """,
                (session_id,),
            ).fetchone()
        if row is None:
            return False
        snap_job = str(snap.get("job") or snap.get("job_id") or "")
        if snap_job and str(row["job_id"]) != snap_job:
            return False
        snap_tenant = str(snap.get("tenant_id") or "")
        if snap_tenant and str(row["tenant_id"]) != snap_tenant:
            return False
        if now_ms >= int(row["expires_at_ms"]):
            return False
        try:
            raw_wm = json.loads(str(row["watermarks_json"]))
            if not isinstance(raw_wm, list) or len(raw_wm) != 8:
                return False
            acked_wm = tuple(int(v) for v in raw_wm)
        except (TypeError, ValueError, json.JSONDecodeError):
            return False
        return acked_wm == expected_wm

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

    @staticmethod
    def _filter_message_for_recipient(
        message: dict[str, Any], *, recipient_user_id: Optional[str]
    ) -> dict[str, Any]:
        """Strip private observations that do not belong to the recipient user."""
        obs = message.get("observations")
        if not isinstance(obs, list):
            return message
        filtered = [
            o
            for o in obs
            if not (
                isinstance(o, dict)
                and bool(o.get("is_private"))
                and (
                    recipient_user_id is None
                    or str(o.get("actor_user_id") or "") != str(recipient_user_id)
                )
            )
        ]
        if len(filtered) == len(obs):
            return message
        cloned = dict(message)
        cloned["observations"] = filtered
        return cloned

    @staticmethod
    def _snapshot_order_key(message: dict[str, Any]) -> Optional[tuple[int, int, int, int]]:
        if message.get("type") != "snapshot":
            return None
        return (
            int(message.get("seq") or 0),
            int(message.get("job_revision") or 0),
            int(message.get("lookup_generation") or 0),
            1 if bool(message.get("playback_stopped")) else 0,
        )

    @classmethod
    def _should_deliver_to_client(
        cls, client: ConnectedFieldClient, message: dict[str, Any]
    ) -> bool:
        """Enforce monotonic per-recipient snapshot ordering across broadcasts (R3-H1)."""
        order = cls._snapshot_order_key(message)
        if order is None:
            return True
        prev = client.last_sent_snapshot_order
        if order < prev:
            return False
        # Reserve watermark synchronously BEFORE awaiting send_json so suspended earlier
        # broadcasts cannot regress this recipient after a newer Stop/Hold snapshot completes.
        client.last_sent_snapshot_order = order
        return True

    def _schedule_cancel_drain(self, client: ConnectedFieldClient) -> None:
        """Schedule an independent drain task if pending frames remain after cancellation."""
        if client.pending_snapshot is None and not client.pending_non_snapshots:
            return
        try:
            t = asyncio.get_running_loop().create_task(
                self._drain_after_cancel(client.session_id, client)
            )
            self._drain_tasks.add(t)
            t.add_done_callback(self._drain_tasks.discard)
        except RuntimeError:
            pass

    async def _drain_pending_frames(self, client: ConnectedFieldClient) -> None:
        """Drain queued frames atomically; restore undelivered snapshot if canceled (R6-H1)."""
        while client.pending_non_snapshots or client.pending_snapshot is not None:
            if client.pending_non_snapshots:
                nxt = client.pending_non_snapshots[0]
                await client.websocket.send_json(nxt)
                if client.pending_non_snapshots and client.pending_non_snapshots[0] is nxt:
                    client.pending_non_snapshots.pop(0)
            elif client.pending_snapshot is not None:
                snap_msg = client.pending_snapshot
                snap_order = client.pending_snapshot_order
                client.pending_snapshot = None
                client.pending_snapshot_order = (-1, -1, -1, -1)
                if snap_order >= client.last_sent_snapshot_order:
                    prev_order = client.last_sent_snapshot_order
                    client.last_sent_snapshot_order = snap_order
                    try:
                        await client.websocket.send_json(snap_msg)
                    except asyncio.CancelledError:
                        # R6-H1: Restore undelivered snapshot unless a strictly newer one arrived.
                        client.last_sent_snapshot_order = prev_order
                        if snap_order > client.pending_snapshot_order:
                            client.pending_snapshot = snap_msg
                            client.pending_snapshot_order = snap_order
                        raise

    async def _drain_after_cancel(self, sid: str, client: ConnectedFieldClient) -> None:
        """Deliver preserved queued Stop/snapshots if the previous sender was canceled (R5-H1)."""
        if self._clients.get(sid) is not client or client.sending:
            return
        client.sending = True
        canceled = False
        try:
            await self._drain_pending_frames(client)
        except asyncio.CancelledError:
            canceled = True
            raise
        except Exception:
            self._clients.pop(sid, None)
            self._delete_session_ack(sid)
            client.pending_snapshot = None
            client.pending_snapshot_order = (-1, -1, -1, -1)
            client.pending_non_snapshots.clear()
        finally:
            client.sending = False
            if canceled and self._clients.get(sid) is client:
                self._schedule_cancel_drain(client)

    def _enqueue_for_client(self, client: ConnectedFieldClient, message: dict[str, Any]) -> bool:
        """Synchronously enqueue a message on one client, enforcing monotonic snapshot floor."""
        order = self._snapshot_order_key(message)
        scoped_msg = self._filter_message_for_recipient(message, recipient_user_id=client.user_id)
        if order is not None:
            floor = max(client.last_sent_snapshot_order, client.pending_snapshot_order)
            if order < floor:
                return False
            client.pending_snapshot = scoped_msg
            client.pending_snapshot_order = order
            return True
        client.pending_non_snapshots.append(scoped_msg)
        return True

    async def _deliver_to_client(
        self, client: ConnectedFieldClient, message: dict[str, Any]
    ) -> bool:
        """Deliver per-client with monotonic snapshot ordering and cancel-safe coalescing."""
        if not self._enqueue_for_client(client, message):
            return False
        if client.sending:
            return True
        client.sending = True
        canceled = False
        failed = False
        try:
            await self._drain_pending_frames(client)
            return True
        except asyncio.CancelledError:
            canceled = True
            raise
        except Exception:
            failed = True
            raise
        finally:
            client.sending = False
            if failed:
                client.pending_snapshot = None
                client.pending_snapshot_order = (-1, -1, -1, -1)
                client.pending_non_snapshots.clear()
            elif canceled:
                self._schedule_cancel_drain(client)

    async def broadcast_to_job(
        self,
        *,
        tenant_id: str,
        job_id: str,
        message: dict[str, Any],
        forward_remote: bool = True,
    ) -> int:
        targets = [
            (sid, client)
            for sid, client in list(self._clients.items())
            if client.tenant_id == tenant_id and client.job_id == job_id
        ]
        # R7-H1: Enqueue onto EVERY recipient synchronously BEFORE any await so canceling
        # a direct Stop broadcast while Client 1 is suspended still guarantees delivery to
        # BOTH Client 1 and Client 2 via cancel-recovery drain.
        queued_targets: list[tuple[str, ConnectedFieldClient]] = []
        for sid, client in targets:
            if self._enqueue_for_client(client, message):
                queued_targets.append((sid, client))

        sent = 0
        try:
            for sid, client in queued_targets:
                if client.sending:
                    sent += 1
                    continue
                client.sending = True
                failed = False
                try:
                    await self._drain_pending_frames(client)
                    sent += 1
                except asyncio.CancelledError:
                    raise
                except Exception:
                    failed = True
                    self._clients.pop(sid, None)
                    self._delete_session_ack(sid)
                finally:
                    client.sending = False
                    if failed:
                        client.pending_snapshot = None
                        client.pending_snapshot_order = (-1, -1, -1, -1)
                        client.pending_non_snapshots.clear()
        except asyncio.CancelledError:
            for sid, client in queued_targets:
                if self._clients.get(sid) is client and not client.sending:
                    self._schedule_cancel_drain(client)
            raise

        if forward_remote:
            base_url = self._resolve_broadcast_url()
            if base_url:
                headers = {"Content-Type": "application/json"}
                secret = self._resolve_control_secret()
                if secret:
                    headers[CONTROL_SECRET_HEADER] = secret
                try:
                    async with httpx.AsyncClient(
                        timeout=httpx.Timeout(INTERNAL_BROADCAST_TIMEOUT_S)
                    ) as hc:
                        resp = await hc.post(
                            f"{base_url}/internal/field/broadcast",
                            json={
                                "tenant_id": tenant_id,
                                "job_id": job_id,
                                "message": message,
                            },
                            headers=headers,
                        )
                        if resp.status_code == 200:
                            data = resp.json()
                            if isinstance(data, dict):
                                sent += int(data.get("sent", 0))
                except Exception:
                    logger.warning(
                        "Failed to forward field broadcast for job %s to %s",
                        job_id,
                        base_url,
                        exc_info=True,
                    )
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
            # 4. Send initial authoritative snapshot (serialized & recipient-scoped).
            snap = self._ledger.get_snapshot(
                tenant_id=client.tenant_id,
                job_id=client.job_id,
                session_id=client.session_id,
            )
            await self._deliver_to_client(client, snap)

            # 5. Process subsequent frames.
            while True:
                raw_msg = await websocket.receive_text()
                try:
                    msg = json.loads(raw_msg)
                except json.JSONDecodeError:
                    await self._deliver_to_client(client, {"type": "error", "code": "INVALID_JSON"})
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
                    await self._deliver_to_client(client, fresh)

                elif mtype == "sheet_ack":
                    reply = self._process_sheet_ack(client, msg)
                    await self._deliver_to_client(client, reply)
                    if reply.get("type") == "sheet_ack_granted":
                        if self._on_sheet_ack_granted is not None:
                            try:
                                res = self._on_sheet_ack_granted(
                                    client.tenant_id, client.job_id, client.session_id
                                )
                                if inspect.isawaitable(res):
                                    await res
                            except Exception:
                                logger.warning(
                                    "on_sheet_ack_granted callback failed for session %s",
                                    client.session_id,
                                    exc_info=True,
                                )
                        if self._on_sheet_ack_session_granted is not None:
                            await self._on_sheet_ack_session_granted(client.session_id)

                elif mtype == "suppression_ack":
                    reply = self._process_suppression_ack(client, msg)
                    await self._deliver_to_client(client, reply)

                elif mtype == "ping":
                    await self._deliver_to_client(
                        client, {"type": "pong", "server_ms": self._now_ms()}
                    )

        except WebSocketDisconnect:
            pass
        finally:
            self._clients.pop(client.session_id, None)
            self._delete_session_ack(client.session_id)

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
        self._upsert_session_ack(
            session_id=client.session_id,
            tenant_id=client.tenant_id,
            job_id=client.job_id,
            expires_at_ms=expires_at_ms,
            watermarks=client.acked_watermarks,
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
