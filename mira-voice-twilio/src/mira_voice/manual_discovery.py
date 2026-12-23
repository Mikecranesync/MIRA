"""Identity-only official OEM manual discovery (BD-2, ADR-0036).

Strict ADR-0036 compliance:
- Outbound discovery queries may contain ONLY: manufacturer slug, part/model token,
  and an optional catalog number. Never chat text, serial numbers, or PII.
- Strict OEM-host allowlist + SSRF protection (`is_oem_host`, `validate_ssrf_safe_url`):
  blocks private/loopback/link-local/metadata/CGNAT IPs, raw IP literals, non-HTTPS
  schemes, and non-OEM third-party domains.
- Explicit missing-credentials (`MANUAL_DISCOVERY_API_KEY` absent) honest failure.
- Offline test double (`OfflineManualDiscoveryDouble`) implementing `ManualDiscoveryProvider`
  with zero external network calls.
"""

from __future__ import annotations

import ipaddress
import os
import re
from dataclasses import dataclass
from typing import Mapping, Optional, Sequence
from urllib.parse import urlparse

from mira_voice.equipment_id import canonical_model, canonical_vendor
from mira_voice.interfaces import EvidenceRecord, ManualDiscoveryProvider, ManualDiscoveryResult

# Official OEM documentation host allowlist (suffix-matched, HTTPS only).
OEM_HOST_ALLOWLIST: dict[str, tuple[str, ...]] = {
    "abb": ("library.e.abb.com", "new.abb.com", "search.abb.com", "abb.com"),
    "allen-bradley": (
        "literature.rockwellautomation.com",
        "rockwellautomation.com",
        "ab.com",
    ),
    "rockwell": (
        "literature.rockwellautomation.com",
        "rockwellautomation.com",
        "ab.com",
    ),
    "siemens": (
        "support.industry.siemens.com",
        "cache.industry.siemens.com",
        "siemens.com",
    ),
    "schneider-electric": (
        "download.schneider-electric.com",
        "se.com",
        "schneider-electric.com",
    ),
    "danfoss": ("assets.danfoss.com", "files.danfoss.com", "danfoss.com"),
    "yaskawa": ("www.yaskawa.com", "yaskawa.com", "yaskawa.eu.com"),
    "mitsubishi": ("dl.mitsubishielectric.com", "mitsubishielectric.com"),
    "sew-eurodrive": ("download.sew-eurodrive.com", "sew-eurodrive.com"),
    "eaton": ("www.eaton.com", "eaton.com"),
    "weg": ("static.weg.net", "weg.net"),
    "lenze": ("www.lenze.com", "lenze.com"),
    "delta": ("downloadcenter.deltaww.com", "deltaww.com"),
    "fuji-electric": ("www.fujielectric.com", "fujielectric.com"),
    "hitachi": ("www.hitachi-ies.co.jp", "hitachi-ies.co.jp"),
    "omron": ("assets.omron.eu", "industrial.omron.com", "omron.com"),
    "nidec": ("acim.nidec.com", "nidec.com"),
}

ALL_OEM_ALLOWED_DOMAINS: frozenset[str] = frozenset(
    domain for domains in OEM_HOST_ALLOWLIST.values() for domain in domains
)

_BLOCKED_INTERNAL_SUFFIXES: tuple[str, ...] = (
    ".local",
    ".localhost",
    ".internal",
    ".localdomain",
    ".home.arpa",
)
_BLOCKED_EXACT_HOSTS: frozenset[str] = frozenset(
    {
        "localhost",
        "metadata",
        "metadata.google.internal",
        "metadata.goog",
        "instance-data",
    }
)
_CGNAT_NETWORK = ipaddress.ip_network("100.64.0.0/10")

_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,39}$")
_MODEL_TOKEN_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 .\-/]{0,47}$")
_CATALOG_TOKEN_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9.\-/]{1,47}$")
_FORBIDDEN_PII_OR_SERIAL_RE = re.compile(
    r"(?:@|\b\d{3}[-.\s]?\d{3}[-.\s]?\d{4}\b|\bs/?n[:=\s#-]*[a-z0-9]|\bserial\b|"
    r"[?!;,\n\r])",
    re.I,
)


class IdentityQueryError(ValueError):
    """Raised when a manual discovery query violates ADR-0036 identity-only bounds."""


@dataclass(frozen=True)
class IdentityOnlyQuery:
    """Sanitized ADR-0036 identity-only manual discovery payload."""

    manufacturer_slug: str
    part_or_model_token: str
    catalog_number: Optional[str] = None


def normalize_manufacturer_slug(raw: str) -> str:
    """Convert a vendor name or slug into a canonical lowercase hyphenated slug."""
    vendor = canonical_vendor(raw) or raw.strip()
    slug = re.sub(r"[^a-z0-9]+", "-", vendor.lower()).strip("-")
    return slug


def sanitize_identity_query(
    manufacturer_slug: str,
    part_or_model_token: str,
    catalog_number: Optional[str] = None,
) -> IdentityOnlyQuery:
    """Enforce ADR-0036: ONLY manufacturer slug + model/part token + optional catalog number.

    Rejects chat text, questions, serial numbers, emails, phone numbers, and PII.
    """
    if not isinstance(manufacturer_slug, str) or not isinstance(part_or_model_token, str):
        raise IdentityQueryError("manufacturer_slug and part_or_model_token must be strings")

    raw_slug = manufacturer_slug.strip()
    if _FORBIDDEN_PII_OR_SERIAL_RE.search(raw_slug):
        raise IdentityQueryError("manufacturer_slug contains forbidden chat/serial/PII characters")
    slug = normalize_manufacturer_slug(raw_slug)
    if not _SLUG_RE.match(slug):
        raise IdentityQueryError(f"Invalid manufacturer_slug: {manufacturer_slug!r}")

    token = re.sub(r"\s+", " ", part_or_model_token.strip())
    if (
        not token
        or _FORBIDDEN_PII_OR_SERIAL_RE.search(token)
        or not _MODEL_TOKEN_RE.match(token)
        or len(token.split(" ")) > 3
    ):
        raise IdentityQueryError(
            "part_or_model_token must be a compact model/part identifier (no chat text, "
            "serials, or PII)"
        )

    cleaned_catalog: Optional[str] = None
    if catalog_number is not None and catalog_number.strip():
        cat = catalog_number.strip()
        if _FORBIDDEN_PII_OR_SERIAL_RE.search(cat) or not _CATALOG_TOKEN_RE.match(cat):
            raise IdentityQueryError(
                "catalog_number must be a compact OEM catalog identifier (no spaces/serials/PII)"
            )
        cleaned_catalog = cat

    return IdentityOnlyQuery(
        manufacturer_slug=slug,
        part_or_model_token=token,
        catalog_number=cleaned_catalog,
    )


def _is_ip_literal(host: str) -> bool:
    stripped = host.strip("[]")
    try:
        ipaddress.ip_address(stripped)
        return True
    except ValueError:
        return False


def _is_non_public_ip(host: str) -> bool:
    stripped = host.strip("[]")
    try:
        ip = ipaddress.ip_address(stripped)
    except ValueError:
        return False
    if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast:
        return True
    if ip.is_reserved or ip.is_unspecified:
        return True
    if isinstance(ip, ipaddress.IPv4Address) and ip in _CGNAT_NETWORK:
        return True
    return not ip.is_global


def validate_ssrf_safe_url(
    url: str,
    manufacturer_slug: Optional[str] = None,
) -> tuple[bool, Optional[str]]:
    """Validate that a URL is HTTPS, SSRF-safe, and on an official OEM allowlisted host."""
    if not url or not isinstance(url, str):
        return False, "empty_url"

    parsed = urlparse(url.strip())
    if parsed.scheme.lower() != "https":
        return False, f"non_https_scheme:{parsed.scheme or 'missing'}"
    if parsed.username or parsed.password:
        return False, "userinfo_in_url_blocked"

    host = (parsed.hostname or "").strip().lower().rstrip(".")
    if not host:
        return False, "missing_hostname"

    if host in _BLOCKED_EXACT_HOSTS or any(
        host.endswith(suffix) for suffix in _BLOCKED_INTERNAL_SUFFIXES
    ):
        return False, f"private_or_metadata_host_blocked:{host}"

    if _is_ip_literal(host):
        if _is_non_public_ip(host):
            return False, f"ssrf_private_or_metadata_ip_blocked:{host}"
        return False, f"raw_ip_host_blocked:{host}"

    if not is_oem_host(host, manufacturer_slug=manufacturer_slug):
        return False, f"non_oem_host_blocked:{host}"

    return True, None


def is_oem_host(url_or_host: str, manufacturer_slug: Optional[str] = None) -> bool:
    """Return True iff `url_or_host` resolves to an official allowlisted OEM host.

    Blocks private/loopback/metadata/CGNAT IPs, raw IP literals, non-HTTPS URLs,
    userinfo injection, and any non-OEM host.
    """
    if not url_or_host or not isinstance(url_or_host, str):
        return False
    raw = url_or_host.strip()
    if "://" in raw:
        parsed = urlparse(raw)
        if parsed.scheme.lower() != "https":
            return False
        if parsed.username or parsed.password:
            return False
        host = (parsed.hostname or "").strip().lower().rstrip(".")
    else:
        if "@" in raw or "/" in raw or " " in raw:
            return False
        host = raw.lower().rstrip(".")

    if not host:
        return False
    if host in _BLOCKED_EXACT_HOSTS or any(
        host.endswith(suffix) for suffix in _BLOCKED_INTERNAL_SUFFIXES
    ):
        return False
    if _is_ip_literal(host):
        return False

    if manufacturer_slug:
        slug = normalize_manufacturer_slug(manufacturer_slug)
        allowed_domains: Sequence[str] = OEM_HOST_ALLOWLIST.get(slug, ())
    else:
        allowed_domains = tuple(ALL_OEM_ALLOWED_DOMAINS)

    return any(host == domain or host.endswith(f".{domain}") for domain in allowed_domains)


def _evaluate_candidate_evidence(
    query: IdentityOnlyQuery,
    evidence: EvidenceRecord,
) -> ManualDiscoveryResult:
    """Evaluate V1-V4 checks for a candidate `EvidenceRecord` against `query`."""
    expected_vendor = canonical_vendor(query.manufacturer_slug)
    actual_vendor = canonical_vendor(evidence.vendor)
    expected_model = canonical_model(query.part_or_model_token, expected_vendor)
    actual_model = canonical_model(evidence.model, actual_vendor)

    v1 = bool(
        expected_vendor
        and actual_vendor
        and expected_vendor == actual_vendor
        and expected_model
        and actual_model
        and expected_model.lower() == actual_model.lower()
    )
    url_ok, url_err = validate_ssrf_safe_url(
        evidence.official_pdf_url, manufacturer_slug=query.manufacturer_slug
    )
    v2 = bool(evidence.manual_number.strip()) and url_ok
    v3 = bool(evidence.manual_revision.strip())
    v4 = (
        isinstance(evidence.printed_page, int)
        and evidence.printed_page > 0
        and bool(evidence.summary.strip())
    )

    if v1 and v2 and v3 and v4:
        return ManualDiscoveryResult(
            verified=True,
            v1_equipment_identity=True,
            v2_official_publication=True,
            v3_publication_revision=True,
            v4_supporting_page=True,
            evidence=evidence,
            failure_reason=None,
        )

    reasons: list[str] = []
    if not v1:
        reasons.append("v1_equipment_identity_mismatch")
    if not v2:
        reasons.append(url_err or "v2_missing_official_publication")
    if not v3:
        reasons.append("v3_missing_publication_revision")
    if not v4:
        reasons.append("v4_missing_supporting_page")

    return ManualDiscoveryResult(
        verified=False,
        v1_equipment_identity=v1,
        v2_official_publication=v2,
        v3_publication_revision=v3,
        v4_supporting_page=v4,
        evidence=evidence if v2 else None,
        failure_reason="; ".join(reasons),
    )


class EnvGatedManualDiscoveryProvider:
    """Fail-closed manual discovery provider enforcing MANUAL_DISCOVERY_API_KEY (ADR-0036).

    In G1 offline mode this provider performs ZERO outbound network calls and
    honestly reports missing credentials when `MANUAL_DISCOVERY_API_KEY` is absent.
    """

    def __init__(self, env: Optional[Mapping[str, str]] = None) -> None:
        self._env = env

    def _get_api_key(self) -> Optional[str]:
        source = self._env if self._env is not None else os.environ
        val = source.get("MANUAL_DISCOVERY_API_KEY", "").strip()
        return val or None

    def discover_official_manual(
        self,
        manufacturer_slug: str,
        part_or_model_token: str,
        catalog_number: Optional[str] = None,
    ) -> ManualDiscoveryResult:
        sanitize_identity_query(manufacturer_slug, part_or_model_token, catalog_number)
        if not self._get_api_key():
            return ManualDiscoveryResult(
                verified=False,
                v1_equipment_identity=False,
                v2_official_publication=False,
                v3_publication_revision=False,
                v4_supporting_page=False,
                evidence=None,
                failure_reason="missing_credentials:MANUAL_DISCOVERY_API_KEY",
            )
        return ManualDiscoveryResult(
            verified=False,
            v1_equipment_identity=False,
            v2_official_publication=False,
            v3_publication_revision=False,
            v4_supporting_page=False,
            evidence=None,
            failure_reason="offline_mode_network_disabled",
        )


class OfflineManualDiscoveryDouble:
    """Offline fixture double implementing `ManualDiscoveryProvider` with zero egress."""

    def __init__(
        self,
        entries: Sequence[EvidenceRecord] = (),
        *,
        require_api_key: bool = False,
        env: Optional[Mapping[str, str]] = None,
    ) -> None:
        self._entries: tuple[EvidenceRecord, ...] = tuple(entries)
        self._require_api_key = require_api_key
        self._env = env
        self.recorded_queries: list[IdentityOnlyQuery] = []

    def _has_api_key(self) -> bool:
        source = self._env if self._env is not None else os.environ
        return bool(source.get("MANUAL_DISCOVERY_API_KEY", "").strip())

    def discover_official_manual(
        self,
        manufacturer_slug: str,
        part_or_model_token: str,
        catalog_number: Optional[str] = None,
    ) -> ManualDiscoveryResult:
        query = sanitize_identity_query(
            manufacturer_slug=manufacturer_slug,
            part_or_model_token=part_or_model_token,
            catalog_number=catalog_number,
        )
        self.recorded_queries.append(query)

        if self._require_api_key and not self._has_api_key():
            return ManualDiscoveryResult(
                verified=False,
                v1_equipment_identity=False,
                v2_official_publication=False,
                v3_publication_revision=False,
                v4_supporting_page=False,
                evidence=None,
                failure_reason="missing_credentials:MANUAL_DISCOVERY_API_KEY",
            )

        expected_vendor = canonical_vendor(query.manufacturer_slug)
        expected_model = canonical_model(query.part_or_model_token, expected_vendor)

        for entry in self._entries:
            entry_vendor = canonical_vendor(entry.vendor)
            entry_model = canonical_model(entry.model, entry_vendor)
            if (
                expected_vendor
                and entry_vendor == expected_vendor
                and expected_model
                and entry_model
                and entry_model.lower() == expected_model.lower()
            ):
                return _evaluate_candidate_evidence(query, entry)

        return ManualDiscoveryResult(
            verified=False,
            v1_equipment_identity=False,
            v2_official_publication=False,
            v3_publication_revision=False,
            v4_supporting_page=False,
            evidence=None,
            failure_reason=(
                f"no_official_oem_manual_found:{query.manufacturer_slug}:{query.part_or_model_token}"
            ),
        )


# Runtime protocol sanity assertions are verified in tests; ensure structural typing.
_: type[ManualDiscoveryProvider] = ManualDiscoveryProvider
