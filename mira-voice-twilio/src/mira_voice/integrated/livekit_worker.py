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

import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Collection, Mapping, Optional, Sequence, Union

from mira_voice.db import init_db
from mira_voice.integrated.anam_avatar import AnamAvatarAdapter
from mira_voice.integrated.budget import IntegratedBudgetConfig, IntegratedBudgetGuard
from mira_voice.integrated.clip_controller import ClipRPCController
from mira_voice.integrated.ledger import IntegratedLedger
from mira_voice.integrated.livekit_agent import (
    DEFAULT_AGENT_INSTRUCTIONS,
    LiveKitSessionBroker,
    build_livekit_entrypoint,
)
from mira_voice.integrated.livekit_config import GeminiLiveConfig
from mira_voice.integrated.livekit_control import LiveKitControlServer, resolve_control_secret
from mira_voice.integrated.plc_context_governor import MediaClipRecord, PLCContextGovernor
from mira_voice.integrated.schema import init_integrated_db
from mira_voice.integrated.sessions import IntegratedSessionService
from mira_voice.integrated.ws_field import IntegratedFieldBroker
from mira_voice.oem_knowledge import OEMKnowledgeStore


def build_worker_components(
    *,
    db_path: Optional[Union[str, Path]] = None,
    env: Optional[Mapping[str, str]] = None,
    instructions: str = DEFAULT_AGENT_INSTRUCTIONS,
    plc_governor: Optional[PLCContextGovernor] = None,
    clip_controller: Optional[ClipRPCController] = None,
    anam_avatar: Optional[AnamAvatarAdapter] = None,
    clip_catalog_provider: Optional[Callable[[str, str], Sequence[MediaClipRecord]]] = None,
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
        clip_catalog_provider=clip_catalog_provider,
        revoked_hashes_provider=revoked_hashes_provider,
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
