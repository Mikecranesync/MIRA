"""Runnable LiveKit Agents CLI worker entrypoint for MIRA Integrated Service Manager.

Wires `build_livekit_entrypoint(...)` against the shared SQLite WAL database,
`IntegratedLedger`, `IntegratedSessionService`, `IntegratedFieldBroker`,
`LiveKitSessionBroker`, and `OEMKnowledgeStore`.

Fail-closed guarantees:
- Refuses to start a live network worker when `MIRA_OFFLINE_ONLY=1` (default) so
  accidental invocations cost $0.00 and make zero outbound API calls.
- Enforces `GeminiLiveConfig.from_env()` (`FREE_TIER_PROHIBITED`, `STRICT_ZDR_UNAVAILABLE`,
  Vertex GA model guard) before loading LiveKit worker CLI.
"""

from __future__ import annotations

import json
import logging
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Collection, Mapping, Optional, Sequence, Union

from mira_voice.db import init_db
from mira_voice.integrated.anam_avatar import AnamAvatarAdapter
from mira_voice.integrated.budget import IntegratedBudgetConfig, IntegratedBudgetGuard
from mira_voice.integrated.clip_controller import (
    ClipRPCController,
    is_safe_media_url,
    normalize_captions,
)
from mira_voice.integrated.ledger import IntegratedLedger
from mira_voice.integrated.livekit_agent import (
    DEFAULT_AGENT_INSTRUCTIONS,
    LiveKitSessionBroker,
    build_livekit_entrypoint,
)
from mira_voice.integrated.livekit_config import GeminiLiveConfig
from mira_voice.integrated.livekit_control import LiveKitControlServer, resolve_control_secret
from mira_voice.integrated.plc_context_governor import (
    MediaClipRecord,
    PLCContextGovernor,
    clip_matches_scope,
)
from mira_voice.integrated.schema import init_integrated_db
from mira_voice.integrated.sessions import IntegratedSessionService
from mira_voice.integrated.ws_field import IntegratedFieldBroker
from mira_voice.oem_knowledge import OEMKnowledgeStore

logger = logging.getLogger(__name__)

MAX_CLIP_CATALOG_BYTES = 2 * 1024 * 1024  # 2 MiB hard cap
_SHA256_HEX_RE = re.compile(r"^[0-9a-fA-F]{64}$")
_UTC_Z_SUFFIX_RE = re.compile(r"[zZ]$")


def _require_nonempty_str(entry: Mapping[str, Any], key: str) -> str:
    val = entry.get(key)
    if not isinstance(val, str) or not val.strip():
        raise ValueError(f"missing or non-string field: {key}")
    return val.strip()


def _load_clip_catalog_with_expiry(
    env: Optional[Mapping[str, str]] = None,
    *,
    now: Optional[datetime] = None,
) -> tuple[tuple[MediaClipRecord, ...], frozenset[str], Optional[datetime]]:
    """Internal loader returning `(clips, revoked_hashes, earliest_future_expiry_utc)`.

    Fails closed (returns zero playable clips) whenever revocation configuration
    (`MIRA_CLIP_REVOKED_HASHES` or manifest `revoked_hashes`) is malformed, or when
    the manifest file is missing, oversized, or unparseable.
    """
    source = os.environ if env is None else env
    revoked: set[str] = set()
    raw_env_revoked = (source.get("MIRA_CLIP_REVOKED_HASHES") or "").strip()
    if raw_env_revoked:
        env_revoked_valid = True
        for item in raw_env_revoked.split(","):
            clean = item.strip().lower()
            if not clean or not _SHA256_HEX_RE.match(clean):
                env_revoked_valid = False
            else:
                revoked.add(clean)
        if not env_revoked_valid:
            logger.error(
                "Malformed MIRA_CLIP_REVOKED_HASHES entry detected; failing closed to 0 clips"
            )
            return (), frozenset(revoked), None

    raw_path = (source.get("MIRA_CLIP_CATALOG_PATH") or "").strip()
    if not raw_path:
        return (), frozenset(revoked), None

    catalog_path = Path(raw_path)
    try:
        if not catalog_path.is_file():
            logger.warning("Clip catalog path %s is not a regular file", catalog_path)
            return (), frozenset(revoked), None
        if catalog_path.stat().st_size > MAX_CLIP_CATALOG_BYTES:
            logger.warning(
                "Clip catalog at %s exceeds %d byte cap (failing closed)",
                catalog_path,
                MAX_CLIP_CATALOG_BYTES,
            )
            return (), frozenset(revoked), None
        payload = json.loads(catalog_path.read_text(encoding="utf-8"))
    except Exception:
        logger.warning(
            "Failed to read clip catalog at %s (failing closed to empty catalog)",
            catalog_path,
            exc_info=True,
        )
        return (), frozenset(revoked), None

    raw_clips: Any
    if isinstance(payload, dict):
        if "revoked_hashes" in payload:
            raw_revoked = payload["revoked_hashes"]
            if not isinstance(raw_revoked, list):
                logger.error(
                    "Manifest %s has non-list revoked_hashes (%s); failing closed to 0 clips",
                    catalog_path,
                    type(raw_revoked).__name__,
                )
                return (), frozenset(revoked), None
            manifest_revoked_valid = True
            for h in raw_revoked:
                if not isinstance(h, str) or not _SHA256_HEX_RE.match(h.strip()):
                    manifest_revoked_valid = False
                else:
                    revoked.add(h.strip().lower())
            if not manifest_revoked_valid:
                logger.error(
                    "Manifest %s contains invalid revoked_hashes entry; failing closed to 0 clips",
                    catalog_path,
                )
                return (), frozenset(revoked), None

        raw_clips = payload.get("clips", [])
        if not isinstance(raw_clips, list):
            logger.error("Manifest %s has non-list clips field; failing closed", catalog_path)
            return (), frozenset(revoked), None
    elif isinstance(payload, list):
        raw_clips = payload
    else:
        return (), frozenset(revoked), None

    # First pass: extract all status="revoked" hashes BEFORE validating optional playback
    # metadata (url, approved_date, etc.) so withdrawn records never silently lose their
    # revocation. Fail closed (0 playable clips) if a revoked record lacks a valid sha256.
    for entry in raw_clips:
        if not isinstance(entry, dict):
            continue
        raw_status_val = entry.get("status")
        if isinstance(raw_status_val, str) and raw_status_val.strip().lower() == "revoked":
            raw_rev_sha = entry.get("sha256")
            if not isinstance(raw_rev_sha, str) or not _SHA256_HEX_RE.match(raw_rev_sha.strip()):
                logger.error(
                    "Manifest %s contains status=revoked record lacking a valid 64-hex sha256; "
                    "failing closed to 0 clips",
                    catalog_path,
                )
                return (), frozenset(revoked), None
            revoked.add(raw_rev_sha.strip().lower())

    clips: list[MediaClipRecord] = []
    now_utc = now if now is not None else datetime.now(timezone.utc)
    earliest_expiry: Optional[datetime] = None
    for entry in raw_clips:
        if not isinstance(entry, dict):
            continue
        try:
            media_id = _require_nonempty_str(entry, "media_id")
            version = _require_nonempty_str(entry, "version")
            sha256 = _require_nonempty_str(entry, "sha256").lower()
            if not _SHA256_HEX_RE.match(sha256):
                raise ValueError("invalid sha256 hex digest")
            asset_id = _require_nonempty_str(entry, "asset_id")
            component_id = _require_nonempty_str(entry, "component_id")
            model_rev = _require_nonempty_str(entry, "model_rev")
            shot_type = _require_nonempty_str(entry, "shot_type")
            raw_status = _require_nonempty_str(entry, "status")
            source_type = _require_nonempty_str(entry, "source_type")
            url = _require_nonempty_str(entry, "url")
            if not is_safe_media_url(url):
                raise ValueError("unsafe media url")
            approved_date = _require_nonempty_str(entry, "approved_date")

            raw_shared = entry.get("shared_oem", False)
            if not isinstance(raw_shared, bool):
                raise ValueError("shared_oem must be a boolean")
            shared_oem = raw_shared

            tenant_id: Optional[str] = None
            site_id: Optional[str] = None
            if shared_oem:
                if source_type.lower() != "oem_manual_schematic":
                    raise ValueError(
                        "shared_oem=True is only permitted for oem_manual_schematic media"
                    )
                raw_tenant = entry.get("tenant_id")
                raw_site = entry.get("site_id")
                if raw_tenant is not None:
                    if not isinstance(raw_tenant, str) or not raw_tenant.strip():
                        raise ValueError("invalid tenant_id")
                    tenant_id = raw_tenant.strip()
                if raw_site is not None:
                    if not isinstance(raw_site, str) or not raw_site.strip():
                        raise ValueError("invalid site_id")
                    site_id = raw_site.strip()
            else:
                tenant_id = _require_nonempty_str(entry, "tenant_id")
                site_id = _require_nonempty_str(entry, "site_id")

            raw_captions = entry.get("captions")
            captions = normalize_captions(raw_captions)

            raw_expires_at = entry.get("expires_at")
            if raw_expires_at is not None:
                if not isinstance(raw_expires_at, str) or not raw_expires_at.strip():
                    raise ValueError("invalid expires_at")
                exp_str = _UTC_Z_SUFFIX_RE.sub("+00:00", raw_expires_at.strip())
                exp_dt = datetime.fromisoformat(exp_str)
                if exp_dt.tzinfo is None:
                    exp_dt = exp_dt.replace(tzinfo=timezone.utc)
                if exp_dt <= now_utc and raw_status.lower() == "approved":
                    raw_status = "expired"
                elif exp_dt > now_utc and raw_status.lower() == "approved":
                    if earliest_expiry is None or exp_dt < earliest_expiry:
                        earliest_expiry = exp_dt

            raw_landmark = entry.get("landmark_label")
            if raw_landmark is not None and not isinstance(raw_landmark, str):
                raise ValueError("invalid landmark_label")
            raw_drawing = entry.get("drawing_ref")
            if raw_drawing is not None and not isinstance(raw_drawing, str):
                raise ValueError("invalid drawing_ref")
            raw_title = entry.get("title", "")
            if not isinstance(raw_title, str):
                raise ValueError("invalid title")

            rec = MediaClipRecord(
                media_id=media_id,
                version=version,
                sha256=sha256,
                asset_id=asset_id,
                component_id=component_id,
                model_rev=model_rev,
                shot_type=shot_type,
                status=raw_status,
                source_type=source_type,
                start_ms=int(entry.get("start_ms", 0)),
                end_ms=int(entry.get("end_ms", 15000)),
                landmark_label=raw_landmark,
                landmark_ms=(
                    int(entry["landmark_ms"]) if entry.get("landmark_ms") is not None else None
                ),
                title=raw_title,
                drawing_ref=raw_drawing,
                tenant_id=tenant_id,
                site_id=site_id,
                shared_oem=shared_oem,
                url=url,
                approved_date=approved_date,
                captions=captions,
            )
        except (KeyError, TypeError, ValueError):
            logger.warning("Skipping malformed clip manifest record", exc_info=True)
            continue
        if rec.status.strip().lower() == "revoked":
            revoked.add(rec.sha256)
        clips.append(rec)

    return tuple(clips), frozenset(revoked), earliest_expiry


def load_clip_catalog_from_env(
    env: Optional[Mapping[str, str]] = None,
) -> tuple[tuple[MediaClipRecord, ...], frozenset[str]]:
    """Load verified equipment clip manifest and revoked SHA-256 hashes from env.

    Reads optional `MIRA_CLIP_CATALOG_PATH` (JSON regular file <= 2 MiB with
    `{"clips": [...], "revoked_hashes": [...]}` or a bare list of clip dicts)
    and optional `MIRA_CLIP_REVOKED_HASHES` (comma-separated 64-hex hashes).
    Fails closed to an empty catalog when unset, missing, oversized, or
    malformed, and requires explicit non-null string fields (never defaulting
    omitted `status` to `"approved"` or coercing JSON `null` to `"None"`).
    """
    clips, revoked, _next_exp = _load_clip_catalog_with_expiry(env)
    return clips, revoked


def _make_cached_catalog_loader(
    env: Mapping[str, str],
    *,
    clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
) -> Callable[[], tuple[tuple[MediaClipRecord, ...], frozenset[str]]]:
    """Cache parsed manifest by `(path, mtime_ns, size, env_revoked)` AND expiry deadline."""
    cache_state: dict[str, Any] = {
        "key": None,
        "value": ((), frozenset()),
        "next_expiry_utc": None,
    }

    def _load() -> tuple[tuple[MediaClipRecord, ...], frozenset[str]]:
        raw_path = (env.get("MIRA_CLIP_CATALOG_PATH") or "").strip()
        raw_rev = (env.get("MIRA_CLIP_REVOKED_HASHES") or "").strip()
        stat_sig: Any = None
        if raw_path:
            p = Path(raw_path)
            try:
                if p.is_file():
                    st = p.stat()
                    stat_sig = (st.st_mtime_ns, st.st_size)
            except OSError:
                stat_sig = None
        key = (raw_path, stat_sig, raw_rev)
        now_utc = clock()
        next_exp: Optional[datetime] = cache_state["next_expiry_utc"]
        expired = next_exp is not None and now_utc >= next_exp
        if cache_state["key"] != key or expired:
            clips, revoked, next_expiry = _load_clip_catalog_with_expiry(env, now=now_utc)
            cache_state["value"] = (clips, revoked)
            cache_state["next_expiry_utc"] = next_expiry
            cache_state["key"] = key
        return cache_state["value"]

    return _load


def build_worker_components(
    *,
    db_path: Optional[Union[str, Path]] = None,
    env: Optional[Mapping[str, str]] = None,
    instructions: str = DEFAULT_AGENT_INSTRUCTIONS,
    plc_governor: Optional[PLCContextGovernor] = None,
    clip_controller: Optional[ClipRPCController] = None,
    anam_avatar: Optional[AnamAvatarAdapter] = None,
    clip_catalog_provider: Optional[Callable[..., Sequence[MediaClipRecord]]] = None,
    revoked_hashes_provider: Optional[Callable[[], Collection[str]]] = None,
    _livekit_importer: Optional[Callable[[], dict[str, Any]]] = None,
) -> dict[str, Any]:
    """Assemble integrated DB + LiveKit worker entrypoint without opening network sockets."""
    source = os.environ if env is None else env
    config = GeminiLiveConfig.from_env(source)

    eff_db_path: Union[str, Path] = (
        db_path
        if db_path is not None
        else (source.get("MIRA_VOICE_DB_PATH") or ":memory:").strip() or ":memory:"
    )
    conn = init_db(eff_db_path)
    init_integrated_db(conn)

    raw_hmac = (source.get("MIRA_VOICE_HMAC_SECRET") or "").strip()
    hmac_secret = raw_hmac.encode("utf-8") if raw_hmac else os.urandom(32)
    clock = lambda: datetime.now(timezone.utc)  # noqa: E731

    control_secret = resolve_control_secret(env=source)
    api_internal_url = (source.get("MIRA_API_INTERNAL_URL") or "").strip()

    ledger = IntegratedLedger(conn, clock=clock)
    budget = IntegratedBudgetGuard(conn, config=IntegratedBudgetConfig.from_env(), clock=clock)
    sessions = IntegratedSessionService(
        conn,
        ledger=ledger,
        budget_guard=budget,
        hmac_secret=hmac_secret,
        offline_only=config.offline_only,
        voice_transport="livekit",
        clock=clock,
    )
    field_broker = IntegratedFieldBroker(
        ledger=ledger,
        sessions=sessions,
        hmac_secret=hmac_secret,
        clock=clock,
        control_broadcast_url=api_internal_url,
        control_secret=control_secret or None,
    )
    # Worker owns local sessions; disable outbound push so it never loops back onto itself.
    livekit_broker = LiveKitSessionBroker(
        control_url="",
        control_secret=control_secret or None,
    )
    control_server = LiveKitControlServer.from_env(
        livekit_broker=livekit_broker,
        env=source,
    )
    oem_store = OEMKnowledgeStore()

    cached_loader = _make_cached_catalog_loader(source)

    effective_clip_catalog_provider = clip_catalog_provider
    if effective_clip_catalog_provider is None:

        def _default_clip_catalog_provider(
            tenant_id: str,
            site_id: str,
            asset_id: str,
            component_id: str,
        ) -> Sequence[MediaClipRecord]:
            clips, _revoked = cached_loader()
            return tuple(
                c
                for c in clips
                if clip_matches_scope(
                    c,
                    expected_tenant_id=tenant_id,
                    expected_site_id=site_id,
                )
                and c.asset_id == asset_id
                and c.component_id == component_id
            )

        effective_clip_catalog_provider = _default_clip_catalog_provider

    effective_revoked_hashes_provider = revoked_hashes_provider
    if effective_revoked_hashes_provider is None:

        def _default_revoked_hashes_provider() -> Collection[str]:
            _clips, revoked = cached_loader()
            return revoked

        effective_revoked_hashes_provider = _default_revoked_hashes_provider

    entrypoint = build_livekit_entrypoint(
        config=config,
        ledger=ledger,
        field_broker=field_broker,
        oem_store=oem_store,
        sessions=sessions,
        livekit_broker=livekit_broker,
        on_settle=sessions.settle_livekit_disconnect,
        plc_governor=plc_governor,
        clip_controller=clip_controller,
        anam_avatar=anam_avatar,
        clip_catalog_provider=effective_clip_catalog_provider,
        revoked_hashes_provider=effective_revoked_hashes_provider,
        instructions=instructions,
        _livekit_importer=_livekit_importer,
    )
    return {
        "config": config,
        "conn": conn,
        "ledger": ledger,
        "budget": budget,
        "sessions": sessions,
        "field_broker": field_broker,
        "livekit_broker": livekit_broker,
        "control_server": control_server,
        "oem_store": oem_store,
        "clip_catalog_provider": effective_clip_catalog_provider,
        "revoked_hashes_provider": effective_revoked_hashes_provider,
        "entrypoint": entrypoint,
    }


def run_livekit_worker(
    *,
    db_path: Optional[Union[str, Path]] = None,
    env: Optional[Mapping[str, str]] = None,
    instructions: str = DEFAULT_AGENT_INSTRUCTIONS,
    runner: Optional[Callable[[Any], Any]] = None,
) -> dict[str, Any]:
    """Run the LiveKit Agents worker CLI (fails closed when `MIRA_OFFLINE_ONLY=1`)."""
    components = build_worker_components(
        db_path=db_path,
        env=env,
        instructions=instructions,
    )
    config: GeminiLiveConfig = components["config"]
    if config.offline_only:
        raise RuntimeError(
            "LIVEKIT_WORKER_OFFLINE_ONLY: refusing to connect to paid providers while "
            "MIRA_OFFLINE_ONLY=1. Set MIRA_OFFLINE_ONLY=0 and "
            "MIRA_GEMINI_PAID_TIER_CONFIRMED=1 to run the live worker."
        )

    from livekit.agents import WorkerOptions, cli

    control_server: LiveKitControlServer = components["control_server"]
    control_server.start_in_background_thread()
    try:
        worker_opts = WorkerOptions(entrypoint_fnc=components["entrypoint"])
        if runner is not None:
            runner(worker_opts)
        else:
            cli.run_app(worker_opts)
    finally:
        control_server.stop_background_thread()
    return components


if __name__ == "__main__":
    run_livekit_worker()
