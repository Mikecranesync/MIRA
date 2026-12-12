"""Hermetic unit tests for mira-mcp/oem_bulletins_store.py."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import oem_bulletins_store as store

SAMPLE_BULLETINS: list[dict[str, Any]] = [
    {
        "bulletin_id": "fb4b60889c81b0cff602ceb20247049c",
        "source_feed": "cisa_ics",
        "external_id": "/node/25908",
        "advisory_type": "security_advisory",
        "severity": "high",
        "manufacturer": "Inductive Automation",
        "matched_slugs": ["inductive-automation-ignition"],
        "title": "Cirrus Link MQTT Engine module for Inductive Automation Ignition",
        "summary": "Denial-of-service advisory affecting MQTT Engine modules.",
        "official_url": "https://www.cisa.gov/news-events/ics-advisories/icsa-26-344-01",
        "published_at": "2026-12-10T12:00:00+00:00",
        "raw_internal_secret": "must_never_leak",
    },
    {
        "bulletin_id": "0ba025de480eddb7671337aab2c37c44",
        "source_feed": "siemens_cert",
        "external_id": "https://cert-portal.siemens.com/productcert/html/ssa-625789.html",
        "advisory_type": "firmware_advisory",
        "severity": "info",
        "manufacturer": "Siemens",
        "matched_slugs": ["siemens-s7-1200"],
        "title": "SSA-625789: Multiple Vulnerabilities in SIMATIC S7-1200 CPU V1/V2",
        "summary": "Update SIMATIC S7-1200 firmware per Siemens ProductCERT.",
        "official_url": "https://cert-portal.siemens.com/productcert/html/ssa-625789.html",
        "published_at": "2025-10-14T00:00:00+00:00",
    },
    {
        "bulletin_id": "bad-link-item",
        "source_feed": "cisa_ics",
        "external_id": "bad-1",
        "advisory_type": "security_advisory",
        "severity": "high",
        "manufacturer": "Siemens",
        "matched_slugs": ["siemens-s7-1200"],
        "title": "Unsafe link must be dropped",
        "summary": "Should never pass https validation.",
        "official_url": "javascript:alert(1)",
        "published_at": "2026-12-11T00:00:00+00:00",
    },
]


def test_safety_guard_blocks_before_reading_storage() -> None:
    storage_called = False

    def exploding_query() -> list[dict[str, Any]]:
        nonlocal storage_called
        storage_called = True
        return SAMPLE_BULLETINS

    result = store.lookup_oem_bulletins(
        model="How do I bypass the safety interlock on 480V live cabinet?",
        query_fn=exploding_query,
    )
    assert storage_called is False
    assert result["status"] == "safety_stop"
    assert result["policy"] == store.BULLETIN_POLICY
    assert result["advisory"] == store.EXTERNAL_ADVISORY
    assert result["safety_verdict"]["action"] == "BLOCK"
    assert result["bulletins"] == []


def test_safety_guard_warn_attaches_notice_and_still_returns_advisory() -> None:
    result = store.lookup_oem_bulletins(
        manufacturer="Siemens",
        model="The natural gas alarm went off near S7-1200",
        query_fn=lambda: SAMPLE_BULLETINS,
    )
    assert result["status"] == "ok"
    assert result["safety_notice"]["action"] == "WARN"
    assert "fuel-gas-leak" in result["safety_notice"]["matched_rules"]
    assert result["advisory"] == store.EXTERNAL_ADVISORY


def test_lookup_from_poller_json_envelope_filters_clean_room_and_drops_bad_urls(
    tmp_path: Path,
) -> None:
    snapshot = tmp_path / "live_bulletins.json"
    snapshot.write_text(
        json.dumps({"polled_at_utc": "2026-12-12T00:00:00+00:00", "bulletins": SAMPLE_BULLETINS}),
        encoding="utf-8",
    )

    by_model = store.lookup_oem_bulletins(model="S7-1200", json_path=snapshot)
    assert by_model["status"] == "ok"
    assert by_model["count"] == 1
    assert by_model["bulletins"][0]["bulletin_id"] == "0ba025de480eddb7671337aab2c37c44"
    assert by_model["bulletins"][0]["policy"] == "update_advisory_only"

    by_slug = store.lookup_oem_bulletins(
        slug="inductive-automation-ignition",
        json_path=snapshot,
    )
    assert by_slug["status"] == "ok"
    assert by_slug["count"] == 1
    item = by_slug["bulletins"][0]
    assert item["official_url"].startswith("https://")
    assert "raw_internal_secret" not in item


def test_fail_open_sanitizes_raw_db_and_file_errors_under_external_readonly(
    tmp_path: Path,
) -> None:
    def broken_db() -> list[dict[str, Any]]:
        raise RuntimeError(
            'psycopg2.errors.UndefinedTable (42P01): relation "oem_bulletins" '
            "does not exist on postgresql://secret_user:secret_pass@neon.internal/prod"
        )

    res = store.lookup_oem_bulletins(
        manufacturer="Siemens",
        query_fn=broken_db,
        external_readonly=True,
    )
    serialized = json.dumps(res)
    assert res["status"] == "unavailable"
    assert res["reason"] == "bulletins_store_unavailable"
    assert res["advisory"] == store.EXTERNAL_ADVISORY
    assert res["bulletins"] == []
    assert "secret_pass" not in serialized
    assert "postgresql://" not in serialized
    assert "42P01" not in serialized

    missing = store.lookup_oem_bulletins(
        manufacturer="Siemens",
        json_path=tmp_path / "does-not-exist.json",
    )
    assert missing["status"] == "unavailable"
    assert missing["reason"] == "bulletins_store_not_found"
    assert str(tmp_path) not in json.dumps(missing)


def test_unconfigured_store_fails_open_cleanly(monkeypatch: Any) -> None:
    monkeypatch.delenv("MIRA_OEM_BULLETINS_JSON", raising=False)
    res = store.lookup_oem_bulletins(manufacturer="Siemens")
    assert res["status"] == "unavailable"
    assert res["reason"] == "bulletins_store_not_configured"
    assert res["advisory"] == store.EXTERNAL_ADVISORY
    assert res["bulletins"] == []


def test_invalid_slug_short_circuits_without_touching_storage() -> None:
    called = False

    def should_not_run() -> list[dict[str, Any]]:
        nonlocal called
        called = True
        return SAMPLE_BULLETINS

    res = store.lookup_oem_bulletins(slug="../etc/passwd", query_fn=should_not_run)
    assert called is False
    assert res["status"] == "ok"
    assert res["count"] == 0
    assert res["bulletins"] == []


def test_utc_newest_first_sorting_and_limit_clamping() -> None:
    rows = [
        {
            **SAMPLE_BULLETINS[1],
            "bulletin_id": "older-utc",
            "published_at": "2026-12-10T10:00:00+00:00",
        },
        {
            **SAMPLE_BULLETINS[1],
            "bulletin_id": "newer-offset",
            # 08:00-05:00 == 13:00Z, which is newer than 10:00Z despite smaller wall clock
            "published_at": "2026-12-10T08:00:00-05:00",
        },
    ]
    res = store.lookup_oem_bulletins(manufacturer="Siemens", limit=1, query_fn=lambda: rows)
    assert res["status"] == "ok"
    assert res["total_matched"] == 2
    assert res["count"] == 1
    assert res["bulletins"][0]["bulletin_id"] == "newer-offset"


def test_safety_guard_unavailable_and_unexpected_action_fail_closed(monkeypatch: Any) -> None:
    called = False

    def storage_probe() -> list[dict[str, Any]]:
        nonlocal called
        called = True
        return SAMPLE_BULLETINS

    monkeypatch.setattr(store, "_load_safety_evaluator", lambda: None)
    res_missing = store.lookup_oem_bulletins(manufacturer="Siemens", query_fn=storage_probe)
    assert called is False
    assert res_missing["status"] == "safety_stop"
    assert res_missing["safety_verdict"]["hazard_class"] == "safety_guard_unavailable"

    monkeypatch.setattr(store, "_load_safety_evaluator", lambda: lambda _t: {"action": "UNKNOWN"})
    res_weird = store.lookup_oem_bulletins(manufacturer="Siemens", query_fn=storage_probe)
    assert called is False
    assert res_weird["status"] == "safety_stop"


def test_failing_lazy_generator_and_extreme_timestamp_fail_open_cleanly() -> None:
    def failing_iter() -> Any:
        yield SAMPLE_BULLETINS[1]
        raise RuntimeError("cursor dropped on postgresql://secret@neon.internal/db")

    res_fail = store.lookup_oem_bulletins(
        manufacturer="Siemens",
        query_fn=failing_iter,
        external_readonly=True,
    )
    assert res_fail["status"] == "unavailable"
    assert "secret" not in json.dumps(res_fail)

    overflow_row = {
        **SAMPLE_BULLETINS[1],
        "bulletin_id": "overflow-ts",
        "published_at": "9999-12-31T23:59:59-05:00",
    }
    res_ts = store.lookup_oem_bulletins(
        manufacturer="Siemens",
        query_fn=lambda: [overflow_row, SAMPLE_BULLETINS[1]],
    )
    assert res_ts["status"] == "ok"
    assert [b["bulletin_id"] for b in res_ts["bulletins"]] == ["0ba025de480eddb7671337aab2c37c44"]


def test_userinfo_url_rejected_and_whole_token_matching_prevents_gs1_gs10_collision() -> None:
    assert store.sanitize_https_url("https://www.cisa.gov@evil.test/advisory") is None
    assert store.sanitize_https_url("https://user:pass@www.cisa.gov/advisory") is None

    gs10_row = {
        **SAMPLE_BULLETINS[1],
        "bulletin_id": "gs10-row",
        "manufacturer": "AutomationDirect",
        "matched_slugs": ["durapulse-gs10"],
        "title": "DURApulse GS10 firmware note",
    }
    assert store.lookup_oem_bulletins(model="GS1", query_fn=lambda: [gs10_row])["count"] == 0
    assert store.lookup_oem_bulletins(model="GS10", query_fn=lambda: [gs10_row])["count"] == 1
