# UNS Location Confirmation Gate

> **Amended 2026-12-01 by owner decision (ADR-0040, #5232 comment 7300623685).** The gate governs
> *asset-specific claims and actions*, not whether MIRA helps. MIRA identifies equipment in the
> background; registration, selection or scanning is never a prerequisite for receiving help.

Before MIRA makes an asset-specific claim — live-signal interpretation, reset advice for this machine, this machine's wiring references, its parameter values, its fault-code meanings, its history — or before any equipment-specific or safety-critical action that depends on identity, it MUST resolve and confirm the technician's asset/component context in the customer's asset/UNS namespace.

## Hard Rule
No confirmed namespace context, no asset-specific claim or identity-dependent action. General troubleshooting help is always available, clearly labelled as general (constitution §1.1, §1.4).

## Carve-out: direct machine connections
This gate applies to **chat surfaces** (Slack, Telegram, email, generic web chat) where MIRA does not know which machine the technician is looking at. It does **NOT** apply to **direct machine connections** (Ignition cloud-chat endpoint, Perspective "Ask MIRA" panel, MQTT/Sparkplug B turns, PLC bridge, Hub Command Center displays, QR-scan deep-links). Direct connections are UNS-certified by construction — the connection itself is the gate. See `.claude/rules/direct-connection-uns-certified.md` for the full rule, the list of qualifying surfaces, and the rejection contract for connections that arrive without a UNS identifier.

## What requires confirmation before an asset-specific answer (general help may be given first, labelled):
- "Why is this conveyor stopped?"
- "Is the PLC seeing this sensor?"
- "How many times did I flag it?"
- "Can I reset this fault?"
- "Where is this sensor wired?"
- Any question referencing a specific asset, component, fault, PLC tag, or live signal

## What does NOT require the gate (general/educational):
- "What is MQTT?"
- "What is a proximity switch?"
- "What does PNP mean?"
- "How does a VFD work?"

## Flow:
1. Answer the technician's question with the best help available now, labelled by what it rests on.
2. In the background, resolve a candidate asset/component from context (QR, channel, thread, message text, photo, fault code) and show it as a correctable suggestion.
3. When the next answer would make an asset-specific claim or an identity-dependent safety-critical recommendation, ask for confirmation of the candidate first.
4. After confirmation: bind the session to the asset; answers may now cite its documents, history and signals.

Confirmation upgrades the answer; it never unlocks the right to be helped.
