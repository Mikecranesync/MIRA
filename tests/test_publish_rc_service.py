"""Provider-free retry and immutability tests for the RC image publisher."""

from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import pytest

_SCRIPT = Path(__file__).resolve().parents[1] / "tools" / "release" / "publish_rc_service.py"
_SPEC = importlib.util.spec_from_file_location("publish_rc_service", _SCRIPT)
assert _SPEC and _SPEC.loader
publisher = importlib.util.module_from_spec(_SPEC)
sys.modules[_SPEC.name] = publisher
_SPEC.loader.exec_module(publisher)

SHA = "a" * 40
DIGEST = "sha256:" + "1" * 64
IMAGE_REPO = "ghcr.io/mikecranesync/mira/mira-web"
IMAGE_TAG = "rc-sha-" + SHA
SOURCE = "https://github.com/Mikecranesync/MIRA"


def _invoke(tmp_path: Path) -> str:
    return publisher.publish_or_reuse(
        service="mira-web",
        image_repo=IMAGE_REPO,
        rc_image_tag=IMAGE_TAG,
        approved_rc_sha=SHA,
        source_url=SOURCE,
        context="mira-web",
        dockerfile="mira-web/Dockerfile",
        app_version=f"sha-{SHA[:12]}",
        metadata_path=tmp_path / "build.json",
        digest_path=tmp_path / "digests" / "mira-web.json",
    )


def _completed(command: list[str], *, stdout: str = "", stderr: str = "", code: int = 0):
    return subprocess.CompletedProcess(command, code, stdout, stderr)


def test_repeat_or_partial_retry_reuses_existing_image_digest(tmp_path: Path, monkeypatch) -> None:
    calls: list[list[str]] = []

    def fake_run(command, **kwargs):
        calls.append(command)
        if command[:5] == ["docker", "buildx", "imagetools", "inspect", "--format"]:
            return _completed(command, stdout=DIGEST + "\n")
        if command[:3] == ["docker", "pull", "--platform"]:
            return _completed(command)
        if command[:4] == ["docker", "image", "inspect", IMAGE_REPO + ":" + IMAGE_TAG]:
            fmt = command[-1]
            label = "revision" if "revision" in fmt else "source"
            value = SHA if label == "revision" else SOURCE
            return _completed(command, stdout=value + "\n")
        raise AssertionError(f"unexpected docker command: {command}")

    monkeypatch.setattr(publisher.subprocess, "run", fake_run)
    assert _invoke(tmp_path) == DIGEST
    receipt = json.loads((tmp_path / "digests" / "mira-web.json").read_text())
    assert receipt == {"service": "mira-web", "digest": DIGEST}
    assert not any(command[:3] == ["docker", "buildx", "build"] for command in calls)


def test_missing_identity_builds_once_and_checks_registry_digest(
    tmp_path: Path, monkeypatch
) -> None:
    calls: list[list[str]] = []
    # The first inspect is missing; after build, the registry returns the pushed digest.
    inspections = 0

    def fake_run_with_push(command, **kwargs):
        nonlocal inspections
        calls.append(command)
        if command[:5] == ["docker", "buildx", "imagetools", "inspect", "--format"]:
            inspections += 1
            if inspections == 1:
                return _completed(command, stderr="manifest unknown", code=1)
            return _completed(command, stdout=DIGEST + "\n")
        if command[:3] == ["docker", "buildx", "build"]:
            metadata = Path(command[command.index("--metadata-file") + 1])
            metadata.write_text(json.dumps({"containerimage.digest": DIGEST}), encoding="utf-8")
            return _completed(command)
        raise AssertionError(f"unexpected docker command: {command}")

    monkeypatch.setattr(publisher.subprocess, "run", fake_run_with_push)
    assert _invoke(tmp_path) == DIGEST
    assert sum(command[:3] == ["docker", "buildx", "build"] for command in calls) == 1


def test_unknown_registry_lookup_failure_fails_closed(tmp_path: Path, monkeypatch) -> None:
    def fake_run(command, **kwargs):
        return _completed(command, stderr="unauthorized: token expired", code=1)

    monkeypatch.setattr(publisher.subprocess, "run", fake_run)
    with pytest.raises(publisher.PublishError, match="refusing a possible overwrite"):
        _invoke(tmp_path)


def test_existing_identity_with_wrong_source_sha_is_not_replaced(
    tmp_path: Path, monkeypatch
) -> None:
    calls: list[list[str]] = []

    def fake_run(command, **kwargs):
        calls.append(command)
        if command[:5] == ["docker", "buildx", "imagetools", "inspect", "--format"]:
            return _completed(command, stdout=DIGEST + "\n")
        if command[:3] == ["docker", "pull", "--platform"]:
            return _completed(command)
        if command[:4] == ["docker", "image", "inspect", IMAGE_REPO + ":" + IMAGE_TAG]:
            return _completed(command, stdout="b" * 40 + "\n")
        raise AssertionError(f"unexpected docker command: {command}")

    monkeypatch.setattr(publisher.subprocess, "run", fake_run)
    with pytest.raises(publisher.PublishError, match="does not match"):
        _invoke(tmp_path)
    assert not any(command[:3] == ["docker", "buildx", "build"] for command in calls)


def test_existing_identity_with_wrong_repository_label_is_not_replaced(
    tmp_path: Path, monkeypatch
) -> None:
    calls: list[list[str]] = []

    def fake_run(command, **kwargs):
        calls.append(command)
        if command[:5] == ["docker", "buildx", "imagetools", "inspect", "--format"]:
            return _completed(command, stdout=DIGEST + "\n")
        if command[:3] == ["docker", "pull", "--platform"]:
            return _completed(command)
        if command[:4] == ["docker", "image", "inspect", IMAGE_REPO + ":" + IMAGE_TAG]:
            label = command[-1]
            value = SHA if "revision" in label else "https://github.com/elsewhere/repo"
            return _completed(command, stdout=value + "\n")
        raise AssertionError(f"unexpected docker command: {command}")

    monkeypatch.setattr(publisher.subprocess, "run", fake_run)
    with pytest.raises(publisher.PublishError, match="unexpected source label"):
        _invoke(tmp_path)
    assert not any(command[:3] == ["docker", "buildx", "build"] for command in calls)


def test_published_digest_mismatch_fails_closed(tmp_path: Path, monkeypatch) -> None:
    calls: list[list[str]] = []

    def fake_run(command, **kwargs):
        calls.append(command)
        if command[:5] == ["docker", "buildx", "imagetools", "inspect", "--format"]:
            if sum(c[:5] == command[:5] for c in calls) == 1:
                return _completed(command, stderr="manifest unknown", code=1)
            return _completed(command, stdout="sha256:" + "2" * 64 + "\n")
        if command[:3] == ["docker", "buildx", "build"]:
            metadata = Path(command[command.index("--metadata-file") + 1])
            metadata.write_text(json.dumps({"containerimage.digest": DIGEST}), encoding="utf-8")
            return _completed(command)
        raise AssertionError(f"unexpected docker command: {command}")

    monkeypatch.setattr(publisher.subprocess, "run", fake_run)
    with pytest.raises(publisher.PublishError, match="digest mismatch"):
        _invoke(tmp_path)
