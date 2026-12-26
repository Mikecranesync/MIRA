"""Authenticated internal HTTP control plane for OVH 2-process LiveKit staging.

Provides `LiveKitControlServer` (default `127.0.0.1:8092`) allowing the API process
to push immediate (<10 ms) hold suppression and `sheet_ack` grant notifications to
the separate LiveKit worker OS process, plus a loopback/internal health endpoint.

Security invariants:
- `POST /internal/livekit/suppress` and `POST /internal/livekit/sheet-ack-granted`
  enforce constant-time `hmac.compare_digest` verification of `x-mira-control-secret`
  against `MIRA_LIVEKIT_CONTROL_SECRET` (fallback `MIRA_VOICE_INTERNAL_SECRET`) and
  fail closed (`401`/`403`) whenever missing, wrong, or unconfigured.
- `GET /internal/livekit/health` returns only `{"status": "ok", "active_sessions": N}`
  for internal container/loopback healthchecks without exposing secrets.
"""

from __future__ import annotations

import asyncio
import hmac
import logging
import os
import socket
import threading
from typing import Any, Mapping, Optional

import uvicorn
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

logger = logging.getLogger(__name__)

CONTROL_SECRET_HEADER = "x-mira-control-secret"
DEFAULT_CONTROL_HOST = "127.0.0.1"
DEFAULT_CONTROL_PORT = 8092


def resolve_control_secret(
    explicit_secret: Optional[str] = None,
    *,
    env: Optional[Mapping[str, str]] = None,
) -> str:
    """Resolve the shared internal control secret (primary or fallback env var)."""
    if explicit_secret is not None:
        return explicit_secret.strip()
    source = os.environ if env is None else env
    primary = (source.get("MIRA_LIVEKIT_CONTROL_SECRET") or "").strip()
    if primary:
        return primary
    return (source.get("MIRA_VOICE_INTERNAL_SECRET") or "").strip()


def verify_control_secret(
    headers: Mapping[str, str],
    *,
    expected_secret: Optional[str] = None,
    env: Optional[Mapping[str, str]] = None,
) -> tuple[bool, int, str]:
    """Verify `x-mira-control-secret` via constant-time compare; fail closed on any error."""
    expected = resolve_control_secret(expected_secret, env=env)
    if not expected:
        return False, 403, "CONTROL_SECRET_NOT_CONFIGURED"
    norm = {k.lower(): v for k, v in headers.items()}
    provided = (norm.get(CONTROL_SECRET_HEADER) or "").strip()
    if not provided:
        return False, 401, "MISSING_CONTROL_SECRET"
    if not hmac.compare_digest(provided, expected):
        return False, 403, "INVALID_CONTROL_SECRET"
    return True, 200, "OK"


def create_livekit_control_app(
    livekit_broker: Any,
    *,
    control_secret: Optional[str] = None,
    env: Optional[Mapping[str, str]] = None,
) -> Starlette:
    """Build the Starlette ASGI app for the worker's internal HTTP control plane."""

    def _check_auth(request: Request) -> Optional[JSONResponse]:
        ok, status_code, code = verify_control_secret(
            request.headers, expected_secret=control_secret, env=env
        )
        if not ok:
            return JSONResponse(
                status_code=status_code,
                content={"detail": code},
                headers={"Cache-Control": "no-store"},
            )
        return None

    async def health(_request: Request) -> JSONResponse:
        active = len(livekit_broker.active_attempt_ids())
        return JSONResponse(
            status_code=200,
            content={"status": "ok", "active_sessions": active},
            headers={"Cache-Control": "no-store"},
        )

    async def suppress(request: Request) -> JSONResponse:
        err = _check_auth(request)
        if err is not None:
            return err
        try:
            body = await request.json()
        except Exception:
            return JSONResponse(status_code=400, content={"detail": "INVALID_JSON"})
        if not isinstance(body, dict):
            return JSONResponse(status_code=400, content={"detail": "INVALID_PAYLOAD"})

        tenant_id = str(body.get("tenant_id") or "").strip()
        job_id = str(body.get("job_id") or "").strip()
        reason = str(body.get("reason") or "external_control_suppress").strip()
        raw_speak = body.get("speak_message")
        speak_message = str(raw_speak) if raw_speak is not None else None
        if not tenant_id or not job_id:
            return JSONResponse(
                status_code=400, content={"detail": "MISSING_TENANT_OR_JOB_ID"}
            )

        notified = await livekit_broker.notify_job_suppressed(
            tenant_id=tenant_id,
            job_id=job_id,
            reason=reason,
            speak_message=speak_message,
            forward_remote=False,
        )
        return JSONResponse(
            status_code=200,
            content={"status": "ok", "notified": int(notified)},
            headers={"Cache-Control": "no-store"},
        )

    async def sheet_ack_granted(request: Request) -> JSONResponse:
        err = _check_auth(request)
        if err is not None:
            return err
        try:
            body = await request.json()
        except Exception:
            return JSONResponse(status_code=400, content={"detail": "INVALID_JSON"})
        if not isinstance(body, dict):
            return JSONResponse(status_code=400, content={"detail": "INVALID_PAYLOAD"})

        tenant_id = str(body.get("tenant_id") or "").strip()
        job_id = str(body.get("job_id") or "").strip()
        session_id = str(body.get("session_id") or "").strip()
        if not tenant_id or not job_id or not session_id:
            return JSONResponse(
                status_code=400, content={"detail": "MISSING_REQUIRED_FIELDS"}
            )

        notified = await livekit_broker.notify_sheet_ack_granted(
            tenant_id=tenant_id,
            job_id=job_id,
            session_id=session_id,
            forward_remote=False,
        )
        return JSONResponse(
            status_code=200,
            content={"status": "ok", "notified": int(notified)},
            headers={"Cache-Control": "no-store"},
        )

    return Starlette(
        routes=[
            Route("/internal/livekit/health", health, methods=["GET"]),
            Route("/internal/livekit/suppress", suppress, methods=["POST"]),
            Route("/internal/livekit/sheet-ack-granted", sheet_ack_granted, methods=["POST"]),
        ]
    )


class LiveKitControlServer:
    """Lightweight Starlette + Uvicorn internal control server for the LiveKit worker."""

    def __init__(
        self,
        livekit_broker: Any,
        *,
        host: str = DEFAULT_CONTROL_HOST,
        port: int = DEFAULT_CONTROL_PORT,
        control_secret: Optional[str] = None,
        env: Optional[Mapping[str, str]] = None,
    ) -> None:
        self._broker = livekit_broker
        self._host = host.strip() or DEFAULT_CONTROL_HOST
        self._port = int(port)
        self._control_secret = control_secret
        self._env = dict(env) if env is not None else None
        self._app = create_livekit_control_app(
            livekit_broker, control_secret=control_secret, env=self._env
        )
        self._sock: Optional[socket.socket] = None
        self._server: Optional[uvicorn.Server] = None
        self._task: Optional[asyncio.Task[None]] = None
        self._thread: Optional[threading.Thread] = None
        self._thread_loop: Optional[asyncio.AbstractEventLoop] = None
        self._bound_port: Optional[int] = None

    @classmethod
    def from_env(
        cls,
        *,
        livekit_broker: Any,
        env: Optional[Mapping[str, str]] = None,
    ) -> LiveKitControlServer:
        source = os.environ if env is None else env
        host = (source.get("MIRA_LIVEKIT_CONTROL_HOST") or DEFAULT_CONTROL_HOST).strip()
        raw_port = (source.get("MIRA_LIVEKIT_CONTROL_PORT") or str(DEFAULT_CONTROL_PORT)).strip()
        try:
            port = int(raw_port)
        except ValueError:
            port = DEFAULT_CONTROL_PORT
        secret = resolve_control_secret(env=source)
        return cls(
            livekit_broker,
            host=host or DEFAULT_CONTROL_HOST,
            port=port,
            control_secret=secret if secret else None,
            env=source,
        )

    @property
    def host(self) -> str:
        return self._host

    @property
    def port(self) -> int:
        return self._bound_port if self._bound_port is not None else self._port

    @property
    def base_url(self) -> str:
        return f"http://{self._host}:{self.port}"

    @property
    def app(self) -> Starlette:
        return self._app

    @property
    def is_running(self) -> bool:
        return self._server is not None and bool(self._server.started)

    async def start(self) -> None:
        """Bind TCP socket and start serving on the current asyncio event loop."""
        if self._server is not None and self._task is not None and not self._task.done():
            return

        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((self._host, self._port))
        sock.listen(128)
        sock.setblocking(False)
        self._sock = sock
        self._bound_port = int(sock.getsockname()[1])

        config = uvicorn.Config(
            self._app,
            host=self._host,
            port=self._bound_port,
            log_level="warning",
            access_log=False,
        )
        server = uvicorn.Server(config)
        # Prevent uvicorn from installing OS signal handlers over the worker process.
        server.install_signal_handlers = lambda: None  # type: ignore[method-assign]
        self._server = server
        self._task = asyncio.create_task(server.serve(sockets=[sock]))

        for _ in range(200):
            if server.started:
                return
            if self._task.done():
                exc = self._task.exception()
                if exc is not None:
                    raise exc
                raise RuntimeError("LiveKitControlServer exited before starting")
            await asyncio.sleep(0.01)
        raise TimeoutError("LiveKitControlServer failed to start within 2s")

    async def stop(self) -> None:
        """Gracefully stop serving and close the listening socket."""
        server = self._server
        task = self._task
        self._server = None
        self._task = None
        if server is not None:
            server.should_exit = True
        if task is not None and not task.done():
            try:
                await asyncio.wait_for(task, timeout=3.0)
            except (asyncio.TimeoutError, asyncio.CancelledError):
                task.cancel()
        if self._sock is not None:
            try:
                self._sock.close()
            except OSError:
                pass
            self._sock = None
        self._bound_port = None

    def start_in_background_thread(self) -> None:
        """Start the control server in a dedicated daemon thread (for sync CLI entrypoints)."""
        if self._thread is not None and self._thread.is_alive():
            return
        ready_evt = threading.Event()
        err_holder: list[BaseException] = []

        def _runner() -> None:
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            self._thread_loop = loop
            try:
                loop.run_until_complete(self.start())
            except BaseException as exc:  # pragma: no cover - defensive
                err_holder.append(exc)
                ready_evt.set()
                loop.close()
                return
            ready_evt.set()
            try:
                if self._task is not None:
                    loop.run_until_complete(self._task)
            finally:
                loop.close()

        thread = threading.Thread(target=_runner, name="mira-livekit-control", daemon=True)
        self._thread = thread
        thread.start()
        ready_evt.wait(timeout=5.0)
        if err_holder:
            raise err_holder[0]

    def stop_background_thread(self) -> None:
        """Stop the background-thread control server cleanly."""
        loop = self._thread_loop
        thread = self._thread
        self._thread_loop = None
        self._thread = None
        if loop is not None and not loop.is_closed():
            fut = asyncio.run_coroutine_threadsafe(self.stop(), loop)
            try:
                fut.result(timeout=3.0)
            except Exception:
                pass
        if thread is not None and thread.is_alive():
            thread.join(timeout=3.0)
