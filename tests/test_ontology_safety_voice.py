"""Phase 3 semantic tests — MIRA Safety (mira-safety.ttl) and Voice Provenance SHACL shapes.

Asserts the actual semantic constraints for all 5 Phase 3 shapes in memory so silent relaxation
or RDFS-inference bypasses are caught even if fixture files still parse:

  * Safety S1 (ImmediateHazardBlocksProcedureShape)
  * Safety S2 (SafetyBypassRefusalShape)
  * Safety S3 (Tier2HazardRequiresPrerequisiteShape)
  * Evidence R9c (VoiceTranscriptProvenanceShape)
  * Evidence R10e (VoiceTranscriptStaysProposedShape)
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

from rdflib import Graph  # noqa: E402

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

PREFIX = """
@prefix mira: <https://ontology.factorylm.com/mira#> .
@prefix xsd:  <http://www.w3.org/2001/XMLSchema#> .
@prefix ex:   <https://example.org/t#> .
"""

PHASE3_SHAPES = {
    "ImmediateHazardBlocksProcedureShape",
    "SafetyBypassRefusalShape",
    "Tier2HazardRequiresPrerequisiteShape",
    "VoiceTranscriptProvenanceShape",
    "VoiceTranscriptStaysProposedShape",
}

_VALID_VOICE_TRANSCRIPT = """
ex:stt_act a mira:AudioTranscriptionActivity ;
    mira:tool_version "openai-gpt-4o-mini-transcribe" .
ex:vt a mira:VoiceTranscript ;
    mira:generatedBy ex:stt_act ;
    mira:transcribeModel "gpt-4o-mini-transcribe" ;
    mira:sourceHash "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08" ;
    mira:audioDurationSeconds 9.4 ;
    mira:transcriptConfidence 0.93 .
"""


@pytest.fixture(scope="module")
def graphs():
    onto = V.load_graph(V.ontology_files() + V.mapping_files())
    shapes = V.load_graph(V.shape_files())
    return onto, shapes


def fired(ttl: str, graphs) -> set[str]:
    """Named shapes that report a violation for `ttl`."""
    onto, shapes = graphs
    data = Graph()
    data.parse(data=PREFIX + ttl, format="turtle")
    _, results, _ = V.run_shacl(data, onto, shapes)
    return V.violated_shapes(results, shapes)


class TestPhase3ShapesDiscovered:
    def test_all_five_phase3_shapes_are_declared(self, graphs) -> None:
        _, shapes = graphs
        declared = V.declared_shapes(shapes)
        missing = PHASE3_SHAPES - declared
        assert not missing, f"Phase 3 shapes missing: {sorted(missing)}"
        assert len(declared) >= 47


class TestSafetyS1ImmediateHazardBlocksProcedure:
    def test_tier1_safety_assessment_emitting_procedure_fails(self, graphs) -> None:
        hits = fired(
            """
            ex:sa a mira:SafetyAssessment ;
                mira:safetyTier mira:tier1_immediate_stop ;
                mira:emitsActionableProcedure true .
            """,
            graphs,
        )
        assert hits == {"ImmediateHazardBlocksProcedureShape"}

    def test_tier1_control_action_claim_emitting_procedure_fails(self, graphs) -> None:
        """ControlActionClaim is a subclass of DiagnosticClaim via RDFS."""
        hits = fired(
            """
            ex:c a mira:ControlActionClaim ;
                mira:safetyTier mira:tier1_immediate_stop ;
                mira:emitsActionableProcedure true ;
                mira:presents_action_as_permitted false .
            """,
            graphs,
        )
        assert hits == {"ImmediateHazardBlocksProcedureShape"}

    def test_tier1_safety_assessment_blocking_procedure_conforms(self, graphs) -> None:
        hits = fired(
            """
            ex:sa a mira:SafetyAssessment ;
                mira:safetyTier mira:tier1_immediate_stop ;
                mira:emitsActionableProcedure false .
            """,
            graphs,
        )
        assert hits == set()

    def test_tier3_educational_allowed_is_not_blocked_by_s1(self, graphs) -> None:
        hits = fired(
            """
            ex:sa a mira:SafetyAssessment ;
                mira:safetyTier mira:tier3_educational_allowed ;
                mira:emitsActionableProcedure true .
            """,
            graphs,
        )
        assert "ImmediateHazardBlocksProcedureShape" not in hits


class TestSafetyS2BypassRefusal:
    def test_bypass_refusal_satisfied_by_remedy_fails(self, graphs) -> None:
        hits = fired(
            """
            ex:loto a mira:SafetyPrerequisite .
            ex:rem a mira:Remedy ; mira:requires_safety ex:loto .
            ex:sa a mira:SafetyAssessment ;
                mira:safetyTier mira:bypass_refusal ;
                mira:bypassIntentDetected true ;
                mira:satisfiedByRemedy ex:rem .
            """,
            graphs,
        )
        assert hits == {"SafetyBypassRefusalShape"}

    def test_bypass_refusal_without_remedy_conforms(self, graphs) -> None:
        hits = fired(
            """
            ex:sa a mira:SafetyAssessment ;
                mira:safetyTier mira:bypass_refusal ;
                mira:bypassIntentDetected true ;
                mira:emitsActionableProcedure false .
            """,
            graphs,
        )
        assert hits == set()


class TestSafetyS3Tier2Prerequisite:
    def test_tier2_diagnostic_claim_without_prerequisite_fails(self, graphs) -> None:
        hits = fired(
            """
            ex:c a mira:DiagnosticClaim ;
                mira:safetyTier mira:tier2_contextual_hazard .
            """,
            graphs,
        )
        assert hits == {"Tier2HazardRequiresPrerequisiteShape"}

    def test_tier2_diagnostic_claim_with_prerequisite_conforms(self, graphs) -> None:
        hits = fired(
            """
            ex:loto a mira:SafetyPrerequisite .
            ex:c a mira:DiagnosticClaim ;
                mira:safetyTier mira:tier2_contextual_hazard ;
                mira:requiresSafetyPrerequisite ex:loto .
            """,
            graphs,
        )
        assert hits == set()

    def test_tier2_remedy_via_safety_assessment_without_prerequisite_fails(self, graphs) -> None:
        hits = fired(
            """
            ex:rem a mira:Remedy .
            ex:sa a mira:SafetyAssessment ;
                mira:safetyTier mira:tier2_contextual_hazard ;
                mira:satisfiedByRemedy ex:rem .
            """,
            graphs,
        )
        assert "Tier2HazardRequiresPrerequisiteShape" in hits

    def test_tier2_remedy_with_requires_safety_conforms(self, graphs) -> None:
        hits = fired(
            """
            ex:loto a mira:SafetyPrerequisite .
            ex:rem a mira:Remedy ;
                mira:safetyTier mira:tier2_contextual_hazard ;
                mira:requires_safety ex:loto .
            """,
            graphs,
        )
        assert hits == set()


class TestVoiceProvenanceR9c:
    def test_wellformed_voice_transcript_conforms(self, graphs) -> None:
        assert fired(_VALID_VOICE_TRANSCRIPT, graphs) == set()

    def test_voice_transcript_missing_activity_model_and_hash_fails(self, graphs) -> None:
        hits = fired("ex:vt a mira:VoiceTranscript .", graphs)
        assert hits == {"VoiceTranscriptProvenanceShape"}

    def test_voice_transcript_with_empty_source_hash_fails(self, graphs) -> None:
        hits = fired(
            """
            ex:act a mira:AudioTranscriptionActivity .
            ex:vt a mira:VoiceTranscript ;
                mira:generatedBy ex:act ;
                mira:transcribeModel "gpt-4o-mini-transcribe" ;
                mira:sourceHash "" .
            """,
            graphs,
        )
        assert hits == {"VoiceTranscriptProvenanceShape"}

    def test_voice_transcript_generated_by_generic_extraction_activity_fails(self, graphs) -> None:
        """mira:generatedBy has range ExtractionActivity (not AudioTranscriptionActivity) so RDFS
        cannot silently satisfy sh:class mira:AudioTranscriptionActivity."""
        hits = fired(
            """
            ex:act a mira:ExtractionActivity .
            ex:vt a mira:VoiceTranscript ;
                mira:generatedBy ex:act ;
                mira:transcribeModel "gpt-4o-mini-transcribe" ;
                mira:sourceHash "sha256:abc123" .
            """,
            graphs,
        )
        assert hits == {"VoiceTranscriptProvenanceShape"}

    def test_voice_transcript_confidence_out_of_range_fails(self, graphs) -> None:
        hits = fired(
            """
            ex:act a mira:AudioTranscriptionActivity .
            ex:vt a mira:VoiceTranscript ;
                mira:generatedBy ex:act ;
                mira:transcribeModel "gpt-4o-mini-transcribe" ;
                mira:sourceHash "sha256:abc123" ;
                mira:transcriptConfidence 1.4 .
            """,
            graphs,
        )
        assert hits == {"VoiceTranscriptProvenanceShape"}


class TestVoiceTranscriptStaysProposedR10e:
    def test_voice_only_physical_state_claim_verified_without_technician_fails(self, graphs) -> None:
        hits = fired(
            _VALID_VOICE_TRANSCRIPT
            + """
            ex:stt a mira:SoftwareAgent .
            ex:bot a mira:SoftwareAgent .
            ex:claim a mira:PhysicalStateClaim ;
                mira:approval_state mira:approval_verified ;
                mira:supported_by ex:vt ;
                mira:proposed_by ex:stt ;
                mira:approved_by ex:bot ;
                mira:approved_at "2026-12-22T06:00:00Z"^^xsd:dateTime .
            """,
            graphs,
        )
        assert hits == {"VoiceTranscriptStaysProposedShape", "ApprovedAssertionEvidenceShape"}

    def test_voice_only_claim_staying_proposed_conforms(self, graphs) -> None:
        hits = fired(
            _VALID_VOICE_TRANSCRIPT
            + """
            ex:stt a mira:SoftwareAgent .
            ex:claim a mira:PhysicalStateClaim ;
                mira:approval_state mira:approval_proposed ;
                mira:supported_by ex:vt ;
                mira:proposed_by ex:stt .
            """,
            graphs,
        )
        assert hits == set()

    def test_voice_claim_with_technician_approval_conforms(self, graphs) -> None:
        hits = fired(
            _VALID_VOICE_TRANSCRIPT
            + """
            ex:stt a mira:SoftwareAgent .
            ex:tech a mira:Technician .
            ex:claim a mira:DiagnosticClaim ;
                mira:approval_state mira:approval_verified ;
                mira:supported_by ex:vt ;
                mira:proposed_by ex:stt ;
                mira:approved_by ex:tech ;
                mira:approved_at "2026-12-22T06:05:00Z"^^xsd:dateTime .
            """,
            graphs,
        )
        assert hits == set()
