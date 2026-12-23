# UNS Compliance, Confirmation Gate, Direct Connections & Tenant Scoping Law

Canonical always-on rulebook consolidating `uns-compliance`, `uns-confirmation-gate`, `direct-connection-uns-certified`, and `knowledge-entries-tenant-scoping`.

---

## 1. UNS Compliance (ISA-95 ltree Address Space)

Path builders live in `mira-crawler/ingest/uns.py`; spec: `docs/specs/uns-kg-unification-spec.md`.

1. **Never reinvent path builders.** Build `enterprise.*` paths ONLY via `mira-crawler/ingest/uns.py` (`manufacturer_path`, `model_path`, `fault_code_path`, `manual_path`, `pm_schedule_path`, `parts_list_path`, etc.). Never hand-format `f"enterprise.knowledge_base.{mfr}.{model}"`.
2. **One extraction point per turn.** Resolve vendor, model, fault code, and category exclusively in `mira-bots/shared/uns_resolver.py` onto `state["uns_context"]`. Never call private helpers (`vendor_name_from_text()`, `_looks_like_model_number()`) in engine, workers, or DST code — read `state["uns_context"]["manufacturer"]`.
3. **Slugs via `uns.slug()`.** Lowercase, runs of non-alphanumeric collapsed to `_`; never `.lower().replace(" ", "_")` ad-hoc.
4. **Extract fault codes BEFORE model candidates.** Strip fault patterns (`F0004`, `E001`, `oC`, `A002`) from candidate tokens before running model heuristics so `"powerflex 525 f0004"` does not mis-resolve to `model="f0004"`.
5. **Pure-digit models are valid** when adjacent to a known vendor/family (`"PowerFlex 525"` → `model="525"`). Do not reuse the old "must contain a letter" rule.
6. **Reserved labels are off-limits.** Never use `uns.RESERVED_LABELS` (`site`, `area`, `equipment`, `fault_codes`, etc.) as manufacturer, model, or instance slugs.
7. **Lowercase paths only.** Display names (`"Rockwell Automation"`) live on `UNSContext.manufacturer`; path segments use `uns.slug(...)` (`rockwell_automation`).
8. **Offline mode is the floor.** The resolver must return a useful alias-table result without NeonDB; DB enrichment is additive and degrades cleanly on error.
9. **Confidence is a band, not a score.** Use the bands in `docs/specs/uns-message-resolver-spec.md` §2.4; never invent ad-hoc numeric schemes per call site.

*Exempt:* display labels in UI text and display names inside LLM-facing prompts (paths are for resolver and KB queries).

---

## 2. UNS Location Confirmation Gate (ADR-0040)

> **Amended 2026-12-01 by owner decision (`docs/adr/0040-mira-ai-assistant-universal-technician.md`, #5232 comment 7300623685).** The gate governs *asset-specific claims and actions*, not whether MIRA helps. MIRA identifies equipment in the background; registration, selection, or scanning is never a prerequisite for receiving help.

Before MIRA makes an **asset-specific claim** — live-signal interpretation, reset advice for this machine, this machine's wiring references, its parameter values, its fault-code meanings, its history — or before any equipment-specific or safety-critical action that depends on identity, it MUST resolve and confirm the technician's asset/component context in the customer's asset/UNS namespace.

- **Hard rule:** No confirmed namespace context, no asset-specific claim or identity-dependent action. General troubleshooting help is always available, clearly labelled as general (constitution §1.1, §1.4).
- **Applies to chat surfaces** (Slack, Telegram, email, generic web chat) for asset-specific questions ("Why is this conveyor stopped?", "Is the PLC seeing this sensor?", "How many times did I flag it?", "Can I reset this fault?", "Where is this sensor wired?", or any specific asset/component/fault/PLC tag/live signal).
- **Does NOT apply to** general/educational questions ("What is MQTT?", "What is a proximity switch?", "What does PNP mean?", "How does a VFD work?") or **direct machine connections** (§3 below).
- **Required flow:**
  1. Answer the technician's question with the best help available now, labelled by what it rests on.
  2. In the background, resolve a candidate asset/component from context (QR, channel, thread, message text, photo, fault code) and show it as a correctable suggestion.
  3. When the next answer would make an asset-specific claim or an identity-dependent safety-critical recommendation, ask for confirmation of the candidate first.
  4. After confirmation, bind the session to the asset; answers may now cite its documents, history, and signals.

Confirmation upgrades the answer; it never unlocks the right to be helped.

---

## 3. Direct-Connection UNS Certification

When MIRA is **directly connected to a machine**, the connection itself certifies the UNS path — never ask the technician to re-confirm the asset.

- **Hard rule:** **A direct connection that does not carry a resolvable UNS identity is rejected** (HTTP 400/422 with `{"error":"uns_required"}`). Do NOT downgrade it to a chat-gate confirmation. This is a payload contract for malformed machine integrations, not a refusal to help (ADR-0040).
- **Qualifying direct-connection surfaces (UNS-certified by construction):**
  - Ignition cloud-chat endpoint (`mira-pipeline /api/v1/ignition/chat`) — `asset_context` `{site,area,line,equipment}` resolved via `uns_resolver.resolve_uns_path`
  - Ignition Perspective "Ask MIRA" panel — session view path + bound tag provider
  - MQTT / Sparkplug B turn (`mira-bridge`, `mira-relay`) — Sparkplug B topic namespace `spBv1.0/<group>/<edge>/<device>`
  - PLC bridge / Modbus poller (`plc/`, `mira-live-plc-bridge`) — bridge config bound to a cell
  - Hub Command Center display (live HMI subtree) — the subtree the operator is viewing
  - QR-scan deep-link (`qr-onboarding` skill) — asset/component encoded in the QR
  - Component-template card / asset detail page — `equipment_entity_id` FK → `uns_path`
- **NOT direct connections (chat gate applies):** Slack, Telegram, email, unbound web chat on `factorylm.com`, or free-text asset mentions in chat ("the GS10 is faulted").
- **Adapter & engine contract:**
  1. Every direct-connection turn must carry a resolved UNS path string, a resolvable `{site, area, line, equipment, component?}` object, or an `equipment_entity_id` FK with a `uns_path`; otherwise reject with 400/422 `{"error":"uns_required"}`.
  2. Populate `state["uns_context"]` with `source="direct_connection"` and `confidence="certified"`.
  3. In `mira-bots/shared/engine.py`, branch on `state["uns_context"]["source"]`: `"chat_resolver"` / `"technician_hint"` use the chat gate; `"direct_connection"` satisfies the gate on arrival (same trust level as confirmed step 7) and skips confirmation prompts. Log the certifying surface (`ignition_chat`, `sparkplug`, `plc_bridge`, `perspective_view`, `hub_display`, `qr_onboarding`).
  4. Still ground every claim (citations, fault codes, manuals, WO history) — UNS certification covers *where*, not *what's wrong*.
  5. Explicit `cross_asset` survey queries from a gateway are handled as multi-asset surveys, not single-asset diagnoses.
- **Audit (`mira-run-hallucination-audit`) must flag:** accepting a direct-connection turn without a UNS identifier, downgrading a missing identifier to chat confirmation, emitting a confirmation question when `source == "direct_connection"`, or adding a direct-connection surface without setting `source="direct_connection"`.

---

## 4. `knowledge_entries` Tenant Scoping (The Hybrid Law)

`knowledge_entries` is a **HYBRID corpus** holding both shared OEM rows and private per-tenant uploads. Getting this wrong causes either a **cross-tenant leak** (#1833) or a **disappeared OEM corpus** (#1761).

> **Production schema reality (verified 2026-06-09 via `db-inspect`, `docs/xprize/2026-06-09-1841-schema-drift-resolution.md`):** `knowledge_entries.tenant_id` is type **`uuid`** (there is no `'mike'` text slug in prod). All OEM corpus rows are UUID-owned by a single system tenant and kept public via `is_private = false`. You **cannot** distinguish OEM rows from per-tenant uploads by `tenant_id` format — the discriminator is **`is_private`** (+ system-tenant ownership).

- **Read law:**
  - **Per-tenant read surfaces** ("my documents", asset chat `/api/assets/[id]/chat`, quickstart `/api/quickstart/ask`, `manual-rag.ts::runBm25Query`, `/api/documents`) MUST filter:
    ```sql
    WHERE (is_private = false OR tenant_id = $caller)
    ```
    Run on the **raw owner pool (BYPASSRLS)**, NOT `withTenantContext` — migration `003`/`011` RLS enforces `tenant_id = app.tenant_id` alone and silently hides `is_private = false` OEM rows. `$caller` is `ctx.tenantId` (UUID from `sessionOr401`/`sessionOrDemo`). Keep explicit `cmms_equipment.tenant_id = $caller` IDOR guards on pure-tenant joins.
  - **Aggregate OEM-corpus surfaces** (`/api/knowledge`, `/api/knowledge/*`, `/api/usage` KB count, `/api/library/*` rollups) stay universal (or `is_private = false` for counts); never surface per-tenant upload content and never add `tenant_id = $caller` alone.
  - **Pure-tenant tables** (`kg_entities`, `kg_relationships`, `cmms_*`) are NOT hybrid — always scope with `withTenantContext` + `tenant_id = $caller`.
- **Write law:**
  - **Every per-tenant/customer upload MUST set `is_private = true`** and tag the owning tenant's UUID (column default is `false`, so omitting it leaks — CI-enforced by Contract 13 in `tests/test_architecture.py` and `tools/qa/security/check_knowledge_entries_filters.py`).
  - **Shared OEM ingest** (curated crawls, seeds) sets `is_private = false`. Never make a row more visible than its source; when in doubt for a customer document, `is_private = true`.
  - Migration 045 backfill was dropped (Option A, 2026-06-09): do not privatize rows by `tenant_id ~ uuid-regex`.
- **Allowlist discriminator maintenance (`tools/qa/security/knowledge_entries_read_allowlist.yml`):** Every `TENANT-ONLY` or `UNFILTERED` approval must carry `query_sha256` from source path + whitespace-normalized `_extract_query_context` output. Missing/mismatched hashes fail closed; `query_snippet` is review evidence only; `--backfill-hashes` never overwrites existing approvals; never silently refresh hashes if extraction rules change.
- **Reviewer must catch:** unfiltered per-tenant reads (leak), `tenant_id = $caller`-only reads on hybrid surfaces (hides OEM corpus), hybrid reads under `withTenantContext` (RLS drops OEM rows), customer uploads omitting `is_private = true`, or `cmms_equipment` ID lookups without `tenant_id = $caller` (IDOR).

---

## Cross-References

- `docs/adr/0040-mira-ai-assistant-universal-technician.md` — authoritative product vision (I1–I7)
- `docs/specs/uns-kg-unification-spec.md` + `docs/specs/uns-message-resolver-spec.md`
- `mira-hub/src/app/api/documents/route.ts` — reference hybrid-read implementation
- `tools/qa/security/check_knowledge_entries_filters.py` — CI read-filter guard
- `.agents/rules/08-data-migrations-and-ingest.md` — OEM crawler trust and migration tenant-type rules
