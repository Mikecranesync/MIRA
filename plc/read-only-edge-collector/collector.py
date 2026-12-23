#!/usr/bin/env python3
# ╔══════════════════════════════════════════════════════════════════════════╗
# ║  CUSTOMER-HOSTED / BENCH READ-ONLY MULTI-PLC EDGE COLLECTOR FALLBACK     ║
# ║                                                                          ║
# ║  Primary MIRA edge path (ADR-0021): Ignition Module.                     ║
# ║  This collector is the additive, read-only customer-hosted / bench       ║
# ║  fallback for sites without Ignition or during bench bring-up:           ║
# ║    * Outbound HTTPS 443 ONLY -> mira-relay POST /api/v1/tags/ingest      ║
# ║    * Zero inbound ports, zero reverse tunnels                            ║
# ║    * Read-only by construction:                                          ║
# ║        - Modbus TCP: FC1, FC2, FC3, FC4 ONLY (no FC5/6/15/16)            ║
# ║        - OPC UA: Browse + ReadValue ONLY (no Write/Call/Method)          ║
# ║        - Sparkplug B: subscribe DDATA/DBIRTH ONLY (no DCMD/NCMD)         ║
# ║    * Canonical mira-relay ingest_contract + HMAC-SHA256 signing          ║
# ╚══════════════════════════════════════════════════════════════════════════╝
"""Generalized read-only multi-PLC edge collector.

Reuses the battle-tested patterns from ``plc/live-plc-bridge/cv101_relay_poller.py``:
  - Two-thread decoupled sampler + HTTPS/HMAC-SHA256 sender split
  - Bounded outbox with 10 s stale-drop rule (backlog never masquerades as live)
  - RFC 4330 SNTP clock anchor with auditable metadata
  - Canonical ``mira-relay/ingest_contract.py`` & ``mira-relay/auth.py`` primitives
  - Fail-closed startup validation (HTTPS-only, non-empty allowlist, zero writes)
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import logging
import os
import queue
import socket
import struct
import sys
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.parse import urlparse

import yaml

# ---------------------------------------------------------------------------
# Load canonical mira-relay primitives (ONE-PIPELINE law — never fork them)
# ---------------------------------------------------------------------------


def _load_relay_module(module_name: str, filename: str) -> Any:
    """Load a stdlib-only canonical module from mira-relay or local container dir."""
    candidates = [
        Path(__file__).resolve().parent / filename,
        Path(__file__).resolve().parents[2] / "mira-relay" / filename,
    ]
    for path in candidates:
        if path.is_file():
            unique_name = f"_mira_edge_relay_{module_name}"
            if unique_name in sys.modules:
                return sys.modules[unique_name]
            spec = importlib.util.spec_from_file_location(unique_name, path)
            if spec is None or spec.loader is None:  # pragma: no cover
                raise ImportError(f"Unable to load spec for {path}")
            mod = importlib.util.module_from_spec(spec)
            sys.modules[unique_name] = mod
            spec.loader.exec_module(mod)
            return mod
    raise FileNotFoundError(f"Canonical mira-relay module {filename!r} not found")


_AUTH_MOD = _load_relay_module("auth", "auth.py")
_CONTRACT_MOD = _load_relay_module("ingest_contract", "ingest_contract.py")

sign_hmac_headers = _AUTH_MOD.sign_hmac_headers
build_tag_entry = _CONTRACT_MOD.build_tag_entry
build_ingest_batch = _CONTRACT_MOD.build_ingest_batch
normalize_tag_path = _CONTRACT_MOD.normalize_tag_path
VALID_VALUE_TYPES: tuple[str, ...] = _CONTRACT_MOD.VALID_VALUE_TYPES

# ---------------------------------------------------------------------------
# Constants & security boundaries
# ---------------------------------------------------------------------------

SUPPORTED_PROTOCOLS: frozenset[str] = frozenset(
    {
        "opcua_readonly",
        "modbus_tcp_readonly",
        "sparkplug_b_readonly",
    }
)
VALID_SOURCE_SYSTEMS: frozenset[str] = frozenset({"plc_bridge", "ignition", "relay"})
ALLOWED_MODBUS_FUNCTION_CODES: frozenset[int] = frozenset({1, 2, 3, 4})
ALLOWED_OPCUA_SERVICES: frozenset[str] = frozenset({"Read", "ReadValue", "Browse", "BrowseNext"})
ALLOWED_SPARKPLUG_MESSAGE_TYPES: frozenset[str] = frozenset({"DDATA", "DBIRTH", "NDATA", "NBIRTH"})
FORBIDDEN_OPERATIONS: frozenset[str] = frozenset(
    {
        "write",
        "write_coil",
        "write_coils",
        "write_register",
        "write_registers",
        "write_value",
        "write_values",
        "call",
        "call_method",
        "method",
        "command",
        "dcmd",
        "ncmd",
        "force",
        "set",
    }
)
LOOPBACK_HOSTS: frozenset[str] = frozenset({"localhost", "127.0.0.1", "::1"})

DEFAULT_RELAY_URL = "https://app.factorylm.com/api/v1/tags/ingest"
DEFAULT_POLL_INTERVAL_MS = 250
DEFAULT_HEARTBEAT_S = 5.0
DEFAULT_MAX_OUTBOX_AGE_S = 10.0
MAX_ALLOWED_OUTBOX_AGE_S = 30.0
DEFAULT_OUTBOX_MAX = 256
RETRY_S = 1.0

NTP_HOSTS: tuple[str, ...] = tuple(
    h for h in os.getenv("NTP_HOSTS", "time.cloudflare.com,time.google.com").split(",") if h.strip()
)
NTP_REFRESH_S = 600.0
NTP_MAX_AGE_S = 3600.0
NTP_EPOCH_DELTA = 2208988800
NTP_MAX_ABS_OFFSET_S = 3600.0

log = logging.getLogger("mira-readonly-edge-collector")


# ---------------------------------------------------------------------------
# Exceptions
# ---------------------------------------------------------------------------


class ReadOnlyViolationError(PermissionError):
    """Raised when any write, command, method call, or non-allowlisted access is attempted."""


class ConfigValidationError(ValueError):
    """Raised when collector startup configuration fails closed validation."""


# ---------------------------------------------------------------------------
# Configuration models & fail-closed startup checks
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ApprovedTagSpec:
    """Single allowlisted read-only tag definition."""

    tag_path: str
    address: str
    value_type: str = "bool"
    function_code: Optional[int] = None
    offset: Optional[int] = None
    access_mode: str = "read_only"
    polarity_confirmed: Optional[bool] = None
    description: str = ""
    metadata: dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> ApprovedTagSpec:
        if not isinstance(raw, dict):
            raise ConfigValidationError("Each approved_tags entry must be a mapping")
        raw_op = str(raw.get("operation", "read")).strip().lower()
        if raw_op in FORBIDDEN_OPERATIONS or raw_op not in {"read", "subscribe", "browse"}:
            raise ReadOnlyViolationError(f"Tag operation {raw_op!r} is forbidden in read-only mode")
        return cls(
            tag_path=str(raw.get("tag_path", "")).strip(),
            address=str(raw.get("address", "")).strip(),
            value_type=str(raw.get("value_type", "bool")).strip().lower(),
            function_code=(
                int(raw["function_code"]) if raw.get("function_code") is not None else None
            ),
            offset=int(raw["offset"]) if raw.get("offset") is not None else None,
            access_mode=str(raw.get("access_mode", "read_only")).strip().lower(),
            polarity_confirmed=(
                bool(raw["polarity_confirmed"])
                if raw.get("polarity_confirmed") is not None
                else None
            ),
            description=str(raw.get("description", "")).strip(),
            metadata=dict(raw.get("metadata") or {}),
        )


@dataclass(frozen=True)
class EdgeCollectorConfig:
    """Validated configuration for the generalized read-only multi-PLC edge collector."""

    tenant_id: str
    asset_id: str
    uns_path: str
    source_system: str
    protocol: str
    approved_tags: tuple[ApprovedTagSpec, ...]
    poll_interval_ms: int = DEFAULT_POLL_INTERVAL_MS
    heartbeat_s: float = DEFAULT_HEARTBEAT_S
    max_outbox_age_s: float = DEFAULT_MAX_OUTBOX_AGE_S
    relay_url: str = DEFAULT_RELAY_URL
    source_connection_id: str = ""
    endpoint: dict[str, Any] = field(default_factory=dict)
    allow_loopback_http: bool = False
    operations: tuple[str, ...] = ("read",)
    safety_notes: tuple[str, ...] = ()
    equipment_metadata: dict[str, Any] = field(default_factory=dict)

    @property
    def poll_interval_s(self) -> float:
        return self.poll_interval_ms / 1000.0

    @property
    def effective_connection_id(self) -> str:
        if self.source_connection_id:
            return self.source_connection_id
        return f"{self.asset_id.lower()}-{self.protocol}"

    def validate_startup(self) -> None:
        """Fail-closed startup checks. Must pass before any adapter or thread starts."""
        if not self.tenant_id.strip():
            raise ConfigValidationError("tenant_id is required")
        if not self.asset_id.strip():
            raise ConfigValidationError("asset_id is required")
        if not self.uns_path.strip():
            raise ConfigValidationError("uns_path is required")
        if self.source_system not in VALID_SOURCE_SYSTEMS:
            raise ConfigValidationError(
                f"source_system {self.source_system!r} must be one of {sorted(VALID_SOURCE_SYSTEMS)}"
            )
        if self.protocol not in SUPPORTED_PROTOCOLS:
            raise ConfigValidationError(
                f"protocol {self.protocol!r} must be one of {sorted(SUPPORTED_PROTOCOLS)}"
            )

        for op in self.operations:
            norm_op = op.strip().lower()
            if norm_op in FORBIDDEN_OPERATIONS or norm_op not in {"read", "subscribe", "browse"}:
                raise ReadOnlyViolationError(
                    f"Configured operation {op!r} is forbidden in read-only edge collector"
                )

        parsed_url = urlparse(self.relay_url)
        scheme = parsed_url.scheme.lower()
        hostname = (parsed_url.hostname or "").lower()
        if scheme == "https":
            if not hostname:
                raise ConfigValidationError(f"relay_url missing hostname: {self.relay_url!r}")
        elif scheme == "http" and self.allow_loopback_http and hostname in LOOPBACK_HOSTS:
            pass
        else:
            raise ConfigValidationError(
                f"relay_url must use https:// (got {self.relay_url!r}); "
                "http:// is only permitted for loopback with allow_loopback_http=True"
            )

        if self.poll_interval_ms < 50 or self.poll_interval_ms > 60_000:
            raise ConfigValidationError(
                f"poll_interval_ms must be within [50, 60000], got {self.poll_interval_ms}"
            )
        if self.heartbeat_s <= 0:
            raise ConfigValidationError(f"heartbeat_s must be positive, got {self.heartbeat_s}")
        if self.max_outbox_age_s <= 0 or self.max_outbox_age_s > MAX_ALLOWED_OUTBOX_AGE_S:
            raise ConfigValidationError(
                f"max_outbox_age_s must be in (0, {MAX_ALLOWED_OUTBOX_AGE_S}], "
                f"got {self.max_outbox_age_s}"
            )
        if not self.approved_tags:
            raise ConfigValidationError(
                "approved_tags cannot be empty — collector fails closed without an allowlist"
            )

        seen_paths: set[str] = set()
        for tag in self.approved_tags:
            if not tag.tag_path:
                raise ConfigValidationError("approved tag is missing tag_path")
            if not tag.address:
                raise ConfigValidationError(f"approved tag {tag.tag_path!r} is missing address")
            if tag.tag_path in seen_paths:
                raise ConfigValidationError(f"duplicate approved tag_path: {tag.tag_path!r}")
            seen_paths.add(tag.tag_path)
            if tag.value_type not in VALID_VALUE_TYPES:
                raise ConfigValidationError(
                    f"approved tag {tag.tag_path!r} has invalid value_type {tag.value_type!r}"
                )
            if tag.access_mode != "read_only":
                raise ReadOnlyViolationError(
                    f"approved tag {tag.tag_path!r} has access_mode {tag.access_mode!r}; "
                    "only 'read_only' is permitted"
                )
            if self.protocol == "modbus_tcp_readonly":
                if tag.function_code not in ALLOWED_MODBUS_FUNCTION_CODES:
                    raise ReadOnlyViolationError(
                        f"approved tag {tag.tag_path!r} requests Modbus FC{tag.function_code}; "
                        f"only FC{sorted(ALLOWED_MODBUS_FUNCTION_CODES)} are permitted"
                    )
                if tag.offset is None or tag.offset < 0:
                    raise ConfigValidationError(
                        f"Modbus tag {tag.tag_path!r} requires a non-negative integer offset"
                    )

    @classmethod
    def from_dict(
        cls,
        raw: dict[str, Any],
        *,
        allow_loopback_http: Optional[bool] = None,
    ) -> EdgeCollectorConfig:
        if not isinstance(raw, dict):
            raise ConfigValidationError("Collector configuration root must be a mapping")
        raw_tags = raw.get("approved_tags")
        if raw_tags is None:
            raw_tags = []
        if not isinstance(raw_tags, list):
            raise ConfigValidationError("approved_tags must be a list")
        tags = tuple(ApprovedTagSpec.from_dict(item) for item in raw_tags)
        raw_ops = raw.get("operations", ["read"])
        if not isinstance(raw_ops, list):
            raise ConfigValidationError("operations must be a list")
        raw_notes = raw.get("safety_notes", [])
        if not isinstance(raw_notes, list):
            raise ConfigValidationError("safety_notes must be a list")
        loopback_flag = (
            bool(allow_loopback_http)
            if allow_loopback_http is not None
            else bool(raw.get("allow_loopback_http", False))
        )
        cfg = cls(
            tenant_id=str(raw.get("tenant_id", "")).strip(),
            asset_id=str(raw.get("asset_id", "")).strip(),
            uns_path=str(raw.get("uns_path", "")).strip(),
            source_system=str(raw.get("source_system", "plc_bridge")).strip(),
            protocol=str(raw.get("protocol", "")).strip(),
            approved_tags=tags,
            poll_interval_ms=int(raw.get("poll_interval_ms", DEFAULT_POLL_INTERVAL_MS)),
            heartbeat_s=float(raw.get("heartbeat_s", DEFAULT_HEARTBEAT_S)),
            max_outbox_age_s=float(raw.get("max_outbox_age_s", DEFAULT_MAX_OUTBOX_AGE_S)),
            relay_url=str(raw.get("relay_url", DEFAULT_RELAY_URL)).strip(),
            source_connection_id=str(raw.get("source_connection_id", "")).strip(),
            endpoint=dict(raw.get("endpoint") or {}),
            allow_loopback_http=loopback_flag,
            operations=tuple(str(op) for op in raw_ops),
            safety_notes=tuple(str(note) for note in raw_notes),
            equipment_metadata=dict(raw.get("equipment_metadata") or {}),
        )
        cfg.validate_startup()
        return cfg

    @classmethod
    def from_file(
        cls,
        path: str | Path,
        *,
        allow_loopback_http: Optional[bool] = None,
    ) -> EdgeCollectorConfig:
        file_path = Path(path)
        text = file_path.read_text(encoding="utf-8")
        if file_path.suffix.lower() == ".json":
            data = json.loads(text)
        else:
            data = yaml.safe_load(text)
        return cls.from_dict(data, allow_loopback_http=allow_loopback_http)


# ---------------------------------------------------------------------------
# RFC 4330 SNTP Clock Anchor (reused from cv101_relay_poller.py)
# ---------------------------------------------------------------------------


def utc_iso(ts: float) -> str:
    return (
        datetime.fromtimestamp(ts, tz=timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def _to_ntp(ts: float) -> bytes:
    sec = int(ts)
    return struct.pack("!II", sec + NTP_EPOCH_DELTA, int((ts - sec) * 2**32) & 0xFFFFFFFF)


def sntp_request(t1: float) -> bytes:
    """Client-mode (LI 0, VN 4, mode 3) request carrying t1 as transmit timestamp."""
    return bytes([0x23]) + bytes(39) + _to_ntp(t1)


def parse_sntp(
    data: bytes,
    request: bytes,
    t1: float,
    t4: float,
    timeout: float,
) -> Optional[float]:
    """Validate an RFC 4330 server reply and return clock offset in seconds, else None."""
    if len(data) < 48:
        return None
    li, mode, stratum = data[0] >> 6, data[0] & 0x07, data[1]
    if li == 3 or mode != 4 or not 1 <= stratum <= 15:
        return None
    if data[24:32] != request[40:48]:
        return None
    if data[32:40] == bytes(8) or data[40:48] == bytes(8):
        return None

    def _ntp(off: int) -> float:
        sec, frac = struct.unpack("!II", data[off : off + 8])
        return sec - NTP_EPOCH_DELTA + frac / 2**32

    t2, t3 = _ntp(32), _ntp(40)
    rtt = (t4 - t1) - (t3 - t2)
    if rtt < 0 or rtt > timeout:
        return None
    offset = ((t2 - t1) + (t3 - t4)) / 2
    return offset if abs(offset) <= NTP_MAX_ABS_OFFSET_S else None


def sntp_offset(host: str, timeout: float = 2.0) -> Optional[float]:
    """RFC 4330 SNTP UDP query: offset (s) to add to host clock, or None on failure."""
    t1 = time.time()
    request = sntp_request(t1)
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.settimeout(timeout)
            sock.sendto(request, (host, 123))
            data, _ = sock.recvfrom(512)
            t4 = time.time()
    except OSError:
        return None
    return parse_sntp(data, request, t1, t4, timeout)


class Clock:
    """True UTC anchored to the monotonic clock at each SNTP measurement."""

    def __init__(
        self,
        query: Callable[[str], Optional[float]] = sntp_offset,
        wall: Callable[[], float] = time.time,
        mono: Callable[[], float] = time.monotonic,
        ntp_hosts: tuple[str, ...] = NTP_HOSTS,
    ) -> None:
        self._query = query
        self._wall = wall
        self._mono = mono
        self._ntp_hosts = ntp_hosts
        self.source = "host"
        self._anchor: Optional[tuple[float, float]] = None
        self._tried = float("-inf")

    def refresh(self) -> None:
        now = self._mono()
        if now - self._tried < NTP_REFRESH_S:
            return
        self._tried = now
        for host in self._ntp_hosts:
            off = self._query(host)
            if off is not None:
                self._anchor = (self._wall() + off, self._mono())
                self.source = f"sntp:{host}"
                return
        if self._anchor and now - self._anchor[1] > NTP_MAX_AGE_S:
            self._anchor = None
            self.source = "host"

    def stamp(self, host_ts: float, mono_ts: float) -> tuple[float, dict[str, Any]]:
        meta: dict[str, Any] = {
            "host_clock_utc": utc_iso(host_ts),
            "clock_source": self.source,
            "clock_offset_s": None,
        }
        if self._anchor is None:
            return host_ts, meta
        utc = self._anchor[0] + (mono_ts - self._anchor[1])
        meta["clock_offset_s"] = round(utc - host_ts, 3)
        return utc, meta


# ---------------------------------------------------------------------------
# Read-only sample & protocol adapter layer
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class TagReadResult:
    """Single genuine read acquired from a read-only PLC/broker adapter."""

    tag_path: str
    value: Any
    value_type: str
    quality: str
    read_wall: float
    read_mono: float
    read_ms: float
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class Sample:
    """Queued reading handed from sampler thread to sender thread."""

    reading: TagReadResult
    change: bool

    @property
    def read_mono(self) -> float:
        return self.reading.read_mono

    @property
    def read_wall(self) -> float:
        return self.reading.read_wall


class ModbusTcpReadOnlyAdapter:
    """Strict read-only Modbus TCP adapter permitting ONLY FC1, FC2, FC3, and FC4."""

    ALLOWED_FC = ALLOWED_MODBUS_FUNCTION_CODES

    def __init__(
        self,
        config: EdgeCollectorConfig,
        client: Any,
        *,
        wall: Callable[[], float] = time.time,
        mono: Callable[[], float] = time.monotonic,
    ) -> None:
        if config.protocol != "modbus_tcp_readonly":
            raise ConfigValidationError(
                f"ModbusTcpReadOnlyAdapter requires protocol='modbus_tcp_readonly', "
                f"got {config.protocol!r}"
            )
        config.validate_startup()
        self.config = config
        self._client = client
        self._wall = wall
        self._mono = mono
        self._unit_id = int(config.endpoint.get("unit_id", 1))
        self._allowlist: dict[str, ApprovedTagSpec] = {
            tag.tag_path: tag for tag in config.approved_tags
        }

    def _call_read_method(self, method_name: str, offset: int) -> Any:
        fn = getattr(self._client, method_name)
        for kwargs in (
            {"count": 1, "device_id": self._unit_id},
            {"count": 1, "slave": self._unit_id},
        ):
            try:
                return fn(offset, **kwargs)
            except TypeError:
                continue
        raise OSError(f"Modbus client {method_name} signature incompatible at offset {offset}")

    def read_function_code(self, function_code: int, offset: int) -> tuple[Any, str]:
        """Execute a strictly read-only Modbus FC1-FC4 request."""
        if function_code not in self.ALLOWED_FC:
            raise ReadOnlyViolationError(
                f"Modbus FC{function_code} is forbidden; only read-only FC1-FC4 are permitted"
            )
        if offset < 0:
            raise ValueError(f"Modbus offset must be non-negative, got {offset}")

        fc_methods = {
            1: "read_coils",
            2: "read_discrete_inputs",
            3: "read_holding_registers",
            4: "read_input_registers",
        }
        response = self._call_read_method(fc_methods[function_code], offset)
        if response is None or not hasattr(response, "isError"):
            raise OSError(f"No Modbus response for FC{function_code} offset {offset}")
        if response.isError():
            code = getattr(response, "exception_code", None)
            raise OSError(f"Modbus exception {code} for FC{function_code} offset {offset}")

        if function_code in (1, 2):
            return bool(response.bits[0]), "good"
        return int(response.registers[0]), "good"

    def read_tag(self, tag: ApprovedTagSpec) -> TagReadResult:
        if tag.tag_path not in self._allowlist:
            raise ReadOnlyViolationError(f"Tag {tag.tag_path!r} is not in approved_tags allowlist")
        if tag.function_code not in self.ALLOWED_FC:
            raise ReadOnlyViolationError(
                f"Modbus FC{tag.function_code} is forbidden for tag {tag.tag_path!r}"
            )
        if tag.offset is None:
            raise ConfigValidationError(f"Modbus tag {tag.tag_path!r} missing offset")

        t0 = self._mono()
        raw_value, quality = self.read_function_code(tag.function_code, tag.offset)
        read_mono = self._mono()
        read_wall = self._wall()

        value: Any = raw_value
        if tag.value_type == "bool":
            value = bool(raw_value)
        elif tag.value_type == "float":
            scale = float(tag.metadata.get("scale", 1.0))
            value = round(float(raw_value) * scale, 6)
        elif tag.value_type == "int":
            value = int(raw_value)

        meta: dict[str, Any] = {
            "protocol": self.config.protocol,
            "modbus_unit": self._unit_id,
            "modbus_function": tag.function_code,
            "modbus_address": tag.address,
            "modbus_offset": tag.offset,
            **tag.metadata,
        }
        if tag.polarity_confirmed is not None:
            meta["polarity_confirmed"] = tag.polarity_confirmed

        return TagReadResult(
            tag_path=tag.tag_path,
            value=value,
            value_type=tag.value_type,
            quality=quality,
            read_wall=read_wall,
            read_mono=read_mono,
            read_ms=round((read_mono - t0) * 1000.0, 2),
            metadata=meta,
        )

    def poll_once(self) -> list[TagReadResult]:
        return [self.read_tag(tag) for tag in self.config.approved_tags]


class OpcUaReadOnlyAdapter:
    """Strict read-only OPC UA adapter permitting ONLY Browse and allowlisted ReadValue."""

    ALLOWED_SERVICES = ALLOWED_OPCUA_SERVICES

    def __init__(
        self,
        config: EdgeCollectorConfig,
        client: Any,
        *,
        wall: Callable[[], float] = time.time,
        mono: Callable[[], float] = time.monotonic,
    ) -> None:
        if config.protocol != "opcua_readonly":
            raise ConfigValidationError(
                f"OpcUaReadOnlyAdapter requires protocol='opcua_readonly', got {config.protocol!r}"
            )
        config.validate_startup()
        self.config = config
        self._client = client
        self._wall = wall
        self._mono = mono
        self._allowlist_by_node: dict[str, ApprovedTagSpec] = {
            tag.address: tag for tag in config.approved_tags
        }

    def guard_service(self, service_name: str) -> None:
        """Refuse any OPC UA service outside Browse / ReadValue (no Write / Call / Method)."""
        if service_name not in self.ALLOWED_SERVICES:
            raise ReadOnlyViolationError(
                f"OPC UA service {service_name!r} is forbidden; "
                f"only {sorted(self.ALLOWED_SERVICES)} are permitted"
            )

    def browse_allowlisted_nodes(self) -> list[dict[str, str]]:
        """Read-only browse filtered strictly to configured allowlisted NodeIds."""
        self.guard_service("Browse")
        discovered: list[dict[str, str]] = []
        if hasattr(self._client, "browse_nodes"):
            raw_nodes = self._client.browse_nodes()
            for node in raw_nodes:
                node_id = str(node.get("node_id", ""))
                if node_id in self._allowlist_by_node:
                    discovered.append(
                        {
                            "node_id": node_id,
                            "browse_name": str(node.get("browse_name", node_id)),
                            "tag_path": self._allowlist_by_node[node_id].tag_path,
                        }
                    )
            return discovered
        for node_id, tag in self._allowlist_by_node.items():
            discovered.append(
                {
                    "node_id": node_id,
                    "browse_name": tag.description or tag.tag_path,
                    "tag_path": tag.tag_path,
                }
            )
        return discovered

    @staticmethod
    def _map_status_to_quality(status_code: Any) -> str:
        text = str(status_code or "good").strip().lower()
        if "bad" in text:
            return "bad"
        if "uncertain" in text:
            return "uncertain"
        return "good"

    def read_node(self, node_id: str) -> TagReadResult:
        """Read one allowlisted OPC UA node via ReadValue only."""
        self.guard_service("ReadValue")
        tag = self._allowlist_by_node.get(node_id)
        if tag is None:
            raise ReadOnlyViolationError(
                f"OPC UA node {node_id!r} is not in approved_tags allowlist"
            )

        t0 = self._mono()
        node = self._client.get_node(node_id)
        if hasattr(node, "read_data_value"):
            dv = node.read_data_value()
            raw_val = dv.Value.Value if hasattr(dv, "Value") and hasattr(dv.Value, "Value") else dv
            status = getattr(dv, "StatusCode", "Good")
            quality = self._map_status_to_quality(status)
        else:
            raw_val = node.read_value()
            quality = "good"
        read_mono = self._mono()
        read_wall = self._wall()

        meta: dict[str, Any] = {
            "protocol": self.config.protocol,
            "opcua_node_id": node_id,
            **tag.metadata,
        }
        if tag.polarity_confirmed is not None:
            meta["polarity_confirmed"] = tag.polarity_confirmed

        return TagReadResult(
            tag_path=tag.tag_path,
            value=raw_val,
            value_type=tag.value_type,
            quality=quality,
            read_wall=read_wall,
            read_mono=read_mono,
            read_ms=round((read_mono - t0) * 1000.0, 2),
            metadata=meta,
        )

    def poll_once(self) -> list[TagReadResult]:
        return [self.read_node(tag.address) for tag in self.config.approved_tags]


@dataclass(frozen=True)
class SparkplugTopic:
    namespace: str
    group_id: str
    message_type: str
    edge_node_id: str
    device_id: Optional[str]


class SparkplugReadOnlyAdapter:
    """Read-only Sparkplug B subscriber/normalizer for allowlisted DDATA metrics."""

    ALLOWED_MESSAGE_TYPES = ALLOWED_SPARKPLUG_MESSAGE_TYPES

    def __init__(
        self,
        config: EdgeCollectorConfig,
        *,
        wall: Callable[[], float] = time.time,
        mono: Callable[[], float] = time.monotonic,
    ) -> None:
        if config.protocol != "sparkplug_b_readonly":
            raise ConfigValidationError(
                f"SparkplugReadOnlyAdapter requires protocol='sparkplug_b_readonly', "
                f"got {config.protocol!r}"
            )
        config.validate_startup()
        self.config = config
        self._wall = wall
        self._mono = mono
        self._allowlist_by_metric: dict[str, ApprovedTagSpec] = {
            tag.address: tag for tag in config.approved_tags
        }
        self.dropped_unapproved = 0

    def parse_topic(self, topic: str) -> SparkplugTopic:
        parts = topic.strip("/").split("/")
        if len(parts) not in (4, 5) or parts[0] != "spBv1.0":
            raise ConfigValidationError(f"Invalid Sparkplug B topic: {topic!r}")
        namespace, group_id, message_type, edge_node_id = parts[:4]
        device_id = parts[4] if len(parts) == 5 else None
        if message_type in {"DCMD", "NCMD"}:
            raise ReadOnlyViolationError(
                f"Sparkplug command topic {topic!r} ({message_type}) is forbidden in read-only mode"
            )
        if message_type not in self.ALLOWED_MESSAGE_TYPES:
            raise ConfigValidationError(f"Unsupported Sparkplug message_type: {message_type!r}")
        return SparkplugTopic(
            namespace=namespace,
            group_id=group_id,
            message_type=message_type,
            edge_node_id=edge_node_id,
            device_id=device_id,
        )

    def subscription_topics(self) -> list[str]:
        """Return strictly read-only DDATA/DBIRTH subscription topic filters."""
        group = str(self.config.endpoint.get("group_id", "+"))
        edge = str(self.config.endpoint.get("edge_node_id", "+"))
        device = str(self.config.endpoint.get("device_id", "+"))
        return [
            f"spBv1.0/{group}/DDATA/{edge}/{device}",
            f"spBv1.0/{group}/DBIRTH/{edge}/{device}",
        ]

    def ingest_message(
        self,
        topic: str,
        payload: dict[str, Any] | bytes | str,
    ) -> list[TagReadResult]:
        """Decode one Sparkplug B DDATA/DBIRTH message and keep ONLY allowlisted metrics."""
        parsed_topic = self.parse_topic(topic)
        t0 = self._mono()
        if isinstance(payload, (bytes, bytearray)):
            data = json.loads(payload.decode("utf-8"))
        elif isinstance(payload, str):
            data = json.loads(payload)
        else:
            data = payload

        metrics = data.get("metrics", []) if isinstance(data, dict) else []
        read_mono = self._mono()
        read_wall = self._wall()
        read_ms = round((read_mono - t0) * 1000.0, 2)

        results: list[TagReadResult] = []
        for metric in metrics:
            if not isinstance(metric, dict):
                continue
            metric_name = str(metric.get("name", "")).strip()
            tag = self._allowlist_by_metric.get(metric_name)
            if tag is None:
                self.dropped_unapproved += 1
                continue
            quality = "bad" if metric.get("is_null") else str(metric.get("quality", "good"))
            meta: dict[str, Any] = {
                "protocol": self.config.protocol,
                "sparkplug_topic": topic,
                "sparkplug_group": parsed_topic.group_id,
                "sparkplug_edge_node": parsed_topic.edge_node_id,
                "sparkplug_device": parsed_topic.device_id,
                "sparkplug_metric": metric_name,
                **tag.metadata,
            }
            if tag.polarity_confirmed is not None:
                meta["polarity_confirmed"] = tag.polarity_confirmed
            results.append(
                TagReadResult(
                    tag_path=tag.tag_path,
                    value=metric.get("value"),
                    value_type=tag.value_type,
                    quality=quality,
                    read_wall=read_wall,
                    read_mono=read_mono,
                    read_ms=read_ms,
                    metadata=meta,
                )
            )
        return results


# ---------------------------------------------------------------------------
# Outbox, canonical payload builder, and two-thread sampler/sender split
# ---------------------------------------------------------------------------


@dataclass
class CollectorStats:
    samples_queued: int = 0
    samples_sent: int = 0
    dropped_stale: int = 0
    dropped_overflow: int = 0
    transient_retries: int = 0
    auth_rejections: int = 0


class Outbox:
    """Bounded FIFO between sampler and sender. Drops oldest when full (logged, counted)."""

    def __init__(self, maxsize: int = DEFAULT_OUTBOX_MAX) -> None:
        self._q: queue.Queue[Sample] = queue.Queue(maxsize)
        self.dropped = 0

    def put(self, sample: Sample) -> None:
        while True:
            try:
                self._q.put_nowait(sample)
                return
            except queue.Full:
                try:
                    self._q.get_nowait()
                    self.dropped += 1
                    log.warning("outbox full — dropped oldest sample (total %d)", self.dropped)
                except queue.Empty:
                    pass

    def get(self, timeout: float) -> Sample:
        return self._q.get(timeout=timeout)

    def qsize(self) -> int:
        return self._q.qsize()


def build_canonical_payload(
    config: EdgeCollectorConfig,
    reading: TagReadResult,
    stamped_utc: float,
    clock_meta: dict[str, Any],
) -> dict[str, Any]:
    """Build canonical mira-relay ingest batch via ingest_contract builders."""
    metadata = {
        "producer": "plc/read-only-edge-collector/collector.py",
        "asset_id": config.asset_id,
        "uns_path": config.uns_path,
        "poll_interval_ms": config.poll_interval_ms,
        "read_ms": reading.read_ms,
        **reading.metadata,
        **clock_meta,
    }
    entry = build_tag_entry(
        reading.tag_path,
        reading.value,
        value_type=reading.value_type,
        quality=reading.quality,
        ts=utc_iso(stamped_utc),
        metadata=metadata,
    )
    return build_ingest_batch(
        config.source_system,
        [entry],
        source_connection_id=config.effective_connection_id,
    )


def post_signed_batch(
    http: Any,
    relay_url: str,
    payload: dict[str, Any],
    tenant_id: str,
    hmac_key: str,
    sign_now: float,
) -> tuple[int, dict[str, Any]]:
    """Sign exact JSON bytes with HMAC-SHA256 and POST to mira-relay."""
    body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        **sign_hmac_headers(tenant_id, body, hmac_key, now=sign_now),
    }
    response = http.post(relay_url, content=body, headers=headers)
    try:
        return int(response.status_code), response.json()
    except ValueError:
        return int(response.status_code), {"raw": str(getattr(response, "text", ""))[:200]}


def deliver_sample(
    sample: Sample,
    config: EdgeCollectorConfig,
    http: Any,
    clock: Clock,
    hmac_key: str,
    *,
    stats: Optional[CollectorStats] = None,
    mono: Callable[[], float] = time.monotonic,
    wall: Callable[[], float] = time.time,
) -> bool:
    """Deliver one queued reading.

    Returns True when done (accepted, non-transient rejection, or expired stale drop);
    returns False when a transient failure occurred and the caller should retry.
    """
    age_s = mono() - sample.read_mono
    if age_s > config.max_outbox_age_s:
        if stats is not None:
            stats.dropped_stale += 1
        log.warning(
            "dropping stale reading %s age=%.2fs > max_outbox_age_s=%.2fs",
            sample.reading.tag_path,
            age_s,
            config.max_outbox_age_s,
        )
        return True

    stamped_utc, clock_meta = clock.stamp(sample.read_wall, sample.read_mono)
    clock_meta["delivery_delay_ms"] = round(age_s * 1000.0, 1)
    payload = build_canonical_payload(config, sample.reading, stamped_utc, clock_meta)
    sign_now, _ = clock.stamp(wall(), mono())

    try:
        status_code, resp = post_signed_batch(
            http,
            config.relay_url,
            payload,
            config.tenant_id,
            hmac_key,
            sign_now,
        )
    except Exception as exc:  # noqa: BLE001 — transport failure: retry until stale expiry
        if stats is not None:
            stats.transient_retries += 1
        log.warning("post failed (%s) — will retry %s", exc, sample.reading.tag_path)
        return False

    if status_code == 200 and resp.get("accepted", 0) >= 1:
        if stats is not None:
            stats.samples_sent += 1
        return True

    if status_code in (401, 403):
        if stats is not None:
            stats.auth_rejections += 1
        log.warning(
            "relay auth rejected tag=%s http=%d — dropping reading",
            sample.reading.tag_path,
            status_code,
        )
        return True

    if status_code == 429 or status_code >= 500:
        if stats is not None:
            stats.transient_retries += 1
        return False

    log.warning("relay non-transient response tag=%s http=%d", sample.reading.tag_path, status_code)
    return True


def should_emit(
    value: Any,
    last_value: Any,
    has_last: bool,
    last_emit_mono: float,
    now_mono: float,
    heartbeat_s: float,
) -> bool:
    return (not has_last) or (value != last_value) or ((now_mono - last_emit_mono) >= heartbeat_s)


class EdgeCollectorRunner:
    """Two-thread decoupled sampler + sender runner for any read-only adapter."""

    def __init__(
        self,
        config: EdgeCollectorConfig,
        adapter: Any,
        http: Any,
        hmac_key: str,
        *,
        clock: Optional[Clock] = None,
        outbox: Optional[Outbox] = None,
        mono: Callable[[], float] = time.monotonic,
        wall: Callable[[], float] = time.time,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        config.validate_startup()
        if not hmac_key.strip():
            raise ConfigValidationError("HMAC key is required")
        self.config = config
        self.adapter = adapter
        self.http = http
        self._hmac_key = hmac_key
        self.clock = clock or Clock(wall=wall, mono=mono)
        self.outbox = outbox or Outbox()
        self.stats = CollectorStats()
        self._mono = mono
        self._wall = wall
        self._sleep = sleep

    def sample_loop(self, stop: Callable[[], bool]) -> None:
        """Sampler thread: ONLY reads adapter and queues changes + heartbeats.

        Never touches HTTP or SNTP so slow network calls never blind sub-second pulse capture.
        """
        last_values: dict[str, Any] = {}
        last_emits: dict[str, float] = {}
        poll_s = self.config.poll_interval_s
        heartbeat_s = self.config.heartbeat_s

        while not stop():
            t0 = self._mono()
            readings = self.adapter.poll_once()
            for reading in readings:
                has_last = reading.tag_path in last_values
                prev_val = last_values.get(reading.tag_path)
                prev_emit = last_emits.get(reading.tag_path, float("-inf"))
                if should_emit(
                    reading.value, prev_val, has_last, prev_emit, reading.read_mono, heartbeat_s
                ):
                    changed = has_last and reading.value != prev_val
                    self.outbox.put(Sample(reading=reading, change=changed))
                    self.stats.samples_queued += 1
                    self.stats.dropped_overflow = self.outbox.dropped
                    last_values[reading.tag_path] = reading.value
                    last_emits[reading.tag_path] = reading.read_mono
            remaining = poll_s - (self._mono() - t0)
            if remaining > 0:
                self._sleep(remaining)

    def send_loop(self, stop: threading.Event) -> None:
        """Sender thread: owns SNTP refresh and drains outbox in order over HTTPS/HMAC."""
        pending: Optional[Sample] = None
        while not stop.is_set():
            try:
                self.clock.refresh()
                if pending is None:
                    try:
                        pending = self.outbox.get(timeout=0.25)
                    except queue.Empty:
                        continue
                delivered = deliver_sample(
                    pending,
                    self.config,
                    self.http,
                    self.clock,
                    self._hmac_key,
                    stats=self.stats,
                    mono=self._mono,
                    wall=self._wall,
                )
                if delivered:
                    pending = None
                else:
                    stop.wait(RETRY_S)
            except Exception as exc:  # noqa: BLE001 — keep sender thread alive
                log.warning("sender error (%s) — dropping in-flight reading", exc)
                pending = None


def _parse_args(argv: Optional[list[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="MIRA Read-Only Multi-PLC Edge Collector (outbound HTTPS 443 only)"
    )
    parser.add_argument(
        "--config",
        required=True,
        help="Path to YAML/JSON EdgeCollectorConfig profile",
    )
    parser.add_argument(
        "--validate-only",
        action="store_true",
        help="Validate configuration fail-closed and exit 0 without opening any PLC socket",
    )
    return parser.parse_args(argv)


def main(argv: Optional[list[str]] = None) -> int:
    args = _parse_args(argv)
    config = EdgeCollectorConfig.from_file(args.config)
    summary = {
        "status": "validated",
        "asset_id": config.asset_id,
        "protocol": config.protocol,
        "uns_path": config.uns_path,
        "approved_tag_count": len(config.approved_tags),
        "relay_url": config.relay_url,
    }
    if args.validate_only:
        sys.stdout.write(json.dumps(summary, indent=2) + "\n")
        return 0
    log.info("Validated read-only edge collector config: %s", json.dumps(summary))
    return 0


if __name__ == "__main__":  # pragma: no cover
    logging.basicConfig(
        level=os.getenv("LOG_LEVEL", "INFO"),
        format="%(asctime)s %(levelname)s %(message)s",
    )
    raise SystemExit(main())
