#!/usr/bin/env python3
"""Validate a local capture of the equipment-tool PostHog funnel."""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

FUNNEL = {
    "guide_filter_used": {"tool", "slug"},
    "swap_pair_selected": {"source_slug", "target_slug", "match_count"},
    "bulletin_link_clicked": {"source_feed", "external_id", "slug"},
    "guide_mira_handoff_click": {"tool", "slug", "manufacturer"},
}
TOOLS = {"fault", "parameter", "swap"}
SLUG = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*\Z")
IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}\Z")
MANUFACTURER = re.compile(r"[\w &().,+/-]{1,80}\Z")


def check_funnel(events: object) -> None:
    if not isinstance(events, list):
        raise ValueError("capture must be a JSON list")
    names = iter(FUNNEL)
    expected = next(names)
    ordered = []
    for entry in events:
        if not isinstance(entry, dict) or not isinstance(event := entry.get("event"), str):
            raise ValueError("each capture entry needs an event name")
        if event not in FUNNEL:
            continue
        props = entry.get("properties")
        if not isinstance(props, dict) or props.keys() != FUNNEL[event]:
            raise ValueError(f"{event} has missing or unexpected properties")
        for key, value in props.items():
            if key in {"slug", "source_slug", "target_slug"}:
                valid = isinstance(value, str) and SLUG.fullmatch(value)
            elif key == "tool":
                valid = isinstance(value, str) and value in TOOLS
            elif key == "match_count":
                valid = type(value) is int and value >= 0
            elif key == "manufacturer":
                valid = isinstance(value, str) and value.strip() and MANUFACTURER.fullmatch(value)
            else:
                valid = isinstance(value, str) and IDENTIFIER.fullmatch(value)
            if not valid:
                raise ValueError(f"{event} has an invalid {key}")
        if event == expected:
            ordered.append(props)
            expected = next(names, None)
    if expected is not None:
        raise ValueError(f"capture is missing the ordered {expected} step")

    filtered, pair, bulletin, handoff = ordered
    source = pair["source_slug"]
    target = pair["target_slug"]
    if filtered["tool"] != "parameter" or filtered["slug"] != source:
        raise ValueError("the swap must start with the filtered model in the parameter tool")
    if source == target:
        raise ValueError("the swap must compare different models")
    if pair["match_count"] < 1:
        raise ValueError("the swap must include a cited equivalent")
    if bulletin["slug"] not in (source, target):
        raise ValueError("the advisory must apply to a selected model")
    if handoff["tool"] != "swap":
        raise ValueError("the MIRA handoff must come from the swap tool")
    if handoff["slug"] != "-to-".join(sorted((source, target))):
        raise ValueError("the MIRA handoff must identify the canonical swap pair")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("capture", type=Path, help="JSON from a stubbed posthog.capture")
    args = parser.parse_args(argv)
    try:
        check_funnel(json.loads(args.capture.read_text(encoding="utf-8")))
    except (OSError, ValueError) as exc:
        print(f"Equipment funnel: {exc}", file=sys.stderr)
        return 1
    print("Equipment funnel: all four events describe one cited swap journey")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
