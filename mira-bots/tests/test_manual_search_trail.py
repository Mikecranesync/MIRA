"""Acquisition trail (Golden Walk 2026-10-05) and the PowerFlex 525 replay.

The trail is observability only: it records what a manual search asked, every
candidate it considered, how each was read, how they ranked and why the judge
stopped — and never changes which candidate wins. The replay tests at the bottom
pin the ranking defect the trail was built to explain; they are strict xfails
until the deterministic-ranking fix lands.
"""

from __future__ import annotations

import itertools
import json
import logging
import pathlib
import sys
from urllib.parse import urlparse

import httpx
import pytest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

import shared.manual_search.judge as judge  # noqa: E402
import shared.manual_search.search as search_mod  # noqa: E402

FIXTURE = (
    pathlib.Path(__file__).parent / "fixtures" / "manual_search" / "pf525_replay_2026-10-05.json"
)

EN_TEXT = (
    "This manual describes the installation and the fault codes of the drive. "
    "The fault list is in chapter 4 and it is for this drive. "
) * 3

GOOD = "https://oem.example.com/docs/model-x/user-manual.pdf?x-sign=SECRET123"
BIG = "https://oem.example.com/docs/model-x/hardware-manual.pdf"
PAGE = "https://oem.example.com/products/model-x"


class _Router:
    enabled = True

    async def complete(self, messages, max_tokens=1024, session_id="x", sanitize=True):
        return json.dumps(
            {
                "is_manual_for_model": True,
                "doc_type": "user_manual",
                "scope": "complete",
                "confidence": 0.95,
                "lists_fault_codes": True,
                "language": "en",
                "reason": "r",
            }
        ), {"provider": "fake", "model": "fake-1"}


@pytest.fixture
def scripted_search(monkeypatch):
    """A search whose provider returns three hits: an oversized PDF, the manual
    (behind a signed URL) and an HTML product page."""

    async def serper(query, num=10):
        return [
            {"link": BIG, "title": "Model X hardware manual"},
            {"link": GOOD, "title": "Model X user manual"},
            {"link": PAGE, "title": "Model X product page"},
        ]

    async def fetch(url, max_bytes=judge.MAX_BYTES):
        if url == BIG:
            judge._why("byte_cap")
            return None
        return b"%PDF-1.4 " + url.encode()

    async def extract(data, max_pages=8, max_chars=7000):
        return EN_TEXT

    monkeypatch.setattr(search_mod, "_serper_search", serper)
    monkeypatch.setattr(search_mod, "_oem_domains_for", lambda make: ("oem.example.com",))
    monkeypatch.setattr(search_mod, "_is_oem_host", lambda host, make: host == "oem.example.com")
    monkeypatch.setattr(judge, "_router", _Router())
    monkeypatch.setattr(judge, "fetch_pdf_bytes", fetch)
    monkeypatch.setattr(judge, "extract_text", extract)
    monkeypatch.setattr(judge, "judge_enabled", lambda: True)


async def test_trail_records_the_query_every_candidate_and_the_winner(scripted_search):
    with search_mod.acquisition_trail() as trail:
        top = await search_mod.search_manual("ExampleOEM", "Model X")
    out = trail.to_dict(top["url"])

    assert [q["pass"] for q in out["queries"]] == ["q1"]
    assert out["queries"][0]["result"] == "sent" and out["queries"][0]["hits"] == 3
    rows = {r["url"]: r for r in out["candidates"]}
    # Signed tokens never reach the trail; the row is keyed on the bare URL.
    assert "https://oem.example.com/docs/model-x/user-manual.pdf" in rows
    assert all("x-sign" not in r["url"] for r in out["candidates"])
    good = rows["https://oem.example.com/docs/model-x/user-manual.pdf"]
    assert good["selected"] is True and good["rank"] == 0 and good["read"] == "judged"
    assert good["lists_fault_codes"] is True and good["text_language"] == "en"
    assert rows[BIG]["read"] == "unfetched" and rows[BIG]["read_reason"] == "byte_cap"
    assert rows[PAGE]["not_queued"] == "not_direct_pdf" and rows[PAGE]["read"] == "unread"
    assert out["stop"] == "ideal_match"
    assert out["candidate_count"] == 3


async def test_the_trail_never_changes_the_winner(scripted_search):
    plain = await search_mod.search_manual("ExampleOEM", "Model X")
    with search_mod.acquisition_trail():
        traced = await search_mod.search_manual("ExampleOEM", "Model X")
    assert plain["url"] == traced["url"] == GOOD
    assert plain["validated"] == traced["validated"] is True


async def test_no_trail_outside_a_trail_block(scripted_search):
    assert search_mod._trail.get() is None
    await search_mod.search_manual("ExampleOEM", "Model X")
    assert search_mod._trail.get() is None


def test_trail_url_strips_query_and_fragment():
    assert (
        search_mod.trail_url("https://h.example/a/b.pdf?x-sign=abc#p2")
        == "https://h.example/a/b.pdf"
    )


@pytest.mark.parametrize(
    "url,bare",
    [
        ("https://u5933:p5933-secret@h.example/a/b.pdf", "https://h.example/a/b.pdf"),
        ("https://u5933@h.example:8443/a/b.pdf?x=1", "https://h.example:8443/a/b.pdf"),
        ("https://u5933:p5933@x@h.example/a.pdf", "https://h.example/a.pdf"),
        (
            "http://u5933:p5933-secret@[2001:db8::1]:8080/a.pdf",
            "http://[2001:db8::1]:8080/a.pdf",
        ),
    ],
    ids=["user_and_password", "user_only_with_port", "at_in_password", "ipv6_with_port"],
)
def test_trail_url_drops_userinfo_and_keeps_host_and_port(url, bare):
    # #5933: a search result's user:password part never reaches the trail.
    assert search_mod.trail_url(url) == bare


@pytest.mark.parametrize(
    "host,shown",
    [
        ("u5933:p5933-secret@h.example:8443", "h.example:8443"),
        ("h.example:8443", "h.example:8443"),  # control: no userinfo, unchanged
        ("H.Example", "H.Example"),  # control: case is not touched
        ("", ""),
        (None, None),  # control: a missing host stays missing
    ],
)
def test_a_trail_row_host_drops_userinfo_only(host, shown):
    trail = search_mod.AcquisitionTrail(
        candidates=[{"url": "https://h.example/a.pdf", "host": host, "title": "t", "score": 1}]
    )
    assert trail.to_dict()["candidates"][0]["host"] == shown


# #5940 F1, F3: a browser reads an http(s) authority after any run of slashes or
# backslashes and ends it at a backslash; Python's urlparse does neither. Where the
# two disagree, a shown URL would keep its userinfo or name a host no browser would
# go to, so the trail shows nothing (the Hub drops a row whose URL does not parse).
_REFUSED = {
    "single_slash": "https:/u5933:p5933-secret@h.example/a.pdf",
    "no_slash": "https:u5933:p5933-secret@h.example/a.pdf",
    "three_slashes": "https:///u5933:p5933-secret@h.example/a.pdf",
    "backslashes": "https:\\\\u5933:p5933-secret@h.example/a.pdf",
    "no_host_left": "https://u5933:p5933-secret@/a.pdf",
    "backslash_before_at": "https://a.example\\@b.example/a.pdf",  # a browser: a.example
    "backslash_in_userinfo": "https://u5933\\x:p5933-secret@h.example/a.pdf",
    "encoded_host": "https://u5933:p5933-secret@ex%61mple.com/a.pdf",
    # the same host to both, but a browser's path is /@h.example/a.pdf, so the
    # shown https://h.example/a.pdf would name a page the link never pointed to
    "backslash_same_host": "https://h.example\\@h.example/a.pdf",
}


@pytest.mark.parametrize("shape", sorted(_REFUSED))
def test_trail_url_refuses_an_authority_a_browser_reads_differently(shape):
    assert search_mod.trail_url(_REFUSED[shape]) == ""


@pytest.mark.parametrize(
    "url,shown",
    [
        ("https://host.example/@team/x.pdf", "https://host.example/@team/x.pdf"),
        ("https://host.example/x.pdf?by=a@b", "https://host.example/x.pdf"),
        ("https://h.example/a/b.pdf#p@2", "https://h.example/a/b.pdf"),
    ],
    ids=["at_in_path", "at_in_query", "at_in_fragment"],
)
def test_trail_url_keeps_an_at_sign_outside_the_authority(url, shown):
    # Control: an at-sign in the path, query or fragment is not userinfo to anyone.
    assert search_mod.trail_url(url) == shown


@pytest.mark.parametrize(
    "url",
    ["https:/h.example/a.pdf", "https:///a.pdf", "https://h.example\\a.pdf"],
    ids=["single_slash", "three_slashes", "backslash"],
)
def test_trail_url_leaves_a_url_without_an_at_sign_as_main_does(url):
    # Control: with no at-sign there is no userinfo for any parser, so main's output
    # stands, odd shapes included (what to show for those is #5939's question).
    assert search_mod.trail_url(url) == url


@pytest.mark.parametrize("shape", ["backslash_before_at", "no_host_left", "single_slash"])
def test_a_refused_rows_host_is_empty_too(shape):
    url = _REFUSED[shape]
    trail = search_mod.AcquisitionTrail(
        candidates=[{"url": url, "host": urlparse(url).netloc, "title": "t", "score": 1}]
    )
    row = trail.to_dict()["candidates"][0]
    assert (row["url"], row["host"]) == ("", ""), row


_ECHOED = "https://u5933:p5933-secret@parts.example.net/gs10m.pdf"
_TITLES = {
    # a provider title that repeats the link, as a browser would still read it
    "scheme": (_ECHOED, _ECHOED, "https://parts.example.net/gs10m.pdf"),
    # a title naming some other link, which a browser would read with userinfo
    "single_slash": (
        "https://parts.example.net/gs10m.pdf",
        "https:/u5933:p5933-secret@parts.example.net/gs10m.pdf",
        "https:/parts.example.net/gs10m.pdf",
    ),
    "backslashes": (
        "https://parts.example.net/gs10m.pdf",
        "https:\\\\u5933:p5933-secret@parts.example.net/gs10m.pdf",
        "https:\\\\parts.example.net/gs10m.pdf",
    ),
    # the link's own userinfo, echoed without a scheme
    "no_scheme": (
        _ECHOED,
        "u5933:p5933-secret@parts.example.net/gs10m.pdf",
        "parts.example.net/gs10m.pdf",
    ),
    # the password straddles character 120: redacting after the cut would keep "p5933"
    "across_the_cut": (
        "https://h.example/a.pdf",
        "A" * 100 + " https://u5933:p5933-secret@h.example/a.pdf",
        ("A" * 100 + " https://h.example/a.pdf")[:120],
    ),
}


@pytest.mark.parametrize("case", sorted(_TITLES))
def test_a_trail_row_title_drops_url_userinfo_before_the_cut(case):
    # #5940 F2: the title is redacted, then cut to 120 characters.
    url, title, shown = _TITLES[case]
    trail = search_mod.AcquisitionTrail(
        candidates=[{"url": url, "host": urlparse(url).netloc, "title": title, "score": 1}]
    )
    row = trail.to_dict()["candidates"][0]
    assert row["title"] == shown
    assert "u5933" not in row["title"] and "p5933" not in row["title"]


@pytest.mark.parametrize(
    "title",
    [
        "Contact sales@example.com for the GS10 manual",
        "mailto:sales@example.com",
        "GS10 manual https://parts.example.net/gs10m.pdf",
        "B" * 130,
    ],
    ids=["email", "mailto", "clean_url", "long_plain"],
)
def test_a_trail_row_title_without_url_userinfo_is_only_cut(title):
    # Control: an email address, a mailto link, a clean URL and a long plain title
    # come out exactly as main cut them.
    url = "https://h.example/a.pdf"
    trail = search_mod.AcquisitionTrail(
        candidates=[{"url": url, "host": "h.example", "title": title, "score": 1}]
    )
    assert trail.to_dict()["candidates"][0]["title"] == title[:120]


# ── the real fetch records WHY it returned nothing ──────────────────────────


def _mock_fetch(monkeypatch, handler):
    monkeypatch.setattr(search_mod, "_probe_transport", lambda: httpx.MockTransport(handler))
    monkeypatch.setattr(search_mod, "_url_is_probeable", lambda url: True)


@pytest.mark.parametrize(
    ("handler", "max_bytes", "reason"),
    [
        (lambda req: httpx.Response(200, content=b"%PDF-1.4 " + b"x" * 100), 10, "byte_cap"),
        (lambda req: httpx.Response(404), judge.MAX_BYTES, "http_404"),
        (
            lambda req: httpx.Response(200, content=b"<html>login</html>"),
            judge.MAX_BYTES,
            "not_pdf",
        ),
        (lambda req: httpx.Response(302), judge.MAX_BYTES, "redirect_without_location"),
    ],
)
async def test_fetch_records_its_failure_reason(monkeypatch, handler, max_bytes, reason):
    _mock_fetch(monkeypatch, handler)
    judge._READ_REASON.set(None)
    assert await judge.fetch_pdf_bytes("https://oem.example.com/m.pdf", max_bytes) is None
    assert judge._READ_REASON.get() == reason


async def test_fetch_timeout_is_named(monkeypatch):
    def boom(req):
        raise httpx.ReadTimeout("slow", request=req)

    _mock_fetch(monkeypatch, boom)
    judge._READ_REASON.set(None)
    assert await judge.fetch_pdf_bytes("https://oem.example.com/m.pdf") is None
    assert judge._READ_REASON.get() == "fetch_timeout"


async def test_a_successful_fetch_records_no_reason(monkeypatch):
    _mock_fetch(monkeypatch, lambda req: httpx.Response(200, content=b"%PDF-1.4 ok"))
    judge._READ_REASON.set(None)
    assert await judge.fetch_pdf_bytes("https://oem.example.com/m.pdf") == b"%PDF-1.4 ok"
    assert judge._READ_REASON.get() is None


# ── PowerFlex 525 replay (real pool + real verdicts, 2026-10-05) ────────────
#
# The stored verdicts predate the deterministic filename rules: the judge said the
# EtherNet/IP adapter manual (520com-um001, no F005) lists the drive's fault codes, so it
# tied the On Drive Guide (520-du001, F005 on p4) and the SEARCH ENGINE's result order
# picked the winner. is_match() now applies the OEM filename facts to stored verdicts too,
# so the winner is the drive's own fault volume in every order. 520-um001 (the real user
# manual) stays over the judge's 25 MB MAX_BYTES and is never read.


def _replay():
    data = json.loads(FIXTURE.read_text())
    return data["candidates"]


def test_replay_fixture_tie_is_broken_by_the_oem_filename_rules():
    by_name = {c["url"].rsplit("/", 1)[-1]: c for c in _replay()}
    du, com = by_name["520-du001_-en-e.pdf"], by_name["520com-um001_-en-e.pdf"]
    assert du["has_F005"] is True and com["has_F005"] is False
    # The stored verdict still says "manual"; the deterministic rule overrides it.
    assert com["judge"]["is_manual"] is True
    assert judge.is_ideal(du) and not judge.is_ideal(com)
    assert judge.is_rejected(com) and not judge.is_match(com)
    winners = {
        judge.rank([dict(c) for c in order])[0]["url"].rsplit("/", 1)[-1]
        for order in itertools.permutations([du, com])
    }
    assert winners == {"520-du001_-en-e.pdf"}


def test_replay_winner_always_holds_the_fault_code():
    pool = _replay()
    judged = [c for c in pool if c.get("judge")]
    for order in itertools.permutations(judged):
        top = judge.rank([dict(c) for c in order] + [dict(c) for c in pool if not c.get("judge")])[
            0
        ]
        assert top.get("has_F005") is True, top["url"]


def test_replay_winner_is_the_same_in_any_input_order():
    pool = _replay()
    judged = [c for c in pool if c.get("judge")]
    winners = {
        judge.rank([dict(c) for c in order])[0]["url"] for order in itertools.permutations(judged)
    }
    assert winners == {next(c["url"] for c in pool if c["url"].endswith("520-du001_-en-e.pdf"))}


# ── the endpoint returns the trail with every result ─────────────────────────


def _endpoint(monkeypatch, result):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    import ask_api.manual_discovery as md

    monkeypatch.setenv("MANUAL_DISCOVERY_API_KEY", "k")

    async def fake_search(make, model, deadline_at=None):
        trail = search_mod._trail.get()
        assert trail is not None, "the endpoint must open a trail around the search"
        trail.queries.append({"pass": "q1", "query": "q", "result": "sent", "hits": 1})
        trail.candidates = [
            {
                "url": GOOD,
                "host": "oem.example.com",
                "title": "t",
                "score": 175,
                "is_direct_pdf": True,
            }
        ]
        return result

    async def no_link(make):
        return None

    monkeypatch.setattr(md, "search_manual", fake_search)
    monkeypatch.setattr(md, "oem_request_link", no_link)
    app = FastAPI()
    app.include_router(md.router)
    client = TestClient(app, headers={"X-Mira-Key": "k", "X-Mira-Tenant": "t", "X-Mira-User": "u"})
    return client.post(
        "/manual-discovery/search", json={"manufacturer": "ExampleOEM", "model": "Model X"}
    ).json()


def test_endpoint_attaches_the_trail_and_marks_the_winner(monkeypatch):
    body = _endpoint(
        monkeypatch,
        {
            "url": GOOD,
            "title": "t",
            "host": "oem.example.com",
            "validated": True,
            "is_direct_pdf": True,
        },
    )
    trail = body["candidate_trail"]
    assert trail["version"] == search_mod.TRAIL_VERSION
    assert trail["queries"][0]["pass"] == "q1"
    assert trail["candidates"][0]["selected"] is True
    assert "x-sign" not in json.dumps(trail)


def test_endpoint_attaches_the_trail_when_nothing_is_found(monkeypatch):
    body = _endpoint(monkeypatch, None)
    assert body["found"] is False
    assert body["candidate_trail"]["candidates"][0]["selected"] is False


# ── Codex #4253 r1 ───────────────────────────────────────────────────────────


def test_f1_the_winner_survives_the_row_cap():
    """A fallback winner ranked beyond the cap is still in the trail, with its real rank."""
    pool = [
        {
            "url": f"https://oem.example.com/d{i}.pdf",
            "host": "oem.example.com",
            "score": 200 - i,
            "is_direct_pdf": True,
        }
        for i in range(30)
    ]
    trail = search_mod.AcquisitionTrail(candidates=pool)
    out = trail.to_dict("https://oem.example.com/d24.pdf")
    assert len(out["candidates"]) == search_mod.TRAIL_MAX_CANDIDATES
    selected = [r for r in out["candidates"] if r["selected"]]
    assert len(selected) == 1 and selected[0]["rank"] == 24
    assert out["candidate_count"] == 30


def test_f1_a_winner_inside_the_cap_is_not_duplicated():
    pool = [
        {"url": f"https://oem.example.com/d{i}.pdf", "score": 1, "is_direct_pdf": True}
        for i in range(30)
    ]
    out = search_mod.AcquisitionTrail(candidates=pool).to_dict("https://oem.example.com/d3.pdf")
    assert [r["rank"] for r in out["candidates"]] == list(range(search_mod.TRAIL_MAX_CANDIDATES))
    assert sum(r["selected"] for r in out["candidates"]) == 1


async def test_f2_a_cancelled_read_is_reported_as_interrupted_not_exhausted(monkeypatch):
    import asyncio

    started = asyncio.Event()

    async def stalled_fetch(url, max_bytes=judge.MAX_BYTES):
        started.set()
        await asyncio.sleep(30)

    monkeypatch.setattr(judge, "fetch_pdf_bytes", stalled_fetch)
    cands = [
        {
            "url": "https://oem.example.com/m.pdf",
            "title": "Model X manual",
            "score": 150,
            "is_direct_pdf": True,
        }
    ]
    trace: dict = {}
    task = asyncio.create_task(judge.judge_candidates("ExampleOEM", "Model X", cands, trace=trace))
    await started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert trace["stop"] == "cancelled"
    assert cands[0]["judge"] == {"status": "interrupted", "reason": "cancelled_during_fetch"}


async def test_f2_an_upgrade_batch_past_its_deadline_marks_its_reads_interrupted(monkeypatch):
    import asyncio

    monkeypatch.setattr(judge, "UPGRADE_DEADLINE_S", 0.3)
    monkeypatch.setattr(judge, "UPGRADE_MIN_BATCH_S", 0.01)
    monkeypatch.setattr(judge, "MAX_CANDIDATES", 1)
    monkeypatch.setattr(judge, "_router", _Router())

    async def fetch(url, max_bytes=judge.MAX_BYTES):
        if url.endswith("slow.pdf"):
            await asyncio.sleep(5)
        return b"%PDF-1.4 " + url.encode()

    async def extract(data, max_pages=8, max_chars=7000):
        # The first document is a match but not ideal (no fault list): it buys an upgrade batch.
        return EN_TEXT.replace("fault", "status")

    class _NoFaults(_Router):
        async def complete(self, messages, max_tokens=1024, session_id="x", sanitize=True):
            content, usage = await super().complete(messages, max_tokens, session_id, sanitize)
            return content.replace('"lists_fault_codes": true', '"lists_fault_codes": false'), usage

    monkeypatch.setattr(judge, "_router", _NoFaults())
    monkeypatch.setattr(judge, "fetch_pdf_bytes", fetch)
    monkeypatch.setattr(judge, "extract_text", extract)
    cands = [
        {
            "url": "https://oem.example.com/first.pdf",
            "title": "Model X manual",
            "score": 150,
            "is_direct_pdf": True,
        },
        {
            "url": "https://oem.example.com/slow.pdf",
            "title": "Model X manual",
            "score": 140,
            "is_direct_pdf": True,
        },
    ]
    trace: dict = {}
    await judge.judge_candidates("ExampleOEM", "Model X", cands, trace=trace)
    assert trace["stop"] == "upgrade_deadline"
    slow = next(c for c in cands if c["url"].endswith("slow.pdf"))
    assert slow["judge"] == {"status": "interrupted", "reason": "upgrade_deadline_during_fetch"}


def test_f2_endpoint_timeout_reports_the_interruption(monkeypatch):
    import asyncio

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    import ask_api.manual_discovery as md

    monkeypatch.setenv("MANUAL_DISCOVERY_API_KEY", "k")
    monkeypatch.setenv("MANUAL_DISCOVERY_TIMEOUT", "0.5")
    # The search's own deadline handling (#4401) is pushed past the endpoint's timeout
    # so this still covers the ENDPOINT-cancels-mid-read path (any overrunning stage).
    monkeypatch.setattr(judge, "RETURN_RESERVE_S", -60.0)

    async def serper(query, num=10):
        return [
            {
                "link": "https://oem.example.com/docs/model-x/user-manual.pdf",
                "title": "Model X user manual",
            }
        ]

    async def stalled_fetch(url, max_bytes=judge.MAX_BYTES):
        await asyncio.sleep(30)

    async def no_link(make):
        return None

    async def ok(_identity):
        return "ok"

    monkeypatch.setattr(search_mod, "_serper_search", serper)
    monkeypatch.setattr(judge, "fetch_pdf_bytes", stalled_fetch)
    monkeypatch.setattr(judge, "judge_enabled", lambda: True)
    monkeypatch.setattr(md, "oem_request_link", no_link)
    import shared.manual_search.quota as quota

    monkeypatch.setattr(quota, "reserve_provider_query", ok)
    app = FastAPI()
    app.include_router(md.router)
    client = TestClient(app, headers={"X-Mira-Key": "k", "X-Mira-Tenant": "t", "X-Mira-User": "u"})
    body = client.post(
        "/manual-discovery/search", json={"manufacturer": "ExampleOEM", "model": "Model X"}
    ).json()
    assert body["reason"] == "search_unavailable"
    trail = body["candidate_trail"]
    assert trail["stop"] == "cancelled"
    row = trail["candidates"][0]
    assert row["read"] == "interrupted" and row["read_reason"] == "cancelled_during_fetch"


def test_a_slow_read_stops_at_the_search_deadline_instead_of_an_outage(monkeypatch):
    # #4401, staging 2026-10-13: a read still running when mira-ask's discovery timeout
    # fired got the search cancelled, and the Hub said "Manual search is unavailable".
    # The search now stops its own reading before that timeout and answers normally.
    import asyncio

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    import ask_api.manual_discovery as md

    monkeypatch.setenv("MANUAL_DISCOVERY_API_KEY", "k")
    monkeypatch.setenv("MANUAL_DISCOVERY_TIMEOUT", str(judge.RETURN_RESERVE_S + 0.5))

    async def serper(query, num=10):
        return [
            {
                "link": "https://oem.example.com/docs/model-x/user-manual.pdf",
                "title": "Model X user manual",
            }
        ]

    async def stalled_fetch(url, max_bytes=judge.MAX_BYTES):
        await asyncio.sleep(30)

    async def no_link(make):
        return None

    async def ok(_identity):
        return "ok"

    monkeypatch.setattr(search_mod, "_serper_search", serper)
    monkeypatch.setattr(judge, "fetch_pdf_bytes", stalled_fetch)
    monkeypatch.setattr(judge, "judge_enabled", lambda: True)
    monkeypatch.setattr(md, "oem_request_link", no_link)
    import shared.manual_search.quota as quota

    monkeypatch.setattr(quota, "reserve_provider_query", ok)
    app = FastAPI()
    app.include_router(md.router)
    client = TestClient(app, headers={"X-Mira-Key": "k", "X-Mira-Tenant": "t", "X-Mira-User": "u"})
    body = client.post(
        "/manual-discovery/search", json={"manufacturer": "ExampleOEM", "model": "Model X"}
    ).json()
    assert body["reason"] == judge.REASON_JUDGE_UNAVAILABLE
    assert body["validated"] is False
    assert "ran out of time while downloading" in body["reason_detail"]
    assert "review before use" in body["reason_detail"]
    trail = body["candidate_trail"]
    assert trail["stop"] == "search_deadline"
    row = trail["candidates"][0]
    assert row["read"] == "interrupted" and row["read_reason"] == "search_deadline_during_fetch"


@pytest.mark.asyncio
async def test_unknown_manufacturer_website_survives_a_manual_miss(monkeypatch):
    async def hits(query):
        return [
            {
                "link": "https://novel-controls.example/support/?language=en",
                "title": "Novel Controls support",
            }
        ]

    monkeypatch.setattr(search_mod, "_serper_search", hits)
    monkeypatch.setattr(judge, "judge_enabled", lambda: False)
    with search_mod.acquisition_trail() as trail:
        candidate = await search_mod.search_manual("Novel Controls", "Z7")
    assert candidate is None  # website is not a manual candidate
    assert trail.search_page_url == "https://novel-controls.example/support/?language=en"


@pytest.mark.asyncio
async def test_no_website_is_invented_from_an_unknown_manufacturer(monkeypatch):
    async def hits(query):
        return []

    monkeypatch.setattr(search_mod, "_serper_search", hits)
    with search_mod.acquisition_trail() as trail:
        assert await search_mod.search_manual("Unlisted Maker", "Z7") is None
    assert trail.search_page_url is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "url,title",
    [
        ("https://unrelated.example/support", "Different Manufacturer support"),
        ("https://novel-controls.example/manual.pdf", "Novel Controls manual"),
        ("https://novel-controls.example/support?token=secret", "Novel Controls support"),
        ("javascript:alert(1)", "Novel Controls support"),
    ],
)
async def test_handoff_does_not_promote_unrelated_documents_or_credentials(monkeypatch, url, title):
    async def hits(query):
        return [{"link": url, "title": title}]

    async def no_pdf(url):
        return False

    monkeypatch.setattr(search_mod, "_serper_search", hits)
    monkeypatch.setattr(search_mod, "validate_pdf", no_pdf)
    monkeypatch.setattr(judge, "judge_enabled", lambda: False)
    with search_mod.acquisition_trail() as trail:
        await search_mod.search_manual("Novel Controls", "Z7")
    assert trail.search_page_url is None


@pytest.mark.asyncio
async def test_rejected_document_still_searches_for_a_website(monkeypatch):
    calls = []

    async def hits(query):
        calls.append(query)
        if "filetype:pdf" in query:
            return [
                {
                    "link": "https://novel-controls.example/Z7.pdf",
                    "title": "Novel Controls Z7 brochure",
                }
            ]
        return [
            {"link": "https://novel-controls.example/support/", "title": "Novel Controls support"}
        ]

    async def reject(make, model, candidates, **kwargs):
        return candidates

    monkeypatch.setattr(search_mod, "_serper_search", hits)
    monkeypatch.setattr(judge, "judge_enabled", lambda: True)
    monkeypatch.setattr(judge, "judge_candidates", reject)
    monkeypatch.setattr(judge, "is_match", lambda c: False)
    monkeypatch.setattr(judge, "is_rejected", lambda c: True)
    monkeypatch.setattr(
        judge, "judge_summary", lambda c: ("judged_not_applicable", "Not the manual")
    )
    with search_mod.acquisition_trail() as trail:
        candidate = await search_mod.search_manual("Novel Controls", "Z7")
    assert candidate["reason"] == "judged_not_applicable"
    assert not candidate["validated"]
    assert trail.search_page_url == "https://novel-controls.example/support/"
    assert "filetype:pdf" not in calls[-1]


# ── #5933 / #5935: what the endpoint's trail and candidate carry ─────────────

_USER, _PASSWORD = "u5933", "p5933-secret"
_SIMATIC = "6ES7214-1AG40-0XB0"
_ASIDE = (
    "https://www.example-distributor.com:8443/p/6es7214_1ag40_0xb0",
    "6ES7214_1AG40_0XB0 CPU 1214C compact",
)
_SCORED = ("https://parts.example.net/gs10m.pdf", "GS10 Drive User Manual")


def _with_userinfo(url: str) -> str:
    scheme, rest = url.split("://", 1)
    return f"{scheme}://{_USER}:{_PASSWORD}@{rest}"


def _discover(monkeypatch, caplog, enabled, hits, manufacturer, *, fetch_pdf=None, **fields):
    """The real discovery endpoint around the real search, with only the network
    edges stubbed: every query returns ``hits``, and no URL probes as a PDF.
    Returns the response body and the one MANUAL_ACQUISITION_TRAIL line it logged."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    import ask_api.manual_discovery as md

    async def serper(query, num=10):
        return [{"link": u, "title": t} for u, t in hits]

    async def no_pdf(url):
        return False

    async def no_link(make):
        return None

    async def unreachable(url, *args, **kwargs):
        judge._why("fetch_error")  # what the real fetch records for a network error
        return None

    monkeypatch.setenv("MANUAL_DISCOVERY_API_KEY", "k")
    monkeypatch.setenv("MANUAL_JUDGE_ENABLED", enabled)
    assert judge.judge_enabled() is (enabled == "1")
    monkeypatch.setattr(search_mod, "_serper_search", serper)
    monkeypatch.setattr(search_mod, "validate_pdf", no_pdf)
    monkeypatch.setattr(md, "oem_request_link", no_link)
    monkeypatch.setattr(judge, "fetch_pdf_bytes", fetch_pdf or unreachable)
    app = FastAPI()
    app.include_router(md.router)
    client = TestClient(app, headers={"X-Mira-Key": "k", "X-Mira-Tenant": "t", "X-Mira-User": "u"})
    caplog.clear()
    with caplog.at_level(logging.INFO):
        body = client.post(
            "/manual-discovery/search", json={"manufacturer": manufacturer, **fields}
        ).json()
    logged = [
        m
        for m in (r.getMessage() for r in caplog.records)
        if m.startswith("MANUAL_ACQUISITION_TRAIL ")
    ]
    assert len(logged) == 1, logged
    return body, logged[0]


@pytest.mark.parametrize(
    "failure,status,detail",
    [
        ("fetch_timeout", "unfetched", "download timed out"),
        ("byte_cap", "unfetched", "exceeded the download size limit"),
        ("ssrf_blocked", "unfetched", "blocked by the document download policy"),
        ("extract_timeout", "no_text", "text extraction timed out"),
        ("judge_unavailable", "unavailable", "model verification was unavailable"),
        ("judge_provider_overloaded", "unavailable", "verification service was overloaded"),
        ("judge_timeout", "unavailable", "Verification timed out"),
        ("judge_unparseable", "unavailable", "verification gave an incomplete result"),
    ],
)
def test_unverified_candidate_explains_the_recorded_failure(
    monkeypatch, caplog, failure, status, detail
):
    import shared.manual_search.quota as quota

    async def reserve(_identity):
        return "ok"

    async def fetch(url, max_bytes=judge.MAX_BYTES):
        if status == "unfetched":
            judge._why(failure)
            return None
        return b"%PDF-1.4 fixture"

    async def extract(data):
        if status == "no_text":
            judge._why(failure)
            return ""
        return EN_TEXT

    async def unavailable(make, model, cand, text):
        if failure != "judge_unavailable":
            judge._why(failure)
        return None

    monkeypatch.setattr(quota, "reserve_provider_query", reserve)
    monkeypatch.setattr(judge, "extract_text", extract)
    monkeypatch.setattr(judge, "judge_text", unavailable)

    body, _ = _discover(
        monkeypatch,
        caplog,
        "1",
        [_SCORED],
        "AutomationDirect",
        model="GS10",
        fetch_pdf=fetch,
    )
    assert body["found"] is True and body["validated"] is False
    assert body["reason"] == judge.REASON_JUDGE_UNAVAILABLE
    assert detail in body["reason_detail"]
    assert "review before use" in body["reason_detail"]
    row = next(row for row in body["candidate_trail"]["candidates"] if row["selected"])
    assert row["read"] == body["judge"]["status"] == status
    assert row["read_reason"] == body["judge"]["reason"]
    if failure != "judge_unavailable":
        assert row["read_reason"] == failure


_CASES = {
    # main's own candidate: a scored PDF, offered unread with the judge off
    "scored_candidate": (_SCORED, "AutomationDirect", {"model": "GS10"}),
    # #5896's row: a score-zero exact-part page, offered at a miss ending
    "set_aside_offer": (_ASIDE, "Siemens", {"catalog_number": _SIMATIC}),
}


@pytest.mark.parametrize("enabled", ["0", "1"])
@pytest.mark.parametrize("case", sorted(_CASES))
def test_the_trail_never_carries_a_results_userinfo(monkeypatch, caplog, case, enabled):
    # #5933, with the judge off as in production and on. Each row keeps its host,
    # port and path; neither the returned trail nor the logged line holds the user
    # or password.
    (url, title), make, fields = _CASES[case]
    if case == "set_aside_offer":
        assert search_mod._score(_with_userinfo(url), title, make, _SIMATIC) == 0
    body, line = _discover(
        monkeypatch, caplog, enabled, [(_with_userinfo(url), title)], make, **fields
    )
    assert body["candidate"]["url"] == _with_userinfo(url), body  # the offer is this page
    rows = body["candidate_trail"]["candidates"]
    selected = [r for r in rows if r["selected"]]
    assert len(selected) == 1, rows
    netloc = url.split("://", 1)[1].split("/", 1)[0]
    assert (selected[0]["url"], selected[0]["host"]) == (url, netloc), selected
    for text in (json.dumps(body["candidate_trail"]), line):
        assert _USER not in text and _PASSWORD not in text, text

    # Control: the same page without userinfo gives the same trail, byte for byte.
    bare_body, bare_line = _discover(monkeypatch, caplog, enabled, [(url, title)], make, **fields)
    assert bare_body["candidate_trail"] == body["candidate_trail"]
    assert bare_line == line


@pytest.mark.parametrize("enabled", ["0", "1"])
def test_an_offered_set_aside_page_returns_with_mains_fields(monkeypatch, caplog, enabled):
    # #5935: the trail tags the offered set-aside page with the pass that found it,
    # but the endpoint's candidate keeps main's fields, with no `pass` key.
    url, title = _ASIDE
    assert search_mod._score(url, title, "Siemens", _SIMATIC) == 0  # set aside
    body, _ = _discover(
        monkeypatch, caplog, enabled, [(url, title)], "Siemens", catalog_number=_SIMATIC
    )
    candidate = body["candidate"]
    assert candidate["url"] == url and candidate["validated"] is False, candidate
    expected = {"url", "title", "host", "score", "doc_type", "is_direct_pdf", "validated"}
    if enabled == "1":
        expected |= {"reason", "reason_detail", "judged_rejected"}
    assert set(candidate) == expected, sorted(candidate)
    trail = body["candidate_trail"]
    selected = [r for r in trail["candidates"] if r["selected"]]
    first = trail["queries"][0]["pass"].split()[0]  # every query returns the page
    assert [(r["url"], r["read"], r["pass"]) for r in selected] == [(url, "unread", first)]


# ── #5940: links the trail cannot verify, and titles that echo a link ─────────

_GS10 = ("AutomationDirect", {"model": "GS10"})
_UNVERIFIABLE = {
    # Codex round 1's F1: a browser reads this userinfo, Python sees no host at all
    "single_slash": "https:/u5933:p5933-secret@parts.example.net/gs10m.pdf",
    "backslashes": "https:\\\\u5933:p5933-secret@parts.example.net/gs10m.pdf",
    # F3: the userinfo comes off and no host is left
    "no_host_left": "https://u5933:p5933-secret@/gs10m.pdf",
    # Python's host is evil.example, a browser's parts.example.net
    "backslash_before_at": "https://parts.example.net\\@evil.example/gs10m.pdf",
}


@pytest.mark.parametrize("enabled", ["0", "1"])
@pytest.mark.parametrize("shape", sorted(_UNVERIFIABLE))
def test_a_link_the_trail_cannot_verify_is_shown_as_nothing(monkeypatch, caplog, shape, enabled):
    url = _UNVERIFIABLE[shape]
    make, fields = _GS10
    assert search_mod._score(url, "GS10 Drive User Manual", make, "GS10") > 0  # a candidate
    body, line = _discover(
        monkeypatch, caplog, enabled, [(url, "GS10 Drive User Manual")], make, **fields
    )
    assert body["candidate"]["url"] == url, body  # the search still offers this page
    rows = body["candidate_trail"]["candidates"]
    assert [(r["url"], r["host"], r["selected"]) for r in rows] == [("", "", True)], rows
    for text in (json.dumps(body["candidate_trail"]), line):
        for secret in ("u5933", "p5933", "evil.example"):
            assert secret not in text, (secret, text)


_ECHO_URL = _with_userinfo(_SCORED[0])
_ECHOES = {
    "scheme": (_ECHO_URL, "https://parts.example.net/gs10m.pdf"),
    "no_scheme": (
        "u5933:p5933-secret@parts.example.net/gs10m.pdf GS10 manual",
        "parts.example.net/gs10m.pdf GS10 manual",
    ),
    "across_the_cut": (
        "GS10 manual " + "A" * 88 + " " + _ECHO_URL,
        ("GS10 manual " + "A" * 88 + " https://parts.example.net/gs10m.pdf")[:120],
    ),
}


@pytest.mark.parametrize("enabled", ["0", "1"])
@pytest.mark.parametrize("case", sorted(_ECHOES))
def test_a_title_that_echoes_its_link_reaches_the_trail_without_userinfo(
    monkeypatch, caplog, case, enabled
):
    # #5940 F2: redacted before the 120-character cut, so no prefix survives either.
    title, shown = _ECHOES[case]
    make, fields = _GS10
    body, line = _discover(monkeypatch, caplog, enabled, [(_ECHO_URL, title)], make, **fields)
    assert (body["candidate"]["url"], body["candidate"]["title"]) == (_ECHO_URL, title)
    selected = [r for r in body["candidate_trail"]["candidates"] if r["selected"]]
    assert [(r["url"], r["host"], r["title"]) for r in selected] == [
        ("https://parts.example.net/gs10m.pdf", "parts.example.net", shown)
    ], selected
    for text in (json.dumps(body["candidate_trail"]), line):
        assert "u5933" not in text and "p5933" not in text, text
