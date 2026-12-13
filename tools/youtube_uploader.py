#!/usr/bin/env python3
"""Minimal YouTube uploader for FactoryLM / MIRA promo and demo renders.

Auth: refresh-token OAuth from Doppler `factorylm/prd`
(`YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REFRESH_TOKEN`,
and mandatory fail-closed `YOUTUBE_CHANNEL_ID`).

Safety interlocks:
  1. Fail-closed channel ownership check: queries `channels().list(mine=True)`
     and aborts BEFORE `videos().insert` unless the authenticated channel ID
     matches `YOUTUBE_CHANNEL_ID` (or `--expected-channel-id`). Prevents
     accidental cross-brand uploads if OAuth drifts.
  2. Default privacy is `private` (never auto-publishes unless explicitly set).
  3. Optional `--approval-packet` SHA-256 verification against a local approval
     manifest before uploading.
  4. Daily quota guard: caps single invocation at MAX_UPLOADS_PER_RUN (6)
     (~1,600 units/insert vs 10,000 units/day default quota).

Usage:
  # Verify OAuth channel binding without uploading anything:
  doppler run -p factorylm -c prd -- python tools/youtube_uploader.py --verify-only

  # Upload from a jobs file (private by default):
  doppler run -p factorylm -c prd -- python tools/youtube_uploader.py --jobs jobs.json

  # Upload a single render:
  doppler run -p factorylm -c prd -- python tools/youtube_uploader.py \\
      --file path.mp4 --title "T" --description "D" --privacy unlisted
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from pathlib import Path
from typing import Any

from google.oauth2.credentials import Credentials
from googleapiclient.discovery import build
from googleapiclient.errors import HttpError
from googleapiclient.http import MediaFileUpload

TOKEN_URI = "https://oauth2.googleapis.com/token"
SCOPES = [
    "https://www.googleapis.com/auth/youtube.upload",
    "https://www.googleapis.com/auth/youtube.readonly",
]
MAX_UPLOADS_PER_RUN = 6


class ChannelMismatchError(RuntimeError):
    """Raised when the authenticated YouTube channel does not match expected ID."""


class ApprovalPacketError(RuntimeError):
    """Raised when an approval packet fails integrity verification."""


def build_client() -> Any:
    cid = os.environ.get("YOUTUBE_CLIENT_ID")
    csec = os.environ.get("YOUTUBE_CLIENT_SECRET")
    rtok = os.environ.get("YOUTUBE_REFRESH_TOKEN")
    missing = [
        k
        for k, v in {
            "YOUTUBE_CLIENT_ID": cid,
            "YOUTUBE_CLIENT_SECRET": csec,
            "YOUTUBE_REFRESH_TOKEN": rtok,
        }.items()
        if not v
    ]
    if missing:
        sys.exit(f"Missing env (run via Doppler factorylm/prd): {', '.join(missing)}")
    creds = Credentials(
        token=None,
        refresh_token=rtok,
        token_uri=TOKEN_URI,
        client_id=cid,
        client_secret=csec,
        scopes=SCOPES,
    )
    return build("youtube", "v3", credentials=creds, cache_discovery=False)


def resolve_expected_channel_id(cli_value: str | None = None) -> str:
    """Return the required channel ID from CLI flag or YOUTUBE_CHANNEL_ID env."""
    channel_id = (cli_value or os.environ.get("YOUTUBE_CHANNEL_ID") or "").strip()
    if not channel_id:
        raise ChannelMismatchError(
            "YOUTUBE_CHANNEL_ID is not set (and --expected-channel-id was not provided). "
            "Refusing to upload without an explicit target channel interlock."
        )
    return channel_id


def verify_channel_ownership(youtube: Any, expected_channel_id: str) -> dict[str, str]:
    """Verify the OAuth token is bound to expected_channel_id. Fails closed."""
    expected = expected_channel_id.strip()
    if not expected:
        raise ChannelMismatchError("Expected channel ID cannot be empty.")

    resp = youtube.channels().list(part="id,snippet", mine=True).execute()
    items = resp.get("items") or []
    if not items:
        raise ChannelMismatchError(
            f"OAuth token returned 0 channels for mine=True; expected {expected}."
        )

    channel = items[0]
    actual_id = str(channel.get("id") or "").strip()
    snippet = channel.get("snippet") or {}
    title = str(snippet.get("title") or "<untitled>")
    custom_url = str(snippet.get("customUrl") or "")

    if actual_id != expected:
        raise ChannelMismatchError(
            f"Channel interlock FAILED: OAuth token is bound to {title!r} "
            f"({custom_url or 'no-handle'}, id={actual_id}), "
            f"expected id={expected}. Aborting before upload."
        )

    return {
        "channel_id": actual_id,
        "title": title,
        "custom_url": custom_url,
    }


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_approval_packet(packet_path: str) -> dict[str, Any]:
    """Verify a campaign approval packet exists, is approved, and file hashes match."""
    path = Path(packet_path)
    if not path.is_file():
        raise ApprovalPacketError(f"Approval packet not found: {packet_path}")

    packet = json.loads(path.read_text(encoding="utf-8"))
    status = str(packet.get("status") or "").upper()
    if status != "APPROVED":
        raise ApprovalPacketError(
            f"Approval packet status is {status!r}; must be 'APPROVED' before upload."
        )

    base_dir = path.parent
    artifacts = packet.get("artifact_sha256") or {}
    for rel, expected_sha in artifacts.items():
        target = Path(rel) if Path(rel).is_absolute() else (base_dir / rel)
        if not target.is_file():
            raise ApprovalPacketError(f"Approved artifact missing: {target}")
        actual_sha = _sha256_file(target)
        if actual_sha != expected_sha:
            raise ApprovalPacketError(
                f"SHA-256 mismatch for {rel}: expected {expected_sha}, got {actual_sha}"
            )
    return packet


def upload_one(
    youtube: Any, path: str, title: str, description: str, privacy: str
) -> dict[str, Any]:
    if not os.path.isfile(path):
        return {"file": path, "error": "file not found"}
    body = {
        "snippet": {
            "title": title[:100],
            "description": description,
            "categoryId": "28",  # Science & Technology
        },
        "status": {
            "privacyStatus": privacy,
            "selfDeclaredMadeForKids": False,
            "embeddable": True,
        },
    }
    media = MediaFileUpload(path, mimetype="video/mp4", chunksize=-1, resumable=True)
    req = youtube.videos().insert(part="snippet,status", body=body, media_body=media)
    resp = None
    while resp is None:
        _, resp = req.next_chunk()
    vid = resp["id"]
    return {
        "file": os.path.basename(path),
        "video_id": vid,
        "url": f"https://youtu.be/{vid}",
        "studio": f"https://studio.youtube.com/video/{vid}/edit",
        "privacy": resp["status"]["privacyStatus"],
        "title": resp["snippet"]["title"],
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description="Fail-closed YouTube uploader with channel-ID ownership interlock."
    )
    ap.add_argument("--jobs", help="JSON list of {file,title,description[,privacy]}")
    ap.add_argument("--file", help="Single video file path (.mp4)")
    ap.add_argument("--title", help="Video title (truncated to 100 chars)")
    ap.add_argument("--description", default="", help="Video description")
    ap.add_argument(
        "--privacy",
        default="private",
        choices=["private", "unlisted", "public"],
        help="Default privacy status (default: private)",
    )
    ap.add_argument(
        "--expected-channel-id",
        help="Target YouTube channel ID (defaults to YOUTUBE_CHANNEL_ID env var)",
    )
    ap.add_argument(
        "--verify-only",
        action="store_true",
        help="Verify OAuth channel ownership and exit without uploading",
    )
    ap.add_argument(
        "--approval-packet",
        help="Optional approval-packet.json path to verify status=APPROVED and SHA-256 digests",
    )
    args = ap.parse_args(argv)

    try:
        expected_channel_id = resolve_expected_channel_id(args.expected_channel_id)
    except ChannelMismatchError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2

    if args.approval_packet:
        try:
            verify_approval_packet(args.approval_packet)
        except ApprovalPacketError as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            return 2

    jobs: list[dict[str, Any]] = []
    if not args.verify_only:
        if args.jobs:
            with open(args.jobs, encoding="utf-8") as f:
                jobs = json.load(f)
        elif args.file and args.title:
            jobs = [
                {
                    "file": args.file,
                    "title": args.title,
                    "description": args.description,
                }
            ]
        else:
            print(
                "ERROR: Provide --verify-only, --jobs FILE, or --file + --title",
                file=sys.stderr,
            )
            return 2

        if len(jobs) > MAX_UPLOADS_PER_RUN:
            print(
                f"ERROR: Refusing {len(jobs)} uploads in one run "
                f"(max {MAX_UPLOADS_PER_RUN} for 10K/day YouTube quota).",
                file=sys.stderr,
            )
            return 2

    youtube = build_client()
    try:
        channel = verify_channel_ownership(youtube, expected_channel_id)
    except (ChannelMismatchError, HttpError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2

    if args.verify_only:
        print(json.dumps({"verified": True, **channel}, indent=2))
        return 0

    results = []
    for j in jobs:
        try:
            r = upload_one(
                youtube,
                j["file"],
                j["title"],
                j.get("description", ""),
                j.get("privacy", args.privacy),
            )
        except HttpError as e:
            r = {"file": j.get("file"), "error": f"HttpError {e.resp.status}: {e}"}
        results.append(r)
        print(json.dumps(r, indent=2), flush=True)

    print("\n=== SUMMARY ===")
    for r in results:
        if "error" in r:
            print(f"  FAIL  {r.get('file')}: {r['error']}")
        else:
            print(f"  OK    [{r['privacy']}] {r['url']}  {r['title']}")
    return 0 if all("error" not in r for r in results) else 1


if __name__ == "__main__":
    sys.exit(main())
