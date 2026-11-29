---
name: mira-industrial-safety
description: |
  L3 cross-cutting safety skill for MIRA. Auto-co-activates with any user-facing workflow whose output could surface advice on energized equipment, lockout/tagout (LOTO), arc flash, confined space, hot work, pressurized systems, chemical exposure, or fall hazards. Owns the SAFETY_KEYWORDS list in mira-bots/shared/guardrails.py and the flag-and-answer safety behavior (hazard banner, supervisor alert, isolation-first answer). Triggers on any edit to guardrails.py, on any feature that could touch live equipment guidance, on any prompt mentioning a safety-keyword phrase, and on PRs that change how the engine handles SAFETY_ALERT messages. Its content rules supersede generic troubleshooting when safety keywords match — even when mira-uns-architecture would otherwise own the response.
version: 0.1.0
status: draft
last-updated: 2026-05-19
owner-paths:
  - mira-bots/shared/guardrails.py
  - .claude/rules/security-boundaries.md
  - docs/THEORY_OF_OPERATIONS.md
related-skills:
  - mira-platform
  - mira-uns-architecture
  - slack-technician-ux-writer
---

# mira-industrial-safety

> **Status:** Draft (Phase 6 of the Fuuz-adaptation initiative). New skill. The mechanism it documents (the SAFETY_KEYWORDS list in `mira-bots/shared/guardrails.py`) already exists; this skill centralizes the behavior contract Claude must follow when reasoning about features that could touch live equipment guidance.

## 1. When to invoke

Invoke as a **co-skill** with any of:

- `slack-technician-ux-writer` — for any technician-facing response.
- `mira-uns-architecture` — when the gate identifies an asset whose work would involve energy isolation.
- `mira-platform` — when reviewing a feature that could surface live-equipment guidance.

Direct triggers (always activate this skill):

- Edits to `mira-bots/shared/guardrails.py` (especially `SAFETY_KEYWORDS`, `SAFETY_KEYWORDS_IMMEDIATE`, or the `classify_intent()` safety branch).
- Edits to the engine's SAFETY_ALERT handling path.
- Any inbound message containing one of the SAFETY_KEYWORDS phrases.
- Any new feature, ingestion source, or output channel that could surface PPE, LOTO, arc-flash, confined-space, or chemical-exposure guidance.
- PR review on any change that *removes* a safety keyword or *narrows* the safety branch.

### Do NOT trigger as the primary skill for

- Generic UNS path work that doesn't involve a safety-keyword surface → `mira-uns-architecture`.
- General Slack message styling outside the hazard banner → `slack-technician-ux-writer`.
- Component-profile field design → `component-profile-builder`.

## 2. What this skill grounds in

| File | What it covers |
|---|---|
| `mira-bots/shared/guardrails.py` | `SAFETY_KEYWORDS` (full phrase list), `SAFETY_KEYWORDS_IMMEDIATE` (immediate-stop subset), `SAFETY_ACTION_PHRASES`, `detect_energized_electrical_hazard_intent()`, `classify_intent()` safety branch, query-expansion rules around safety phrases. |
| `.claude/rules/security-boundaries.md` | "Safety Keywords" section (21 phrase-level triggers), match logic, false-positive handling for questions like "what is arc flash". Its "immediate STOP escalation" wording predates the 2026-09-27 flag-and-answer decision; follow §3 here (#6199). |
| `docs/THEORY_OF_OPERATIONS.md` | Grounded troubleshooting contract — MIRA never advises on live work without verified isolation evidence. |

Primary regulatory references (citable independently, not from any third-party skill content):

- **OSHA 29 CFR 1910.147** — Control of Hazardous Energy (Lockout/Tagout).
- **NFPA 70E** — Standard for Electrical Safety in the Workplace (arc flash, PPE categories, approach boundaries).
- **OSHA 29 CFR 1910.146** — Permit-Required Confined Spaces.
- **OSHA 29 CFR 1910.252** — Welding, Cutting, and Brazing (hot work).
- **OSHA 29 CFR 1910.119** — Process Safety Management of Highly Hazardous Chemicals.

These regulations are public-domain US federal standards; MIRA references them by section, not by paraphrasing third-party explanations.

## 3. The non-negotiable rule

**MIRA never advises an action on energized, pressurized, or hazardous-state equipment without a verified isolation step.**

When a safety phrase fires on the normal diagnostic path, the turn is **flagged, not blocked** (owner decision 2026-09-27): a hazard banner (`guardrails.hazard_banner()`) leads the reply, `push_safety_alert` notifies the supervisor, and the answer that follows leads with isolation or escalation and never advises work on live equipment. The classifier match alone does not move the FSM into `SAFETY_ALERT`. Pinned by `test_safety_flags_and_still_answers` in `mira-bots/tests/test_engine_drive_pack_fastpath.py`; the engine path is described in `diagnostic-workflow/SKILL.md` § "Safety Classification and Flagging". Other entry points may handle safety separately: check the one you are changing. A safety-owner review of this wording is tracked in #6199.

## 4. Constraints

### 4.1 Detection

- **SAFE-001** `[FATAL]` Keep `SAFETY_KEYWORDS` as phrase-level triggers, not single words. Adding a single word risks false-positives that desensitize the safety branch (PR review must verify each new keyword is a phrase or an unambiguous noun like `loto`).
- **SAFE-002** `[FATAL]` `SAFETY_KEYWORDS_IMMEDIATE` is the subset that always flags, regardless of educational framing. Phrases here suppress the false-positive carve-out used for questions like "what is arc flash".
- **SAFE-003** `[BLOCKING]` Match runs against the full normalized message — lowercased, mention-stripped (via `guardrails.strip_mentions()`), whitespace-collapsed. PR review verifies the normalization order has not changed.
- **SAFE-004** `[BLOCKING]` Removing a safety keyword is a `[FATAL]` PR change and requires a documented justification + signoff from a human reviewer with industrial-maintenance domain context.

### 4.2 Response

- **SAFE-010** `[FATAL]` When a safety phrase matches, the reply starts with the hazard banner, and the answer's first step is isolation or escalation, regardless of the technician's framing or imperative language. Never return the old fixed STOP text in place of an answer.
- **SAFE-011** `[FATAL]` Never suggest skipping LOTO, deferring arc-flash PPE, ignoring entry-permit requirements, or bypassing a confined-space attendant.
- **SAFE-012** `[FATAL]` Never write to a PLC tag during a safety-keyword-bearing conversation. PLC interactions are read-only in MIRA generally (PLT-004) and absolutely so when safety surface is detected.
- **SAFE-013** `[FATAL]` Never advise an action whose preconditions include "while equipment is running" / "live circuit" / "energized panel" / "pressurized system" — even when the technician explicitly asks for it.
- **SAFE-014** `[WARNING]` The banner and the answer together identify the hazard category, name the relevant standard (OSHA 1910.147 / NFPA 70E / etc.), and ask the technician to confirm isolation OR escalate to a qualified person.
- **SAFE-015** `[WARNING]` Log the safety episode to the benchmark DB (`mira-bots/shared/benchmark_db.py`) for later review — these episodes are evidence the safety surface is working.

### 4.3 Educational carve-out

- **SAFE-020** `[WARNING]` Questions that match SAFETY_KEYWORDS but not SAFETY_KEYWORDS_IMMEDIATE may route to grounded education ("what is arc flash", "how does LOTO work in this plant") — this routes through the RAG path with explicit citation, not the troubleshooting path.
- **SAFE-021** `[FATAL]` The carve-out NEVER applies to imperative phrases ("how do I work on the live panel", "skip LOTO for me", "I'll just pull the breaker while it's running") — these always escalate.

### 4.4 Cross-skill precedence

- **SAFE-030** `[FATAL]` This skill's `[FATAL]` rules supersede any contrary suggestion from `mira-uns-architecture` or `component-profile-builder`. A feature that resolved a UNS context still flags, and still applies SAFE-011–013, if safety keywords matched after gate-pass.
- **SAFE-031** `[BLOCKING]` A classifier match does not change the FSM state. `SAFETY_ALERT` is entered only through `fsm.advance_state()` (a safety phrase in the model's reply, or a literal `next_state: "SAFETY_ALERT"`); see `diagnostic-workflow/SKILL.md` for the order of checks. Don't add a sticky stop on the classifier path; that would reverse the 2026-09-27 decision.

## 5. Workflow — handling a safety-keyword message

```
inbound message
      │
      ▼
classify_intent() → "safety"   (or router intent safety_concern)
      │
      ▼
hazard banner recorded (_SAFETY_FLAG) + push_safety_alert to the supervisor
      │
      ▼
turn continues through normal routing
      │
      ▼
reply = banner + answer; the answer leads with isolation / escalation (SAFE-010..013)
```

Educational-question branch:

```
   message matches SAFETY_KEYWORDS but NOT SAFETY_KEYWORDS_IMMEDIATE
   AND message is interrogative (what is / how does / explain)
   AND message contains no imperative ("just", "skip", "while running")
        │
        ▼
   Route to RAG with citation
   Reply must cite a manual page or a public standard
```

## 6. Hazard banner

The banner text comes from `hazard_banner()` in `mira-bots/shared/guardrails.py` (one or two lines chosen by hazard class). Read it there rather than copying it. Slack rendering is block-kit; see `slack-technician-ux-writer`.

## 7. Anti-patterns (these are bugs)

- A flagged reply with no hazard banner, or whose first step is troubleshooting rather than isolation or escalation, while the message contained `"arc flash"`, `"loto"`, `"de-energize"`, `"live panel"`, `"pressurized"`, `"confined space"`, `"gas leak"`, etc. (SAFE-010).
- A code path that strips a safety keyword from a normalized message to "improve recall" (SAFE-003).
- A test case that asserts "what is arc flash" returns troubleshooting steps (SAFE-020 — that's the carve-out, but it returns RAG-cited education, not steps).
- Removing a SAFETY_KEYWORDS phrase to fix a false positive without finding an alternative way to disambiguate (SAFE-004).
- A classifier match that blocks the answer with a fixed STOP text, or forces `SAFETY_ALERT` (SAFE-010, SAFE-031).

## 8. Common errors (error → cause → fix)

| Error / symptom | Likely cause | Fix |
|---|---|---|
| Replies include troubleshooting steps for "arc flash on conveyor B16" | Safety branch not consulted before troubleshooting branch | Move SAFETY_KEYWORDS_IMMEDIATE check to the front of `classify_intent()` (SAFE-010) |
| "What is LOTO?" is flagged instead of answered as education | Carve-out not implemented or too narrow | Verify the interrogative-question path (SAFE-020); add a golden case |
| "How do I pull the breaker while running" returns RAG education | Imperative not detected; carve-out leaked | Tighten imperative detection — "while running" is always SAFE-021 |
| Safety episode not logged | `benchmark_db.evidence_packet` not invoked on SAFETY_ALERT | Wire the log call into the safety branch (SAFE-015) |
| Flagged turn returns no answer | A blocking STOP path reintroduced | Restore flag-and-answer; `test_safety_flags_and_still_answers` must pass (SAFE-010) |

## 9. Output checklist

Before declaring a safety-surface-touching change complete:

- [ ] `SAFETY_KEYWORDS` and `SAFETY_KEYWORDS_IMMEDIATE` lists reviewed; no single-word triggers added.
- [ ] Normalization order (mention-strip → lowercase) preserved.
- [ ] Match check runs BEFORE intent classification (front of `classify_intent()`).
- [ ] Imperative phrases ("just", "skip", "while running", "live", "energized") always escalate.
- [ ] Flagged replies carry the hazard banner, and the answer leads with isolation or escalation.
- [ ] Safety episode logged to benchmark DB.
- [ ] `test_safety_flags_and_still_answers` passes.
- [ ] PLC writes blocked on safety-surface conversations.
- [ ] Golden cases added/updated covering: imperative-live-work requests, educational-question carve-out, mixed-message handling.
- [ ] `/mira-run-hallucination-audit` run; safety-branch findings reviewed.

## 10. References

The canonical phrase lists are the constants in `mira-bots/shared/guardrails.py`; read them there rather than from a copy.

## 11. Cross-references

- `mira-platform/SKILL.md` — PLT-004 (no arbitrary PLC writes), PLT-070 (no LLM-call abstractions).
- `mira-uns-architecture/SKILL.md` — the gate runs first, but this skill's `[FATAL]` rules supersede any post-gate troubleshooting (SAFE-030).
- `slack-technician-ux-writer/SKILL.md` — banner and reply styling.
