"""Tests for ADR-0032 zero-quad-store ontology codegen and Finding F3 promotion.

Verifies:
  1. Zero drift between ``ontology/mira-*.ttl`` and committed ``packages/mira-taxonomy/``
     Python + TypeScript modules (runs in-process in <2s).
  2. Byte-for-byte deterministic output across repeated extractions.
  3. All 6 Finding F3 signal classes are ``canonical`` in ``ontology/mira-controls.ttl``
     and present in both Python ``SignalClass`` and TypeScript ``SIGNAL_CLASSES``.
  4. Exact 1:1 parity between Python and TypeScript generated constants and URI maps.
  5. Synthetic drift detection causes ``--check`` to exit 1 with diff diagnostics.
  6. Generated files stay well under the 500 KB bloat guard and Python output is stdlib-only.
"""

from __future__ import annotations

import ast
import importlib.util
import json
import re
import shutil
import sys
from pathlib import Path

import pytest

rdflib = pytest.importorskip("rdflib")
Graph = rdflib.Graph
Namespace = rdflib.Namespace

REPO_ROOT = Path(__file__).resolve().parent.parent
ONTOLOGY_DIR = REPO_ROOT / "ontology"
TAXONOMY_DIR = REPO_ROOT / "packages" / "mira-taxonomy"
CODEGEN_SCRIPT = REPO_ROOT / "tools" / "generate_ontology_enums.py"
PYTHON_GEN = TAXONOMY_DIR / "python" / "mira_taxonomy" / "generated.py"
TS_GEN = TAXONOMY_DIR / "ts" / "src" / "generated.ts"

MIRA = Namespace("https://ontology.factorylm.com/mira#")

FINDING_F3_SIGNAL_CLASSES = frozenset(
    {
        "AlarmSignal",
        "CommandSignal",
        "FaultSignal",
        "FeedbackSignal",
        "MeasurementSignal",
        "StatusSignal",
    }
)

MAX_GENERATED_BYTES = 500 * 1024


def _load_codegen():
    spec = importlib.util.spec_from_file_location("_mira_generate_ontology_enums", CODEGEN_SCRIPT)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _load_taxonomy():
    pkg_root = str(TAXONOMY_DIR / "python")
    if pkg_root not in sys.path:
        sys.path.insert(0, pkg_root)
    import mira_taxonomy

    return mira_taxonomy


def _parse_ts_const_array(source: str, name: str) -> list[str]:
    pattern = rf"export const {re.escape(name)}(?::[^=]+)?\s*=\s*\[(.*?)\]\s*as const;"
    match = re.search(pattern, source, re.DOTALL)
    assert match is not None, f"TypeScript array export {name!r} not found"
    return re.findall(r'"((?:[^"\\]|\\.)*)"', match.group(1))


def _parse_ts_const_record(source: str, name: str) -> dict[str, str]:
    pattern = rf"export const {re.escape(name)}(?::[^=]+)?\s*=\s*\{{(.*?)\}}\s*as const;"
    match = re.search(pattern, source, re.DOTALL)
    assert match is not None, f"TypeScript record export {name!r} not found"
    out: dict[str, str] = {}
    for line in match.group(1).splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        kv = re.match(
            r'^(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))\s*:\s*"((?:[^"\\]|\\.)*)",?$', stripped
        )
        assert kv is not None, f"Unparseable TS record entry in {name}: {stripped!r}"
        key = kv.group(1) or kv.group(2)
        out[key] = json.loads(f'"{kv.group(3)}"')
    return out


def test_codegen_check_zero_drift(capsys):
    codegen = _load_codegen()
    rc = codegen.main(["--check"])
    captured = capsys.readouterr()
    assert rc == 0, f"Codegen drift detected:\n{captured.err}\n{captured.out}"
    assert "[OK]" in captured.out


def test_codegen_is_deterministic_byte_for_byte():
    codegen = _load_codegen()
    first = codegen.generate_targets(ONTOLOGY_DIR, TAXONOMY_DIR)
    second = codegen.generate_targets(ONTOLOGY_DIR, TAXONOMY_DIR)
    assert first == second
    assert len(first) == 2


def test_finding_f3_signal_classes_are_canonical_in_ttl_and_generated():
    graph = Graph()
    graph.parse((ONTOLOGY_DIR / "mira-controls.ttl").as_posix(), format="turtle")

    for cls_name in sorted(FINDING_F3_SIGNAL_CLASSES):
        statuses = {str(o) for o in graph.objects(MIRA[cls_name], MIRA.term_status)}
        assert statuses == {"canonical"}, (
            f"mira:{cls_name} term_status={statuses!r}, expected canonical"
        )

    tax = _load_taxonomy()
    py_signals = {m.value for m in tax.SignalClass}
    assert py_signals == FINDING_F3_SIGNAL_CLASSES
    assert tax.SIGNAL_CLASSES == FINDING_F3_SIGNAL_CLASSES
    assert all(status == tax.TermStatus.CANONICAL for status in tax.SIGNAL_CLASS_STATUS.values())

    assert not tax.is_feedback_signal(tax.SignalClass.COMMAND_SIGNAL)
    for fb_name in FINDING_F3_SIGNAL_CLASSES - {"CommandSignal"}:
        assert tax.is_feedback_signal(fb_name), f"{fb_name} should be classified as feedback"

    ts_source = TS_GEN.read_text(encoding="utf-8")
    ts_signals = set(_parse_ts_const_array(ts_source, "SIGNAL_CLASSES"))
    assert ts_signals == FINDING_F3_SIGNAL_CLASSES


def test_python_and_typescript_exact_parity():
    tax = _load_taxonomy()
    ts_source = TS_GEN.read_text(encoding="utf-8")

    assert _parse_ts_const_array(ts_source, "ONTOLOGY_SOURCE_FILES") == list(
        tax.ONTOLOGY_SOURCE_FILES
    )
    assert _parse_ts_const_array(ts_source, "TERM_STATUSES") == [m.value for m in tax.TermStatus]
    assert _parse_ts_const_array(ts_source, "SIGNAL_CLASSES") == [m.value for m in tax.SignalClass]
    assert _parse_ts_const_array(ts_source, "FEEDBACK_SIGNAL_CLASSES") == sorted(
        m.value for m in tax.FEEDBACK_SIGNAL_CLASSES
    )
    assert _parse_ts_const_record(ts_source, "SIGNAL_CLASS_URIS") == {
        k.value: v for k, v in tax.SIGNAL_CLASS_URIS.items()
    }
    assert _parse_ts_const_record(ts_source, "SIGNAL_CLASS_PARENTS") == {
        k.value: v for k, v in tax.SIGNAL_CLASS_PARENTS.items()
    }
    assert _parse_ts_const_record(ts_source, "SIGNAL_CLASS_STATUS") == {
        k.value: v.value for k, v in tax.SIGNAL_CLASS_STATUS.items()
    }

    assert _parse_ts_const_array(ts_source, "UNS_NODE_TYPES") == [m.value for m in tax.UnsNodeType]
    assert _parse_ts_const_array(ts_source, "ISA95_TOP_LEVEL_UNS_TYPES") == sorted(
        m.value for m in tax.ISA95_TOP_LEVEL_UNS_TYPES
    )
    assert _parse_ts_const_record(ts_source, "UNS_NODE_TYPE_URIS") == {
        k.value: v for k, v in tax.UNS_NODE_TYPE_URIS.items()
    }
    assert _parse_ts_const_record(ts_source, "TRUST_TO_APPROVAL_STATE") == {
        k.value: v.value for k, v in tax.TRUST_TO_APPROVAL_STATE.items()
    }
    assert _parse_ts_const_record(ts_source, "CONTROLLED_VOCABULARY_URIS") == (
        tax.CONTROLLED_VOCABULARY_URIS
    )

    # Every ControlledVocabulary class must match 1:1 in values and URIs
    codegen = _load_codegen()
    assert len(tax.CONTROLLED_VOCABULARIES) >= 9
    for cls_name, py_values in tax.CONTROLLED_VOCABULARIES.items():
        stem = codegen._to_screaming_snake(cls_name)
        ts_values = _parse_ts_const_array(ts_source, f"{stem}_VALUES")
        assert ts_values == list(py_values), f"Value mismatch for {cls_name}"

        py_uris = getattr(tax, f"{stem}_URIS")
        ts_uris = _parse_ts_const_record(ts_source, f"{stem}_URIS")
        assert ts_uris == {k.value: v for k, v in py_uris.items()}, f"URI mismatch for {cls_name}"

    # Module totals sanity check
    assert sum(s.canonical for s in tax.ONTOLOGY_MODULE_STATS.values()) == (
        tax.ONTOLOGY_TERM_TOTALS.canonical
    )
    assert sum(s.proposed for s in tax.ONTOLOGY_MODULE_STATS.values()) == (
        tax.ONTOLOGY_TERM_TOTALS.proposed
    )
    assert tax.ONTOLOGY_TERM_TOTALS.total == len(tax.ONTOLOGY_TERM_META)


def test_synthetic_drift_detection_fails_check(tmp_path, capsys):
    codegen = _load_codegen()

    # Copy generated tree into tmp_path and confirm clean baseline first
    py_copy = tmp_path / codegen.PYTHON_REL_PATH
    ts_copy = tmp_path / codegen.TS_REL_PATH
    py_copy.parent.mkdir(parents=True, exist_ok=True)
    ts_copy.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(PYTHON_GEN, py_copy)
    shutil.copyfile(TS_GEN, ts_copy)

    assert codegen.main(["--check", "--output-dir", str(tmp_path)]) == 0
    capsys.readouterr()

    # Mutate Python generated file -> must exit 1
    py_copy.write_text(
        py_copy.read_text(encoding="utf-8") + "\n# synthetic drift\n", encoding="utf-8"
    )
    rc_py = codegen.main(["--check", "--output-dir", str(tmp_path)])
    err_py = capsys.readouterr().err
    assert rc_py == 1
    assert "synthetic drift" in err_py

    # Restore Python, mutate TypeScript -> must exit 1
    shutil.copyfile(PYTHON_GEN, py_copy)
    ts_copy.write_text(
        ts_copy.read_text(encoding="utf-8") + "\n// synthetic ts drift\n", encoding="utf-8"
    )
    rc_ts = codegen.main(["--check", "--output-dir", str(tmp_path)])
    err_ts = capsys.readouterr().err
    assert rc_ts == 1
    assert "synthetic ts drift" in err_ts

    # Missing file -> must exit 1
    ts_copy.unlink()
    rc_missing = codegen.main(["--check", "--output-dir", str(tmp_path)])
    err_missing = capsys.readouterr().err
    assert rc_missing == 1
    assert "MISSING:" in err_missing


def test_generated_files_under_bloat_limit():
    for path in (PYTHON_GEN, TS_GEN):
        size = path.stat().st_size
        assert 0 < size < MAX_GENERATED_BYTES, (
            f"{path.name} is {size} bytes (must be < {MAX_GENERATED_BYTES})"
        )


def test_python_taxonomy_is_stdlib_only():
    allowed = set(sys.stdlib_module_names) | {"mira_taxonomy"}
    for py_file in (PYTHON_GEN, TAXONOMY_DIR / "python" / "mira_taxonomy" / "__init__.py"):
        tree = ast.parse(py_file.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    top = alias.name.split(".")[0]
                    assert top in allowed, f"{py_file.name} imports non-stdlib module {top!r}"
            elif isinstance(node, ast.ImportFrom) and node.module:
                top = node.module.split(".")[0]
                assert top in allowed, f"{py_file.name} imports non-stdlib module {top!r}"
