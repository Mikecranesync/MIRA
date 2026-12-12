#!/usr/bin/env python3
"""Daily read-only poller for official OEM technical bulletins, recalls & ICS advisories.

Follows ``docs/drive-commander/runbook-rss-product-update-adapter.md``:
  - Strictly consumes official, zero-login machine-readable feeds (CISA ICS-CERT XML,
    Siemens ProductCERT Atom, CPSC Recalls JSON) — zero HTML scraping, zero login bypasses.
  - Classified ``update_advisory_only``: NEVER modifies verified OEM manual packs.
  - Strict equipment-identity matcher requiring explicit OEM + model-family tokens
    (zero fuzzy guessing, zero consumer-product false positives).
  - Safe by default (``--dry-run``): prints/writes matched advisory proof JSON without
    touching NeonDB unless ``--write-neon`` is explicitly passed. Write mode requires
    migration ``123_oem_bulletins.sql``.

Usage:
    # Live read-only dry-run proof (0 DB writes, $0 spend):
    python3 tools/poll_oem_bulletins.py --dry-run

    # Save live proof artifact to JSON:
    python3 tools/poll_oem_bulletins.py --dry-run --out-json /tmp/bulletins_proof.json
"""

from __future__ import annotations

import argparse
import email.utils
import hashlib
import html
import ipaddress
import json
import os
import re
import socket
import sys
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import xml.parsers.expat as expat
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

USER_AGENT = "FactoryLM-OEM-Bulletin-Poller/1.0 (+https://factorylm.com)"
MAX_FEED_BYTES = 10 * 1024 * 1024  # 10 MiB hard cap per feed
_CONTROL_OR_SPACE_RE = re.compile(r"[\x00-\x1f\x7f\s]")

OFFICIAL_FEEDS: dict[str, dict[str, str]] = {
    "cisa_ics": {
        "url": "https://www.cisa.gov/cybersecurity-advisories/ics-advisories.xml",
        "format": "rss",
        "default_type": "security_advisory",
        "classification": "official · update_advisory_only",
    },
    "siemens_cert": {
        "url": "https://cert-portal.siemens.com/productcert/rss/advisories.atom",
        "format": "atom",
        "default_type": "firmware_advisory",
        "classification": "official · update_advisory_only",
    },
    "cpsc_industrial": {
        "url": "https://www.saferproducts.gov/RestWebServices/Recall?format=json&RecallTitle=breaker",
        "format": "cpsc_json",
        "default_type": "recall",
        "classification": "official · update_advisory_only",
    },
}


@dataclass(frozen=True)
class EquipmentMatchRule:
    slug: str
    manufacturer: str
    mfg_pattern: re.Pattern[str]
    model_pattern: re.Pattern[str]


# Canonical equipment identity rules matching CANONICAL_MODEL_META slugs.
# Every rule requires BOTH manufacturer context AND exact model-family tokens.
EQUIPMENT_MATCH_RULES: tuple[EquipmentMatchRule, ...] = (
    # Rockwell Automation / Allen-Bradley
    EquipmentMatchRule(
        "powerflex-525",
        "Rockwell Automation",
        re.compile(r"\b(?:rockwell|allen[- ]bradley)\b", re.I),
        re.compile(r"\bpowerflex\s*(?:525|520)\b", re.I),
    ),
    EquipmentMatchRule(
        "powerflex-755",
        "Rockwell Automation",
        re.compile(r"\b(?:rockwell|allen[- ]bradley)\b", re.I),
        re.compile(r"\bpowerflex\s*(?:755|750)\b", re.I),
    ),
    EquipmentMatchRule(
        "powerflex-700",
        "Rockwell Automation",
        re.compile(r"\b(?:rockwell|allen[- ]bradley)\b", re.I),
        re.compile(r"\bpowerflex\s*700\b", re.I),
    ),
    EquipmentMatchRule(
        "powerflex-40",
        "Rockwell Automation",
        re.compile(r"\b(?:rockwell|allen[- ]bradley)\b", re.I),
        re.compile(r"\bpowerflex\s*40p?\b", re.I),
    ),
    EquipmentMatchRule(
        "allen-bradley-controllogix-1756",
        "Rockwell Automation",
        re.compile(r"\b(?:rockwell|allen[- ]bradley)\b", re.I),
        re.compile(r"\b(?:controllogix|1756-[a-z0-9]+)\b", re.I),
    ),
    EquipmentMatchRule(
        "allen-bradley-micro820",
        "Rockwell Automation",
        re.compile(r"\b(?:rockwell|allen[- ]bradley)\b", re.I),
        re.compile(r"\b(?:micro820|micro800|2080-lc20)\b", re.I),
    ),
    EquipmentMatchRule(
        "allen-bradley-micro810",
        "Rockwell Automation",
        re.compile(r"\b(?:rockwell|allen[- ]bradley)\b", re.I),
        re.compile(r"\b(?:micro810|2080-lc10)\b", re.I),
    ),
    EquipmentMatchRule(
        "allen-bradley-kinetix-300",
        "Rockwell Automation",
        re.compile(r"\b(?:rockwell|allen[- ]bradley)\b", re.I),
        re.compile(r"\bkinetix\s*300\b", re.I),
    ),
    EquipmentMatchRule(
        "allen-bradley-guardmaster",
        "Rockwell Automation",
        re.compile(r"\b(?:rockwell|allen[- ]bradley)\b", re.I),
        re.compile(r"\bguardmaster\b", re.I),
    ),
    EquipmentMatchRule(
        "allen-bradley-smc-50",
        "Rockwell Automation",
        re.compile(r"\b(?:rockwell|allen[- ]bradley)\b", re.I),
        re.compile(r"\bsmc-?50\b", re.I),
    ),
    # Siemens
    EquipmentMatchRule(
        "siemens-sinamics-g120",
        "Siemens",
        re.compile(r"\bsiemens\b", re.I),
        re.compile(r"\bsinamics\s*g120c?\b", re.I),
    ),
    EquipmentMatchRule(
        "siemens-sinamics-v20",
        "Siemens",
        re.compile(r"\bsiemens\b", re.I),
        re.compile(r"\bsinamics\s*v20\b", re.I),
    ),
    EquipmentMatchRule(
        "siemens-s7-1200",
        "Siemens",
        re.compile(r"\bsiemens\b", re.I),
        re.compile(r"\b(?:simatic\s*)?s7-?1200\b", re.I),
    ),
    EquipmentMatchRule(
        "siemens-sirius-3rw44",
        "Siemens",
        re.compile(r"\bsiemens\b", re.I),
        re.compile(r"\bsirius\s*3rw44\b", re.I),
    ),
    # Schneider Electric
    EquipmentMatchRule(
        "schneider-altivar-atv320",
        "Schneider Electric",
        re.compile(r"\bschneider(?:\s+electric)?\b", re.I),
        re.compile(r"\b(?:altivar\s*320|atv\s*320)\b", re.I),
    ),
    EquipmentMatchRule(
        "schneider-lexium-32a",
        "Schneider Electric",
        re.compile(r"\bschneider(?:\s+electric)?\b", re.I),
        re.compile(r"\blexium\s*32\w*\b", re.I),
    ),
    # ABB
    EquipmentMatchRule(
        "abb-acs580",
        "ABB",
        re.compile(r"\babb\b", re.I),
        re.compile(r"\bacs\s*580\b", re.I),
    ),
    EquipmentMatchRule(
        "abb-acs150",
        "ABB",
        re.compile(r"\babb\b", re.I),
        re.compile(r"\bacs\s*150\b", re.I),
    ),
    EquipmentMatchRule(
        "abb-acs355",
        "ABB",
        re.compile(r"\babb\b", re.I),
        re.compile(r"\bacs\s*355\b", re.I),
    ),
    EquipmentMatchRule(
        "abb-pst-softstarter",
        "ABB",
        re.compile(r"\babb\b", re.I),
        re.compile(r"\bpst[bx]?\s*softstarter|\bsoftstarter\s*pst\b", re.I),
    ),
    # AutomationDirect
    EquipmentMatchRule(
        "durapulse-gs4",
        "AutomationDirect",
        re.compile(r"\bautomation\s*direct\b|\bdurapulse\b", re.I),
        re.compile(r"\bgs4\b", re.I),
    ),
    EquipmentMatchRule(
        "durapulse-gs20",
        "AutomationDirect",
        re.compile(r"\bautomation\s*direct\b|\bdurapulse\b", re.I),
        re.compile(r"\bgs20\b", re.I),
    ),
    EquipmentMatchRule(
        "durapulse-gs10",
        "AutomationDirect",
        re.compile(r"\bautomation\s*direct\b|\bdurapulse\b", re.I),
        re.compile(r"\bgs10\b", re.I),
    ),
    # Danfoss, Yaskawa, Omron, WAGO, SEW, Magnetek, Eaton
    EquipmentMatchRule(
        "danfoss-vlt-fc302",
        "Danfoss",
        re.compile(r"\bdanfoss\b", re.I),
        re.compile(r"\b(?:vlt\s+automationdrive\s+fc\s*30[12]|fc\s*302|fc\s*301)\b", re.I),
    ),
    EquipmentMatchRule(
        "yaskawa-ga500",
        "Yaskawa",
        re.compile(r"\byaskawa\b", re.I),
        re.compile(r"\bga\s*500\b", re.I),
    ),
    EquipmentMatchRule(
        "omron-3g3mx2",
        "Omron",
        re.compile(r"\bomron\b", re.I),
        re.compile(r"\b(?:3g3mx2|mx2)\b", re.I),
    ),
    EquipmentMatchRule(
        "omron-cp1e",
        "Omron",
        re.compile(r"\bomron\b", re.I),
        re.compile(r"\b(?:cp1e|sysmac\s*cp1)\b", re.I),
    ),
    EquipmentMatchRule(
        "wago-750-8202-pfc200",
        "WAGO",
        re.compile(r"\bwago\b", re.I),
        re.compile(r"\b(?:pfc\s*200|750-?820[0-9])\b", re.I),
    ),
    EquipmentMatchRule(
        "sew-movitrac-lte-b",
        "SEW-EURODRIVE",
        re.compile(r"\bsew[- ]eurodrive\b", re.I),
        re.compile(r"\bmovitrac\s+lte[- ]?b\b", re.I),
    ),
    EquipmentMatchRule(
        "magnetek-impulse-g-mini",
        "Magnetek",
        re.compile(r"\bmagnetek\b|\bcolumbus\s+mckinnon\b", re.I),
        re.compile(r"\bimpulse\s*g\+?\s*mini\b", re.I),
    ),
    EquipmentMatchRule(
        "eaton-breakers-panels",
        "Eaton",
        re.compile(r"\beaton\b|\bcutler[- ]hammer\b", re.I),
        re.compile(
            r"\b(?:circuit\s+breaker|meter\s+breaker|panelboard|load\s*center|switchgear|contactor)\b",
            re.I,
        ),
    ),
    EquipmentMatchRule(
        "schneider-squared-breakers-panels",
        "Schneider Electric",
        re.compile(r"\bschneider(?:\s+electric)?\b|\bsquare\s*d\b", re.I),
        re.compile(
            r"\b(?:circuit\s+breaker|powerpact|panelboard|load\s*center|switchgear)\b", re.I
        ),
    ),
    EquipmentMatchRule(
        "inductive-automation-ignition",
        "Inductive Automation",
        re.compile(r"\binductive\s+automation\b|\bcirrus\s+link\b", re.I),
        re.compile(r"\bignition\b", re.I),
    ),
)

_HTML_TAG_RE = re.compile(r"<[^>]+>")
_WS_RE = re.compile(r"\s+")
_ATOM_NS = {"atom": "http://www.w3.org/2005/Atom"}


@dataclass(frozen=True)
class MatchedBulletin:
    bulletin_id: str
    source_feed: str
    external_id: str
    advisory_type: str
    severity: str
    manufacturer: str
    matched_slugs: list[str]
    title: str
    summary: str
    official_url: str
    published_at: str


def _validate_https_url(raw: Any) -> str | None:
    """Validate that a URL is a clean ``https://`` URL with a host and no userinfo."""
    if not isinstance(raw, str):
        return None
    trimmed = raw.strip()
    if not trimmed or _CONTROL_OR_SPACE_RE.search(trimmed):
        return None
    try:
        parsed = urllib.parse.urlsplit(trimmed)
    except ValueError:
        return None
    if (
        parsed.scheme.lower() != "https"
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
    ):
        return None
    return trimmed


def _parse_xml_safely(xml_bytes: bytes) -> ET.Element:
    """Reject XML DTD/ENTITY declarations and oversized feeds before ElementTree parsing."""
    if len(xml_bytes) > MAX_FEED_BYTES:
        raise ValueError(f"XML feed exceeds {MAX_FEED_BYTES} byte limit")

    def _forbid(*_args: Any, **_kwargs: Any) -> None:
        raise ValueError("XML DTD/entity declarations are forbidden")

    guard = expat.ParserCreate()
    guard.StartDoctypeDeclHandler = _forbid
    guard.EntityDeclHandler = _forbid
    guard.UnparsedEntityDeclHandler = _forbid
    guard.ExternalEntityRefHandler = lambda *_a: (_forbid() or 0)
    guard.Parse(xml_bytes, True)

    return ET.fromstring(xml_bytes)  # noqa: S314 (DTD/entity rejected by Expat guard above)


def _clean_plain_text(raw: Any, max_len: int) -> str:
    if not isinstance(raw, str):
        return ""
    unescaped = html.unescape(raw)
    stripped = _HTML_TAG_RE.sub(" ", unescaped)
    text = _WS_RE.sub(" ", stripped).strip()
    if len(text) <= max_len:
        return text
    cut = text[: max_len - 1].rsplit(" ", 1)[0].rstrip(" ,;:-")
    return f"{cut}…" if cut else text[: max_len - 1] + "…"


def _parse_iso_datetime(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    val = raw.strip()
    if not val:
        return None
    # Try ISO-8601 first (Atom / CPSC)
    try:
        dt = datetime.fromisoformat(val.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat()
    except (ValueError, OverflowError):
        pass
    # Try RFC 2822 (RSS pubDate)
    try:
        dt = email.utils.parsedate_to_datetime(val)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat()
    except Exception:
        return None


_CRITICAL_BOILERPLATE_RE = re.compile(
    r"\bcritical\s+(?:infrastructure|manufacturing|sector|sectors)\b", re.I
)
_CRITICAL_SEV_RE = re.compile(
    r"\b(?:critical\s+(?:vulnerability|vulnerabilities|severity|flaw|cvss|firmware|security|update|advisory)"
    r"|severity\s*[:=-]?\s*critical|cvss(?:\s+v\d(?:\.\d)?)?\s*[:=-]?\s*(?:9\.\d|10\.0)"
    r"|fire\s+hazard|shock\s+hazard|electrocution)\b",
    re.I,
)
_HIGH_SEV_RE = re.compile(
    r"\b(?:high\s+(?:severity|risk|impact|firmware|security|vulnerability)|severity\s*[:=-]?\s*high"
    r"|cvss(?:\s+v\d(?:\.\d)?)?\s*[:=-]?\s*[78]\.\d|recall|safety\s+advisory)\b",
    re.I,
)
_MEDIUM_SEV_RE = re.compile(
    r"\b(?:medium\s+(?:severity|risk|impact)|severity\s*[:=-]?\s*medium"
    r"|cvss(?:\s+v\d(?:\.\d)?)?\s*[:=-]?\s*[456]\.\d)\b",
    re.I,
)


def _infer_severity(text: str, default_type: str) -> str:
    cleaned = _CRITICAL_BOILERPLATE_RE.sub(" ", text)
    if _CRITICAL_SEV_RE.search(cleaned):
        return "critical"
    if _HIGH_SEV_RE.search(cleaned):
        return "high"
    if _MEDIUM_SEV_RE.search(cleaned):
        return "medium"
    return "high" if default_type == "recall" else "info"


def _infer_advisory_type(text: str, default_type: str) -> str:
    low = text.lower()
    if "recall" in low:
        return "recall"
    if "safety" in low and ("bulletin" in low or "hazard" in low):
        return "safety_bulletin"
    if "firmware" in low:
        return "firmware_advisory"
    return default_type


def match_equipment(text: str, *, default_mfg: str = "") -> tuple[str, list[str]]:
    """Return (primary_manufacturer, sorted_matched_slugs) using strict OEM + model rules."""
    haystack = f"{default_mfg} {text}".strip()
    slugs: list[str] = []
    primary_mfg = ""
    for rule in EQUIPMENT_MATCH_RULES:
        if rule.mfg_pattern.search(haystack) and rule.model_pattern.search(haystack):
            if rule.slug not in slugs:
                slugs.append(rule.slug)
            if not primary_mfg:
                primary_mfg = rule.manufacturer
    return primary_mfg, sorted(slugs)


def make_bulletin_id(source_feed: str, external_id: str) -> str:
    return hashlib.sha256(f"{source_feed}:{external_id}".encode("utf-8")).hexdigest()[:32]


def parse_rss_items(
    xml_bytes: bytes, *, source_feed: str, default_type: str
) -> list[MatchedBulletin]:
    root = _parse_xml_safely(xml_bytes)
    results: list[MatchedBulletin] = []
    for item in root.findall(".//item"):
        title = _clean_plain_text(item.findtext("title"), 200)
        link = _validate_https_url(item.findtext("link"))
        guid = (item.findtext("guid") or link or title).strip()
        desc = _clean_plain_text(item.findtext("description"), 300)
        pub = _parse_iso_datetime(item.findtext("pubDate"))
        if not title or link is None or pub is None:
            continue
        blob = f"{title} {desc}"
        mfg, slugs = match_equipment(blob)
        if not slugs:
            continue
        results.append(
            MatchedBulletin(
                bulletin_id=make_bulletin_id(source_feed, guid),
                source_feed=source_feed,
                external_id=_clean_plain_text(guid, 120),
                advisory_type=_infer_advisory_type(blob, default_type),
                severity=_infer_severity(blob, default_type),
                manufacturer=mfg,
                matched_slugs=slugs,
                title=title,
                summary=desc or title,
                official_url=link,
                published_at=pub,
            )
        )
    return results


def parse_atom_entries(
    xml_bytes: bytes, *, source_feed: str, default_type: str, default_mfg: str = ""
) -> list[MatchedBulletin]:
    root = _parse_xml_safely(xml_bytes)
    results: list[MatchedBulletin] = []
    entries = root.findall("atom:entry", _ATOM_NS) or root.findall(".//entry")
    for entry in entries:
        title = _clean_plain_text(
            entry.findtext("atom:title", default="", namespaces=_ATOM_NS)
            or entry.findtext("title"),
            200,
        )
        entry_id = (
            entry.findtext("atom:id", default="", namespaces=_ATOM_NS) or entry.findtext("id") or ""
        ).strip()
        summary = _clean_plain_text(
            entry.findtext("atom:summary", default="", namespaces=_ATOM_NS)
            or entry.findtext("atom:content", default="", namespaces=_ATOM_NS)
            or entry.findtext("summary"),
            300,
        )
        updated = (
            entry.findtext("atom:updated", default="", namespaces=_ATOM_NS)
            or entry.findtext("atom:published", default="", namespaces=_ATOM_NS)
            or entry.findtext("updated")
        )
        pub = _parse_iso_datetime(updated)
        link: str | None = None
        for lnk in entry.findall("atom:link", _ATOM_NS) or entry.findall("link"):
            href = _validate_https_url(lnk.attrib.get("href"))
            rel = lnk.attrib.get("rel", "alternate")
            if href is not None and (rel == "alternate" or link is None):
                link = href
        if not title or link is None or pub is None:
            continue
        ext_id = entry_id or link
        blob = f"{title} {summary}"
        mfg, slugs = match_equipment(blob, default_mfg=default_mfg)
        if not slugs:
            continue
        results.append(
            MatchedBulletin(
                bulletin_id=make_bulletin_id(source_feed, ext_id),
                source_feed=source_feed,
                external_id=_clean_plain_text(ext_id, 120),
                advisory_type=_infer_advisory_type(blob, default_type),
                severity=_infer_severity(blob, default_type),
                manufacturer=mfg,
                matched_slugs=slugs,
                title=title,
                summary=summary or title,
                official_url=link,
                published_at=pub,
            )
        )
    return results


def parse_cpsc_recalls(
    json_bytes: bytes, *, source_feed: str, default_type: str = "recall"
) -> list[MatchedBulletin]:
    payload = json.loads(json_bytes.decode("utf-8"))
    if not isinstance(payload, list):
        return []
    results: list[MatchedBulletin] = []
    for rec in payload:
        if not isinstance(rec, dict):
            continue
        title = _clean_plain_text(rec.get("Title"), 200)
        desc = _clean_plain_text(rec.get("Description"), 300)
        url_raw = str(rec.get("URL") or "").strip()
        if url_raw.startswith("http://www.cpsc.gov/"):
            url_raw = "https://" + url_raw[len("http://") :]
        url = _validate_https_url(url_raw)
        rec_num = str(rec.get("RecallNumber") or rec.get("RecallID") or url or "").strip()
        pub = _parse_iso_datetime(rec.get("RecallDate") or rec.get("LastPublishDate"))
        mfg_names = " ".join(
            str(m.get("Name") or "")
            for m in (rec.get("Manufacturers") or [])
            if isinstance(m, dict)
        )
        hazards = " ".join(
            str(h.get("Name") or "") for h in (rec.get("Hazards") or []) if isinstance(h, dict)
        )
        if not title or url is None or pub is None:
            continue
        blob = f"{mfg_names} {title} {desc} {hazards}"
        mfg, slugs = match_equipment(blob)
        if not slugs:
            continue
        results.append(
            MatchedBulletin(
                bulletin_id=make_bulletin_id(source_feed, rec_num),
                source_feed=source_feed,
                external_id=_clean_plain_text(rec_num, 120),
                advisory_type="recall",
                severity=_infer_severity(blob, default_type),
                manufacturer=mfg,
                matched_slugs=slugs,
                title=title,
                summary=desc or title,
                official_url=url,
                published_at=pub,
            )
        )
    return results


def _assert_safe_fetch_target(url: str) -> str:
    clean = _validate_https_url(url)
    if clean is None:
        raise ValueError("Feed URL must be a clean https:// URL without userinfo")
    hostname = urllib.parse.urlsplit(clean).hostname or ""
    infos = socket.getaddrinfo(hostname, 443, type=socket.SOCK_STREAM)
    if not infos:
        raise ValueError(f"Could not resolve feed host: {hostname}")
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if not ip.is_global:
            raise ValueError(f"Refusing non-global IP for feed host {hostname}: {ip}")
    return clean


class _SafeHttpsRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Allow only HTTPS redirects resolving to global IP addresses."""

    def redirect_request(  # type: ignore[override]
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> urllib.request.Request | None:
        _assert_safe_fetch_target(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def fetch_url(url: str, timeout: int = 15) -> bytes:
    clean = _assert_safe_fetch_target(url)
    opener = urllib.request.build_opener(_SafeHttpsRedirectHandler())
    req = urllib.request.Request(clean, headers={"User-Agent": USER_AGENT})
    with opener.open(req, timeout=timeout) as resp:  # noqa: S310
        data = resp.read(MAX_FEED_BYTES + 1)
    if len(data) > MAX_FEED_BYTES:
        raise ValueError(f"Feed response exceeded {MAX_FEED_BYTES} byte limit")
    return data


def poll_all_feeds(feed_names: list[str] | None = None, *, timeout: int = 15) -> dict[str, Any]:
    """Fetch selected official feeds and return matched bulletins + per-feed diagnostics."""
    selected = feed_names or list(OFFICIAL_FEEDS.keys())
    matched: dict[str, MatchedBulletin] = {}
    feed_stats: list[dict[str, Any]] = []

    for name in selected:
        cfg = OFFICIAL_FEEDS[name]
        try:
            raw = fetch_url(cfg["url"], timeout=timeout)
            if cfg["format"] == "rss":
                items = parse_rss_items(raw, source_feed=name, default_type=cfg["default_type"])
            elif cfg["format"] == "atom":
                default_mfg = "Siemens" if name == "siemens_cert" else ""
                items = parse_atom_entries(
                    raw, source_feed=name, default_type=cfg["default_type"], default_mfg=default_mfg
                )
            elif cfg["format"] == "cpsc_json":
                items = parse_cpsc_recalls(raw, source_feed=name, default_type=cfg["default_type"])
            else:
                items = []
            for item in items:
                matched[item.bulletin_id] = item
            feed_stats.append(
                {
                    "feed": name,
                    "url": cfg["url"],
                    "status": "ok",
                    "bytes": len(raw),
                    "matched_count": len(items),
                }
            )
        except Exception as exc:
            feed_stats.append(
                {
                    "feed": name,
                    "url": cfg["url"],
                    "status": "error",
                    "error": str(exc),
                    "matched_count": 0,
                }
            )

    bulletins = sorted(matched.values(), key=lambda b: b.published_at, reverse=True)
    return {
        "polled_at_utc": datetime.now(timezone.utc).isoformat(),
        "feeds": feed_stats,
        "matched_count": len(bulletins),
        "bulletins": [asdict(b) for b in bulletins],
    }


def upsert_to_neon(bulletins: list[dict[str, Any]], database_url: str) -> int:
    """Idempotently upsert matched bulletins into NeonDB oem_bulletins."""
    import psycopg  # lazy import so dry-run & CI require stdlib only

    sql = """
        INSERT INTO oem_bulletins (
            bulletin_id, source_feed, external_id, advisory_type, severity,
            manufacturer, matched_slugs, title, summary, official_url,
            published_at, fetched_at, is_active
        ) VALUES (
            %(bulletin_id)s, %(source_feed)s, %(external_id)s, %(advisory_type)s, %(severity)s,
            %(manufacturer)s, %(matched_slugs)s, %(title)s, %(summary)s, %(official_url)s,
            %(published_at)s, NOW(), TRUE
        )
        ON CONFLICT (bulletin_id) DO UPDATE SET
            advisory_type = EXCLUDED.advisory_type,
            severity = EXCLUDED.severity,
            manufacturer = EXCLUDED.manufacturer,
            matched_slugs = EXCLUDED.matched_slugs,
            title = EXCLUDED.title,
            summary = EXCLUDED.summary,
            official_url = EXCLUDED.official_url,
            published_at = EXCLUDED.published_at,
            fetched_at = NOW(),
            is_active = TRUE
    """
    with psycopg.connect(database_url) as conn:
        with conn.cursor() as cur:
            for b in bulletins:
                cur.execute(sql, b)
        conn.commit()
    return len(bulletins)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--feeds",
        nargs="*",
        choices=sorted(OFFICIAL_FEEDS.keys()),
        help="Subset of official feeds to poll (default: all)",
    )
    parser.add_argument("--dry-run", action="store_true", help="Do not write to NeonDB")
    parser.add_argument(
        "--write-neon",
        action="store_true",
        help="Upsert matched bulletins to NEON_DATABASE_URL (requires explicit flag)",
    )
    parser.add_argument("--out-json", type=Path, default=None, help="Optional JSON report path")
    parser.add_argument("--timeout", type=int, default=15, help="Per-feed HTTP timeout (seconds)")
    args = parser.parse_args()

    report = poll_all_feeds(args.feeds, timeout=args.timeout)

    if args.out_json:
        args.out_json.parent.mkdir(parents=True, exist_ok=True)
        args.out_json.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    if args.write_neon and not args.dry_run:
        db_url = os.environ.get("NEON_DATABASE_URL", "").strip()
        if not db_url:
            sys.stderr.write("NEON_DATABASE_URL is required with --write-neon\n")
            return 2
        written = upsert_to_neon(report["bulletins"], db_url)
        report["upserted_rows"] = written

    sys.stdout.write(json.dumps(report, indent=2) + "\n")
    feeds = report.get("feeds") or []
    if feeds and all(f.get("status") == "error" for f in feeds):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
