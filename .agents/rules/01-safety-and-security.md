# Safety, Security, Fieldbus Read-Only & Train-Before-Deploy

Canonical always-on safety and security rulebook consolidating `dangerous-commands-safety`, `security-boundaries`, `fieldbus-readonly`, and `train-before-deploy`.

---

## 1. Dangerous Commands Safety

Before running any command that **irreversibly discards data or history** — `rm -rf`, `git reset --hard`, `git clean -f`/`-fd`, `git checkout -- .`, `git restore .`, `DROP TABLE`/`DROP DATABASE`, or force-overwriting a file unrecoverable from git — print the exact **resolved absolute path** (or target) first and confirm it matches the intended target before executing.

1. **Resolve before you run.** Never execute a destructive command against a relative or ambiguous path. Run `pwd` / `realpath <path>` (or the full DB host, not just "prod") and state the resolved target in the same turn before running.
2. **State the target explicitly, then act.** Say out loud in the response what will be deleted/overwritten before executing; silent execution is the failure mode this prevents.
3. **When in doubt about scope, narrow or ask.** Rewrite any glob, missing trailing slash, or `..` path unambiguously, or ask the user to confirm.
4. **Deterministic floor underneath doctrine:**
   - **`tools/hooks/rm-guard.sh`** (`tools/hooks/rm_guard.py`, tests in `tests/test_rm_guard.py`) hard-blocks recursive+force `rm` resolving to `/`, a Windows drive root, `$HOME`, the repo root (or ancestor), or any `.git` dir — expanding variables, normalizing `..`, following symlinks, and decoding MSYS/Git Bash drive spellings (`/c/...`, `/cygdrive/c/...`). Override (human, per-shell): `MIRA_ALLOW_RM=1`. Any future path-normalization change needs a regression test per spelling **and** a safe control that still passes (#3827).
   - **`tools/hooks/prod-guard.sh`** hard-blocks production-service mutations (container restart/compose, `nginx -s`, `systemctl`, direct VPS writes). Override (human, per-shell): `MIRA_ALLOW_PROD=1`.
   - **A guard approval is not proof of safety.** The hook is a floor; print-the-resolved-path-first still applies to every destructive command (`git reset --hard`, `DROP TABLE`, scoped `rm -rf`).
5. **Applies to:** irreversible deletions/overwrites/resets. **Exempt:** reversible ops (`git checkout <branch>`, soft reset, tracked files recoverable via `git checkout -- <file>`, scratch files you created this session in a scratchpad).

---

## 2. Security Boundaries

- **Secrets management:** All secrets live in Doppler (`factorylm/dev`, `factorylm/stg`, `factorylm/prd`). Never commit `.env` files or hardcode credentials/passwords in any script (including one-off `tools/`/`plc/` ops, seed, or migration scripts). `.env.template` holds placeholders only. Rotation tracked: `WEBUI_SECRET_KEY`, `MCPO_API_KEY`. Before every commit: verify `git remote -v` and `git diff --cached` (enforced by `.ast-grep-rules/hardcoded-secret.yml` and `gitleaks protect --staged`).
- **PII sanitization:** `InferenceRouter.sanitize_context()` (`mira-bots/shared/inference/router.py`) masks IPv4 → `[IP]`, MAC → `[MAC]`, Serial numbers → `[SN]`. Default-on (`sanitize=True`) in `InferenceRouter.complete()` and in `rag_worker._call_llm()` Open WebUI fallback across both `str` and multipart `text` blocks. Pass `sanitize=False` only in offline tests verifying the sanitizer itself.
- **Safety keywords:** `SAFETY_KEYWORDS` in `mira-bots/shared/guardrails.py` — 21 phrase-level triggers (arc flash, LOTO, confined space, etc.) matched in `classify_intent()` for immediate STOP escalation. Always add phrases (never single words) to avoid false positives; verify with `pytest tests/ -k "safety"`.
- **Tier limits:** `check_tier_limit(tenant_id)` in `mira-core/mira-ingest/db/neon.py` → `(allowed, reason)`, fail-open on DB errors, wired to HTTP 429 in ingest endpoints.
- **Docker security:** **Never** `privileged: true`, `network_mode: host`, or `:latest`/`:main` tags. **Always** `restart: unless-stopped`, healthcheck, pinned image versions, named networks.
- **API auth:**
  - `mira-mcp` REST (`:8001`): Bearer `MCP_REST_API_KEY`
  - Open WebUI: Bearer `OPENWEBUI_API_KEY`
  - `mira-ingest`: none (`core-net` internal only)
  - `mira-web`: per-tenant JWT (`PLG_JWT_SECRET`)
- **Input validation:** Telegram 20MB PDF limit; Slack MIME allowlist (images + PDF only); all adapters strip `@mention` via `guardrails.strip_mentions()`; ingest resizes images (`MAX_INGEST_PX`) and enforces `asset_tag` path prefix (no traversal). **Never** accept arbitrary file paths, execute user strings as shell, or deserialize untrusted pickle.

---

## 3. Fieldbus Read-Only & OT Boundary

- **Discovery is strictly read-only (`plc/discover.py`, `docs/specs/fieldbus-discovery-spec.md`).** Never write registers, change IP/baud/params, or send commands.
  - **Allowed:** TCP connect-then-close port scan; EtherNet/IP CIP List Identity (UDP 44818); Modbus read function codes only (`FC1`–`FC4`); serial `FC3` reads.
  - **Forbidden:** Modbus writes (`FC5`, `FC6`, `FC15`, `FC16`), any CIP write/`Set_Attribute`/forward-open for control, setting IP/baud/parity/slave address/parameters, control/command words/fault resets/run-stop, BACnet WriteProperty, OPC-UA Write, S7 write.
  - **Serial RS-485 two-master hazard:** Read-only is NOT side-effect-free on RS-485. Two masters on a PLC-mastered serial bus cause CRC collisions that trip drive comm timeouts (e.g. GS10 `P09.03` = 5 s → `CE10` → conveyor fault-stop, verified in `plc/Micro820_v4.1.9_Program.st`). Ethernet scans are side-effect-free; RS-485 sweeps require the bus master offline or sole master and `discover.py` refuses `--serial` without `--serial-bus-idle`.
  - **Scan etiquette:** per-host connect timeout (default 1 s, `--gentle` doubles), capped concurrency (default 64, `--gentle` halves), no aggressive retries, polite serial inter-frame gaps.
- **Customer-shipped surfaces never open fieldbus sockets to the plant.** Customer PLC reads go through Ignition (or future Sparkplug subscriber in `mira-connect`); customer PLC writes do not exist. Never import `pymodbus`, `pycomm3`, `python-snap7`, `opcua`, or any fieldbus client in a customer container or Ignition WebDev/gateway script (`docs/mira-ignition-secure-architecture.md` §8 anti-patterns #1, #4, #6). Any future write capability must be a new, explicitly-gated, two-step-approved tool (§4.2).
- **Sole carve-out — customer-run Drive Commander desktop (ADR-0025):** A local desktop diagnostic app run on the customer's own maintenance laptop MAY open read-only drive connections on authorized plant networks (never MIRA cloud services or MIRA containers):
  - Modbus TCP/RTU: `FC1`–`FC4` only (never `FC5/6/15/16`; honor `--serial-bus-idle` on RS-485).
  - EtherNet/IP: explicitly enumerated read/status/identity-safe services only; forbid parameter/config/output-assembly/control-word writes and any `Set_Attribute*` or control forward-open.
  - When the connector lands, it must be covered by the read-only gate (`mira-bots/tests/test_drive_packs_readonly.py` or equivalent).
- **Bench-only tools:** `plc/live_monitor.py` (GS10 F/R/S/X writes), `plc/live-plc-bridge/bridge.py` (direct Modbus TCP poll from MIRA container), and `plc/deploy_modbus_map.py` (config write) are bench/developer tools only. They must carry the 4-line ASCII `BENCH-ONLY` header, stay out of customer compose files and the Ignition Module, and `docker-compose.fault-detective.yml` must remain clearly marked as a bench harness.

---

## 4. Train Before Deploy

Two surfaces, two jobs — never blur them (`docs/specs/asset-agent-validation-spec.md`):

- **FactoryLM Command Center (`mira-hub`, `app.factorylm.com`)** = onboarding, namespace building, documentation upload, validation, and approval of asset-specific MIRA agents.
- **Ignition / HMI "Ask MIRA" (`mira-pipeline/ignition_chat.py`, Perspective panels, QR deep-links)** = deployment surface that consumes approved intelligence (never the onboarding system; read-only troubleshooting intelligence first, no control writes in beta).

**Hard rule — no HMI/direct-connection deployment without a validated asset agent:**
- Asset `kg_entities` row is `verified`.
- Citable `knowledge_entries` chunks are grounded to its UNS subtree.
- Asset passed validation questions with cited, grounded (`>= 4/5`) answers marked good by a human.
- Explicit admin/technician approval recorded (`asset_agent_status.state = 'approved'`, with `approved_by`; enforced behind `ENFORCE_ASSET_AGENT_GATE` in `ignition_chat.py` once shipped).

**Relationship to the Beta Gate (`docs/plans/2026-06-07-path-to-beta.md`, `tests/beta/beta_ready_upload_retrieval_citation.py`):** Beta gate = minimum proof (stranger uploads one manual and gets one cited answer with no manual fix); Train-before-deploy = general per-asset `draft → … → approved → deployed` lifecycle. Never build deployment-surface shortcuts that bypass validation or route around the upload→retrieval path. Exempt: educational/general questions (no asset) and Command Center training surfaces themselves.

---

## Cross-References

- `docs/environments.md` — dev → staging → prod separation and promotion gates
- `docs/adr/0025-drive-intelligence-packs-and-drive-commander.md` — Drive Commander desktop carve-out
- `docs/mira-ignition-secure-architecture.md` — Ignition security architecture
- `docs/specs/asset-agent-validation-spec.md` — asset-agent lifecycle and deployment gate
- `.agents/rules/02-uns-and-tenant-law.md` — UNS confirmation gate, direct connections, tenant scoping
- `.agents/rules/03-session-and-tdd-protocol.md` — worktree isolation and scoped commits
