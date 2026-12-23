"""Before/After Sentry Agent Tracing demo harness for MIRA (#6668).

Provides an offline-by-default, strict-metadata-allowlist synthetic demo runner
comparing degraded reasoning-burn / degraded-MCP turns ("before") against
direct-instruct / healthy-MCP turns ("after").
"""

from __future__ import annotations

from .scenarios import (
    ALLOWED_SPAN_ATTR_KEYS,
    FORBIDDEN_CANARIES,
    allowlist_event_filter,
    allowlist_span_filter,
    run_before_after_demo,
)

__all__ = [
    "ALLOWED_SPAN_ATTR_KEYS",
    "FORBIDDEN_CANARIES",
    "allowlist_event_filter",
    "allowlist_span_filter",
    "run_before_after_demo",
]
