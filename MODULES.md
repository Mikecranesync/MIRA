# MODULES.md — Module Lifecycle Manifest

Status of every top-level module directory. Guarded by `tests/test_modules_manifest.py`
(fails CI if a qualifying dir is missing here, a listed dir no longer exists, or an
unregistered non-hidden top-level directory appears at the repo root outside `ALLOWED_ROOT_DIRS`).

Statuses: **DEPLOYED** (built/mounted by a production compose — `docker-compose.saas.yml`,
`.observability.yml`, `.hub.yml`, or a module-owned prod compose), **BENCH** (dev/staging/
fault-detective/pathb composes only), **CI** (exercised only by `.github/workflows/`),
**DEFERRED** / **LEGACY** (per root `CLAUDE.md` § Deferred / Archived Modules), **ORPHAN**
(no compose, no workflow reference found).

| Module | Status | Evidence | Note |
|---|---|---|---|
| mira-bots | DEPLOYED | saas.yml builds `mira-bot-telegram`, `mira-bot-slack`, `mira-ask` | Telegram/Slack adapters + ask_api + shared engine |
| mira-bridge | BENCH | only in docker-compose.yml / .override.yml / .fault-detective.yml | saas.yml references only `/opt/mira/mira-bridge/data` host volumes, not the module |
| mira-cmms | DEPLOYED | own prod compose `mira-cmms/docker-compose.yml` (atlas-api/atlas-db, PR #1439); included by root docker-compose.yml; staging mirror in .staging-vps.yml | Not in saas.yml directly — saas `mira-hub`/`mira-web` proxy to `cmms-backend:8080` |
| mira-connect | DEFERRED | root CLAUDE.md § Deferred ("Config 4", post-MVP); no compose or workflow | Modbus/PLC drivers, dormant |
| mira-connectors | DEPLOYED | `mira-pipeline/Dockerfile` COPYs + pip-installs `mira-connectors/`; own pytest job in ci.yml | Ships inside mira-pipeline-saas image |
| mira-contextualizer | CI | `ci.yml` `module-suites` runs `mira-contextualizer/tests` (85 tests, PR #3425); `mira-hub` imports `mira-contextualizer/bundle@1` + `contracts/contextualization/intake_contract.py` | Offline desktop GUI tool; runs outside docker |
| mira-core | DEPLOYED | saas.yml `mira-core` (Open WebUI image + entrypoint) and `mira-ingest` (builds `mira-core/mira-ingest/Dockerfile`) | |
| mira-crawler | DEPLOYED | saas.yml builds `mira-synthetic-dogfood-worker`/`-beat` from `mira-crawler/Dockerfile.synthetic-dogfood` | Also KB ingest tooling used from CI seeds |
| mira-fault-detective | BENCH | docker-compose.fault-detective.yml builds `./mira-fault-detective` | Bench Fault-Detective demo harness |
| mira-fault-sim | BENCH | docker-compose.fault-detective.yml builds `./mira-fault-sim` | |
| mira-hub | DEPLOYED | saas.yml builds `mira-hub` + `mira-cmms-sync` (context `./mira-hub`); also docker-compose.hub.yml | Command Center, app.factorylm.com |
| mira-mcp | DEPLOYED | saas.yml builds `./mira-mcp` | |
| mira-mobile | BENCH | no compose (static Capacitor client, ADR-0034); `ci.yml` `mobile-unit-tests`; signed APK + OTA canary | Native iOS/Android app consuming prod Hub APIs; unified shell is an opt-in canary, not the production default |
| mira-pipeline | DEPLOYED | saas.yml builds `mira-pipeline/Dockerfile` | Active VPS chat path |
| mira-plc-parser | DEPLOYED | `mira-core/mira-ingest/Dockerfile` COPYs `mira-plc-parser/mira_plc_parser/` (powers /ingest/plc-parse) | Ships inside mira-ingest-saas image; GUI itself is a desktop tool |
| mira-relay | DEPLOYED | saas.yml builds `./mira-relay`; root CLAUDE.md: "Active SaaS infrastructure (NOT deferred)" | Ignition factory→cloud tag streaming |
| mira-reranker | BENCH | built by `docker-compose.staging-vps.yml` only; not in `docker-compose.saas.yml` (guarded by `tests/test_hub_notebook_flags_plumbing.py`) | CU-RR1 cross-encoder reranker for notebook retrieval; production needs a separate GO |
| mira-trend-viewer | BENCH | `plc/conv_simple_anomaly/trend_historian.py` mounts `../../mira-trend-viewer` at `/viewer` (embedded by `plc/litmus/dashboard_api.py` & Ignition `MaintenancePanel` views); 41 node tests | ISA-101 HP-HMI bench trend viewer |
| mira-voice-twilio | BENCH | standalone `mira-voice-twilio/docker-compose.yml` (`MIRA_OFFLINE_ONLY=1` default); offline pytest suites in `mira-voice-twilio/tests/` | Standalone MIRA Voice ConversationRelay + isolated One-Touch Service Manager integrated backend (ADR-0041; `INTEGRATED_VOICE_ENABLED=false` default) |
| mira-web | DEPLOYED | saas.yml builds `./mira-web` | PLG funnel, factorylm.com |
| nango-integrations | DEPLOYED | saas.yml mounts `./nango-integrations/providers.yaml` into `nango-server` | Config consumed by pinned nango image |
| plc | BENCH | docker-compose.fault-detective.yml builds `./plc/conv_simple_anomaly` + `./plc/live-plc-bridge` | Also CI-exercised: `tests/regime7_ignition/test_diagnose_parity.py` drift-guards `plc/conv_simple_anomaly/rules_core.py` |
| ignition | CI | `tests/regime7_ignition/` (ci.yml full offline suite) exercises `ignition/webdev/` + `ignition/gateway-scripts/` + `ignition/project/` | Deployed to the Ignition gateway out-of-band, not via docker compose |
| simlab | CI | ci.yml `simlab-gate` job runs `tests/simlab/*` against the `simlab/` package | Headless juice-bottling benchmark, runs locally via `python -m simlab` |
| packages | CI | no compose; required `Shared UI contract (bun 1.4.0)` status is produced by `.github/workflows/factorylm-ui-lab.yml`; mobile CI covers its real consumer | Canonical shared FactoryLM UI shell, connected to the opt-in mobile canary — FACTORYLM-UNIFIED-UI-CUTOVER-001; see CAPABILITY_CLOSURE.yaml `unified_ui_shell` |
| apps | CI | `.github/workflows/factorylm-ui-lab.yml` runs the isolated lab contract on every PR; local Playwright supplies browser proof | Cross-surface fixture harness for the unified UI shell — FACTORYLM-UNIFIED-UI-CUTOVER-001; not a deployed customer surface |
