"""Tool-exposure profile gating for mira-mcp (internal vs external_readonly).

Set ``MIRA_MCP_PROFILE=external_readonly`` to expose only read-only,
customer-safe diagnostic, ALLDATA OEM pack, UNS/KG, and read-only CMMS tools
while hiding internal autonomous ops agents and all write/mutation endpoints.

Fail-closed: an unrecognized ``MIRA_MCP_PROFILE`` value raises ``ValueError``
instead of silently exposing internal tools.
"""

from __future__ import annotations

import os
from collections.abc import Callable
from typing import Any, TypeVar

F = TypeVar("F", bound=Callable[..., Any])

VALID_PROFILES = frozenset({"internal", "external_readonly"})

# Explicit read-only allowlist for external customer / partner deployments.
# Internal ops agents (run_kb_builder, run_prompt_optimizer, run_infra_guardian,
# get_agent_status), local-filesystem/LLM-amplifying tools (kg_extract_schematic),
# and all write/mutation tools (diagnostic_record_case, cmms_write_work_order,
# cmms_create_work_order, cmms_complete_work_order, create_asset_from_nameplate)
# are intentionally excluded.
EXTERNAL_READONLY_TOOLS: frozenset[str] = frozenset(
    {
        # ALLDATA OEM knowledge & Rosetta Stone crosswalk
        "lookup_oem_fault",
        "lookup_oem_spec",
        "swap_equipment_crosswalk",
        # Deterministic industrial engineering calculator & unit converter
        "calculate_industrial_engineering",
        # Read-only live plant status & fault history
        "get_equipment_status",
        "list_active_faults",
        "get_fault_history",
        "get_maintenance_notes",
        # Read-only CMMS views
        "cmms_list_work_orders",
        "cmms_list_assets",
        "cmms_get_asset",
        "cmms_list_pm_schedules",
        "cmms_health",
        # Read-only UNS / Knowledge Graph views
        "mira_browse_namespace",
        "mira_get_equipment",
        "query_industrial_kg",
        "kg_maintenance_context",
        "kg_impact_analysis",
        "kg_root_cause_chain",
        "kg_traverse_chain",
        "kg_flag_pm_mismatches",
    }
)


def active_profile(raw: str | None = None) -> str:
    """Return the normalized active profile or raise ValueError if unrecognized."""
    value = (
        raw if raw is not None else os.environ.get("MIRA_MCP_PROFILE", "")
    ).strip().lower() or "internal"
    if value not in VALID_PROFILES:
        raise ValueError(
            f"Unsupported MIRA_MCP_PROFILE={value!r}; expected one of {sorted(VALID_PROFILES)}"
        )
    return value


def is_tool_enabled(tool_name: str, profile: str | None = None) -> bool:
    """Return True iff ``tool_name`` should be registered under the active profile."""
    prof = active_profile(profile)
    if prof == "internal":
        return True
    return tool_name in EXTERNAL_READONLY_TOOLS


def make_tool_registrar(mcp_instance: Any, profile: str | None = None) -> Callable[[F], F]:
    """Return a decorator that registers a tool on ``mcp_instance`` only when allowed."""
    prof = active_profile(profile)
    try:
        from sentry_mcp_tracing import wrap_mcp_tool
    except Exception:  # pragma: no cover - lightweight standalone fallback
        wrap_mcp_tool = None  # type: ignore[assignment]

    def _register(fn: F) -> F:
        wrapped = wrap_mcp_tool(fn) if wrap_mcp_tool is not None else fn
        if is_tool_enabled(fn.__name__, prof):
            return mcp_instance.tool(wrapped)
        return wrapped

    return _register
