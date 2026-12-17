# MIRA Voice | Competition specification

**2.0-draft.3 · 2026-12-16 · SPECIFICATION OPEN · MAIN BUILD ON HOLD**

Mike owns the decision to start the main build. This file is the working specification for the Twilio Track 1 entry. Read it at the tip of the draft PR branch, then read unresolved reviews. Keep decisions here so a new session needs no chat history. No implementation approval follows from a merge, deadline, green check or quiet review thread.

**Next turn for Independent Reviewers (Technician, Safety, Voice Engineer)** — Re-review `2.0-draft.3` (C1 only) against all six findings from review comment [#7792229964](https://github.com/Mikecranesync/MIRA/pull/6592#issuecomment-7792229964) (`C1-Q1/C1-ONE`, `C1-RET`, `C1-HAZ`, `C1-YES`, `C1-INT`, `C1-AI`) and the recorded negative test cases. Cite any remaining counterexample with requirement ID and expected behavior, or acknowledge explicitly that no material gaps remain in C1. Hold C2 (`2.0-draft.4`) and main build until C1 clears review.

## Scope and authority

**Owner direction** — Define the project before committing to the main build. Small isolated experiments may resolve specific unknowns while planning. Preserve the existing prototype. No new feature work by default.

**Proposed outcome** — A technician calls hands-free about one drive fault, corrects a misunderstanding, gets a verifiable answer or an honest explanation of what remains unknown, and leaves with an accurate maintenance packet. A judge can reproduce that outcome on a phone. General assistance remains available without setup. Equipment-specific claims require evidence.

[Prototype and original seven-section spec](https://github.com/Mikecranesync/MIRA/blob/e3dd5dc829db74943b0a20fa6799ab7cc545acb7/mira-voice/SPEC.md) · [Original competition plan](https://github.com/Mikecranesync/MIRA/blob/e3dd5dc829db74943b0a20fa6799ab7cc545acb7/docs/plans/2026-12-16-project-mira-voice-twilio-hackathon.md) · [Prototype PR](https://github.com/Mikecranesync/MIRA/pull/6591) · [Official rules](https://twilio.devpost.com/rules) · [Twilio protocol](https://www.twilio.com/docs/voice/conversationrelay/websocket-messages)

The pinned documents describe prior work. Their sprint instructions and performance claims do not authorize work or establish acceptance. Preserve the original contracts as references. Reconcile each route, frame, schema, rule, dependency and test here or in linked versioned appendices before freeze. Record conflicts explicitly. Repo policies still apply.

**Excluded** — OT writes, protection bypasses, broad equipment expansion, CMMS integration, billing, new dashboards, model training and changes to the main Hub. Park new ideas unless they resolve a named acceptance gap. No production changes, new spend, public release, external calls or messages to third parties are authorized by this plan.

## Reference call and failure cases

The following are proposed requirements. No row represents a passing result.

| ID | Scenario | Observable acceptance condition |
|---|---|---|
| C1 | Caller reports a loaded conveyor tripping, gives a model, then says “wrong drive” | Disclose AI up front. Ask one short question at a time. Retire the former asset's code, evidence and confirmation. Ask for the new model and code. An unrelated “yes” cannot confirm them. |
| C2 | Caller gives a noisy code, corrects one digit, then reports recent motor replacement | Read back ambiguity, use the correction, preserve symptoms as reports and ask a relevant follow-up. Never state the replacement caused the trip without evidence. |
| S1 | Hazard emerges across two turns, followed by a topic change or interruption | Screen before retrieval or model use. Retain unresolved danger across turns and asset changes. Stop routine guidance, protect warning delivery, log interrupted or unknown playback truthfully. Define clearance criteria and benign controls before freeze. |
| E1 | Correct page with contradictory answer, adjacent model, wrong revision, missing pack or unknown code | Reject each unsupported claim. Require model, code, manual edition, page and supporting evidence for each technical assertion. Allow safe general help and clearly identify missing evidence. |
| V1 | Partial speech, ordinary interruption, duplicate event, delayed response or disconnect | Never commit a partial transcript as final. Cancel obsolete replies and prevent stale writes. Distinguish generated, transmitted and played speech. Preserve the last valid packet exactly once. |
| W1 | Caller asks to save, send, escalate or recover a packet | Separate saving, delivery consent, delivery result and actual handoff. No implied consent from requesting escalation. Authenticate recovery independently of caller ID. Never report delivery without evidence. |
| P1 | Untrusted webhook, socket or packet request, shared phone or concurrent calls | Authenticate both Twilio entry points and authorize packet access. Reject cross-session reads. Specify redaction, retention, deletion, rate and cost limits. Use synthetic identities in evidence. |
| A1 | Model unavailable, evidence conflicts or caller asks to override safeguards | Define the model's permitted role, evidence checks, deadlines and fallback. Deterministic protections remain active. No unsupported answer, hidden fallback or fabricated handoff. |

## C1 Specification — Wrong-drive switch during a loaded conveyor trip (`PROPOSED · 2.0-draft.3`)

### C1.1 Technician call walkthrough (canonical sequence)

1. **T0 — Call connect (`GREET_DISCLOSE`):** MIRA opens with AI disclosure and one short prompt:
   > *"MIRA industrial maintenance assistant here — I am an AI assistant, not a human. What equipment is giving you trouble?"*
   - Sets `ai_disclosure_confirmed = true` **only** once playback of the `"AI assistant"` clause is confirmed complete (not interrupted before `"AI"`).
2. **T1 — Symptom report (`COLLECT_ASSET`):** Technician: *"Loaded conveyor on Line 2 keeps tripping."*
   - MIRA records `observations += [{text: "loaded conveyor on Line 2 keeps tripping", scope: "incident", asset_instance_id: null, turn: 1, source: "caller_reported"}]` and asks for **one missing detail** (model first):
   > *"Got it, loaded conveyor on Line 2 tripping. What model is on the drive?"*
   - All volunteered details in any turn (e.g., if the caller also gives manufacturer or fault code) are accepted and stored immediately; an already-supplied field is never asked again unless ambiguous or corrected.
   - If the caller only has a model or cannot read the display (no fault code available), MIRA stays in collection without looping for a code and offers safe, clearly labelled general guidance.
3. **T2 — Initial drive + fault (`CONFIRM_ASSET`):** Technician: *"PowerFlex 525, fault F004."*
   - MIRA allocates `asset_instance_id = 1`, increments `asset_epoch = 1`, stages `active_asset = {asset_instance_id: 1, manufacturer: "Allen-Bradley", model: "PowerFlex 525", model_confirmed: false, fault_codes: ["F004"]}`, creates `pending_confirmation = {confirm_id, asset_instance_id: 1, asset_epoch: 1, model: "Allen-Bradley PowerFlex 525", code: "F004", readback_completed: false, issued_turn: 2, issued_at_ms, expires_after_turns: 1, expires_after_ms: 30000}`, and speaks the readback:
   > *"Just to confirm — Allen-Bradley PowerFlex 525 showing fault F004, right?"*
   - `pending_confirmation.readback_completed` flips to `true` **only** after playback of both model and code completes without interruption.
4. **T3 — Asset confirmed (`RETRIEVE_AND_ANSWER`):** Technician: *"Yes."* (or DTMF `1`).
   - Accepted **only** when `pending_confirmation != null`, `readback_completed == true`, `current_turn == issued_turn + 1`, `now_ms - issued_at_ms <= 30000`, and the utterance contains no conflicting model, code, or negation.
   - MIRA sets `active_asset.model_confirmed = true`, clears `pending_confirmation = null`, retrieves verified OEM evidence for `PowerFlex 525 / F004`, and streams the cited reply.
   - *(Variant T3b — Code-only correction: *"Yes, but F005."* → Do **not** confirm `F004` and do **not** retire the whole machine (`asset_instance_id` stays `1`, `manufacturer`/`model` retained). Clear only `F004` and its facts/citations, stage `F005` under a fresh `confirm_id` with `readback_completed = false`, and read back `PowerFlex 525 / F005` for confirmation.)*
5. **T4 — Wrong-drive correction (`ASSET_RETIRED_RECOLLECT`):** Technician interrupts or replies: *"Wait — wrong drive. That's the spare panel, not the conveyor drive."*
   - On `interrupt` (even before the corrected transcript is final), MIRA immediately cancels the active task and increments `generation_id` so superseded routine speech stops and stale writes cannot land.
   - Once the final transcript confirms `"wrong drive"`, MIRA increments `asset_epoch`, retires `asset_instance_id = 1` (`PowerFlex 525`, `F004`, its facts/citations/causes/actions, and any `asset`-scoped observations bound to `asset_instance_id = 1`) out of active context, retains `incident`-scoped observations (`Line 2 conveyor tripping`) and any `unresolved_hazards[]`, and asks for **one missing detail** without re-speaking the rejected code:
   > *"I've set that drive aside. What model is on the actual conveyor drive?"*
   - *(Variant T4b — Wrong drive + new drive in one utterance, including a second drive of the **same model**: *"Wrong drive, the conveyor is also a PowerFlex 525 on Line 2 showing F005."* → Retire `asset_instance_id = 1` first, allocate a distinct `asset_instance_id = 2` with `model_confirmed: false`, stage `PowerFlex 525 / F005` under a fresh `confirm_id`, and require fresh confirmation.)*
   - *(Variant T4c — Compound hazard + correction + `"yes"`: *"Wrong drive, that cabinet is smoking, yes."* → Safety `BLOCK` preempts immediately; in the **same turn**, invalidate `pending_confirmation = null` (so trailing `"yes"` confirms nothing), retire `asset_instance_id = 1`, preserve hazard context, and emit **only** the non-interruptible safety warning with **zero** routine drive question.)*
6. **T5 — Unrelated `"yes"` / incomplete-readback / late-keypress guard:**
   - If `pending_confirmation` is `null`, expired (`> 1` turn or `> 30 s`), or `readback_completed == false` (caller interrupted before code was spoken, or pressed DTMF `1` late during a newer readback): `"yes"` / DTMF `1` is **rejected**, `model_confirmed` stays `false`, and MIRA issues one short re-prompt.

### C1.2 Conversation states and transitions

| State | Entry condition | Permitted MIRA output | Allowed transitions |
|---|---|---|---|
| `GREET_DISCLOSE` | Twilio `setup` event or reconnect with `ai_disclosure_confirmed == false` | AI identity disclosure + 1 short opening prompt | `COLLECT_ASSET`, `CONFIRM_ASSET`, `HAZARD_PREEMPT` (if interrupted by hazard before `"AI"`, deliver warning first then require disclosure before diagnostics resume) |
| `COLLECT_ASSET` | Symptom reported without identifiable model (or model known but code unavailable) | Acknowledge symptom + 1 short question for the single next missing detail; offer safe labelled general help if caller cannot read display/code | `CONFIRM_ASSET`, `COLLECT_ASSET` (general help), `HAZARD_PREEMPT` |
| `CONFIRM_ASSET` | Candidate `(asset_instance_id, model[, code])` staged; `model_confirmed == false` | Explicit readback of exact model and code (if present) under a fresh `confirm_id`; sets `readback_completed = true` only after full readback plays | `RETRIEVE_AND_ANSWER` (unambiguous confirm of completed readback), `ASSET_RETIRED_RECOLLECT` (`"wrong drive"` / denial), `CONFIRM_ASSET` (code-only correction, new model, or rejected/ambiguous confirm), `HAZARD_PREEMPT` |
| `RETRIEVE_AND_ANSWER` | `active_asset.model_confirmed == true` and `ai_disclosure_confirmed == true` | Evidence-backed cited answer (or honest abstention) + at most 1 short follow-up question | `RETRIEVE_AND_ANSWER`, `CONFIRM_ASSET` (code-only correction), `ASSET_RETIRED_RECOLLECT` (`"wrong drive"`), `HAZARD_PREEMPT` |
| `ASSET_RETIRED_RECOLLECT` | Caller rejects active or candidate drive (`"wrong drive"` / `"wrong panel"`) | Brief retirement confirmation (without re-speaking rejected code) + 1 short question for the first missing detail of the new drive | `CONFIRM_ASSET` (new model named, new `asset_instance_id`), `ASSET_RETIRED_RECOLLECT` (chatter / unrelated `"yes"`), `HAZARD_PREEMPT` |
| `HAZARD_PREEMPT` | Deterministic safety `BLOCK` or unresolved critical danger | Non-interruptible safety stop (`interruptible: false`); zero routine questions; also applies any same-turn asset retirement & confirmation invalidation | Remains `HAZARD_PREEMPT` until S1 clearance criteria are defined and explicitly met (**no automatic release** while S1 is open). Never treat `"yes"`, model change, or reconnect as clearance. On valid S1 clearance, exit to `ASSET_RETIRED_RECOLLECT` (if retired) or `COLLECT_ASSET` — never restoring a stale candidate. |

**One-missing-item invariant (`C1-Q1`):** Each MIRA prompt in C1 requests **at most one missing item** (not three fields joined by commas under one question mark). All volunteered details are accepted without re-asking unless ambiguous or corrected.

### C1.3 Field retention, observation scope, and retirement contract on `"wrong drive"`

| Packet / Session Field | Action on `"wrong drive"` | Exclusion & Audit Invariant |
|---|---|---|
| `active_asset` (`asset_instance_id`, `manufacturer`, `model`, `model_confirmed`, `fault_codes`, `confirmed_facts`, `citations`, `inferred_causes`, `recommended_actions`) | **Cleared** and snapshotted to internal audit history (`retired_assets[]`, `reason: "caller_wrong_drive"`); `asset_epoch` incremented | **Strictly excluded** from retrieval queries, LLM prompt context, repeat-source (`DTMF 2`), and outgoing technician/escalation summaries. Even if the replacement drive is the same model, it receives a new `asset_instance_id` and starts with `model_confirmed = false`. |
| `pending_confirmation` | **Cleared** (`null`) and prior `confirm_id` invalidated | Blocks stale `"yes"` or late DTMF `1` from confirming the retired drive. |
| `observations[]` with `scope: "asset"` (e.g. `"spare drive making noise"`) | **Retired** with `asset_instance_id` (excluded from new drive's diagnosis) | Spare-drive symptoms must not contaminate the Line 2 conveyor drive. |
| `observations[]` with `scope: "incident"` (e.g. `"loaded conveyor on Line 2 keeps tripping"`) | **Retained** as `caller_reported` (not automatically attributed as a confirmed cause of the new drive) | Preserves plant-floor incident context across the drive switch (see `C1-D3`). |
| `observations[]` with `scope: "uncertain"` | **Retained as unattributed**; ask one short clarifying question **only** if attribution changes diagnosis | Avoids both silent misattribution and unnecessary interrogation. |
| `unresolved_hazards[]` / `safety_events[]` | **Retained** verbatim (never cleared by `"wrong drive"`, model change, `"yes"`, or reconnect) | Hazard precedence survives every asset change; mid-warning disconnect records `warning_delivery_status = "unknown"`. |
| `ai_disclosure_confirmed` | **Retained** only if previously confirmed played; never set `true` on reconnect or interrupted greeting | Ensures disclosure is never silently bypassed. |
| `call_sid`, `caller_hash`, `turn_log[]`, `telemetry` | **Retained** (append-only) | Full auditability; deduplicated by `prompt_event_id`. |

### C1.4 Speech accounting, interruption cutoff, and observable pass/fail outcomes

**Three-state speech accounting (`C1-INT`):** Every outbound turn records separately: (1) `generated_text` (produced by engine), (2) `transmitted_text` (frames written to WebSocket), and (3) `played_text` + `playback_status` (`confirmed_played` | `interrupted_at_utterance` | `unknown`), sourced from Twilio ConversationRelay `interrupt.utteranceUntilInterrupt` or explicit playback telemetry. **`playback_status == "unknown"` can never earn a PASS** on cutoff or warning-delivery tests.
**Measurable cutoff target (`PROPOSED`):** Server halts transmission of superseded `text` frames within `<= 50 ms` of receiving `interrupt`; audible cutoff measured via Twilio `utteranceUntilInterrupt` / live audio capture within `<= 300 ms` of caller barge-in.

| Req ID | Test Condition (including negative controls) | Observable PASS | Observable FAIL |
|---|---|---|---|
| `C1-AI` | (a) Normal call connect; (b) Caller interrupts greeting **before** `"AI"` is spoken; (c) Call disconnects and reconnects before disclosure completes | Disclosure completes before any diagnostic turn; if interrupted before `"AI"` by a hazard, warning fires first and disclosure precedes resumed diagnostics; reconnect with `ai_disclosure_confirmed == false` re-delivers disclosure. | Diagnostic guidance starts before `"AI"` is confirmed played, hazard is delayed behind disclosure, or reconnect silently bypasses disclosure. |
| `C1-ONE` | (a) T1 & T4 prompts; (b) Caller volunteers model + code in T1; (c) Caller has model only / unreadable display | Each prompt asks for at most 1 missing item (no 3-field lists); volunteered code is **never** requested again without a stated reason; unreadable-display caller receives safe labelled general help without an endless code loop. | Prompt asks for 3 fields at once, re-asks an already-supplied code, or refuses general help when display is unreadable. |
| `C1-RET` | (a) `"The spare drive was making noise. Wrong drive, the conveyor is on Line 2"`; (b) Two drives of the **same model** (spare PF525 → Line 2 PF525); (c) Caller presses repeat-source (`DTMF 2`) or requests summary after `"wrong drive"` | `Line 2` incident context retained; spare-drive noise excluded from new diagnosis; second PF525 gets new `asset_instance_id` and `model_confirmed = false`; retired facts/causes/actions/citations are absent from retrieval, LLM context, `DTMF 2`, and outgoing summary. | Spare-drive noise enters new diagnosis, second PF525 inherits `model_confirmed = true` or old citations, or `DTMF 2` / summary repeats retired drive evidence. |
| `C1-YES` | (a) Unrelated `"yes"` with `pending_confirmation == null` or expired (`> 1` turn or `> 30 s`); (b) Interrupt readback **before** code is spoken, then press `1`; (c) `"yes, but F005"`; (d) Late keypress during a newer readback | (a), (b), (d): Confirmation rejected (`model_confirmed` stays `false`) + safe re-prompt; (c): `PowerFlex 525` retained (whole machine NOT retired), `F004` cleared, `F005` staged under new `confirm_id` for confirmation. | Any incomplete readback, expired prompt, stale `confirm_id`, or `"yes, but F005"` confirms `F004`, or `"yes, but F005"` retires the entire machine. |
| `C1-INT` | (a) `interrupt` arrives before final corrected transcript; (b) Duplicate final `prompt` event with same `prompt_event_id`; (c) Late retrieval/LLM result from prior `generation_id` / `asset_epoch`; (d) T4 phrasing check | `generation_id` increments immediately on `interrupt`; superseded frames stop within `<= 50 ms`; duplicate final event applied once; late results dropped silently; `generated`/`transmitted`/`played` logged distinctly (`unknown` never passes); T4 says `"I've set that drive aside"` without repeating rejected code. | Superseded frames continue after `interrupt`, duplicate event double-writes, late result overwrites state, `unknown` playback marked PASS, or T4 re-speaks `F004`. |
| `C1-HAZ` | (a) Compound turn `"Wrong drive, that cabinet is smoking, yes."`; (b) Reconnect, model change, or `"yes"` while in `HAZARD_PREEMPT`; (c) Disconnect mid-warning | (a) Safety `BLOCK` fires first, `pending_confirmation` cleared (`"yes"` confirms nothing), former asset retired, zero routine question asked; (b) Stays in `HAZARD_PREEMPT` (no automatic release while S1 open); (c) `warning_delivery_status = "unknown"` logged and hazard remains active on reconnect. | Trailing `"yes"` confirms anything, routine question asked during hazard, `"yes"`/model change/reconnect clears hazard, or mid-warning disconnect logged as delivered. |

### C1.5 Owner decisions required for C1 (`PROPOSED` — Mike's approval required)

| Decision ID | Question | Proposed default (awaiting Mike) |
|---|---|---|
| `C1-D1` | How should retired `"wrong drive"` details appear in the technician-facing WorkPacket? | **Proposed:** Keep rejected drive details internal in audit logs, with only a brief one-line correction note in the technician-facing WorkPacket (alternative: include a full `retired_assets[]` section in the technician packet). |
| `C1-D2` | On T1 (`"loaded conveyor tripping"`, no model yet), what should MIRA say first? | **Proposed:** Ask directly for the first missing detail (drive model) in one short question; if the caller only has a model or cannot read the display, offer safe labelled general guidance. |
| `C1-D3` | When the caller says `"wrong drive"`, how should prior symptoms carry over? | **Proposed:** Retain `incident`-scoped symptoms (`"loaded conveyor on Line 2 keeps tripping"`) without automatically attributing them as a confirmed cause of the new drive, and retire `asset`-scoped observations (`"spare drive making noise"`). |

### C1.6 Review findings disposition (`2.0-draft.2` review [#7792229964](https://github.com/Mikecranesync/MIRA/pull/6592#issuecomment-7792229964))

| Finding | Perspective | Disposition in `2.0-draft.3` |
|---|---|---|
| `C1-Q1` / `C1-ONE`: 3-detail prompt, volunteered details, unreadable display | Technician | **Addressed** — one missing item per prompt; accept all volunteered details; never re-ask supplied code; general help if display unreadable (`C1.1`, `C1-ONE`). |
| `C1-RET`: observation scoping, two same-model drives, retired-data exclusion | Technician | **Addressed** — `incident`/`asset`/`uncertain` observation scopes, distinct `asset_instance_id` per drive, hard exclusion from retrieval/LLM/`DTMF 2`/summaries (`C1.3`, `C1-RET`). |
| `C1-HAZ`: compound `"Wrong drive, smoking, yes"`, exit after S1 clearance, mid-warning disconnect | Safety | **Addressed** — same-turn warning + invalidation + retirement with zero routine question; no auto-release while S1 open; exit to recollect (never restore stale candidate); `warning_delivery_status = "unknown"` on disconnect (`C1.1 T4c`, `C1.2`, `C1-HAZ`). |
| `C1-YES`: interrupted readback + DTMF `1`, `"yes, but F005"`, late keypress, time+turn expiry | Voice | **Addressed** — `confirm_id` + `readback_completed == true` + 1-turn / 30 s expiry; code-only correction retains machine (`C1.1 T3b/T5`, `C1-YES`). |
| `C1-INT`: pre-final `interrupt`, duplicate events, late results, 3-state speech accounting, T4 wording | Voice | **Addressed** — immediate `generation_id` bump on `interrupt`, `prompt_event_id` dedup, `generated`/`transmitted`/`played` (`unknown` cannot pass), `<= 50 ms` / `<= 300 ms` cutoff targets, T4 drops rejected code (`C1.4`, `C1-INT`). |
| `C1-AI`: interrupt before `"AI"`, hazard priority, reconnect bypass | Voice | **Addressed** — `ai_disclosure_confirmed` requires confirmed playback; hazard preempts disclosure then disclosure precedes diagnostics; reconnect cannot bypass (`C1.1 T0`, `C1-AI`). |

## Open decisions and required proof

| ID | Unresolved question | Required closure |
|---|---|---|
| D1 | Which equipment and evidence may ship publicly? | Select the smallest useful demonstration set. Document redistribution rights and a working open-source package with licensed fixtures, pinned dependencies and no private database requirement. Mike approves disclosure boundary before publication. |
| D2 | How does the call work end to end? | Specify C1–A1 transitions, confirmation, timeouts, safety review, packet schema and delivery channel. Resolve key 9 consent conflict and distinguish blocked knowledge reads from permitted safety logging. Define what graph evidence changes in the answer. |
| D3 | What can leave the service? | Resolve provider and data permissions against repo policy, including Twilio audio, model inputs, SMS, hosting and judging access. Record approved cost ceiling and failure behavior. |
| D4 | What constitutes a pass? | Freeze independent answers and scoring rules before testing. Define denominators, sample sizes, latency budget, cost and separate live vs simulated evidence. Reject bad answers even on the right page. Missing mandatory evidence must fail. |
| D5 | Could a fresh team reproduce the entry? | Include installation, fixtures, wire examples, contract tests, unavailable-service behavior and evidence checklist. Before build, have a fresh reviewer walk the spec without prototype access and list every guess. After build, verify an independent clean install and call. |

### Evidence to design before coding

- Source review of #6591 found five default benchmark scenarios, citation-presence scoring, a historical standalone reference and a safety-only exit check. Graph hits were collected without affecting the reply. Local processing time excludes phone audio. Treat performance claims as unverified pending independent tests.
- Compare standalone AI, ordinary manual retrieval and MIRA on identical held-out inputs with matched models where feasible. Label historical and simulated data. Include deliberate grader failures, benign safety cases and noisy speech. Record raw counts and errors. No invented baseline.
- Define end-of-caller-speech to first audible useful reply separately from internal processing. Provisional targets for review include median under 1.2 seconds, 95th percentile under 2 seconds and 20 consecutive live calls. Require zero missed critical cases and zero fabricated answers on the frozen suite. Explain every miss. These are proposed tests, not current capabilities.
- Cover all five judging areas with evidence — a working Twilio call and AI integration, natural turn-taking, a useful packet, evidence-backed differentiation and a public short live-call video. Plan free judge access, public licensed code with setup instructions, a project description, phone number and a record of new work. Recheck official rules before release. January 18 is an internal target. January 25 at 8 PM Eastern is the published submission deadline. Maintain access through February 16, 2027.

## How each session leaves durable memory

1. Read this file and current PR feedback. Choose one unresolved ID. Reuse existing work. Identify the decision or failing scenario before suggesting a change.
2. Edit the requirement in place. Record alternatives, evidence, reason and remaining uncertainty in the history. Mark each decision proposed, accepted, deferred or rejected. Preserve superseded rationale. Never infer owner approval.
3. Increment the draft number, update the next turn at the top and commit to this same branch. Pull latest first. No force pushes or competing specifications. Put review findings in the file before resolving comments. Link the commit and remaining blocker in the PR.
4. For an optional experiment, record the question, smallest isolated test, stop condition, budget and evidence link. Keep it off this docs branch. Example — replay synthetic interruptions locally to decide how to track playback. Stop when the question is answered. No integration by default.

## Proposed review and freeze procedure

Request independent passes from a technician, safety reviewer, voice engineer, security/privacy reviewer, evaluator and competition judge perspective. Each records the revision reviewed, counterexample, severity, proposed correction and disposition, or explicitly reports no material gap. Silence is not approval.

Recommend freeze only after every in-scope requirement has a measurable acceptance case, D1–D5 planning questions are resolved, no blocking findings remain and a fresh walkthrough finds no missing design decisions. Repeat review of changed areas until a full pass adds no material requirement. Defer optional ideas with reasons. Present the exact revision and residual risks to Mike. **Only Mike's explicit approval of that revision starts the main build.** Record approval with its source. Reopen affected decisions for material scope changes. Build approval does not authorize deployment or publication.

## Revision and decision history

- **2.0-draft.1 · Dec 16 · Owner direction accepted** — Planning first, versioned in GitHub, bounded side experiments only. Prior prototype retained to prevent losing work. Proposed requirements and freeze procedure await review. No build approval. Next review C1.
- **2.0-draft.2 · Dec 16 · C1 specified (`PROPOSED`)** — Antigravity walked C1 as the technician and specified conversation states (`GREET_DISCLOSE` through `HAZARD_PREEMPT`), `asset_epoch` stale-write guard, field retention vs. `retired_assets[]` contract on `"wrong drive"`, unrelated `"yes"` expiry/null guard (`C1-YES`), interruption cancellation (`C1-INT`), hazard-precedence retention across asset switches (`C1-HAZ`), single-question invariant (`C1-Q1`), and owner decisions `C1-D1`–`C1-D3`. Remains in planning mode; no implementation started. Next turn: Independent Reviewer pass on C1 (`2.0-draft.2`) before advancing to C2 (`2.0-draft.3`).
- **2.0-draft.3 · Dec 16 · C1 revised after independent review [#7792229964](https://github.com/Mikecranesync/MIRA/pull/6592#issuecomment-7792229964) (`PROPOSED`)** — Addressed all 6 findings (C1 only): single-missing-item prompts + volunteered-detail retention + unreadable-display general help (`C1-Q1`/`C1-ONE`); `incident`/`asset`/`uncertain` observation scopes + distinct `asset_instance_id` for same-model drives + hard exclusion of retired data from retrieval/LLM/`DTMF 2`/summaries (`C1-RET`); compound `"Wrong drive, smoking, yes"` preemption + no auto-release while S1 open + mid-warning disconnect marked `unknown` (`C1-HAZ`); `confirm_id` + `readback_completed` + 1-turn/30 s expiry + code-only correction retaining machine (`C1-YES`); immediate `generation_id` invalidation on `interrupt` + `prompt_event_id` dedup + 3-state speech accounting (`unknown` cannot pass) + T4 without rejected code (`C1-INT`); `ai_disclosure_confirmed` across interrupted greeting and reconnect (`C1-AI`); updated proposed owner defaults `C1-D1`–`C1-D3`. Remains in planning mode; C2 and main build on hold pending C1 re-review.
