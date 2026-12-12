import importlib.util
import json
from pathlib import Path

import pytest

spec = importlib.util.spec_from_file_location(
    "ping_indexnow", Path(__file__).resolve().parents[1] / "tools/ping_indexnow.py"
)
assert spec is not None and spec.loader is not None
ping_indexnow = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ping_indexnow)


def sitemap(*rows: tuple[str, str | None]) -> bytes:
    entries = "".join(
        f"<url><loc>{url}</loc>{'<lastmod>' + lastmod + '</lastmod>' if lastmod else ''}</url>"
        for url, lastmod in rows
    )
    return (
        f'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">{entries}</urlset>'.encode()
    )


def test_dry_run_lists_new_and_changed_only(tmp_path, monkeypatch, capsys):
    state = tmp_path / "submitted.json"
    source = tmp_path / "sitemap.xml"
    old = "https://factorylm.com/equipment"
    changed = "https://factorylm.com/parameters/gs4"
    new = "https://factorylm.com/swap/gs4-to-powerflex-525"
    state.write_text(json.dumps({old: None, changed: "2026-12-10"}))
    source.write_bytes(sitemap((old, None), (changed, "2026-12-11"), (new, None)))
    original = state.read_bytes()
    monkeypatch.setattr(
        ping_indexnow, "submit_batch", lambda _urls: pytest.fail("dry run submitted URLs")
    )

    assert ping_indexnow.main(["--state", str(state), "--sitemap-file", str(source)]) == 0
    assert json.loads(capsys.readouterr().out) == {"mode": "dry-run", "urlList": [changed, new]}
    assert state.read_bytes() == original


@pytest.mark.parametrize(
    "url",
    [
        "https://example.com/equipment",
        "https://factorylm.com@elsewhere.example/",
        "http://factorylm.com/equipment",
        "https://factorylm.com/swap/a-to-b#code",
    ],
)
def test_foreign_or_noncanonical_urls_fail_closed(url):
    with pytest.raises(ValueError, match="noncanonical or foreign"):
        ping_indexnow.parse_sitemap(sitemap((url, None)))


def test_sitemap_rejects_conflicting_dates_and_empty_inputs():
    url = "https://factorylm.com/equipment"
    with pytest.raises(ValueError, match="conflicting"):
        ping_indexnow.parse_sitemap(sitemap((url, None), (url, "2026-12-11")))
    with pytest.raises(ValueError, match="no URLs"):
        ping_indexnow.parse_sitemap(sitemap())


def test_each_accepted_batch_is_recoverable_after_later_failure(tmp_path, monkeypatch):
    first = "https://factorylm.com/equipment"
    second = "https://factorylm.com/parameters"
    current = {first: "2026-12-12", second: None}
    state = tmp_path / "submitted.json"
    ping_indexnow.save_state(state, {second: "2026-12-01"})
    monkeypatch.setattr(ping_indexnow, "BATCH_LIMIT", 1)
    calls = []

    def fail_second(urls):
        calls.append(urls)
        if urls == [second]:
            raise OSError("temporary Internet failure")

    monkeypatch.setattr(ping_indexnow, "submit_batch", fail_second)
    with pytest.raises(OSError):
        ping_indexnow.submit_changes(state, current)
    assert calls == [[first], [second]]
    assert ping_indexnow.load_state(state) == {first: "2026-12-12", second: "2026-12-01"}

    monkeypatch.setattr(ping_indexnow, "submit_batch", calls.append)
    assert ping_indexnow.submit_changes(state, current) == [second]
    assert ping_indexnow.load_state(state) == current


def test_post_202_accepts_the_fixed_endpoint_and_ownership_payload(monkeypatch):
    calls = []

    class Response:
        status = 202

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            pass

    def urlopen(request, timeout):
        calls.append((request.full_url, request.get_method(), json.loads(request.data), timeout))
        return Response()

    monkeypatch.setattr(ping_indexnow.urllib.request, "urlopen", urlopen)
    urls = ["https://factorylm.com/equipment"]
    ping_indexnow.submit_batch(urls)
    assert calls == [
        (
            ping_indexnow.ENDPOINT,
            "POST",
            {
                "host": "factorylm.com",
                "key": ping_indexnow.KEY,
                "keyLocation": f"https://factorylm.com/{ping_indexnow.KEY}.txt",
                "urlList": urls,
            },
            15,
        )
    ]
