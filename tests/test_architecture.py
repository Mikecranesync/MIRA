"""Architecture boundary tests — enforce module isolation contracts.

These tests verify that module boundaries are not violated by checking
import statements in source files. Replaces import-linter for monorepos
with non-standard Python package layouts.

Contracts:
  1. mira-bots cannot import from mira-crawler
  2. mira-crawler cannot import from mira-bots
  3. mira-mcp cannot import from mira-bots or mira-crawler
  4. No module imports from mira-core internal DB layer directly
"""

from __future__ import annotations

import ast
import importlib.util
import json
import os
import re
import subprocess
import sys
from pathlib import Path

# Match Python import lines: "import X" or "from X import Y"
_IMPORT_RE = re.compile(r"^\s*(?:from|import)\s+([\w.]+)", re.MULTILINE)

# Repo root
_ROOT = Path(__file__).resolve().parent.parent


def _collect_imports(module_dir: Path) -> list[tuple[Path, str]]:
    """Return [(file_path, imported_module), ...] for all .py files in a directory."""
    results = []
    for py_file in module_dir.rglob("*.py"):
        # Skip test files and __pycache__
        if "__pycache__" in str(py_file) or "/tests/" in str(py_file):
            continue
        text = py_file.read_text(errors="replace")
        for match in _IMPORT_RE.finditer(text):
            results.append((py_file.relative_to(_ROOT), match.group(1)))
    return results


def _assert_no_forbidden_imports(
    source_dir: str,
    forbidden_patterns: list[str],
    contract_name: str,
):
    """Assert that no file in source_dir imports from forbidden_patterns."""
    module_path = _ROOT / source_dir
    if not module_path.exists():
        return  # Module doesn't exist, nothing to check

    imports = _collect_imports(module_path)
    violations = []
    for file_path, imported in imports:
        for pattern in forbidden_patterns:
            if imported.startswith(pattern):
                violations.append(f"  {file_path}: imports '{imported}'")

    assert not violations, f"Architecture violation: {contract_name}\n" + "\n".join(violations)


# ---------------------------------------------------------------------------
# Contract 1: Bots cannot import from crawler
# ---------------------------------------------------------------------------


def test_bots_cannot_import_crawler():
    _assert_no_forbidden_imports(
        "mira-bots",
        ["mira_crawler", "crawler"],
        "Bots cannot import from crawler",
    )


# ---------------------------------------------------------------------------
# Contract 2: Crawler cannot import from bots
# ---------------------------------------------------------------------------


def test_crawler_cannot_import_bots():
    _assert_no_forbidden_imports(
        "mira-crawler",
        ["shared.engine", "shared.guardrails", "shared.inference", "shared.workers"],
        "Crawler cannot import from bots/shared",
    )


# ---------------------------------------------------------------------------
# Contract 3: MCP server cannot import from bots or crawler
# ---------------------------------------------------------------------------


def test_mcp_cannot_import_bots():
    _assert_no_forbidden_imports(
        "mira-mcp",
        ["shared.engine", "shared.guardrails", "shared.inference", "shared.workers"],
        "MCP cannot import from bots/shared",
    )


def test_mcp_cannot_import_crawler():
    _assert_no_forbidden_imports(
        "mira-mcp",
        ["mira_crawler", "crawler"],
        "MCP cannot import from crawler",
    )


# ---------------------------------------------------------------------------
# Contract 4: No module imports from mira-core internal DB layer
# ---------------------------------------------------------------------------


def test_bots_cannot_import_core_db():
    _assert_no_forbidden_imports(
        "mira-bots",
        ["db.neon", "mira_core.mira_ingest.db"],
        "Bots cannot import from mira-core DB internals",
    )


def test_mcp_cannot_import_core_db():
    _assert_no_forbidden_imports(
        "mira-mcp",
        ["db.neon", "mira_core.mira_ingest.db"],
        "MCP cannot import from mira-core DB internals",
    )


# ===========================================================================
# Contract 5: the ONE-PIPELINE law (FactoryLM/MIRA canonical ingest contract)
# ===========================================================================
#
#   Source → ingest_contract → ingest_batch → contextualization → MIRA
#
# Every factory data SOURCE (garage conveyor, MQTT devices, Sparkplug, Ignition,
# PLC feeds, customer factories) MUST enter through the ONE canonical contract.
# No transport/ingest module may create its OWN:
#   • tag-path normalizer        (the fail-closed allowlist match key)
#   • allowlist logic            (querying approved_tags itself)
#   • persistence path           (its own store / persist_batch)
#   • direct database write      (INSERT/UPDATE tag_events / live_signal_cache)
#   • rival ingest batch shape   (an inline {source_system, tags} dict)
#   • rival enforcement path     (its own ingest_batch / pipeline)
#
# The single allowed homes:
#   normalize_tag_path / build_tag_entry / build_ingest_batch → ingest_contract.py
#   ingest_batch / NeonTagStore.{load_allowlist,persist_batch} / store writes → tag_ingest.py
#
# Doctrine: .claude/rules/one-pipeline-ingest.md. This test is the enforcement.
# A SaaS-emit publisher pushing its own data to a broker (SimLab MqttPublisher)
# is a legitimate producer — emit is NOT forbidden; a rival LANDING path is.
# Plant/control writes are a separate concern (.claude/rules/fieldbus-readonly.md).

# The ingest "surface": production modules that are transports/inlets or could
# become one (Lane 3 lands in mira-relay/mqtt_ingest/). DEFAULT-DENY — every file
# here must conform unless explicitly allowlisted below, with a reason.
_INGEST_SURFACE_GLOBS = [
    "mira-relay/*.py",
    "mira-relay/**/*.py",  # future transports, e.g. mira-relay/mqtt_ingest/
    "simlab/publishers.py",
]

# The ONLY modules permitted to DEFINE the contract primitives. Each entry MUST
# carry a reason (acceptance criterion: legitimate modules allowlisted explicitly).
_ONE_PIPELINE_ALLOWLIST: dict[str, str] = {
    "mira-relay/ingest_contract.py": "THE canonical contract — the one allowed home for normalize_tag_path, "
    "build_tag_entry and build_ingest_batch (and the canonical {source_system, "
    "tags} shape they emit).",
    "mira-relay/tag_ingest.py": "THE canonical pipeline — defines ingest_batch (enforcement) + NeonTagStore "
    "(load_allowlist, persist_batch) and holds the ONLY writes to tag_events / "
    "live_signal_cache; re-exports the normalizer from ingest_contract.",
    "mira-relay/relay_server.py": "THE canonical HTTP route — authenticates and calls ingest_batch; mentions "
    "approved_tags only in its docstring.",
}

# Defining any of these (a FunctionDef / method) outside the canonical core is a
# rival primitive → forbidden.
_FORBIDDEN_DEFS = {
    "normalize_tag_path": "defines its own tag-path normalizer (import ingest_contract.normalize_tag_path)",
    "build_ingest_batch": "defines its own batch builder (import ingest_contract.build_ingest_batch)",
    "build_tag_entry": "defines its own tag-entry builder (import ingest_contract.build_tag_entry)",
    "ingest_batch": "defines its own ingest pipeline (call tag_ingest.ingest_batch)",
    "persist_batch": "defines its own persistence (use NeonTagStore via ingest_batch)",
    "load_allowlist": "defines its own allowlist (ingest_batch enforces approved_tags)",
}

# A write that lands the canonical stores directly (must go through ingest_batch).
_STORE_WRITE_RE = re.compile(
    r"\b(?:insert\s+into|update|delete\s+from|merge\s+into|truncate(?:\s+table)?)\s+"
    r'(?:"?public"?\s*\.\s*)?"?(?P<table>tag_events|live_signal_cache)\b"?',
    re.IGNORECASE,
)
# Querying the allowlist table directly (enforcement belongs to ingest_batch).
_ALLOWLIST_SQL_RE = re.compile(
    r"\b(from|into|join|update)\s+(public\.)?approved_tags\b", re.IGNORECASE
)


def _line_of(source: str, idx: int) -> int:
    return source[:idx].count("\n") + 1


def scan_ingest_module(rel_path: str, source: str) -> list[str]:
    """Return a list of ONE-PIPELINE violations in one module's source (empty = OK).

    Pure function — unit-tested directly against fixtures so the guard itself is
    proven to catch violations (not just trusted)."""
    violations: list[str] = []
    try:
        tree = ast.parse(source)
    except SyntaxError as exc:  # pragma: no cover - shouldn't happen on repo code
        return [f"{rel_path}: unparseable ({exc})"]

    for node in ast.walk(tree):
        if (
            isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
            and node.name in _FORBIDDEN_DEFS
        ):
            violations.append(f"{rel_path}:{node.lineno} {_FORBIDDEN_DEFS[node.name]}")
        # Rival batch shape: an inline {…"source_system"…"tags"…} dict literal.
        if isinstance(node, ast.Dict):
            keys = {
                k.value
                for k in node.keys
                if isinstance(k, ast.Constant) and isinstance(k.value, str)
            }
            if {"source_system", "tags"} <= keys:
                violations.append(
                    f"{rel_path}:{node.lineno} builds an ingest batch inline "
                    f"(use ingest_contract.build_ingest_batch)"
                )
        # Rival persistence: calling .persist_batch( anywhere but the pipeline.
        if isinstance(node, ast.Attribute) and node.attr == "persist_batch":
            violations.append(
                f"{rel_path}:{node.lineno} calls persist_batch directly "
                f"(only tag_ingest.ingest_batch may persist)"
            )

    for m in _STORE_WRITE_RE.finditer(source):
        violations.append(
            f"{rel_path}:{_line_of(source, m.start())} writes a canonical store directly "
            f"(route through ingest_batch / NeonTagStore)"
        )
    for m in _ALLOWLIST_SQL_RE.finditer(source):
        violations.append(
            f"{rel_path}:{_line_of(source, m.start())} queries approved_tags directly "
            f"(allowlist enforcement belongs to ingest_batch)"
        )
    return violations


def _ingest_surface_files() -> list[Path]:
    seen: set[Path] = set()
    for pattern in _INGEST_SURFACE_GLOBS:
        for p in _ROOT.glob(pattern):
            if not p.is_file() or p.suffix != ".py":
                continue
            parts = p.parts
            if "__pycache__" in parts or "tests" in parts or p.name.startswith("test_"):
                continue
            seen.add(p)
    return sorted(seen)


def test_ingest_surface_obeys_one_pipeline():
    """No transport/ingest module forks the canonical contract.

    Protects: Source → ingest_contract → ingest_batch → contextualization → MIRA.
    Doctrine + how to fix: .claude/rules/one-pipeline-ingest.md."""
    offenders: list[str] = []
    for path in _ingest_surface_files():
        rel = path.relative_to(_ROOT).as_posix()
        if rel in _ONE_PIPELINE_ALLOWLIST:
            continue
        offenders.extend(scan_ingest_module(rel, path.read_text(errors="replace")))
    assert not offenders, (
        "ONE-PIPELINE law violated — a transport forked the canonical ingest contract.\n"
        "Route through mira-relay/ingest_contract.py + ingest_batch instead. See "
        ".claude/rules/one-pipeline-ingest.md.\n\n" + "\n".join(offenders)
    )


def test_one_pipeline_allowlist_is_honest():
    """Every allowlisted file must exist and carry a non-trivial reason."""
    for rel, reason in _ONE_PIPELINE_ALLOWLIST.items():
        assert (_ROOT / rel).is_file(), f"allowlisted file missing: {rel}"
        assert len(reason) >= 30, f"allowlist entry needs a real reason: {rel}"


def test_live_signal_cache_writers_outside_relay_are_accounted_for():
    """Track direct cache writes outside the Python ingest surface."""
    paths = subprocess.run(
        [
            "git",
            "grep",
            "-zil",
            "-e",
            "live_signal_cache",
            "--",
            "*.py",
            "*.ts",
            "*.tsx",
            "*.js",
            "*.mjs",
            "*.cjs",
            "*.sql",
            "*.sh",
            ":(exclude,glob)**/tests/**",
            ":(exclude,glob)**/__tests__/**",
            ":(exclude,glob)**/test_*.py",
            ":(exclude,glob)**/*.test.*",
            ":(exclude,glob)**/*.spec.*",
        ],
        cwd=_ROOT,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.split("\0")
    noncanonical_writes: dict[str, int] = {}
    for rel_path in paths:
        if not rel_path or rel_path == "mira-relay/tag_ingest.py":
            continue
        source = (_ROOT / rel_path).read_text(encoding="utf-8", errors="replace")
        writes = sum(
            match["table"].lower() == "live_signal_cache"
            for match in _STORE_WRITE_RE.finditer(source)
        )
        if writes:
            noncanonical_writes[rel_path] = writes

    # Seam 14 in docs/discovery/integration-seams-register.md records this
    # existing demo-only bypass. Remove it here when the recorder is migrated.
    assert noncanonical_writes == {"mira-hub/src/lib/signal-recorder.ts": 2}, (
        f"Noncanonical live_signal_cache write sites changed: {noncanonical_writes}. "
        "Route new ingestion through mira-relay/tag_ingest.py."
    )


def test_one_pipeline_checker_catches_violations():
    """The guard must FAIL on obvious forks (so a green run means something)."""
    bad_cases = {
        "own normalizer": "def normalize_tag_path(raw):\n    return raw.lower()\n",
        "own pipeline": "def ingest_batch(payload, tenant, store):\n    return None\n",
        "own persistence": "class S:\n    def persist_batch(self, e, s):\n        return 0\n",
        "rival batch shape": "payload = {'source_system': 'mqtt', 'tags': []}\n",
        "direct store write": "cur.execute('INSERT INTO tag_events (x) VALUES (1)')\n",
        "quoted cache write": """cur.execute('UPDATE "public"."live_signal_cache" SET x=1')\n""",
        "direct cache deletion": "cur.execute('DELETE FROM live_signal_cache WHERE x=1')\n",
        "direct allowlist query": "cur.execute('SELECT 1 FROM approved_tags WHERE x=1')\n",
        "rival persist call": "store.persist_batch(events, state)\n",
    }
    for label, src in bad_cases.items():
        assert scan_ingest_module("bad.py", src), f"checker missed a violation: {label}"

    # A conforming transport (uses the canonical contract) is clean.
    good = (
        "from ingest_contract import build_ingest_batch, build_tag_entry\n"
        "from tag_ingest import ingest_batch\n"
        "query = 'SELECT * FROM live_signal_cache'\n"
        "def land(msgs, tenant, store):\n"
        "    tags = [build_tag_entry(m['p'], m['v']) for m in msgs]\n"
        "    return ingest_batch(build_ingest_batch('mqtt', tags), tenant, store)\n"
    )
    assert scan_ingest_module("good.py", good) == []


# ---------------------------------------------------------------------------
# Contract 6: KB write-sites never stamp the chunk ordinal into source_page
# ---------------------------------------------------------------------------
# knowledge_entries.source_page must hold the REAL document page (or NULL) —
# never the chunker's sequential chunk index. Legacy write-sites that did this
# mis-paginated ~73% of the corpus and made citations fabricate page numbers
# ("p. 47" meaning "chunk 47") — issue #2968, render guard PR #2967. The
# ordinal belongs in metadata.chunk_index (dedup key, migration 003 partial
# unique index). Model write-sites: mira-crawler/ingest/store.py and
# mira-hub/src/lib/node-knowledge-ingest.ts.

_KB_WRITE_SURFACE_GLOBS = [
    "mira-core/scripts/*.py",
    "mira-core/mira-ingest/db/*.py",
    "mira-crawler/ingest/*.py",
    "mira-bots/tools/*.py",
]


def scan_source_page_stamp(rel_path: str, source: str) -> list[str]:
    """Return violations where source_page is assigned a chunk-ordinal value.

    Pure function — unit-tested against fixtures below so the guard is proven
    to catch violations. Flags a dict literal or keyword argument that binds
    "source_page" to a name/attribute containing "chunk" (chunk_idx,
    chunk_index, self.chunk_index, ...)."""

    def _is_chunk_valued(node: ast.expr) -> bool:
        if isinstance(node, ast.Name):
            return "chunk" in node.id.lower()
        if isinstance(node, ast.Attribute):
            return "chunk" in node.attr.lower()
        return False

    violations: list[str] = []
    try:
        tree = ast.parse(source)
    except SyntaxError as exc:  # pragma: no cover - shouldn't happen on repo code
        return [f"{rel_path}: unparseable ({exc})"]

    for node in ast.walk(tree):
        if isinstance(node, ast.Dict):
            for key, value in zip(node.keys, node.values):
                if (
                    isinstance(key, ast.Constant)
                    and key.value == "source_page"
                    and _is_chunk_valued(value)
                ):
                    violations.append(
                        f"{rel_path}:{value.lineno} stamps a chunk ordinal into source_page "
                        f"(use the real page_num or None; ordinal goes in metadata.chunk_index)"
                    )
        elif isinstance(node, ast.Call):
            for kw in node.keywords:
                if kw.arg == "source_page" and _is_chunk_valued(kw.value):
                    violations.append(
                        f"{rel_path}:{kw.value.lineno} passes a chunk ordinal as source_page "
                        f"(use the real page_num or None; ordinal goes in metadata.chunk_index)"
                    )
    return violations


def _kb_write_surface_files() -> list[Path]:
    seen: set[Path] = set()
    for pattern in _KB_WRITE_SURFACE_GLOBS:
        for p in _ROOT.glob(pattern):
            if not p.is_file() or p.suffix != ".py":
                continue
            parts = p.parts
            if "__pycache__" in parts or "tests" in parts or p.name.startswith("test_"):
                continue
            seen.add(p)
    return sorted(seen)


def test_kb_writes_never_stamp_chunk_ordinal_as_source_page():
    """No KB ingest write-site stamps the chunk index into source_page (#2968)."""
    offenders: list[str] = []
    for path in _kb_write_surface_files():
        rel = path.relative_to(_ROOT).as_posix()
        offenders.extend(scan_source_page_stamp(rel, path.read_text(errors="replace")))
    assert not offenders, (
        "source_page must be the real document page (or None), never the chunk "
        "ordinal — see issue #2968 and Contract 6 in this file.\n\n" + "\n".join(offenders)
    )


def test_source_page_checker_catches_violations():
    """The Contract 6 guard must FAIL on the known bad shapes."""
    bad_cases = {
        "dict literal chunk_idx": 'row = {"source_page": chunk_idx}\n',
        "dict literal chunk_index": 'row = {"source_page": chunk_index}\n',
        "keyword arg": "insert(source_page=chunk_index)\n",
        "attribute value": 'row = {"source_page": self.chunk_index}\n',
    }
    for label, src in bad_cases.items():
        assert scan_source_page_stamp("bad.py", src), f"checker missed: {label}"

    good_cases = {
        "real page dict": 'row = {"source_page": chunk.get("page_num")}\n',
        "real page kwarg": "insert(source_page=page_num)\n",
        "null page": 'row = {"source_page": None}\n',
        "ordinal in metadata": 'meta = {"chunk_index": chunk_idx}\n',
    }
    for label, src in good_cases.items():
        assert scan_source_page_stamp("good.py", src) == [], f"false positive: {label}"


# ---------------------------------------------------------------------------
# Contract 7: no seed promotes knowledge_entries to verified=true on shape alone
# ---------------------------------------------------------------------------
# .claude/rules/oem-crawler-trusted.md, "The backfill selector is not a
# provenance test": source_type='equipment_manual' AND manufacturer<>'' is an
# output SHAPE shared by ManufacturerCrawler (curated, trusted), CSVCrawler
# (heuristic, untrusted), and tasks/ingest.py::ingest_url (untrusted). No
# column stored by insert_chunk records which writer produced a row, so a
# promotion keyed on that shape silently trusts untrusted content — the exact
# defect the 2026-07-29 audit found and pulled tools/seeds/backfill_oem_*.sql
# for (see SP1 commit 3b7cebdcb).
#
# FIX ROUND 1 (this comment documents the correction): the first version of
# this guard accepted ANY literal tenant_id anywhere in the statement as
# provable provenance, including one that appeared in the SET clause. The
# real pulled backfill (git show 0bde5f2e5:tools/seeds/backfill_oem_crawler_chunks.sql)
# does exactly that:
#     UPDATE knowledge_entries ke
#        SET tenant_id = '78917b56-...',   -- MOVES the row to the shared tenant
#            verified  = true
#      WHERE ke.tenant_id::text = 'e88bd0e8-...'   -- the row's OLD (garage) tenant
#        AND ke.source_type = 'equipment_manual'
#        AND ke.manufacturer <> '';
# The WHERE-clause tenant_id literal there identifies the tenant being moved
# FROM, not evidence about who wrote the row — the actual selector doing the
# work is the shape predicate (source_type/manufacturer). The old regex
# matched "tenant_id = '<uuid>'" wherever it appeared (including inside the
# SET clause, which isn't even a restriction) and let this straight through.
#
# The corrected rule distinguishes two genuinely different statement shapes:
#   - SAME-TENANT promotion (no `tenant_id` reassignment in SET): a literal
#     tenant_id in WHERE IS provable provenance — the row already lives in a
#     pinned trust-boundary tenant (tools/seeds/backfill_verified_corpus.sql:
#     `SET verified = true WHERE tenant_id = '<shared>'`). Accept source_url
#     OR a literal tenant_id in WHERE.
#   - CROSS-TENANT promotion (SET reassigns `tenant_id`): the statement moves
#     rows across the trust boundary AND trusts them in the same step. A
#     tenant_id literal in WHERE only ever describes the SOURCE tenant (the
#     untrusted side) — it can never justify the move. Only a source_url
#     restriction (the row's individually re-fetchable origin) is accepted.
# source_type / manufacturer, alone or together, are NEVER accepted in either
# shape — that is precisely the shape-only pattern the rule forbids.

_SEEDS_DIR = "tools/seeds"

# One UPDATE ... knowledge_entries ... ; statement, across lines.
_UPDATE_KE_STMT_RE = re.compile(
    r"UPDATE\s+(?:public\.)?knowledge_entries\b.*?;", re.IGNORECASE | re.DOTALL
)
# The statement promotes rows to verified = true (the SET clause, not a WHERE
# comparison like "verified IS DISTINCT FROM true", which this regex does not
# match because it requires the literal "= true"/"=true" shape).
_SETS_VERIFIED_TRUE_RE = re.compile(r"\bverified\s*=\s*true\b", re.IGNORECASE)
# The SET clause reassigns tenant_id — i.e. this statement moves rows across
# a tenant boundary, not merely promotes rows already inside one. Matched
# against the pre-WHERE portion of the statement only (see scan below) so a
# tenant_id literal that happens to live in a subquery's WHERE can't be
# mistaken for a SET-clause assignment.
_SET_TENANT_ID_RE = re.compile(r"\bSET\b.*?\btenant_id\s*=", re.IGNORECASE | re.DOTALL)
# Accepted provenance predicate #1 (either shape): a source_url host/domain
# restriction — the row's origin URL is directly checkable.
_SOURCE_URL_RESTRICTION_RE = re.compile(r"\bsource_url\s*(?:like|ilike|~|~\*|=)\s*'", re.IGNORECASE)
# Accepted provenance predicate #2 (SAME-TENANT shape only): tenant_id pinned
# to a literal UUID in the WHERE clause. Optional ::type cast tolerated
# (e.g. "tenant_id::text = '...'", "tenant_id = '...'::uuid") since both
# forms appear in real seeds.
_TENANT_ID_LITERAL_RE = re.compile(
    r"\btenant_id\s*(?:::\w+)?\s*=\s*'[0-9a-fA-F-]{36}'", re.IGNORECASE
)


def scan_verified_promotion(rel_path: str, source: str) -> list[str]:
    """Return violations where a seed promotes knowledge_entries rows to
    verified=true without a provable-provenance predicate in the same
    statement.

    Pure function — unit-tested directly against fixtures below (including
    the REAL historical defect, recovered from git) so the guard is proven
    to catch a shape-only promotion, not just trusted. Text/regex scan, not
    a SQL parser: matches literal UPDATE...; statement bodies only
    (INSERT ... VALUES (..., true, ...) seeding rows one at a time is NOT in
    scope — the doctrine's "shape alone" defect is specifically a bulk
    backfill selector, which is always an UPDATE).

    A statement is split at its first top-level WHERE into `set_part` (used
    only to detect a cross-tenant SET tenant_id = ...) and `where_part` (used
    to look for the accepted provenance predicates). See the Contract 7
    comment block above for why a WHERE-clause tenant_id literal is valid
    provenance for a same-tenant promotion but NOT for a cross-tenant one."""
    violations: list[str] = []
    for m in _UPDATE_KE_STMT_RE.finditer(source):
        stmt = m.group(0)
        if not _SETS_VERIFIED_TRUE_RE.search(stmt):
            continue

        parts = re.split(r"\bWHERE\b", stmt, maxsplit=1, flags=re.IGNORECASE)
        set_part, where_part = parts[0], (parts[1] if len(parts) > 1 else "")

        cross_tenant = bool(_SET_TENANT_ID_RE.search(set_part))
        has_source_url = bool(_SOURCE_URL_RESTRICTION_RE.search(where_part))
        has_tenant_literal = bool(_TENANT_ID_LITERAL_RE.search(where_part))

        if cross_tenant:
            # Moves rows across the trust boundary AND trusts them in the
            # same step — only an individually re-fetchable source_url
            # counts. A WHERE tenant_id literal here names the untrusted
            # SOURCE tenant, never provenance for the promotion.
            ok = has_source_url
            reason = (
                "reassigns tenant_id (crosses a tenant boundary) while also "
                "setting verified=true, but has no source_url restriction — "
                "a WHERE tenant_id literal only identifies the untrusted "
                "source tenant here, it is not provenance for the move"
            )
        else:
            # Promotes rows already inside a pinned tenant — the tenant
            # literal genuinely is stored provenance.
            ok = has_source_url or has_tenant_literal
            reason = (
                "has no source_url or literal tenant_id restriction — shape "
                "predicates (source_type/manufacturer) alone are not "
                "provable provenance"
            )

        if ok:
            continue
        line = _line_of(source, m.start())
        violations.append(
            f"{rel_path}:{line} promotes knowledge_entries rows to "
            f"verified=true but {reason}. See .claude/rules/oem-crawler-trusted.md."
        )
    return violations


def _seed_sql_files() -> list[Path]:
    seeds_dir = _ROOT / _SEEDS_DIR
    if not seeds_dir.exists():
        return []
    return sorted(p for p in seeds_dir.rglob("*.sql") if p.is_file())


def test_seeds_never_promote_verified_on_shape_alone():
    """No tools/seeds/*.sql UPDATE promotes verified=true on shape alone.

    Doctrine: .claude/rules/oem-crawler-trusted.md. Currently zero offenders —
    the shape-only backfill was pulled in this branch (3b7cebdcb); the one
    remaining UPDATE...verified=true seed (backfill_verified_corpus.sql) is
    restricted by a literal tenant_id, which this repo's write path treats as
    a trust boundary, not by source_type/manufacturer shape."""
    offenders: list[str] = []
    for path in _seed_sql_files():
        rel = path.relative_to(_ROOT).as_posix()
        offenders.extend(scan_verified_promotion(rel, path.read_text(errors="replace")))
    assert not offenders, (
        "A seed promotes knowledge_entries to verified=true on shape alone — "
        "this is the exact defect .claude/rules/oem-crawler-trusted.md exists "
        "to prevent. Restrict the UPDATE by source_url or a literal tenant_id, "
        "or don't ship the backfill (re-acquire through the trusted crawler "
        "instead).\n\n" + "\n".join(offenders)
    )


# The REAL pulled backfill's UPDATE statement, verbatim, recovered via:
#   git show 0bde5f2e5:tools/seeds/backfill_oem_crawler_chunks.sql
# This is the actual historical defect .claude/rules/oem-crawler-trusted.md
# describes: it reassigns tenant_id (moves rows from the garage tenant into
# the shared OEM tenant) AND sets verified=true, selecting purely on shape
# (source_type/manufacturer) plus the SOURCE tenant's own id — never on
# anything that identifies who actually wrote the row. Fix-round-1 exists
# because the first version of scan_verified_promotion passed this exact
# statement (it matched the SET clause's destination tenant_id literal as if
# it were a WHERE-clause restriction).
_REAL_PULLED_BACKFILL_STMT = """\
UPDATE knowledge_entries ke
   SET tenant_id = '78917b56-f85f-43bb-9a08-1bb98a6cd6c3',   -- MIRA_SHARED_TENANT_ID
       verified  = true,
       metadata  = ke.metadata || jsonb_build_object(
                     'backfilled_from', 'e88bd0e8-8a84-4e30-9803-c0dc6efb07fe',
                     'backfilled_at', now()::text)
 WHERE ke.tenant_id::text = 'e88bd0e8-8a84-4e30-9803-c0dc6efb07fe'  -- garage MIRA_TENANT_ID
   AND ke.metadata->>'source' = 'mira_crawler'
   AND ke.source_type = 'equipment_manual'
   AND ke.manufacturer <> ''
   AND NOT EXISTS (
     SELECT 1 FROM knowledge_entries dup
      WHERE dup.tenant_id::text = '78917b56-f85f-43bb-9a08-1bb98a6cd6c3'
        AND dup.source_url = ke.source_url
        AND (dup.metadata->>'chunk_index')::int = (ke.metadata->>'chunk_index')::int
   );
"""


def test_verified_promotion_checker_catches_violations():
    """The Contract 7 guard must FAIL on the known bad shapes — most
    importantly the REAL historical defect, verbatim — and PASS on
    provenance-restricted promotions of both shapes (same-tenant and
    cross-tenant-with-source_url)."""
    bad_cases = {
        "the REAL pulled backfill, verbatim (0bde5f2e5, cross-tenant + shape-only)": _REAL_PULLED_BACKFILL_STMT,
        "source_type + manufacturer shape, no tenant reassignment": (
            "UPDATE knowledge_entries\n"
            "   SET verified = true\n"
            " WHERE source_type = 'equipment_manual'\n"
            "   AND manufacturer <> '';\n"
        ),
        "manufacturer alone": (
            "UPDATE knowledge_entries SET verified = true "
            "WHERE manufacturer = 'AutomationDirect';\n"
        ),
        "no predicate at all": "UPDATE knowledge_entries SET verified = true;\n",
        "cross-tenant move with a tenant_id literal but no source_url "
        "(the exact fix-round-1 gap)": (
            "UPDATE knowledge_entries ke\n"
            "   SET tenant_id = '78917b56-f85f-43bb-9a08-1bb98a6cd6c3',\n"
            "       verified  = true\n"
            " WHERE ke.tenant_id::text = 'e88bd0e8-8a84-4e30-9803-c0dc6efb07fe';\n"
        ),
    }
    for label, sql in bad_cases.items():
        assert scan_verified_promotion("bad.sql", sql), f"checker missed a violation: {label}"

    good_cases = {
        "host-restricted promotion, no tenant reassignment": (
            "UPDATE knowledge_entries\n"
            "   SET verified = true\n"
            " WHERE source_url LIKE 'https://www.automationdirect.com/%';\n"
        ),
        # tools/seeds/backfill_verified_corpus.sql's real shape: promotes rows
        # ALREADY inside the shared tenant, no SET tenant_id reassignment.
        "literal tenant_id restriction, same-tenant (backfill_verified_corpus.sql shape)": (
            "UPDATE knowledge_entries\n"
            "   SET verified = true\n"
            " WHERE tenant_id = '78917b56-f85f-43bb-9a08-1bb98a6cd6c3'::uuid\n"
            "   AND verified IS DISTINCT FROM true;\n"
        ),
        "cross-tenant move WITH a source_url restriction": (
            "UPDATE knowledge_entries ke\n"
            "   SET tenant_id = '78917b56-f85f-43bb-9a08-1bb98a6cd6c3',\n"
            "       verified  = true\n"
            " WHERE ke.source_url LIKE 'https://www.automationdirect.com/%';\n"
        ),
        "no verified promotion at all": (
            "UPDATE knowledge_entries SET is_private = true WHERE tenant_id = 'x';\n"
        ),
    }
    for label, sql in good_cases.items():
        assert scan_verified_promotion("good.sql", sql) == [], f"false positive: {label}"


# ---------------------------------------------------------------------------
# Contract 10: no test bare-imports a top-level module name that two different
# tools/ directories both provide
# ---------------------------------------------------------------------------
# Python caches modules by top-level NAME in sys.modules, not by path. When two
# directories that tests push onto sys.path each contain a `runner.py`, the
# FIRST import of the bare name `runner` wins for the whole process and every
# later `import runner` silently gets the other file.
#
# That is not hypothetical — it broke `main`. #3074 added
# tools/routing_gauntlet/runner.py alongside the pre-existing
# tools/internet_print_test/runner.py. tests/test_routing_gauntlet.py imported
# its runner at COLLECTION time; tests/printsense/test_grader_gate.py imported
# at RUN time (inside a helper), and pytest finishes all collection before
# running anything — so the gauntlet always won and the printsense tests got a
# module with no TESTS_ROOT:
#
#   AttributeError: <module 'runner' from '.../tools/routing_gauntlet/runner.py'>
#                   has no attribute 'TESTS_ROOT'
#
# Bisected: 2666656b green -> 412a3464 (#3074) red, and every `main` run after.
# It was invisible to every BLOCKING check because `test-unit` runs
# `pytest tests/printsense/ -v` in ISOLATION, where the collision cannot happen;
# only the `test-eval-offline` sweep collects both files in one process, and
# that job is deliberately not in ci-gate. Isolation is exactly what hid it,
# so adding those suites to test-unit would NOT have caught this — a
# cross-file contract is the only thing that can. Contract 10 lives in
# architecture-check, which IS gated.
#
# Remedy when this fires: load the module by explicit path under a unique name
# (importlib.util.spec_from_file_location) instead of bare-importing the
# ambiguous one. Both call sites do this now. Keep the sys.path.insert — the
# tool's own modules still bare-import their siblings through it.
#
# SCOPE — deliberately narrowed to the tools/ family, and this was measured,
# not assumed. tests/** contains ~60 distinct sys.path.insert expressions, many
# built from local variables (relay_dir, bots_path, p, lead) that no static
# checker can resolve, covering mira-bots, mira-bots/shared, mira-mcp,
# mira-sidecar, mira-pipeline, mira-crawler, the repo root, ignition/ and plc/.
# A contract over all of that would be both unresolvable and noisy. Over the
# tools/-family dirs tests actually insert, exactly ONE name out of 85 is
# ambiguous — `runner`, i.e. the bug. So the narrow scope costs no real
# coverage and needs no allowlist. If a future collision lands outside tools/,
# widen this deliberately rather than by accident.

_AMBIGUITY_ROOTS = ("tools", "scripts")

# A pathlib chain rooted at a tools/-family segment: "tools" / "routing_gauntlet".
# Segments are [A-Za-z0-9_-] (same class as the literal form below) so a chain
# that ends in a FILE — `REPO / "tools" / "hooks" / "rm_guard.py"` — degrades to
# its containing directory (tools/hooks) instead of contributing a bogus
# "tools/hooks/rm_guard.py" entry. A permissive [^"/]+ here was the actual leak:
# it let ~15 file paths through even after the literal form was tightened.
_PATH_CHAIN_RE = re.compile(r'"(?:tools|scripts)"(?:\s*/\s*"[A-Za-z0-9_-]+")*')
# The same directory written as one literal: "tools/qa/security".
#   - Requires the slash: a bare "tools" is a one-segment CHAIN matched above, so
#     an optional slash would emit a spurious `tools` beside every chain.
#   - Segments are [A-Za-z0-9_-] only, so this matches DIRECTORIES and not the
#     many file paths and prose fragments that also start with "tools/" in this
#     tree ("tools/seeds/*.sql", "tools/hooks/rm_guard.py", "tools/…​ not found").
#     Those all carry a dot or a space. Without this, ~30 non-directories entered
#     the provider map; they were filtered later by is_dir(), but a *directory*
#     reached only through a file path (tools/lead-hunter via
#     "tools/lead-hunter/hunt.py") did not, and could manufacture a false
#     ambiguity against a dir no test ever puts on sys.path.
_PATH_LITERAL_RE = re.compile(r'"(?:tools|scripts)(?:/[A-Za-z0-9_-]+)+"')
_QUOTED_RE = re.compile(r'"([^"]+)"')


def referenced_tool_dirs(test_sources: list[tuple[str, str]]) -> set[str]:
    """Repo-relative tools/-family dirs that any test names as a path.

    Scans the WHOLE file, not just `sys.path.insert(...)` calls. Binding the
    scan to the insert call was refuted immediately: the fix for this very bug
    hoists the directory into a variable --

        _GAUNTLET_DIR = REPO / "tools" / "routing_gauntlet"
        sys.path.insert(0, str(_GAUNTLET_DIR))

    -- so the insert carries no literal and the dir vanished from discovery,
    silently un-guarding the exact collision this contract exists for. Matching
    the path literal wherever it appears is the fix.

    Over-matching is the correct bias, same as Contract 8's `_job_runs_tests`:
    a merely-mentioned dir only adds its module names to the provider map, and
    a violation still requires a test to actually bare-import a colliding name.
    A false negative silently un-guards a real collision.

    Pure: takes [(path, text), ...] so the self-test can drive it with fixtures.
    """
    found: set[str] = set()
    for _path, text in test_sources:
        for chain in _PATH_CHAIN_RE.findall(text):
            found.add("/".join(_QUOTED_RE.findall(chain)))
        for literal in _PATH_LITERAL_RE.findall(text):
            found.add(literal.strip('"').strip("/"))
    return {d for d in found if d.split("/")[0] in _AMBIGUITY_ROOTS}


def ambiguous_module_names(dir_to_modules: dict[str, set[str]]) -> dict[str, set[str]]:
    """{top-level module name -> providing dirs} for names provided by >1 dir.

    Dunders are excluded: `__init__` / `__main__` exist in most of these dirs but
    are never reachable as a bare top-level import, so counting them would put a
    permanent false entry in the failure message with no violation behind it.
    """
    providers: dict[str, set[str]] = {}
    for directory, names in dir_to_modules.items():
        for name in names:
            if name.startswith("__"):
                continue
            providers.setdefault(name, set()).add(directory)
    return {n: d for n, d in providers.items() if len(d) > 1}


def scan_bare_ambiguous_imports(path: str, text: str, ambiguous: set[str]) -> list[str]:
    """Violations where `path` bare-imports one of the `ambiguous` names."""
    if not ambiguous:
        return []
    offenders = []
    for match in _IMPORT_RE.finditer(text):
        imported = match.group(1)
        # Only a bare top-level name collides; `tools.x.runner` resolves by path.
        if "." in imported:
            continue
        if imported in ambiguous:
            line = text[: match.start()].count("\n") + 1
            offenders.append(f"{path}:{line}: bare `{imported}` import")
    return offenders


def _test_sources() -> list[tuple[str, str]]:
    tests_dir = _ROOT / "tests"
    out = []
    for py_file in sorted(tests_dir.rglob("*.py")):
        if "__pycache__" in str(py_file):
            continue
        out.append((str(py_file.relative_to(_ROOT)), py_file.read_text(errors="replace")))
    return out


def test_no_test_bare_imports_an_ambiguous_tool_module():
    """Contract 10: a name two tools/ dirs both provide must not be bare-imported."""
    sources = _test_sources()

    # Vacuity guard — a broken regex must fail loudly, not pass over nothing.
    assert len(sources) > 100, f"only found {len(sources)} test files; discovery is broken"
    tool_dirs = referenced_tool_dirs(sources)
    assert "tools/internet_print_test" in tool_dirs and "tools/routing_gauntlet" in tool_dirs, (
        f"tools/ path discovery failed to find the two known dirs; found: {sorted(tool_dirs)}"
    )

    dir_to_modules = {
        d: {p.stem for p in (_ROOT / d).glob("*.py")}
        for d in sorted(tool_dirs)
        if (_ROOT / d).is_dir()
    }
    assert sum(len(v) for v in dir_to_modules.values()) > 20, "module discovery is broken"

    ambiguous = ambiguous_module_names(dir_to_modules)
    offenders = []
    for path, text in sources:
        offenders.extend(scan_bare_ambiguous_imports(path, text, set(ambiguous)))

    assert not offenders, (
        "A test bare-imports a module name that two tools/ directories both provide.\n"
        "Python caches by NAME, so whichever file is imported first wins sys.modules\n"
        "for the whole process and the other test silently gets the wrong module.\n"
        "Fix: load it by explicit path under a unique name --\n"
        "    spec = importlib.util.spec_from_file_location('my_unique_name', DIR / 'runner.py')\n"
        "    mod = importlib.util.module_from_spec(spec); sys.modules['my_unique_name'] = mod\n"
        "    spec.loader.exec_module(mod)\n"
        "Keep the sys.path.insert -- the tool's own modules bare-import their siblings.\n\n"
        "Ambiguous names: "
        + "; ".join(f"{n} -> {sorted(d)}" for n, d in sorted(ambiguous.items()))
        + "\n\nOffenders:\n"
        + "\n".join(offenders)
    )


def test_ambiguous_tool_import_checker_catches_violations():
    """The Contract 10 guard must FAIL on the known bad shapes and pass on the good ones."""
    # Discovery finds a tools/ dir from the shapes actually used in this repo.
    assert referenced_tool_dirs(
        [("t.py", 'sys.path.insert(0, str(REPO / "tools" / "routing_gauntlet"))')]
    ) == {"tools/routing_gauntlet"}
    assert referenced_tool_dirs(
        [("t.py", 'sys.path.insert(0, str(P / "tools" / "qa" / "security"))')]
    ) == {"tools/qa/security"}
    # The dir written as one literal (not a pathlib chain).
    assert referenced_tool_dirs([("t.py", 'P = "tools/qa/security"')]) == {"tools/qa/security"}
    # A dir hoisted into a variable is still found — binding discovery to the
    # sys.path.insert call missed exactly this and un-guarded the real bug.
    assert referenced_tool_dirs(
        [("t.py", '_D = REPO / "tools" / "routing_gauntlet"\nsys.path.insert(0, str(_D))')]
    ) == {"tools/routing_gauntlet"}
    # Non-tools dirs are out of scope; fully variable-built paths are skipped.
    assert referenced_tool_dirs([("t.py", 'sys.path.insert(0, "mira-bots")')]) == set()
    assert referenced_tool_dirs([("t.py", "sys.path.insert(0, str(SCRIPTS))")]) == set()
    # File paths and prose that merely start with "tools/" are NOT directories.
    assert referenced_tool_dirs([("t.py", 'X = "tools/hooks/rm_guard.py"')]) == set()
    assert referenced_tool_dirs([("t.py", 'M = "tools/seeds/a.sql is stale — "')]) == set()
    assert referenced_tool_dirs([("t.py", 'M = "tools/ path discovery failed"')]) == set()
    # A CHAIN ending in a file degrades to its containing directory.
    assert referenced_tool_dirs([("t.py", 'P = REPO / "tools" / "hooks" / "rm_guard.py"')]) == {
        "tools/hooks"
    }

    # The real collision: two dirs, one shared name.
    ambiguous = ambiguous_module_names(
        {
            "tools/internet_print_test": {"runner", "submit", "mailer", "safety"},
            "tools/routing_gauntlet": {"runner", "corpus"},
        }
    )
    assert set(ambiguous) == {"runner"}, ambiguous
    # Dunders are shared by most tool dirs but are never bare-importable.
    assert (
        ambiguous_module_names(
            {"tools/a": {"__init__", "__main__"}, "tools/b": {"__init__", "__main__"}}
        )
        == {}
    )

    bad_cases = {
        "module-level bare import (test_routing_gauntlet's old shape)": "from runner import ADVERSARIAL_VOTES, apply_arbitration\n",
        "indented lazy bare import (test_grader_gate's old shape)": "def helper():\n    import runner\n",
        "aliased bare import": "import runner as r\n",
    }
    for label, src in bad_cases.items():
        assert scan_bare_ambiguous_imports("bad.py", src, set(ambiguous)), (
            f"checker missed a violation: {label}"
        )

    good_cases = {
        "unambiguous sibling stays bare (runner.run_one reaches the same object)": "import submit as submitmod\n",
        "dotted package path resolves without the bare name": "from tools.routing_gauntlet.runner import run_tier1\n",
        "explicit path load under a unique name": "spec = importlib.util.spec_from_file_location('print_test_runner', D / 'runner.py')\n",
        "a name that merely CONTAINS an ambiguous one": "import runner_utils\n",
    }
    for label, src in good_cases.items():
        assert scan_bare_ambiguous_imports("good.py", src, set(ambiguous)) == [], (
            f"false positive: {label}"
        )


# ---------------------------------------------------------------------------
# Contract 11: ONE asset-tag grammar — every regex copy byte-matches TAG-001
# ---------------------------------------------------------------------------
# The tag grammar is a cross-surface contract (docs/contracts/asset-tag-grammar
# .json, CU-P1 / drift finding D-5): a tag that parses on one surface but not
# another 404s the QR->asset product spine. The vitest suites lock *behavior*
# over the golden corpus, but (a) mobile's regex literal is pinned by nothing
# (a widened quantifier no corpus case distinguishes passes both suites), and
# (b) the third copy — mira-core/mira-ingest/asset_tag.py, the actual
# filesystem-traversal defense — is outside both suites entirely. This contract
# byte-locks every copy to the contract JSON, checks the corpus is
# self-consistent, and fails if the vitest suites or their CI path filters are
# unwired (vitest cannot fence its own deletion). Convergence unit CU-06.

_TAG_CONTRACT_PATH = "docs/contracts/asset-tag-grammar.json"

# rel path -> regex that captures the grammar literal in that file.
_TAG_REGEX_SITES: dict[str, str] = {
    "mira-hub/src/lib/asset-tag.ts": r"ASSET_TAG_REGEX\s*=\s*/(.*?)/;",
    "mira-mobile/src/lib/tags.ts": r"ASSET_TAG_REGEX\s*=\s*/(.*?)/;",
    "mira-core/mira-ingest/asset_tag.py": r'ASSET_TAG_RE\s*=\s*re\.compile\(r"(.*?)"\)',
}

# The behavior-lock suites CU-P1 wired; deleting/unwiring any of them must fail.
_TAG_SUITE_FILES = [
    "mira-hub/src/lib/__tests__/asset-tag-grammar-contract.test.ts",
    "mira-mobile/src/lib/__tests__/tag-grammar-contract.test.ts",
    "mira-mobile/src/lib/__tests__/tag-grammar-shadow.test.ts",
]


def extract_tag_regex(source: str, extractor: str) -> str | None:
    """Return the grammar literal found by `extractor`, or None if absent.

    Pure function — unit-tested against fixtures below so the guard is proven
    to catch a desynced or missing literal."""
    m = re.search(extractor, source)
    return m.group(1) if m else None


def _tag_contract() -> dict:
    return json.loads((_ROOT / _TAG_CONTRACT_PATH).read_text(encoding="utf-8"))


def test_tag_grammar_regex_locked_across_surfaces():
    """Every ASSET_TAG regex copy byte-matches the contract's canonical_regex."""
    canonical = _tag_contract()["canonical_regex"]
    offenders: list[str] = []
    for rel, extractor in _TAG_REGEX_SITES.items():
        path = _ROOT / rel
        if not path.is_file():
            offenders.append(
                f"{rel}: file missing — grammar site moved without updating Contract 11"
            )
            continue
        literal = extract_tag_regex(path.read_text(encoding="utf-8", errors="replace"), extractor)
        if literal is None:
            offenders.append(f"{rel}: grammar literal not found — extractor or file drifted")
        elif literal != canonical:
            offenders.append(f"{rel}: regex {literal!r} != contract {canonical!r}")
    assert not offenders, (
        "The asset-tag grammar is ONE contract (docs/contracts/asset-tag-grammar.json, "
        "TAG-001). Change the contract JSON and every consumer in the same PR — see "
        "units/CU-P1.md.\n\n" + "\n".join(offenders)
    )


def test_tag_grammar_corpus_selfconsistent():
    """The golden corpus itself cannot silently rot (Contract 11)."""
    data = _tag_contract()
    canonical = re.compile(data["canonical_regex"])  # must compile
    cases = data["cases"]
    assert cases, "corpus has no cases"
    names = [c["name"] for c in cases]
    assert len(names) == len(set(names)), "duplicate case names in the corpus"
    for case in cases:
        assert "input" in case and "expect" in case, (
            f"case {case.get('name')!r} missing input/expect"
        )
        for key in ("expect", "mobile_expect"):
            value = case.get(key)
            if value is not None:
                assert canonical.match(value), (
                    f"case {case['name']!r}: {key}={value!r} does not satisfy the canonical "
                    "grammar — the corpus asserts an output the grammar rejects"
                )


def test_tag_grammar_suites_still_wired():
    """The vitest suites and their CI path filters cannot be silently unwired."""
    offenders: list[str] = []
    for rel in _TAG_SUITE_FILES:
        path = _ROOT / rel
        if not path.is_file():
            offenders.append(f"{rel}: suite file deleted")
        elif "asset-tag-grammar" not in path.read_text(encoding="utf-8", errors="replace"):
            offenders.append(f"{rel}: no longer imports the contract corpus")
    ci = (_ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8", errors="replace")
    if ci.count(_TAG_CONTRACT_PATH) < 2:
        offenders.append(
            "ci.yml: the corpus path must appear in BOTH the hub and mobile path filters "
            f"(found {ci.count(_TAG_CONTRACT_PATH)} occurrence(s))"
        )
    for watched in ("mira-hub/src/lib/asset-tag.ts", "mira-hub/src/lib/scan-target.ts"):
        if watched not in ci:
            offenders.append(f"ci.yml: mobile filter no longer watches {watched}")
    assert not offenders, (
        "TAG-001 enforcement got unwired — a PR editing one grammar surface would no "
        "longer re-run the cross-surface suites.\n\n" + "\n".join(offenders)
    )


def test_tag_regex_extractor_catches_desync():
    """The Contract 11 extractor must see a changed or missing literal."""
    ts = "export const ASSET_TAG_REGEX = /^[A-Za-z0-9_-]{1,64}$/;\n"
    assert (
        extract_tag_regex(ts, _TAG_REGEX_SITES["mira-hub/src/lib/asset-tag.ts"])
        == "^[A-Za-z0-9_-]{1,64}$"
    )
    widened = "const ASSET_TAG_REGEX = /^[A-Za-z0-9._-]{1,128}$/;\n"
    assert (
        extract_tag_regex(widened, _TAG_REGEX_SITES["mira-mobile/src/lib/tags.ts"])
        == "^[A-Za-z0-9._-]{1,128}$"
    )
    py = 'ASSET_TAG_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")\n'
    assert (
        extract_tag_regex(py, _TAG_REGEX_SITES["mira-core/mira-ingest/asset_tag.py"])
        == "^[A-Za-z0-9_-]{1,64}$"
    )
    assert (
        extract_tag_regex("const OTHER = 1;\n", _TAG_REGEX_SITES["mira-mobile/src/lib/tags.ts"])
        is None
    )


# ---------------------------------------------------------------------------
# Contract 12: docs/architecture/container-map.md matches the compose files
# ---------------------------------------------------------------------------
# Drift finding D-2 (CU-02): the hand-kept container map rotted (phantom
# mira-docling, wrong mira-mcp ports) and agents planned against it. CU-02 made
# the map GENERATED (tools/gen_container_map.py, doctrine section 11 — prefer
# machine-validated facts); this contract is the permanent re-drift fence CU-06
# wires into CI: any compose change that is not re-rendered into
# docs/architecture/container-map.md fails here. Runs the script's --check mode
# via subprocess (sys.executable, the repo's established cross-platform shape —
# see tests/test_machine_print_pack.py).

_GEN_CONTAINER_MAP = "tools/gen_container_map.py"
_CONTAINER_MAP_MD = "docs/architecture/container-map.md"


def test_container_map_matches_compose():
    """docs/architecture/container-map.md's generated Container Map matches regeneration."""
    result = subprocess.run(
        [sys.executable, str(_ROOT / _GEN_CONTAINER_MAP), "--check"],
        capture_output=True,
        encoding="utf-8",
        errors="replace",  # the child's stderr may be cp1252 on Windows (em-dash in WARN)
        cwd=str(_ROOT),
    )
    assert result.returncode == 0, (
        f"{_CONTAINER_MAP_MD} disagrees with the compose files. "
        "Regenerate it (never hand-edit): python3 tools/gen_container_map.py --write\n\n"
        f"stdout: {result.stdout}\nstderr: {result.stderr}"
    )


def _load_gen_container_map():
    spec = importlib.util.spec_from_file_location(
        "gen_container_map_contract12", _ROOT / _GEN_CONTAINER_MAP
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_container_map_checker_catches_drift():
    """The Contract 12 comparison must FAIL on a mutated map (red-first proof)."""
    mod = _load_gen_container_map()
    text = (_ROOT / _CONTAINER_MAP_MD).read_text(encoding="utf-8")
    section = mod.generate_section()
    parts = mod._split_container_map(text)
    assert parts is not None, f"{_CONTAINER_MAP_MD} lost its Container Map section/markers"
    _, current, _ = parts
    # The committed section matches regeneration (same equality --check uses)...
    assert current.strip("\n") == section.strip("\n")
    # ...and a single-token mutation is caught by that same equality.
    corrupted = current.replace("core-net", "bork-net", 1)
    assert corrupted != current, "fixture mutation was a no-op"
    assert corrupted.strip("\n") != section.strip("\n")
    # Malformed inputs are refused, not corrupted:
    assert mod._split_container_map("no map heading here") is None
    assert mod._split_container_map(mod.END_MARK + "\nx\n" + mod.BEGIN_MARK) is None


# ---------------------------------------------------------------------------
# Contract 13: no writer INSERTs into knowledge_entries without is_private
# ---------------------------------------------------------------------------
# knowledge_entries is a HYBRID corpus (.claude/rules/knowledge-entries-tenant-
# scoping.md): shared OEM rows are is_private=false, per-tenant uploads MUST be
# is_private=true. A writer that omits the column silently relies on the
# default (false) — the exact shape that leaked tenant uploads (#1833, #1903).
# This fence is default-deny for NEW writers: every INSERT INTO
# knowledge_entries must state is_private (either value — the OEM/tenant choice
# is the writer's, per the rule) or be allowlisted here with a reason.
# NOTE: the BACKLOG.md CU-06 bullet says "ast-grep rule"; this lives here
# instead because .ast-grep-rules/ is not executed by any CI job today
# (code-review.yml greps with rg; sgconfig's testDir does not exist) — a fence
# that doesn't run is not a fence. Recorded in units/CU-06.md.
# The known writers' semantics (insert_chunk hardcoding false = I-1, learning_
# ingester visibility, etc.) are CU-03's job — this contract only stops the
# population of writers from growing without an explicit is_private decision.

_KE_INSERT_RE = re.compile(r'INSERT\s+INTO\s+(?:public\s*\.\s*)?"?knowledge_entries', re.IGNORECASE)
_KE_WRITE_SUFFIXES = {".py", ".ts", ".tsx", ".sql"}
_KE_EXCLUDED_DIRS = {
    "node_modules",
    ".git",
    "__pycache__",
    ".next",
    "dist",
    "build",
    ".claude",
    ".codegraph",
    ".venv",
    "venv",
    "out",
}
# Chars after the INSERT keyword within which is_private must appear. The
# largest real statement in this repo declares it at offset 241; 600 leaves
# headroom while keeping a following comment/UPDATE from masking an omission
# (Gate 7 finding F5).
_KE_WINDOW = 600

# Files whose INSERT legitimately omits is_private today. Each entry MUST carry
# a reason; the honesty test below fails if an entry stops violating (remove it
# then) or stops existing.
_KE_INSERT_ALLOWLIST: dict[str, str] = {
    "tools/seeds/gs11-field-guide-knowledge.sql": "OEM seed; omits the column so rows take the DB default false (correct for "
    "shared corpus). Explicit is_private false preferred on next touch.",
    "mira-hub/src/lib/__tests__/node-knowledge-ingest-batching.test.ts": "not a writer — asserts on mock-captured SQL via .includes('INSERT INTO "
    "knowledge_entries'); the real writer (node-knowledge-ingest.ts) pins true.",
    "mira-hub/src/lib/__tests__/node-knowledge-ingest-empty.test.ts": "not a writer — same mock-capture assertion string as the batching test.",
    "mira-hub/src/app/api/documents/upload/__tests__/route.test.ts": "not a writer — regex assertion on mock-captured SQL; the test itself ASSERTS "
    "is_private true is present (the #1833 guard), just >600 chars after the match.",
    "mira-hub/src/lib/__tests__/node-knowledge-ingest-garble.test.ts": "not a writer — same mock-capture assertion string as the batching test "
    "(#4486, garbled-extraction repair at ingest); the real writer (node-knowledge-ingest.ts) pins true.",
    "mira-hub/src/capabilities/__tests__/garble-repair-ingest-contracts.test.ts": "not a writer — same mock-capture assertion string "
    "(#4486 round 4, partial-marker / embed-fence contracts); the real writer (node-knowledge-ingest.ts) pins true.",
    "mira-hub/src/capabilities/__tests__/node-knowledge-ingest-page-labels.test.ts": "not a writer — same mock-capture "
    "assertion string (#5065, PDF page labels at ingest); the real writer (node-knowledge-ingest.ts) pins true.",
    "mira-hub/src/capabilities/__tests__/node-knowledge-ingest-page-labels-real.test.ts": "not a writer — same mock-capture "
    "assertion string (#5065, a real PDF's /PageLabels through ingest); the real writer (node-knowledge-ingest.ts) pins true.",
    "mira-hub/src/capabilities/__tests__/node-knowledge-ingest-tables.test.ts": "not a writer — same mock-capture assertion string (Phase 1 PR-1, table rows at upload); the real writer (node-knowledge-ingest.ts) pins true.",
    "mira-hub/src/capabilities/__tests__/node-knowledge-ingest-unmapped-glyph.test.ts": "not a writer — same mock-capture assertion string (Phase 1 PR-3, unmapped-glyph flag at ingest); the real writer (node-knowledge-ingest.ts) pins true.",
    "mira-hub/src/capabilities/__tests__/node-document-reprocess.test.ts": "not a writer — same mock-capture assertion string, twice (Phase 1 PR-6, versioned reprocess: the row collector and the BEGIN/DELETE/INSERT/COMMIT order trace); the real writer (node-knowledge-ingest.ts) pins true.",
}


def scan_knowledge_entries_insert(rel_path: str, source: str) -> list[str]:
    """Return violations where an INSERT INTO knowledge_entries omits is_private.

    Pure function — unit-tested against fixtures below so the guard is proven
    to catch violations. is_private must appear within _KE_WINDOW chars of the
    INSERT keyword (the statement's column list / VALUES / kwargs)."""
    violations: list[str] = []
    for m in _KE_INSERT_RE.finditer(source):
        window = source[m.start() : m.start() + _KE_WINDOW]
        if "is_private" not in window:
            line = source.count("\n", 0, m.start()) + 1
            violations.append(
                f"{rel_path}:{line} INSERT INTO knowledge_entries without an is_private "
                "decision (shared OEM rows: false; per-tenant uploads: true — "
                ".claude/rules/knowledge-entries-tenant-scoping.md)"
            )
    return violations


def _knowledge_entries_write_candidates() -> list[Path]:
    out: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(_ROOT):
        dirnames[:] = [d for d in dirnames if d not in _KE_EXCLUDED_DIRS]
        for name in filenames:
            p = Path(dirpath) / name
            if p.suffix in _KE_WRITE_SUFFIXES:
                out.append(p)
    return sorted(out)


def test_knowledge_entries_writers_declare_is_private():
    """No file INSERTs into knowledge_entries without an is_private decision."""
    offenders: list[str] = []
    for path in _knowledge_entries_write_candidates():
        rel = path.relative_to(_ROOT).as_posix()
        if rel == "tests/test_architecture.py" or rel in _KE_INSERT_ALLOWLIST:
            continue
        source = path.read_text(encoding="utf-8", errors="replace")
        if "knowledge_entries" not in source:
            continue
        offenders.extend(scan_knowledge_entries_insert(rel, source))
    assert not offenders, (
        "New knowledge_entries writers must state is_private explicitly — omitting it "
        "silently takes the default (false) and is the #1833/#1903 leak shape. Either "
        "set the column, or (for a legitimately-default OEM seed) add an allowlist "
        "entry with a reason in Contract 13.\n\n" + "\n".join(offenders)
    )


def test_ke_insert_allowlist_is_honest():
    """Every Contract 13 allowlist entry still exists and still omits is_private."""
    for rel, reason in _KE_INSERT_ALLOWLIST.items():
        assert reason.strip(), f"allowlist entry {rel} has no reason"
        path = _ROOT / rel
        assert path.is_file(), f"allowlisted {rel} no longer exists — remove the entry"
        violations = scan_knowledge_entries_insert(
            rel, path.read_text(encoding="utf-8", errors="replace")
        )
        assert violations, (
            f"allowlisted {rel} now declares is_private — remove its Contract 13 "
            "allowlist entry so the fence stays tight"
        )


def test_ke_insert_checker_catches_violations():
    """The Contract 13 guard must FAIL on the known bad shapes."""
    bad_cases = {
        "sql column list omits it": "INSERT INTO knowledge_entries (id, tenant_id, content) VALUES (:i, :t, :c)\n",
        "lowercase sql": "insert into knowledge_entries (id, content) values (1, 'x')\n",
        "ts template literal": "await sql`INSERT INTO knowledge_entries (id, tenant_id) VALUES (${a}, ${b})`\n",
        "schema-qualified table (Gate 7 F6)": "INSERT INTO public.knowledge_entries (id, content) VALUES (:i, :c)\n",
        "quoted table (Gate 7 F6)": 'INSERT INTO "knowledge_entries" (id, content) VALUES (:i, :c)\n',
        "is_private only in a later statement (Gate 7 F5)": "INSERT INTO knowledge_entries (id, content) VALUES (:i, :c);\n"
        + "-- filler\n" * 80
        + "UPDATE knowledge_entries SET is_private = false;\n",
    }
    for label, src in bad_cases.items():
        assert scan_knowledge_entries_insert("bad.py", src), f"checker missed: {label}"

    good_cases = {
        "explicit false (OEM)": "INSERT INTO knowledge_entries (id, is_private) VALUES (:i, false)\n",
        "explicit true (tenant)": "INSERT INTO knowledge_entries (id, is_private) VALUES (:i, true)\n",
        "bound param": "INSERT INTO knowledge_entries (id, is_private) VALUES (:id, :is_private)\n",
        "non-INSERT statement (UPDATE)": "UPDATE knowledge_entries SET is_private = true WHERE id = :i\n",
    }
    for label, src in good_cases.items():
        assert scan_knowledge_entries_insert("good.py", src) == [], f"false positive: {label}"


# ---------------------------------------------------------------------------
# Contract 15: every ingest_url dispatch declares its corpus visibility
# ---------------------------------------------------------------------------
# `tasks.ingest.ingest_url` takes `is_private` with a default of True, because a
# Celery signature is a wire contract and in-flight messages from the previous
# release carry no such kwarg. That default is the right FLOOR for an unknown
# caller and the wrong answer for a known one: a feeder that forgets it either
# privatizes public OEM content or, before the floor existed, shared a private
# document.
#
# Contract 13 fences the WRITE boundary (`insert_chunk`). This fences the TASK
# boundary above it. They are different populations: a dispatch site never calls
# insert_chunk directly, so Contract 13 cannot see it.
#
# KNOWN BOUNDARY, stated rather than implied (Gate 7): no static scan can
# follow fully dynamic dispatch — `getattr(mod, name).delay(...)`, a task looked
# up from a registry dict, or a `Signature` built at runtime. There are zero
# such sites in this repo today, and the contract fails CLOSED on every partial
# form it CAN see (non-literal `kwargs=`, positional `args=`), so the gap is a
# ceiling on coverage, not a hole that silently passes. Truly dynamic dispatch
# is a review question, not a lint question.
#
# The scan is AST-only BY CONSTRUCTION. `ast.parse` discards comments entirely,
# and a docstring is a Constant node rather than a keyword — so no comment,
# docstring, or adjacent prose can satisfy this contract. That property is
# asserted below rather than assumed, because a sibling guard in this repo
# (`tools/qa/security/check_knowledge_entries_filters.py`) classifies from raw
# surrounding TEXT and can therefore be flipped by a docstring.

_INGEST_URL_TARGET = "ingest_url"


def _ingest_url_dispatch_names(tree: ast.AST) -> set[str]:
    """Local names bound to ingest_url, including `import ... as` aliases."""
    names = {_INGEST_URL_TARGET}
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom):
            for alias in node.names:
                if alias.name == _INGEST_URL_TARGET and alias.asname:
                    names.add(alias.asname)
        elif isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name.split(".")[-1] == _INGEST_URL_TARGET and alias.asname:
                    names.add(alias.asname)
    return names


def scan_ingest_url_dispatches(rel_path: str, source: str) -> list[str]:
    """Return dispatch sites that omit an explicit `is_private=` keyword."""
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return []
    names = _ingest_url_dispatch_names(tree)
    missing: list[str] = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        func = node.func
        if isinstance(func, ast.Name):
            called = func.id
        elif isinstance(func, ast.Attribute):
            # `ingest_url.delay(...)` / `.apply_async(...)` dispatch on the task
            # object; anything else attribute-shaped falls back to the attr name.
            called = (
                func.value.id
                if func.attr in {"delay", "apply_async"} and isinstance(func.value, ast.Name)
                else func.attr
            )
        else:
            continue
        if called == "send_task":
            # celery_app.send_task("tasks.ingest.ingest_url", ...) dispatches by
            # NAME, bypassing every symbol-based check (Gate 7 finding).
            first = node.args[0] if node.args else None
            named = isinstance(first, ast.Constant) and first.value == _INGEST_URL_TASK_NAME
            if not named:
                continue
        elif called not in names:
            continue

        declared = any(kw.arg == "is_private" for kw in node.keywords)

        # Celery passes task arguments two other ways, and both must fail
        # CLOSED rather than be assumed compliant (Gate 7 findings):
        #
        #   apply_async(kwargs={...})  — a dict LITERAL. Read its keys; still
        #       executable syntax, never prose. If `kwargs=` is anything else
        #       (a variable, a call, a comprehension) the scan cannot see
        #       inside it, so it stays undeclared and the site is flagged.
        #
        #   send_task(..., args=[...]) — positional. `is_private` is
        #       KEYWORD-ONLY, so a positional dispatch can never set it: such a
        #       site always silently takes the default and is always flagged.
        if not declared:
            for kw in node.keywords:
                if kw.arg == "kwargs":
                    if isinstance(kw.value, ast.Dict):
                        declared = any(
                            isinstance(k, ast.Constant) and k.value == "is_private"
                            for k in kw.value.keys
                        )
                    # non-literal kwargs -> unverifiable -> stays undeclared
                    break
        if not declared:
            missing.append(
                f"{rel_path}:{node.lineno} dispatches {called} without an explicit "
                "is_private — it inherits the fail-closed default (private) and "
                "silently drops public content out of the shared corpus "
                "(.claude/rules/knowledge-entries-tenant-scoping.md)"
            )
    return missing


_INGEST_URL_TASK_NAME = "tasks.ingest.ingest_url"
_INGEST_URL_SCAN_SKIP = {
    "node_modules",
    ".git",
    "__pycache__",
    ".venv",
    "venv",
    ".next",
    "dist",
    "build",
    "out",
    ".claude",
    ".codegraph",
}


def _ingest_url_dispatch_files() -> list[Path]:
    """Every repo .py file, not just mira-crawler/tasks/ (Gate 7 finding).

    A helper that wraps the dispatch (``def queue_ingest(): ingest_url.delay(...)``)
    is itself a dispatch site, and it need not live under tasks/. Scoping the
    scan to one directory would let the wrapper escape the contract.
    Nested git worktrees are skipped: a linked worktree has `.git` as a FILE,
    which no directory-name filter can express.
    """
    out: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(_ROOT):
        dirnames[:] = [
            d
            for d in dirnames
            if d not in _INGEST_URL_SCAN_SKIP and not (Path(dirpath) / d / ".git").is_file()
        ]
        out.extend(Path(dirpath) / f for f in filenames if f.endswith(".py"))
    return sorted(out)


# Files whose omission of is_private IS the assertion. Narrow and named — NOT a
# blanket tests/ exemption, because a dispatch helper could legitimately live in
# a test-support module and must still be fenced.
_INGEST_URL_DISPATCH_ALLOWLIST: dict[str, str] = {
    "mira-crawler/tests/test_celery_tasks.py": (
        "exercises ingest_url's default-visibility behaviour directly; declaring "
        "is_private at these call sites would defeat the thing under test"
    ),
}


def test_ingest_url_dispatches_declare_visibility():
    """No production feeder may queue an ingest without stating is_private."""
    offenders: list[str] = []
    for path in _ingest_url_dispatch_files():
        rel = path.relative_to(_ROOT).as_posix()
        if rel in _INGEST_URL_DISPATCH_ALLOWLIST or rel == "tests/test_architecture.py":
            continue
        offenders.extend(
            scan_ingest_url_dispatches(rel, path.read_text(encoding="utf-8", errors="replace"))
        )
    assert not offenders, "\n".join(offenders)


def test_ingest_url_dispatch_allowlist_is_honest():
    """Every exemption still exists and still omits is_private.

    Without this, an entry outlives its reason and quietly exempts a file that
    has since grown a real production dispatch.
    """
    for rel in _INGEST_URL_DISPATCH_ALLOWLIST:
        path = _ROOT / rel
        assert path.exists(), f"allowlisted {rel} no longer exists — drop the entry"
        found = scan_ingest_url_dispatches(rel, path.read_text(encoding="utf-8", errors="replace"))
        assert found, (
            f"allowlisted {rel} now declares is_private everywhere — remove its "
            "exemption so the contract covers it"
        )


def test_ingest_url_scanner_sees_the_known_population():
    """Honesty check: a scan that silently collects nothing passes vacuously."""
    seen = 0
    for path in _ingest_url_dispatch_files():
        src = path.read_text(encoding="utf-8", errors="replace")
        try:
            tree = ast.parse(src)
        except SyntaxError:
            continue
        names = _ingest_url_dispatch_names(tree)
        for node in ast.walk(tree):
            if isinstance(node, ast.Call):
                f = node.func
                nm = (
                    f.id
                    if isinstance(f, ast.Name)
                    else (
                        f.value.id
                        if isinstance(f, ast.Attribute)
                        and f.attr in {"delay", "apply_async"}
                        and isinstance(f.value, ast.Name)
                        else None
                    )
                )
                if nm in names:
                    seen += 1
    assert seen >= 8, (
        f"scanner sees only {seen} ingest_url dispatch sites — expected the known population"
    )


def test_ingest_url_scanner_catches_violations():
    bad = {
        "plain kwarg dispatch": 'ingest_url.delay(url=u, source_type="manual")\n',
        "direct call": "ingest_url(url=u)\n",
        "apply_async": 'ingest_url.apply_async(kwargs={"url": u})\n',
        "apply_async dict without the key": 'ingest_url.apply_async(kwargs={"url": u, "source_type": "m"})\n',
        "send_task by name": 'app.send_task("tasks.ingest.ingest_url", kwargs={"url": u})\n',
        "send_task positional args (cannot set a keyword-only param)": 'app.send_task("tasks.ingest.ingest_url", args=[u, "m", "", "manual"])\n',
        "apply_async with a non-literal kwargs dict": "ingest_url.apply_async(kwargs=payload)\n",
        "apply_async kwargs built by a call": "ingest_url.apply_async(kwargs=dict(url=u))\n",
        "helper wrapper": "def queue(u):\n    ingest_url.delay(url=u)\n",
        "import alias": (
            'from tasks.ingest import ingest_url as iu\niu.delay(url=u, source_type="manual")\n'
        ),
    }
    for label, src in bad.items():
        assert scan_ingest_url_dispatches("bad.py", src), f"checker missed: {label}"

    good = {
        "explicit false": "ingest_url.delay(url=u, is_private=False)\n",
        "explicit true": "ingest_url.delay(url=u, is_private=True)\n",
        "threaded variable": 'ingest_url.delay(url=u, is_private=entry["is_private"])\n',
        "aliased + explicit": (
            "from tasks.ingest import ingest_url as iu\niu.delay(url=u, is_private=False)\n"
        ),
        "apply_async kwargs dict carrying the key": 'ingest_url.apply_async(kwargs={"url": u, "is_private": False})\n',
        "send_task by name WITH the key": 'app.send_task("tasks.ingest.ingest_url", kwargs={"url": u, "is_private": False})\n',
        "send_task for an unrelated task": 'app.send_task("tasks.other.thing", kwargs={"url": u})\n',
    }
    for label, src in good.items():
        assert scan_ingest_url_dispatches("good.py", src) == [], f"false positive: {label}"


def test_ingest_url_contract_cannot_be_satisfied_by_prose():
    """A comment, a docstring, or a neighbouring string must NOT satisfy it.

    This is the property that separates an AST contract from a text-matching
    one. `check_knowledge_entries_filters.py` classifies from raw surrounding
    text and can be flipped by a docstring; this must not be.
    """
    prose_only = {
        "trailing comment": "ingest_url.delay(url=u)  # is_private=False\n",
        "preceding comment": "# is_private=False\ningest_url.delay(url=u)\n",
        "docstring above": '"""We pass is_private=False here."""\ningest_url.delay(url=u)\n',
        "unrelated string arg": 'ingest_url.delay(url=u, source_type="is_private=False")\n',
        "later real call": "ingest_url.delay(url=u)\nother(is_private=False)\n",
        "kwargs dict with the name only as a VALUE": 'ingest_url.apply_async(kwargs={"url": u, "note": "is_private"})\n',
    }
    for label, src in prose_only.items():
        assert scan_ingest_url_dispatches("prose.py", src), (
            f"prose satisfied the contract — text-matching regression: {label}"
        )


# ---------------------------------------------------------------------------
# Contract 14: every Architecture Registry entry carries valid taxonomy tags
# ---------------------------------------------------------------------------
# Doctrine section 6 defines the architecture tag taxonomy (type:*, domain:*).
# CU-06 adopts it in docs/architecture/convergence/REGISTRY.yaml as an inline
# `tags: [...]` line per module entry. This contract validates the vocabulary
# by REGEX OVER RAW TEXT, deliberately not yaml.safe_load, to stay independent
# of strict-parse changes elsewhere in the registry's lifecycle.
#
# The registry USED TO have 5 duplicate top-level keys (docs/infra/scripts/
# tests/tools appeared for both the MIRA and factorylm repos), which a YAML
# parser would silently last-wins-shadow — recorded as a CU-06 discovery
# finding. FACTORYLM-UNIFIED-UI-CUTOVER-001 (Task 1) renamed the five
# factorylm-repo copies to factorylm-docs/factorylm-infra/factorylm-scripts/
# factorylm-tests/factorylm-tools so the registry now has unique top-level
# keys and yaml.safe_load succeeds (required by
# tools/ui_surface_lifecycle_guard.py, which strict-parses this file). This
# scanner keeps working on raw text either way — unique keys just mean a
# strict parse is now also safe to layer on top.
# Vocabulary = the section-6 advisory sets plus two CU-06 extensions the real
# module population needs (the doctrine list is "such as", i.e. extensible):
#   type:docs   — documentation/knowledge dirs (wiki/, docs/, prompts)
#   domain:platform — cross-cutting platform/dev-infra modules with no single
#                     product domain (tools/, tests/, deployment/, ...)

_REGISTRY_REL = "docs/architecture/convergence/REGISTRY.yaml"
_ALLOWED_TAGS: dict[str, set[str]] = {
    "type": {"presentation", "adapter", "engine", "domain", "infra", "test", "simulation", "docs"},
    "domain": {
        "assets",
        "identity",
        "knowledge",
        "diagnostics",
        "cmms",
        "telemetry",
        "mobile",
        "platform",
    },
}
_TOP_KEY_RE = re.compile(r"^[A-Za-z0-9_.-]+:\s*(?:#.*)?$")  # tolerate a trailing comment
_TAGS_LINE_RE = re.compile(r"^\s{2}tags:\s*\[(.*)\]\s*$")


def scan_registry_tags(text: str) -> tuple[int, int, list[str]]:
    """Return (entry_count, tags_line_count, violations) for registry text.

    Pure function — unit-tested against fixtures below so the guard is proven
    to catch violations."""
    entries = 0
    tag_lines = 0
    violations: list[str] = []
    for lineno, line in enumerate(text.splitlines(), 1):
        if _TOP_KEY_RE.match(line):
            entries += 1
            continue
        m = _TAGS_LINE_RE.match(line)
        if not m:
            continue
        tag_lines += 1
        namespaces: set[str] = set()
        for raw in m.group(1).split(","):
            tag = raw.strip().strip("\"'")
            if not tag:
                continue
            ns, sep, value = tag.partition(":")
            if not sep:
                violations.append(f"line {lineno}: malformed tag {tag!r} (want ns:value)")
                continue
            namespaces.add(ns)
            allowed = _ALLOWED_TAGS.get(ns)
            if allowed is None:
                violations.append(f"line {lineno}: unknown tag namespace {ns!r}")
            elif value not in allowed:
                violations.append(f"line {lineno}: {ns}:{value} not in the Contract 14 vocabulary")
        if not {"type", "domain"} <= namespaces:
            violations.append(f"line {lineno}: tags must include one type:* and one domain:*")
    return entries, tag_lines, violations


def test_registry_entries_all_tagged():
    """Every REGISTRY.yaml module entry carries a valid inline tags line."""
    text = (_ROOT / _REGISTRY_REL).read_text(encoding="utf-8", errors="replace")
    entries, tag_lines, violations = scan_registry_tags(text)
    assert entries > 0, "registry parse found no module entries — scanner broke"
    problems = list(violations)
    if tag_lines != entries:
        problems.append(
            f"{entries} module entries but {tag_lines} tags lines — every entry needs "
            'an inline `  tags: ["type:<v>", "domain:<v>"]` line (doctrine section 6)'
        )
    assert not problems, (
        "Architecture Registry taxonomy violation(s) — vocabulary and rationale live "
        "in Contract 14 of this file.\n\n" + "\n".join(problems)
    )


def test_registry_tags_checker_catches_violations():
    """The Contract 14 guard must FAIL on the known bad shapes."""
    good = 'mod-a:\n  path: a/\n  tags: ["type:engine", "domain:diagnostics"]\n'
    entries, tag_lines, violations = scan_registry_tags(good)
    assert (entries, tag_lines, violations) == (1, 1, [])

    bad_cases = {
        "unknown namespace": '  tags: ["tier:gold", "domain:assets"]\n',
        "unknown value": '  tags: ["type:blockchain", "domain:assets"]\n',
        "missing domain": '  tags: ["type:engine"]\n',
        "malformed tag": '  tags: ["engine", "domain:assets"]\n',
    }
    for label, src in bad_cases.items():
        _, _, violations = scan_registry_tags(src)
        assert violations, f"checker missed: {label}"

    untagged = "mod-a:\n  path: a/\nmod-b:\n  path: b/\n"
    entries, tag_lines, violations = scan_registry_tags(untagged)
    assert entries == 2 and tag_lines == 0, "entry counting broke"

    # A trailing comment must not hide an entry from the count (Gate 7 F9).
    commented = "mod-a: # note\n  path: a/\n"
    entries, tag_lines, _ = scan_registry_tags(commented)
    assert entries == 1 and tag_lines == 0, "trailing-comment key evaded the entry count"


# ---------------------------------------------------------------------------
# Contract: agent skills load in Claude Code and Codex, and operational skills
# are never model-invoked (tools/skills_lint.py).
# ---------------------------------------------------------------------------


def _load_skills_lint():
    spec = importlib.util.spec_from_file_location("skills_lint", _ROOT / "tools" / "skills_lint.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_repo_skills_are_lint_clean():
    problems = _load_skills_lint().lint(_ROOT)
    assert problems == [], "\n".join(problems)


def _write_skill(base, name, header, body="Body.\n"):
    d = base / ".claude" / "skills" / name
    d.mkdir(parents=True)
    (d / "SKILL.md").write_text(f"---\n{header}---\n{body}", encoding="utf-8")
    return d


def test_skills_lint_catches_each_defect(tmp_path):
    lint = _load_skills_lint()
    good = "name: {n}\ndescription: Does a thing. Use when the thing is needed.\n"
    _write_skill(tmp_path, "ok-skill", good.format(n="ok-skill"))
    agents = tmp_path / ".agents" / "skills"
    agents.mkdir(parents=True)
    (agents / "ok-skill").symlink_to("../../.claude/skills/ok-skill")
    assert lint.lint(tmp_path) == []

    (tmp_path / ".claude" / "skills" / "loose.md").write_text("# loose\n", encoding="utf-8")
    _write_skill(
        tmp_path,
        "bad-yaml",
        "name: bad-yaml\ndescription: Has: an unquoted colon: here\n",
    )
    _write_skill(tmp_path, "wrong-name", good.format(n="other"))
    d = tmp_path / ".claude" / "skills" / "bad-delim"
    d.mkdir(parents=True)
    (d / "SKILL.md").write_text(
        "--- name: bad-delim\ndescription: Stray text on the opening line.\n---\nBody.\n",
        encoding="utf-8",
    )
    _write_skill(tmp_path, "merge-pr", good.format(n="merge-pr"))
    _write_skill(tmp_path, "unlinked", good.format(n="unlinked"))
    (agents / "missing").symlink_to("../../.claude/skills/missing")
    (agents / "merge-pr").symlink_to("../../.claude/skills/merge-pr")
    (agents / "plain").mkdir()

    out = "\n".join(lint.lint(tmp_path))
    for needle in (
        "loose.md: loose skill file",
        "bad-yaml/SKILL.md: frontmatter",
        "wrong-name/SKILL.md: name 'other'",
        "merge-pr/SKILL.md: operational skill needs",
        "merge-pr/agents/openai.yaml: Codex-visible operational skill needs",
        ".agents/skills/missing: broken link",
        ".agents/skills/plain: must be a symlink",
        ".agents/skills/unlinked: missing; link it",
        "bad-delim/SKILL.md: frontmatter",
    ):
        assert needle in out, (needle, out)


def test_skills_lint_keeps_dashes_inside_a_description(tmp_path):
    lint = _load_skills_lint()
    desc = "Does a thing --- even with dashes. Use when needed."
    d = _write_skill(tmp_path, "dashes", f'name: dashes\ndescription: "{desc}"\n')
    agents = tmp_path / ".agents" / "skills"
    agents.mkdir(parents=True)
    (agents / "dashes").symlink_to("../../.claude/skills/dashes")
    assert lint.lint(tmp_path) == []
    assert lint._frontmatter((d / "SKILL.md").read_text(encoding="utf-8"))["description"] == desc


def test_skills_lint_rejects_malformed_codex_policy_and_unflagged_guidance(tmp_path):
    lint = _load_skills_lint()
    good = "name: {n}\ndescription: Does a thing. Use when the thing is needed.\n"
    agents = tmp_path / ".agents" / "skills"
    agents.mkdir(parents=True)

    d = _write_skill(
        tmp_path, "stripe", good.format(n="stripe") + "disable-model-invocation: true\n"
    )
    (d / "agents").mkdir()
    (d / "agents" / "openai.yaml").write_text(
        "policy:\n  allow_implicit_invocation: true\n  allow_implicit_invocation: false\n",
        encoding="utf-8",
    )
    (agents / "stripe").symlink_to("../../.claude/skills/stripe")

    q = _write_skill(tmp_path, "qa", good.format(n="qa"))
    (q / "agents").mkdir()
    (q / "agents" / "openai.yaml").write_text(
        'policy:\n  allow_implicit_invocation: "no"\n', encoding="utf-8"
    )
    (agents / "qa").symlink_to("../../.claude/skills/qa")

    out = "\n".join(lint.lint(tmp_path))
    for needle in (
        "stripe/agents/openai.yaml: invalid YAML",
        "stripe/agents/openai.yaml: Codex-visible operational skill needs",
        "qa/agents/openai.yaml: policy.allow_implicit_invocation must be true or false",
        "qa/SKILL.md: guidance skill must say its consequential actions ask first",
    ):
        assert needle in out, (needle, out)

    (d / "agents" / "openai.yaml").write_text(
        "policy:\n  allow_implicit_invocation: false\n", encoding="utf-8"
    )
    (q / "agents" / "openai.yaml").write_text(
        "policy:\n  allow_implicit_invocation: true\n", encoding="utf-8"
    )
    (q / "SKILL.md").write_text(
        "---\n" + good.format(n="qa") + "---\n> Guidance loads automatically; actions ask first.\n",
        encoding="utf-8",
    )
    assert lint.lint(tmp_path) == []


def test_skills_collection_has_one_shared_discoverable_copy(tmp_path):
    lint = _load_skills_lint()
    collection = tmp_path / ".claude" / "skills" / "marketing"
    d = collection / "copywriting"
    d.mkdir(parents=True)
    (d / "SKILL.md").write_text(
        "---\nname: copywriting\ndescription: Write marketing copy.\n---\nBody.\n"
    )
    agents = tmp_path / ".agents" / "skills"
    agents.mkdir(parents=True)
    (agents / "marketing").mkdir()
    out = "\n".join(lint.lint(tmp_path))
    assert "collection skill needs alias" in out
    assert ".agents/skills/marketing: must be a symlink" in out
    (agents / "marketing").rmdir()
    (tmp_path / ".claude" / "skills" / "copywriting").symlink_to("marketing/copywriting")
    (agents / "copywriting").symlink_to("../../.claude/skills/copywriting")
    assert lint.lint(tmp_path) == []


def test_skills_lint_rejects_python_specific_yaml_tags():
    lint = _load_skills_lint()
    text = "---\nname: tagged\ndescription: example\nextra: !!python/tuple [1, 2]\n---\nBody.\n"
    assert lint._frontmatter(text) is None


# ---------------------------------------------------------------------------
# Contract 11: the product vision cannot be quietly narrowed (ADR-0040)
# ---------------------------------------------------------------------------
# Owner decision 2026-12-01 (#5232 comment 7300623685): MIRA is the AI assistant
# for industrial maintenance; help never waits on setup; missing evidence changes
# the label, not whether help is given. Between Oct and Nov 2026 that vision was
# narrowed one locally-reasonable rule at a time. This contract makes narrowing
# visible: removing a canonical statement, or reintroducing a superseded
# narrowing rule, fails CI and forces the change through review with a new owner
# decision (ADR-0040 "Changing this ADR").

_VISION_ADR = "docs/adr/0040-mira-ai-assistant-universal-technician.md"
_VISION_DECISION_URL = "https://github.com/Mikecranesync/MIRA/issues/5232#issuecomment-7300623685"

# (file, text that MUST be present)
_VISION_REQUIRED = [
    (_VISION_ADR, "**Status:** Accepted"),
    (_VISION_ADR, _VISION_DECISION_URL),
    (_VISION_ADR, "MIRA is the AI assistant for industrial maintenance"),
    # Each invariant's heading AND a substantive sentence of its body (Codex #6283 r1 F4: a
    # numbered marker alone survives deleting the rule's text).
    *[
        (_VISION_ADR, needle)
        for needle in (
            "**I1 Conversation is the front door.**",
            "A design that makes them create, pick, register or scan before",
            "**I2 Always useful.**",
            "Missing, mismatched or unapproved evidence changes the *label* of the answer,",
            "not whether the technician gets help.",
            "Refusal is reserved for requests that are unsafe, or that",
            "**I3 Labels distinguish, they never excuse.**",
            "General guidance never carries page citations and never states",
            "A label never substitutes for a required",
            "**I4 Safety is not negotiable.**",
            "a safety device, refusal to give energized-work procedures on high-energy equipment, and read-only",
            "**I5 Context upgrades, never gates.**",
            # Codex #6283 r6 F4: the complete operative clauses of I5 and I6, not their openings.
            "Confirmation is asked for only when an equipment-specific or safety-critical action depends on identity.",
            "**I6 Model output is not plant truth.**",
            "What MIRA learns from use becomes a proposal; only human approval makes it trusted knowledge",
            "**I7 Use the intelligence; don't re-implement it.**",
            "it does not subtract capability.",
        )
    ],
    ("docs/specs/mira-technician-app-dogfood-system.md", "## 1.1 The Universal Technician Rule"),
    ("docs/specs/mira-technician-app-dogfood-system.md", "## 1.4 Evidence labels, not refusals"),
    (".agents/rules/02-uns-and-tenant-law.md", "never unlocks the right to be helped"),
    # Codex #6283 r7 F1: both ordered recipes send general help first, independent of the lookup.
    (
        ".claude/skills/uns-location-gate-designer/SKILL.md",
        "The first useful help is sent before, and independent of, the lookup below",
    ),
    (".claude/CLAUDE.md", "before, and independent of, the lookup below"),
    ("CLAUDE.md", _VISION_ADR),
    (".claude/CLAUDE.md", _VISION_ADR),
    ("NORTH_STAR.md", _VISION_ADR),
    ("AGENTS.md", _VISION_ADR),
]

# (file, superseded narrowing text that must NOT come back)
_VISION_FORBIDDEN = [
    (
        "docs/specs/mira-technician-app-dogfood-system.md",
        "## 1.4 The Notebook grounding rule is NOT relaxed",
    ),
    (
        ".agents/rules/02-uns-and-tenant-law.md",
        "No confirmed namespace context, no troubleshooting.",
    ),
    (".agents/rules/02-uns-and-tenant-law.md", "always confirm before troubleshooting"),
    (".claude/CLAUDE.md", "MIRA must not begin troubleshooting until"),
    (".claude/CLAUDE.md", "Begin troubleshooting before the UNS gate confirms"),
    (
        ".claude/skills/uns-location-gate-designer/SKILL.md",
        "**MIRA must not begin troubleshooting until it has resolved",
    ),
    (
        ".claude/skills/slack-technician-ux-writer/SKILL.md",
        "- **Ask for confirmation before troubleshooting**",
    ),
    (
        ".claude/commands/mira-run-hallucination-audit.md",
        "Flag any code path that emits a final answer WITHOUT those.",
    ),
    (
        ".claude/skills/mira-platform/SKILL.md",
        'must be rerouted to "I don\'t have evidence for that yet."',
    ),
    (".claude/skills/mira-saas-scope-guard/SKILL.md", "we're not ChatGPT for factories"),
    ("docs/THEORY_OF_OPERATIONS.md", "1. **MIRA is not a generic chatbot.**"),
    (
        "docs/THEORY_OF_OPERATIONS.md",
        "- Provide live troubleshooting before the UNS Location-Confirmation Gate succeeds.",
    ),
    ("docs/specs/mira-technician-app-dogfood-system.md", "Refuse before inference"),
    ("docs/specs/slack-technician-workflow-spec.md", "always confirm before troubleshooting"),
    ("docs/specs/mira-answer-quality-standard.md", "asks for confirmation before troubleshooting"),
    ("docs/agents/subagent-development-handbook.md", "not a generic chatbot and not a thin"),
    ("docs/specs/mira-technician-app-dogfood-system.md", "do not guess and do not troubleshoot"),
    ("CLAUDE.md", "each renders the *same approved-context answer*"),
    (".claude/CLAUDE.md", "renders the *same approved-context answer*"),
    (".claude/CLAUDE.md", "each renders the same approved-context answer"),
    (".claude/skills/mira-architecture-guardian/SKILL.md", "**MIRA is not a generic AI chatbot.**"),
    ("docs/THEORY_OF_OPERATIONS.md", "No answer without at least one cited source."),
    ("docs/THEORY_OF_OPERATIONS.md", "before any troubleshooting answer."),
    (".claude/skills/mira-saas-scope-guard/SKILL.md", "render the same approved-context answer."),
    (
        ".claude/skills/uns-location-gate-designer/SKILL.md",
        "- Returning troubleshooting advice on the first message without confirmation.",
    ),
    (
        ".claude/commands/mira-run-hallucination-audit.md",
        "% of response paths that cite. Aim for 100% in production paths.",
    ),
    (
        "docs/prd/2026-08-13-factorylm-notebook-build-spec.md",
        "1. Answer strictly from retrieved context;",
    ),
    ("docs/specs/mira-technician-app-dogfood-system.md", "missing evidence fails closed."),
    (
        ".claude/skills/uns-location-gate-designer/SKILL.md",
        "6. **Send the confirmation message with safe, labelled general guidance**",
    ),
    (
        ".claude/skills/uns-location-gate-designer/SKILL.md",
        "Ask the technician for asset/line/component context.",
    ),
]


def vision_violations(read) -> list[str]:
    """Return narrowing violations. `read(path)` returns file text or None if absent."""
    out = []
    for path, needle in _VISION_REQUIRED:
        text = read(path)
        if text is None:
            out.append(f"{path}: missing file (ADR-0040 vision lock)")
            continue
        visible = _visible(text)
        if path == _VISION_ADR and needle not in _VISION_ADR_PREAMBLE:
            visible = _section(visible, _VISION_ADR_SECTION)
            if visible is None:
                out.append(f"{path}: the visible '{_VISION_ADR_SECTION}' section is missing")
                continue
            # The needle must sit inside its own top-level invariant item, not in a blockquote,
            # an example, or another invariant (Codex #6283 r4 F4).
            visible = _invariant_items(visible).get(_invariant_of(needle), "")
        # Whitespace-normalised, so an ordinary line wrap inside a clause is not a removal.
        if " ".join(needle.split()) not in " ".join(visible.split()):
            out.append(f"{path}: canonical vision statement removed: {needle!r}")
    for path, needle in _VISION_FORBIDDEN:
        text = read(path)
        # Case- and whitespace-insensitive: a capitalisation or line-wrap change must not let a
        # superseded rule back in. Rewording is still the reviewer's job (ADR-0040).
        if text is not None and _squash(needle) in _squash(text):
            out.append(f"{path}: superseded narrowing rule reintroduced: {needle!r}")
    return out


def _squash(s: str) -> str:
    return " ".join(s.split()).casefold()


_VISION_ADR_SECTION = "## Product invariants"
# The ADR's status, decision link and one-line identity sit above the invariants; every other
# required ADR line is invariant text and must be visible INSIDE the Product invariants section.
_VISION_ADR_PREAMBLE = frozenset(
    {
        "**Status:** Accepted",
        _VISION_DECISION_URL,
        "MIRA is the AI assistant for industrial maintenance",
    }
)


def _visible(text: str) -> str:
    """Rendered text only: HTML comments and fenced blocks (indented too) are not binding
    (Codex #6283 r3 F4, r4 F4)."""
    text = re.sub(r"<!--.*?-->", "", text, flags=re.DOTALL)
    return re.sub(r"^[ \t]*(```|~~~).*?^[ \t]*\1[^\n]*$", "", text, flags=re.DOTALL | re.MULTILINE)


def _invariant_of(needle: str):
    """The invariant id ("I2") a required ADR needle belongs to: its own heading, or the nearest
    heading listed before it in _VISION_REQUIRED."""
    current = None
    for path, n in _VISION_REQUIRED:
        if path != _VISION_ADR:
            continue
        m = re.match(r"\*\*(I\d+) ", n)
        if m:
            current = m.group(1)
        if n == needle:
            return current
    return None


def _invariant_items(section: str) -> dict:
    """Top-level `- **In ...` list items and their indented continuation lines, keyed by id.
    Blockquotes, nested items and anything outside such an item are not invariant text."""
    items, current = {}, None
    for line in section.splitlines():
        m = re.match(r"^- \*\*(I\d+) ", line)
        if m:
            current = m.group(1)
            items[current] = line + "\n"
        elif (
            current
            and re.match(r"^[ \t]+\S", line)
            and not re.match(r"^[ \t]+([-*>]|\d+\.)\s", line)
        ):
            items[current] += line + "\n"
        else:
            current = None
    return items


def _section(text: str, heading: str):
    """The body of the `heading` section up to the next level-2 heading, or None if absent."""
    m = re.search(rf"^{re.escape(heading)}\b.*$", text, flags=re.MULTILINE)
    if not m:
        return None
    nxt = re.search(r"^## ", text[m.end() :], flags=re.MULTILINE)
    return text[m.end() : m.end() + nxt.start()] if nxt else text[m.end() :]


def _read_repo(path: str):
    p = _ROOT / path
    return p.read_text(encoding="utf-8") if p.exists() else None


def test_vision_checker_catches_a_removed_operative_clause_of_i5_and_i6():
    """Codex #6283 r6 F4: deleting the concluding line of I5 or I6 (heading and opening kept) fails."""
    adr = _read_repo(_VISION_ADR)
    for line in (
        "  equipment-specific or safety-critical action depends on identity.",
        "  approval makes it trusted knowledge (ADR-0017, ADR-0029).",
    ):
        assert line + "\n" in adr, line
        mutated = adr.replace(line + "\n", "", 1)
        violations = vision_violations(
            lambda path, m=mutated: m if path == _VISION_ADR else _read_repo(path)
        )
        assert violations, line


def test_product_vision_is_not_narrowed():
    violations = vision_violations(_read_repo)
    assert not violations, (
        "The authoritative product vision (ADR-0040) was narrowed. Changing it needs a new "
        "owner decision record and a superseding ADR, then an update to Contract 11.\n"
        + "\n".join(violations)
    )


def test_vision_checker_catches_violations():
    """The Contract 11 guard must FAIL on a removed statement and on a reintroduced rule."""
    good = {path: "" for path, _ in _VISION_REQUIRED + _VISION_FORBIDDEN}
    good[_VISION_ADR] = _VISION_ADR_SECTION + " (binding)\n"
    for path, needle in _VISION_REQUIRED:
        if path == _VISION_ADR and needle not in _VISION_ADR_PREAMBLE:
            # Invariant text is a top-level list item plus indented continuation lines.
            good[path] += ("- " if re.match(r"\*\*I\d+ ", needle) else "  ") + needle + "\n"
        else:
            good[path] = (
                needle + "\n" + good[path] if path == _VISION_ADR else good[path] + needle + "\n"
            )
    assert vision_violations(good.get) == []

    removed = dict(good)
    removed[_VISION_ADR] = removed[_VISION_ADR].replace("**I4 Safety is not negotiable.**", "")
    assert any("I4" in v for v in vision_violations(removed.get))

    # Heading kept, body replaced with a placeholder: still caught (Codex #6283 r1 F4).
    gutted = dict(good)
    gutted[_VISION_ADR] = gutted[_VISION_ADR].replace(
        "a safety device, refusal to give energized-work procedures on high-energy equipment, and read-only",
        "(placeholder)",
    )
    assert any("energized-work" in v for v in vision_violations(gutted.get))

    reintroduced = dict(good)
    reintroduced[".agents/rules/02-uns-and-tenant-law.md"] += (
        "No confirmed namespace context, no troubleshooting.\n"
    )
    assert any("reintroduced" in v for v in vision_violations(reintroduced.get))

    recased = dict(good)
    recased[".agents/rules/02-uns-and-tenant-law.md"] += (
        "No Confirmed Namespace Context,\n  no TROUBLESHOOTING.\n"
    )
    assert any("reintroduced" in v for v in vision_violations(recased.get))

    # An invariant moved, verbatim, into an HTML comment or a fenced block is gone (Codex #6283 r3 F4).
    i2 = next(n for p, n in _VISION_REQUIRED if p == _VISION_ADR and "I2" in n)
    for wrap in (("<!-- ", " -->"), ("```text\n", "\n```")):
        hidden = dict(good)
        hidden[_VISION_ADR] = hidden[_VISION_ADR].replace(i2, "") + wrap[0] + i2 + wrap[1] + "\n"
        assert any("I2" in v for v in vision_violations(hidden.get)), wrap

    # Copied verbatim into an indented fence or a blockquote inside the section: gone (r4 F4).
    i2_item = "- " + i2 + "\n"
    for wrap in (("  ```text\n  ", "\n  ```"), ("> Superseded: ", "")):
        quoted = dict(good)
        quoted[_VISION_ADR] = (
            quoted[_VISION_ADR].replace(i2_item, "") + wrap[0] + i2 + wrap[1] + "\n"
        )
        assert any("I2" in v for v in vision_violations(quoted.get)), wrap

    # I2's body sentence moved under a different invariant: gone.
    i2_body = next(
        n for p, n in _VISION_REQUIRED if p == _VISION_ADR and n.startswith("Refusal is reserved")
    )
    swapped = dict(good)
    swapped[_VISION_ADR] = (
        swapped[_VISION_ADR].replace("  " + i2_body + "\n", "") + "  " + i2_body + "\n"
    )
    assert any("Refusal is reserved" in v for v in vision_violations(swapped.get))

    # I2's central sentence deleted, heading and refusal exception kept: caught (Codex #6283 r5 F4).
    gutted_i2 = dict(good)
    gutted_i2[_VISION_ADR] = gutted_i2[_VISION_ADR].replace(
        "  Missing, mismatched or unapproved evidence changes the *label* of the answer,\n", ""
    )
    assert any("changes the *label*" in v for v in vision_violations(gutted_i2.get))

    # Moved out of the Product invariants section into a later section: gone.
    moved = dict(good)
    moved[_VISION_ADR] = moved[_VISION_ADR].replace(i2, "") + "## Consequences\n" + i2 + "\n"
    assert any("I2" in v for v in vision_violations(moved.get))

    missing = dict(good)
    del missing["NORTH_STAR.md"]
    assert any("missing file" in v for v in vision_violations(missing.get))
