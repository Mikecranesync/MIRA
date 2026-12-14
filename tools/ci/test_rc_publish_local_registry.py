#!/usr/bin/env python3
"""Exercise RC build-once and reuse against a disposable local OCI registry."""

from __future__ import annotations

import importlib.util
import json
import os
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
import uuid
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "tools" / "release" / "publish_rc_service.py"
SPEC = importlib.util.spec_from_file_location("publish_rc_service_integration", SCRIPT)
assert SPEC and SPEC.loader
PUBLISHER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PUBLISHER)

APPROVED_SHA = "a" * 40
SOURCE_URL = "https://github.com/Mikecranesync/MIRA"


def _run(command: list[str], *, check: bool = True, timeout: int = 120) -> str:
    result = subprocess.run(command, capture_output=True, text=True, check=False, timeout=timeout)
    if check and result.returncode:
        raise RuntimeError(
            f"command failed ({result.returncode}): {' '.join(command)}\n{result.stderr.strip()}"
        )
    return result.stdout.strip()


def _available_port() -> int:
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return int(listener.getsockname()[1])


def _wait_registry(port: int) -> None:
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/v2/", timeout=1) as response:
                if response.status == 200:
                    return
        except urllib.error.URLError:
            time.sleep(0.25)
    raise TimeoutError("local OCI registry did not start within 45 seconds")


def main() -> None:
    suffix = uuid.uuid4().hex[:12]
    registry_name = f"rc-publisher-registry-{suffix}"
    builder_name = f"rc-publisher-builder-{suffix}"
    port = _available_port()
    image_repo = f"localhost:{port}/mikecranesync/mira/mira-web"
    image_tag = f"rc-sha-{APPROVED_SHA}"

    with tempfile.TemporaryDirectory(prefix="rc-publisher-integration-") as temp_dir:
        task_dir = Path(temp_dir)
        context = task_dir / "context"
        context.mkdir()
        (context / "payload.txt").write_text("RC publisher integration fixture\n", encoding="utf-8")
        (context / "Dockerfile").write_text(
            "FROM scratch\n"
            "ARG MIRA_GIT_SHA\n"
            "ARG MIRA_APP_VERSION\n"
            "ARG MIRA_BUILD_TIME\n"
            "COPY payload.txt /payload.txt\n",
            encoding="utf-8",
        )
        buildkit_config = task_dir / "buildkitd.toml"
        buildkit_config.write_text(
            f'[registry."localhost:{port}"]\nhttp = true\n', encoding="utf-8"
        )

        try:
            _run(
                [
                    "docker",
                    "run",
                    "--detach",
                    "--rm",
                    "--name",
                    registry_name,
                    "--publish",
                    f"127.0.0.1:{port}:5000",
                    "registry:2",
                ],
                timeout=300,
            )
            _wait_registry(port)
            _run(
                [
                    "docker",
                    "buildx",
                    "create",
                    "--name",
                    builder_name,
                    "--driver",
                    "docker-container",
                    "--driver-opt",
                    "network=host",
                    "--config",
                    str(buildkit_config),
                    "--use",
                ],
                timeout=120,
            )
            _run(["docker", "buildx", "inspect", "--bootstrap"], timeout=300)
            os.environ["BUILDX_BUILDER"] = builder_name
            os.environ["MIRA_ALLOW_LOCAL_RC_REGISTRY"] = "1"

            metadata_path = task_dir / "build-meta.json"
            digest_path = task_dir / "digest.json"
            kwargs = {
                "service": "mira-web",
                "image_repo": image_repo,
                "rc_image_tag": image_tag,
                "approved_rc_sha": APPROVED_SHA,
                "source_url": SOURCE_URL,
                "context": str(context),
                "dockerfile": str(context / "Dockerfile"),
                "app_version": f"sha-{APPROVED_SHA[:12]}",
                "metadata_path": metadata_path,
                "digest_path": digest_path,
            }

            output = StringIO()
            with redirect_stdout(output):
                built_digest = PUBLISHER.publish_or_reuse(**kwargs)
                reused_digest = PUBLISHER.publish_or_reuse(**kwargs)

            if built_digest != reused_digest:
                raise AssertionError("retry did not reuse the published image digest")
            if not built_digest.startswith("sha256:") or len(built_digest) != 71:
                raise AssertionError(f"invalid OCI digest returned: {built_digest!r}")
            if output.getvalue().count("built: ") != 1 or output.getvalue().count("reused: ") != 1:
                raise AssertionError(
                    f"expected one build followed by one reuse; got {output.getvalue()!r}"
                )
            receipt = json.loads(digest_path.read_text(encoding="utf-8"))
            if receipt != {"service": "mira-web", "digest": built_digest}:
                raise AssertionError(f"digest receipt mismatch: {receipt!r}")
            print(f"PASS: local Buildx registry build and retry reuse {image_repo}@{built_digest}")
        finally:
            _run(["docker", "buildx", "rm", builder_name], check=False, timeout=120)
            _run(["docker", "rm", "--force", registry_name], check=False, timeout=120)


if __name__ == "__main__":
    main()
