"""Unit tests for the GET / MIRA Voice landing card."""

from __future__ import annotations

from fastapi.testclient import TestClient

from mira_voice.app import create_app


def test_root_landing_returns_html_card_with_required_links() -> None:
    app = create_app(":memory:", offline_only=True)
    client = TestClient(app)

    resp = client.get("/")
    assert resp.status_code == 200
    assert "text/html" in resp.headers.get("content-type", "")

    body = resp.text
    assert "MIRA Voice" in body
    assert 'href="/companion/join"' in body
    assert 'href="/health"' in body
    assert 'href="https://factorylm.com"' in body

    # Excluded from OpenAPI schema per include_in_schema=False
    assert "/" not in app.openapi().get("paths", {})
