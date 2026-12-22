"""Regression tests for #6579: mira-pipeline must pin tenant_id on engine calls."""

from __future__ import annotations

import ast
from pathlib import Path

MAIN_PY = Path(__file__).resolve().parent.parent / "main.py"


def _find_engine_calls() -> list[tuple[str, set[str]]]:
    """Parse mira-pipeline/main.py and return (method_name, keyword_names) for engine.process* calls."""
    tree = ast.parse(MAIN_PY.read_text(encoding="utf-8"))
    calls: list[tuple[str, set[str]]] = []
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and isinstance(node.func.value, ast.Name)
            and node.func.value.id == "engine"
            and node.func.attr in {"process", "process_multi_photo"}
        ):
            kw_names = {kw.arg for kw in node.keywords if kw.arg is not None}
            calls.append((node.func.attr, kw_names))
    return calls


def test_pipeline_passes_tenant_id_to_engine_process_and_multi_photo():
    """Issue #6579: every engine.process / engine.process_multi_photo call in
    mira-pipeline/main.py must explicitly pass tenant_id so a caller-supplied
    metadata.chat_id cannot resolve another tenant's Telegram mapping."""
    calls = _find_engine_calls()
    methods = {m for m, _ in calls}
    assert methods == {"process", "process_multi_photo"}, f"Unexpected engine calls: {calls}"
    for method, kw_names in calls:
        assert "tenant_id" in kw_names, (
            f"engine.{method}() in mira-pipeline/main.py is missing explicit tenant_id= (#6579)"
        )
