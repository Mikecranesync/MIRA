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
