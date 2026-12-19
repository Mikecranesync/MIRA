"""Offline evaluation harness, 99-scenario F6 suite, G2 timing rehearsal & manifest runner (W8)."""

from __future__ import annotations

from .f6_99_scenarios import (
    FROZEN_FAMILIES,
    F6OfflineEvalReport,
    PreRegisteredSamplingFrame,
    ScenarioDefinition,
    ScenarioTrialVerdict,
    build_99_offline_scenarios,
    clopper_pearson_upper,
    run_f6_99_offline_suite,
)
from .rehearsal_g2_timing import (
    ADJUSTED_AT03_STATUS,
    FAIL_THRESHOLD_DURATION_S,
    HARD_HANGUP_CEILING_S,
    MAX_ON_CALL_DURATION_S,
    G2BlockSpec,
    G2RehearsalReport,
    evaluate_g2_timing_budget,
    run_g2_timed_audio_rehearsal,
)
from .run_offline_suite import (
    MANIFEST_SCHEMA_VERSION,
    build_g1_eval_manifest,
    verify_manifest_integrity,
    write_g1_eval_manifest,
)

__all__ = [
    "ADJUSTED_AT03_STATUS",
    "FAIL_THRESHOLD_DURATION_S",
    "FROZEN_FAMILIES",
    "F6OfflineEvalReport",
    "G2BlockSpec",
    "G2RehearsalReport",
    "HARD_HANGUP_CEILING_S",
    "MANIFEST_SCHEMA_VERSION",
    "MAX_ON_CALL_DURATION_S",
    "PreRegisteredSamplingFrame",
    "ScenarioDefinition",
    "ScenarioTrialVerdict",
    "build_99_offline_scenarios",
    "build_g1_eval_manifest",
    "clopper_pearson_upper",
    "evaluate_g2_timing_budget",
    "run_f6_99_offline_suite",
    "run_g2_timed_audio_rehearsal",
    "verify_manifest_integrity",
    "write_g1_eval_manifest",
]
