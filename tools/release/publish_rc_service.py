#!/usr/bin/env python3
"""Build once or reuse a published service image for one RC identity."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Sequence

_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
_DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
_TAG_RE = re.compile(r"^rc-(?:sha-[0-9a-f]{40}|v\d+\.\d+\.\d+-rc\.\d+)$")
_NOT_FOUND_RE = re.compile(
    r"(?:\bmanifest\s+(?:unknown|not found)\b|\bno such manifest\b|"
    r"\bfailed to resolve reference\b[^\n]*:\s*not found\s*$|"
    r"(?:^|\n)ERROR:\s+\S+:\s*not found\s*$|\b404\s+not found\b)",
    re.IGNORECASE | re.MULTILINE,
)


class PublishError(RuntimeError):
    """The RC image could not be safely published or reused."""


def _run(
    command: Sequence[str], *, env: dict[str, str] | None = None
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(command, capture_output=True, text=True, check=False, env=env)


def _registry_digest(image_ref: str) -> str | None:
    """Return a registry manifest digest, None only for a confirmed missing tag."""
    inspected = _run(
        [
            "docker",
            "buildx",
            "imagetools",
            "inspect",
            "--format",
            "{{json .Manifest}}",
            image_ref,
        ]
    )
    if inspected.returncode:
        if _NOT_FOUND_RE.search(inspected.stderr):
            return None
        raise PublishError(
            f"cannot safely determine whether {image_ref} exists; refusing a possible overwrite: "
            f"{inspected.stderr.strip()}"
        )
    try:
        manifest = json.loads(inspected.stdout)
        digest = manifest["digest"]
    except (json.JSONDecodeError, KeyError, TypeError) as exc:
        raise PublishError(
            f"registry returned invalid manifest data for {image_ref}: {exc}"
        ) from exc
    if not isinstance(digest, str) or not _DIGEST_RE.fullmatch(digest):
        raise PublishError(f"registry returned invalid digest for {image_ref}: {digest!r}")
    return digest


def publish_or_reuse(
    *,
    service: str,
    image_repo: str,
    rc_image_tag: str,
    approved_rc_sha: str,
    source_url: str,
    context: str,
    dockerfile: str,
    app_version: str,
    metadata_path: Path,
    digest_path: Path,
) -> str:
    """Return the canonical digest, building only when the identity tag is absent."""
    if not _SHA_RE.fullmatch(approved_rc_sha):
        raise PublishError("approved source SHA must be 40 lowercase hex characters")
    if not _TAG_RE.fullmatch(rc_image_tag):
        raise PublishError(f"invalid write-once RC image tag: {rc_image_tag!r}")
    ghcr_repo = re.fullmatch(r"ghcr\.io/[a-z0-9][a-z0-9._-]*/mira/[a-z0-9][a-z0-9._-]*", image_repo)
    local_test_repo = re.fullmatch(
        r"localhost:\d+/[a-z0-9][a-z0-9._-]*/mira/[a-z0-9][a-z0-9._-]*", image_repo
    )
    if not ghcr_repo and not (
        local_test_repo and os.environ.get("MIRA_ALLOW_LOCAL_RC_REGISTRY") == "1"
    ):
        raise PublishError(f"invalid GHCR service image repository: {image_repo!r}")
    image_ref = f"{image_repo}:{rc_image_tag}"
    metadata_path.parent.mkdir(parents=True, exist_ok=True)
    digest_path.parent.mkdir(parents=True, exist_ok=True)

    digest = _registry_digest(image_ref)
    if digest is not None:
        digest_ref = f"{image_repo}@{digest}"
        pulled = _run(["docker", "pull", "--platform", "linux/amd64", digest_ref])
        if pulled.returncode:
            raise PublishError(
                f"could not pull existing RC digest {digest_ref}: {pulled.stderr.strip()}"
            )
        revision = _run(
            [
                "docker",
                "image",
                "inspect",
                digest_ref,
                "--format",
                '{{ index .Config.Labels "org.opencontainers.image.revision" }}',
            ]
        )
        source = _run(
            [
                "docker",
                "image",
                "inspect",
                digest_ref,
                "--format",
                '{{ index .Config.Labels "org.opencontainers.image.source" }}',
            ]
        )
        if revision.returncode or revision.stdout.strip() != approved_rc_sha:
            raise PublishError(
                f"existing RC identity {image_ref} source SHA {revision.stdout.strip()!r} "
                f"does not match {approved_rc_sha}"
            )
        if source.returncode or source.stdout.strip() != source_url:
            raise PublishError(f"existing RC identity {image_ref} has unexpected source label")
        if _registry_digest(image_ref) != digest:
            raise PublishError(f"existing RC identity {image_ref} changed during verification")
        result = "reused"
    else:
        build_env = os.environ.copy()
        for name in (
            "OTEL_EXPORTER_OTLP_ENDPOINT",
            "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
            "OTEL_EXPORTER_OTLP_HEADERS",
            "OTEL_EXPORTER_OTLP_PROTOCOL",
        ):
            build_env.pop(name, None)
        build_time = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        build = _run(
            [
                "docker",
                "buildx",
                "build",
                "--file",
                dockerfile,
                "--no-cache",
                "--pull",
                "--push",
                "--metadata-file",
                str(metadata_path),
                "--label",
                f"org.opencontainers.image.revision={approved_rc_sha}",
                "--label",
                f"org.opencontainers.image.source={source_url}",
                "--tag",
                image_ref,
                "--build-arg",
                f"MIRA_GIT_SHA={approved_rc_sha}",
                "--build-arg",
                f"MIRA_APP_VERSION={app_version}",
                "--build-arg",
                f"MIRA_BUILD_TIME={build_time}",
                context,
            ],
            env=build_env,
        )
        if build.returncode:
            raise PublishError(f"image build/push failed for {service}: {build.stderr.strip()}")
        try:
            metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
            digest = metadata["containerimage.digest"]
        except (OSError, json.JSONDecodeError, KeyError, TypeError) as exc:
            raise PublishError(f"missing Buildx digest metadata for {service}: {exc}") from exc
        if not isinstance(digest, str) or not _DIGEST_RE.fullmatch(digest):
            raise PublishError(f"Buildx returned invalid digest for {service}: {digest!r}")
        published_digest = _registry_digest(image_ref)
        if published_digest != digest:
            raise PublishError(
                f"published RC identity digest mismatch for {service}: "
                f"build={digest!r}, registry={published_digest!r}"
            )
        result = "built"

    digest_path.write_text(
        json.dumps({"service": service, "digest": digest}, separators=(",", ":")),
        encoding="utf-8",
    )
    print(f"{result}: {image_ref}@{digest}")
    return digest


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    for name in (
        "service",
        "image-repo",
        "rc-image-tag",
        "approved-rc-sha",
        "source-url",
        "context",
        "dockerfile",
        "app-version",
        "metadata-path",
        "digest-path",
    ):
        parser.add_argument(f"--{name}", required=True)
    args = parser.parse_args(argv)
    try:
        publish_or_reuse(
            service=args.service,
            image_repo=args.image_repo,
            rc_image_tag=args.rc_image_tag,
            approved_rc_sha=args.approved_rc_sha,
            source_url=args.source_url,
            context=args.context,
            dockerfile=args.dockerfile,
            app_version=args.app_version,
            metadata_path=Path(args.metadata_path),
            digest_path=Path(args.digest_path),
        )
    except (PublishError, OSError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
