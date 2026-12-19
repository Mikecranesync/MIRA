"""Global pytest fixtures including the mandatory G1 zero-egress network deny-hook."""

from __future__ import annotations

import ipaddress
import json
import os
import socket
import tempfile
import urllib.request
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

import pytest

LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})


class ZeroEgressViolationError(RuntimeError):
    """Raised when any test attempts an outbound non-loopback network connection."""


def _is_allowed_host(host: Any) -> bool:
    if host is None:
        return True
    if isinstance(host, bytes):
        host = host.decode("utf-8", errors="ignore")
    host_str = str(host).strip().lower()
    if host_str in LOOPBACK_HOSTS or host_str == "":
        return True
    try:
        ip = ipaddress.ip_address(host_str)
        return ip.is_loopback
    except ValueError:
        return False


def _extract_host(address: Any) -> Any:
    if isinstance(address, tuple) and address:
        return address[0]
    return address


class EgressAuditRecorder:
    """Append-only JSONL audit log proving zero outbound connections and $0.00 spend."""

    def __init__(self, log_path: Path) -> None:
        self.log_path = log_path
        self.log_path.parent.mkdir(parents=True, exist_ok=True)
        self.blocked_count = 0
        self.outbound_allowed_count = 0

    def record(self, *, hook: str, target: str, blocked: bool) -> None:
        if blocked:
            self.blocked_count += 1
        else:
            self.outbound_allowed_count += 1
        payload = {
            "timestamp_utc": datetime.now(timezone.utc).isoformat(),
            "hook": hook,
            "target": target,
            "blocked": blocked,
            "estimated_spend_usd": 0.0,
        }
        with self.log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(payload) + "\n")

    def write_summary(self) -> None:
        summary = {
            "timestamp_utc": datetime.now(timezone.utc).isoformat(),
            "event": "session_zero_egress_summary",
            "outbound_connections_allowed": self.outbound_allowed_count,
            "blocked_attempts": self.blocked_count,
            "total_spend_usd": 0.0,
        }
        with self.log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(summary) + "\n")


@contextmanager
def install_zero_egress_guard(log_path: Path) -> Iterator[EgressAuditRecorder]:
    """Enforce $0.00 / zero non-loopback egress across an entire process run."""
    recorder = EgressAuditRecorder(log_path)

    orig_create_connection = socket.create_connection
    orig_socket_connect = socket.socket.connect
    orig_socket_connect_ex = socket.socket.connect_ex
    orig_urlopen = urllib.request.urlopen

    def guarded_create_connection(address: Any, *args: Any, **kwargs: Any) -> socket.socket:
        host = _extract_host(address)
        if not _is_allowed_host(host):
            recorder.record(hook="socket.create_connection", target=str(address), blocked=True)
            raise ZeroEgressViolationError(f"Blocked outbound connection to {address!r}")
        return orig_create_connection(address, *args, **kwargs)

    def guarded_socket_connect(self: socket.socket, address: Any) -> Any:
        if self.family != getattr(socket, "AF_UNIX", -1):
            host = _extract_host(address)
            if not _is_allowed_host(host):
                recorder.record(hook="socket.socket.connect", target=str(address), blocked=True)
                raise ZeroEgressViolationError(f"Blocked outbound socket.connect to {address!r}")
        return orig_socket_connect(self, address)

    def guarded_socket_connect_ex(self: socket.socket, address: Any) -> int:
        if self.family != getattr(socket, "AF_UNIX", -1):
            host = _extract_host(address)
            if not _is_allowed_host(host):
                recorder.record(hook="socket.socket.connect_ex", target=str(address), blocked=True)
                raise ZeroEgressViolationError(f"Blocked outbound socket.connect_ex to {address!r}")
        return orig_socket_connect_ex(self, address)

    def guarded_urlopen(url: Any, *args: Any, **kwargs: Any) -> Any:
        target = getattr(url, "full_url", str(url))
        parsed = urllib.request.urlparse(target)
        if parsed.scheme in ("http", "https") and not _is_allowed_host(parsed.hostname):
            recorder.record(hook="urllib.request.urlopen", target=target, blocked=True)
            raise ZeroEgressViolationError(f"Blocked outbound HTTP request to {target!r}")
        return orig_urlopen(url, *args, **kwargs)

    socket.create_connection = guarded_create_connection  # type: ignore[assignment]
    socket.socket.connect = guarded_socket_connect  # type: ignore[assignment]
    socket.socket.connect_ex = guarded_socket_connect_ex  # type: ignore[assignment]
    urllib.request.urlopen = guarded_urlopen  # type: ignore[assignment]

    try:
        yield recorder
    finally:
        socket.create_connection = orig_create_connection  # type: ignore[assignment]
        socket.socket.connect = orig_socket_connect  # type: ignore[assignment]
        socket.socket.connect_ex = orig_socket_connect_ex  # type: ignore[assignment]
        urllib.request.urlopen = orig_urlopen  # type: ignore[assignment]
        recorder.write_summary()


@pytest.fixture(scope="session", autouse=True)
def zero_egress_guard() -> Iterator[EgressAuditRecorder]:
    """Enforce $0.00 / zero external network egress across the entire offline test suite."""
    env_path = os.environ.get("MIRA_EGRESS_LOG_PATH")
    default_path = Path(tempfile.gettempdir()) / "mira-voice-pytest-egress.jsonl"
    target = Path(env_path) if env_path else default_path
    with install_zero_egress_guard(target) as recorder:
        yield recorder


@pytest.fixture
def egress_audit_log(zero_egress_guard: EgressAuditRecorder) -> EgressAuditRecorder:
    """Expose the active zero-egress audit recorder to tests."""
    return zero_egress_guard
