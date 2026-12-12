"""Hermetic fixture tests for tools/poll_oem_bulletins.py and 123_oem_bulletins.sql."""

from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

import poll_oem_bulletins as poller

SAMPLE_CISA_RSS = b"""<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>CISA ICS Advisories</title>
  <item>
    <title>Rockwell Automation PowerFlex 525 EtherNet/IP Vulnerability (ICSA-26-100-01)</title>
    <link>https://www.cisa.gov/news-events/ics-advisories/icsa-26-100-01</link>
    <guid>ICSA-26-100-01</guid>
    <description><![CDATA[<p>CVSS 8.6 High firmware advisory affecting Rockwell Automation PowerFlex 525 drives.</p>]]></description>
    <pubDate>Thu, 10 Dec 2026 12:00:00 +0000</pubDate>
  </item>
  <item>
    <title>Unrelated Consumer Router Firmware Update</title>
    <link>https://www.cisa.gov/news-events/ics-advisories/icsa-26-100-99</link>
    <guid>ICSA-26-100-99</guid>
    <description>Home Wi-Fi router issue with no industrial PLC or VFD impact.</description>
    <pubDate>Thu, 10 Dec 2026 12:00:00 +0000</pubDate>
  </item>
</channel></rss>
"""

SAMPLE_SIEMENS_ATOM = b"""<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Siemens ProductCERT</title>
  <entry>
    <id>SSA-424242</id>
    <title>SSA-424242: Firmware Vulnerability in SIMATIC S7-1200 and SINAMICS G120</title>
    <link rel="alternate" href="https://cert-portal.siemens.com/productcert/html/ssa-424242.html"/>
    <updated>2026-12-09T08:00:00Z</updated>
    <summary>Critical CVSS 9.1 firmware update available for SIMATIC S7-1200 CPU and SINAMICS G120 drives.</summary>
  </entry>
</feed>
"""

SAMPLE_CPSC_JSON = json.dumps(
    [
        {
            "RecallNumber": "26-111",
            "Title": "Eaton Recalls Industrial Circuit Breaker Load Centers Due to Fire Hazard",
            "Description": "Thermal overload risk in Cutler-Hammer / Eaton circuit breaker panelboards.",
            "URL": "http://www.cpsc.gov/Recalls/2026/eaton-circuit-breaker",
            "RecallDate": "2026-12-01T00:00:00",
            "Manufacturers": [{"Name": "Eaton"}],
            "Hazards": [{"Name": "Fire hazard"}],
        },
        {
            "RecallNumber": "26-999",
            "Title": "Plush Teddy Bear Toy Recall",
            "Description": "Choking hazard for children under 3.",
            "URL": "https://www.cpsc.gov/Recalls/2026/plush-toy",
            "RecallDate": "2026-12-01T00:00:00",
            "Manufacturers": [{"Name": "ToyCo"}],
            "Hazards": [{"Name": "Choking"}],
        },
    ]
).encode("utf-8")


def test_parse_cisa_siemens_and_cpsc_strict_equipment_matching():
    cisa = poller.parse_rss_items(
        SAMPLE_CISA_RSS, source_feed="cisa_ics", default_type="security_advisory"
    )
    assert len(cisa) == 1
    assert cisa[0].manufacturer == "Rockwell Automation"
    assert cisa[0].matched_slugs == ["powerflex-525"]
    assert cisa[0].severity == "high"
    assert cisa[0].advisory_type == "firmware_advisory"
    assert "<p>" not in cisa[0].summary
    assert cisa[0].official_url.startswith("https://")
    # Deterministic idempotent bulletin_id
    assert cisa[0].bulletin_id == poller.make_bulletin_id("cisa_ics", "ICSA-26-100-01")

    siemens = poller.parse_atom_entries(
        SAMPLE_SIEMENS_ATOM,
        source_feed="siemens_cert",
        default_type="firmware_advisory",
        default_mfg="Siemens",
    )
    assert len(siemens) == 1
    assert siemens[0].manufacturer == "Siemens"
    assert siemens[0].matched_slugs == ["siemens-s7-1200", "siemens-sinamics-g120"]
    assert siemens[0].severity == "critical"

    cpsc = poller.parse_cpsc_recalls(SAMPLE_CPSC_JSON, source_feed="cpsc_industrial")
    assert len(cpsc) == 1
    assert cpsc[0].manufacturer == "Eaton"
    assert cpsc[0].matched_slugs == ["eaton-breakers-panels"]
    assert cpsc[0].advisory_type == "recall"
    assert cpsc[0].severity == "critical"
    assert cpsc[0].official_url == "https://www.cpsc.gov/Recalls/2026/eaton-circuit-breaker"

    # Negative precision checks (sibling models must NOT cross-match; vendor attribution exact)
    assert poller.match_equipment("Siemens SINAMICS S200 Bootloader Issue") == ("", [])
    assert poller.match_equipment("Siemens SIRIUS 3SK2 Safety Relay") == ("", [])
    assert poller.match_equipment("Schneider Electric PowerPact J-Frame Circuit Breakers") == (
        "Schneider Electric",
        ["schneider-squared-breakers-panels"],
    )
    assert poller.match_equipment(
        "Cirrus Link MQTT Engine module for Inductive Automation Ignition"
    ) == (
        "Inductive Automation",
        ["inductive-automation-ignition"],
    )


def test_migration_123_exists_and_follows_expand_only_contract():
    repo_root = Path(__file__).resolve().parents[1]
    mig = repo_root / "mira-hub/db/migrations/123_oem_bulletins.sql"
    sql = mig.read_text(encoding="utf-8")
    assert "CREATE TABLE IF NOT EXISTS oem_bulletins" in sql
    assert "ROLLBACK-BEGIN" in sql and "ROLLBACK-END" in sql
    assert "GRANT SELECT ON oem_bulletins TO factorylm_app" in sql
    assert "SET LOCAL lock_timeout" in sql
    compat = (repo_root / "tools/migration_compat.txt").read_text(encoding="utf-8")
    assert "mira-hub/db/migrations/123_oem_bulletins.sql" in compat


def test_security_hardening_dtd_ssrf_userinfo_and_precision_rules():
    import pytest

    # XML DTD / entity bomb must be rejected before parsing
    dtd_xml = (
        b'<?xml version="1.0"?>'
        b'<!DOCTYPE lolz [<!ENTITY lol "lol">]>'
        b"<rss><channel><item><title>&lol;</title></item></channel></rss>"
    )
    with pytest.raises(ValueError, match="DTD/entity"):
        poller.parse_rss_items(dtd_xml, source_feed="cisa_ics", default_type="security_advisory")

    # fetch_url rejects non-https and userinfo URLs before opening network
    with pytest.raises(ValueError, match="https://"):
        poller.fetch_url("http://www.cisa.gov/feed.xml")
    with pytest.raises(ValueError, match="https://"):
        poller.fetch_url("file:///etc/passwd")
    with pytest.raises(ValueError, match="https://"):
        poller.fetch_url("https://www.cisa.gov@evil.test/feed.xml")

    # Userinfo / whitespace official URLs and undated entries are rejected
    bad_rss = b"""<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel>
      <item>
        <title>Rockwell Automation PowerFlex 525 Advisory</title>
        <link>https://www.cisa.gov@evil.test/icsa-1</link>
        <pubDate>Thu, 10 Dec 2026 12:00:00 +0000</pubDate>
      </item>
      <item>
        <title>Rockwell Automation PowerFlex 525 Undated Advisory</title>
        <link>https://www.cisa.gov/news-events/ics-advisories/icsa-2</link>
      </item>
    </channel></rss>"""
    assert (
        poller.parse_rss_items(bad_rss, source_feed="cisa_ics", default_type="security_advisory")
        == []
    )

    # Tightened model regex precision checks (zero sibling cross-contamination)
    assert poller.match_equipment("Rockwell FactoryTalk View CVE-2026-1756") == ("", [])
    assert poller.match_equipment("Rockwell Allen-Bradley 1756-EN2T Firmware") == (
        "Rockwell Automation",
        ["allen-bradley-controllogix-1756"],
    )
    assert poller.match_equipment("Schneider Electric Altivar ATV930 Vulnerability") == ("", [])
    assert poller.match_equipment("Schneider Electric Altivar ATV320 Firmware") == (
        "Schneider Electric",
        ["schneider-altivar-atv320"],
    )
    assert poller.match_equipment("Danfoss VLT Micro Drive FC 51 Issue") == ("", [])
    assert poller.match_equipment("Danfoss VLT AutomationDrive FC 302 Advisory") == (
        "Danfoss",
        ["danfoss-vlt-fc302"],
    )
    assert poller.match_equipment("Yaskawa GA800 Drive Security Notice") == ("", [])
    assert poller.match_equipment("Yaskawa GA500 Firmware Update") == (
        "Yaskawa",
        ["yaskawa-ga500"],
    )
    assert poller.match_equipment("WAGO 750 Series Coupler Update") == ("", [])
    assert poller.match_equipment("SEW-EURODRIVE MOVITRAC B Notice") == ("", [])
    assert poller.match_equipment("Magnetek IMPULSE G+ Series 4 Drive") == ("", [])
    assert poller.match_equipment("Magnetek IMPULSE G+ Mini Firmware") == (
        "Magnetek",
        ["magnetek-impulse-g-mini"],
    )

    # Severity boilerplate must NOT inflate info advisories to critical/high
    assert (
        poller._infer_severity(
            "Critical Manufacturing Sector update to v4.2 or higher.", "security_advisory"
        )
        == "info"
    )
    # Non-string CPSC fields do not crash
    bad_cpsc = json.dumps([{"Title": 12345, "Description": ["bad"]}]).encode("utf-8")
    assert poller.parse_cpsc_recalls(bad_cpsc, source_feed="cpsc_industrial") == []
