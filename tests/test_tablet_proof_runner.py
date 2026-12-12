"""Mocked-ADB tests for the reversible tablet evidence runner."""

from __future__ import annotations

import hashlib
import importlib.util
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "tools/mobile-e2e/tablet_proof.py"
SPEC = importlib.util.spec_from_file_location("tablet_proof", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
tablet_proof = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(tablet_proof)


class FakeDevice:
    SER = "mock-serial-01"
    PKG = "com.factorylm.mira.staging"
    ADB = "adb"
    EVIDENCE = ""

    def __init__(self) -> None:
        self.settings = {
            ("global", "stay_on_while_plugged_in"): "2",
        }
        self.calls: list[tuple[str, ...]] = []
        self.launches = 0
        self.foreground = True
        self.fail_put_key: str | None = None

    def adb(self, *args: str, timeout: int = 120) -> tuple[str, str, int]:
        del timeout
        self.calls.append(tuple(args))
        if args[:3] == ("shell", "settings", "get"):
            namespace, key = args[3:5]
            return self.settings.get((namespace, key), "null") + "\n", "", 0
        if args[:3] == ("shell", "settings", "put"):
            namespace, key, value = args[3:6]
            if key == self.fail_put_key:
                return "", "mock setting write failure", 1
            self.settings[(namespace, key)] = value
            return "", "", 0
        if args[:3] == ("shell", "settings", "delete"):
            namespace, key = args[3:5]
            self.settings.pop((namespace, key), None)
            return "", "", 0
        if args[:3] == ("shell", "dumpsys", "package"):
            return "versionName=3.471.1\nversionCode=47101\n", "", 0
        if args[:3] == ("shell", "getprop", "ro.product.model"):
            return "Pixel 9a\n", "", 0
        if args[:3] == ("shell", "uiautomator", "dump"):
            return "UI hierchary dumped to: " + args[-1], "", 0
        if args[:2] == ("shell", "cat"):
            return '<hierarchy><node text="MIRA"/></hierarchy>', "", 0
        if args[:3] == ("shell", "rm", "-f"):
            return "", "", 0
        return "", "", 0

    def shot(self, name: str) -> str:
        out = Path(self.EVIDENCE) / f"{name}.png"
        out.write_bytes(b"mock-png:" + name.encode())
        return str(out)

    def relaunch(self) -> None:
        self.launches += 1

    def guard(self) -> bool:
        return self.foreground


def no_network_health(_url: str) -> dict[str, str]:
    return {"version": "3.471.1", "gitSha": "a" * 40}


def capture_all(_message: str) -> str:
    return ""


def test_captures_three_checkpoints_and_restores_exact_original_settings(tmp_path: Path) -> None:
    device = FakeDevice()
    original = dict(device.settings)

    manifest = tablet_proof.run_proof(
        device,
        "https://staging.example.test/api/health/",
        tmp_path,
        prompt=capture_all,
        health_reader=no_network_health,
    )

    assert manifest["result"] == "captured"
    assert device.launches == 1
    assert device.settings == original
    assert manifest["device"] == {
        "serial": "mock-serial-01",
        "model": "Pixel 9a",
        "package": "com.factorylm.mira.staging",
        "versionName": "3.471.1",
        "versionCode": 47101,
        "backend": {
            "url": "https://staging.example.test/api/health/",
            "version": "3.471.1",
            "gitSha": "a" * 40,
        },
    }
    assert [stage["stage"] for stage in manifest["stages"]] == [
        "launch",
        "safety_stop",
        "cited_manual",
    ]
    assert len(manifest["artifacts"]) == 6
    assert device.calls[:2] == [
        ("shell", "settings", "get", "global", "stay_on_while_plugged_in"),
        ("shell", "settings", "get", "system", "screen_off_timeout"),
    ]
    assert not any(
        call[:3] == ("shell", "pm", "clear") or call[:2] == ("uninstall",) for call in device.calls
    )
    for stage in manifest["stages"]:
        screenshot = tmp_path / stage["screenshot"]
        assert hashlib.sha256(screenshot.read_bytes()).hexdigest() == stage["screenshotSha256"]
        assert (tmp_path / stage["uiXml"]).read_text(encoding="utf-8").startswith("<hierarchy>")
    assert (tmp_path / "PROOF_REPORT.md").is_file()
    saved = json.loads((tmp_path / "manifest.json").read_text(encoding="utf-8"))
    assert saved["result"] == "captured"
    assert all(item["sha256"] for item in saved["artifacts"] if item["kind"] == "screenshot")


def test_skipped_checkpoint_is_reported_incomplete_without_fabricating_a_pass(
    tmp_path: Path,
) -> None:
    device = FakeDevice()
    replies = iter(("", "skip", ""))

    manifest = tablet_proof.run_proof(
        device,
        "https://staging.example.test/api/health/",
        tmp_path,
        prompt=lambda _message: next(replies),
        health_reader=no_network_health,
    )

    assert manifest["result"] == "incomplete"
    assert manifest["stages"][1]["status"] == "skipped"
    report = (tmp_path / "PROOF_REPORT.md").read_text(encoding="utf-8")
    assert "safety_stop — skipped" in report
    assert "pass verdict" in report


def test_prompt_failure_still_restores_settings_and_writes_failure_packet(tmp_path: Path) -> None:
    device = FakeDevice()
    original = dict(device.settings)

    def broken_prompt(_message: str) -> str:
        raise RuntimeError("operator checkpoint interrupted")

    manifest = tablet_proof.run_proof(
        device,
        "https://staging.example.test/api/health/",
        tmp_path,
        prompt=broken_prompt,
        health_reader=no_network_health,
    )

    assert manifest["result"] == "incomplete"
    assert device.settings == original
    assert any("operator checkpoint interrupted" in error for error in manifest["errors"])
    assert (tmp_path / "manifest.json").is_file()
    assert (tmp_path / "PROOF_REPORT.md").is_file()


def test_health_sha_is_mandatory_for_a_complete_device_tuple(tmp_path: Path) -> None:
    device = FakeDevice()
    manifest = tablet_proof.run_proof(
        device,
        "https://staging.example.test/api/health/",
        tmp_path,
        prompt=capture_all,
        health_reader=lambda _url: {"version": "3.471.1"},
    )

    assert manifest["result"] == "incomplete"
    assert any("no git SHA" in error for error in manifest["errors"])
    assert ("system", "screen_off_timeout") not in device.settings


def test_refuses_capture_if_another_app_is_foreground(tmp_path: Path) -> None:
    device = FakeDevice()
    device.foreground = False

    manifest = tablet_proof.run_proof(
        device,
        "https://staging.example.test/api/health/",
        tmp_path,
        prompt=capture_all,
        health_reader=no_network_health,
    )

    assert manifest["result"] == "incomplete"
    assert any("not the foreground app" in error for error in manifest["errors"])
    assert not list(tmp_path.glob("*.png"))
    assert ("system", "screen_off_timeout") not in device.settings


def test_does_not_overwrite_existing_evidence_directory(tmp_path: Path) -> None:
    marker = tmp_path / "keep.txt"
    marker.write_text("existing evidence", encoding="utf-8")

    with pytest.raises(FileExistsError, match="must be empty"):
        tablet_proof.run_proof(
            FakeDevice(),
            "https://staging.example.test/api/health/",
            tmp_path,
            prompt=capture_all,
            health_reader=no_network_health,
        )

    assert marker.read_text(encoding="utf-8") == "existing evidence"


def test_restores_first_setting_if_second_temporary_write_fails(tmp_path: Path) -> None:
    device = FakeDevice()
    original = dict(device.settings)
    device.fail_put_key = "screen_off_timeout"

    manifest = tablet_proof.run_proof(
        device,
        "https://staging.example.test/api/health/",
        tmp_path,
        prompt=capture_all,
        health_reader=no_network_health,
    )

    assert manifest["result"] == "incomplete"
    assert device.settings == original
    assert any("mock setting write failure" in error for error in manifest["errors"])
