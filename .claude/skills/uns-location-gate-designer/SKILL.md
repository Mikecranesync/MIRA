---
name: uns-location-gate-designer
description: Use when designing, modifying, or reviewing the technician flow where MIRA must locate and confirm the asset/component/fault context before asset-specific claims (general help flows first, ADR-0040). Enforces the confirmation gate for asset-specific claims. Triggers on edits to `mira-bots/slack/bot.py`, `mira-bots/shared/engine.py`, the FSM, or any new front door.
---

# UNS Location-Gate Designer

## The non-negotiable rule

**Amended 2026-12-01 (ADR-0040, decision 2).** MIRA helps immediately with labelled general guidance and identifies equipment in the background. **MIRA must not make an asset-specific claim, or recommend an identity-dependent safety-critical action, until it has resolved the technician's work context inside the Unified Namespace or asset namespace AND the technician has confirmed.**

This gate is for **chat surfaces** (Slack, Telegram, email, web chat). **Direct machine connections** (Ignition, Perspective, MQTT/Sparkplug, PLC bridge, Hub display, QR deep-link) are certified by the connection: a turn that carries a resolvable UNS identity skips the confirmation and goes straight to grounded diagnosis, and an asset-specific turn without one is **rejected** (`{"error":"uns_required"}`), never answered with a chat confirmation (`.claude/rules/direct-connection-uns-certified.md`). General or educational questions need no gate on any surface, and turns flagged `cross_asset` are handled as surveys, not single-asset diagnosis.

A code path that emits asset-specific claims before the gate is a **bug**; so is one that withholds general help until the gate passes. The audit command `/mira-run-hallucination-audit` exists to find these.

## Required flow (8 steps)

1. **Receive technician message** at the Slack adapter (`mira-bots/slack/bot.py`).
2. **Reply at once with safe, labelled general guidance.** The first useful help is sent before, and independent of, the lookup below: it does not wait for the resolver, for a match, or for confirmation (ADR-0040 I2). A slow, pending or empty lookup never delays or replaces it.
3. **Extract candidates** — asset, line, area, machine, component, symptom, fault_code — from message text + thread context + user profile.
4. **Search the UNS / asset namespace** in the background via `uns_resolver.resolve_uns_path()` per `docs/specs/uns-message-resolver-spec.md`. Backed by `kg_entities` (NeonDB) and `mira-crawler/ingest/uns.py` builders.
5. **Identify candidate contexts and gather evidence** — top K (default 3) ranked tuples of `(site, area, line, asset, component, fault, evidence)`; for the top candidate attach message hint, work-order history hit, PLC tag match, manual reference, prior session context, technician hint.
6. **When the lookup returns, send the candidate card** (see template below) — or, with no match, one targeted question for the asset/line/component. This adds to the help already sent; it never replaces it.
7. **Wait** for confirmation, correction, or "different asset". Implement a timeout + re-prompt cycle. General help keeps flowing while you wait.
8. **Only after confirmation, make asset-specific claims.** In `mira-bots/shared/engine.py` the turn is held by the `pending_uns_confirm` context flag until the technician answers; only gated intents (`_GATED_INTENTS`) are held. (The engine does not yet send step 2 first on every chat surface — aligning it is tracked work, not a pattern to copy.)

## Confirmation message template

```
I think you are working on:

Site:       Stardust Racers / Garage Factory
Area:       Conveyor Lab
Line:       Line 5
Asset:      Conveyor Section B16
Component:  Occupancy Sensor B16.2 (Banner Q4X)
Fault/Symptom: 1.SOC B16.2 OCCUPIED TOO LONG

Evidence:
• Your message mentioned "B16.2"
• PLC fault code matches 1.SOC_B16_2
• Work-order history shows 14 repeats in 6 months

Confidence: high

General guidance meanwhile (not specific to this machine): an "occupied too long" fault usually means the
sensor is blocked, dirty or misaligned; look for product or debris in the beam.

Confirm this is correct and I'll give you the steps for this sensor.
[ ✅ Yes ]   [ ✏️ Different asset ]   [ ❌ Wrong, let me clarify ]
```

Slack rendering uses block-kit; the engine returns a structured payload that the adapter renders.

## Confidence buckets

- **high** — UNS match + at least one other corroborating evidence (work-order, tag, prior session).
- **medium** — UNS match alone, or multiple weak hints.
- **low** — only message-text hint, no UNS match. In this case, **ask** rather than show a candidate.

## Edge cases to handle

- **No UNS match at all** → don't fabricate an asset. The general help from step 2 stands; add one targeted question for asset/line/component context.
- **Multiple equally-likely candidates** → present top 2 side-by-side and ask the technician to pick.
- **Technician corrects the candidate** → record the correction as evidence for future inference, then begin troubleshooting with the corrected context.
- **Technician changes asset mid-thread** → reset the gate, don't carry context across asset changes (`_clear_diagnostic_carryover` per memory).
- **Quick repeat fault on same asset** → use prior-session context as evidence, but **still confirm**. The gate is cheap.

## Anti-patterns (these are bugs)

- Making an asset-specific claim (value, fault meaning, reset step, wiring for a named machine) on the first message without confirmation. (Labelled general help on the first message is required behaviour — ADR-0040.)
- Replying with only a confirmation question when the maintenance question could have been answered generally.
- Defaulting to "common asset" or "Line 1" or any other guess.
- Marking confidence high without a UNS match.
- Skipping the gate when the technician uses imperative language ("just tell me how to fix the conveyor").
- Auto-verifying the candidate after a thumbs-up emoji reaction (require text confirm or explicit button click).

## What to do when invoked

1. Locate the gate enforcement code (`mira-bots/shared/engine.py`: `_UNS_GATE_ENABLED`, `_GATED_INTENTS`, `pending_uns_confirm`).
2. Verify each of the 8 steps is implemented.
3. Verify the confirmation message contains all required fields.
4. Verify the FSM cannot reach the troubleshooting state without passing through the gate.
5. If gaps exist, propose minimal patches with file:line.
6. Add or update golden cases in `tests/golden_factorylm.csv` covering each edge case above.

## Cross-references

- `mira-bots/slack/bot.py` — Slack entry point
- `mira-bots/shared/engine.py` — FSM + Supervisor
- `mira-bots/shared/guardrails.py` — safety keyword + escalation
- `docs/specs/uns-message-resolver-spec.md` — resolver authority
- `docs/specs/uns-kg-unification-spec.md` — UNS schema
- `.claude/mcp/mira-uns-mcp-spec.md` — proposed MCP server for UNS lookup
- `.claude/skills/slack-technician-ux-writer/SKILL.md` — message style
