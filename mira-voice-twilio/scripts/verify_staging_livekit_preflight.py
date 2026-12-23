#!/usr/bin/env python3
"""Offline $0.00 staging preflight validator for Option 1 OVH LiveKit + Gemini Live.

Validates:
1. Required environment key names (NEVER prints any secret value).
2. Paid Tier zero-training policy (`MIRA_VOICE_TRANSPORT=livekit`,
   `MIRA_PRIVACY_MODE=paid_zero_training` rejecting `strict_zdr`,
   `MIRA_GEMINI_PAID_TIER_CONFIRMED=1` required when `MIRA_OFFLINE_ONLY=0`,
   allowlisted paid Gemini Live model, non-banned GCP project).
3. Staging bench budget and transport bounds (`MIRA_GLOBAL_CAP_UUSD <= 5_000_000`,
   `LIVEKIT_URL` starting with `wss://`).
4. `deploy/docker-compose.staging-livekit.yml` isolation invariants (no `:8090`,
   no `app.factorylm.com` or `voice.factorylm.com`, port `8092` never published on
   host, `stg-mira-voice` bound strictly to `127.0.0.1:8091`, shared `/data` volume,
   and internal control-plane URL wiring).
5. Optional loopback-only health checks against API `/health` and Worker
   `/internal/livekit/health` when `--api-url` / `--worker-url` are supplied.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Mapping, Optional, Sequence
from urllib.parse import urlsplit

MAX_STAGING_GLOBAL_CAP_UUSD = 5_000_000  # $5.00 hard staging bench ceiling
BANNED_GCP_PROJECTS: frozenset[str] = frozenset({"246891599587"})
ALLOWED_GEMINI_LIVE_MODELS: frozenset[str] = frozenset(
    {"gemini-4-live", "gemini-live-1", "gemini-3.8-live"}
)
LOOPBACK_HOSTS: frozenset[str] = frozenset({"127.0.0.1", "localhost", "::1"})

_TRUTHY: frozenset[str] = frozenset({"1", "true", "yes", "on"})
_FALSY: frozenset[str] = frozenset({"0", "false", "no", "off"})

REQUIRED_NON_SECRET_ENV_KEYS: tuple[str, ...] = (
    "MIRA_VOICE_TRANSPORT",
    "MIRA_PRIVACY_MODE",
    "MIRA_GEMINI_LIVE_MODEL",
    "MIRA_GEMINI_PAID_TIER_CONFIRMED",
    "MIRA_GLOBAL_CAP_UUSD",
    "MIRA_OFFLINE_ONLY",
    "LIVEKIT_URL",
)

REQUIRED_SECRET_ENV_KEYS: tuple[str, ...] = (
    "LIVEKIT_API_KEY",
    "LIVEKIT_API_SECRET",
    "GEMINI_API_KEY",
    "MIRA_LIVEKIT_CONTROL_SECRET",
    "MIRA_VOICE_HMAC_SECRET",
    "MIRA_VOICE_INTERNAL_SECRET",
)

ALL_REQUIRED_ENV_KEYS: tuple[str, ...] = REQUIRED_NON_SECRET_ENV_KEYS + REQUIRED_SECRET_ENV_KEYS

_PROD_HOST_RE = re.compile(r"(?<![a-zA-Z0-9-])(?:app|voice)\.factorylm\.com(?![a-zA-Z0-9-])", re.I)
_PORT_8090_RE = re.compile(r":8090\b")
_SECRET_KEY_RE = re.compile(r"(SECRET|KEY|TOKEN|PASSWORD)", re.I)


@dataclass
class PreflightResult:
    """Structured preflight report (guaranteed free of secret values)."""

    checks_passed: list[str] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.errors

    def add_pass(self, message: str) -> None:
        self.checks_passed.append(message)

    def add_error(self, message: str) -> None:
        self.errors.append(message)

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "passed_count": len(self.checks_passed),
            "error_count": len(self.errors),
            "checks_passed": list(self.checks_passed),
            "errors": list(self.errors),
        }


def parse_env_file(path: Path) -> dict[str, str]:
    """Parse a dotenv-style file into a key->value dict without shell expansion."""
    parsed: dict[str, str] = {}
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export ") :].strip()
        if "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        if key:
            parsed[key] = val
    return parsed


def _is_offline_only(env: Mapping[str, str]) -> bool:
    raw = (env.get("MIRA_OFFLINE_ONLY") or "").strip().lower()
    if not raw:
        return True
    return raw not in _FALSY


def _is_truthy(raw: Optional[str]) -> bool:
    if raw is None:
        return False
    return raw.strip().lower() in _TRUTHY


def _strip_yaml_quotes(value: str) -> str:
    v = value.strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in ("'", '"'):
        return v[1:-1]
    return v


def _strip_inline_yaml_comment(line: str) -> str:
    in_single = False
    in_double = False
    for idx, ch in enumerate(line):
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == "#" and not in_single and not in_double:
            if idx == 0 or line[idx - 1].isspace():
                return line[:idx].rstrip()
    return line.rstrip()


def _parse_yaml_stdlib_fallback(text: str) -> dict[str, Any]:
    """Minimal stdlib YAML subset parser for docker-compose files when PyYAML is unavailable."""
    raw_lines: list[tuple[int, str]] = []
    for raw in text.splitlines():
        cleaned = _strip_inline_yaml_comment(raw)
        if not cleaned.strip():
            continue
        indent = len(cleaned) - len(cleaned.lstrip(" "))
        raw_lines.append((indent, cleaned.lstrip(" ")))

    def parse_block(index: int, min_indent: int) -> tuple[Any, int]:
        if index >= len(raw_lines):
            return {}, index
        first_indent, first_content = raw_lines[index]
        if first_content.startswith("["):
            buf_parts: list[str] = []
            depth = 0
            while index < len(raw_lines):
                _, content = raw_lines[index]
                buf_parts.append(content)
                depth += content.count("[") - content.count("]")
                index += 1
                if depth <= 0:
                    break
            joined = " ".join(buf_parts).strip()
            return joined, index

        if first_content.startswith("- ") or first_content == "-":
            items: list[Any] = []
            while index < len(raw_lines):
                indent, content = raw_lines[index]
                if indent < min_indent or indent != first_indent:
                    break
                if not (content.startswith("- ") or content == "-"):
                    break
                rest = content[2:].strip() if content.startswith("- ") else ""
                index += 1
                if rest:
                    items.append(_strip_yaml_quotes(rest))
                elif index < len(raw_lines) and raw_lines[index][0] > indent:
                    nested, index = parse_block(index, raw_lines[index][0])
                    items.append(nested)
            return items, index

        mapping: dict[str, Any] = {}
        while index < len(raw_lines):
            indent, content = raw_lines[index]
            if indent < min_indent or indent != first_indent:
                break
            if content.startswith("- ") or ":" not in content:
                index += 1
                continue
            key_raw, val_raw = content.split(":", 1)
            key = _strip_yaml_quotes(key_raw)
            val_str = val_raw.strip()
            index += 1
            if val_str:
                if val_str.startswith("[") and not val_str.endswith("]"):
                    buf_parts = [val_str]
                    depth = val_str.count("[") - val_str.count("]")
                    while index < len(raw_lines) and depth > 0:
                        _, cont = raw_lines[index]
                        buf_parts.append(cont)
                        depth += cont.count("[") - cont.count("]")
                        index += 1
                    mapping[key] = " ".join(buf_parts)
                elif val_str.startswith("[") and val_str.endswith("]"):
                    inner = val_str[1:-1].strip()
                    mapping[key] = (
                        [_strip_yaml_quotes(p) for p in inner.split(",") if p.strip()]
                        if inner
                        else []
                    )
                else:
                    mapping[key] = _strip_yaml_quotes(val_str)
            elif index < len(raw_lines) and raw_lines[index][0] > indent:
                nested, index = parse_block(index, raw_lines[index][0])
                mapping[key] = nested
            else:
                mapping[key] = None
        return mapping, index

    parsed, _ = parse_block(0, 0)
    if not isinstance(parsed, dict):
        raise ValueError("Compose root must be a YAML mapping")
    return parsed


def load_compose_yaml(compose_path: Path) -> tuple[str, dict[str, Any]]:
    """Read and parse a Docker Compose YAML file using PyYAML or stdlib fallback."""
    text = compose_path.read_text(encoding="utf-8")
    try:
        import yaml  # type: ignore[import-untyped]

        data = yaml.safe_load(text)
    except ModuleNotFoundError:
        data = _parse_yaml_stdlib_fallback(text)
    if not isinstance(data, dict):
        raise ValueError(f"{compose_path} did not parse into a YAML mapping")
    return text, data


def _normalize_compose_env(raw_env: Any) -> dict[str, str]:
    """Normalize Docker Compose `environment` (mapping or list of KEY=VAL) to a dict."""
    if isinstance(raw_env, Mapping):
        return {str(k): "" if v is None else str(v) for k, v in raw_env.items()}
    if isinstance(raw_env, list):
        out: dict[str, str] = {}
        for item in raw_env:
            if not isinstance(item, str):
                continue
            if "=" in item:
                k, v = item.split("=", 1)
                out[k.strip()] = v.strip()
            else:
                out[item.strip()] = ""
        return out
    return {}


def _extract_volume_target_sources(volumes: Any) -> dict[str, str]:
    """Map container mount target (e.g. '/data') -> volume source name/path."""
    mapping: dict[str, str] = {}
    if not isinstance(volumes, list):
        return mapping
    for entry in volumes:
        if isinstance(entry, str):
            parts = entry.split(":")
            if len(parts) >= 2:
                source = parts[0].strip()
                target = parts[1].strip()
                mapping[target] = source
        elif isinstance(entry, Mapping):
            source = str(entry.get("source") or "").strip()
            target = str(entry.get("target") or "").strip()
            if source and target:
                mapping[target] = source
    return mapping


def _extract_published_ports(ports: Any) -> list[str]:
    """Normalize Docker Compose `ports` entries to string descriptions."""
    if not isinstance(ports, list):
        return []
    out: list[str] = []
    for entry in ports:
        if isinstance(entry, str):
            out.append(entry.strip())
        elif isinstance(entry, int):
            out.append(str(entry))
        elif isinstance(entry, Mapping):
            host_ip = str(entry.get("host_ip") or "").strip()
            published = str(entry.get("published") or "").strip()
            target = str(entry.get("target") or "").strip()
            if host_ip:
                out.append(f"{host_ip}:{published}:{target}")
            elif published:
                out.append(f"{published}:{target}")
            elif target:
                out.append(target)
    return out


def validate_env(env: Mapping[str, str], result: PreflightResult) -> None:
    """Validate staging LiveKit environment variables without ever printing secret values."""
    # 1. Required key presence (never echo secret values!)
    missing_keys = [key for key in ALL_REQUIRED_ENV_KEYS if key not in env]
    if missing_keys:
        result.add_error(
            f"Missing required environment key name(s): {', '.join(missing_keys)}"
        )
    else:
        result.add_pass(
            f"All {len(ALL_REQUIRED_ENV_KEYS)} required environment key names are present"
        )

    offline_only = _is_offline_only(env)

    # In live mode (MIRA_OFFLINE_ONLY=0), secret values MUST be populated (still never echoed!)
    if not offline_only:
        empty_secrets = [
            key
            for key in REQUIRED_SECRET_ENV_KEYS
            if key in env and not (env.get(key) or "").strip()
        ]
        if empty_secrets:
            result.add_error(
                "Required secret key(s) are empty while MIRA_OFFLINE_ONLY=0: "
                + ", ".join(empty_secrets)
            )
        else:
            result.add_pass(
                "All required secret keys are populated for live mode (values redacted)"
            )
    else:
        result.add_pass("MIRA_OFFLINE_ONLY=1 active ($0.00 offline preflight mode)")

    # 2. Voice transport must be livekit
    transport = (env.get("MIRA_VOICE_TRANSPORT") or "").strip().lower()
    if transport != "livekit":
        result.add_error(
            f"MIRA_VOICE_TRANSPORT must be 'livekit' for staging LiveKit stack (got {transport!r})"
        )
    else:
        result.add_pass("MIRA_VOICE_TRANSPORT=livekit")

    # 3. Privacy mode must be paid_zero_training (explicitly reject strict_zdr)
    privacy_mode = (env.get("MIRA_PRIVACY_MODE") or "").strip().lower()
    if privacy_mode == "strict_zdr":
        result.add_error(
            "STRICT_ZDR_UNAVAILABLE: MIRA_PRIVACY_MODE='strict_zdr' is rejected; "
            "use MIRA_PRIVACY_MODE='paid_zero_training'"
        )
    elif privacy_mode != "paid_zero_training":
        result.add_error(
            "MIRA_PRIVACY_MODE must be 'paid_zero_training' "
            f"(got {privacy_mode!r})"
        )
    else:
        result.add_pass("MIRA_PRIVACY_MODE=paid_zero_training")

    # 4. Paid Tier guard (bans Free Tier when MIRA_OFFLINE_ONLY=0)
    paid_confirmed = _is_truthy(env.get("MIRA_GEMINI_PAID_TIER_CONFIRMED"))
    if not offline_only and not paid_confirmed:
        result.add_error(
            "FREE_TIER_PROHIBITED: MIRA_GEMINI_PAID_TIER_CONFIRMED=1 is required "
            "when MIRA_OFFLINE_ONLY=0"
        )
    elif paid_confirmed:
        result.add_pass("MIRA_GEMINI_PAID_TIER_CONFIRMED=1 (Free Tier blocked)")
    else:
        result.add_pass("Paid Tier guard armed (MIRA_OFFLINE_ONLY=1; live requires confirmation=1)")

    # 5. Allowlisted Gemini Live model
    model = (env.get("MIRA_GEMINI_LIVE_MODEL") or "").strip()
    if model not in ALLOWED_GEMINI_LIVE_MODELS:
        allowed = ", ".join(sorted(ALLOWED_GEMINI_LIVE_MODELS))
        result.add_error(
            f"MIRA_GEMINI_LIVE_MODEL={model!r} is not in allowlisted models ({allowed})"
        )
    else:
        result.add_pass(f"MIRA_GEMINI_LIVE_MODEL={model}")

    # 6. Banned GCP project guard
    gcp_project = (env.get("GOOGLE_CLOUD_PROJECT") or "").strip()
    if gcp_project in BANNED_GCP_PROJECTS:
        result.add_error(
            f"GOOGLE_CLOUD_PROJECT={gcp_project!r} is a banned GCP project; "
            "use a clean paid GCP project"
        )
    else:
        result.add_pass("GOOGLE_CLOUD_PROJECT is not a banned project")

    # 7. $5.00 staging hard global budget cap
    raw_cap = (env.get("MIRA_GLOBAL_CAP_UUSD") or "").strip()
    try:
        cap_uusd = int(raw_cap)
    except ValueError:
        result.add_error(
            f"MIRA_GLOBAL_CAP_UUSD must be a positive integer <= {MAX_STAGING_GLOBAL_CAP_UUSD}"
        )
    else:
        if cap_uusd <= 0 or cap_uusd > MAX_STAGING_GLOBAL_CAP_UUSD:
            result.add_error(
                f"MIRA_GLOBAL_CAP_UUSD={cap_uusd} exceeds staging $5.00 cap "
                f"(must be 1..{MAX_STAGING_GLOBAL_CAP_UUSD})"
            )
        else:
            result.add_pass(
                f"MIRA_GLOBAL_CAP_UUSD={cap_uusd} <= {MAX_STAGING_GLOBAL_CAP_UUSD} ($5.00 cap)"
            )

    # 8. LIVEKIT_URL must start with wss:// and point to a non-empty host
    lk_url = (env.get("LIVEKIT_URL") or "").strip()
    parsed_lk = urlsplit(lk_url)
    if not lk_url.startswith("wss://") or not parsed_lk.hostname:
        result.add_error("LIVEKIT_URL must start with 'wss://' and include a valid host")
    elif _PROD_HOST_RE.search(lk_url):
        result.add_error("LIVEKIT_URL must not reference production hostnames")
    else:
        result.add_pass(f"LIVEKIT_URL uses wss:// ({parsed_lk.hostname})")

    # 9. Non-secret public URL isolation check (if set)
    for url_var in ("MIRA_VOICE_PUBLIC_URL", "MIRA_PUBLIC_BASE_URL"):
        val = (env.get(url_var) or "").strip()
        if val and _PROD_HOST_RE.search(val):
            result.add_error(f"{url_var} must not reference production hostnames")


def validate_compose_file(compose_path: Path, result: PreflightResult) -> None:
    """Validate Option 1 OVH staging compose isolation, bindings, and shared /data volume."""
    if not compose_path.is_file():
        result.add_error(f"Compose file not found: {compose_path}")
        return

    try:
        raw_text, data = load_compose_yaml(compose_path)
    except Exception as exc:  # pragma: no cover - defensive parse guard
        result.add_error(f"Failed to parse compose file {compose_path}: {exc}")
        return

    # 1. Zero :8090 collision anywhere in compose file
    if _PORT_8090_RE.search(raw_text):
        result.add_error(f"{compose_path} contains forbidden ':8090' port reference")
    else:
        result.add_pass("Compose has zero ':8090' port collision")

    # 2. Zero production hostnames anywhere in compose file
    prod_match = _PROD_HOST_RE.search(raw_text)
    if prod_match:
        result.add_error(
            f"{compose_path} references forbidden production hostname '{prod_match.group(0)}'"
        )
    else:
        result.add_pass("Compose has zero production hostnames (app/voice.factorylm.com)")

    services = data.get("services")
    if not isinstance(services, Mapping):
        result.add_error(f"{compose_path} missing top-level 'services' mapping")
        return

    api_svc = services.get("stg-mira-voice")
    worker_svc = services.get("stg-mira-voice-livekit-worker")
    if not isinstance(api_svc, Mapping):
        result.add_error("Compose missing required service 'stg-mira-voice'")
        return
    if not isinstance(worker_svc, Mapping):
        result.add_error("Compose missing required service 'stg-mira-voice-livekit-worker'")
        return
    result.add_pass("Compose defines both 'stg-mira-voice' and 'stg-mira-voice-livekit-worker'")

    # 3. stg-mira-voice bound strictly to 127.0.0.1:8091
    api_ports = _extract_published_ports(api_svc.get("ports"))
    if not api_ports:
        result.add_error("stg-mira-voice must bind loopback port '127.0.0.1:8091:8080'")
    else:
        bad_api_ports = [
            p for p in api_ports if not re.fullmatch(r"127\.0\.0\.1:8091:\d+(?:/tcp)?", p)
        ]
        if bad_api_ports:
            result.add_error(
                "stg-mira-voice has non-loopback or unexpected port binding(s): "
                + ", ".join(bad_api_ports)
            )
        else:
            result.add_pass(f"stg-mira-voice strictly bound to {', '.join(api_ports)}")

    # 4. Port 8092 NEVER published to host on worker or any other service
    worker_ports = _extract_published_ports(worker_svc.get("ports"))
    if worker_ports:
        result.add_error(
            "stg-mira-voice-livekit-worker must NOT publish any host ports "
            f"(found: {', '.join(worker_ports)})"
        )
    else:
        result.add_pass("stg-mira-voice-livekit-worker publishes zero host ports")

    published_8092_services: list[str] = []
    for svc_name, svc_def in services.items():
        if not isinstance(svc_def, Mapping):
            continue
        for p in _extract_published_ports(svc_def.get("ports")):
            if "8092" in p:
                published_8092_services.append(f"{svc_name}({p})")
    if published_8092_services:
        result.add_error(
            "Port 8092 must NEVER be published to host: " + ", ".join(published_8092_services)
        )
    else:
        result.add_pass("Internal control port 8092 is never published to host")

    # 5. Shared POSIX /data volume between API and Worker
    api_vols = _extract_volume_target_sources(api_svc.get("volumes"))
    worker_vols = _extract_volume_target_sources(worker_svc.get("volumes"))
    api_data_vol = api_vols.get("/data")
    worker_data_vol = worker_vols.get("/data")
    if not api_data_vol or not worker_data_vol:
        result.add_error(
            "Both stg-mira-voice and stg-mira-voice-livekit-worker must mount shared '/data' volume"
        )
    elif api_data_vol != worker_data_vol:
        result.add_error(
            f"API ('{api_data_vol}') and worker ('{worker_data_vol}') mount different '/data' "
            "volumes; SQLite WAL requires one shared POSIX volume"
        )
    else:
        result.add_pass(f"API and worker share POSIX '/data' volume '{api_data_vol}'")

    # 6. Required internal control-plane and safety environment wiring in compose
    api_env = _normalize_compose_env(api_svc.get("environment"))
    worker_env = _normalize_compose_env(worker_svc.get("environment"))

    expected_control_url = "http://stg-mira-voice-livekit-worker:8092"
    if api_env.get("MIRA_LIVEKIT_CONTROL_URL") != expected_control_url:
        result.add_error(
            f"stg-mira-voice must set MIRA_LIVEKIT_CONTROL_URL={expected_control_url!r}"
        )
    else:
        result.add_pass(f"stg-mira-voice wires MIRA_LIVEKIT_CONTROL_URL={expected_control_url}")

    expected_api_internal = "http://stg-mira-voice:8080"
    if worker_env.get("MIRA_API_INTERNAL_URL") != expected_api_internal:
        result.add_error(
            "stg-mira-voice-livekit-worker must set "
            f"MIRA_API_INTERNAL_URL={expected_api_internal!r}"
        )
    else:
        result.add_pass(
            f"stg-mira-voice-livekit-worker wires MIRA_API_INTERNAL_URL={expected_api_internal}"
        )

    for svc_name, svc_env in (
        ("stg-mira-voice", api_env),
        ("stg-mira-voice-livekit-worker", worker_env),
    ):
        for required_var in (
            "MIRA_VOICE_TRANSPORT",
            "MIRA_LIVEKIT_CONTROL_SECRET",
            "MIRA_PRIVACY_MODE",
            "MIRA_GEMINI_LIVE_MODEL",
            "MIRA_GLOBAL_CAP_UUSD",
            "MIRA_OFFLINE_ONLY",
        ):
            if required_var not in svc_env:
                result.add_error(f"{svc_name} environment missing '{required_var}'")
        if svc_env.get("MIRA_PRIVACY_MODE") != "paid_zero_training":
            result.add_error(f"{svc_name} must pin MIRA_PRIVACY_MODE=paid_zero_training")
        # Never allow hardcoded non-placeholder secret values in compose
        for k, v in svc_env.items():
            if _SECRET_KEY_RE.search(k) and v and not (v.startswith("${") and v.endswith("}")):
                result.add_error(
                    f"{svc_name} appears to hardcode a value for secret key '{k}'; "
                    "use Doppler env interpolation instead"
                )


def _build_loopback_health_url(base_url: str, expected_path: str) -> str:
    parsed = urlsplit(base_url.strip())
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"Health URL must use http/https (got scheme {parsed.scheme!r})")
    if parsed.hostname not in LOOPBACK_HOSTS:
        raise ValueError(
            f"Health URL host {parsed.hostname!r} must be loopback (127.0.0.1, localhost, or ::1)"
        )
    clean_base = base_url.strip().rstrip("/")
    if parsed.path.rstrip("/") == expected_path:
        return clean_base
    return f"{clean_base}{expected_path}"


def check_loopback_health(
    *,
    label: str,
    base_url: str,
    expected_path: str,
    result: PreflightResult,
    timeout_s: float = 4.0,
    opener: Optional[Callable[..., Any]] = None,
) -> None:
    """Probe a local loopback health endpoint and assert HTTP 200 JSON response."""
    try:
        target_url = _build_loopback_health_url(base_url, expected_path)
    except ValueError as exc:
        result.add_error(f"{label} health check rejected: {exc}")
        return

    open_fn = opener if opener is not None else urllib.request.urlopen
    try:
        with open_fn(target_url, timeout=timeout_s) as resp:
            status = int(getattr(resp, "status", 200))
            body = resp.read().decode("utf-8", errors="replace")
    except (urllib.error.URLError, OSError, TimeoutError) as exc:
        result.add_error(f"{label} loopback health probe failed ({target_url}): {exc}")
        return

    if status != 200:
        result.add_error(f"{label} loopback health returned HTTP {status} ({target_url})")
        return

    try:
        payload = json.loads(body)
    except json.JSONDecodeError:
        result.add_error(f"{label} loopback health returned non-JSON body ({target_url})")
        return

    if not isinstance(payload, dict):
        result.add_error(f"{label} loopback health JSON must be an object ({target_url})")
        return

    result.add_pass(f"{label} loopback health OK (200 JSON at {target_url})")


def run_preflight(
    *,
    env: Mapping[str, str],
    compose_path: Optional[Path] = None,
    api_url: Optional[str] = None,
    worker_url: Optional[str] = None,
    timeout_s: float = 4.0,
    opener: Optional[Callable[..., Any]] = None,
) -> PreflightResult:
    """Run all configured staging LiveKit preflight checks and return a structured result."""
    result = PreflightResult()
    validate_env(env, result)
    if compose_path is not None:
        validate_compose_file(compose_path, result)
    if api_url:
        check_loopback_health(
            label="API",
            base_url=api_url,
            expected_path="/health",
            result=result,
            timeout_s=timeout_s,
            opener=opener,
        )
    if worker_url:
        check_loopback_health(
            label="Worker",
            base_url=worker_url,
            expected_path="/internal/livekit/health",
            result=result,
            timeout_s=timeout_s,
            opener=opener,
        )
    return result


def main(argv: Optional[Sequence[str]] = None) -> int:
    repo_root = Path(__file__).resolve().parents[1]
    default_compose = repo_root / "deploy" / "docker-compose.staging-livekit.yml"

    parser = argparse.ArgumentParser(
        description="Offline $0.00 staging LiveKit + Gemini Live preflight validator."
    )
    parser.add_argument(
        "--env-file",
        type=Path,
        default=None,
        help="Optional dotenv file to validate (keys merged over current process environment).",
    )
    parser.add_argument(
        "--compose-file",
        type=Path,
        default=default_compose,
        help=(
            "Path to staging docker-compose YAML "
            "(default: deploy/docker-compose.staging-livekit.yml)."
        ),
    )
    parser.add_argument(
        "--api-url",
        default=None,
        help="Optional loopback API base URL (e.g. http://127.0.0.1:8091) to probe /health.",
    )
    parser.add_argument(
        "--worker-url",
        default=None,
        help=(
            "Optional loopback Worker base URL (e.g. http://127.0.0.1:8092) "
            "to probe /internal/livekit/health."
        ),
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=4.0,
        help="HTTP timeout in seconds for optional loopback health checks (default: 4.0).",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        dest="as_json",
        help="Emit machine-readable JSON summary (never contains secret values).",
    )
    args = parser.parse_args(argv)

    effective_env: dict[str, str] = dict(os.environ)
    if args.env_file is not None:
        if not args.env_file.is_file():
            msg = f"Env file not found: {args.env_file}"
            if args.as_json:
                print(
                    json.dumps(
                        {"ok": False, "passed_count": 0, "error_count": 1, "errors": [msg]}
                    )
                )
            else:
                print(f"[FAIL] {msg}", file=sys.stderr)
            return 1
        effective_env.update(parse_env_file(args.env_file))

    result = run_preflight(
        env=effective_env,
        compose_path=args.compose_file,
        api_url=args.api_url,
        worker_url=args.worker_url,
        timeout_s=args.timeout,
    )

    if args.as_json:
        print(json.dumps(result.to_dict(), indent=2))
    else:
        for ok_msg in result.checks_passed:
            print(f"[PASS] {ok_msg}")
        for err_msg in result.errors:
            print(f"[FAIL] {err_msg}", file=sys.stderr)
        status_word = "PASS" if result.ok else "FAIL"
        print(
            f"[SUMMARY] {status_word}: {len(result.checks_passed)} passed, "
            f"{len(result.errors)} failed"
        )

    return 0 if result.ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
