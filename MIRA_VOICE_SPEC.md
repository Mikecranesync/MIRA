# MIRA Voice | Competition specification

**2.0-draft.1 · 2026-12-16 · SPECIFICATION OPEN · MAIN BUILD ON HOLD**

Mike owns the decision to start the main build. This file is the working specification for the Twilio Track 1 entry. Read it at the tip of the draft PR branch, then read unresolved reviews. Keep decisions here so a new session needs no chat history. No implementation approval follows from a merge, deadline, green check or quiet review thread.

**Next turn for Antigravity** — Draft.2, C1 only. Walk the call below as the technician. Specify the exact conversation states, fields retained or cleared, prompts and observable pass/fail outcomes for interruptions, corrections and hazard precedence. Record any owner decisions needed. Commit the revised document to this PR and stop before implementation.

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
