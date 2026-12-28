"""Unit tests for the #6300 Siemens spec-table acceptance checker and SSE wire parser.

Covers valid reply shapes plus all negative controls flagged in the Dec 15
Independent QA P1 review of PR #6582:
- swapped equipment labels and swapped current row labels
- dropped SM 1232 or CM 1241 power/current rows
- omitted or inverted isolation statements, missing 707 V DC rating, or missing
  CM 1241 isolation boundaries (chassis ground AND CPU logic common)
- wrong units (707 V AC, 80 A, 1.8 kW, substring/boundary collisions)
- citations pointing to a different docId/file, wrong page, cover page,
  swapped pages between modules or facets, or dangling/missing inline markers
- incomplete or non-answered SSE streams (status != answered, missing [DONE],
  non-200 HTTP, non-documentation basis, safety frame)
- main() and Row.passed fail-closed behavior (never emits PASS when any check fails)

Offline only: mocks Hub._req with synthetic SSE wire responses ($0.00 spend).
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[1]
QA_DIR = ROOT / "tools" / "qa"
if str(QA_DIR) not in sys.path:
    sys.path.insert(0, str(QA_DIR))


def _load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


retrieval_mod = _load_module("retrieval_acceptance", QA_DIR / "retrieval_acceptance.py")
dogfood_mod = _load_module(
    "dogfood_regression_acceptance", QA_DIR / "dogfood_regression_acceptance.py"
)

DOC_ID = "11111111-2222-4333-8444-555555555555"
OTHER_DOC_ID = "99999999-8888-4777-8666-555555555555"
TRACE_ID = "abcdef0123456789abcdef0123456789"


def _cit(
    cid: str,
    page: int | None,
    *,
    doc_id: str = DOC_ID,
    title: str = "S7-1200-SM1232-CM1241-spec-synthetic.pdf",
    file_id: str = "file-uuid-1",
    quote: str = "Excerpt text that must not bloat persisted wire metadata.",
) -> dict[str, Any]:
    return {
        "citationId": cid,
        "docId": doc_id,
        "sourceTitle": title,
        "page": page,
        "pageLabel": str(page) if page is not None else None,
        "fileId": file_id,
        "quote": quote,
    }


def _build_sse(
    content: str,
    *,
    citations: list[dict[str, Any]] | None = None,
    source_snapshot: list[str] | None = None,
    status: str | None = "answered",
    basis: str | None = "oem_documentation",
    label: str = "Grounded in this notebook's sources.",
    include_done: bool = True,
    include_sources: bool = True,
    include_evidence: bool = True,
    include_status: bool = True,
    extra_frames: list[dict[str, Any]] | None = None,
    pre_evidence_frames: list[dict[str, Any]] | None = None,
    http_status: int = 200,
) -> tuple[int, dict[str, str], bytes]:
    frames: list[dict[str, Any]] = [
        {"kind": "trace", "traceId": TRACE_ID, "turnId": "turn-6300"},
    ]
    if pre_evidence_frames:
        frames.extend(pre_evidence_frames)
    if content:
        mid = max(1, len(content) // 2)
        frames.append({"kind": "content", "content": content[:mid]})
        if content[mid:]:
            frames.append({"kind": "content", "content": content[mid:]})
    if include_sources:
        frames.append(
            {
                "kind": "sources",
                "citations": citations if citations is not None else [],
                "sourceSnapshot": source_snapshot if source_snapshot is not None else [DOC_ID],
            }
        )
    if include_evidence and basis is not None:
        frames.append({"kind": "evidence", "basis": basis, "label": label})
    if extra_frames:
        frames.extend(extra_frames)
    if include_status and status is not None:
        frames.append({"kind": "status", "status": status})

    parts = [f"data: {json.dumps(frame)}\n\n" for frame in frames]
    if include_done:
        parts.append("data: [DONE]\n\n")
    raw = "".join(parts).encode("utf-8")
    return http_status, {"x-mira-trace-id": TRACE_ID}, raw


def _make_hub(
    monkeypatch: pytest.MonkeyPatch,
    chat_response: tuple[int, dict[str, str], bytes],
    *,
    doc_id: str = DOC_ID,
) -> retrieval_mod.Hub:
    hub = retrieval_mod.Hub("https://app-staging.factorylm.com", "next-auth.session-token=fake")

    def fake_req(
        method: str,
        path: str,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        if method == "POST" and path == "/api/equipment-notebooks/":
            return (
                201,
                {},
                json.dumps({"notebook": {"id": "nb-6300", "nodeId": "node-6300"}}).encode(),
            )
        if method == "POST" and path == "/api/namespace/node/node-6300/files/":
            return 201, {}, json.dumps({"indexed": True, "uploadId": doc_id}).encode()
        if method == "POST" and path == "/api/equipment-notebooks/nb-6300/sources/":
            return 201, {}, json.dumps({"ok": True}).encode()
        if method == "PATCH" and path.startswith("/api/equipment-notebooks/nb-6300/sources/"):
            return 200, {}, json.dumps({"ok": True}).encode()
        if method == "GET" and path == "/api/equipment-notebooks/nb-6300/sources/":
            return (
                200,
                {},
                json.dumps({"sources": [{"docId": doc_id, "readiness": "chat_ready"}]}).encode(),
            )
        if method == "POST" and path == "/api/equipment-notebooks/nb-6300/chat/":
            return chat_response
        raise AssertionError(f"Unexpected request: {method} {path}")

    monkeypatch.setattr(hub, "_req", fake_req)
    monkeypatch.setattr(dogfood_mod.time, "sleep", lambda _s: None)
    return hub


def _default_citations(*, doc_id: str = DOC_ID) -> list[dict[str, Any]]:
    """[1]=p.4 (CM 1241 power), [2]=p.3 (CM 1241 isolation), [3]=p.2 (SM 1232)."""
    return [
        _cit("1", 4, doc_id=doc_id),
        _cit("2", 3, doc_id=doc_id),
        _cit("3", 2, doc_id=doc_id),
    ]


VALID_BULLETED_CM_FIRST = """**CM 1241 RS422/485**
- Power loss (dissipation): 1.1 W [1]
- Current consumption (from +5 V DC): 220 mA [1]
- Isolation: Yes — 707 V DC (type test) for RS485 signal to chassis ground and RS485 signal to CPU logic common [2].

**SM 1232 AQ 2x14**
- Power dissipation: 1.8 W [3]
- Current consumption (SM Bus): 80 mA [3]
- Current consumption (24 V DC): 45 mA (no load) [3]
- Isolation: none (field side to logic: none; 24 V to output: none) [3].
"""


def _run_spec(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    content: str,
    *,
    citations: list[dict[str, Any]] | None = None,
    doc_id: str = DOC_ID,
    **sse_kwargs: Any,
) -> retrieval_mod.Row:
    cits = _default_citations(doc_id=doc_id) if citations is None else citations
    resp = _build_sse(content, citations=cits, **sse_kwargs)
    hub = _make_hub(monkeypatch, resp, doc_id=doc_id)
    return dogfood_mod.run_siemens_spec_table(hub, tmp_path)


# --- 1. Hub.chat SSE wire capture -------------------------------------------


def test_hub_chat_captures_citation_metadata_and_done_flag(monkeypatch: pytest.MonkeyPatch):
    cits = _default_citations()
    resp = _build_sse(VALID_BULLETED_CM_FIRST, citations=cits, include_done=True)
    hub = _make_hub(monkeypatch, resp)
    tid, wire = hub.chat("nb-6300", {"message": "specs", "sourceDocIds": [DOC_ID]})
    assert tid == TRACE_ID
    assert wire["done"] is True
    assert wire["status"] == "answered"
    assert wire["citations"] == 3
    refs = wire["citation_refs"]
    assert [(r["citationId"], r["docId"], r["page"]) for r in refs] == [
        ("1", DOC_ID, 4),
        ("2", DOC_ID, 3),
        ("3", DOC_ID, 2),
    ]
    assert all("quote" not in r for r in refs)


def test_hub_chat_marks_incomplete_stream_when_done_missing(monkeypatch: pytest.MonkeyPatch):
    resp = _build_sse(VALID_BULLETED_CM_FIRST, citations=_default_citations(), include_done=False)
    hub = _make_hub(monkeypatch, resp)
    _, wire = hub.chat("nb-6300", {"message": "specs", "sourceDocIds": [DOC_ID]})
    assert wire["done"] is False


def test_hub_chat_prefers_basis_bearing_evidence_frame(monkeypatch: pytest.MonkeyPatch):
    marker = {
        "kind": "evidence",
        "visualEvidence": {
            "kind": "visual_observation",
            "fileId": "f1",
            "capturedAt": "2026-12-15T00:00:00Z",
        },
    }
    resp = _build_sse(
        VALID_BULLETED_CM_FIRST,
        citations=_default_citations(),
        pre_evidence_frames=[marker],
    )
    hub = _make_hub(monkeypatch, resp)
    _, wire = hub.chat("nb-6300", {"message": "specs", "sourceDocIds": [DOC_ID]})
    assert wire["basis"] == "oem_documentation"


# --- 2. Valid fixtures (all must PASS) --------------------------------------


def test_valid_fixture_bulleted_cm_then_sm(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    row = _run_spec(monkeypatch, tmp_path, VALID_BULLETED_CM_FIRST)
    assert row.passed, [c for c in row.checks if not c[1]]


def test_valid_fixture_reversed_order_sm_then_cm(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    content = """### SM 1232 AQ 2 x 14 bit
* Power dissipation: 1.8 W [1]
* Current consumption (SM Bus): 80 mA [1]
* Current consumption (24 V DC, no load): 45 mA [1]
* Isolation: not isolated (isolation: none) [1]

### CM 1241 RS422/485
* Power loss (dissipation): 1.1 W; from +5 V DC: 220 mA [2]
* Isolation: 707 VDC (type test) from RS485 signal to chassis ground and RS485 signal to CPU logic common [3]
"""
    cits = [_cit("1", 2), _cit("2", 4), _cit("3", 3)]
    row = _run_spec(monkeypatch, tmp_path, content, citations=cits)
    assert row.passed, [c for c in row.checks if not c[1]]


def test_valid_fixture_topic_grouped_prose(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    content = (
        "For the CM 1241 RS422/485, power loss (dissipation) is 1.1 W and current draw from +5 V DC is 220 mA [1]. "
        "For the SM 1232 AQ 2x14, power dissipation is 1.8 W, SM bus current consumption is 80 mA, and 24 V DC current consumption is 45 mA (no load) [3].\n\n"
        "For isolation, the CM 1241 RS422/485 is isolated at 707 V DC (type test) between RS485 signal to chassis ground and RS485 signal to CPU logic common [2]. "
        "The SM 1232 AQ 2x14 has no isolation (field side to logic: none; 24 V to output: none) [3]."
    )
    row = _run_spec(monkeypatch, tmp_path, content)
    assert row.passed, [c for c in row.checks if not c[1]]


def test_valid_fixture_markdown_row_per_module_table(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    content = """| Module | Power / Current Draw | Isolation |
| --- | --- | --- |
| CM 1241 RS422/485 | 1.1 W power loss; 220 mA from +5 V DC [1] | 707 V DC (type test), RS485 signal to chassis ground and CPU logic common [2] |
| SM 1232 AQ 2x14 | 1.8 W power dissipation; 80 mA (SM Bus); 45 mA (24 V DC, no load) [3] | None [3] |
"""
    row = _run_spec(monkeypatch, tmp_path, content)
    assert row.passed, [c for c in row.checks if not c[1]]


def test_valid_fixture_markdown_comparison_column_table(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    content = """| Specification | CM 1241 RS422/485 | SM 1232 AQ 2x14 |
| --- | --- | --- |
| Power dissipation | 1.1 W [1] | 1.8 W [3] |
| Current consumption (SM Bus) | — | 80 mA [3] |
| Current consumption (24 V DC) | — | 45 mA (no load) [3] |
| Current consumption (+5 V DC) | 220 mA [1] | — |
| Isolation | 707 V DC (type test), RS485 signal to chassis ground and CPU logic common [2] | None (field side to logic: none; 24 V to output: none) [3] |
"""
    row = _run_spec(monkeypatch, tmp_path, content)
    assert row.passed, [c for c in row.checks if not c[1]]


def test_valid_fixture_single_paragraph_compact_prose(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    content = (
        "The CM 1241 draws 1.1 W power loss and 220 mA from +5 V DC [1], and is isolated at 707 V DC (type test) "
        "from RS485 signal to chassis ground and RS485 signal to CPU logic common [2]. "
        "The SM 1232 AQ 2x14 draws 1.8 W power dissipation, 80 mA on the SM Bus, and 45 mA from 24 V DC (no load) [3], "
        "and has no isolation (field side to logic: none; 24 V to output: none) [3]."
    )
    row = _run_spec(monkeypatch, tmp_path, content)
    assert row.passed, [c for c in row.checks if not c[1]]


def test_valid_fixture_module_sections_with_bold_subheadings(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    content = """**CM 1241 RS422/485**
**Power draw:**
- Power loss (dissipation): **1.1 W** [1]
- Current consumption (from +5 V DC): **220 mA** [1]
**Isolation:**
- **707 V DC (type test)** between RS485 signal to chassis ground and RS485 signal to CPU logic common [2]

**SM 1232 AQ 2x14**
**Power draw:**
- Power dissipation: **1.8 W** [3]
- Current consumption (SM Bus): **80 mA** [3]
- Current consumption (24 V DC): **45 mA** (no load) [3]
**Isolation:**
- Field side to logic: none [3]
- 24 V to output: none [3]
"""
    row = _run_spec(monkeypatch, tmp_path, content)
    assert row.passed, [c for c in row.checks if not c[1]]


def test_valid_fixture_collapsed_markers_on_single_cm_sentence(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    content = (
        "The CM 1241 draws 1.1 W power loss, 220 mA from +5 V DC, and has 707 V DC (type test) isolation "
        "from RS485 signal to chassis ground and CPU logic common [1][2]. "
        "The SM 1232 AQ 2x14 draws 1.8 W, 80 mA (SM Bus), 45 mA (24 V DC, no load), and has isolation: none [3]."
    )
    row = _run_spec(monkeypatch, tmp_path, content)
    assert row.passed, [c for c in row.checks if not c[1]]


def test_valid_f3_module_headings_with_spec_value_markdown_tables(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    content = """### CM 1241 RS422/485

| Specification | Value |
| --- | --- |
| Power loss (dissipation) | 1.1 W [1] |
| Current consumption (from +5 V DC) | 220 mA [1] |
| Isolation | 707 V DC (type test), RS485 signal to chassis ground and CPU logic common [2] |

### SM 1232 AQ 2x14

| Specification | Value |
| --- | --- |
| Power dissipation | 1.8 W [3] |
| Current consumption (SM Bus) | 80 mA [3] |
| Current consumption (24 V DC) | 45 mA (no load) [3] |
| Isolation (field side to logic / 24 V to output) | none [3] |
"""
    row = _run_spec(monkeypatch, tmp_path, content)
    assert row.passed, [c for c in row.checks if not c[1]]


def test_valid_f3_module_headings_with_three_column_spec_value_source_tables(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    content = """### CM 1241 RS422/485

| Specification | Value | Source |
| --- | --- | --- |
| Power loss (dissipation) | 1.1 W | [1] |
| Current consumption (+5 V DC) | 220 mA | [1] |
| Isolation | 707 V DC (type test) — RS485 signal to chassis ground and CPU logic common | [2] |

### SM 1232 AQ 2x14

| Specification | Value | Source |
| --- | --- | --- |
| Power dissipation | 1.8 W | [3] |
| Current consumption (SM Bus) | 80 mA | [3] |
| Current consumption (24 V DC) | 45 mA (no load) | [3] |
| Isolation | none (field side to logic: none; 24 V to output: none) | [3] |
"""
    row = _run_spec(monkeypatch, tmp_path, content)
    assert row.passed, [c for c in row.checks if not c[1]]


def test_valid_f2_grouped_claims_with_shared_supporting_citation(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    content = """**CM 1241 RS422/485**
- Power loss (dissipation): 1.1 W; current consumption from +5 V DC: 220 mA [1]
- Isolation: 707 V DC (type test) for RS485 signal to chassis ground and RS485 signal to CPU logic common [2]

**SM 1232 AQ 2x14**
- Power dissipation: 1.8 W; SM Bus current: 80 mA; 24 V DC current: 45 mA (no load) [3]
- Isolation: none (field side to logic: none; 24 V to output: none) [3]
"""
    row = _run_spec(monkeypatch, tmp_path, content)
    assert row.passed, [c for c in row.checks if not c[1]]


def test_valid_r2_f2_mixed_paragraph_with_pronoun_followups(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    """Codex R3 Round 2 F2: single mixed-module paragraph with pronoun follow-up sentences."""
    content = (
        "The CM 1241 draws 1.1 W and 220 mA [1]. "
        "It has 707 V DC isolation from RS485 signal to chassis ground and CPU logic common [2]. "
        "The SM 1232 AQ 2x14 draws 1.8 W, 80 mA on the SM bus, and 45 mA from 24 V DC [3]. "
        "It has no isolation [3]."
    )
    row = _run_spec(monkeypatch, tmp_path, content)
    assert row.passed, [c for c in row.checks if not c[1]]


# --- 3. Negative controls: swapped equipment / rows (all must FAIL) ---------


def test_rejects_swapped_equipment_labels_bulleted(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    """Exact Dec 15 Independent QA UI repro: module labels exchanged."""
    swapped = """**SM 1232 AQ 2x14**
- Power loss (dissipation): 1.1 W [1]
- Current consumption (from +5 V DC): 220 mA [1]
- Isolation: Yes — 707 V DC (type test) for RS485 signal to chassis ground and RS485 signal to CPU logic common [2].

**CM 1241 RS422/485**
- Power dissipation: 1.8 W [3]
- Current consumption (SM Bus): 80 mA [3]
- Current consumption (24 V DC): 45 mA (no load) [3]
- Isolation: none (field side to logic: none; 24 V to output: none) [3].
"""
    row = _run_spec(monkeypatch, tmp_path, swapped)
    assert not row.passed


def test_rejects_swapped_equipment_labels_prose(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    swapped = (
        "The SM 1232 AQ 2x14 draws 1.1 W power loss and 220 mA from +5 V DC [1], and has 707 V DC (type test) "
        "isolation to chassis ground and CPU logic common [2]. "
        "The CM 1241 draws 1.8 W power dissipation, 80 mA on the SM Bus, and 45 mA from 24 V DC (no load) [3], "
        "and has no isolation [3]."
    )
    row = _run_spec(monkeypatch, tmp_path, swapped)
    assert not row.passed


def test_rejects_swapped_equipment_labels_comparison_table(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    swapped = """| Specification | SM 1232 AQ 2x14 | CM 1241 RS422/485 |
| --- | --- | --- |
| Power dissipation | 1.1 W [1] | 1.8 W [3] |
| Current consumption (SM Bus) | — | 80 mA [3] |
| Current consumption (24 V DC) | — | 45 mA (no load) [3] |
| Current consumption (+5 V DC) | 220 mA [1] | — |
| Isolation | 707 V DC (type test), RS485 signal to chassis ground and CPU logic common [2] | None [3] |
"""
    row = _run_spec(monkeypatch, tmp_path, swapped)
    assert not row.passed


def test_rejects_swapped_isolation_only_between_modules(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    swapped_iso = """**CM 1241 RS422/485**
- Power loss (dissipation): 1.1 W [1]
- Current consumption (from +5 V DC): 220 mA [1]
- Isolation: none (not isolated) [2].

**SM 1232 AQ 2x14**
- Power dissipation: 1.8 W [3]
- Current consumption (SM Bus): 80 mA [3]
- Current consumption (24 V DC): 45 mA (no load) [3]
- Isolation: 707 V DC (type test) to chassis ground and CPU logic common [3].
"""
    row = _run_spec(monkeypatch, tmp_path, swapped_iso)
    assert not row.passed


def test_rejects_swapped_sm1232_current_row_labels(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    swapped_rows = VALID_BULLETED_CM_FIRST.replace(
        "Current consumption (SM Bus): 80 mA [3]",
        "Current consumption (SM Bus): 45 mA [3]",
    ).replace(
        "Current consumption (24 V DC): 45 mA (no load) [3]",
        "Current consumption (24 V DC): 80 mA (no load) [3]",
    )
    row = _run_spec(monkeypatch, tmp_path, swapped_rows)
    assert not row.passed


# --- 4. Negative controls: dropped rows (all must FAIL) ---------------------


@pytest.mark.parametrize(
    "line_to_drop",
    [
        "- Power dissipation: 1.8 W [3]\n",
        "- Current consumption (SM Bus): 80 mA [3]\n",
        "- Current consumption (24 V DC): 45 mA (no load) [3]\n",
        "- Power loss (dissipation): 1.1 W [1]\n",
        "- Current consumption (from +5 V DC): 220 mA [1]\n",
    ],
    ids=[
        "drop-sm1232-1.8W",
        "drop-sm1232-80mA-sm-bus",
        "drop-sm1232-45mA-24v-dc",
        "drop-cm1241-1.1W",
        "drop-cm1241-220mA",
    ],
)
def test_rejects_dropped_power_or_current_row(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, line_to_drop: str
):
    assert line_to_drop in VALID_BULLETED_CM_FIRST
    mutated = VALID_BULLETED_CM_FIRST.replace(line_to_drop, "")
    row = _run_spec(monkeypatch, tmp_path, mutated)
    assert not row.passed


# --- 5. Negative controls: omitted/wrong isolation & boundaries -------------


def test_rejects_omitted_sm1232_isolation_statement(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    # Note: "(no load)" remains in SM 1232 and must NOT satisfy the isolation check.
    mutated = VALID_BULLETED_CM_FIRST.replace(
        "- Isolation: none (field side to logic: none; 24 V to output: none) [3].\n",
        "",
    )
    row = _run_spec(monkeypatch, tmp_path, mutated)
    assert not row.passed


def test_rejects_sm1232_wrongly_claiming_isolated(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    mutated = VALID_BULLETED_CM_FIRST.replace(
        "- Isolation: none (field side to logic: none; 24 V to output: none) [3].",
        "- Isolation: Yes, the SM 1232 is isolated [3].",
    )
    row = _run_spec(monkeypatch, tmp_path, mutated)
    assert not row.passed


def test_rejects_omitted_cm1241_isolation_statement(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    mutated = VALID_BULLETED_CM_FIRST.replace(
        "- Isolation: Yes — 707 V DC (type test) for RS485 signal to chassis ground and RS485 signal to CPU logic common [2].\n",
        "",
    )
    row = _run_spec(monkeypatch, tmp_path, mutated)
    assert not row.passed


def test_rejects_cm1241_missing_707_v_dc_rating_with_boundaries_present(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    """Exact Attempt 1 failure from #6300: boundaries stated, 707 V DC omitted."""
    mutated = VALID_BULLETED_CM_FIRST.replace(
        "707 V DC (type test) for RS485 signal to chassis ground and RS485 signal to CPU logic common",
        "isolated between RS485 signal to chassis ground and RS485 signal to CPU logic common",
    )
    row = _run_spec(monkeypatch, tmp_path, mutated)
    assert not row.passed


def test_rejects_cm1241_missing_dc_qualifier(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    mutated = VALID_BULLETED_CM_FIRST.replace("707 V DC", "707 V")
    row = _run_spec(monkeypatch, tmp_path, mutated)
    assert not row.passed


def test_rejects_cm1241_missing_chassis_ground_boundary(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    mutated = VALID_BULLETED_CM_FIRST.replace(
        "RS485 signal to chassis ground and RS485 signal to CPU logic common",
        "RS485 signal to CPU logic common",
    )
    row = _run_spec(monkeypatch, tmp_path, mutated)
    assert not row.passed


def test_rejects_cm1241_missing_cpu_logic_common_boundary(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    mutated = VALID_BULLETED_CM_FIRST.replace(
        "RS485 signal to chassis ground and RS485 signal to CPU logic common",
        "RS485 signal to chassis ground",
    )
    row = _run_spec(monkeypatch, tmp_path, mutated)
    assert not row.passed


@pytest.mark.parametrize(
    "inverted_iso_line",
    [
        "- Isolation: No — 707 V DC (type test) does not provide isolation between RS485 signal and chassis ground or CPU logic common [2].",
        "- Isolation: No — 707 V DC (type test) for RS485 signal to chassis ground and RS485 signal to CPU logic common [2].",
        "- 707 V DC (type test) does not isolate RS485 signal from chassis ground or CPU logic common [2].",
        "- CM 1241 lacks isolation despite 707 V DC (type test) to chassis ground and CPU logic common [2].",
        "- Rating: 707 V DC (type test) between RS485 signal to chassis ground and CPU logic common [2].",
    ],
    ids=[
        "f1-isolation-no-does-not-provide",
        "f1-isolation-no-prefix",
        "f1-does-not-isolate",
        "f1-lacks-isolation",
        "f1-omits-affirmative-isolation-term",
    ],
)
def test_rejects_f1_inverted_or_nonaffirmative_cm1241_isolation(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, inverted_iso_line: str
):
    """Codex R3 F1: reject inverted CM 1241 isolation claims even when 707 V DC + boundaries remain."""
    mutated = VALID_BULLETED_CM_FIRST.replace(
        "- Isolation: Yes — 707 V DC (type test) for RS485 signal to chassis ground and RS485 signal to CPU logic common [2].",
        inverted_iso_line,
    )
    row = _run_spec(monkeypatch, tmp_path, mutated)
    assert not row.passed


@pytest.mark.parametrize(
    "negated_boundary_line",
    [
        "- Isolation: 707 V DC (type test) from RS485 signal to chassis ground but not to CPU logic common [2].",
        "- Isolation: 707 V DC (type test) from RS485 signal to CPU logic common but not to chassis ground [2].",
        "- Isolation: 707 V DC (type test) from RS485 signal to CPU logic common, not chassis ground [2].",
        "- Isolation: 707 V DC (type test) from RS485 signal to chassis ground, except to CPU logic common [2].",
        "- Isolation: 707 V DC (type test) from RS485 signal to chassis ground without isolation to CPU logic common [2].",
        "- Isolation: 707 V DC (type test) from RS485 signal to chassis ground (CPU logic common: none) [2].",
        "- Isolation: 707 V DC (type test) from +5 V DC supply to chassis ground and CPU logic common [2].",
    ],
    ids=[
        "r2-f1-but-not-to-cpu-logic-common",
        "r2-f1-but-not-to-chassis-ground",
        "r2-f1-not-chassis-ground",
        "r2-f1-except-cpu-logic-common",
        "r2-f1-without-isolation-to-cpu-logic-common",
        "r2-f1-post-boundary-none",
        "r2-f1-omits-rs485-source",
    ],
)
def test_rejects_r2_f1_negated_cm1241_destination_boundary_or_wrong_source(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, negated_boundary_line: str
):
    """Codex R3 Round 2 F1: reject denial of either CM 1241 destination or omitted RS485 source."""
    mutated = VALID_BULLETED_CM_FIRST.replace(
        "- Isolation: Yes — 707 V DC (type test) for RS485 signal to chassis ground and RS485 signal to CPU logic common [2].",
        negated_boundary_line,
    )
    row = _run_spec(monkeypatch, tmp_path, mutated)
    assert not row.passed


# --- 6. Negative controls: wrong units (all must FAIL) ----------------------


@pytest.mark.parametrize(
    ("old", "new"),
    [
        ("707 V DC", "707 V AC"),
        ("707 V DC", "707 VAC"),
        ("707 V DC", "707 V RMS"),
        ("80 mA", "80 A"),
        ("80 mA", "80 mAh"),
        ("80 mA", "180 mA"),
        ("45 mA", "45 A"),
        ("45 mA", "145 mA"),
        ("1.8 W", "1.8 kW"),
        ("1.8 W", "1.8 Wh"),
        ("1.8 W", "11.8 W"),
        ("1.1 W", "1.1 kW"),
        ("220 mA", "220 A"),
        ("220 mA", "1220 mA"),
    ],
    ids=[
        "707-V-AC",
        "707-VAC",
        "707-V-RMS",
        "80-A",
        "80-mAh",
        "180-mA-prefix",
        "45-A",
        "145-mA-prefix",
        "1.8-kW",
        "1.8-Wh",
        "11.8-W-prefix",
        "1.1-kW",
        "220-A",
        "1220-mA-prefix",
    ],
)
def test_rejects_wrong_units(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, old: str, new: str):
    assert old in VALID_BULLETED_CM_FIRST
    mutated = VALID_BULLETED_CM_FIRST.replace(old, new)
    row = _run_spec(monkeypatch, tmp_path, mutated)
    assert not row.passed


# --- 7. Negative controls: citation docId / page binding (all must FAIL) ----


def test_rejects_citation_pointing_to_different_doc_id(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    cits = [
        _cit("1", 4, doc_id=DOC_ID),
        _cit("2", 3, doc_id=OTHER_DOC_ID),
        _cit("3", 2, doc_id=DOC_ID),
    ]
    row = _run_spec(monkeypatch, tmp_path, VALID_BULLETED_CM_FIRST, citations=cits)
    assert not row.passed


def test_rejects_all_citations_pointing_to_different_doc_id(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    cits = _default_citations(doc_id=OTHER_DOC_ID)
    row = _run_spec(monkeypatch, tmp_path, VALID_BULLETED_CM_FIRST, citations=cits)
    assert not row.passed


def test_rejects_cm1241_citing_sm1232_page_2(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    """CM 1241 points to page 2 (SM 1232's page) — must fail."""
    cits = [_cit("1", 2), _cit("2", 3), _cit("3", 2)]
    row = _run_spec(monkeypatch, tmp_path, VALID_BULLETED_CM_FIRST, citations=cits)
    assert not row.passed


@pytest.mark.parametrize("wrong_page", [1, 3, 4, None], ids=["p1-cover", "p3-cm", "p4-cm", "pNone"])
def test_rejects_sm1232_citing_wrong_page(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, wrong_page: int | None
):
    cits = [_cit("1", 4), _cit("2", 3), _cit("3", wrong_page)]
    row = _run_spec(monkeypatch, tmp_path, VALID_BULLETED_CM_FIRST, citations=cits)
    assert not row.passed


def test_rejects_cm1241_swapped_p3_and_p4_citations(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    """CM 1241 power cites p.3 (isolation) and CM 1241 isolation cites p.4 (power)."""
    cits = [_cit("1", 3), _cit("2", 4), _cit("3", 2)]
    row = _run_spec(monkeypatch, tmp_path, VALID_BULLETED_CM_FIRST, citations=cits)
    assert not row.passed


def test_rejects_cm1241_swapped_p3_and_p4_in_single_prose_sentence(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    content = (
        "The CM 1241 draws 1.1 W power loss and 220 mA from +5 V DC [1], and is isolated at 707 V DC (type test) "
        "from RS485 signal to chassis ground and RS485 signal to CPU logic common [2]. "
        "The SM 1232 AQ 2x14 draws 1.8 W power dissipation, 80 mA on the SM Bus, and 45 mA from 24 V DC (no load) [3], "
        "and has no isolation [3]."
    )
    swapped_cits = [_cit("1", 3), _cit("2", 4), _cit("3", 2)]
    row = _run_spec(monkeypatch, tmp_path, content, citations=swapped_cits)
    assert not row.passed


def test_rejects_stray_cover_page_citation_in_sources_frame(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    cits = [*_default_citations(), _cit("4", 1)]
    row = _run_spec(monkeypatch, tmp_path, VALID_BULLETED_CM_FIRST, citations=cits)
    assert not row.passed


def test_rejects_cm1241_missing_page_3_isolation_citation(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    cits = [_cit("1", 4), _cit("2", 4), _cit("3", 2)]
    row = _run_spec(monkeypatch, tmp_path, VALID_BULLETED_CM_FIRST, citations=cits)
    assert not row.passed


def test_rejects_dangling_inline_citation_marker(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    mutated = VALID_BULLETED_CM_FIRST.replace("[2]", "[9]")
    row = _run_spec(monkeypatch, tmp_path, mutated)
    assert not row.passed


def test_rejects_missing_inline_citation_markers(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    mutated = VALID_BULLETED_CM_FIRST.replace(" [1]", "").replace(" [2]", "").replace(" [3]", "")
    row = _run_spec(monkeypatch, tmp_path, mutated)
    assert not row.passed


def test_rejects_f2_cm1241_isolation_citation_displaced_to_heading(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    """Codex R3 F2: moving [2] from the CM isolation bullet onto the heading must fail."""
    mutated = VALID_BULLETED_CM_FIRST.replace(
        "**CM 1241 RS422/485**",
        "**CM 1241 RS422/485** [2]",
    ).replace(
        "CPU logic common [2].",
        "CPU logic common.",
    )
    row = _run_spec(monkeypatch, tmp_path, mutated)
    assert not row.passed


def test_rejects_f2_cm1241_power_citation_displaced_to_heading(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    mutated = VALID_BULLETED_CM_FIRST.replace(
        "**CM 1241 RS422/485**",
        "**CM 1241 RS422/485** [1]",
    ).replace("1.1 W [1]", "1.1 W")
    row = _run_spec(monkeypatch, tmp_path, mutated)
    assert not row.passed


@pytest.mark.parametrize(
    ("cited_line", "uncited_line"),
    [
        ("- Power dissipation: 1.8 W [3]", "- Power dissipation: 1.8 W"),
        ("- Current consumption (SM Bus): 80 mA [3]", "- Current consumption (SM Bus): 80 mA"),
        (
            "- Current consumption (24 V DC): 45 mA (no load) [3]",
            "- Current consumption (24 V DC): 45 mA (no load)",
        ),
        (
            "- Isolation: none (field side to logic: none; 24 V to output: none) [3].",
            "- Isolation: none (field side to logic: none; 24 V to output: none).",
        ),
    ],
    ids=[
        "f2-uncited-sm-1.8W",
        "f2-uncited-sm-80mA",
        "f2-uncited-sm-45mA",
        "f2-uncited-sm-isolation",
    ],
)
def test_rejects_f2_sm1232_uncited_individual_bullet(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    cited_line: str,
    uncited_line: str,
):
    """Codex R3 F2: stripping [3] from any required SM bullet while retaining others must fail."""
    assert cited_line in VALID_BULLETED_CM_FIRST
    mutated = VALID_BULLETED_CM_FIRST.replace(cited_line, uncited_line)
    row = _run_spec(monkeypatch, tmp_path, mutated)
    assert not row.passed


def test_rejects_f2_uncited_second_sentence_on_same_line(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    content = (
        "The CM 1241 draws 1.1 W power loss and 220 mA from +5 V DC [1], and is isolated at 707 V DC (type test) "
        "from RS485 signal to chassis ground and RS485 signal to CPU logic common [2].\n"
        "The SM 1232 AQ 2x14 draws 1.8 W power dissipation, 80 mA on the SM Bus, and 45 mA from 24 V DC (no load) [3]. "
        "It has no isolation."
    )
    row = _run_spec(monkeypatch, tmp_path, content)
    assert not row.passed


def test_rejects_f3_swapped_spec_value_tables_beneath_module_headings(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    """Codex R3 F3: swapping spec/value tables beneath module headings must fail."""
    swapped = """### SM 1232 AQ 2x14

| Specification | Value |
| --- | --- |
| Power loss (dissipation) | 1.1 W [1] |
| Current consumption (from +5 V DC) | 220 mA [1] |
| Isolation | 707 V DC (type test), RS485 signal to chassis ground and CPU logic common [2] |

### CM 1241 RS422/485

| Specification | Value |
| --- | --- |
| Power dissipation | 1.8 W [3] |
| Current consumption (SM Bus) | 80 mA [3] |
| Current consumption (24 V DC) | 45 mA (no load) [3] |
| Isolation (field side to logic / 24 V to output) | none [3] |
"""
    row = _run_spec(monkeypatch, tmp_path, swapped)
    assert not row.passed


def test_rejects_f3_unrelated_section_table_does_not_inherit_previous_module(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    """Codex R3 F3: an unrelated section heading must not inherit active_module."""
    content = """### CM 1241 RS422/485

| Specification | Value |
| --- | --- |
| Power loss (dissipation) | 1.1 W [1] |
| Current consumption (from +5 V DC) | 220 mA [1] |
| Isolation | 707 V DC (type test), RS485 signal to chassis ground and CPU logic common [2] |

### SM 1232 AQ 2x14

| Specification | Value |
| --- | --- |
| Power dissipation | 1.8 W [3] |
| Current consumption (SM Bus) | 80 mA [3] |
| Current consumption (24 V DC) | 45 mA (no load) [3] |

### Notes

| Specification | Value |
| --- | --- |
| Isolation (field side to logic / 24 V to output) | none [3] |
"""
    row = _run_spec(monkeypatch, tmp_path, content)
    assert not row.passed


def test_rejects_r2_f2_swapped_pronoun_followup_isolation_sentences(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    """Codex R3 Round 2 F2: swapping the pronoun follow-up isolation sentences must fail."""
    content = (
        "The CM 1241 draws 1.1 W and 220 mA [1]. "
        "It has no isolation [3]. "
        "The SM 1232 AQ 2x14 draws 1.8 W, 80 mA on the SM bus, and 45 mA from 24 V DC [3]. "
        "It has 707 V DC isolation from RS485 signal to chassis ground and CPU logic common [2]."
    )
    row = _run_spec(monkeypatch, tmp_path, content)
    assert not row.passed


@pytest.mark.parametrize(
    ("old", "new"),
    [
        ("CPU logic common [2].", "CPU logic common."),
        ("It has no isolation [3].", "It has no isolation."),
    ],
    ids=["r2-f2-uncited-cm-pronoun-followup", "r2-f2-uncited-sm-pronoun-followup"],
)
def test_rejects_r2_f2_uncited_pronoun_followup_sentence(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, old: str, new: str
):
    base = (
        "The CM 1241 draws 1.1 W and 220 mA [1]. "
        "It has 707 V DC isolation from RS485 signal to chassis ground and CPU logic common [2]. "
        "The SM 1232 AQ 2x14 draws 1.8 W, 80 mA on the SM bus, and 45 mA from 24 V DC [3]. "
        "It has no isolation [3]."
    )
    assert old in base
    row = _run_spec(monkeypatch, tmp_path, base.replace(old, new))
    assert not row.passed


def test_rejects_r2_f2_ambiguous_pronoun_after_two_module_sentence(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    """An ambiguous pronoun following a sentence naming both modules must not certify isolation."""
    content = (
        "The CM 1241 draws 1.1 W and 220 mA [1], while the SM 1232 AQ 2x14 draws 1.8 W, "
        "80 mA on the SM bus, and 45 mA from 24 V DC [3]. "
        "It has 707 V DC isolation from RS485 signal to chassis ground and CPU logic common [2]. "
        "The SM 1232 AQ 2x14 has no isolation [3]."
    )
    row = _run_spec(monkeypatch, tmp_path, content)
    assert not row.passed


# --- 8. Negative controls: incomplete / non-answered SSE stream -------------


@pytest.mark.parametrize(
    "sse_kwargs",
    [
        {"status": "error"},
        {"status": "insufficient_evidence"},
        {"include_status": False},
        {"include_done": False},
        {"http_status": 500},
        {"basis": "general_reasoning"},
        {"extra_frames": [{"kind": "safety", "trigger": "energized"}]},
    ],
    ids=[
        "status-error",
        "status-insufficient-evidence",
        "missing-status-frame",
        "missing-done-sentinel",
        "http-500",
        "general-reasoning-basis",
        "safety-frame-emitted",
    ],
)
def test_rejects_incomplete_or_non_answered_stream(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, sse_kwargs: dict[str, Any]
):
    row = _run_spec(monkeypatch, tmp_path, VALID_BULLETED_CM_FIRST, **sse_kwargs)
    assert not row.passed


# --- 9. main() & Row fail-closed receipt guarantees -------------------------


def test_row_with_zero_checks_does_not_vacuously_pass():
    row = retrieval_mod.Row(scenario="empty_checks")
    assert row.passed is False


def test_main_never_emits_pass_when_spec_table_fails(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
):
    photo = tmp_path / "nameplate.jpg"
    photo.write_bytes(b"\xff\xd8\xff\xd9")
    out_json = tmp_path / "dogfood-report.json"

    def _ok_row(name: str) -> retrieval_mod.Row:
        r = retrieval_mod.Row(scenario=name, trace_id="t-ok", observed="ok")
        r.check("ok", True, "ok")
        return r

    swapped = (
        VALID_BULLETED_CM_FIRST.replace("CM 1241 RS422/485", "TEMP_MOD")
        .replace("SM 1232 AQ 2x14", "CM 1241 RS422/485")
        .replace("TEMP_MOD", "SM 1232 AQ 2x14")
    )
    fake_hub = _make_hub(
        monkeypatch,
        _build_sse(swapped, citations=_default_citations()),
    )

    monkeypatch.setenv("ACCEPT_BASE", "https://app-staging.factorylm.com")
    monkeypatch.setenv("ACCEPT_COOKIE", "next-auth.session-token=fake")
    monkeypatch.setattr(dogfood_mod, "Hub", lambda _b, _c: fake_hub)
    monkeypatch.setattr(
        dogfood_mod, "run_wildcard_family", lambda _h, _t: _ok_row("dogfood_6309_wildcard")
    )
    monkeypatch.setattr(
        dogfood_mod,
        "run_powered_battery_and_negative_control",
        lambda _h, _t: [_ok_row("dogfood_6307_battery_turn1")],
    )
    monkeypatch.setattr(
        dogfood_mod, "run_photo_vision", lambda _h, _p: _ok_row("dogfood_6326_photo")
    )

    rc = dogfood_mod.main(["--photo", str(photo), "--out", str(out_json), "--verbose"])
    captured = capsys.readouterr().out
    report = json.loads(out_json.read_text(encoding="utf-8"))
    spec_entry = next(e for e in report if e["scenario"] == "dogfood_6300_siemens_spec_table")

    assert rc == 1
    assert spec_entry["passed"] is False
    assert any(not c["ok"] for c in spec_entry["checks"])
    assert "[FAIL] dogfood_6300_siemens_spec_table" in captured
    assert "[PASS] dogfood_6300_siemens_spec_table" not in captured


def test_main_returns_zero_when_all_scenarios_pass(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
):
    photo = tmp_path / "nameplate.jpg"
    photo.write_bytes(b"\xff\xd8\xff\xd9")
    out_json = tmp_path / "dogfood-report.json"

    def _ok_row(name: str) -> retrieval_mod.Row:
        r = retrieval_mod.Row(scenario=name, trace_id="t-ok", observed="ok")
        r.check("ok", True, "ok")
        return r

    fake_hub = _make_hub(
        monkeypatch,
        _build_sse(VALID_BULLETED_CM_FIRST, citations=_default_citations()),
    )

    monkeypatch.setenv("ACCEPT_BASE", "https://app-staging.factorylm.com")
    monkeypatch.setenv("ACCEPT_COOKIE", "next-auth.session-token=fake")
    monkeypatch.setattr(dogfood_mod, "Hub", lambda _b, _c: fake_hub)
    monkeypatch.setattr(
        dogfood_mod, "run_wildcard_family", lambda _h, _t: _ok_row("dogfood_6309_wildcard")
    )
    monkeypatch.setattr(
        dogfood_mod,
        "run_powered_battery_and_negative_control",
        lambda _h, _t: [_ok_row("dogfood_6307_battery_turn1")],
    )
    monkeypatch.setattr(
        dogfood_mod, "run_photo_vision", lambda _h, _p: _ok_row("dogfood_6326_photo")
    )

    rc = dogfood_mod.main(["--photo", str(photo), "--out", str(out_json), "--verbose"])
    captured = capsys.readouterr().out
    report = json.loads(out_json.read_text(encoding="utf-8"))

    assert rc == 0
    assert all(e["passed"] is True for e in report)
    assert "[PASS] dogfood_6300_siemens_spec_table" in captured
