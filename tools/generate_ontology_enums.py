#!/usr/bin/env python3
"""Deterministic zero-quad-store ontology codegen CLI (ADR-0032).

Reads ``ontology/mira-*.ttl`` via ``rdflib`` and projects canonical signal
classes, controlled vocabularies, UNS node types, trust-to-approval crosswalks,
and term-status metadata into zero-dependency Python and TypeScript modules
under ``packages/mira-taxonomy/``.

Zero timestamps, sorted keys/URIs/modules, and deterministic formatting ensure
byte-for-byte reproducibility across runs and platforms.

Usage:
    python3 tools/generate_ontology_enums.py --write
    python3 tools/generate_ontology_enums.py --check
"""

from __future__ import annotations

import argparse
import difflib
import json
import re
import sys
from dataclasses import dataclass
from pathlib import Path

try:
    from rdflib import OWL, RDF, RDFS, SKOS, Graph, Namespace, URIRef
except ImportError:  # pragma: no cover - environment guard
    sys.stderr.write("ERROR: rdflib not installed.\n  pip install -r ontology/requirements.txt\n")
    raise SystemExit(2)

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_ONTOLOGY_DIR = REPO_ROOT / "ontology"
DEFAULT_OUTPUT_DIR = REPO_ROOT / "packages" / "mira-taxonomy"

MIRA_NS_STR = "https://ontology.factorylm.com/mira#"
MIRA = Namespace(MIRA_NS_STR)

PYTHON_REL_PATH = Path("python") / "mira_taxonomy" / "generated.py"
TS_REL_PATH = Path("ts") / "src" / "generated.ts"


@dataclass(frozen=True)
class SignalClassEntry:
    local_name: str
    member_name: str
    uri: str
    parent: str
    label: str
    term_status: str
    is_feedback: bool


@dataclass(frozen=True)
class VocabMemberEntry:
    local_name: str
    member_name: str
    value: str
    uri: str
    term_status: str
    maps_to: tuple[str, ...]


@dataclass(frozen=True)
class ControlledVocabEntry:
    class_name: str
    const_stem: str
    uri: str
    label: str
    term_status: str
    members: tuple[VocabMemberEntry, ...]


@dataclass(frozen=True)
class UnsNodeTypeEntry:
    local_name: str
    member_name: str
    uri: str
    parent: str
    label: str
    term_status: str
    module: str
    is_top_level: bool


@dataclass(frozen=True)
class ModuleStatsEntry:
    module: str
    canonical: int
    proposed: int
    total: int


@dataclass(frozen=True)
class TermMetaEntry:
    local_name: str
    uri: str
    label: str
    term_status: str
    module: str
    maps_to: tuple[str, ...]


@dataclass(frozen=True)
class ExtractedOntology:
    source_files: tuple[str, ...]
    term_statuses: tuple[str, ...]
    signal_classes: tuple[SignalClassEntry, ...]
    controlled_vocabularies: tuple[ControlledVocabEntry, ...]
    trust_to_approval: tuple[tuple[str, str], ...]
    uns_node_types: tuple[UnsNodeTypeEntry, ...]
    module_stats: tuple[ModuleStatsEntry, ...]
    term_meta: tuple[TermMetaEntry, ...]


def _local_name(uri: URIRef) -> str:
    text = str(uri)
    if "#" in text:
        return text.rsplit("#", 1)[1]
    return text.rsplit("/", 1)[-1]


def _to_screaming_snake(name: str) -> str:
    """Convert CamelCase or snake/kebab identifiers to SCREAMING_SNAKE_CASE."""
    step1 = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", name)
    step2 = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1_\2", step1)
    cleaned = re.sub(r"[^A-Za-z0-9]+", "_", step2).strip("_").upper()
    if cleaned and cleaned[0].isdigit():
        cleaned = f"V_{cleaned}"
    return cleaned


def _transitive_subclasses(graph: Graph, root: URIRef) -> list[URIRef]:
    seen: set[URIRef] = set()
    stack: list[URIRef] = [root]
    while stack:
        current = stack.pop()
        for sub in graph.subjects(RDFS.subClassOf, current):
            if isinstance(sub, URIRef) and sub not in seen:
                seen.add(sub)
                stack.append(sub)
    return sorted(seen, key=lambda u: _local_name(u))


def _first_literal(graph: Graph, subject: URIRef, predicate: URIRef, default: str = "") -> str:
    vals = sorted(str(o) for o in graph.objects(subject, predicate))
    return vals[0] if vals else default


def _direct_mira_parent(graph: Graph, subject: URIRef, default: str) -> str:
    parents = sorted(
        _local_name(o)
        for o in graph.objects(subject, RDFS.subClassOf)
        if isinstance(o, URIRef) and str(o).startswith(MIRA_NS_STR)
    )
    return parents[0] if parents else default


def _py_str(value: str) -> str:
    return json.dumps(value, ensure_ascii=False)


def _ts_str(value: str) -> str:
    return json.dumps(value, ensure_ascii=False)


def extract_ontology(ontology_dir: Path = DEFAULT_ONTOLOGY_DIR) -> ExtractedOntology:
    """Parse all ``mira-*.ttl`` modules and extract typed ontology structures."""
    files = sorted(ontology_dir.glob("mira-*.ttl"))
    if not files:
        raise FileNotFoundError(f"No mira-*.ttl files found under {ontology_dir}")

    merged = Graph()
    term_module: dict[URIRef, str] = {}
    module_stats: list[ModuleStatsEntry] = []

    for path in files:
        mod_graph = Graph()
        mod_graph.parse(path.as_posix(), format="turtle")
        merged += mod_graph

        mod_canonical = 0
        mod_proposed = 0
        for subj in sorted(
            {
                s
                for s in mod_graph.subjects(MIRA.term_status, None)
                if isinstance(s, URIRef) and str(s).startswith(MIRA_NS_STR)
            },
            key=str,
        ):
            term_module[subj] = path.name
            status = _first_literal(mod_graph, subj, MIRA.term_status)
            if status == "canonical":
                mod_canonical += 1
            elif status == "proposed":
                mod_proposed += 1
        module_stats.append(
            ModuleStatsEntry(
                module=path.name,
                canonical=mod_canonical,
                proposed=mod_proposed,
                total=mod_canonical + mod_proposed,
            )
        )

    term_statuses = tuple(sorted({str(o) for o in merged.objects(None, MIRA.term_status)}))

    # 1. SignalClass: canonical transitive subclasses of mira:Signal
    feedback_set = {MIRA.FeedbackSignal, *_transitive_subclasses(merged, MIRA.FeedbackSignal)}
    signal_entries: list[SignalClassEntry] = []
    for cls in _transitive_subclasses(merged, MIRA.Signal):
        status = _first_literal(merged, cls, MIRA.term_status)
        if status != "canonical":
            continue
        local = _local_name(cls)
        signal_entries.append(
            SignalClassEntry(
                local_name=local,
                member_name=_to_screaming_snake(local),
                uri=str(cls),
                parent=_direct_mira_parent(merged, cls, "Signal"),
                label=_first_literal(merged, cls, RDFS.label, local),
                term_status=status,
                is_feedback=cls in feedback_set,
            )
        )

    # 2. ControlledVocabulary subclasses and their rdf:type / skos:inScheme members
    vocab_entries: list[ControlledVocabEntry] = []
    for vcls in _transitive_subclasses(merged, MIRA.ControlledVocabulary):
        vlocal = _local_name(vcls)
        raw_members: set[URIRef] = set()
        for m in merged.subjects(RDF.type, vcls):
            if isinstance(m, URIRef):
                raw_members.add(m)
        for m in merged.subjects(SKOS.inScheme, vcls):
            if isinstance(m, URIRef):
                raw_members.add(m)

        members: list[VocabMemberEntry] = []
        for m in raw_members:
            mlocal = _local_name(m)
            val = _first_literal(merged, m, RDFS.label, mlocal)
            mstatus = _first_literal(merged, m, MIRA.term_status, "proposed")
            maps_to = tuple(sorted(str(o) for o in merged.objects(m, MIRA.maps_to)))
            members.append(
                VocabMemberEntry(
                    local_name=mlocal,
                    member_name=_to_screaming_snake(val),
                    value=val,
                    uri=str(m),
                    term_status=mstatus,
                    maps_to=maps_to,
                )
            )
        members.sort(key=lambda item: (item.value, item.uri))
        vocab_entries.append(
            ControlledVocabEntry(
                class_name=vlocal,
                const_stem=_to_screaming_snake(vlocal),
                uri=str(vcls),
                label=_first_literal(merged, vcls, RDFS.label, vlocal),
                term_status=_first_literal(merged, vcls, MIRA.term_status, "proposed"),
                members=tuple(members),
            )
        )

    # 3. TrustState -> ApprovalState crosswalk (ADR-0032 §7)
    trust_pairs: list[tuple[str, str]] = []
    for subj, obj in merged.subject_objects(MIRA.maps_to_approval_state):
        if isinstance(subj, URIRef) and isinstance(obj, URIRef):
            t_label = _first_literal(merged, subj, RDFS.label, _local_name(subj))
            a_label = _first_literal(merged, obj, RDFS.label, _local_name(obj))
            trust_pairs.append((t_label, a_label))
    trust_pairs.sort()

    # 4. UnsNodeType: transitive subclasses of mira:UnsNode
    uns_entries: list[UnsNodeTypeEntry] = []
    for ucls in _transitive_subclasses(merged, MIRA.UnsNode):
        ulocal = _local_name(ucls)
        parent = _direct_mira_parent(merged, ucls, "UnsNode")
        uns_entries.append(
            UnsNodeTypeEntry(
                local_name=ulocal,
                member_name=_to_screaming_snake(ulocal),
                uri=str(ucls),
                parent=parent,
                label=_first_literal(merged, ucls, RDFS.label, ulocal),
                term_status=_first_literal(merged, ucls, MIRA.term_status, "proposed"),
                module=term_module.get(ucls, ""),
                is_top_level=(parent == "UnsNode"),
            )
        )

    # 5. OntologyTermMeta for all declared mira: terms carrying mira:term_status
    meta_entries: list[TermMetaEntry] = []
    declared_terms = sorted(
        {
            s
            for s in merged.subjects(MIRA.term_status, None)
            if isinstance(s, URIRef)
            and str(s).startswith(MIRA_NS_STR)
            and (s, RDF.type, None) in merged
            and (s, RDF.type, OWL.AnnotationProperty) not in merged
        },
        key=lambda u: _local_name(u),
    )
    for term in declared_terms:
        local = _local_name(term)
        meta_entries.append(
            TermMetaEntry(
                local_name=local,
                uri=str(term),
                label=_first_literal(merged, term, RDFS.label, local),
                term_status=_first_literal(merged, term, MIRA.term_status),
                module=term_module.get(term, ""),
                maps_to=tuple(sorted(str(o) for o in merged.objects(term, MIRA.maps_to))),
            )
        )

    return ExtractedOntology(
        source_files=tuple(p.name for p in files),
        term_statuses=term_statuses,
        signal_classes=tuple(signal_entries),
        controlled_vocabularies=tuple(vocab_entries),
        trust_to_approval=tuple(trust_pairs),
        uns_node_types=tuple(uns_entries),
        module_stats=tuple(module_stats),
        term_meta=tuple(meta_entries),
    )


def render_python(data: ExtractedOntology) -> str:
    """Render deterministic, stdlib-only, ruff-clean Python module."""
    lines: list[str] = [
        '"""Generated MIRA ontology taxonomy (ADR-0032 zero-quad-store codegen).',
        "",
        "DO NOT EDIT BY HAND.",
        "Regenerate with: python3 tools/generate_ontology_enums.py --write",
        "Verify with:     python3 tools/generate_ontology_enums.py --check",
        "",
        "Source modules:",
    ]
    for src in data.source_files:
        lines.append(f"  - ontology/{src}")
    lines.extend(
        [
            '"""',
            "",
            "from __future__ import annotations",
            "",
            "from dataclasses import dataclass",
            "from enum import StrEnum",
            "",
            f"MIRA_NAMESPACE = {_py_str(MIRA_NS_STR)}",
            "",
            "ONTOLOGY_SOURCE_FILES: tuple[str, ...] = (",
        ]
    )
    for src in data.source_files:
        lines.append(f"    {_py_str(src)},")
    lines.append(")")
    lines.append("")
    lines.append("")

    # TermStatus
    lines.append("class TermStatus(StrEnum):")
    lines.append('    """Governance lifecycle status for a MIRA ontology term."""')
    lines.append("")
    for status in data.term_statuses:
        lines.append(f"    {_to_screaming_snake(status)} = {_py_str(status)}")
    lines.append("")
    lines.append("")

    # SignalClass
    lines.append("class SignalClass(StrEnum):")
    lines.append(
        '    """Canonical signal classes (ADR-0032 Finding F3, rdfs:subClassOf* mira:Signal)."""'
    )
    lines.append("")
    for sc in data.signal_classes:
        lines.append(f"    {sc.member_name} = {_py_str(sc.local_name)}")
    lines.append("")
    lines.append("")
    lines.append("SIGNAL_CLASSES: frozenset[str] = frozenset(m.value for m in SignalClass)")
    lines.append("")
    lines.append("FEEDBACK_SIGNAL_CLASSES: frozenset[SignalClass] = frozenset(")
    lines.append("    {")
    for sc in data.signal_classes:
        if sc.is_feedback:
            lines.append(f"        SignalClass.{sc.member_name},")
    lines.append("    }")
    lines.append(")")
    lines.append("")
    lines.append("SIGNAL_CLASS_URIS: dict[SignalClass, str] = {")
    for sc in data.signal_classes:
        lines.append(f"    SignalClass.{sc.member_name}: {_py_str(sc.uri)},")
    lines.append("}")
    lines.append("")
    lines.append("SIGNAL_CLASS_PARENTS: dict[SignalClass, str] = {")
    for sc in data.signal_classes:
        lines.append(f"    SignalClass.{sc.member_name}: {_py_str(sc.parent)},")
    lines.append("}")
    lines.append("")
    lines.append("SIGNAL_CLASS_STATUS: dict[SignalClass, TermStatus] = {")
    for sc in data.signal_classes:
        lines.append(
            f"    SignalClass.{sc.member_name}: TermStatus.{_to_screaming_snake(sc.term_status)},"
        )
    lines.append("}")
    lines.append("")
    lines.append("")

    # ControlledVocabulary classes
    for vocab in data.controlled_vocabularies:
        lines.append(f"class {vocab.class_name}(StrEnum):")
        lines.append(f'    """Controlled vocabulary: {vocab.label} ({vocab.uri})."""')
        lines.append("")
        for member in vocab.members:
            lines.append(f"    {member.member_name} = {_py_str(member.value)}")
        lines.append("")
        lines.append("")
        lines.append(
            f"{vocab.const_stem}_VALUES: frozenset[str] = frozenset(m.value for m in {vocab.class_name})"
        )
        lines.append("")
        lines.append(f"{vocab.const_stem}_URIS: dict[{vocab.class_name}, str] = {{")
        for member in vocab.members:
            lines.append(f"    {vocab.class_name}.{member.member_name}: {_py_str(member.uri)},")
        lines.append("}")
        lines.append("")
        lines.append(
            f"{vocab.const_stem}_STATUS: TermStatus = "
            f"TermStatus.{_to_screaming_snake(vocab.term_status)}"
        )
        lines.append("")
        lines.append("")

    # Unified controlled vocabulary registry
    lines.append("CONTROLLED_VOCABULARIES: dict[str, tuple[str, ...]] = {")
    for vocab in data.controlled_vocabularies:
        lines.append(
            f"    {_py_str(vocab.class_name)}: tuple(m.value for m in {vocab.class_name}),"
        )
    lines.append("}")
    lines.append("")
    lines.append("CONTROLLED_VOCABULARY_URIS: dict[str, str] = {")
    for vocab in data.controlled_vocabularies:
        lines.append(f"    {_py_str(vocab.class_name)}: {_py_str(vocab.uri)},")
    lines.append("}")
    lines.append("")

    # Trust -> Approval crosswalk
    lines.append("TRUST_TO_APPROVAL_STATE: dict[TrustState, ApprovalState] = {")
    for trust_val, approval_val in data.trust_to_approval:
        lines.append(
            f"    TrustState.{_to_screaming_snake(trust_val)}: "
            f"ApprovalState.{_to_screaming_snake(approval_val)},"
        )
    lines.append("}")
    lines.append("")
    lines.append("")

    # UnsNodeType
    lines.append("class UnsNodeType(StrEnum):")
    lines.append('    """UNS hierarchy node types (rdfs:subClassOf* mira:UnsNode)."""')
    lines.append("")
    for node in data.uns_node_types:
        lines.append(f"    {node.member_name} = {_py_str(node.local_name)}")
    lines.append("")
    lines.append("")
    lines.append("UNS_NODE_TYPES: frozenset[str] = frozenset(m.value for m in UnsNodeType)")
    lines.append("")
    lines.append("ISA95_TOP_LEVEL_UNS_TYPES: frozenset[UnsNodeType] = frozenset(")
    lines.append("    {")
    for node in data.uns_node_types:
        if node.is_top_level:
            lines.append(f"        UnsNodeType.{node.member_name},")
    lines.append("    }")
    lines.append(")")
    lines.append("")
    lines.append("UNS_NODE_TYPE_URIS: dict[UnsNodeType, str] = {")
    for node in data.uns_node_types:
        lines.append(f"    UnsNodeType.{node.member_name}: {_py_str(node.uri)},")
    lines.append("}")
    lines.append("")
    lines.append("UNS_NODE_TYPE_PARENTS: dict[UnsNodeType, str] = {")
    for node in data.uns_node_types:
        lines.append(f"    UnsNodeType.{node.member_name}: {_py_str(node.parent)},")
    lines.append("}")
    lines.append("")
    lines.append("UNS_NODE_TYPE_STATUS: dict[UnsNodeType, TermStatus] = {")
    for node in data.uns_node_types:
        lines.append(
            f"    UnsNodeType.{node.member_name}: "
            f"TermStatus.{_to_screaming_snake(node.term_status)},"
        )
    lines.append("}")
    lines.append("")
    lines.append("UNS_NODE_TYPE_MODULES: dict[UnsNodeType, str] = {")
    for node in data.uns_node_types:
        lines.append(f"    UnsNodeType.{node.member_name}: {_py_str(node.module)},")
    lines.append("}")
    lines.append("")
    lines.append("")

    # OntologyModuleStats & OntologyTermMeta
    lines.append("@dataclass(frozen=True)")
    lines.append("class OntologyModuleStats:")
    lines.append('    """Canonical vs. proposed term counts for one ontology module."""')
    lines.append("")
    lines.append("    module: str")
    lines.append("    canonical: int")
    lines.append("    proposed: int")
    lines.append("    total: int")
    lines.append("")
    lines.append("")
    lines.append("@dataclass(frozen=True)")
    lines.append("class OntologyTermMeta:")
    lines.append('    """Metadata for a single declared MIRA ontology term."""')
    lines.append("")
    lines.append("    local_name: str")
    lines.append("    uri: str")
    lines.append("    label: str")
    lines.append("    term_status: TermStatus")
    lines.append("    module: str")
    lines.append("    maps_to: tuple[str, ...] = ()")
    lines.append("")
    lines.append("")
    lines.append("ONTOLOGY_MODULE_STATS: dict[str, OntologyModuleStats] = {")
    for ms in data.module_stats:
        lines.append(f"    {_py_str(ms.module)}: OntologyModuleStats(")
        lines.append(f"        module={_py_str(ms.module)},")
        lines.append(f"        canonical={ms.canonical},")
        lines.append(f"        proposed={ms.proposed},")
        lines.append(f"        total={ms.total},")
        lines.append("    ),")
    lines.append("}")
    lines.append("")
    total_canonical = sum(ms.canonical for ms in data.module_stats)
    total_proposed = sum(ms.proposed for ms in data.module_stats)
    lines.append("ONTOLOGY_TERM_TOTALS = OntologyModuleStats(")
    lines.append('    module="ALL",')
    lines.append(f"    canonical={total_canonical},")
    lines.append(f"    proposed={total_proposed},")
    lines.append(f"    total={total_canonical + total_proposed},")
    lines.append(")")
    lines.append("")
    lines.append("ONTOLOGY_TERM_META: dict[str, OntologyTermMeta] = {")
    for tm in data.term_meta:
        lines.append(f"    {_py_str(tm.local_name)}: OntologyTermMeta(")
        lines.append(f"        local_name={_py_str(tm.local_name)},")
        lines.append(f"        uri={_py_str(tm.uri)},")
        lines.append(f"        label={_py_str(tm.label)},")
        lines.append(f"        term_status=TermStatus.{_to_screaming_snake(tm.term_status)},")
        lines.append(f"        module={_py_str(tm.module)},")
        if tm.maps_to:
            if len(tm.maps_to) == 1:
                inline = f"        maps_to=({_py_str(tm.maps_to[0])},),"
                if len(inline) <= 100:
                    lines.append(inline)
                else:
                    lines.append("        maps_to=(")
                    lines.append(f"            {_py_str(tm.maps_to[0])},")
                    lines.append("        ),")
            else:
                lines.append("        maps_to=(")
                for target in tm.maps_to:
                    lines.append(f"            {_py_str(target)},")
                lines.append("        ),")
        lines.append("    ),")
    lines.append("}")
    lines.append("")
    return "\n".join(lines)


def render_typescript(data: ExtractedOntology) -> str:
    """Render deterministic, zero-dependency TypeScript taxonomy module."""
    lines: list[str] = [
        "/**",
        " * Generated MIRA ontology taxonomy (ADR-0032 zero-quad-store codegen).",
        " *",
        " * DO NOT EDIT BY HAND.",
        " * Regenerate with: python3 tools/generate_ontology_enums.py --write",
        " * Verify with:     python3 tools/generate_ontology_enums.py --check",
        " *",
        " * Source modules:",
    ]
    for src in data.source_files:
        lines.append(f" *   - ontology/{src}")
    lines.extend(
        [
            " */",
            "",
            f"export const MIRA_NAMESPACE = {_ts_str(MIRA_NS_STR)} as const;",
            "",
            "export const ONTOLOGY_SOURCE_FILES = [",
        ]
    )
    for src in data.source_files:
        lines.append(f"  {_ts_str(src)},")
    lines.append("] as const;")
    lines.append("")

    # TermStatus
    lines.append("export const TERM_STATUSES = [")
    for status in data.term_statuses:
        lines.append(f"  {_ts_str(status)},")
    lines.append("] as const;")
    lines.append("")
    lines.append("export type TermStatus = (typeof TERM_STATUSES)[number];")
    lines.append("")

    # SignalClass
    lines.append("export const SIGNAL_CLASSES = [")
    for sc in data.signal_classes:
        lines.append(f"  {_ts_str(sc.local_name)},")
    lines.append("] as const;")
    lines.append("")
    lines.append("export type SignalClass = (typeof SIGNAL_CLASSES)[number];")
    lines.append("")
    lines.append("export const FEEDBACK_SIGNAL_CLASSES: readonly SignalClass[] = [")
    for sc in data.signal_classes:
        if sc.is_feedback:
            lines.append(f"  {_ts_str(sc.local_name)},")
    lines.append("] as const;")
    lines.append("")
    lines.append("export const SIGNAL_CLASS_URIS: Readonly<Record<SignalClass, string>> = {")
    for sc in data.signal_classes:
        lines.append(f"  {sc.local_name}: {_ts_str(sc.uri)},")
    lines.append("} as const;")
    lines.append("")
    lines.append("export const SIGNAL_CLASS_PARENTS: Readonly<Record<SignalClass, string>> = {")
    for sc in data.signal_classes:
        lines.append(f"  {sc.local_name}: {_ts_str(sc.parent)},")
    lines.append("} as const;")
    lines.append("")
    lines.append("export const SIGNAL_CLASS_STATUS: Readonly<Record<SignalClass, TermStatus>> = {")
    for sc in data.signal_classes:
        lines.append(f"  {sc.local_name}: {_ts_str(sc.term_status)},")
    lines.append("} as const;")
    lines.append("")

    # ControlledVocabulary classes
    for vocab in data.controlled_vocabularies:
        lines.append(f"export const {vocab.const_stem}_VALUES = [")
        for member in vocab.members:
            lines.append(f"  {_ts_str(member.value)},")
        lines.append("] as const;")
        lines.append("")
        lines.append(
            f"export type {vocab.class_name} = (typeof {vocab.const_stem}_VALUES)[number];"
        )
        lines.append("")
        lines.append(
            f"export const {vocab.const_stem}_URIS: Readonly<Record<{vocab.class_name}, string>> = {{"
        )
        for member in vocab.members:
            key = (
                member.value
                if re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", member.value)
                else _ts_str(member.value)
            )
            lines.append(f"  {key}: {_ts_str(member.uri)},")
        lines.append("} as const;")
        lines.append("")
        lines.append(
            f"export const {vocab.const_stem}_STATUS: TermStatus = {_ts_str(vocab.term_status)};"
        )
        lines.append("")

    # Unified controlled vocabulary registry
    lines.append("export const CONTROLLED_VOCABULARIES = {")
    for vocab in data.controlled_vocabularies:
        lines.append(f"  {vocab.class_name}: {vocab.const_stem}_VALUES,")
    lines.append("} as const;")
    lines.append("")
    lines.append("export type ControlledVocabularyName = keyof typeof CONTROLLED_VOCABULARIES;")
    lines.append("")
    lines.append(
        "export const CONTROLLED_VOCABULARY_URIS: Readonly<Record<ControlledVocabularyName, string>> = {"
    )
    for vocab in data.controlled_vocabularies:
        lines.append(f"  {vocab.class_name}: {_ts_str(vocab.uri)},")
    lines.append("} as const;")
    lines.append("")

    # Trust -> Approval crosswalk
    lines.append(
        "export const TRUST_TO_APPROVAL_STATE: Readonly<Record<TrustState, ApprovalState>> = {"
    )
    for trust_val, approval_val in data.trust_to_approval:
        lines.append(f"  {trust_val}: {_ts_str(approval_val)},")
    lines.append("} as const;")
    lines.append("")

    # UnsNodeType
    lines.append("export const UNS_NODE_TYPES = [")
    for node in data.uns_node_types:
        lines.append(f"  {_ts_str(node.local_name)},")
    lines.append("] as const;")
    lines.append("")
    lines.append("export type UnsNodeType = (typeof UNS_NODE_TYPES)[number];")
    lines.append("")
    lines.append("export const ISA95_TOP_LEVEL_UNS_TYPES: readonly UnsNodeType[] = [")
    for node in data.uns_node_types:
        if node.is_top_level:
            lines.append(f"  {_ts_str(node.local_name)},")
    lines.append("] as const;")
    lines.append("")
    lines.append("export const UNS_NODE_TYPE_URIS: Readonly<Record<UnsNodeType, string>> = {")
    for node in data.uns_node_types:
        lines.append(f"  {node.local_name}: {_ts_str(node.uri)},")
    lines.append("} as const;")
    lines.append("")
    lines.append("export const UNS_NODE_TYPE_PARENTS: Readonly<Record<UnsNodeType, string>> = {")
    for node in data.uns_node_types:
        lines.append(f"  {node.local_name}: {_ts_str(node.parent)},")
    lines.append("} as const;")
    lines.append("")
    lines.append("export const UNS_NODE_TYPE_STATUS: Readonly<Record<UnsNodeType, TermStatus>> = {")
    for node in data.uns_node_types:
        lines.append(f"  {node.local_name}: {_ts_str(node.term_status)},")
    lines.append("} as const;")
    lines.append("")
    lines.append("export const UNS_NODE_TYPE_MODULES: Readonly<Record<UnsNodeType, string>> = {")
    for node in data.uns_node_types:
        lines.append(f"  {node.local_name}: {_ts_str(node.module)},")
    lines.append("} as const;")
    lines.append("")

    # Module stats & term metadata
    lines.append("export interface OntologyModuleStats {")
    lines.append("  readonly module: string;")
    lines.append("  readonly canonical: number;")
    lines.append("  readonly proposed: number;")
    lines.append("  readonly total: number;")
    lines.append("}")
    lines.append("")
    lines.append("export interface OntologyTermMeta {")
    lines.append("  readonly localName: string;")
    lines.append("  readonly uri: string;")
    lines.append("  readonly label: string;")
    lines.append("  readonly termStatus: TermStatus;")
    lines.append("  readonly module: string;")
    lines.append("  readonly mapsTo: readonly string[];")
    lines.append("}")
    lines.append("")
    lines.append(
        "export const ONTOLOGY_MODULE_STATS: Readonly<Record<string, OntologyModuleStats>> = {"
    )
    for ms in data.module_stats:
        lines.append(f"  {_ts_str(ms.module)}: {{")
        lines.append(f"    module: {_ts_str(ms.module)},")
        lines.append(f"    canonical: {ms.canonical},")
        lines.append(f"    proposed: {ms.proposed},")
        lines.append(f"    total: {ms.total},")
        lines.append("  },")
    lines.append("} as const;")
    lines.append("")
    total_canonical = sum(ms.canonical for ms in data.module_stats)
    total_proposed = sum(ms.proposed for ms in data.module_stats)
    lines.append("export const ONTOLOGY_TERM_TOTALS: OntologyModuleStats = {")
    lines.append('  module: "ALL",')
    lines.append(f"  canonical: {total_canonical},")
    lines.append(f"  proposed: {total_proposed},")
    lines.append(f"  total: {total_canonical + total_proposed},")
    lines.append("} as const;")
    lines.append("")
    lines.append("export const ONTOLOGY_TERM_META: Readonly<Record<string, OntologyTermMeta>> = {")
    for tm in data.term_meta:
        lines.append(f"  {_ts_str(tm.local_name)}: {{")
        lines.append(f"    localName: {_ts_str(tm.local_name)},")
        lines.append(f"    uri: {_ts_str(tm.uri)},")
        lines.append(f"    label: {_ts_str(tm.label)},")
        lines.append(f"    termStatus: {_ts_str(tm.term_status)},")
        lines.append(f"    module: {_ts_str(tm.module)},")
        if tm.maps_to:
            lines.append("    mapsTo: [")
            for target in tm.maps_to:
                lines.append(f"      {_ts_str(target)},")
            lines.append("    ],")
        else:
            lines.append("    mapsTo: [],")
        lines.append("  },")
    lines.append("} as const;")
    lines.append("")
    return "\n".join(lines)


def generate_targets(
    ontology_dir: Path = DEFAULT_ONTOLOGY_DIR,
    output_dir: Path = DEFAULT_OUTPUT_DIR,
) -> dict[Path, str]:
    """Return mapping of target output file paths to their deterministic contents."""
    extracted = extract_ontology(ontology_dir)
    return {
        output_dir / PYTHON_REL_PATH: render_python(extracted),
        output_dir / TS_REL_PATH: render_typescript(extracted),
    }


def write_targets(targets: dict[Path, str]) -> None:
    for path, content in targets.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")


def check_targets(targets: dict[Path, str]) -> list[str]:
    """Return list of unified diff descriptions for any missing or drifted files."""
    diffs: list[str] = []
    for path, expected in targets.items():
        if not path.is_file():
            diffs.append(f"MISSING: {path}")
            continue
        actual = path.read_text(encoding="utf-8")
        if actual != expected:
            diff_lines = list(
                difflib.unified_diff(
                    actual.splitlines(),
                    expected.splitlines(),
                    fromfile=f"{path} (on disk)",
                    tofile=f"{path} (expected)",
                    lineterm="",
                    n=2,
                )
            )
            preview = "\n".join(diff_lines[:40])
            if len(diff_lines) > 40:
                preview += f"\n... ({len(diff_lines) - 40} more diff lines)"
            diffs.append(preview)
    return diffs


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Deterministic zero-quad-store ontology codegen (ADR-0032)."
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--write",
        action="store_true",
        help="Regenerate Python and TypeScript taxonomy modules on disk.",
    )
    mode.add_argument(
        "--check",
        action="store_true",
        help="Verify generated modules match ontology/mira-*.ttl byte-for-byte (default).",
    )
    parser.add_argument(
        "--ontology-dir",
        type=Path,
        default=DEFAULT_ONTOLOGY_DIR,
        help="Directory containing ontology/mira-*.ttl files.",
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=DEFAULT_OUTPUT_DIR,
        help="Package root directory (default: packages/mira-taxonomy).",
    )
    args = parser.parse_args(argv)

    targets = generate_targets(args.ontology_dir, args.output_dir)

    if args.write:
        write_targets(targets)
        for path, content in targets.items():
            print(f"[WRITE] {path} ({len(content.encode('utf-8'))} bytes)")
        return 0

    diffs = check_targets(targets)
    if diffs:
        sys.stderr.write("ERROR: generated ontology taxonomy is out of sync:\n\n")
        for block in diffs:
            sys.stderr.write(block + "\n\n")
        sys.stderr.write("Fix with: python3 tools/generate_ontology_enums.py --write\n")
        return 1

    for path, content in targets.items():
        print(f"[OK] {path} ({len(content.encode('utf-8'))} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
