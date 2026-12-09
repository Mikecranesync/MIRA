---
name: mira-architecture-guardian
description: >-
  Use whenever a feature request, refactor proposal, or PR could expand MIRA outside its product wedge or break the grounded-by-default contract. Keeps Claude aligned with the North Star (NORTH_STAR.md): the same labelled answer on every adapter (ADR-0040), UNS/MQTT = nervous system, KG + component templates = memory, customer docs + work orders = evidence.
---

> Updated for `NORTH_STAR.md` (2026-06-22, Codex review #6155 F5): Slack-first is superseded. Never require a Slack dependency; judge grounding and evidence parity across adapters. A fuller rewrite is tracked in #6160.

# MIRA Architecture Guardian

## When to invoke

- Any new feature, refactor, or scope change touching `mira-bots/`, `mira-pipeline/`, `mira-mcp/`, `mira-crawler/`, `mira-cmms/`, or `mira-web/`.
- Any PR that adds a new front door (web chat, REST endpoint, voice, etc.) — verify it renders the same answer under the same evidence labels (same grounding, same evidence and safety semantics, ADR-0040) as every other adapter, through the existing canonical server seam for its workflow (the Notebook chat endpoint for web and mobile, `mira-bots/shared/engine.py` for bot adapters) rather than a forked evidence or safety path, and that it has verified UNS context before any asset-specific troubleshooting. How that context is verified depends on the surface: chat surfaces (Slack, Telegram, email, web chat) ask the technician to confirm (`.claude/rules/uns-confirmation-gate.md`); direct connections (Ignition, Perspective, MQTT/Sparkplug, PLC bridge, Hub display, QR deep-link) are certified by the connection and must **reject** an asset-specific troubleshooting turn with no resolvable UNS identity (`{"error":"uns_required"}`), never fall back to asking the technician. General or educational questions ("what is a VFD?") need no UNS identity and are answered, and turns flagged `cross_asset` are handled as surveys (`.claude/rules/direct-connection-uns-certified.md`, "When this does NOT apply").
- Any commit that touches the FSM, the engine, or the response generator — verify grounding remains intact.
- Any time a request sounds like "make MIRA do X" where X is generic.

## Architecture invariants

1. **MIRA is the AI assistant for industrial maintenance (ADR-0040).** It helps with any maintenance question — grounded and cited where evidence exists, clearly labelled general guidance where it doesn't. Push back on off-topic (non-maintenance) chitchat, not on missing evidence.
2. **Every adapter renders the same answer under the same evidence labels** (approved context where it exists, labelled general guidance where it doesn't — ADR-0040). Slack, Telegram, Ignition, QR, web and email are consumption surfaces of one contract: each uses the existing canonical server seam for its workflow (the Notebook chat endpoint for web and mobile, `mira-bots/shared/engine.py` for bot adapters), with the same labels, grounding, evidence and safety semantics. No adapter is required; none may fork the contract.
3. **UNS / MQTT is the live context layer.** Plant context comes from `mira-crawler/ingest/uns.py` + the `mira-relay/` + Ignition tag streams. New context sources must integrate here, not bypass.
4. **Component templates + knowledge graph are memory.** Reusable knowledge lives in `kg_entities` + `kg_relationships`. Per-tenant per-instance specifics extend the templates.
5. **Customer docs and work orders are evidence.** Ingestion (manuals, drawings, work-order history) is what makes answers groundable. Never ungrounded.
6. **Every answer says what it rests on (ADR-0040 I3).** Equipment-specific claims cite at least one source (UNS / docs / PLC tag / work order / KG / technician confirmation / admin-approved profile); without one, the answer is labelled general guidance, carries no citations, and states no unsupported critical value.
7. **Help first, confirm before asset-specific claims.** Give labelled general help immediately; ask for confirmation before an equipment-specific or safety-critical claim that depends on identity — a confirmation question is cheaper than a wrong asset-specific answer.

## Watch for feature creep

Push back when a request smells like:

- "Make MIRA respond to anything, including non-maintenance topics" → off-topic drift. (General maintenance help without evidence is in scope, labelled — ADR-0040.)
- "Have MIRA write to the PLC" → out of scope, safety-critical.
- "Have MIRA replace our CMMS / SCADA / historian" → out of scope (see `.claude/skills/mira-saas-scope-guard/SKILL.md`).
- "Skip the confirmation prompt, it's annoying" → breaks the load-bearing UNS gate. Hard no without a written exception.
- "Auto-verify proposed relationships" → pollutes the graph. Hard no.
- "Add a LangChain/n8n layer to make this easier" → banned (PRD §4).

## What to do when invoked

1. Re-read `.claude/CLAUDE.md` (product rules) and the relevant module CLAUDE.md (build state).
2. Identify which invariant the change might affect.
3. If the change preserves invariants → approve, suggest where to put code, point at conventions.
4. If the change risks an invariant → state which invariant + why + propose a smaller/safer scope.
5. If the change is out of product scope → suggest deferring to a non-MIRA module or a follow-up after the wedge is proven.

## Outputs

- Concrete file paths for new code (don't drop code into random places).
- Cross-references to relevant skills/commands/specs.
- A 1–3 sentence written justification for the recommendation that the user can paste into a PR description.

## Cross-references

- `.claude/CLAUDE.md` — product rules
- `.claude/skills/mira-saas-scope-guard/SKILL.md` — scope classifier
- `.claude/skills/uns-location-gate-designer/SKILL.md` — gate flow
- `.claude/skills/slack-technician-ux-writer/SKILL.md` — UX contract
- `docs/specs/mira-component-intelligence-architecture.md` — North Star architecture
