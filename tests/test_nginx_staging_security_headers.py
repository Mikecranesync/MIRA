"""Contract tests for staging nginx security headers & production isolation (#3930)."""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STAGING_CONF = ROOT / "deployment" / "nginx-staging-factorylm.conf"
STG_CONF = ROOT / "deployment" / "nginx-stg-factorylm.conf"

REQUIRED_HEADERS = (
    "Strict-Transport-Security",
    "X-Content-Type-Options",
    "X-Frame-Options",
    "Referrer-Policy",
    "Permissions-Policy",
    "Content-Security-Policy",
)


def test_staging_nginx_declares_all_required_security_headers_on_both_vhosts() -> None:
    text = STAGING_CONF.read_text(encoding="utf-8")
    blocks = text.split("\nserver {")[1:]
    assert len(blocks) == 2, f"Expected 2 server blocks in {STAGING_CONF}"
    for idx, block in enumerate(blocks):
        for hdr in REQUIRED_HEADERS:
            assert f"add_header {hdr} " in block, f"Missing {hdr} in server block {idx} of {STAGING_CONF.name}"
        assert "proxy_set_header X-Forwarded-Host $host;" in block
    assert "form-action 'self' https://app-staging.factorylm.com " in blocks[0]
    assert "https://app.factorylm.com" not in blocks[0]
    # RFC 8941 quoted origin for payment Permissions-Policy on web vhost
    assert 'payment=(self \\"https://js.stripe.com\\")' in blocks[0]
    # Hub vhost CSP must stay a superset of mira-hub/src/middleware.ts (blob:, HMI self frame, Google OAuth form-action, /scan monday.com)
    hub_block = blocks[1]
    assert "img-src 'self' data: blob: https:" in hub_block
    assert "frame-src 'self' https://accounts.google.com" in hub_block
    assert "form-action 'self' https://accounts.google.com" in hub_block
    assert "location ^~ /scan" in hub_block
    assert "frame-ancestors 'self' https://*.monday.com" in hub_block


def test_staging_nginx_never_names_production_hostname_in_server_name() -> None:
    """Matches deploy-nginx-stg.yml safeguard #6 exactly."""
    text = STAGING_CONF.read_text(encoding="utf-8")
    assert re.search(r"server_name staging\.factorylm\.com;", text)
    assert re.search(r"server_name app-staging\.factorylm\.com;", text)
    prod_re = re.compile(r"server_name[^;]*(^|\s)(app\.|www\.|updates\.)?factorylm\.com(\s|;)", re.MULTILINE)
    assert not prod_re.search(text), "Production hostname leaked into staging nginx server_name!"


def test_stg_nginx_declares_security_headers_and_forwarded_host() -> None:
    text = STG_CONF.read_text(encoding="utf-8")
    for hdr in REQUIRED_HEADERS:
        assert f"add_header {hdr} " in text, f"Missing {hdr} in {STG_CONF.name}"
    assert "proxy_set_header X-Forwarded-Host $host;" in text
    assert "img-src 'self' data: blob: https:" in text
    assert "form-action 'self' https://accounts.google.com" in text
    assert "location ^~ /scan" in text


def test_only_exact_checkout_return_reaches_web_on_the_staging_hub() -> None:
    hub = STAGING_CONF.read_text().split("server_name app-staging.factorylm.com;", 1)[1]
    callback = hub.split("location = /api/checkout/complete {", 1)[1].split("\n    }", 1)[0]
    assert "limit_except GET { deny all; }" in callback
    assert "proxy_pass http://127.0.0.1:4200;" in callback
    assert "proxy_set_header X-Forwarded-Host $host;" in callback
    assert "proxy_set_header Host $host;" in callback
    assert hub.count("proxy_pass http://127.0.0.1:4200;") == 1
    assert "proxy_pass http://127.0.0.1:4101;" in hub.split("location / {", 1)[1]
