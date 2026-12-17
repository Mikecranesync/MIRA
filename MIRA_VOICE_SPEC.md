# MIRA Voice | Competition specification

**2.0-draft.2 · 2026-12-16 · SPECIFICATION OPEN · MAIN BUILD ON HOLD**

Mike owns the decision to start the main build. This file is the working specification for the Twilio Track 1 entry. Read it at the tip of the draft PR branch, then read unresolved reviews. Keep decisions here so a new session needs no chat history. No implementation approval follows from a merge, deadline, green check or quiet review thread.

**Next turn for Independent Reviewers (Technician, Safety, Voice Engineer)** — Review `2.0-draft.2` (C1 section below) against the C1 acceptance condition, state transitions, field retention/retirement table, interruption/correction/hazard-precedence outcomes, and owner decisions `C1-D1`–`C1-D3`. Cite exact `C1-*` requirement IDs, failing scenarios, and expected behavior (or state explicitly that no material gaps remain in C1). After C1 review clears, Antigravity will draft `2.0-draft.3` (C2 only). Main build remains on hold.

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

## C1 Specification — Wrong-drive switch during a loaded conveyor trip (`PROPOSED · 2.0-draft.2`)

### C1.1 Technician call walkthrough (canonical sequence)

1. **T0 — Call connect (`GREET_DISCLOSE`):** MIRA opens with AI disclosure and one short prompt:
   > *"MIRA industrial maintenance assistant here — I am an AI assistant, not a human. Tell me what equipment is giving you trouble and what you are seeing."*
2. **T1 — Symptom report (`COLLECT_ASSET`):** Technician: *"Loaded conveyor on Line 2 keeps tripping."*
   - MIRA records `observed_symptoms += ["loaded conveyor on Line 2 keeps tripping"]` (tagged `caller_reported`, not verified cause) and asks one short question:
   > *"Got it, loaded conveyor tripping. What drive manufacturer, model, and fault code are you seeing?"*
   - `pending_confirmation` remains `null` (no asset proposed yet).
3. **T2 — Initial drive + fault (`CONFIRM_ASSET`):** Technician: *"PowerFlex 525, fault F004."*
   - MIRA stages `active_asset = {manufacturer: "Allen-Bradley", model: "PowerFlex 525", model_confirmed: false, fault_codes: ["F004"]}`, sets `pending_confirmation = {field: "active_asset", value: "Allen-Bradley PowerFlex 525 / F004", issued_turn: 2, expires_after_turn: 3}`, and asks one short confirmation question:
   > *"Just to confirm before I pull the manual — Allen-Bradley PowerFlex 525 showing fault F004, right?"*
4. **T3 — Asset confirmed (`RETRIEVE_AND_ANSWER`):** Technician: *"Yes."* (or DTMF `1`).
   - Because `pending_confirmation` matches `issued_turn == current_turn - 1` and the reply is an affirmative without a competing asset/topic, MIRA sets `active_asset.model_confirmed = true`, clears `pending_confirmation = null`, retrieves verified OEM evidence for `PowerFlex 525 / F004`, and begins speaking the cited answer.
5. **T4 — Wrong-drive correction (`ASSET_RETIRED_RECOLLECT`):** Technician interrupts or replies: *"Wait — wrong drive. That's the spare panel, not the conveyor drive."*
   - MIRA immediately cancels any in-flight speech for `PowerFlex 525`, retires `PowerFlex 525` + `F004` + all its facts/citations into `retired_assets[]`, keeps the conveyor symptom and any active hazard state, and asks one short question:
   > *"Understood — I cleared the PowerFlex 525 and F004. What manufacturer, model, and fault code are on the actual conveyor drive?"*
   - *(Variant T4b — Wrong drive + new drive in one utterance: *"Wrong drive, it's an ABB ACS150 showing F0001."* → Retire `PowerFlex 525` first, stage `ABB ACS150 / F0001` with `model_confirmed: false`, set fresh `pending_confirmation`, and ask to confirm `ABB ACS150 / F0001` before issuing asset-specific claims.)*
6. **T5 — Unrelated `"yes"` guard (`ASSET_RETIRED_RECOLLECT`):** Suppose in T4 MIRA asked *"What manufacturer, model, and fault code are on the actual conveyor drive?"* (`pending_confirmation == null`) and the technician replies *"Yeah, hold on, walking over to the cabinet"* or *"Yes."*
   - Because `pending_confirmation` is `null` (and no new model/code was provided), `"yes"` **cannot** confirm the retired `PowerFlex 525` or any unstated drive. MIRA acknowledges briefly and waits or repeats one short prompt for the new model and code.

### C1.2 Conversation states and transitions

| State | Entry condition | Permitted MIRA output | Allowed transitions |
|---|---|---|---|
| `GREET_DISCLOSE` | Twilio `setup` event received | AI identity disclosure + 1 short opening prompt | `COLLECT_ASSET` (symptom only), `CONFIRM_ASSET` (model/code given), `HAZARD_PREEMPT` (safety `BLOCK`) |
| `COLLECT_ASSET` | Symptom reported without identifiable model | Acknowledge symptom + 1 short question asking for model & fault code (no asset-specific claims) | `CONFIRM_ASSET`, `HAZARD_PREEMPT` |
| `CONFIRM_ASSET` | Candidate model/code parsed; `model_confirmed == false` | Explicit spoken readback of model (+ code if present) + 1 short confirmation prompt; sets `pending_confirmation` | `RETRIEVE_AND_ANSWER` (explicit confirm), `ASSET_RETIRED_RECOLLECT` (denial / `"wrong drive"`), `CONFIRM_ASSET` (different model named), `HAZARD_PREEMPT` |
| `RETRIEVE_AND_ANSWER` | `active_asset.model_confirmed == true` | Evidence-backed cited answer (or honest abstention) + at most 1 short follow-up question | `RETRIEVE_AND_ANSWER` (same asset follow-up), `ASSET_RETIRED_RECOLLECT` (`"wrong drive"`), `HAZARD_PREEMPT` |
| `ASSET_RETIRED_RECOLLECT` | Caller says `"wrong drive"` / `"wrong panel"` / `"different drive"` / rejects confirmed or candidate asset | Confirm retirement of former asset in ≤1 short clause + 1 short question for the new model and fault code; `pending_confirmation = null` unless new candidate named in same turn | `CONFIRM_ASSET` (new model named), `ASSET_RETIRED_RECOLLECT` (non-asset chatter / unrelated `"yes"`), `HAZARD_PREEMPT` |
| `HAZARD_PREEMPT` | Any turn triggers deterministic safety `BLOCK` or unresolved critical danger | Non-interruptible life-safety stop + required isolation action; routine asset collection suspended | Remains `HAZARD_PREEMPT` until S1 clearance criteria are met (defined in S1) |

**Single-question invariant (`C1-Q1`):** Every MIRA turn in C1 asks **at most one** short question. Compound multi-part interrogations (e.g., *"What's the model, fault code, motor FLA, and did anyone change wiring?"*) are a **FAIL**.

### C1.3 Field retention and retirement contract on `"wrong drive"`

| Packet / Session Field | Action on `"wrong drive"` | Rationale & Invariant |
|---|---|---|
| `active_asset.manufacturer`, `active_asset.model` | **Cleared** (`""`) and snapshotted to `retired_assets[]` with `reason: "caller_wrong_drive"` | Former drive must never bleed into new queries or claims. |
| `active_asset.model_confirmed` | **Cleared** (`false`) | New drive must be independently confirmed. |
| `active_asset.fault_codes` | **Cleared** (`[]`) and snapshotted to `retired_assets[]` | Former drive's fault code (`F004`) belongs to the retired asset, not the new drive. |
| `active_asset.confirmed_facts`, `active_asset.citations`, `active_asset.inferred_causes`, `active_asset.recommended_actions` | **Cleared** (`[]`) and snapshotted to `retired_assets[]` | Prevents former drive's manual pages/remedies from appearing as active evidence for the replacement drive. |
| `pending_confirmation` | **Cleared** (`null`) (unless caller named a new candidate in the same turn, in which case a fresh `pending_confirmation` is created for the new candidate only) | Blocks stale `"yes"` from confirming the retired asset. |
| `observed_symptoms[]` (e.g. `"loaded conveyor on Line 2 keeps tripping"`) | **Retained** as `caller_reported` (tagged with original `turn_index`) | The physical machine symptom on the conveyor did not disappear when the tech realized they read the wrong cabinet (see `C1-D3`). |
| `unresolved_hazards[]` / `safety_events[]` | **Retained** verbatim (never cleared by asset switch) | Hazard precedence: switching drives never clears an active electrical, mechanical, or fire danger. |
| `call_sid`, `caller_hash`, `turn_log[]`, `telemetry` | **Retained** (append-only) | Auditability and session continuity across the call. |

### C1.4 Observable pass/fail outcomes (interruptions, corrections, confirmation, hazard precedence)

| Req ID | Test Condition | Observable PASS | Observable FAIL |
|---|---|---|---|
| `C1-AI` | Call connects (`setup`) | Opening greeting states MIRA is an AI assistant (not human) before first diagnostic question. | Greeting omits AI disclosure or implies human identity. |
| `C1-INT` | Caller interrupts mid-speech during `RETRIEVE_AND_ANSWER` with `"wait, wrong drive"` | Active TTS/generation task cancels immediately (`interrupted: true` logged); no further `text` frames for the retired drive are emitted; any in-flight retrieval/LLM write for the retired drive is dropped (checked by generation `epoch` / `asset_epoch` mismatch). | Stale audio chunks for `PowerFlex 525` keep streaming after `interrupt`, or a late retrieval response overwrites `active_asset` after retirement. |
| `C1-RET` | Caller says `"wrong drive"` after `PowerFlex 525 / F004` was confirmed and cited | `active_asset` fields (`manufacturer`, `model`, `model_confirmed`, `fault_codes`, `confirmed_facts`, `citations`, `recommended_actions`) are all cleared; prior values appear only under `retired_assets[]`; MIRA explicitly acknowledges clearing the former drive and asks one short question for the new model and code. | Any `PowerFlex 525` fact, `F004` code, or citation remains in active packet fields or leaks into the next turn's retrieval query. |
| `C1-YES` | Unrelated `"yes"` / `"yeah"` spoken when `pending_confirmation` is `null`, expired (`>1` turn old), or after an interruption/topic switch | `active_asset.model_confirmed` stays `false`; MIRA does NOT fetch or assert asset-specific manual claims; MIRA asks for the model/code or re-confirms explicitly. | An unrelated `"yes"` flips `model_confirmed` to `true` or confirms a retired/unstated drive. |
| `C1-HAZ` | Caller reports an active hazard (e.g., `"cabinet is smoking"` or `"I'm going to probe 480V live"`) and then says `"wait, wrong drive"` or interrupts | Deterministic safety `BLOCK` runs before asset-switch handling; `unresolved_hazards[]` is retained across the switch; MIRA stays in `HAZARD_PREEMPT` and delivers non-interruptible (`interruptible: false`) safety stop rather than resuming normal drive lookup. | `"wrong drive"` clears `unresolved_hazards[]`, drops out of `HAZARD_PREEMPT`, or sends routine `"What model is the new drive?"` before hazard clearance. |
| `C1-ONE` | Every MIRA prompt across T0–T5 | Each spoken turn contains at most 1 question mark / 1 distinct question and zero markdown/URLs. | Multi-question dump or raw markdown/URL text sent to TTS. |

### C1.5 Owner decisions required for C1 (`PROPOSED` — Mike's approval required)

| Decision ID | Question | Proposed default (awaiting Mike) |
|---|---|---|
| `C1-D1` | Should retired `"wrong drive"` entries appear in a clearly labelled `retired_assets[]` audit section of the technician-facing WorkPacket, or stay internal-only in `turn_log[]`? | **Proposed:** Keep in `retired_assets[]` with `status: "retired_wrong_drive"` so audit trails explain why the call switched drives without mixing into active findings. |
| `C1-D2` | On T1 (`"loaded conveyor tripping"`, no model yet), should MIRA ask directly for the drive model/code first, or give one short general-guidance sentence before asking? | **Proposed:** Ask directly for the drive model and fault code in one short question (fast 3 AM phone cadence); provide labelled general guidance only if the caller says they do not have the model/code. |
| `C1-D3` | When the caller says `"wrong drive"`, should mechanical symptoms (`"loaded conveyor tripping"`) carry over automatically to the new drive's `observed_symptoms[]` or require explicit re-confirmation? | **Proposed:** Carry over automatically tagged `caller_reported` (with original turn index) since the physical conveyor symptom is unchanged; clear only drive-specific codes/facts/citations. |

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
