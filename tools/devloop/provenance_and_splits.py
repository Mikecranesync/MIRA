"""Data Split Contamination Firewall & SLSA-Style Model/Asset Provenance (Spec v1.1 F5).

Enforces three strictly separated scopes (`TRAINING`, `DEVELOPMENT`, `INDEPENDENT_EVAL`)
and SLSA-style immutable provenance:
1. Content SHA-256, recursive magic-byte `.tar`/`.tar.gz`/`.zip` archive inspection up to
   depth 3 (catching even renamed extensionless nested archives), normalized text hashes,
   word-shingle Jaccard near-duplicate detection (catches paraphrases), and grouped split
   isolation (`speaker_id`, `script_family_id`, `parent_recording_id`, `manual_family_id`).
2. Never opens real `holdout_100_sealed`; rejects any path mentioning sealed tokens and
   verifies boundary controls using synthetic stand-ins without exposing sealed text.
3. Pins every model, tokenizer, voice, and noise asset to a 40-hex immutable commit
   revision, actual file SHA-256 on disk, and verified Apache-2.0 or MIT license text
   (matching `AGENTS.md` Hard Constraint #1 / PRD §4 — never trusting metadata labels alone).
"""

from __future__ import annotations

import hashlib
import io
import re
import tarfile
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

VALID_SCOPES: frozenset[str] = frozenset({"TRAINING", "DEVELOPMENT", "INDEPENDENT_EVAL"})
KNOWN_DEVELOPMENT_BASENAMES: frozenset[str] = frozenset(
    {
        "fixtures.json",
        "alldata_50_cases.json",
        "unseen_30_questions.json",
        "unseen_30_answer_key.sealed.json",
    }
)
FORBIDDEN_SEALED_PATH_TOKENS: tuple[str, ...] = ("holdout_100", "holdout_100_sealed")
HEX_40_RE = re.compile(r"^[0-9a-f]{40}$")

# AGENTS.md Hard Constraint #1 / PRD §4: Apache 2.0 or MIT ONLY
PERMISSIVE_LICENSE_SIGNATURES: dict[str, tuple[str, ...]] = {
    "Apache-2.0": ("apache license", "version 2.0"),
    "MIT": ("permission is hereby granted, free of charge", "without restriction"),
}
RESTRICTIVE_LICENSE_PHRASES: tuple[str, ...] = (
    "non-commercial use only",
    "research use only",
    "no commercial",
    "monthly active users",
    "proprietary and confidential",
    "all rights reserved — redistribution prohibited",
)


class ProvenanceOrContaminationError(RuntimeError):
    """Raised when split separation, manifest declaration, digest, or license verification fails."""


@dataclass(frozen=True)
class ExampleRecord:
    """Single dataset item metadata used for grouped & near-duplicate overlap checks."""

    example_id: str
    scope: str
    text: str
    speaker_id: str = ""
    script_family_id: str = ""
    parent_recording_id: str = ""
    manual_family_id: str = ""
    parent_id: str = ""
    generator_id: str = ""
    seed: int = 0
    rights_basis: str = ""


@dataclass(frozen=True)
class ArtifactProvenanceEntry:
    """SLSA-style immutable dependency declaration for a model, dataset, voice, or noise asset."""

    artifact_id: str
    kind: str
    scope: str
    file_path: Path
    upstream_repo: str
    immutable_revision: str
    expected_sha256: str
    declared_license_spdx: str
    license_file_path: Path
    expected_license_sha256: str


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    return sha256_bytes(path.read_bytes())


def normalize_text(text: str) -> str:
    collapsed = re.sub(r"[^a-z0-9]+", " ", text.lower()).strip()
    return re.sub(r"\s+", " ", collapsed)


def word_shingles(text: str, k: int = 3) -> frozenset[str]:
    tokens = normalize_text(text).split()
    if not tokens:
        return frozenset()
    if len(tokens) < k:
        return frozenset({" ".join(tokens)})
    return frozenset(" ".join(tokens[i : i + k]) for i in range(len(tokens) - k + 1))


def jaccard_similarity(a: frozenset[str], b: frozenset[str]) -> float:
    if not a or not b:
        return 0.0
    union = len(a | b)
    return (len(a & b) / float(union)) if union > 0 else 0.0


def _collect_bytes_and_nested_archives(raw: bytes, *, depth: int, max_depth: int = 3) -> set[str]:
    digests = {sha256_bytes(raw)}
    if depth >= max_depth or not raw:
        return digests

    # Magic-byte detection (works even if archive was renamed without .zip/.tar.gz suffix!)
    is_zip = raw[:4] == b"PK\x03\x04"
    is_gzip_or_tar = raw[:2] == b"\x1f\x8b" or (len(raw) > 262 and raw[257:262] == b"ustar")

    if is_zip:
        try:
            with zipfile.ZipFile(io.BytesIO(raw), mode="r") as zf:
                for info in zf.infolist():
                    if not info.is_dir():
                        child = zf.read(info.filename)
                        digests |= _collect_bytes_and_nested_archives(
                            child, depth=depth + 1, max_depth=max_depth
                        )
        except zipfile.BadZipFile:
            pass
    elif is_gzip_or_tar:
        try:
            with tarfile.open(fileobj=io.BytesIO(raw), mode="r:*") as tf:
                for member in tf.getmembers():
                    if member.isfile():
                        extracted = tf.extractfile(member)
                        if extracted is not None:
                            child = extracted.read()
                            digests |= _collect_bytes_and_nested_archives(
                                child, depth=depth + 1, max_depth=max_depth
                            )
        except tarfile.TarError:
            pass
    return digests


def collect_file_and_archive_digests(path: Path) -> set[str]:
    """Return raw SHA-256 of `path` plus recursive archive members detected by magic bytes."""
    return _collect_bytes_and_nested_archives(path.read_bytes(), depth=0, max_depth=3)


def verify_artifact_provenance(entry: ArtifactProvenanceEntry) -> dict[str, Any]:
    """Verify SLSA digest, 40-hex revision pin, and actual upstream Apache-2.0/MIT license text."""
    if entry.scope not in VALID_SCOPES:
        raise ProvenanceOrContaminationError(f"Invalid scope {entry.scope!r}")
    for tok in FORBIDDEN_SEALED_PATH_TOKENS:
        if tok in str(entry.file_path).lower():
            raise ProvenanceOrContaminationError(
                f"Access to real sealed evaluation path prohibited: {entry.file_path}"
            )
    if not HEX_40_RE.match(entry.immutable_revision):
        raise ProvenanceOrContaminationError(
            f"Artifact {entry.artifact_id!r} revision {entry.immutable_revision!r} is not an immutable 40-hex SHA."
        )
    if not entry.file_path.is_file():
        raise ProvenanceOrContaminationError(
            f"Artifact {entry.artifact_id!r} missing on disk: {entry.file_path}"
        )
    actual_sha = sha256_file(entry.file_path)
    if actual_sha != entry.expected_sha256:
        raise ProvenanceOrContaminationError(
            f"Artifact {entry.artifact_id!r} byte digest mismatch: expected {entry.expected_sha256}, got {actual_sha}"
        )

    if entry.declared_license_spdx not in PERMISSIVE_LICENSE_SIGNATURES:
        raise ProvenanceOrContaminationError(
            f"Artifact {entry.artifact_id!r} declared disallowed license {entry.declared_license_spdx!r} "
            "(repository policy allows Apache-2.0 or MIT only)."
        )
    if not entry.license_file_path.is_file():
        raise ProvenanceOrContaminationError(
            f"Artifact {entry.artifact_id!r} missing upstream license text file: {entry.license_file_path}"
        )
    lic_bytes = entry.license_file_path.read_bytes()
    actual_lic_sha = sha256_bytes(lic_bytes)
    if actual_lic_sha != entry.expected_license_sha256:
        raise ProvenanceOrContaminationError(
            f"Artifact {entry.artifact_id!r} license text digest mismatch."
        )

    lic_text_lower = lic_bytes.decode("utf-8", errors="replace").lower()
    for bad_phrase in RESTRICTIVE_LICENSE_PHRASES:
        if bad_phrase in lic_text_lower:
            raise ProvenanceOrContaminationError(
                f"Artifact {entry.artifact_id!r} license text contains restrictive clause {bad_phrase!r} "
                f"despite metadata label {entry.declared_license_spdx!r}."
            )
    required_clauses = PERMISSIVE_LICENSE_SIGNATURES[entry.declared_license_spdx]
    if not all(clause in lic_text_lower for clause in required_clauses):
        raise ProvenanceOrContaminationError(
            f"Artifact {entry.artifact_id!r} license text does not match authentic {entry.declared_license_spdx} terms."
        )

    return {
        "artifact_id": entry.artifact_id,
        "kind": entry.kind,
        "scope": entry.scope,
        "revision": entry.immutable_revision,
        "sha256": actual_sha,
        "license_spdx": entry.declared_license_spdx,
        "license_sha256": actual_lic_sha,
    }


def verify_training_admission(
    *,
    manifest_entries: list[ArtifactProvenanceEntry],
    candidate_training_files: list[Path],
    protected_file_digests: set[str],
    training_examples: list[ExampleRecord],
    protected_eval_hashes_and_shingles: list[dict[str, Any]],
    near_dup_jaccard_threshold: float = 0.55,
) -> dict[str, Any]:
    """Curator gate rejecting undeclared files, renamed/archived copies, paraphrases & sibling groups."""
    verified_manifest = [verify_artifact_provenance(e) for e in manifest_entries]
    declared_training_paths = {
        e.file_path.resolve() for e in manifest_entries if e.scope == "TRAINING"
    }

    overlap_counts = {
        "undeclared_files": 0,
        "known_dev_files_in_training": 0,
        "binary_or_archive_digest_collisions": 0,
        "exact_or_normalized_text_collisions": 0,
        "near_duplicate_paraphrases": 0,
        "shared_group_lineage_collisions": 0,
        "missing_synthetic_provenance_fields": 0,
    }

    for cand_path in candidate_training_files:
        for tok in FORBIDDEN_SEALED_PATH_TOKENS:
            if tok in str(cand_path).lower():
                raise ProvenanceOrContaminationError(
                    f"Real sealed holdout path rejected before reading: {cand_path}"
                )
        if cand_path.name in KNOWN_DEVELOPMENT_BASENAMES:
            overlap_counts["known_dev_files_in_training"] += 1
        if cand_path.resolve() not in declared_training_paths:
            overlap_counts["undeclared_files"] += 1
        if cand_path.is_file():
            file_digests = collect_file_and_archive_digests(cand_path)
            if file_digests & protected_file_digests:
                overlap_counts["binary_or_archive_digest_collisions"] += 1

    for ex in training_examples:
        if ex.scope != "TRAINING":
            raise ProvenanceOrContaminationError(
                f"Non-TRAINING example {ex.example_id!r} ({ex.scope}) passed into training pool."
            )
        if not (ex.parent_id.strip() and ex.generator_id.strip() and ex.rights_basis.strip()):
            overlap_counts["missing_synthetic_provenance_fields"] += 1

        norm_sha = sha256_bytes(normalize_text(ex.text).encode("utf-8"))
        ex_shingles = word_shingles(ex.text, k=3)
        ex_shingle_hashes = frozenset(sha256_bytes(s.encode("utf-8")) for s in ex_shingles)

        for prot in protected_eval_hashes_and_shingles:
            if norm_sha == prot["normalized_text_sha256"]:
                overlap_counts["exact_or_normalized_text_collisions"] += 1
                continue
            sim = jaccard_similarity(ex_shingle_hashes, prot["shingle_sha256_set"])
            if sim >= near_dup_jaccard_threshold:
                overlap_counts["near_duplicate_paraphrases"] += 1
            for group_key in (
                "speaker_id",
                "script_family_id",
                "parent_recording_id",
                "manual_family_id",
            ):
                train_val = getattr(ex, group_key, "").strip()
                prot_val = str(prot.get(group_key, "")).strip()
                if train_val and prot_val and train_val == prot_val:
                    overlap_counts["shared_group_lineage_collisions"] += 1

    total_violations = sum(overlap_counts.values())
    if total_violations > 0:
        raise ProvenanceOrContaminationError(
            f"Training admission blocked by {total_violations} contamination/provenance violation(s): "
            f"{overlap_counts}"
        )

    return {
        "admitted": True,
        "verified_artifact_count": len(verified_manifest),
        "training_example_count": len(training_examples),
        "overlap_counts": overlap_counts,
        "manifest": verified_manifest,
    }


def build_protected_eval_fingerprint(ex: ExampleRecord) -> dict[str, Any]:
    """Create a zero-plaintext fingerprint of a dev/sealed example for overlap screening."""
    shingles = word_shingles(ex.text, k=3)
    return {
        "scope": ex.scope,
        "normalized_text_sha256": sha256_bytes(normalize_text(ex.text).encode("utf-8")),
        "shingle_sha256_set": frozenset(sha256_bytes(s.encode("utf-8")) for s in shingles),
        "speaker_id": ex.speaker_id,
        "script_family_id": ex.script_family_id,
        "parent_recording_id": ex.parent_recording_id,
        "manual_family_id": ex.manual_family_id,
    }
