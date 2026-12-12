---
name: mira-uns-architecture
description: |
  L1 domain skill for everything UNS in MIRA — path construction via mira-crawler/ingest/uns.py, message resolution via mira-bots/shared/uns_resolver.py, the non-negotiable location-confirmation gate in mira-bots/shared/engine.py, kg_entities.uns_path, and MQTT/Sparkplug B topic mapping. Triggers on any task touching a UNS path string, the resolver, the gate, ltree storage, or the namespace structure. Subsumes and extends the older uns-location-gate-designer skill — this one owns the architecture, not just the gate.
version: 0.1.0
status: draft
last-updated: 2026-05-19
owner-paths:
  - mira-crawler/ingest/uns.py
  - mira-bots/shared/uns_resolver.py
  - mira-bots/shared/engine.py
  - .claude/rules/uns-compliance.md
  - docs/specs/uns-kg-unification-spec.md
  - docs/specs/uns-message-resolver-spec.md
  - docs/specs/maintenance-namespace-builder-spec.md
  - docs/migrations/004_kg_entities.sql
related-skills:
  - mira-platform
  - mira-industrial-safety
  - component-profile-builder
  - knowledge-graph-proposer
---

# mira-uns-architecture

> **Status:** Draft (Phase 6 of the Fuuz-adaptation initiative). Subsumes the role of `uns-location-gate-designer/`. Until the alias is wired (Phase B of the roadmap), both may coexist; this one is the broader target.

## 1. When to invoke

Invoke for any task that:

- Changes a UNS path string in code, tests, or docs.
- Touches `mira-crawler/ingest/uns.py` (the path builders).
- Touches `mira-bots/shared/uns_resolver.py` (message → UNS resolution).
- Touches `mira-bots/shared/engine.py` in the location-gate region (`_UNS_GATE_ENABLED`, `_GATED_INTENTS`, the `pending_uns_confirm` context flag).
- Reasons about `kg_entities.uns_path` storage, ltree queries, or namespace migrations.
- Designs or modifies the technician confirmation message that follows resolution.
- Maps MQTT topics or Sparkplug B namespaces into MIRA's UNS.
- Adds a new front door that needs to invoke the gate.

### Do NOT trigger as the primary skill for

- Pure component-template design (per-instance/per-model, profile schema) → use `component-profile-builder`. (UNS is the address; the profile is the contents.)
- KG relationship rules (proposed/verified, evidence/confidence) → use `knowledge-graph-proposer`.
- Slack message styling apart from the gate confirmation message → use `slack-technician-ux-writer`.

## 2. What this skill grounds in

| File | What it covers |
|---|---|
| `mira-crawler/ingest/uns.py` | Path builders: `slug()`, `manufacturer_path()`, `family_path()`, `model_path()`, `manual_path()`, `fault_code_path()`, `pm_schedule_path()`, `parts_list_path()`, `community_class_path()`, `site_path()`. `RESERVED_LABELS` set. `is_valid_path()`, `is_valid_label()`. |
| `mira-bots/shared/uns_resolver.py` | `UNSContext` + `UNSResolution` dataclasses. `resolve_uns_path()`, `resolve_uns_path_multi()`. Extractors: `_extract_fault_codes()`, `_match_vendor()`, `_is_model_candidate()`, `_find_model_near_vendor()`. Confidence assignment via `_confidence()`. DB enrichment via `_enrich_from_db()`. |
| `mira-bots/shared/engine.py` (gate region) | `_UNS_GATE_ENABLED` / `_GATED_INTENTS` decide which intents are gated; `pending_uns_confirm` holds the turn until the technician answers. After `MIRA_UNS_GATE_MAX_ATTEMPTS` (default 2) unresolved firings the engine falls back to symptom-first. Confirmation payload construction. `_clear_diagnostic_carryover` on asset change. |
| `.claude/rules/uns-compliance.md` | 9 numbered rules: never reinvent builders, one extraction point per turn, slugs from `uns.slug()`, fault-codes-before-model, pure-digit models valid, reserved labels off-limits, lowercase only, offline mode is the floor, confidence is a band. |
| `docs/specs/uns-kg-unification-spec.md` | UNS schema authority. |
| `docs/specs/uns-message-resolver-spec.md` | Resolver Stage-1 spec (shipped). Confidence bands defined in §2.4. |
| `docs/specs/maintenance-namespace-builder-spec.md` | The product surface — UNS gate, AI proposals, readiness levels. |
| `docs/migrations/004_kg_entities.sql` | `kg_entities.uns_path` column shape. |

## 3. The non-negotiable rule

**On chat surfaces (Slack, Telegram, email, generic web chat), MIRA must not begin asset-specific troubleshooting until it has resolved the technician's work context inside the UNS AND the technician has confirmed.**

- **Direct connections** (Ignition cloud-chat, Perspective "Ask MIRA", MQTT/Sparkplug, PLC bridge, Hub display, QR scan) are certified by the connection itself and skip the confirmation. An asset-specific turn with no resolvable UNS identity is rejected with `{"error":"uns_required"}`, never downgraded to a chat confirmation (`.claude/rules/direct-connection-uns-certified.md`).
- **General or educational questions** ("what is a VFD?") need no gate.
- **`cross_asset` turns** are handled as surveys, not single-asset diagnosis.

A code path that emits an **asset-specific** claim (value, fault meaning, wiring, reset step for a named machine) before the gate is a **bug**. Safe, labelled general help before the gate is required (ADR-0040 I2), and so is answering an answerable maintenance question rather than replying with a confirmation question alone. `/mira-run-hallucination-audit` checks both directions.

## 4. Constraints

### 4.1 Path construction

- **UNS-001** `[FATAL]` Paths under `enterprise.*` are built ONLY by the functions in `mira-crawler/ingest/uns.py`. Never hand-format `f"enterprise.knowledge_base.{mfr}.{model}"` anywhere in the codebase.
- **UNS-002** `[FATAL]` Slugs are produced by `uns.slug()` — lowercase, runs of non-alphanumeric collapsed to `_`. Never `.lower().replace(" ", "_")` ad-hoc.
- **UNS-003** `[FATAL]` UNS paths are lowercase. Display names (e.g., `"Rockwell Automation"`) live on `UNSContext.manufacturer`; the path segment is `uns.slug("Rockwell Automation")` → `rockwell_automation`.
- **UNS-004** `[FATAL]` Reserved labels in `uns.RESERVED_LABELS` (e.g., `site`, `area`, `equipment`, `fault_codes`) must never be used as manufacturer / model / instance slugs.
- **UNS-005** `[WARNING]` Pure-digit models are valid when adjacent to a known vendor/family. `"PowerFlex 525"` → `model="525"`. The old "must contain a letter" rule in `_looks_like_model_number` is wrong for this case — do not reintroduce.

### 4.2 Message resolution

- **UNS-010** `[FATAL]` One extraction point per turn. Vendor, model, fault code, and category are resolved in `mira-bots/shared/uns_resolver.py` and stored on `state["uns_context"]`. Never call `vendor_name_from_text()` or `_looks_like_model_number()` directly in engine, workers, or DST code — they are private to the resolver.
- **UNS-011** `[FATAL]` Fault codes are extracted BEFORE model candidates. Fault patterns (`F0004`, `E001`, `oC`, `A002`) must be stripped from the model-candidate token list before the model heuristic runs. Otherwise `"powerflex 525 f0004"` mis-resolves to `model="f0004"` (the historical bug).
- **UNS-012** `[WARNING]` Report confidence as a band (`high` / `medium` / `low`). The resolver's `_confidence()` computes a float internally; derive the band from it using `docs/specs/uns-message-resolver-spec.md` §2.4. Don't invent a new scheme per call site.
- **UNS-013** `[WARNING]` Offline mode is the floor. The resolver must produce a useful result without NeonDB. DB enrichment via `_enrich_from_db()` is additive; any DB error falls back to the alias-table-only result.

### 4.3 The location gate

- **UNS-020** `[FATAL]` On a chat surface, an **asset-specific** claim or identity-dependent action (a value, fault meaning, wiring, reset step or procedure for the installed machine) cannot be emitted without passing through the gate. Safe, labelled general guidance before confirmation is required, not blocked (ADR-0040 I2, §3). New chat front doors (Teams, email, voice, web chat) must invoke the gate; they cannot bypass to direct LLM completion. New direct-connection surfaces instead carry a UNS identifier on every turn and reject a turn without one (§3).
- **UNS-021** `[FATAL]` Never auto-confirm context based on a thumbs-up emoji reaction or a single-character reply. Require text confirmation or an explicit button click.
- **UNS-022** `[FATAL]` Never default to "common asset", "Line 1", or any other guess. When no UNS match exists, ask for context; do not fabricate.
- **UNS-023** `[WARNING]` When confidence is `low` (only message-text hint, no UNS match), ask the technician for context rather than presenting a candidate.
- **UNS-024** `[WARNING]` Confidence `high` requires a UNS match plus at least one corroborating evidence source (work-order history, PLC tag match, prior session, technician hint).
- **UNS-025** `[WARNING]` When the technician changes asset mid-thread, reset the gate via `_clear_diagnostic_carryover` — do not carry context across asset changes.

### 4.4 KG / persistence

- **UNS-030** `[FATAL]` Every asset row in `kg_entities` has `uns_path` set, or an `equipment_entity_id` FK. No free-form manufacturer/model string pairs.
- **UNS-031** `[BLOCKING]` UNS-related migrations go through `apply-migrations.yml` (`dry-run` then `apply`) in the dev → staging → prod order. Hub `mira-hub/db/migrations/` is authoritative for proposals/wizard/readiness columns; engine `docs/migrations/` keeps `kg_entities`/`kg_relationships` only (ADR-0013).

### 4.5 MQTT / Sparkplug B

- **UNS-040** `[WARNING]` MQTT topic mapping to MIRA's UNS must respect ISA-95 hierarchy and translate via `mira-relay` / `mira-crawler/ingest/uns.py` builders — not via free-form `topic.replace("/", ".")` shortcuts.
- **UNS-041** `[STYLE]` Sparkplug B `spBv1.0/group_id/MESSAGE_TYPE/edge_node_id/device_id` topic segments translate to ISA-95 levels by convention; document the mapping in code comments at each translation site.

## 5. Workflow — the gate, in detail

When implementing or reviewing the gate, walk these steps in order:

1. **Receive technician message** at the front-door adapter (Slack: `mira-bots/slack/bot.py`).
2. **Reply at once with safe, labelled general guidance** (ADR-0040 I2): what the symptom usually means and safe, non-intrusive first checks, nothing specific to the installed machine. This reply never waits for the steps below: it goes out the same way when the lookup is slow, fails, or finds nothing.
3. **Extract candidates** — asset, line, area, machine, component, symptom, fault_code — from message text + thread context + user profile. All extraction lives in `uns_resolver.py`; do not duplicate.
4. **Search the UNS** via `uns_resolver.resolve_uns_path()`. For multi-candidate use `resolve_uns_path_multi()`.
5. **Identify candidates** — top K (default 3) `(site, area, line, asset, component, fault, evidence)` tuples.
6. **Gather evidence** for the top candidate: message hint, work-order history hit, PLC tag match, manual reference, prior session context, technician profile hint.
7. **Add the confirmation** — in the first reply when it is ready, otherwise as a follow-up: with a candidate, the structured payload (site / area / line / machine / asset / component / fault / evidence list / confidence band / confirm-buttons); with zero candidates, a targeted question for asset, line or component.
8. **Wait** for confirmation, correction, or "different asset" before any asset-specific claim or identity-dependent action. Implement timeout + re-prompt cycle. General help keeps flowing meanwhile.
9. **Only after confirmation** clear `pending_uns_confirm` and give asset-specific claims and steps.

### Confirmation message shape

```
I think you are working on:

Site:       <site>
Area:       <area>
Line:       <line>
Asset:      <asset>
Component:  <component>
Fault/Symptom: <fault or symptom>

Evidence:
• <hint 1>
• <hint 2>
• <hint 3>

Confidence: <high|medium|low>

General guidance meanwhile (not specific to this machine): <what the symptom usually means and safe first checks>.

Confirm this is the asset and I'll give you the steps for it.
[ ✅ Yes ]   [ ✏️ Different asset ]   [ ❌ Wrong, let me clarify ]
```

Slack rendering uses block-kit; the engine returns a structured payload that the adapter renders. See `slack-technician-ux-writer` for the message style.

## 6. Edge cases

- **No UNS match at all** → don't fabricate. Give the labelled general guidance (step 2) and ask for asset/line/component (UNS-022, UNS-023).
- **Multiple equally-likely candidates** → present top 2 side-by-side and ask the technician to pick.
- **Technician corrects the candidate** → record the correction as evidence for future inference; begin troubleshooting with the corrected context.
- **Technician changes asset mid-thread** → reset the gate (UNS-025).
- **Quick repeat fault on same asset** → prior-session context is evidence, but still confirm.
- **Imperative language ("just tell me how to fix the conveyor")** → give safe, labelled general guidance now and still gate the asset-specific steps. The gate is cheap; an unconfirmed machine-specific claim is expensive.

## 7. Anti-patterns (these are bugs)

- Returning an asset-specific claim or identity-dependent step on the first message without confirmation (UNS-020).
- Replying to an answerable maintenance question with a confirmation question alone (ADR-0040 I2).
- Defaulting to a guess (UNS-022).
- Marking confidence `high` without a UNS match (UNS-024).
- Skipping the gate for asset-specific steps when the technician uses imperative language.
- Auto-verifying the candidate after a thumbs-up reaction (UNS-021).
- Hand-formatting `f"enterprise.knowledge_base.{mfr}.{model}"` (UNS-001).
- Lowercase ad-hoc via `.lower().replace(" ", "_")` (UNS-002).

## 8. Common errors (error message → cause → fix)

| Error / symptom | Likely cause | Fix |
|---|---|---|
| Resolver returns `model="f0004"` for "powerflex 525 f0004" | Fault code not stripped from model candidates | Verify `_extract_fault_codes()` runs before `_find_model_near_vendor()` (UNS-011) |
| UNS path has mixed case | Slug not via `uns.slug()` | Replace ad-hoc lowercasing with `uns.slug()` (UNS-002, UNS-003) |
| Engine emits an asset-specific claim or step on the first message | FSM transition allowed pre-gate | Audit `mira-bots/shared/engine.py`; keep the `pending_uns_confirm` gate on asset-specific content while still serving labelled general guidance (UNS-020; the Python engine's confirmation-only first reply is interim, #6284) |
| `kg_entities` rows missing `uns_path` | New writer skipped the resolver | Add `uns_path` population at the writer or migrate with backfill (UNS-030) |
| MQTT topic ingestion produces invalid ltree | Free-form replace shortcut | Route through `uns.py` builders (UNS-040) |
| Context persists after technician switches asset | `_clear_diagnostic_carryover` not called | Wire it on asset-change detection (UNS-025) |

## 9. Output checklist

Before declaring a UNS-touching change complete, verify all of:

- [ ] All UNS paths built via `mira-crawler/ingest/uns.py` functions.
- [ ] All slugs via `uns.slug()`.
- [ ] All paths lowercase.
- [ ] No reserved labels used as manufacturer/model/instance slugs.
- [ ] Fault codes extracted before model candidates.
- [ ] Resolver extraction happens once per turn; downstream consumers read `state["uns_context"]`.
- [ ] Confidence reported to the technician in bands (derived from the resolver's float).
- [ ] Offline mode produces a useful result (DB optional).
- [ ] On chat surfaces, asset-specific claims and identity-dependent steps cannot be emitted without passing the gate, and answerable questions still get safe, labelled general guidance; direct connections reject turns without a UNS identifier.
- [ ] The confirmation message contains site / area / line / machine / asset / component / fault + evidence + confidence + buttons.
- [ ] Auto-confirmation on emoji reactions blocked.
- [ ] `_clear_diagnostic_carryover` wired on asset-change.
- [ ] Golden cases added/updated in `tests/golden_*.csv` for each edge case touched.
- [ ] `/mira-run-hallucination-audit` run and passing.

## 10. References

Path grammar and builders: `mira-crawler/ingest/uns.py`. Resolver: `mira-bots/shared/uns_resolver.py`. Gate rules: `.claude/rules/uns-confirmation-gate.md` and `.claude/rules/direct-connection-uns-certified.md`.

## 11. Cross-references

- `mira-platform/SKILL.md` — doctrine, environment boundaries.
- `mira-industrial-safety/SKILL.md` — safety reroute supersedes the gate for safety-keyword messages.
- `component-profile-builder/SKILL.md` — what sits at a UNS address.
- `knowledge-graph-proposer/SKILL.md` — KG relationships keyed off UNS paths.
- `slack-technician-ux-writer/SKILL.md` — Slack message style outside the gate.
