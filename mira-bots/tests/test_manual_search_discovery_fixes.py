"""Regression tests for the 2026-12-08 manual discovery benchmark fixes."""

from __future__ import annotations

import ssl

from shared.manual_search import judge, search


def test_full_user_manual_outranks_quickstart() -> None:
    um = search._score(
        "https://literature.rockwellautomation.com/idc/groups/literature/documents/um/520-um001_-en-e.pdf",
        "PowerFlex 525 Adjustable Frequency AC Drive User Manual",
        "Rockwell Automation",
        "PowerFlex 525",
    )
    qs = search._score(
        "https://literature.rockwellautomation.com/idc/groups/literature/documents/qs/520-qs001_-en-e.pdf",
        "PowerFlex 520-Series Adjustable Frequency AC Drive Quick Start",
        "Rockwell Automation",
        "PowerFlex 525",
    )
    assert um > qs


def test_full_manual_outranks_single_chapter_pdf() -> None:
    full = search._score(
        "https://cdn.automationdirect.com/static/manuals/gs10m/gs10m.pdf",
        "DuraPulse GS10 AC Drive User Manual",
        "AutomationDirect",
        "GS10",
    )
    ch2 = search._score(
        "https://cdn.automationdirect.com/static/manuals/gs10m/ch2.pdf",
        "Installation and Wiring Chapter 2",
        "AutomationDirect",
        "GS10",
    )
    assert full > ch2


def test_technical_manual_outranks_supplement_and_wiring_diagram() -> None:
    full = search._score(
        "https://www.yaskawa.com/delegate/getAttachment?documentId=SIEPC71061752&documentName=SIEPC71061752.pdf",
        "GA500 AC Microdrive Technical Manual",
        "Yaskawa",
        "GA500",
    )
    supp = search._score(
        "https://www.yaskawa.com/delegate/getAttachment?documentId=TOEPYAISUP12&documentName=TOEPYAISUP12.pdf",
        "GA500 Short Circuit Protection Manual Supplement",
        "Yaskawa",
        "GA500",
    )
    wd = search._score(
        "https://www.yaskawa.com/delegate/getAttachment?documentId=WD.V1000.03&documentName=WD.V1000.03.pdf",
        "V1000 Wiring Diagram",
        "Yaskawa",
        "V1000",
    )
    assert full > supp
    assert full > wd


def test_probe_ssl_context_keeps_full_tls_verification_enabled() -> None:
    ctx = search._probe_ssl_context()
    assert ctx.verify_mode == ssl.CERT_REQUIRED
    assert ctx.check_hostname is True
    assert ctx.cert_store_stats()["x509_ca"] > 0


def test_judge_max_bytes_accommodates_large_oem_manuals() -> None:
    assert judge.MAX_BYTES >= 60 * 1024 * 1024


def test_full_manual_outranks_siemens_teddatasheet() -> None:
    full = search._score(
        "https://support.industry.siemens.com/cs/attachments/24294529/440_OPI_en_0106.pdf",
        "MICROMASTER 440 Operating Instructions",
        "Siemens",
        "MICROMASTER 440",
    )
    ds = search._score(
        "https://support.industry.siemens.com/teddatasheet/?caller=SIOS&format=pdf&language=en&mlfbs=6SE6440-2UD22-2BA1",
        "Data sheet for MICROMASTER 440 - Article No. : 6SE6440-2UD22-2BA1",
        "Siemens",
        "MICROMASTER 440",
    )
    assert full > ds


def test_full_manual_outranks_abb_catalog_pdf() -> None:
    full = search._score(
        "https://library.e.abb.com/public/1234/EN_ACS580_01_HW_M.pdf",
        "ACS580-01 Hardware Manual",
        "ABB",
        "ACS580",
    )
    cat = search._score(
        "https://library.e.abb.com/public/6a4d8bfaa4164304ac9f6a1bab84d7d9/ACS580_catalog_3AUA0000145061_RevN_EN_28-9-2022_lowres.pdf",
        "ABB general purpose drives ACS580, 0.75 to 500 kW",
        "ABB",
        "ACS580",
    )
    assert full > cat


def test_full_manual_outranks_yaskawa_datasheet() -> None:
    full = search._score(
        "https://www.yaskawa.com/delegate/getAttachment?documentId=SIEPC71061752&cmd=documents&documentName=SIEPC71061752.pdf",
        "GA500 AC Microdrive Technical Manual",
        "Yaskawa",
        "GA500",
    )
    ds = search._score(
        "https://www.yaskawa.com/delegate/getAttachment?documentId=DS.GA50.01&cmd=documents&documentName=DS.GA50.01.pdf",
        "DS.GA50.01",
        "Yaskawa",
        "GA500",
    )
    assert full > ds


# ── #6475 round 1 review findings ────────────────────────────────────────────

import re
from pathlib import Path
from unittest.mock import patch

_REPO_ROOT = Path(__file__).resolve().parents[2]


def _compose_default(name: str) -> str:
    text = (_REPO_ROOT / "docker-compose.saas.yml").read_text(encoding="utf-8")
    found = re.findall(rf'{name}: "\$\{{{name}:-([^}}]*)\}}"', text)
    assert len(found) == 1, (
        f"{name}: expected one default in docker-compose.saas.yml, found {found}"
    )
    return found[0]


def test_f1_saas_compose_defaults_do_not_undercut_the_judge_defaults(monkeypatch) -> None:
    """Compose passes its own default, so the Python default never applies in production.

    Resolve the judge the way the SaaS service does with the operator overrides unset.
    """
    import importlib

    monkeypatch.setenv("MANUAL_JUDGE_MAX_BYTES", _compose_default("MANUAL_JUDGE_MAX_BYTES"))
    monkeypatch.setenv("MANUAL_JUDGE_FETCH_TIMEOUT", _compose_default("MANUAL_JUDGE_FETCH_TIMEOUT"))
    try:
        resolved = importlib.reload(judge)
        assert resolved.MAX_BYTES >= 40 * 1024 * 1024  # a 40 MiB ABB manual is not byte_cap
        assert resolved.MAX_BYTES == 60 * 1024 * 1024
        assert resolved.FETCH_TIMEOUT == 20.0
    finally:
        monkeypatch.undo()
        importlib.reload(judge)


def _organic(link: str, title: str) -> dict:
    return {"link": link, "title": title, "snippet": ""}


async def test_f3_full_manual_beats_a_catalog_number_quick_start_listed_first() -> None:
    quick = _organic(
        "https://literature.rockwellautomation.com/idc/groups/literature/documents/qs/25b-d2p3n104-qs.pdf",
        "25B-D2P3N104 Quick Start Instructions",
    )
    manual = _organic(
        "https://literature.rockwellautomation.com/idc/groups/literature/documents/um/520-um001_-en-e.pdf",
        "PowerFlex 525 User Manual",
    )

    async def fake_serper(query: str, num: int = 10):
        return [quick, manual] if "site:" in query else []

    async def fake_validate(url: str) -> bool:
        return True

    with (
        patch.object(search, "_serper_search", fake_serper),
        patch.object(search, "validate_pdf", fake_validate),
        patch.object(search._judge, "judge_enabled", lambda: False),
    ):
        result = await search.search_manual("Rockwell Automation", "25B-D2P3N104")

    assert result is not None
    assert result["url"].endswith("520-um001_-en-e.pdf")


async def test_f3_control_a_quick_start_is_still_returned_when_it_is_the_only_document() -> None:
    quick = _organic(
        "https://literature.rockwellautomation.com/idc/groups/literature/documents/qs/25b-d2p3n104-qs.pdf",
        "25B-D2P3N104 Quick Start Instructions",
    )

    async def fake_serper(query: str, num: int = 10):
        return [quick] if "site:" in query else []

    async def fake_validate(url: str) -> bool:
        return True

    with (
        patch.object(search, "_serper_search", fake_serper),
        patch.object(search, "validate_pdf", fake_validate),
        patch.object(search._judge, "judge_enabled", lambda: False),
    ):
        result = await search.search_manual("Rockwell Automation", "25B-D2P3N104")

    assert result is not None
    assert result["url"].endswith("25b-d2p3n104-qs.pdf")
