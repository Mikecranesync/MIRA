"""Safe Twilio IncomingPhoneNumber route configurator & rollback helper for MIRA Voice.

Reads credentials strictly from environment (populated via isolated Doppler config
`factorylm/dev_mira_voice`). Never prints secrets or full phone numbers.

Usage:
  doppler run --project factorylm --config dev_mira_voice -- python3 mira-voice/configure_twilio_route.py --suffix 0010 --inspect
  doppler run --project factorylm --config dev_mira_voice -- python3 mira-voice/configure_twilio_route.py --suffix 0010 --set-url https://<host>/twilio/voice
  doppler run --project factorylm --config dev_mira_voice -- python3 mira-voice/configure_twilio_route.py --suffix 0010 --rollback
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import os
import sys
from pathlib import Path
from typing import Any

import httpx

_ROLLBACK_FILE = Path.home() / ".config" / "mira-voice" / "twilio_prior_route.json"


def _twilio_auth() -> tuple[str, str]:
    sid = os.getenv("TWILIO_ACCOUNT_SID", "").strip()
    token = os.getenv("TWILIO_AUTH_TOKEN", "").strip()
    if not sid or not token:
        raise RuntimeError("TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN must be set in environment.")
    return sid, token


def _find_number_by_suffix(client: httpx.Client, account_sid: str, suffix: str) -> dict[str, Any]:
    url = f"https://api.twilio.com/2010-04-01/Accounts/{account_sid}/IncomingPhoneNumbers.json"
    resp = client.get(url, timeout=15.0)
    resp.raise_for_status()
    numbers = resp.json().get("incoming_phone_numbers") or []
    matches = [n for n in numbers if str(n.get("phone_number", "")).endswith(suffix)]
    if not matches:
        raise RuntimeError(f"No active Twilio IncomingPhoneNumber ending in '{suffix}' found.")
    if len(matches) > 1:
        raise RuntimeError(f"Multiple Twilio numbers end in '{suffix}'; specify a longer suffix.")
    return matches[0]


def _verify_target_webhook(voice_url: str, auth_token: str) -> None:
    """Verify /health is 200 and /twilio/voice enforces fail-closed HMAC-SHA1 before routing."""
    base = voice_url.rsplit("/twilio/voice", 1)[0]
    with httpx.Client(timeout=10.0) as c:
        h = c.get(f"{base}/health")
        if h.status_code != 200 or not h.json().get("pack_db_ready"):
            raise RuntimeError(f"Target /health failed pre-flight: HTTP {h.status_code}")

        # Unsigned request MUST be rejected (403)
        bad = c.post(voice_url, data={"CallSid": "PREFLIGHT-BAD", "From": "+15550000000"})
        if bad.status_code != 403:
            raise RuntimeError(
                f"Target /twilio/voice did not reject unsigned request (HTTP {bad.status_code})"
            )

        # Properly signed request MUST return 200 TwiML with <ConversationRelay and wss://
        params = {"CallSid": "PREFLIGHT-OK", "From": "+15550000000"}
        payload = voice_url + "".join(f"{k}{params[k]}" for k in sorted(params.keys()))
        sig = base64.b64encode(
            hmac.new(auth_token.encode(), payload.encode(), hashlib.sha1).digest()
        ).decode()
        ok = c.post(voice_url, data=params, headers={"X-Twilio-Signature": sig})
        if ok.status_code != 200 or "<ConversationRelay" not in ok.text or "wss://" not in ok.text:
            raise RuntimeError(f"Signed pre-flight failed: HTTP {ok.status_code}")


def main() -> int:
    ap = argparse.ArgumentParser(
        description="Inspect, update, or roll back Twilio inbound voice route."
    )
    ap.add_argument("--suffix", default="0010", help="Last 4 digits of the dedicated Twilio number")
    ap.add_argument("--inspect", action="store_true", help="Read current inbound voice route only")
    ap.add_argument("--set-url", default="", help="HTTPS POST /twilio/voice URL to configure")
    ap.add_argument(
        "--rollback", action="store_true", help="Restore prior saved VoiceUrl/VoiceMethod"
    )
    args = ap.parse_args()

    account_sid, auth_token = _twilio_auth()
    with httpx.Client(auth=(account_sid, auth_token), timeout=15.0) as client:
        num = _find_number_by_suffix(client, account_sid, args.suffix)
        num_sid = num["sid"]
        masked = f"***{str(num.get('phone_number', ''))[-4:]}"
        cur_url = num.get("voice_url") or ""
        cur_method = num.get("voice_method") or "POST"

        if args.inspect:
            print(
                json.dumps(
                    {"number": masked, "voice_url": cur_url, "voice_method": cur_method}, indent=2
                )
            )
            return 0

        if args.rollback:
            if not _ROLLBACK_FILE.is_file():
                raise RuntimeError(f"No rollback file found at {_ROLLBACK_FILE}")
            saved = json.loads(_ROLLBACK_FILE.read_text(encoding="utf-8"))
            update_url = f"https://api.twilio.com/2010-04-01/Accounts/{account_sid}/IncomingPhoneNumbers/{num_sid}.json"
            r = client.post(
                update_url,
                data={
                    "VoiceUrl": saved["voice_url"],
                    "VoiceMethod": saved.get("voice_method", "POST"),
                },
            )
            r.raise_for_status()
            readback = _find_number_by_suffix(client, account_sid, args.suffix)
            print(
                json.dumps(
                    {
                        "action": "rollback",
                        "number": masked,
                        "restored_voice_url": readback.get("voice_url"),
                        "voice_method": readback.get("voice_method"),
                    },
                    indent=2,
                )
            )
            return 0

        if args.set_url:
            if not args.set_url.startswith("https://") or not args.set_url.endswith(
                "/twilio/voice"
            ):
                raise RuntimeError("--set-url must be an https://.../twilio/voice endpoint.")
            _verify_target_webhook(args.set_url, auth_token)
            # Save prior route privately for rollback (chmod 600)
            _ROLLBACK_FILE.parent.mkdir(parents=True, exist_ok=True)
            _ROLLBACK_FILE.write_text(
                json.dumps(
                    {"number_suffix": args.suffix, "voice_url": cur_url, "voice_method": cur_method}
                ),
                encoding="utf-8",
            )
            os.chmod(_ROLLBACK_FILE, 0o600)

            update_url = f"https://api.twilio.com/2010-04-01/Accounts/{account_sid}/IncomingPhoneNumbers/{num_sid}.json"
            r = client.post(update_url, data={"VoiceUrl": args.set_url, "VoiceMethod": "POST"})
            r.raise_for_status()
            readback = _find_number_by_suffix(client, account_sid, args.suffix)
            print(
                json.dumps(
                    {
                        "action": "updated",
                        "number": masked,
                        "prior_voice_url": cur_url,
                        "new_voice_url": readback.get("voice_url"),
                        "voice_method": readback.get("voice_method"),
                        "sms_url_unchanged": readback.get("sms_url"),
                    },
                    indent=2,
                )
            )
            return 0

    print("Specify one of --inspect, --set-url, or --rollback", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
