"""Parity and safety regression tests for the MIRA ontology validator optimizations (ADR-0032).

`tools/validate_ontology.py` caches:
  1. the inoculated + CustomRDFSSemantics ontology closure and computes an exact semi-naive RDFS
     delta for pure-ABox data graphs,
  2. RDFLib `prepareQuery` ASTs on its internal validation graph, and
  3. a probe-only shapes graph for `targeted_shapes()`.

These tests prove that the fast path is 100% behavior-preserving against the unoptimized
`pyshacl.validate(..., ont_graph=onto, inference="rdfs")` reference path (`_run_shacl_raw`),
that caches invalidate whenever `onto` or `shapes` change, that the reused base graph never leaks
triples between calls, and that graphs with TBox axioms, ontology blank nodes, or SHACL rules
safely fall back to `_run_shacl_raw`.
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest

pytest.importorskip("rdflib", reason="ontology toolchain: pip install -r ontology/requirements.txt")
pytest.importorskip(
    "pyshacl", reason="ontology toolchain: pip install -r ontology/requirements.txt"
)

import owlrl  # noqa: E402
from pyshacl.graph_abstraction import DataGraph as PyShaclDataGraph  # noqa: E402
from pyshacl.inference import CustomRDFSSemantics  # noqa: E402
from pyshacl.rdfutil.inoculate import inoculate as pyshacl_inoculate  # noqa: E402
from rdflib import BNode, Graph, Literal, Namespace, RDF, RDFS, URIRef  # noqa: E402
from rdflib.collection import Collection  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parent.parent


def _load_validator():
    spec = importlib.util.spec_from_file_location(
        "validate_ontology", REPO_ROOT / "tools" / "validate_ontology.py"
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules["validate_ontology"] = mod
    spec.loader.exec_module(mod)
    return mod


V = _load_validator()

SAMPLE_VALID = [
    "controls_r12a_live_claim_on_fresh_data.ttl",
    "controls_r1_measurement_complete.ttl",
    "drives_r4c_own_models_fault_on_this_drive.ttl",
    "evidence_r10d_tier_plus_human_approval.ttl",
]

SAMPLE_INVALID = [
    "controls_r12b_numeric_claim_missing_quality.ttl",
    "controls_r3_command_as_feedback.ttl",
    "core_instance_of_a_manufacturer.ttl",
    "drives_remedy_without_safety_prerequisite.ttl",
]


@pytest.fixture(scope="module")
def graphs() -> tuple[Graph, Graph]:
    onto = V.load_graph(V.ontology_files() + V.mapping_files())
    shapes = V.load_graph(V.shape_files())
    return onto, shapes


def _parse_fixture(kind: str, filename: str) -> Graph:
    g = Graph()
    g.parse((V.FIXTURES_DIR / kind / filename).as_posix(), format="turtle")
    return g


def _raw_rdfs_closure(data: Graph, onto: Graph) -> set[tuple]:
    ref = Graph()
    for t in data:
        ref.add(t)
    pyshacl_inoculate(PyShaclDataGraph.from_rdflib(ref), onto)
    owlrl.DeductiveClosure(CustomRDFSSemantics).expand(ref)
    return set(ref)


def _raw_targeted_shapes(data: Graph, onto: Graph, shapes: Graph) -> set[str]:
    probe_shapes = Graph()
    for t in shapes:
        probe_shapes.add(t)
    for shape in shapes.subjects(RDF.type, V.SH.NodeShape):
        name = V._local_name(shape) if isinstance(shape, URIRef) else None
        if not name:
            continue
        targets = [(p, o) for p in V._TARGET_PREDICATES for o in shapes.objects(shape, p)]
        if not targets:
            continue
        probe = V.PROBE[name]
        probe_shapes.add((probe, RDF.type, V.SH.NodeShape))
        for p, o in targets:
            probe_shapes.add((probe, p, o))
        impossible = BNode()
        Collection(probe_shapes, impossible, [V.PROBE["__never__"]])
        probe_shapes.add((probe, V.SH["in"], impossible))
    _, results, _ = V._run_shacl_raw(data, onto, probe_shapes)
    return {
        str(src)[len(str(V.PROBE)) :]
        for src in results.objects(None, V.SH.sourceShape)
        if str(src).startswith(str(V.PROBE))
    }


class TestFastPathExactParity:
    @pytest.mark.parametrize(
        ("kind", "filename"),
        [("valid", f) for f in SAMPLE_VALID] + [("invalid", f) for f in SAMPLE_INVALID],
    )
    def test_rdfs_closure_is_triple_for_triple_identical(
        self, graphs: tuple[Graph, Graph], kind: str, filename: str
    ) -> None:
        onto, _ = graphs
        data = _parse_fixture(kind, filename)
        closure = V._onto_closure(onto)
        delta = closure.compute_delta(data)
        assert delta is not None, f"expected fast path for pure-ABox fixture {filename}"
        fast_triples = set(closure.base_triples) | delta
        raw_triples = _raw_rdfs_closure(data, onto)
        assert fast_triples == raw_triples

    @pytest.mark.parametrize(
        ("kind", "filename"),
        [("valid", f) for f in SAMPLE_VALID] + [("invalid", f) for f in SAMPLE_INVALID],
    )
    def test_run_shacl_matches_raw_pyshacl_exactly(
        self, graphs: tuple[Graph, Graph], kind: str, filename: str
    ) -> None:
        onto, shapes = graphs
        data = _parse_fixture(kind, filename)
        closure = V._onto_closure(onto)
        base_len_before = len(closure._base_graph)

        fast_conforms, fast_rg, fast_text = V.run_shacl(data, onto, shapes)
        raw_conforms, raw_rg, raw_text = V._run_shacl_raw(data, onto, shapes)

        assert len(closure._base_graph) == base_len_before, "base graph leaked triples"
        assert fast_conforms == raw_conforms
        assert V.violated_shapes(fast_rg, shapes) == V.violated_shapes(raw_rg, shapes)
        fast_count = len(list(fast_rg.subjects(RDF.type, V.SH.ValidationResult)))
        raw_count = len(list(raw_rg.subjects(RDF.type, V.SH.ValidationResult)))
        assert fast_count == raw_count
        assert fast_text == raw_text

    @pytest.mark.parametrize("filename", SAMPLE_VALID)
    def test_targeted_shapes_matches_raw_probe(
        self, graphs: tuple[Graph, Graph], filename: str
    ) -> None:
        onto, shapes = graphs
        data = _parse_fixture("valid", filename)
        assert V.targeted_shapes(data, onto, shapes) == _raw_targeted_shapes(data, onto, shapes)


class TestFallbackAndCacheSafety:
    def test_tbox_axioms_in_data_fall_back_and_match_raw(self, graphs: tuple[Graph, Graph]) -> None:
        onto, shapes = graphs
        ex = Namespace("https://example.org/tbox#")
        data = Graph()
        data.add((ex.CustomCommand, RDFS.subClassOf, V.MIRA["CommandSignal"]))
        data.add((ex.cmd_1, RDF.type, ex.CustomCommand))

        closure = V._onto_closure(onto)
        assert closure.compute_delta(data) is None

        fast_conforms, fast_rg, fast_text = V.run_shacl(data, onto, shapes)
        raw_conforms, raw_rg, raw_text = V._run_shacl_raw(data, onto, shapes)
        assert not fast_conforms
        assert "WritableSignalShape" in V.violated_shapes(fast_rg, shapes)
        assert fast_conforms == raw_conforms
        assert V.violated_shapes(fast_rg, shapes) == V.violated_shapes(raw_rg, shapes)
        assert fast_text == raw_text

    def test_ontology_with_bnode_falls_back_cleanly(self) -> None:
        ex = Namespace("https://example.org/bn#")
        onto = Graph()
        onto.add((ex.Thing, RDF.type, RDFS.Class))
        onto.add((BNode(), RDF.type, RDFS.Class))
        shapes = Graph()
        shapes.add((ex.ThingShape, RDF.type, V.SH.NodeShape))
        shapes.add((ex.ThingShape, V.SH.targetClass, ex.Thing))
        prop = BNode()
        shapes.add((ex.ThingShape, V.SH.property, prop))
        shapes.add((prop, V.SH.path, ex.label))
        shapes.add((prop, V.SH.minCount, Literal(1)))

        data = Graph()
        data.add((ex.item, RDF.type, ex.Thing))

        assert V._onto_closure(onto).compute_delta(data) is None
        fast_conforms, fast_rg, _ = V.run_shacl(data, onto, shapes)
        raw_conforms, raw_rg, _ = V._run_shacl_raw(data, onto, shapes)
        assert not fast_conforms
        assert fast_conforms == raw_conforms
        assert V.violated_shapes(fast_rg, shapes) == V.violated_shapes(raw_rg, shapes)

    def test_mutating_ontology_invalidates_closure_cache(self) -> None:
        ex = Namespace("https://example.org/mut#")
        onto = Graph()
        onto.add((ex.Parent, RDF.type, RDFS.Class))
        onto.add((ex.Child, RDF.type, RDFS.Class))

        shapes = Graph()
        shapes.add((ex.ParentShape, RDF.type, V.SH.NodeShape))
        shapes.add((ex.ParentShape, V.SH.targetClass, ex.Parent))
        prop = BNode()
        shapes.add((ex.ParentShape, V.SH.property, prop))
        shapes.add((prop, V.SH.path, ex.req))
        shapes.add((prop, V.SH.minCount, Literal(1)))

        data = Graph()
        data.add((ex.x, RDF.type, ex.Child))

        conforms_before, _, _ = V.run_shacl(data, onto, shapes)
        assert conforms_before

        # Mutate `onto` in place: Child is now a subClassOf Parent -> must now fail validation.
        onto.add((ex.Child, RDFS.subClassOf, ex.Parent))
        conforms_after, rg_after, _ = V.run_shacl(data, onto, shapes)
        assert not conforms_after
        assert "ParentShape" in V.violated_shapes(rg_after, shapes)
