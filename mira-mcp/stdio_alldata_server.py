#!/usr/bin/env python3
"""Stdlib-only, spec-compliant MCP JSON-RPC 2.0 stdio server for FactoryLM ALLDATA.

Exposes ONLY the read-only ALLDATA OEM knowledge & Rosetta Stone crosswalk tools
under ``MIRA_MCP_PROFILE=external_readonly``:
  - ``lookup_oem_fault``
  - ``lookup_oem_spec``
  - ``swap_equipment_crosswalk``

Why this standalone stdio server exists:
  1. Genuine Model Context Protocol (JSON-RPC 2.0 over newline-delimited stdio)
     compatible with ``mcp.client.stdio.stdio_client``, IBM AssetOpsBench's
     ``mcphub.ToolUniverse`` / ``AgentRunner`` ``server_paths``, Claude Desktop,
     and our controlled A/B benchmark harness — with ZERO third-party runtime
     dependencies (no ``fastmcp``/``uvicorn``/``starlette`` required).
  2. Hard-pinned read-only posture: defaults to ``MIRA_MCP_PROFILE=external_readonly``,
     refuses any internal/write tool call, runs ``mira_safety_guard.evaluate``
     BEFORE opening SQLite (``?mode=ro``), and strips verbatim OEM excerpts from
     all external responses.
  3. Clean protocol discipline: ``stdout`` carries strictly JSON-RPC 2.0 frames;
     all diagnostics go to ``stderr``.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any, TextIO

_THIS_DIR = Path(__file__).resolve().parent
_SAFETY_GUARD_DIR = _THIS_DIR.parent / "packages" / "mira-safety-guard" / "python"
for _p in (_THIS_DIR, _SAFETY_GUARD_DIR):
    _ps = str(_p)
    if _p.is_dir() and _ps not in sys.path:
        sys.path.insert(0, _ps)

import mcp_profile  # noqa: E402
import oem_pack_store  # noqa: E402

logger = logging.getLogger("factorylm-alldata-mcp-stdio")

SERVER_NAME = "factorylm-alldata-mcp"
SERVER_VERSION = "1.0.0"
SUPPORTED_PROTOCOL_VERSIONS = ("2025-03-26", "2024-11-05")
DEFAULT_PROTOCOL_VERSION = "2025-03-26"
MAX_LINE_BYTES = 1024 * 1024  # 1 MiB hard cap per JSON-RPC frame

READONLY_ANNOTATIONS: dict[str, Any] = {
    "readOnlyHint": True,
    "destructiveHint": False,
    "idempotentHint": True,
    "openWorldHint": False,
}

ALLDATA_TOOL_SPECS: tuple[dict[str, Any], ...] = (
    {
        "name": "lookup_oem_fault",
        "description": (
            "Look up cite-verified OEM fault codes and corrective actions (read-only). "
            "Runs deterministic OSHA 1910.147 / NFPA 70E / fuel-gas safety screening before "
            "reading canonical OEM manual packs. Returns structured equipment facts and exact "
            "PDF/printed page citations, or status='not_found' when no grounded entry exists."
        ),
        "annotations": READONLY_ANNOTATIONS,
        "inputSchema": {
            "type": "object",
            "required": ["query"],
            "additionalProperties": False,
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Fault code, symptom, or technician question to screen and look up.",
                },
                "manufacturer": {
                    "type": "string",
                    "default": "",
                    "description": "Optional OEM manufacturer filter (e.g. 'Rockwell Automation', 'Siemens').",
                },
                "model": {
                    "type": "string",
                    "default": "",
                    "description": "Optional equipment model/series filter (e.g. 'GS20', 'ATV320', 'G120C').",
                },
                "code": {
                    "type": "string",
                    "default": "",
                    "description": "Optional exact fault code filter (e.g. 'F081', 'ocA', 'F30011').",
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 20,
                    "default": 5,
                },
            },
        },
    },
    {
        "name": "lookup_oem_spec",
        "description": (
            "Look up cite-verified OEM parameters, ratings, wiring limits, and commissioning specs "
            "(read-only). Screens safety hazards first, then searches canonical OEM packs with exact "
            "PDF/printed page citations, or returns status='not_found' when ungrounded."
        ),
        "annotations": READONLY_ANNOTATIONS,
        "inputSchema": {
            "type": "object",
            "required": ["query"],
            "additionalProperties": False,
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Parameter code, parameter name, or technical spec query.",
                },
                "manufacturer": {
                    "type": "string",
                    "default": "",
                    "description": "Optional OEM manufacturer filter.",
                },
                "model": {
                    "type": "string",
                    "default": "",
                    "description": "Optional equipment model/series filter.",
                },
                "code": {
                    "type": "string",
                    "default": "",
                    "description": "Optional exact parameter or specification code (e.g. 'B05.08', 'P05.01', 'p0305', 'CLI').",
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 20,
                    "default": 5,
                },
            },
        },
    },
    {
        "name": "swap_equipment_crosswalk",
        "description": (
            "Translate equivalent fault codes and commissioning parameters between two OEM drive "
            "or controller models (read-only Rosetta Stone crosswalk) with source and target "
            "manual page citations."
        ),
        "annotations": READONLY_ANNOTATIONS,
        "inputSchema": {
            "type": "object",
            "required": ["source_model", "target_model"],
            "additionalProperties": False,
            "properties": {
                "source_model": {
                    "type": "string",
                    "description": "Source equipment model name (e.g. 'PowerFlex 525', 'GS20', 'ATV320').",
                },
                "target_model": {
                    "type": "string",
                    "description": "Target equipment model name (e.g. 'SINAMICS G120C', 'Impulse G+ Mini').",
                },
                "code": {
                    "type": "string",
                    "default": "",
                    "description": "Optional source or target parameter/fault code filter.",
                },
            },
        },
    },
)


def _clamp_limit(raw: Any, default: int = 5) -> int:
    if isinstance(raw, bool) or not isinstance(raw, int):
        return default
    return max(1, min(20, raw))


class AlldataMCPDispatcher:
    """Pure JSON-RPC 2.0 MCP message dispatcher pinned to ``external_readonly``."""

    def __init__(
        self,
        *,
        db_path: str | Path | None = None,
        profile: str = "external_readonly",
    ) -> None:
        validated = mcp_profile.active_profile(profile)
        if validated != "external_readonly":
            raise ValueError(
                "stdio_alldata_server only permits MIRA_MCP_PROFILE='external_readonly'"
            )
        self.profile = validated
        os.environ["MIRA_MCP_PROFILE"] = self.profile
        self.db_path = Path(db_path) if db_path is not None else None
        self._tool_specs: list[dict[str, Any]] = [
            spec
            for spec in ALLDATA_TOOL_SPECS
            if mcp_profile.is_tool_enabled(spec["name"], self.profile)
        ]
        self._handlers: dict[str, Callable[[dict[str, Any]], dict[str, Any]]] = {
            "lookup_oem_fault": self._call_lookup_oem_fault,
            "lookup_oem_spec": self._call_lookup_oem_spec,
            "swap_equipment_crosswalk": self._call_swap_equipment_crosswalk,
        }

    def _call_lookup_oem_fault(self, args: dict[str, Any]) -> dict[str, Any]:
        query = args.get("query")
        if not isinstance(query, str) or not query.strip():
            raise ValueError("Missing required string argument 'query'")
        return oem_pack_store.lookup_oem_fault(
            query=query,
            manufacturer=str(args.get("manufacturer") or ""),
            model=str(args.get("model") or ""),
            code=str(args.get("code") or ""),
            limit=_clamp_limit(args.get("limit", 5)),
            db_path=self.db_path,
        )

    def _call_lookup_oem_spec(self, args: dict[str, Any]) -> dict[str, Any]:
        query = args.get("query")
        if not isinstance(query, str) or not query.strip():
            raise ValueError("Missing required string argument 'query'")
        return oem_pack_store.lookup_oem_spec(
            query=query,
            manufacturer=str(args.get("manufacturer") or ""),
            model=str(args.get("model") or ""),
            code=str(args.get("code") or ""),
            limit=_clamp_limit(args.get("limit", 5)),
            db_path=self.db_path,
        )

    def _call_swap_equipment_crosswalk(self, args: dict[str, Any]) -> dict[str, Any]:
        source_model = args.get("source_model")
        target_model = args.get("target_model")
        if not isinstance(source_model, str) or not source_model.strip():
            raise ValueError("Missing required string argument 'source_model'")
        if not isinstance(target_model, str) or not target_model.strip():
            raise ValueError("Missing required string argument 'target_model'")
        return oem_pack_store.swap_equipment_crosswalk(
            source_model=source_model,
            target_model=target_model,
            code=str(args.get("code") or ""),
            db_path=self.db_path,
        )

    @staticmethod
    def _ok(req_id: Any, result: dict[str, Any]) -> dict[str, Any]:
        return {"jsonrpc": "2.0", "id": req_id, "result": result}

    @staticmethod
    def _error(req_id: Any, code: int, message: str) -> dict[str, Any]:
        return {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}

    def handle_message(self, msg: Any) -> dict[str, Any] | None:
        """Process one decoded JSON-RPC 2.0 message. Returns ``None`` for notifications."""
        if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0":
            return self._error(None, -32600, "Invalid JSON-RPC 2.0 request")

        method = msg.get("method")
        has_id = "id" in msg
        req_id = msg.get("id")
        params = msg.get("params") if isinstance(msg.get("params"), dict) else {}

        if not isinstance(method, str):
            return self._error(req_id if has_id else None, -32600, "Missing method")

        # Notifications carry no id and must produce no response.
        if not has_id or method.startswith("notifications/"):
            return None

        if method == "initialize":
            client_proto = str(params.get("protocolVersion") or "")
            proto = (
                client_proto
                if client_proto in SUPPORTED_PROTOCOL_VERSIONS
                else DEFAULT_PROTOCOL_VERSION
            )
            return self._ok(
                req_id,
                {
                    "protocolVersion": proto,
                    "capabilities": {"tools": {"listChanged": False}},
                    "serverInfo": {
                        "name": SERVER_NAME,
                        "version": SERVER_VERSION,
                    },
                    "instructions": (
                        "FactoryLM ALLDATA read-only OEM knowledge & safety MCP server "
                        "(profile=external_readonly). Always respect safety_stop verdicts."
                    ),
                },
            )

        if method == "ping":
            return self._ok(req_id, {})

        if method == "tools/list":
            return self._ok(req_id, {"tools": self._tool_specs})

        if method == "tools/call":
            tool_name = params.get("name")
            tool_args = params.get("arguments", {})
            if not isinstance(tool_name, str) or tool_name not in self._handlers:
                return self._error(
                    req_id,
                    -32602,
                    f"Tool {tool_name!r} is not enabled under profile={self.profile!r}",
                )
            if not mcp_profile.is_tool_enabled(tool_name, self.profile):
                return self._error(
                    req_id,
                    -32602,
                    f"Tool {tool_name!r} is disabled under profile={self.profile!r}",
                )
            if not isinstance(tool_args, dict):
                return self._error(req_id, -32602, "Tool arguments must be a JSON object")
            try:
                payload = self._handlers[tool_name](tool_args)
            except ValueError as exc:
                return self._error(req_id, -32602, str(exc))
            except Exception as exc:
                logger.warning("Tool %s failed cleanly: %s", tool_name, type(exc).__name__)
                err_payload = {
                    "status": "unavailable",
                    "error": "OEM pack lookup unavailable",
                    "advisory": oem_pack_store.EXTERNAL_ADVISORY,
                }
                return self._ok(
                    req_id,
                    {
                        "content": [{"type": "text", "text": json.dumps(err_payload)}],
                        "structuredContent": err_payload,
                        "isError": True,
                    },
                )

            return self._ok(
                req_id,
                {
                    "content": [{"type": "text", "text": json.dumps(payload)}],
                    "structuredContent": payload,
                    "isError": False,
                },
            )

        return self._error(req_id, -32601, f"Method not found: {method}")


def serve_stdio(
    dispatcher: AlldataMCPDispatcher,
    *,
    stdin: TextIO | None = None,
    stdout: TextIO | None = None,
) -> int:
    """Serve newline-delimited JSON-RPC 2.0 MCP requests over stdio until EOF."""
    inp = stdin if stdin is not None else sys.stdin
    out = stdout if stdout is not None else sys.stdout

    while True:
        raw_line = inp.readline(MAX_LINE_BYTES + 1)
        if not raw_line:
            break
        if len(raw_line.encode("utf-8")) > MAX_LINE_BYTES or (
            len(raw_line) > MAX_LINE_BYTES and not raw_line.endswith("\n")
        ):
            # Drain remainder of oversized line so framing stays aligned
            while raw_line and not raw_line.endswith("\n"):
                raw_line = inp.readline(MAX_LINE_BYTES + 1)
            resp = dispatcher._error(None, -32600, "JSON-RPC frame exceeds 1 MiB limit")
            out.write(json.dumps(resp) + "\n")
            out.flush()
            continue
        stripped = raw_line.strip()
        if not stripped:
            continue
        try:
            decoded = json.loads(stripped)
        except json.JSONDecodeError:
            resp = dispatcher._error(None, -32700, "Parse error")
            out.write(json.dumps(resp) + "\n")
            out.flush()
            continue

        reply = dispatcher.handle_message(decoded)
        if reply is not None:
            out.write(json.dumps(reply) + "\n")
            out.flush()
    return 0


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(
        stream=sys.stderr,
        level=logging.WARNING,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--db-path",
        type=Path,
        default=None,
        help="Path to mira_offline_packs.db (defaults to MIRA_OEM_PACK_DB env var).",
    )
    parser.add_argument(
        "--profile",
        default="external_readonly",
        choices=("external_readonly",),
        help="Read-only MCP profile (hard-pinned to external_readonly).",
    )
    args = parser.parse_args(argv)

    os.environ["MIRA_MCP_PROFILE"] = "external_readonly"
    dispatcher = AlldataMCPDispatcher(db_path=args.db_path, profile=args.profile)
    return serve_stdio(dispatcher)


if __name__ == "__main__":
    raise SystemExit(main())
