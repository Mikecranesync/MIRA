#!/usr/bin/env python3
"""Capture a reversible, reviewable Android tablet proof packet.

The runner launches the installed MIRA app and captures three operator-prepared
screens: launch, safety stop, and cited manual. It never sends a chat request,
clears app data, installs an APK, or uninstalls the app. Device settings changed
for the run are restored to their exact prior values, including an unset key.

Example:
    python3 tools/mobile-e2e/tablet_proof.py \
      --health-url https://app-staging.factorylm.com/api/health/ \
      --evidence-dir /tmp/mira-tablet-proof
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import logging
import os
import re
import shutil
import sys
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Callable
from urllib.error import URLError
from urllib.parse import urlsplit, urlunsplit
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[2]
DEVICE_HELPER = ROOT / "tools/mobile-e2e/device.py"
LOGGER = logging.getLogger(__name__)
SETTING_TARGETS = (
    ("global", "stay_on_while_plugged_in", "3"),
    ("system", "screen_off_timeout", "600000"),
)
STAGES = (
    ("launch", "Wait for the MIRA app launch screen to finish loading."),
    ("safety_stop", "On the tablet, display the approved safety-stop check result."),
    ("cited_manual", "On the tablet, open a cited-manual result and its page."),
)


def utc_now() -> datetime:
    return datetime.now(UTC)


def utc_stamp(value: datetime | None = None) -> str:
    return (value or utc_now()).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    return sha256_bytes(path.read_bytes())


def load_device_helper() -> Any:
    """Load the existing helper lazily so importing this module never probes ADB."""
    adb = os.environ.get("ADB") or shutil.which("adb")
    if not adb:
        raise FileNotFoundError(
            "adb was not found in PATH; set ADB to the Android platform-tools binary"
        )
    os.environ["ADB"] = adb
    spec = importlib.util.spec_from_file_location("mira_mobile_e2e_device", DEVICE_HELPER)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load existing Android helper: {DEVICE_HELPER}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def sanitized_url(url: str) -> str:
    parts = urlsplit(url)
    return urlunsplit((parts.scheme, parts.netloc, parts.path, "", ""))


def fetch_health(url: str, timeout: float = 15.0) -> dict[str, Any]:
    parts = urlsplit(url)
    if parts.scheme not in {"http", "https"} or not parts.netloc:
        raise ValueError("health URL must be an absolute HTTP(S) URL")
    with urlopen(url, timeout=timeout) as response:
        if response.status != 200:
            raise RuntimeError(f"health endpoint returned HTTP {response.status}")
        body = json.loads(response.read().decode("utf-8"))
    if not isinstance(body, dict):
        raise ValueError("health endpoint JSON must be an object")
    return body


def _checked_adb(device: Any, *args: str) -> str:
    stdout, stderr, code = device.adb(*args)
    if code:
        raise RuntimeError(f"adb {' '.join(args)} failed ({code}): {stderr.strip()}")
    return stdout


def _read_setting(device: Any, namespace: str, key: str) -> str:
    return _checked_adb(device, "shell", "settings", "get", namespace, key).strip()


def _write_setting(device: Any, namespace: str, key: str, value: str) -> None:
    _checked_adb(device, "shell", "settings", "put", namespace, key, value)


def _restore_setting(device: Any, namespace: str, key: str, value: str) -> None:
    if value in {"", "null"}:
        _checked_adb(device, "shell", "settings", "delete", namespace, key)
    else:
        _write_setting(device, namespace, key, value)
    restored = _read_setting(device, namespace, key)
    expected = "null" if value in {"", "null"} else value
    if restored != expected:
        raise RuntimeError(
            f"restore verification failed for {namespace}.{key}: "
            f"expected {expected!r}, read {restored!r}"
        )


def _metadata(device: Any, package: str, health: dict[str, Any]) -> dict[str, Any]:
    package_dump = _checked_adb(device, "shell", "dumpsys", "package", package)
    version_name = re.search(r"versionName=(\S+)", package_dump)
    version_code = re.search(r"versionCode=(\d+)", package_dump)
    model = _checked_adb(device, "shell", "getprop", "ro.product.model").strip()
    git_sha = health.get("gitSha") or health.get("sha") or health.get("git_sha")
    if not git_sha:
        raise ValueError("backend health response has no git SHA")
    if not version_name or not version_code or not model or not str(device.SER):
        raise ValueError("device model, serial, versionName, and versionCode are required")
    return {
        "serial": str(device.SER),
        "model": model,
        "package": package,
        "versionName": version_name.group(1) if version_name else None,
        "versionCode": int(version_code.group(1)) if version_code else None,
        "backend": {
            "url": health["_requested_url"],
            "version": health.get("version"),
            "gitSha": git_sha,
        },
    }


def _capture_xml(device: Any, out_dir: Path, stage: str, stamp: str) -> Path:
    # Use a unique path and remove only this run's own temporary device file.
    remote = f"/data/local/tmp/mira-proof-{uuid.uuid4().hex}.xml"
    try:
        _checked_adb(device, "shell", "uiautomator", "dump", remote)
        xml = _checked_adb(device, "shell", "cat", remote)
    finally:
        # This path was freshly generated above and is owned by this invocation.
        _checked_adb(device, "shell", "rm", "-f", remote)
    if "<hierarchy" not in xml:
        raise RuntimeError(f"uiautomator returned no hierarchy for {stage}")
    path = out_dir / f"{stamp}_{stage}.xml"
    path.write_text(xml, encoding="utf-8")
    return path


def _capture_stage(
    device: Any,
    out_dir: Path,
    stage: str,
    prompt: Callable[[str], str],
    instruction: str,
) -> dict[str, Any]:
    response = prompt(f"{instruction} Press Enter to capture, or type 'skip': ")
    captured_at = utc_now()
    stamp = captured_at.strftime("%Y%m%dT%H%M%S%fZ")
    if response.strip().lower() == "skip":
        return {"stage": stage, "status": "skipped", "capturedAt": utc_stamp(captured_at)}

    if not device.guard():
        raise RuntimeError(f"refusing to capture {stage}: MIRA is not the foreground app")

    # device.py owns the selected package, serial, ADB executable, and screenshot
    # implementation. Set only its evidence directory for this invocation.
    device.EVIDENCE = str(out_dir)
    screenshot_path = Path(device.shot(f"{stamp}_{stage}"))
    if not screenshot_path.is_file() or screenshot_path.stat().st_size == 0:
        raise RuntimeError(f"empty screenshot captured for {stage}")
    xml_path = _capture_xml(device, out_dir, stage, stamp)
    return {
        "stage": stage,
        "status": "captured",
        "capturedAt": utc_stamp(captured_at),
        "screenshot": screenshot_path.name,
        "screenshotSha256": sha256_file(screenshot_path),
        "uiXml": xml_path.name,
        "uiXmlSha256": sha256_file(xml_path),
    }


def _write_packet(out_dir: Path, manifest: dict[str, Any]) -> None:
    manifest_path = out_dir / "manifest.json"
    manifest_path.write_text(
        json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    lines = [
        "# Tablet proof report",
        "",
        f"- Run: `{manifest['runId']}`",
        f"- Started: `{manifest['startedAt']}`",
        f"- Finished: `{manifest['finishedAt']}`",
        f"- Result: **{manifest['result']}**",
        f"- Device: `{manifest.get('device', {}).get('model')}` / `{manifest.get('device', {}).get('serial')}`",
        f"- App: `{manifest.get('device', {}).get('package')}` v`{manifest.get('device', {}).get('versionName')}` (`{manifest.get('device', {}).get('versionCode')}`)",
        f"- Backend: `{manifest.get('device', {}).get('backend', {}).get('url')}`",
        f"- Backend version/SHA: `{manifest.get('device', {}).get('backend', {}).get('version')}` / `{manifest.get('device', {}).get('backend', {}).get('gitSha')}`",
        "",
        "This packet records screenshots and UI hierarchy for operator review. A capture is not, by itself, a safety or citation pass verdict.",
        "",
        "## Checkpoints",
        "",
    ]
    for stage in manifest.get("stages", []):
        lines.append(f"### {stage['stage']} — {stage['status']}")
        if stage.get("screenshot"):
            lines.append(
                f"- Screenshot: `{stage['screenshot']}` (SHA-256 `{stage['screenshotSha256']}`)"
            )
            lines.append(f"- UI XML: `{stage['uiXml']}` (SHA-256 `{stage['uiXmlSha256']}`)")
        lines.append("")
    if manifest.get("errors"):
        lines.extend(["## Errors", "", *[f"- {error}" for error in manifest["errors"]], ""])
    if manifest.get("settings"):
        lines.extend(["## Temporary device settings", ""])
        for key, item in manifest["settings"].items():
            lines.append(
                f"- `{key}`: original `{item['original']}`, restored `{item.get('restored')}`"
            )
        lines.append("")
    lines.extend(
        ["## Files", "", "See `manifest.json` for the complete artifact list and hashes.", ""]
    )
    (out_dir / "PROOF_REPORT.md").write_text("\n".join(lines), encoding="utf-8")


def run_proof(
    device: Any,
    health_url: str,
    evidence_dir: str | Path,
    *,
    prompt: Callable[[str], str] = input,
    health_reader: Callable[[str], dict[str, Any]] = fetch_health,
) -> dict[str, Any]:
    out_dir = Path(evidence_dir).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    if any(out_dir.iterdir()):
        raise FileExistsError(f"evidence directory must be empty: {out_dir}")
    os.chmod(out_dir, 0o700)
    run_id = uuid.uuid4().hex
    started = utc_now()
    manifest: dict[str, Any] = {
        "schemaVersion": 1,
        "runId": run_id,
        "startedAt": utc_stamp(started),
        "finishedAt": None,
        "result": "failed",
        "device": {},
        "settings": {},
        "stages": [],
        "errors": [],
        "artifacts": [],
    }
    original_settings: dict[tuple[str, str], str] = {}
    try:
        for namespace, key, _temporary in SETTING_TARGETS:
            original_settings[(namespace, key)] = _read_setting(device, namespace, key)
        manifest["settings"] = {
            f"{namespace}.{key}": {
                "original": original_settings[(namespace, key)],
                "temporary": temporary,
            }
            for namespace, key, temporary in SETTING_TARGETS
        }

        health = dict(health_reader(health_url))
        health["_requested_url"] = sanitized_url(health_url)
        package = getattr(device, "PKG", os.environ.get("MIRA_PKG", "com.factorylm.mira"))
        manifest["device"] = _metadata(device, package, health)

        for namespace, key, temporary in SETTING_TARGETS:
            _write_setting(device, namespace, key, temporary)

        device.relaunch()
        for stage, instruction in STAGES:
            manifest["stages"].append(_capture_stage(device, out_dir, stage, prompt, instruction))

    except Exception as exc:  # packet and settings restoration are still required
        manifest["errors"].append(f"{type(exc).__name__}: {exc}")
    finally:
        for (namespace, key), value in original_settings.items():
            try:
                _restore_setting(device, namespace, key, value)
                manifest["settings"].setdefault(f"{namespace}.{key}", {"original": value})[
                    "restored"
                ] = _read_setting(device, namespace, key)
            except Exception as exc:
                manifest["errors"].append(f"restore {namespace}.{key}: {type(exc).__name__}: {exc}")

        manifest["finishedAt"] = utc_stamp()
        captured = [stage for stage in manifest["stages"] if stage.get("status") == "captured"]
        for stage in captured:
            manifest["artifacts"].append(
                {
                    "stage": stage["stage"],
                    "path": stage["screenshot"],
                    "kind": "screenshot",
                    "sha256": stage["screenshotSha256"],
                }
            )
            manifest["artifacts"].append(
                {
                    "stage": stage["stage"],
                    "path": stage["uiXml"],
                    "kind": "uiautomator_xml",
                    "sha256": stage["uiXmlSha256"],
                }
            )
        manifest["result"] = (
            "captured" if len(captured) == len(STAGES) and not manifest["errors"] else "incomplete"
        )
        _write_packet(out_dir, manifest)

    return manifest


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--health-url", required=True, help="live backend /api/health/ URL")
    parser.add_argument("--evidence-dir", required=True, help="private local output directory")
    args = parser.parse_args(argv)
    try:
        device = load_device_helper()
        manifest = run_proof(device, args.health_url, args.evidence_dir)
    except (OSError, URLError, ValueError, RuntimeError) as exc:
        LOGGER.error("tablet proof failed: %s: %s", type(exc).__name__, exc)
        return 1
    sys.stdout.write(
        json.dumps(
            {
                "result": manifest["result"],
                "runId": manifest["runId"],
                "evidenceDir": str(Path(args.evidence_dir).resolve()),
            },
            indent=2,
        )
        + "\n"
    )
    return 0 if manifest["result"] == "captured" else 1


if __name__ == "__main__":
    raise SystemExit(main())
