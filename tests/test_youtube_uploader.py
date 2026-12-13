"""Unit tests for fail-closed channel interlock in tools/youtube_uploader.py."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import sys
import types
from pathlib import Path
from unittest.mock import MagicMock

import pytest


def _install_google_stubs() -> None:
    """Provide lightweight stubs if googleapiclient is absent in unit-test venv."""
    if "googleapiclient.discovery" in sys.modules:
        return
    try:
        import googleapiclient.discovery  # noqa: F401

        return
    except ImportError:
        pass

    google_mod = types.ModuleType("google")
    oauth2_mod = types.ModuleType("google.oauth2")
    creds_mod = types.ModuleType("google.oauth2.credentials")
    creds_mod.Credentials = MagicMock()
    sys.modules.setdefault("google", google_mod)
    sys.modules.setdefault("google.oauth2", oauth2_mod)
    sys.modules.setdefault("google.oauth2.credentials", creds_mod)

    gapi_mod = types.ModuleType("googleapiclient")
    disc_mod = types.ModuleType("googleapiclient.discovery")
    disc_mod.build = MagicMock()
    err_mod = types.ModuleType("googleapiclient.errors")

    class _HttpError(Exception):
        def __init__(self, status: int = 500, msg: str = "error") -> None:
            super().__init__(msg)
            self.resp = types.SimpleNamespace(status=status)

    err_mod.HttpError = _HttpError
    http_mod = types.ModuleType("googleapiclient.http")
    http_mod.MediaFileUpload = MagicMock()

    sys.modules["googleapiclient"] = gapi_mod
    sys.modules["googleapiclient.discovery"] = disc_mod
    sys.modules["googleapiclient.errors"] = err_mod
    sys.modules["googleapiclient.http"] = http_mod


_install_google_stubs()

_MODULE_PATH = Path(__file__).resolve().parents[1] / "tools" / "youtube_uploader.py"
_SPEC = importlib.util.spec_from_file_location("mira_youtube_uploader", _MODULE_PATH)
assert _SPEC and _SPEC.loader
yt = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(yt)


def _mock_youtube(channel_items: list[dict], video_id: str = "vid123") -> MagicMock:
    client = MagicMock()
    client.channels.return_value.list.return_value.execute.return_value = {"items": channel_items}
    insert_req = MagicMock()
    insert_req.next_chunk.return_value = (
        None,
        {
            "id": video_id,
            "status": {"privacyStatus": "unlisted"},
            "snippet": {"title": "PF525 F004 vs F005"},
        },
    )
    client.videos.return_value.insert.return_value = insert_req
    return client


def test_missing_expected_channel_id_fails_closed(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("YOUTUBE_CHANNEL_ID", raising=False)
    with pytest.raises(yt.ChannelMismatchError, match="YOUTUBE_CHANNEL_ID is not set"):
        yt.resolve_expected_channel_id(None)


def test_channel_mismatch_aborts_before_upload(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    video = tmp_path / "demo.mp4"
    video.write_bytes(b"fake-mp4")

    # Simulates the real 2026-04-07 incident: token bound to CraneSync while FactoryLM expected.
    client = _mock_youtube(
        [
            {
                "id": "UC_Cch9iST70O5wirPaprCcg",
                "snippet": {"title": "CraneSync", "customUrl": "@cranesyc"},
            }
        ]
    )
    monkeypatch.setenv("YOUTUBE_CHANNEL_ID", "UCX6hMRlLcu9CRRb8SsBfK2w")
    monkeypatch.setattr(yt, "build_client", lambda: client)

    rc = yt.main(["--file", str(video), "--title", "PF525 F004", "--privacy", "unlisted"])
    assert rc == 2
    client.videos.return_value.insert.assert_not_called()
    err = capsys.readouterr().err
    assert "CraneSync" in err
    assert "UCX6hMRlLcu9CRRb8SsBfK2w" in err


def test_empty_channel_list_fails_closed() -> None:
    client = _mock_youtube([])
    with pytest.raises(yt.ChannelMismatchError, match="returned 0 channels"):
        yt.verify_channel_ownership(client, "UCX6hMRlLcu9CRRb8SsBfK2w")


def test_verify_only_succeeds_without_uploading(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    client = _mock_youtube(
        [
            {
                "id": "UCX6hMRlLcu9CRRb8SsBfK2w",
                "snippet": {"title": "FactoryLM", "customUrl": "@factorylm_ai"},
            }
        ]
    )
    monkeypatch.setenv("YOUTUBE_CHANNEL_ID", "UCX6hMRlLcu9CRRb8SsBfK2w")
    monkeypatch.setattr(yt, "build_client", lambda: client)

    rc = yt.main(["--verify-only"])
    assert rc == 0
    client.videos.return_value.insert.assert_not_called()
    payload = json.loads(capsys.readouterr().out)
    assert payload == {
        "verified": True,
        "channel_id": "UCX6hMRlLcu9CRRb8SsBfK2w",
        "title": "FactoryLM",
        "custom_url": "@factorylm_ai",
    }


def test_matching_channel_allows_upload(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    video = tmp_path / "short.mp4"
    video.write_bytes(b"fake-mp4")
    client = _mock_youtube(
        [
            {
                "id": "UCX6hMRlLcu9CRRb8SsBfK2w",
                "snippet": {"title": "FactoryLM", "customUrl": "@factorylm_ai"},
            }
        ]
    )
    monkeypatch.setenv("YOUTUBE_CHANNEL_ID", "UCX6hMRlLcu9CRRb8SsBfK2w")
    monkeypatch.setattr(yt, "build_client", lambda: client)

    rc = yt.main(["--file", str(video), "--title", "PF525 F004", "--privacy", "unlisted"])
    assert rc == 0
    client.videos.return_value.insert.assert_called_once()


def test_quota_guard_blocks_over_six_jobs(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    jobs_file = tmp_path / "jobs.json"
    jobs_file.write_text(
        json.dumps([{"file": f"v{i}.mp4", "title": f"T{i}"} for i in range(7)]),
        encoding="utf-8",
    )
    client = _mock_youtube([])
    monkeypatch.setenv("YOUTUBE_CHANNEL_ID", "UCX6hMRlLcu9CRRb8SsBfK2w")
    monkeypatch.setattr(yt, "build_client", lambda: client)

    rc = yt.main(["--jobs", str(jobs_file)])
    assert rc == 2
    client.channels.assert_not_called()
    assert "max 6" in capsys.readouterr().err


def test_approval_packet_requires_approved_status_and_matching_sha(tmp_path: Path) -> None:
    artifact = tmp_path / "script.md"
    artifact.write_text("verified content\n", encoding="utf-8")
    digest = hashlib.sha256(artifact.read_bytes()).hexdigest()

    packet = tmp_path / "approval-packet.json"
    packet.write_text(
        json.dumps(
            {"status": "PENDING_FOUNDER_APPROVAL", "artifact_sha256": {"script.md": digest}}
        ),
        encoding="utf-8",
    )
    with pytest.raises(yt.ApprovalPacketError, match="must be 'APPROVED'"):
        yt.verify_approval_packet(str(packet))

    packet.write_text(
        json.dumps({"status": "APPROVED", "artifact_sha256": {"script.md": "0" * 64}}),
        encoding="utf-8",
    )
    with pytest.raises(yt.ApprovalPacketError, match="SHA-256 mismatch"):
        yt.verify_approval_packet(str(packet))

    packet.write_text(
        json.dumps({"status": "APPROVED", "artifact_sha256": {"script.md": digest}}),
        encoding="utf-8",
    )
    verified = yt.verify_approval_packet(str(packet))
    assert verified["status"] == "APPROVED"
