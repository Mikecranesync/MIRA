"""Integrated One-Touch Service Manager backend module.

Cleanly isolated from the public Twilio competition flow (`/twilio/voice`, `/companion/join`).
Gated behind `INTEGRATED_VOICE_ENABLED=false` by default ($0 default spend).
"""

from mira_voice.integrated.auth import (
    IntegratedAuthContext,
    IntegratedAuthError,
    compute_media_boundary_proof,
    validate_e164,
    verify_media_boundary_proof,
)
from mira_voice.integrated.budget import IntegratedBudgetConfig, IntegratedBudgetGuard
from mira_voice.integrated.ledger import IntegratedLedger, IntegratedLedgerError
from mira_voice.integrated.livekit_agent import LiveKitSessionBroker
from mira_voice.integrated.livekit_control import LiveKitControlServer
from mira_voice.integrated.router import IntegratedAppState, create_integrated_router
from mira_voice.integrated.schema import INTEGRATED_TABLES, init_integrated_db
from mira_voice.integrated.sessions import IntegratedSessionService
from mira_voice.integrated.ws_field import IntegratedFieldBroker

__all__ = [
    "INTEGRATED_TABLES",
    "IntegratedAppState",
    "IntegratedAuthContext",
    "IntegratedAuthError",
    "IntegratedBudgetConfig",
    "IntegratedBudgetGuard",
    "IntegratedFieldBroker",
    "IntegratedLedger",
    "IntegratedLedgerError",
    "IntegratedSessionService",
    "LiveKitControlServer",
    "LiveKitSessionBroker",
    "compute_media_boundary_proof",
    "create_integrated_router",
    "init_integrated_db",
    "validate_e164",
    "verify_media_boundary_proof",
]
