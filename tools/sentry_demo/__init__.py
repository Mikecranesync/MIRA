"""Before/After Sentry Agent Tracing demo harness for MIRA (#6668).

Provides an offline-by-default, strict-metadata-allowlist synthetic demo runner
comparing degraded reasoning-burn / degraded-MCP turns ("before") against
direct-instruct / healthy-MCP turns ("after").
"""

from __future__ import annotations

from .local_ollama_demo import run_local_ollama_demo, verify_maintenance_answer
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
    "run_local_ollama_demo",
    "verify_maintenance_answer",
]
