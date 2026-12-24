# MIRA Voice — Twilio ConversationRelay Industrial Maintenance Agent

Twilio Voice AI Hackathon 2027 (Track 1: The Voice AI Agent) + permanent FactoryLM voice interface.

## Architecture
- **Twilio ConversationRelay (`app.py`):** `POST /twilio/voice` returns `<ConversationRelay interruptible="any" dtmfDetection="true">`; `WS /ws/voice` streams sentence-chunked spoken responses with instant barge-in `interrupt` task cancellation and DTMF confirmation/consent (`1` confirm model, `2` repeat citation, `9` digital work-packet consent).
- **Industrial Speech Normalizer (`normalizer.py`):** Decodes spoken equipment models and fault codes (`"A C S one fifty fault F triple zero one"` -> `ACS150` + `F0001`).
- **Model-Independent Intelligence Core (`intelligence.py`):** Reuses `packages/mira-safety-guard/` (`<1 ms` `BLOCK`/`WARN`/`ALLOW`), `mira-mcp/oem_pack_store.py` (read-only SQLite OEM packs + Rosetta Stone crosswalks), and `mira-mcp/kg_sqlite_store.py` (Arm E deterministic Knowledge Graph).
- **Persistent Work Packets (`session_store.py`):** SQLite WAL session state, caller-hashed session recovery, latency & cost-per-call telemetry (`GET /sessions/{call_sid}/work-packet`).
- **Proof-of-Work Benchmark (`bench_voice_proof.py`):** Compares Arm A (Standalone LLM baseline) vs. Arm B (MIRA Voice grounded + SafetyGuard + OEM Pack/KG).

## Run locally
```bash
MIRA_OEM_PACK_DB=.planning/competitive-advantage-v2/mira_offline_packs_v2_external.db \
MIRA_KG_DB=.planning/competitive-advantage-v2/mira_deterministic_kg_v1.db \
uvicorn mira-voice.app:app --host 0.0.0.0 --port 8095
```
