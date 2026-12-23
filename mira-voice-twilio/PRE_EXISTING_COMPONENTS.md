# Pre-Existing Components & Provenance Inventory (`mira-voice-twilio`)

**Scope:** MIRA Voice Standalone Competition Edition — Offline `G1` Build (Draft 10, `BD-1` / `D5` / `TJ-7`)
**License Status (`D5`):** **OPEN OWNER DECISION (Held for `G4`/`G5`)** — Root `MIRA/LICENSE` remains proprietary (Copyright (c) 2026 Cranesync). Standalone OSS license selection (**MIT vs. Apache-2.0**) and public export sign-off are explicitly held for owner approval prior to `G4`/`G5`. **No public OSS `LICENSE` file is committed in `G1`.**

---

## 1. Vendored Open-Source Components

| Component | Upstream Source | License | Standalone Integration |
|---|---|---|---|
| `mira-safety-guard` (`Verdict`, `evaluate`, `rules.json`) | `packages/mira-safety-guard/` in MIRA (`c1351f8f7`) | **MIT License** (Copyright (c) 2026 Cranesync) | Vendored cleanly under `mira-voice-twilio/packages/mira-safety-guard/` with original MIT `LICENSE` intact; installed as a local path dependency (zero parent `../packages` `sys.path` hacks). |

---

## 2. Reused / Adapted Design Patterns (Clean-Room Standalone Implementations)

The following standalone modules under `mira-voice-twilio/` adapt architectural patterns and verified contracts from earlier MIRA engineering workstreams (Draft 10 §§5, 10.4, 12.1) as **independent, clean-room standalone Python/Web modules** with **zero runtime imports from the parent `MIRA` monorepo**:

| Standalone Target (`mira-voice-twilio/`) | Adapted Reference Pattern (Audit Baseline) | Clean-Room Modifications & Isolation Boundary |
|---|---|---|
| `src/mira_voice/ws_gateway.py`, `sender_gate.py`, `normalizer.py` | `mira-voice/app.py`, `mira-voice/normalizer.py` (`1bf8c5f42`) | Single outbound sender gate (`P5`→`P1`), explicit `preemptible` / `reportInputDuringAgentSpeech` / `events` TwiML & WS framing, multi-chunk `last:false..last:true` playback accounting. |
| `src/mira_voice/openai_adapter.py`, `run_budget.py`, `pending_checks.py` | `mira-bots/shared/inference/router.py`, `run_budget.py` (`c1351f8f7`) | Direct OpenAI API (`gpt-5.4-mini`, `store: false`, zero legacy LLM providers or fallbacks per `#6594`), fail-closed verdicts, write-ahead `pending_safety_checks` + boot orphan sweep (`SR-1`), offline test doubles (`$0.00`). |
| `src/mira_voice/equipment_id.py`, `manual_discovery.py`, `verification_gate.py` | `mira-bots/shared/uns_resolver.py`, `mira-bots/ask_api/manual_discovery.py` (`c1351f8f7`, `ADR-0036`) | Identity-only egress contract (`manufacturer_slug`, `part_or_model_token`, optional `catalog_number`), per-hop SSRF/OEM-host guard, 4-part `V1`–`V4` verification gate, honest failure fallback (`BD-2`); strictly offline doubles in `G1`. |
| `src/mira_voice/safety_enforcer.py`, `incident_ledger.py` | `mira-bots/shared/guardrails.py`, `mira-voice/safety_layer.py`, `tools/devloop/evidence_safety_binder.py` | Unified `enforce_incident_hold` (`D2`, zero verbal unlock, Layer-1 before `409`), 3-scope incident memory (`incident` / `component` / `uncertain` per `BD-5`), stripped verbatim excerpts (`D7`). |
| `src/mira_voice/sse_broker.py`, `web/companion/*` | `mira-voice/gui/*`, `mira-hub/src/factorylm-ui/PassdownDraftSheet.tsx` & `passdown-draft.ts` | Continuous `StreamingResponse` SSE broker, monotonic snapshot merge guard (`SR-3`), `performance.now()` clock, `D7` manual card; zero edits to frozen `mira-hub/src/app/**` or `mira-web/public/**`. |
| `src/mira_voice/acl_auth.py`, `reporting.py`, `routes_field.py` | `tools/devloop/field_deliverable_contract.py`, `mira-voice/session_store.py`, `120_shift_passdown_evidence.sql` | Private technician conversations (`BD-6`), orthogonal `E13a`/`E13b` release (`C1-D1`), challenge-bound `D6` pairing (`mira_join_challenge`, `3` fails/`15 min` → `429`, zero `?t=` tokens, atomic `BEGIN IMMEDIATE`). |
| `src/mira_voice/service_manager.py`, `interfaces.py`, `cmms_bridge.py` | `tools/devloop/field_deliverable_contract.py`, `ADR-0040` | Clean `EvidenceProvider` / `IncidentStore` / `ACLStore` interfaces (`BD-3`), copy-only CMMS draft bridge. |
| `tests/sim/*`, `tests/eval/*` | `tests/eval/*`, `tools/devloop/run_f7_controlled_phone_calibration.py`, `statistical_sizing.py` | Offline bidirectional caller simulator, 8 synthetic scorer controls (`SR-4`), 99 anti-cloned offline `F6` trials (`F6_OFFLINE_ONLY`), zero-egress `g1_eval_manifest.json`. |

---

## 3. New Clean-Room Standalone Components (Authored for `mira-voice-twilio/`)

| File / Artifact | Purpose | Provenance |
|---|---|---|
| `fixtures/oem_summaries_public.json` | Exactly **20** original, rights-cleared public industrial OEM fault & safety entries (`BD-1` / `D7`). | Authored fresh for standalone competition edition; zero copied manual text, zero proprietary DB exports. |
| `fixtures/build_fixture_db.py` | Deterministic clean-room SQLite builder (`oem_fixture.db`) and manifest verifier. | Authored fresh using Python standard library only. |
| `fixtures/fixture_manifest.json` | Deterministic SHA-256 manifest (`entry_count == 20`, `fixture_manifest_sha256`). | Generated deterministically by `fixtures/build_fixture_db.py`. |
| `PRE_EXISTING_COMPONENTS.md` | Standalone provenance & exclusion inventory (`TJ-7`). | Authored fresh for `W9`. |
| `RIGHTS_AND_ATTRIBUTION.md` | 5-dimension Rights & Permissions Ledger (`D7`, `TJ-6`, `TJ-9`). | Authored fresh for `W9`. |
| `tests/test_clean_install_imports.py` | Automated IP-isolation & zero-monorepo-import verifier (`BD-1`, `AT-15`, `#6594`). | Authored fresh for `W9`. |
| `tests/test_w9_at07_packaging.py` | `AT-07` 20/20 parity, deterministic hash, and negative mutation tests. | Authored fresh for `W9`. |

---

## 4. Strictly Excluded Proprietary FactoryLM Components (`BD-1`)

The following assets belong exclusively to the proprietary `MIRA` / FactoryLM platform (`MIRA/LICENSE`) and are **strictly excluded** from `mira-voice-twilio/` (verified by `tests/test_clean_install_imports.py`):

- Root `MIRA/LICENSE` (proprietary software license) and parent monorepo packages (`mira-bots/`, `mira-mcp/`, `mira-hub/`, `mira-web/`, `mira-core/`, `mira-pipeline/`, `mira-bridge/`, `mira-cmms/`).
- Commercial OEM pack databases and loaders (`mira-mcp/oem_pack_store.py` and compiled OEM pack SQLite/binary stores).
- Commercial Knowledge Graph databases and loaders (`mira-mcp/kg_sqlite_store.py` and KG SQLite/Neon stores).
- `.planning/` databases, local session files, credentials, and `~/.config/mira-voice` runtime paths.
- Legacy retired third-party LLM provider adapters and SDKs (`#6594`).
- Any verbatim copyrighted excerpts, screenshots, or page renders from third-party OEM manuals (`D7`).
