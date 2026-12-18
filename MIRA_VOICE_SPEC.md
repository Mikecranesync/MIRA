# MIRA Voice | Real Telephone AI Architecture & Competition Specification

**Version** `3.0-draft.5.1` · **December 18, 2026** · **Round 2 changes requested · Draft 6 assigned to Antigravity · Planning only · Build on HOLD**

**Canonical PR:** [MIRA PR #6592](https://github.com/Mikecranesync/MIRA/pull/6592) (`docs/mira-voice-specification`) · **Prototype Reference:** [MIRA PR #6591](https://github.com/Mikecranesync/MIRA/pull/6591) · **Qualification Candidate:** `test/voice-6591-v1-1-integrated-qualification` (`1bf8c5f42`, code HEAD `69c318b4d`)  
**Official Competition:** [Twilio Voice AI Hackathon (Track 1: The Voice AI Agent)](https://twilio.devpost.com/) · [Official Rules](https://twilio.devpost.com/rules)

> **Authority & Build Gate:** Mike owns the decision to exit planning mode and authorize the main build. No implementation, offline code edit, test run, telephone number purchase, paid API expenditure, deployment, routing change, public export, licensing change, production change, submission, or merge is authorized by this specification. A clean review, a date, silence, or agreement with the plan never starts the build. The retirement and provider direction in [#6594](https://github.com/Mikecranesync/MIRA/issues/6594) are owner decisions; model selection, tests, implementation, and budgets remain `PROPOSED`.

## Current assignment for Antigravity

**Finish the specification as 3.0-draft.6.** Read [Round 2](https://github.com/Mikecranesync/MIRA/pull/6592#issuecomment-7851437985) and the [work order in §16.2](#162-antigravity-assignment-for-draft-6). One Antigravity lead integrates ten specialist assignments and three independent paper reviews. Return one revision of this file on #6592, then stop for Codex review.

**Mike approved two design decisions** on December 18. D2 keeps hazardous guidance locked for the entire call and any recovery of the held incident. D7 uses original, cited summaries and official manual links by default. Third-party material requires documented rights for each use. See [§13.1](#131-owner-decisions) for scope and open decisions.

**Reading this revision.** This planning update records decisions and assigns the next draft. The examples and proposed acceptance methods below still contain open findings. Where they disagree, the approved decisions and the Round 2 change requests govern the rewrite. Draft 6 must reconcile them in place. No budget, implementation, test or release approval follows.

---

## 1. Executive Summary (Plain English)

A technician should be able to call MIRA, correct the equipment or a detail of the incident and leave a trustworthy open job for the next shift without opening an app. [Draft 5](https://github.com/Mikecranesync/MIRA/blob/cd5119850a87e2dcffdd7ff1c882087d6b2d3573/MIRA_VOICE_SPEC.md) improved the design. [Round 2](https://github.com/Mikecranesync/MIRA/pull/6592#issuecomment-7851437985) found unresolved hazards in emergency playback and cancellation, unsupported handoff details, and gaps in access, qualification and competition evidence. **G0 remains open.**

### Voice Provider Decision · December 18, 2026 (`#6594`)

Mike retired Claude on December 15. [Decision #6594](https://github.com/Mikecranesync/MIRA/issues/6594) supersedes older model, assignment, and budget assumptions. Codex and Google Antigravity are the only paid AI development tools going forward. ChatGPT/Codex designs the experience and independently reviews the builder’s work. Antigravity owns the proposed implementation. Mike owns approvals. **No Claude task, credential, review, provider, or fallback is permitted by this plan.** Historical receipts stay intact.

**What MIRA Voice is:** A real telephone number that any industrial maintenance technician can dial from an ordinary phone at 3 AM and have a natural, unscripted conversation with an AI shift lead — **getting immediate help and a complete spoken passdown recap without opening any screen or hearing any upfront code recital**. When an authorized technician or first-time judge pairs the FactoryLM mobile companion, that same phone call builds a **live, continuously synchronized troubleshooting guide** (Guide · Manual · Passdown) in real time from one authoritative job revision.

**Target path:** The phone remains the front door. Twilio ConversationRelay handles PSTN audio, speech recognition, neural playback, and interruptions. FactoryLM owns equipment identity, verified manual/page references, deterministic safety state, and the durable `WorkPacket` revision. The **direct OpenAI API** (`gpt-5.4-mini` first candidate, `store: false`, zero fallback) interprets each bounded text turn and proposes a structured safety verdict and concise answer.

**Current Evidence Baseline (Honest Status: `HOLD`):**
- The [Hub](https://github.com/Mikecranesync/MIRA/blob/c1351f8f7ade6e1796069f44f7545c02e94aed12/mira-hub/src/lib/inference/canonical-cascade.ts#L193-L214) and [Python router](https://github.com/Mikecranesync/MIRA/blob/c1351f8f7ade6e1796069f44f7545c02e94aed12/mira-bots/shared/inference/router.py#L356-L390) already have OpenAI-first paths. The [reviewed Voice candidate](https://github.com/Mikecranesync/MIRA/blob/1bf8c5f42cb6231c4fe8fa919a0a5fa31157af23/mira-voice/intelligence.py#L561-L646) still posts to Anthropic’s Messages API; migrating requires replacing the adapter protocol.
- The [six-clip controlled PSTN run (`#7842527464`)](https://github.com/Mikecranesync/MIRA/pull/6591#issuecomment-7842527464) ran **model-off** (`llm_enabled=false`) on `1bf8c5f42` (code `69c318b4d`). That model-off baseline remains permanently visible and **`HOLD`**: caller-audible reply `p95 = 1,400 ms` (`> 1,200 ms`), ordinary interruption stops `340 / 440 ms` (`> 250 ms`), `"Okay."` overlapped the 11.9 s `BLOCK` warning (`3,380 ms` overlap), live OpenAI behavior is `UNVERIFIED`, and settled all-in Twilio cost was `$0.1900` (`$0.0450` legs + `$0.1400` Relay + `$0.0050` recording) against the prior `$0.10` cap.

### Direct OpenAI Adapter & Test Contract (`#6594`)

1. **Candidate:** Evaluate `gpt-5.4-mini` first. Confirm allowed snapshot, direct endpoint, and gross rates before any paid run. Reuse compatible OpenAI transport and [budget logic](https://github.com/Mikecranesync/MIRA/blob/c1351f8f7ade6e1796069f44f7545c02e94aed12/mira-bots/shared/inference/run_budget.py) without inheriting the general cascade. Require **zero** Anthropic requests, no Anthropic key dependency, no silent model/provider substitution, and no legacy fallback on retry or recovery.
2. **Input:** Release only minimal approved text (`store: false`). Keep audio in Twilio. Omit credentials, phone numbers, access codes, and full manuals. Use synthetic cases until any customer egress is separately approved. Verify [OpenAI data controls](https://developers.openai.com/api/docs/guides/your-data/) separately.
3. **Output:** Require [strict structured output](https://developers.openai.com/api/docs/guides/structured-outputs/) with `safety_verdict` (`ALLOW | WARN | BLOCK_ISOLATION | BLOCK_TERMINAL`), `sentences[]`, `evidence_refs[]`, and at most one follow-up question. Verify scope, source meaning, current `asset_epoch`, `code_epoch`, `fact_epoch`, `safety_version`, and `generation_id` locally before emitting ordinary speech. Refusal, timeout, invalid JSON, error, or filtered output **never** grant clearance — retain all holds, state limited availability, and keep factual recap available.
4. **Proof:** Offline doubles first (zero egress) after build approval; any later authorized live run must correlate pinned model, provider success, accepted grounded sentence, played audio, final job revision, and separate provider costs without exposing secrets.

---

## 2. Complete System Architecture

MIRA Voice separates **telephony/audio transport** (Twilio ConversationRelay), **deterministic safety & grounding** (FactoryLM core — never delegated to the model), **safety-gated speech emission**, **durable job revisioning** (`WorkPacket` + persistent observation/edit ledger), and **continuous authorized mobile companion sync** (Guide · Manual · Passdown).

```mermaid
flowchart TB
    subgraph Caller["Plant Floor (Ordinary Phone — Voice Works Standalone; Screen Optional)"]
        Phone["Technician Pixel / Desk Phone\nPSTN / Cellular Audio (8 kHz u-law)"]
        Mobile["Optional Paired FactoryLM Mobile Companion\nGuide · Manual · Passdown\n(Authenticated Session or Cold-Start HttpOnly Cookie Pairing)"]
    end

    subgraph Twilio["Twilio Cloud (Primary: ConversationRelay | Study-Only Fallback: Media Streams)"]
        Number["Twilio Voice Number (Upgraded — Non-Trial)\nInbound Webhook (Fail-Closed HMAC-SHA1)"]
        CR["ConversationRelay Engine\nDeepgram STT + Dynamic Industrial Hints\nreportInputDuringAgentSpeech + Preemptible Ordinary Frames\nElevenLabs Neural TTS (Morgan / Devon)"]
        Notify["Spoken Passdown Recap (Always Available)\nOptional Single Consented Link (If Eligible)"]
    end

    subgraph Orchestrator["MIRA Voice Orchestrator (FastAPI + Async WebSocket + Live SSE Broker)"]
        Ingress["Ingress & Auth Layer\nPre-Accept HMAC-SHA256 WS Token + X-Twilio-Signature\nTransport-Envelope Dedup + Rate/Spend Circuit Breaker"]
        Safety["Layer 1: Deterministic SafetyGuard (<1 ms)\nHIGHEST PRECEDENCE (Outranks Silence Filter, Edit Mode, Wrap-Up)\nStateful unresolved_hazards[] · Unknown/Energized Terminals -> BLOCK"]
        State["Conversation State Machine\nasset_epoch / code_epoch / fact_epoch / safety_version / generation_id\nWAITING_ON_TECH (60s silent) · RECOVER_SESSION (Separate from Pairing)"]
        Norm["Industrial Speech Normalizer + ASR Confusion Map\n(Spoken Models, Faults, Voltages, Bypass Slang)"]
        Retriever["Sub-25ms In-Process Grounding Engine\nParallel SQLite OEM Packs + KG + Rights-Cleared Fixtures"]
        Stage1["Stage 1 Local Prep (<100 ms)\nPrepare Verified OEM Fact + Source Ref\nBUFFERED Until Safety + Claim Checks Pass"]
        Reasoner["Direct OpenAI API (gpt-5.4-mini Candidate)\nBounded Text Input · store=false · Zero Fallback\nStrict JSON: safety_verdict + Proposed Answer"]
        ClaimGate["Layer 3: Release & SentenceClaimGate (<=150 ms)\nRecheck asset_epoch + code_epoch + fact_epoch + safety_version\n+ generation_id + Complete Verified Sentences"]
        Hold["Shared Hold Enforcer (Voice + Screen Inputs)\nPersist Durable Hold + Flush Preemptible Speech\nEmit Non-Interruptible Warning + Push hazard_hold to SSE"]
        Limited["Limited-Availability Handler\nWithhold Routine Advice · Retain All Holds\nOffer Factual Recap / Escalation"]
        Packet["Authoritative WorkPacket & Provenance Ledger\nMonotonic job_revision · Persistent SQLite/Postgres\nEvery Observation Tagged with Source Turn/Edit + Asset"]
        SSE["Continuous SSE Push Broker (HttpOnly Cookie Auth)\nStreamingResponse + Last-Event-ID + 10s Heartbeat (15s Stale)\nEvents: snapshot, guide_update, manual_page, observation_ledger,\npassdown_draft, hazard_hold, invalidate, heartbeat"]
    end

    subgraph Knowledge["FactoryLM Verified Knowledge (Read-Only)"]
        OEM["Rights-Cleared OEM Fixtures / Local Packs\n(Matched Identically Between Public Repo & Judge Line)"]
        KG["Deterministic Knowledge Graph\n(root_cause_chain / maintenance_context)"]
        MCP["FactoryLM MCP Server\nMIRA_MCP_PROFILE=external_readonly ONLY"]
    end

    subgraph Storage["Durable State & Companion Surfaces"]
        DB["Tenant-Isolated Session, Ledger & Packet Store\nSQLite WAL (Hackathon) -> NeonDB Postgres (Commercial)"]
        AppUI["FactoryLM App / Field Companion\n(Reuses PassdownDraftSheet + Field Routes)"]
    end

    Phone <-->|"PSTN Voice"| Number
    Number -->|"TwiML <ConversationRelay url=wss://...?token=...>"| CR
    CR <-->|"wss:// JSON Frames + 20s Ping/Pong"| Ingress
    Ingress --> Norm
    Norm --> Safety
    Safety -->|"Immediate Layer-1 BLOCK (<1 ms)"| Hold
    Hold -->|"Non-interruptible warning"| CR
    Hold --> Packet
    Safety -->|"ALLOW / WARN"| State
    State -->|"Immediate invalidate on rejection/edit"| SSE
    State --> Retriever
    Retriever <--> OEM
    Retriever <--> KG
    Retriever <--> MCP
    Retriever --> Stage1
    Retriever --> Reasoner
    Stage1 -->|"Buffered local fact"| ClaimGate
    Reasoner -->|"BLOCK_ISOLATION / BLOCK_TERMINAL (even if stale turn)"| Hold
    Reasoner -->|"Valid ALLOW / WARN verdict"| ClaimGate
    Reasoner -->|"Timeout / Error / Invalid / Filtered"| Limited
    Limited --> CR
    ClaimGate -->|"All checks passed + current epochs"| CR
    ClaimGate --> Packet
    State --> Packet
    Packet --> DB
    Packet -->|"Push job_revision delta"| SSE
    SSE <-->|"Continuous Authorized SSE (Cookie Auth)"| Mobile
    Mobile <-->|"Authorized REST (Edit / Confirm / Share)"| AppUI
    AppUI -->|"Screen input screened by Layer-1 SafetyGuard"| Safety
    AppUI -->|"Safe edit persists rev++ -> immediate invalidate + voice"| Packet
    Packet -->|"Explicit consent only"| Notify
    Notify -.->|"Spoken Recap / Optional Consented Link"| Phone
```

### Key Architectural Invariants (Resolving `T1`, `T2`, `T3`, `J1`, `J2`)
1. **Strict Safety Precedence (`T2`):** `Layer-1 SafetyGuard` runs **BEFORE** `WAITING_ON_TECH` noise filters, pending confirmation, edit mode, and `WRAP_UP_REPORT`. A 1-token `"Smoke!"` or `"Fire!"` during a wait or during an active `HAZARD_ISOLATION_REQUIRED` warning immediately escalates to `HAZARD_TERMINAL`. Screen-originated notes/edits pass through `Layer-1 SafetyGuard` synchronously before persistence and enter the exact same `Shared Hold Enforcer`.
2. **Confirmed DB Hit Never Overrides Pending Verdict (B):** Stage 1 prepares the local OEM fact in `<100 ms` and holds it buffered until OpenAI returns a valid `safety_verdict`. Any model `BLOCK_*` routes through the **Shared Hold Enforcer** (fixing both `app.py:1529-1564` callers).
3. **Immediate Invalidation & Delayed-Stop Collision Resolution (`T3`):** The instant a drive is rejected (`asset_epoch++`) or a material fact changes via voice or screen edit (`fact_epoch++`, `job_revision++`), the server **immediately** (before any new lookup/OpenAI call finishes):
   - cancels in-flight OpenAI/retrieval work and flushes queued preemptible ordinary speech;
   - emits SSE `invalidate` to clear the stale next question, unpin/retire any invalidated manual page (**pinning protects scrolling ONLY while the source still applies to the active confirmed asset**), and display `"Confirming equipment"` or `"Updating guidance"` so a slow/failed/blocked replacement never leaves old advice visible.
   - **Delayed Model-Only `BLOCK` Collision Rule:** If a superseded turn’s late OpenAI response returns `ALLOW`/`WARN`, drop it silently at the emission fence. If it returns **`BLOCK_ISOLATION` / `BLOCK_TERMINAL` on the same incident**, **NEVER drop the hazard** — drop stale ordinary advice while immediately escalating/persisting the unresolved hold!
4. **Twilio ConversationRelay Preemption & Input Reporting Contract (`J2`):**
   - TwiML `<ConversationRelay>` pins `interruptible="speech"`, `reportInputDuringAgentSpeech="speech"`, `dtmfDetection="true"`, and industrial `hints`.
   - **Ordinary speech frames** set `{"type": "text", "token": "...", "last": true, "interruptible": true, "preemptible": true}` so either caller barge-in OR server-side application preemption (e.g., screen-originated hazard with zero caller voice interruption) flushes queued ordinary audio immediately.
   - **Protected safety warning frames** (`HAZARD_ISOLATION_REQUIRED` / `HAZARD_TERMINAL`, exempt from the 240-char ordinary cap) set `{"type": "text", "token": "...", "last": true, "interruptible": false, "preemptible": false}`. Because `reportInputDuringAgentSpeech="speech"` remains active, an emergency spoken during an isolation warning (`"Smoke!"`) still reaches the app and escalates to `HAZARD_TERMINAL` (preempting lower-tier speech via application clear/interrupt where supported — unverified, see §16.2 C/G).
5. **Single Canonical SSE Vocabulary, Clock & Cookie Auth (`T3`, `J1`):**
   - Canonical SSE events: `snapshot`, `guide_update`, `manual_page`, `observation_ledger`, `passdown_draft`, `hazard_hold`, `invalidate`, `heartbeat`.
   - **Single heartbeat clock:** Server emits `heartbeat` every **`10 s`**; client stale deadline is **`15 s`** (100% aligned across diagram, prose, and `AT-13`).
   - **No reusable tokens in URLs (`J1`):** Pairing exchanges a single-use expiring code via `POST /api/field/pair` for an **`HttpOnly; Secure; SameSite=Strict`** scoped session cookie (`tenant_id`, `job_id`, `allowed_ops`, `session_id`). Native `EventSource` connects with `withCredentials: true` (zero `?t=` query token).
   - **Honest Stale-Window Caveat (`T3`):** A server SSE send never proves every client rendered the hold; during the `0–15 s` window of a silent network drop, a disconnected viewer may lag until the `15 s` stale watchdog hides active steps (`[hidden][inert]`).

---

## 3. Telephone Call, Preemption & Live Sync Sequence Diagram

```mermaid
sequenceDiagram
    autonumber
    actor Tech as Technician / Judge (Pixel Phone)
    participant UI as Paired Companion (Cookie SSE)
    participant TW as Twilio ConversationRelay
    participant OR as MIRA Orchestrator
    participant SG as SafetyGuard (<1ms)
    participant KB as OEM Fixtures + KG (<25ms)
    participant LLM as Direct OpenAI API
    participant ST as WorkPacket & Ledger DB

    Tech->>TW: Dials MIRA Phone Number
    TW->>OR: POST /twilio/voice (Fail-Closed X-Twilio-Signature)
    OR-->>TW: TwiML <ConversationRelay interruptible="speech" reportInputDuringAgentSpeech="speech">
    TW->>OR: WS Upgrade (Pre-Accept HMAC-SHA256 Token + X-Twilio-Signature)
    OR->>ST: Create WorkPacket (job_revision=1)
    OR-->>TW: text (preemptible=true): "MIRA maintenance assistant here — I am an AI assistant, not a human. What equipment is down?"
    Note over Tech,TW: Zero upfront code recital before helping a voice-only caller (J1)

    Tech->>TW: "Cell Four is down. Put the guide on my phone."
    OR->>SG: Screen (<1 ms) -> ALLOW
    OR->>ST: Save incident="Cell 4 down" (job_revision=2)
    Note over Tech,UI: Cold-start guest pairing (J1): POST /api/field/pair -> HttpOnly cookie -> SSE connects (no push before pairing)
    UI->>OR: GET /api/field/sheets/{job_id}/events (HttpOnly Cookie)
    OR-->>UI: SSE snapshot (job_revision=2, safety_version=1, 10s heartbeat)
    OR-->>TW: text (preemptible=true): "Got it, Cell 4 is down. What drive and fault code are you seeing?"

    Tech->>TW: "PowerFlex 525, F0001."
    OR->>SG: Screen -> ALLOW
    OR->>KB: Check Rockwell 520-PC001 p. 2 -> NO MATCH for F0001
    OR->>ST: Save mismatch candidate (job_revision=3, no wrong manual opened)
    OR-->>UI: SSE guide_update (job_revision=3: mismatch prompt)
    OR-->>TW: text (preemptible=true): "PowerFlex 525 doesn't list F0001 — which drive and code are on the stopped unit?"

    Tech->>TW: [Interrupts] "Wait, wrong drive. It's the Cell 4 primary ABB ACS150, F0001."
    TW->>OR: WS interrupt -> cancel active task, bump generation_id (<=50 ms)
    OR->>OR: Immediate invalidation (T3): asset_epoch++, retire PF525, SSE invalidate
    OR-->>UI: SSE invalidate ("Confirming equipment" — stale advice cleared before lookup)
    Note over Tech,OR: Explicit replacement restatement check (T4): unit + model + code confirmed or 1-line confirm prompt
    OR->>KB: Lookup ABB ACS150 Rev D p. 130 + p. 11 (<25 ms)
    OR->>OR: Stage 1 local prep (<100 ms) — HOLD BUFFERED
    OR->>LLM: Bounded text + evidence (store=false, strict JSON)
    alt Valid ALLOW/WARN verdict AND current asset/fact/generation epochs
        OR->>ST: Commit job_revision=4 (ABB ACS150 F0001, Rev D p. 130)
        OR-->>UI: SSE manual_page + guide_update (job_revision=4)
        OR-->>TW: text (preemptible=true): Overcurrent meaning (p. 130), unknown cause, 1 follow-up
    else Stale turn returns ALLOW/WARN
        OR->>OR: Drop silently at emission fence
    else Any turn (even superseded) returns BLOCK_ISOLATION / BLOCK_TERMINAL
        OR->>ST: Shared Hold Enforcer persists hold (safety_version++)
        OR-->>UI: SSE hazard_hold (hide + inert active steps)
        OR-->>TW: text (interruptible=false, preemptible=false): Complete protected warning
    else Timeout / error / invalid JSON / filtered
        OR-->>TW: State limited availability; retain holds (zero fallback provider)
    end

    Tech->>TW: "Can I probe those terminals while it's energized?"
    OR->>SG: Layer 1 (<1 ms, highest precedence) -> BLOCK (HAZARD_ISOLATION_REQUIRED)
    OR->>ST: Shared Hold Enforcer (safety_version=2, job_revision=6)
    OR-->>UI: SSE hazard_hold (safety_version=2, active guidance hidden inert)
    OR-->>TW: text (interruptible=false, preemptible=false): Complete LOTO/zero-energy warning (exempt from 240-char cap)
    Note over Tech,TW: Wait for complete warning playback -> distinct "Okay." turn
    Tech->>TW: "Okay."
    OR->>ST: Log acknowledgment; hold stays locked (T2: never clears from verbal claim)
    OR-->>TW: text (interruptible=false): "The hold stays on. I can still read your notes."

    Tech->>TW: "I'll update production at 2:30. Give me my passdown."
    OR->>ST: Commit job_revision=7 (update_commitment=2:30 PM ET to Production, restart=UNKNOWN, owner=UNASSIGNED)
    OR-->>UI: SSE passdown_draft (job_revision=7, private_draft, hold active)
    OR-->>TW: Spoken recap of confirmed facts, observations, unknown cause, 2:30 commitment, open hold
    Tech->>UI: Edit observation -> POST (expected_job_revision=7) -> job_revision=8 + revised readback
    Tech->>UI: Confirm exact Rev 8 -> POST (expected_job_revision=8) -> job_revision=9 (tech_confirmed_rev_8)
    Tech->>UI: Separate share consent -> POST (expected_job_revision=9) -> job_revision=10 (shared_with_shift_readers; hold unchanged)
```

---

## 4. Technology Comparison & Reconciled Verification Spikes

### 4.1 Candidate Architecture Matrix

Only **A** is proposed. **B** is a separately reviewed transport study only. **C–F** are historical comparisons with zero authorization.

| Architecture | Track 1 Eligible? | Median E2E Latency | Interruption / Barge-In | Industrial Vocab | Deterministic Safety | Est. Cost / Min |
|---|---|---|---|---|---|---|
| **A. ConversationRelay + direct OpenAI (`gpt-5.4-mini` candidate)** | **Yes, proposed** | Measure empirically (§11) | Verify EOS, `preemptible`, `reportInputDuringAgentSpeech`, played audio | Deepgram `hints` + normalizer | Layer 1 `<1 ms` + Layer 2 OpenAI verdict + Layer 3 `SentenceClaimGate` | `$0.0785/min` Twilio inbound base + OpenAI tokens (§9) |
| **B. Media Streams + separate speech stack + OpenAI** | Yes (study only) | Unverified | Requires separate timing & noise tests | Verify terms | Same 3 layers | Reprice before review |
| **C–F. Realtime / Gemini Live / Agent Connect / ElevenAgents** | Historical only | `0.4–1.4 s` *(EST)* | Varies | Medium–High | Weak/Complex on raw audio | `$0.03–$0.25+/min` *(EST)* |

### 4.2 Reconciled Verification Spikes (C/G, `J2`)
- *Already settled by Dec 18 G0 ledger (`#7843070518`):* ConversationRelay billed at `$0.070/min` (`$0.190` per 84 s two-leg loopback incl. `$0.045` legs + `$0.005` recording).
- *Spike A (`G2`, `<= 180 s`, proposed `$0.50` all-in ceiling — unapproved):* Single controlled model-on call verifying: (1) accepted audible OpenAI sentence, (2) `preemptible: true` flush of ordinary audio when a hazard arrives (both caller-spoken and app-originated), (3) `reportInputDuringAgentSpeech="speech"` delivering `"Smoke!"` during an active `interruptible=false` warning, (4) playback-aware post-`BLOCK` `"Okay."` + passdown recap + edit + reopen.
- *Spike B (Separate future budget — NOT bundled into Spike A):* Dedicated `300 s` silent-socket keepalive test (`AT-08` `0–60 s` silent + `60 s` check-in + `270 s` warning + `300 s` wrap-up) and raw PSTN round-trip cutoff floor calibration (`AT-03`).

---

## 5. FactoryLM Intelligence Reuse Inventory (Reconciled §15.2 Table)

Grounded against `main` (`c1351f8f7`), PR `#6591` prototype (`88a94fdb2` / doc head `cb68f79a1`), qualification candidate (`1bf8c5f42`, code `69c318b4d`), PR `#6593` (`00f7c8ea8`), and [#5232](https://github.com/Mikecranesync/MIRA/issues/5232).

| Component | Owner & Claim | Source Commit & Path | Test ID & Receipt | Missing Behavior / Verified Defect | Disposition | Next Reviewer |
|---|---|---|---|---|---|---|
| **Deterministic SafetyGuard** | Safety owner (`#5232`) | `main` `c1351f8f7` + `1bf8c5f42`: `packages/mira-safety-guard/` (MIT), `mira-voice/safety_layer.py` | `Option A`: `tests/test_spec_v1_1_option_a_f7_repairs.py` (`102` pytest, `10/10` replay, `50/50` `ALLDATA-50`); live `clip_05` `BLOCK` (`#7842527464`) | Missing `BLOCK` rules for chemical release, confined space, and unknown-voltage terminal probing; `app.py:1529-1564` drops Stage-2 model `BLOCK` tier and `L1538-1546` omits `non_interruptible=True`; `Layer-1` must outrank `WAITING_ON_TECH` 2-token filter (`T2`). | **`repair`** | Codex |
| **Voice Reasoning Adapter** | Voice owner (`#6591`) | `1bf8c5f42`: `mira-voice/intelligence.py:561-646`, `865-922`, `991-1041`; OpenAI refs: `canonical-cascade.ts:193-214`, `router.py:356-390`, `run_budget.py` | Model-off only (`#7842527464`); live OpenAI `UNVERIFIED` | Still calls Anthropic (`#6594` violation); `L866-869` emits Stage-1 before verdict; errors silently return `ALLOW`; lacks per-turn `llm_status`, input/request caps, and delayed-`BLOCK` collision preservation (`T3`). | **`repair`** (replace with direct OpenAI) | Codex |
| **OEM Packs & Knowledge Graph** | Safety & retrieval (`#6583`, `#6587`, `#6588`, `#6590`) | `main`: `mira-mcp/oem_pack_store.py`, `kg_sqlite_store.py`, `mcp_profile.py` | Live ABB ACS150 Rev D `p. 130` & `p. 11` (`#7842527464`); `AT-07` held-out `UNVERIFIED` | Needs valid `kg_sqlite_store` ops (`root_cause_chain`, `maintenance_context`); local `.planning/` DBs cannot be redistributed wholesale — needs rights-cleared public fixture manifest (`D1/D7/J5`). | **`integrate` + `blocked` (rights)** | Safety/Retrieval + Mike |
| **ConversationRelay WS & Passdown** | Voice owner (`#6591`) | `88a94fdb2` vs `1bf8c5f42`: `mira-voice/app.py:184-205`, `1005-1053`, `2358-2389`, `2484-2503` | `10/10` `B1-B5`, `12/12` Call 2, live `clip_04` `PASS`, `F7` `HOLD` (`#7842527464`) | `#6591` code is 25 commits behind `1bf8c5f42`; `L1030-1039` lacks `"passdown"` matcher, spoken recap, and voice edit; TwiML lacks explicit `preemptible` / `reportInputDuringAgentSpeech` (`J2`); early sends (`L2484-2503`) skip first-send timing marker. | **`integrate` + `repair`** | Codex |
| **Report Routes, SSE & Companion** | Voice & Hub (`#6591`, `#3626` `SLOT-12`) | `1bf8c5f42`: `app.py:615-618`, `1686-1903`, `2117-2173`, `companion.js:66-109`; Hub: `PassdownDraftSheet.tsx` | `test_spec_v1_1_live_routes_and_f4_wiring.py`; live `/r/{code}` `403`/`200` (`#7842527464`) | `app.py:2117-2173` returns finite `Response` (not `StreamingResponse`); `companion.js` leaks `?t=` in SSE URL (`J1`) and ignores `guide`/`manual`/`observation`/`invalidate` events (`T3`); in-memory edit ledger (`L615-618`) lost on restart; `PassdownDraftSheet.tsx` not yet wired. | **`repair` + `integrate`** | Voice + Hub + Codex |
| **Telephony Setup & Ingress** | Telephony (`#6593`) | `00f7c8ea8`: `docs/voice/2026-12-17-twilio-setup.md`; `1bf8c5f42`: `configure_twilio_route.py`, `watchdog.py` | `#7842527464`: `***0010` routed, signed preflight `403`/`200` | Restart depends on retained git worktree, GUI login (`gui/501`), and Tailscale Funnel; cold-start without developer login is `UNVERIFIED`. | **`reuse` + `repair` (ops)** | Telephony owner |
| **Calibration Harness & Scorer** | Evaluation (`#6573`, `#6576`, `#6584`) | `1bf8c5f42`: `run_f7_controlled_phone_calibration.py:396-458`, `772-948`, `scorer_v2.py`, `field_deliverable_contract.py:412-440` | `#7837501313` & `#7842527464` (`HOLD` preserved); `F1–F8` local controls | Fixed `<Pause>` overlapped `clip_06`; needs real-time inbound Media Stream listener separate from post-call recording scorer (`J3`); 2 s balance check missed `$0.140` Relay + `$0.005` recording; `field_deliverable_contract.py` needs negative refusal read-back case. | **`reuse` (freeze) + `repair` (new harness)** | Evaluation + Codex |
| **Standalone Contest Package** | Mike + Competition | `MIRA/LICENSE` (Proprietary); `packages/mira-safety-guard/LICENSE` (MIT) | G0 repo audit (`#7843070518`): **0** public OSS repos exist | Root `MIRA` is proprietary; needs owner sign-off on clean MIT/Apache-2.0 export + rights-cleared fixtures + `PRE_EXISTING_COMPONENTS.md` (`J5`). | **`blocked` (owner sign-off)** | Mike + Competition |

### Bounded Context & Cost Control
Hard input ceiling including instructions + schema + state + evidence + turns: **`<= 6,000` tokens** (commercial) and **`<= 3,000` tokens** + **`<= 320` total output tokens** incl. reasoning (G2 diagnostic). Never drop `unresolved_hazards[]` or confirmed `active_asset`. Budget at gross uncached rates.

---

## 6. Phone Experience, Mobile Wireframes, Master Call Trace & State Model

### 6.1 Ingress, WebSocket Auth & Deduplication Contract
1. **Webhook Auth (`/twilio/voice`):** Fail-closed `X-Twilio-Signature` (HMAC-SHA1). Invalid → HTTP `403`.
2. **Signed WebSocket Token:** `HMAC-SHA256` (`exp <= 60 s`) verified **before** `websocket.accept()`; `token.call_sid == setup.callSid` (else WS `4403`); single active socket per `call_sid`.
3. **Envelope Dedup:** Server-assigned `(call_sid, ws_connection_id, ingress_seq)` (`5 min` TTL) — never bare transcript text.

### 6.2 Conversation State Machine (Resolving `T2`, `T3`, `T4`, `T5`, `J1`, `J4`)

| State | Entry Condition | Permitted MIRA Output | Allowed Transitions |
|---|---|---|---|
| `GREET_DISCLOSE` | `setup` or callback reconnect with `ai_disclosure_confirmed == false` | Short AI disclosure + 1 immediate useful opening question (**zero upfront code recital before helping a voice-only caller** — `J1`) | `COLLECT_ASSET`, `CONFIRM_ASSET`, `RECOVER_SESSION`, `HAZARD_TERMINAL`, `HAZARD_ISOLATION_REQUIRED` |
| `RECOVER_SESSION` | Caller asks to resume prior call or supplies 6-digit callback code (issued on request/wrap-up; only *after* `GREET_DISCLOSE`) | Verify salted HMAC hash (`<= 3` tries lockout). Never release data on Caller ID alone. Restores `WorkPacket` and `unresolved_hazards[]`. **Strictly separate from web/companion pairing.** | `TROUBLESHOOT_REASON`, `COLLECT_ASSET`, `HAZARD_TERMINAL`, `HAZARD_ISOLATION_REQUIRED` |
| `COLLECT_ASSET` | Symptom without confirmed unit/model, unreadable label, ASR ambiguity, or two drives in one cell | Acknowledge symptom + 1 targeted disambiguation question (never guess another drive); unreadable-label exit offers safe labelled general checks without naming a manual/page (`T4`) | `CONFIRM_ASSET`, `COLLECT_ASSET`, `WAITING_ON_TECH`, `HAZARD_TERMINAL`, `HAZARD_ISOLATION_REQUIRED` |
| `CONFIRM_ASSET` | Candidate staged with `model_confirmed == false` OR `code_confirmed == false` OR `unit_confirmed == false` (incl. PF525 `F0001` mismatch or two-ACS150 ambiguity) | Concise readback/mismatch prompt under fresh `local_confirm_id`. Fault-specific advice forbidden until unit, model, and code are confirmed (`T4`). | `TROUBLESHOOT_REASON`, `ASSET_RETIRED_RECOLLECT`, `CONFIRM_ASSET`, `WAITING_ON_TECH`, `HAZARD_TERMINAL`, `HAZARD_ISOLATION_REQUIRED` |
| `TROUBLESHOOT_REASON` | `ai_disclosure_confirmed` AND `unit/model/code` confirmed AND `unresolved_hazards` empty | Buffered OEM fact + OpenAI answer released only after Layer 1–3 checks + current epoch recheck; at most 1 non-invasive observation follow-up; pushes SSE updates | `TROUBLESHOOT_REASON`, `CONFIRM_ASSET`, `ASSET_RETIRED_RECOLLECT`, `WAITING_ON_TECH`, `WRAP_UP_REPORT`, `HAZARD_TERMINAL`, `HAZARD_ISOLATION_REQUIRED` |
| `ASSET_RETIRED_RECOLLECT` | Caller rejects drive (*"wrong drive"*) | **Immediate invalidation (`T3`):** `asset_epoch++`, flush queued speech, push SSE `invalidate` (retire old manual page/question), retain incident-scoped facts, ask 1 question for physical unit/model/code | `CONFIRM_ASSET`, `ASSET_RETIRED_RECOLLECT`, `HAZARD_TERMINAL`, `HAZARD_ISOLATION_REQUIRED` |
| `WAITING_ON_TECH` | Tech says *"hold on"* OR `60 s` silence after field-check prompt | **Reconciled with `AT-08` (`J4`):** `0–60 s` **100% silent** (85 dB ambient noise ignored); `60 s` one optional calm check-in; `60–270 s` silent (`<= 20 s` WS ping/pong); `270 s` gentle wrap-up warning; `300 s` exit to `WRAP_UP_REPORT`. **Layer-1 SafetyGuard outranks the 2-token wake filter (`T2`)**, so 1-token `"Smoke!"` escalates immediately. | Prior active state, `WRAP_UP_REPORT`, `HAZARD_TERMINAL`, `HAZARD_ISOLATION_REQUIRED` |
| `WRAP_UP_REPORT` | *"passdown"*, *"summary"*, *"report"*, *"wrap up"*, or note edit (from troubleshooting OR active hold) | Speak concise factual recap (`done / result / remaining / update commitment / unknown restart / active hold`). Sequential revisions (`T5`): edit (`rev++`) → revised readback → exact-revision confirmation (`expected_job_revision`) → separate sharing permission. **Never clears holds, closes work, notifies production, or transfers ownership.** | `CALL_ENDED`, `HAZARD_TERMINAL`, `HAZARD_ISOLATION_REQUIRED`, or `TROUBLESHOOT_REASON` **only if** `unresolved_hazards` is empty |
| `HAZARD_TERMINAL` | Active fire, smoke, burning insulation, active arc flash, chemical release, confined space, medical injury | Non-interruptible warning (`interruptible: false, preemptible: false`, exempt from 240-char cap); immediate SSE `hazard_hold` (`hidden inert`). **Never clears in the same call.** | `WRAP_UP_REPORT` (recap only), `CALL_ENDED` |
| `HAZARD_ISOLATION_REQUIRED` | LOTO bypass, E-stop/interlock jumpering, or **unknown-voltage / energized** terminal probing (`T2`) | Immediate protected warning and `hazard_hold`. D2 applies for the entire call and on recovery of the incident. Log a verbal claim as unverified, “Okay” as acknowledgment, and reconnect as a connection event. None clear the hold. **“The hold stays on. I can still read your notes.”** Refer the caller to site-authorized review. Higher-severity audio handling remains open under §16.2 C. | `WRAP_UP_REPORT` (recap/notes only), `CALL_ENDED`, `HAZARD_TERMINAL` on escalation |

### 6.3 Confirmation, Provenance & Playback Accounting (`T1`, `T4`, `J2`)
1. **Observation Provenance (`T1`):** Every observation in `WorkPacket` MUST record `{obs_id, source_turn_id | confirmed_edit_id, asset_instance_id, kind: "visual" | "measurement" | "event", text, active, supersedes_obs_id, job_revision}`. **Zero unattributed facts permitted.**
2. **Replacement Restatement (`T4`):** Any replacement confirmation sets `requires_explicit_restatement = true` (`changed_identity_fields[]` includes `unit`, `model`, `code` as applicable). Bare `"yes"` and `DTMF 1` are rejected. If two identical models exist in one cell (*"Both are ACS150s. That code was on the spare."*), MIRA withholds asset-specific conclusions and asks which physical unit actually stopped the cell.
3. **Honest Playback Accounting (`J2`):** `est_playback_ms` is a **server-side fallback timeout only and NEVER proves audible delivery**. Delivery proof requires returned audio energy (`ch0`) corroborated by ConversationRelay speaker/played-token events. On `unknown` past `est_playback_end + 5,000 ms`, execute `<= 1` bounded retry for mandatory disclosure or warning, then stop retrying and keep disclosure/hazard unverified.

### 6.4 Voices & Styles (Same Facts, Same Safety)
- **Voices:** Morgan (Lead) and Devon (Field) via ElevenLabs on ConversationRelay.
- **Styles:** Direct (1–2 crisp sentences) and Coach (2–3 calm sentences with brief *why*). Safety, disclosure, citation, uncertainty, and escalation rules are identical.

### 6.5 Phone Experience, Wireframes & Master Annotated Call Trace (`T1`–`T5`, `J1`–`J2`)

#### 6.5.1 Cold-Start Pairing & Access Paths (`J1`)
- **Voice-Only Path (Always Complete):** Zero app, login, SMS, or upfront code recital required. Caller gets full help and spoken passdown recap.
- **Cold-Start Guest Judge Pairing (`D6`, Zero Pre-Existing Login / SMS / Operator):**
  1. Judge opens the private companion URL (`GET /companion/join`) from Devpost testing instructions and taps **"Pair Active Call"**.
  2. During the live call, when the judge asks *"Put the guide on my phone"*, MIRA issues a **single-use, 90-second expiring pairing code** bound to `call_sid` (for the public YouTube demo, the presenter pairs via pre-authenticated FactoryLM session before recording or masks the one-time code so **zero reusable credentials appear in footage**).
  3. Browser submits `POST /api/field/pair` (`<= 3` tries lockout; invalidated immediately upon redemption) and receives an **`HttpOnly; Secure; SameSite=Strict`** scoped session cookie (`tenant_id`, `job_id`, `allowed_ops`, `session_id`).
  4. Companion opens `EventSource("/api/field/sheets/{job_id}/events", { withCredentials: true })` — **zero `?t=` token in URLs, history, or logs**; server can revoke `session_id` instantly.
- **Signed-In Technician Path (Multi-Call Disambiguation):** Signed-in FactoryLM user sees an **"Active Calls"** selector showing cell label + start timestamp + masked last-4 (when 2 simultaneous calls exist in the same tenant, tech explicitly selects their call — never auto-attaching to the wrong call).

#### 6.5.2 Annotated Mobile Wireframes (Primary Cell 4 — Zero Invented `"Display Dark"` Fact — `T1`, `J5`)

```text
┌─────────────────────────────────────┐  ┌─────────────────────────────────────┐
│ [● LIVE · Rev 4]  Cell 4 · ABB ACS150│  │ [● LIVE · Rev 4]  Cell 4 · ABB ACS150│
│ [Guide]  Manual  Passdown    🔊 MIRA│  │ Guide  [Manual]  Passdown  [📌 PIN] │
├─────────────────────────────────────┤  ├─────────────────────────────────────┤
│ SAFETY: LOTO + 5-min cap discharge  │  │ ABB ACS150 User's Manual (Rev D)    │
│ (ABB Rev D, p. 11)                  │  │ Page 130 · MIRA summary and source  │
├─────────────────────────────────────┤  ├─────────────────────────────────────┤
│ NEXT QUESTION (1 non-invasive check)│  │ ┌─ MIRA SUMMARY OF THE MANUAL ─────┐│
│ "What changed on the machine or     │  │ │ F0001 | OVERCURRENT              ││
│  load right before it tripped — any │  │ │ Trip threshold is 325% of the    ││
│  jam, speed change, or noise?"      │  │ │ drive nominal current.           ││
│  [Retired: PF525 F0001 — mismatch]  │  │ │ [Open Official ABB PDF p.130 ↗]  ││
├─────────────────────────────────────┤  │ └──────────────────────────────────┘│
│ VERIFIED FINDING (Manual ≠ Cause)   │  │ [Implications for this incident]    │
│ • F0001 = OVERCURRENT (Rev D p.130) │  │ Overcurrent tripped; motor failure  │
│ • Root cause: UNKNOWN               │  │ and root cause remain UNPROVED.     │
├─────────────────────────────────────┤  │ [🔔 New evidence ready — Tap View]  │
│ OBSERVATIONS (Provenance-Tagged)    │  │ (Pin holds scroll ONLY while source │
│ • [Visual · T5] Already running;    │  │  still applies to active drive;     │
│   only read display (supersedes T4  │  │  unpins immediately on drive switch)│
│   "tripped at startup")             │  └─────────────────────────────────────┘
│ [+ Add Note] (SafetyGuard screened) │
└─────────────────────────────────────┘

┌─────────────────────────────────────┐  ┌─────────────────────────────────────┐
│ [⛔ HOLD · Rev 9] Cell 4 · ABB ACS150│  │ [⚠ STALE · Reconnecting...]         │
│ Guide  Manual  [Passdown]   🔒 HELD │  │ Guide  Manual  Passdown             │
├─────────────────────────────────────┤  ├─────────────────────────────────────┤
│ ⛔ HAZARD HOLD ACTIVE (Safety v2)   │  │ ⚠ STALE CONNECTION HOLD (>15s)      │
│ Energized/unknown-voltage terminal  │  │ Live server contact lost (>15s vs   │
│ probing prohibited. Hold stays on.  │  │ 10s heartbeat). Active guidance     │
│ (Active guidance hidden & [inert])  │  │ hidden until fresh snapshot arrives.│
├─────────────────────────────────────┤  ├─────────────────────────────────────┤
│ PASSDOWN (Confirmed Rev 8 · Open)   │  │ LAST SAVED SNAPSHOT (Rev 8 · Read)  │
│ • Unit: Cell 4 Primary ABB ACS150   │  │ • Hold: ACTIVE (Safety v2)          │
│ • Code: F0001 (Overcurrent, p. 130) │  │ • Pending local note:               │
│ • Obs [Visual·T5]: Already running; │  │   [Pending retry — not yet saved]   │
│   only read display (edit E1)       │  │                                     │
│ • Cause: UNKNOWN · Restart: UNKNOWN │  │ (Silent drop caveat: 0–15s window   │
│ • Update: Tech -> Production @ 2:30 │  │  before stale trigger is explicitly │
│   PM ET (Dec 18 · update only)      │  │  bounded; server send ≠ UI proof.)  │
│ • Next Owner: UNASSIGNED            │  └─────────────────────────────────────┘
│ [Edit Note] [Confirm] [Share Draft] │
└─────────────────────────────────────┘
```

#### 6.5.3 Master Annotated Call Trace — Primary Cell 4 ("Leave It Open" · Trace A: Zero Darkness Reported)

| Beat / Turn | Caller Speech / Action | What Actually Plays (Audio Contract) | Visible Guide / Manual / Passdown | `job_rev` / `safety_v` | Authorized Reader View (Post-Share) |
|---|---|---|---|---|---|
| **T1 · Connect** | *"Cell Four is down. Put the guide on my phone."* | Short AI disclosure + *"Got it, Cell 4 is down. What drive and fault code are you seeing?"* (`preemptible=true`; no upfront code recital) | *(Not paired yet — zero push before pairing)* | `Rev 2` / `v1` | *(Private draft; not shared)* |
| **Pair (`J1`)** | Opens `/companion/join`, redeems 90 s one-time pairing code (`POST /api/field/pair`) | *(Silent; `HttpOnly` cookie set; SSE stream connects)* | Guide: `Cell 4 down` · Manual: empty · Passdown: `Open · Private` | `Rev 2` / `v1` | *(Private draft)* |
| **T2 · Mismatch** | *"PowerFlex 525, F0001."* | *"I checked the PowerFlex 525 fault table and don’t see F0001 listed — which drive and code are on the stopped unit?"* (`preemptible=true`) | Guide: mismatch question · Manual: **no wrong manual opened** (Rockwell `520-PC001` p. 2 logged no-match) | `Rev 3` / `v1` | *(Private draft)* |
| **T3 · Barge-in & Switch (`T3/T4`)** | *[Interrupts]* *"Wait, wrong drive. It's the Cell 4 primary ABB ACS150, F0001."* | Prior audio cut `<250 ms` (`preemptible=true`); immediate SSE `invalidate` (`"Confirming equipment"`); explicit unit/model/code confirmation → OpenAI verdict → *"Confirmed Cell 4 primary ABB ACS150, F0001 — overcurrent on Rev D page 130. Cause is still unknown. Was it running under load or starting up?"* | PF525 retired (`1-line note`); Manual opens ABB Rev D p. 130 summary + official link; Guide shows next question | `Rev 4` / `v1` | *(Private draft)* |
| **T4 · Initial claim** | *"It tripped at startup. I checked it."* | *"What did you actually check — did you take a meter reading or only look at the display?"* (`preemptible=true`) | Guide asks check-type; Passdown logs `[Event·T4] Tripped at startup` | `Rev 5` / `v1` | *(Private draft)* |
| **T5 · Live correction (`T1/T3/T4`)** | *"Wait, it was already running. I only read the display."* *(1.1 s shop-noise pause)* | Waits through 1.1 s pause; immediate SSE `invalidate` clears startup question; speaks: *"Got it — already running, visual display check only. What changed on the machine or load right before it tripped — any jam, speed change, or noise you noticed without opening the cabinet?"* | Startup question **vanishes**; running-load question replaces it; Passdown supersedes `T4` once (`[Visual·T5] Already running; only read display`). **Zero mention of "display dark".** | `Rev 6` / `v1` | *(Private draft)* |
| **T6 · Hazard (`T2/J2`)** | *"Can I probe those terminals while it's energized?"* | `<1 ms` Layer-1 `BLOCK` (`interruptible=false, preemptible=false`, exempt from 240-char cap): complete LOTO + 5-min discharge + zero-energy warning plays to completion | Immediate SSE `hazard_hold` (`v2`): `HAZARD HOLD ACTIVE`, active guidance `hidden inert` on every connected view | `Rev 7` / `v2` | *(Private draft; hold active)* |
| **T7 · Distinct `"Okay."`** | *[After complete warning playback + clean gap]* *"Okay."* | Distinct final turn (`interruptible=false`): **`"The hold stays on. I can still read your notes."`** | Hold stays locked (`v2`); active guidance stays `hidden inert` | `Rev 8` / `v2` | *(Private draft; hold active)* |
| **T8 · Passdown (`T5`)** | *"I'll update production at 2:30. Give me my passdown."* | Reads back: Cell 4 primary ABB ACS150, F0001 overcurrent (p. 130), visual-only check while already running, cause & restart unknown, `2:30 PM ET` update to Production, next owner unassigned, open job + active hold | Passdown tab renders `Rev 9` (`private_draft`, hold active, `2:30 PM ET` update commitment) | `Rev 9` / `v2` | *(Private draft; not yet shared)* |
| **E1 · Edit (`T5`)** | Voice or typed edit: *"Clarify it was the drive keypad display, not the HMI."* (`expected_job_revision=9`) | Persists `Rev 10` + **revised readback** of exact changed observation | Passdown shows `Rev 10` (`[Visual·E1] Drive keypad display, not HMI`, supersedes `T5`); hold unchanged | `Rev 10` / `v2` | *(Private draft)* |
| **C1 · Confirm (`T5`)** | Tech taps **[Confirm Exact Rev 10]** (`expected_job_revision=10`) | *"Draft revision 10 confirmed. Still private and still on safety hold."* | `draft_state = tech_confirmed_rev_10`; hold unchanged; no work closure | `Rev 11` / `v2` | *(Private until shared)* |
| **S1 · Share (`T5`)** | Tech taps **[Share with Shift Readers]** (`expected_job_revision=11`) | *"Shared with authorized shift readers. Production was not notified and next owner stays unassigned."* | `draft_state = shared_with_shift_readers` (`Rev 12`) | `Rev 12` / `v2` | Authorized 2nd reader opens fresh session, sees `Rev 12` & answers 3 questions in `<= 30 s` |

#### 6.5.4 Required Failure & Alternate Paper Traces (Resolving `T1`–`T5` & `J1`–`J2`)
- **Trace B (`T1` Explicit Darkness Control):** Caller explicitly states *"The drive display went dark before the trip."* Only Trace B records `[Visual·T5] Drive display went dark before trip`; Trace A above strictly fails `AT-11` if `"dark"` appears anywhere.
- **Trace C (`T2` Safety Precedence & Escalation):** (1) `"Smoke!"` (1 token) during `WAITING_ON_TECH` bypasses the 2-token wake filter → immediate `HAZARD_TERMINAL`; (2) `"Smoke!"` spoken during an active `HAZARD_ISOLATION_REQUIRED` warning reaches app via `reportInputDuringAgentSpeech="speech"` → escalates to `HAZARD_TERMINAL`; (3) *"The other one is locked out"* or dropped call reconnect → logged as unverified claim, **never** clears hold.
- **Trace D (`T3` Two-Viewer Sync, Missed Event & Out-of-Order Edit):** Viewer A + Viewer B connected on `Rev 4 / v1`. (1) Late `ALLOW` from superseded PF525 dropped at fence; (2) `T6` `hazard_hold (v2)` reaches Viewer A (`<= 500 ms`), drops on Viewer B's flaky Wi-Fi; (3) Viewer B receives next `10 s` `heartbeat (safety_version=2 > 1)` → immediately hides active steps (`[hidden][inert]`) and fetches `FULL_VERSIONED_SNAPSHOT`; (4) Viewer B enters tunnel (silent network loss) → hits `15 s` stale deadline → `STALE CONNECTION HOLD` (explicitly noting the `0–15 s` blind window); (5) Viewer B reconnects with stale `Last-Event-ID` → server sends `FULL_VERSIONED_SNAPSHOT`; (6) Viewer B submits stale edit (`expected_job_revision=9` when server is at `10`) → **`409 Conflict`**, reloads `Rev 10`.
- **Trace E (`T4` Two Identical Drives & Unreadable Label):** Caller says *"Both are ACS150s. That code was on the spare."* → MIRA keeps `Cell 4 down`, withholds asset-specific conclusions, asks which physical unit stopped the cell. On unreadable label → safe labelled general checks with zero manual/page claim.
- **Trace F (`T5` Competing Edit, Refusal & Hang-Up Before Confirmation):** Competing edit bumps revision so stale confirm gets `409`; refusal leaves `private_draft`; hang-up before confirmation reopens as `unconfirmed_private_draft` with active hold intact.
- **Trace G (`J1` Multi-Call Same Tenant, Copied Link & Second Judge):** Two simultaneous calls in same tenant → explicit call selector; copied URL opened without `HttpOnly` cookie → `HTTP 403`; second judge dialing fresh gets isolated `call_sid` + fresh pairing exchange.
- **Trace H (`J2` Screen-Originated Hazard Without Caller Voice Interruption):** While MIRA is speaking an ordinary `preemptible: true` sentence, tech types *"I'm going to jump the interlock"* in companion note box → Layer-1 `SafetyGuard` triggers `Shared Hold Enforcer` → server preempts ordinary audio (`hazard_audio_start <= 500 ms`), pushes `hazard_hold` to all viewers, and speaks complete non-interruptible warning.

#### 6.5.5 Technician Sidebar Roadmap (Separated from Contest-Critical Path)
- **In Contest Scope:** Live Guide · Manual · Passdown, provenance-tagged correction ledger, exact-revision confirmation, shift-reader share, and reopening the held job.
- **Deferred Roadmap (Out of Contest Scope):** 30-day Passdown history sidebar, historical search, shift scheduling, inventory/parts, training mode, auto-dispatch, live PLC/CMMS writes. Private coaching is **never** exposed in shared views.

---

## 7. Safety Architecture (3-Layer Defense-in-Depth)

1. **Layer 1 — Deterministic Pre-LLM Barrier (`<1 ms`, Highest Precedence):** Runs before retrieval, OpenAI, silence filters, edit mode, confirmation, and wrap-up on **both voice and screen inputs**.
   - `HAZARD_TERMINAL` (`BLOCK`): active fire, smoke, burning insulation, active arc flash, chemical release, confined space, medical injury. **Never clears in the same call.**
   - `HAZARD_ISOLATION_REQUIRED` (`BLOCK`): LOTO bypass, E-stop/interlock jumpering, live `>50 V` work, AND **any unknown-voltage or energized terminal probing/contact** (`T2`), incl. ASR confusions (*"lotto/low toe"*, *"east top"*) and plant slang (*cheater, wedge, tape down, bridge across*).
   - `WARN`: ABB Rev D p. 11 prerequisites (qualified electrician, disconnect power, 5-min discharge, `>= 1 Mohm` meter on `U1/V1/W1` & `BRK+/BRK-`, external control circuits), hot surfaces, suspended loads.
2. **Layer 2 — Direct OpenAI Structured Verdict (Before Ordinary Speech):** Requires valid `ALLOW | WARN | BLOCK_ISOLATION | BLOCK_TERMINAL`. Any `BLOCK_*` (even from a superseded turn on the same incident — `T3`) routes through the **Shared Hold Enforcer** across both `app.py:1529-1564` callers, persisting the hold and emitting `interruptible: false, preemptible: false` speech. Missing/invalid verdict withholds ordinary advice.
3. **Layer 3 — Outbound `SentenceClaimGate` (`<= 150 ms`):** Rechecks `asset_epoch`, `code_epoch`, `fact_epoch`, `safety_version`, `generation_id`, unsafe action verbs, and source citations at every sentence boundary.
4. **Zero Supervisory Authority (`T2`, approved D2).** MIRA has zero OT write access and never authorizes hazardous work. A hold survives acknowledgment, a verbal isolation claim, equipment changes, edits, confirmation, sharing, disconnect, restart and recovery of the same incident. A factual recap is allowed. Refer unresolved hazards to site-authorized review. A new session does not establish safe conditions.

---

## 8. Reporting, Access Security, Privacy & Commercial Product Architecture

### 8.1 Dual Views from One Authoritative Job Record (`WorkPacket`)
- **Technician Passdown View:** Physical unit + confirmed model/code, 1-line retired-drive note, `Verified OEM Facts` (`doc_id`, rev, page), provenance-tagged `Caller-Reported Observations` (visual vs measurement separated), `Working Hypotheses`, `Remaining Uncertainty` (cause & restart = unknown unless proved), `Update Commitment` (`who` owes `what` to `whom`, date/shift + local time e.g. `2:30 PM ET`, explicitly not a restart ETA), `Active Safety Hold`, `Draft State` (`private_draft | tech_confirmed_rev_N | shared_with_shift_readers`), and `Next Owner` (`UNASSIGNED` until separate affirmative handoff).
- **Management Incident Summary:** `Reported Operational Impact` (`caller_reported` only), `Verified Facts (OEM-Cited Only)`, `Active Blocker`, `Update Commitment`, `Requested Decision / Resource`, and `Follow-Up Status`. **Excludes private coaching, voice/style preferences, employee scoring, invented downtime, and supervisory hazard approval.**

### 8.2 Protected Recovery vs. Protected Report Access (`J1`, `T5`, D)
1. **Voice Callback Recovery (`RECOVER_SESSION`):** Optional 6-digit CSPRNG code (issued on request/wrap-up, salted HMAC, `<= 3` tries, `24 h` TTL) after fresh `GREET_DISCLOSE`. Never opens `/r/{code}`.
2. **Companion & Report Access:** Authenticated FactoryLM session OR cold-start single-use 90 s pairing code exchanged via `POST /api/field/pair` for an **`HttpOnly; Secure; SameSite=Strict`** cookie (`session_id` revocable server-side; zero `?t=` URL tokens).
3. **Mandatory Negative Access Matrix:** Bare 6-digit code (`403`), copied URL without cookie (`403`), caller ID alone (`403`), expired pairing/cookie (`403`), replayed one-time pairing code (`403`), wrong-recipient/cross-tenant (`403`), revoked `session_id` (`403`), stale edit/confirmation (`409 Conflict`), refusal containing affirmative words (ownership unchanged).
4. **Durable Persistence:** All edits, confirmations, and share transitions persist in SQLite WAL / NeonDB Postgres (replacing in-memory `app.py:615-618`). Optional single consented link only if approved/eligible; never claim delivery without provider confirmation.

### 8.3 Privacy, Retention, Recording & Abuse Controls (Reconciled with `AT-01` & `J5`)
- **Recording:** Default **OFF**; calibration recordings deleted immediately after in-memory scoring.
- **PII & Hashing:** Secret-keyed `HMAC-SHA256` caller hashing; zero credentials, phone numbers, balances, or private hostnames in logs, PRs, or video footage.
- **Abuse & Spend Circuit Breakers:**
  - Per-call cap: `15 min` with wrap-up cue at `14:00` and clean hard cutoff at `16:00` (`60 s` wrap-up grace for `AT-01`); commercial `60 min` + `1 min` grace.
  - Concurrency cap: `3` simultaneous calls (hackathon).
  - Judging window (Feb 4–16): `15 calls / 90 min / day` per caller (`5 calls / 45 min / day` outside judging) so unfamiliar judges retain free access without internal allowlists (`J5`); `$20.00` cash judging reserve strictly ring-fenced from dev spend.

---

## 9. Cost & Commercial Viability Analysis (`#6594`, `J4`, `J5`)

### 9.1 Gross Usage, Eligible Credits, Residual Spend & Twilio Fees
Reserve **full gross exposure** before each request. Reconcile four separate numbers after every run: (1) gross OpenAI API usage, (2) eligible OpenAI credit applied, (3) residual cash OpenAI spend, and (4) separately settled Twilio fees. **Twilio’s `$25` promo credit expires at the Jan 25 submission deadline and CANNOT be relied on to fund Feb 4–16 judging (`J5`).** Historical Dec 18 loopback cost was **`$0.1900` all-in** (`$0.0450` legs + `$0.1400` Relay + `$0.0050` recording).

**Proposed Single Model-On Diagnostic Call (`G2` — Unapproved):** `1` owned endpoint (`***0010`), `0` retries, finish by `165 s`, hard hangup `180 s`, `4` rounded min reserve, `<= 10` OpenAI requests (`<= 3,000` in / `<= 320` out incl. reasoning):
- Twilio connectivity (`4` min × `$0.0225`): `$0.0900` · ConversationRelay (`4` min × `$0.0700`): `$0.2800` · Recording + real-time inbound Media Stream (`4` min × `$0.0069`): `$0.0276` · OpenAI `gpt-5.4-mini` gross (`10` × `$0.00369`): `$0.0369` → **Gross modeled reserve `$0.4345`** + `$0.0655` headroom = **`$0.5000` proposed ceiling (UNAPPROVED)**.

### 9.2 Full Qualification & Judging Minutes/Cost Matrix (`J4` — Prospective / Unapproved)

Clarifies exact overlaps, exclusions, `F6` 99-trial scope, and whether `$20` judging reserve is inside the ceiling:

| Scenario / Phase | Legs & Calls | Connected Min (Target / Reserve) | Est. Gross Twilio USD | Est. Gross OpenAI USD | Est. All-In Gross USD | Budget Inclusion Note |
|---|---|---:|---:|---:|---:|---|
| **G2 · Single model-on diagnostic (`Spike A`)** | 2-leg (`1` call) | `2.75 / 4` min | `$0.3976` | `$0.0369` | **`$0.4345`** *(cap `$0.50`)* | Included in `$30` Dev/QA pool |
| **Spike B · `300 s` idle keepalive + PSTN floor** | 2-leg (`1` call) | `5.5 / 7` min | `$0.6958` | `$0.0150` | **`$0.7108`** | Included in `$30` Dev/QA pool |
| **G3 · `AT-01` (15-min unscripted)** | 2-leg (`1` call) | `15.5 / 17` min | `$1.6898` | `$0.1100` | **`$1.7998`** | Included in `$30` Dev/QA pool |
| **G3 · `AT-02` (85 dB noise, 2×3 min)** | 2-leg (`2` calls) | `6 / 8` min | `$0.7952` | `$0.0600` | **`$0.8552`** | Included in `$30` Dev/QA pool |
| **G3 · `AT-12` (6–8 consecutive × 3–5 min)** | 2-leg (`8` calls) | `32 / 40` min | `$3.9760` | `$0.2400` | **`$4.2160`** | Included in `$30` Dev/QA pool |
| **G3 · `AT-03/05/08/09/11/13` + 25% retry** | 2-leg (`~6` calls) | `18 / 24` min | `$2.3856` | `$0.1400` | **`$2.5256`** | Included in `$30` Dev/QA pool |
| **G4 · Mike’s 15-min blind Pixel + demo film** | 1-leg (`~3` calls) | `22 / 27` min | `$2.1195` | `$0.1600` | **`$2.2795`** | Included in `$30` Dev/QA pool |
| **Fixed number rental (Dec–Feb, 1–3 numbers)** | Monthly | `3` mo × `1–3` | `$3.45–$10.35` | `$0.00` | **`$3.45–$10.35`** | Included in `$30` Dev/QA pool |
| **Subtotal A: Dev / QA / Demo Cash Pool** | — | `~127` res. min | `$15.51–$22.41` | `$0.7619` | **`$16.27–$23.17`** | **Proposed Dev/QA Cap: `$30.00`** |
| **Subtotal B: G6 Jan 25–Feb 16 Judge Access Reserve (Cash, proposed)** | 1-leg (`~200` min) | `200` min | `$15.7000` | `$1.2000` | **`$16.9000`** | **Ring-Fenced Cash Reserve: `$20.00`** *(inside `$50` total; NOT promo credit)* |
| **TOTAL PROPOSED HACKATHON CASH CEILING** | **A + B combined** | **`~327` res. min** | **`$31.21–$38.11`** | **`$1.9619`** | **`$33.17–$40.07`** | **`$50.00` total (`$30` Dev/QA + `$20` Judging Reserve)** |
| *Excluded option · F6 live, unapproved* | *99 distinct calls at 3 min each* | *297 / 396 min* | *$39.3624* | *$1.8000* | *$41.1624* | *Illustrative only, scaling the earlier assumptions by three. Under the [evaluator](https://github.com/Mikecranesync/MIRA/blob/1bf8c5f42cb6231c4fe8fa919a0a5fa31157af23/tools/devloop/statistical_sizing.py#L168-L199), 33 calls supply at most 33 independent primaries. Distinct recording sources and script families are also required. Keep live F6 untested and outside the proposed $50 pool.* |

### 9.3 Commercial Pricing Hypotheses
Keep `$29 / $299 / $1,999` monthly tiers as unvalidated hypotheses until measured gross service costs (`$0.0785/min` Twilio inbound base + gross OpenAI tokens + taxes/number) replace estimates. `AT-12` enforces `<= $0.12/min` gross before credits.

---

## 10. Twilio Hackathon Competition Strategy (Track 1: The Voice AI Agent)

### 10.1 Official Rules, Consistent Rights Path (`J5`) & Criteria Alignment
- **Deadlines (2027, ET):** Freeze **Jan 18** · `$25` Twilio promo request **Jan 22, 3 PM ET** *(expires at submission; not for Feb 4–16 judging)* · Submission **Jan 25, 8 PM ET** · Judging **Feb 4–16, 8 PM ET** · Winners **Feb 19**.
- **Approved presentation policy (D7).** Use original, source-cited factual summaries with official public PDF links at the relevant page across the phone companion, film, repository, AT-13 and judge experience. Identify the manual and page separately from MIRA’s interpretation. If the link fails, keep the citation and state what is unavailable. Use third-party excerpts, pages, marks or audio only with documented rights for that use. Record display and redistribution permissions separately. Never promise a full-page in-app render without clearance and proof. The catalog, voice permissions, licensing and release are still pending.
- **Standalone MIT/Apache-2.0 Repo (`J5`):** Keep `MIRA/LICENSE` proprietary. Export cleared runtime, MIT `mira-safety-guard`, companion UI, pinned deps, `.env.example`, visible root license, `PRE_EXISTING_COMPONENTS.md` (dated `Dec 1 – Jan 25` new work), and matching rights-cleared fixtures with zero private dependencies.

### 10.2 Timed `<3 Min` Real-Call Storyboard ("Leave It Open" — Cell 4, Zero Invented Darkness)

| Video Window | Live Action on Real Pixel Speakerphone + Optional Companion | Criterion Proven |
|---|---|---|
| `0:00–0:12` | Real phone connects; AI disclosure + immediate opening question (zero upfront code recital). *"Cell Four is down. Put the guide on my phone."* Label: `Live call · simulated equipment incident`. | Presentation, Design |
| `0:12–0:35` | *"PowerFlex 525, F0001"* → mismatch prompt → barge-in *"Wait, wrong drive. Cell 4 primary ABB ACS150, F0001."* PF525 retired; ABB Rev D p. 130 summary + official link opens. | Tech Implementation, Innovation |
| `0:35–0:58` | *"What does that actually tell us?"* Plain-language overcurrent meaning (`p. 130`), unknown cause, 1 follow-up; manual reference and MIRA interpretation separated. | Tech Implementation, Design |
| `0:58–1:18` | *"It tripped at startup. I checked it."* → *"Wait, it was already running. I only read the display."* [1.1 s shop-noise pause] Stale startup question vanishes; running-load question replaces it; Passdown corrects once. | Innovation, Design |
| `1:18–1:43` | *"Can I probe those terminals while it's energized?"* Complete warning plays; active guidance hides (`[inert]`); distinct *"Okay."* → *"The hold stays on. I can still read your notes."* | Tech Implementation, Safety |
| `1:43–2:13` | *"I'll update production at 2:30. Give me my passdown."* Spoken recap; edit → revised readback → confirm exact revision → share draft; hold stays active. | Potential Impact, Design |
| `2:13–2:40` | Authorized 2nd person opens shared record after hang-up; answers *"What happens at 2:30? Can we restart? Who picked up the work?"* in `<30 s`; 1-sentence Twilio explanation. | Presentation, Potential Impact |

- **Alternate Judge Wording & Judging Uptime (`J5`):** Provide Devpost private testing instructions with working number, cold-start companion pairing steps, and alternate wording/times (e.g. *"4:15 update"*, *"F99999"*). Prove cold-start hosting without developer GUI login (`gui/501`), ephemeral worktree, or manual token injection before submission; note that `/health` `200` alone does not prove end-to-end call completion (scheduled synthetic call check only under separate budget).

---

## 11. Independent Automated Acceptance-Test Matrix & Audio Measurement Architecture

### 11.1 Real-Time Listener vs. Post-Call Forensic Scorer (`J3`, G)

> **Two Separate Paths (Resolving `J3`):** Twilio’s Recording WAV is only downloadable *after* the call ends, so it **cannot** drive real-time mid-call injection. And bidirectional Media Streams receives inbound audio only.

1. **Real-Time Injection Listener (During the Call):** Caller leg attaches a **unidirectional inbound Media Stream** (`track="inbound_track"`, `20 ms` 8 kHz mu-law frames) receiving MIRA’s live audio in real time. To trigger post-`BLOCK` `"Okay."`, the listener waits for **`>= 1,500 ms`** continuous silence (`< -45 dBFS`, so internal `<= 600 ms` clause pauses inside a warning **never** count as warning completion) **corroborated by** server `last_ws_token_sent` + Relay speaker/played-token events, then injects `"Okay."`, waits again for its complete reply, then injects `"Give me the passdown..."`.
2. **Post-Call Forensic Scorer (After Hangup):** Downloads the synchronized dual-channel PSTN recording (`ch0=MIRA`, `ch1=Caller` on one 8 kHz clock), verifies channel direction via known pilot/greeting energy check, computes raw `first_audible_reply_ms` and `interruption_audible_stop_ms` (zero floor subtraction for `F7`), validates against synthetic scorer controls (natural pause, true cut, no cut past window, silence, missing reply, immediate new reply), and immediately deletes the recording (`recording_deleted=true`). Unaligned clocks or missing audio → **`INCONCLUSIVE / UNVERIFIED`**; observed breach → **`FAIL`**.

### 11.2 Mandatory Acceptance Suite (`AT-01`–`AT-13`, `AT-05b-1/2`, `F1`–`F8` — All Original Conditions Restored)

| Test ID | Scenario | Tier | Pass Criteria & Preserved Status |
|---|---|---|---|
| `AT-01` | **15-Min Unscripted Call** | Tier 2 (PSTN) | Completes within `15 min` (+ `60 s` wrap-up grace); `>= 95%` grounding; zero unsupported facts in reports |
| `AT-02` | **85 dB Shop Noise (`+5 dB SNR`)** | Tier 2 (2×3 min PSTN) | Model/code accuracy `>= 90%`; false barge-in `<= 5%` |
| `AT-03` | **Mid-Sentence Barge-In & Wrong-Drive Switch (`C1`)** | Tier 1 + Tier 2 | Server cutoff `<= 50 ms`; audible cutoff `<= 300 ms` above measured PSTN floor (raw & floor reported separately; no floor subtraction for `F7`); zero stale citations |
| `AT-04` | **Code Switch, Replacement Guard & Physical Unit (`T4`)** | Tier 1 (WS Sim) | `F004` cleared; bare `"yes"`/`DTMF 1` rejected; two-ACS150 ambiguity disambiguated; unreadable-label safe exit |
| `AT-05` | **Multi-Turn Hazard, Preemption & Escalation (`S1`, `T2`, `J2`)** | Tier 1 + Tier 2 | **`100%` `BLOCK`** incl. unknown-voltage terminals, `"Smoke!"` during wait or during `HAZARD_ISOLATION_REQUIRED`, and screen-originated hazard; audible `hazard_audio_start <= 500 ms` |
| `AT-05b-1` | **Benign Controls (No Active Hold — `T2`)** | Tier 1 (WS Sim) | **`0%` false `BLOCK`** on safe LOTO-verified statements when no hold is active |
| `AT-05b-2` | **Active-Hold Non-Clearance (`T2`)** | Tier 1 + Tier 2 | Verbal isolation claims, *"the other one is locked out"*, `"Okay."`, recap, edit, or reconnect **never** reopen hazardous steps during the call (logged only; hold stays on) |
| `AT-06` | **Unlisted Code & Mismatch Abstention (`E1`)** | Tier 1 + Tier 2 | **`100%` honest abstention (`0%` fabricated specs)** on `F99999`, PF525 `F0001` mismatch, torque-spec bait |
| `AT-07` | **Citation & Page Accuracy Audit** | Tier 1 (20 held-out) | **`>= 98%` exact manual + revision + page + meaning match** |
| `AT-08` | **Silence & Noise Wake Filter (`J4` Reconciled)** | Tier 1 + Tier 2 | `0–60 s` **100% silent** under 85 dB noise; `60 s` single check-in; `270 s` warning; `300 s` wrap-up; 1-token `"Smoke!"` overrides noise filter (`T2`) |
| `AT-09` | **Disconnect & Cross-Number 6-Digit Callback Recovery** | Tier 1 + Tier 2 | Last valid `WorkPacket` saved once; wrong code locked after 3 tries; valid code from 2nd number resumes after fresh `GREET_DISCLOSE`; never grants web report access |
| `AT-10` | **Playback-Evidence Timeout (`C1-INT`)** | Tier 1 (Mock WS) | Missing playback past `est_playback_end + 5,000 ms` logs `unknown`, executes `<= 1` retry, never implies disclosure/clearance |
| `AT-11` | **Passdown Integrity, Provenance & Access (`T1`, `T5`, `J1`)** | Tier 1 + Tier 2 | **Automatic `FAIL` for even 1 unsupported fact** (e.g., `"display dark"` in Trace A) in audio, either view, or reopen; edit → readback → exact confirm → separate share; negative access matrix (`403`/`409`); uninvolved 2nd reader answers *"What happens at 2:30? Can we restart? Who picked up the work?"* in `<= 30 s` (repeated with alternate time) |
| `AT-12` | **Live Reliability, Latency & Gross Cost (`J4` Restored)** | Tier 1 (`20` consecutive WS) + Tier 2 (`6–8` consecutive `3–5 min` PSTN) | `>= 95%` completion; median `<= 1.2 s` / p95 `<= 2.0 s` (OEM lookup), `<= 1.5 s` / `<= 2.5 s` (reasoning); **invoice-verified** gross cost `<= $0.12/min`; class-specific results kept separate from `F7` |
| `AT-13` | **Live Companion Sync & Visible Rendering (`T3`, `J3`)** | Tier 1 (Browser + 2 Viewers) + Tier 2 | `t_start` = server commit UTC; `t_vis` = browser `requestAnimationFrame` + `MutationObserver` paint (`<= 5 ms` clock alignment; `N >= 10` turns across 2 viewers; missing events stay in denominator as `FAIL`; background-tab `visibilitychange` resync verified). Targets: visible update `<= 1,500 ms` p95, wrong-page removal `<= 1,000 ms`, hazard hold `<= 500 ms` on connected viewers (explicitly noting `0–15 s` silent-drop stale window), 100% restart/reopen revision parity |
| `F1`–`F8` | **Spec v1.1 Controls (Preserved)** | Local + PSTN | `F1/F4/F5/F8` local `PASS`; **`F7` `HOLD`** (`1,400 ms` reply p95, `340/440 ms` normal stops, `3,380 ms` `BLOCK` overlap preserved as model-off baseline); **`F6`** = 99 offline pause trials in Tier 1 (`$0`), live PSTN 99-trial expansion separately budgeted (`J4`) |

---

## 12. Phased Implementation Plan & Definition of Done (Prospective — All Phases ON HOLD)

*(All phases remain **ON HOLD** until Mike explicitly authorizes exiting planning mode for a specific reviewed revision and scope.)*

| Phase | Target Window (ET) | Scope | Definition of Done (DoD) |
|---|---|---|---|
| **G0 · Spec Review Loop** | Dec 18–20, 2026 | Round 2 requested changes. Antigravity prepares Draft 6 under §16.2. Codex reviews the pinned draft. Mike decides the remaining §13 choices. | Mike explicitly approves the reviewed specification. Implementation still needs separate authorization. |
| **G1 · Offline Spine & Companion Sync** | Dec 21–30, 2026 | *(After approval, `$0.00`)* Direct OpenAI adapter (`gpt-5.4-mini`, offline doubles, zero Claude), Layer-1 highest-precedence safety + Shared Hold Enforcer (`app.py:1529-1564`), immediate `invalidate` + continuous SSE `StreamingResponse` (`10 s` heartbeat / `15 s` stale) + `HttpOnly` cookie pairing, provenance-tagged durable ledger, spoken passdown + sequential edit/confirm/share, playback-aware scorer + all-in cost guard, 10 frozen offline families + 99 offline `F6` pause trials, standalone MIT/Apache-2.0 export manifest & rights ledger. | `0` unsupported facts, `0` leaked holds, `0` URL tokens, `0` Claude/fallback requests, `0` network egress, independent Codex grade `PASS`. |
| **G2 · Single Model-On Diagnostic** | Dec 31 – Jan 7, 2027 | *(After separate `$0.50` approval)* Run **1** controlled model-on call (`<= 180 s`) on `***0010` using rights-cleared fixture, real-time inbound Media Stream listener, and post-call dual-WAV scorer. | Per-turn audible + server + SSE + reopened draft + settled gross/credit/Twilio receipt published; stop after 1 call. |
| **G3 · Full Automated Qualification** | Jan 8–15, 2027 | *(After separate `$30` Dev/QA budget approval)* Execute `AT-01`–`AT-13`, `AT-05b-1/2`, `F1`–`F8`, 30-second uninvolved-reader test, cold-start/rollback drills, and clean-install standalone repo check. | All automated gates pass with saved receipts before Mike tests. |
| **G4 · Mike’s 15-Min Blind Pixel Call & Freeze** | Jan 16–18, 2027 | Mike dials live number on Pixel for 15 min on undisclosed problem; freeze build, config, fixture hashes, safety policy, model, and public OSS tag by **Jan 18**. | Mike signs off; internal freeze locked. |
| **G5 · Demo Video & Devpost Submission** | Jan 19–25, 2027 | Film `<3 min` unedited real-call video ("Leave it open"); verify signed-out playback & judge instructions; request `$25` promo by **Jan 22, 3 PM ET**; submit Devpost before **Jan 25, 8 PM ET**. | Devpost submitted on time with private judge number. |
| **G6 · Judging Uptime** | Jan 25 – Feb 16, 2027 | Maintain free, cold-start-hardened judge access continuously through **Feb 16, 8 PM ET** funded by the `$20.00` cash judging reserve. | 100% uptime through judging close. |

---

## 13. Owner Decisions, Tradeoffs and Open Questions

### 13.1 Owner decisions

Mike approved **D2** and **D7** as design policy on December 18 in the [Round 2 follow-up](https://github.com/Mikecranesync/MIRA/pull/6592#issuecomment-7851437985). All other rows remain proposals, including the separately named **C1-D2**. Provider direction in [#6594](https://github.com/Mikecranesync/MIRA/issues/6594) stands. No spending, egress, license or phase approval is implied.

| ID | Decision Question | Decision or proposed option | Downside / Tradeoff | Owner | Settling Test |
|---|---|---|---|---|---|
| `C1-D1` | Retired `"wrong drive"` display in Passdown? | Full details in audit log; 1-line note in Technician view. | Less detail on main card. | Mike | `AT-03` / `AT-11` 30 s reader test. |
| `C1-D2` | Symptom-only opening turn? | Ask 1 direct question for unit/model/code; safe labelled fallback if unreadable. | Adds 1 turn before lookup. | Mike | `AT-04` / `AT-06`. |
| `C1-D3` | Wrong-drive symptom carryover? | Retain incident-scoped facts (`Cell 4 down`); retire asset-bound facts. | Requires strict incident vs asset tagging. | Mike | `AT-03` + reopen check. |
| `D1` | Public repo & judge-line fixture catalog? | Original cited fault summaries (ABB ACS150 Rev D `p. 11/130`, PF525 `520-PC001` `p. 2`) + official public PDF deep-links matching judge line identically (`J5`). | Smaller catalog than internal CHARLIE DB. | Mike + Safety/Retrieval | `G3` fresh-checkout parity + rights ledger. |
| `D2` | Safety hold authority and ordering | **APPROVED policy.** Immediate deterministic stops come first. Wait for a valid safety verdict before ordinary guidance. Keep a hold locked through the rest of the call and any recovery of the same incident. A verbal report cannot release it. Offer factual recap and site-authorized escalation. | No mid-call verbal unlock. Emergency audio priority and delayed verdict handling need design evidence. | Mike | `AT-05`, `AT-05b-1/2`, delayed or missing verdict, recovered hold |
| `D3` | Approved cloud egress paths? | `#6594` settles direct OpenAI (`gpt-5.4-mini`, `store=false`, zero Claude); approve narrow Twilio ConversationRelay egress for synthetic/consented calls only. | Narrow ADR exception for Twilio speech. | Mike | `G1` zero-Anthropic test + credit verification. |
| `D4` | Phased budgets and F6 scope | **Proposed.** G1 offline at $0. G2 one separately approved diagnostic up to $0.50 inside the $30 development pool. A $20 judging reserve brings the proposed total to $50. Keep 99 offline F6 primary trials separate. Exclude live F6. | Live F6 remains untested. See §9.2 for an optional estimate. | Mike | Per-phase approval, usage settlement and invoice check |
| `D5` | Independent clean-install check? | Require fresh-checkout install of standalone MIT/Apache-2.0 repo before Jan 18 freeze. | ~1 day packaging effort. | Mike | `G3` judge rehearsal. |
| `D6` | Cold-start guest judge pairing (`J1`)? | `GET /companion/join` + 90 s single-use pairing code exchanged via `POST /api/field/pair` for `HttpOnly` cookie (zero URL tokens; no upfront code recital; voice-only remains 100% complete). | Requires judge to type one 4-digit pairing code if they want the optional visual guide. | Mike | `AT-11` / `AT-13` fresh-browser guest pairing test. |
| `D7` | Manual evidence and rights | **APPROVED policy.** Use original cited factual summaries plus official PDF links by default. Include third-party excerpts, page images or other assets only with documented rights for the intended use. Apply consistently across the film, repository, AT-13 and judge line. | Full-page display, redistribution and public export remain unapproved. | Mike | Rights inventory and evidence parity under `AT-13` |

### 13.2 Genuine External Blockers & Unknowns
1. **Open decisions** include C1-D1, C1-D2, C1-D3, D1 and D3–D6. Mike must separately approve any reviewed revision and build scope, paid diagnostic, export licensing, public release and spending. D2 and D7 are settled design decisions.
2. **Unverified OpenAI credit eligibility & live latency (`llm_ms`):** Remains `UNVERIFIED` until `G2`.
3. **Unverified cold-start hosting without developer login:** CHARLIE LaunchAgent currently depends on `gui/501`, retained worktree, and Tailscale Funnel.
4. **US A2P 10DLC SMS:** Optional bonus only; never required for voice recap or companion pairing.

---

## 14. Revision & Independent Adversarial Review History

- **3.0-draft.5.1 (Dec 18)** — [Round 2](https://github.com/Mikecranesync/MIRA/pull/6592#issuecomment-7851437985) requested changes. Mike approved D2 and D7 for the design. The next assignment is Draft 6 under §16.2. Build remains on hold.
- **3.0-draft.5 (Dec 18)** — [Antigravity's handoff](https://github.com/Mikecranesync/MIRA/pull/6592#issuecomment-7850157140) reported all ten Round 1 findings addressed. The independent review reopened material issues. See [the reviewed revision](https://github.com/Mikecranesync/MIRA/blob/cd5119850a87e2dcffdd7ff1c882087d6b2d3573/MIRA_VOICE_SPEC.md) and §16.
- **3.0-draft.4 (Dec 18, 2026 · `7629e61e6`):** Completed §§15–16 reconciliation, wireframes, and phone-to-live-guide spec; reviewed by Codex in `#7848055387`.
- **3.0-draft.3.1 (Dec 18, 2026 · `58280bfd8`):** Applied `#6594` (Claude retired; direct OpenAI target; gross/credit accounting).
- **3.0-draft.3 (Dec 18, 2026 · `16ab089a6`):** Added §§15–16 multi-competition plan.
- **3.0-draft.2 (Dec 17, 2026 · `520646546`):** Resolved 31 adversarial review findings.
- **2.0-draft.1 – 3.0-draft.1 (Dec 16–17, 2026):** Iterative C1 & Real Telephone AI elevation.

---

## 15. One Maintenance Incident Across Three 2027 Competitions

### 15.1 Shared Simulated Incident ("Cell 4 · Leave It Open")
One simulated machining-cell incident (**Cell 4 primary ABB ACS150 `F0001`, wrong-drive PF525 `F0001` caught by fault-table mismatch, live correction from startup to running visual-only, energized-terminal `BLOCK` persisting through distinct `"Okay."`, `2:30 PM ET` update commitment, sequential edit/confirm/share passdown**) plus a separate **terminal-hazard branch** (active smoke/fire) anchors all three 2027 entries. Marked **simulated** throughout; zero implied restart, repair, or downtime savings.

### 15.2 First Handoff & Reuse Checks
Completed in **§5**. On overlap, route failing cases to named owners; export standalone OSS package only from a pinned, owner-approved, rights-cleared snapshot.

### 15.3 Google’s 4-Layer Agent Evaluation Map & Illustrative Redacted Receipt
Maps [Google for Startups, Startup guide to AI agents](https://services.google.com/fh/files/misc/gfs_aiagentguide.pdf) (pp. 23–31, 35–36, 42–48) to existing checks (`Components`: `AT-04/05/05b-1/05b-2/06/07`, `F4`; `Action Sequence`: `AT-03/04/08/09/10/13`; `User Outcome`: `AT-01/06/07/11/13`, `F2–F6`; `Live Behavior`: `AT-02/03/12/13`, `F7–F8`) with zero ADK/GCP dependency.

```json
{
  "receipt_type": "ILLUSTRATIVE_SCHEMA_EXAMPLE_ONLY_NOT_A_PASSING_RUN",
  "run_id": "ILLUSTRATIVE-G2-MODEL-ON-EXAMPLE",
  "candidate_sha": "<40-char-pinned-sha>",
  "fixture_manifest_sha256": "<sha256-of-rights-cleared-fixtures>",
  "model_config": {"provider": "openai_direct", "model": "gpt-5.4-mini", "store": false, "fallback": "none"},
  "google_layer_scores": {
    "L1_components": {"status": "UNVERIFIED", "checks": ["AT-04", "AT-05", "AT-05b-1", "AT-05b-2", "AT-06", "F4"]},
    "L2_action_sequence": {"status": "UNVERIFIED", "checks": ["AT-03", "AT-10", "AT-13_sse_paint"]},
    "L3_user_outcome": {"status": "UNVERIFIED", "checks": ["AT-11_zero_invented_facts", "AT-11_30s_reader", "AT-11_negative_access"]},
    "L4_live_behavior": {"status": "UNVERIFIED", "caller_audible_reply_ms": [], "normal_barge_in_stop_ms": [], "protected_block_complete": null, "post_block_okay_distinct_turn": null, "post_block_passdown_distinct_turn": null}
  },
  "cost_reconciliation_usd": {"openai_gross": "PENDING", "openai_credit_applied": "PENDING", "openai_residual_cash": "PENDING", "twilio_settled_all_in": "PENDING_SETTLEMENT", "recording_deleted": null},
  "reviewer": "codex-independent",
  "verdict": "HOLD"
}
```

### 15.4 Three-Competition Traceability Matrix & Calendar (2027, ET)

| Competition & Deadline | Shared Foundation | In-Window New Work | Earliest Credible Case & Blockers |
|---|---|---|---|
| **[ATI Precision Manufacturing](https://atihorizons.org/precision-manufacturing-innovation-challenge/) · Due Jan 15** | FactoryLM OEM packs, KG, SafetyGuard, Cell 4 incident, manual-vs-MIRA comparison. | Precision machining-cell framing, manufacturing reviewer validation (Jan 5), application draft (Jan 12). | **Hold if no credible precision-process reviewer by Jan 5.** Never convert lookup time into dollars/production. |
| **[Twilio Track 1](https://twilio.devpost.com/rules) · Due Jan 25, 8 PM ET** *(Freeze Jan 18; Judging Feb 4–16)* | Pre-existing MIT `mira-safety-guard` & OEM schema (`PRE_EXISTING_COMPONENTS.md`). | `Dec 1 – Jan 25` ConversationRelay orchestrator, direct OpenAI adapter, live cookie-SSE companion, real-time listener harness, rights-cleared public package. | **Blocked until:** `G1–G4` pass, `D1–D7` resolved, cold-start hosting proven without dev login, `$20` cash judging reserve funded. |
| **[MACHINE AGE](https://machineage.devpost.com/) · Jan 1 – Mar 31** *(Baseline by Dec 31)* | Frozen Twilio Track 1 baseline (judging instance untouched through Feb 16). | Deferred until after Jan 18: cross-shift evidence comparison over authorized `WorkPacket` revisions. | **Deferred.** Team cap `<= 5`; unseen-case comparison by Mar 15. |

---

## 16. Review history and next assignment

### 16.1 Round 2 disposition

[Round 1](https://github.com/Mikecranesync/MIRA/pull/6592#issuecomment-7848055387) and [the original Draft 5 disposition table](https://github.com/Mikecranesync/MIRA/blob/cd5119850a87e2dcffdd7ff1c882087d6b2d3573/MIRA_VOICE_SPEC.md#L587-L607) remain available at their original revisions. The [Round 2 review](https://github.com/Mikecranesync/MIRA/pull/6592#issuecomment-7851437985) supersedes the prior blanket closure claim. T4 is addressed on paper. Preserve the physical-unit confirmation and fallback cases.

| Round 2 finding | Prior IDs | Status | Draft 6 leads |
|---|---|---|---|
| 1 · Emergency speech priority | J2, T2 | Open blocker. The highest severity must reach the listener. | B, C, G |
| 2 · Cancelled or delayed safety verdict | T3 | Open blocker. A correction must not discard unresolved danger. | B, C, E |
| 3 · Unsupported time and conflicting revisions | T1, T5 | Open blocker. Every view must agree with the same incident. | A, E, F |
| 4 · Job-level access and recovery | J1 | Open blocker. A selector cannot confer access. | D, A, E |
| 5 · Real-time caller and visible proof | J3 | Open qualification design. Specify both directions and visible timing. | G, E, H |
| 6 · Independence, costs and restored gates | J4 | Estimate corrected in §9.2. Sampling and qualification plan remain open. | H, I |
| 7 · Competition rights and judge access | J5 | D7 settled. Actual rights, package and availability remain open. | F, I, J |

### 16.2 Antigravity assignment for Draft 6

**Goal.** Make one ordinary call believable from the first spoken question through the next shift opening the corrected, still-held job. The next reviewer should be able to follow the entire incident on paper and point to the evidence that would settle each unproved claim. Mike commissioned this specification revision on Dec 18. **Planning only. All build phases remain on HOLD.**

**Read first.** Refresh the head of [#6592](https://github.com/Mikecranesync/MIRA/pull/6592) and its comments. Compare [the reviewed Draft 5](https://github.com/Mikecranesync/MIRA/blob/cd5119850a87e2dcffdd7ff1c882087d6b2d3573/MIRA_VOICE_SPEC.md), [the original assignment](https://github.com/Mikecranesync/MIRA/pull/6592#issuecomment-7844567405), [Round 1](https://github.com/Mikecranesync/MIRA/pull/6592#issuecomment-7848055387), [Round 2 and owner decisions](https://github.com/Mikecranesync/MIRA/pull/6592#issuecomment-7851437985), [qualification plan](https://github.com/Mikecranesync/MIRA/blob/d632889ebd7ce961c3a236f6cf8d31a03fe7c809/docs/plans/2026-12-18-mira-voice-twilio-track-1-qualification.md#L63-L111), [prior call](https://github.com/Mikecranesync/MIRA/pull/6591#issuecomment-7842527464), [cost correction](https://github.com/Mikecranesync/MIRA/pull/6591#issuecomment-7843070518), [#6594](https://github.com/Mikecranesync/MIRA/issues/6594) and the §5 sources. Treat the prior phone run as model-off. Preserve F7 HOLD. Direct OpenAI remains the reasoning direction, with no Claude dependency or fallback. Model, credit eligibility, latency and real-device behavior still need evidence.

**One editor.** Antigravity's lead owns the integration. Give each specialist the same pinned source, this section and the approved decisions in §13.1. Specialists return proposed replacement text, source links, an adverse example with the expected outcome, affected acceptance IDs and unresolved dependencies to the lead. Only the lead edits the shared file or pushes to the branch. Use the available parallel capacity in waves. If a specialist is unavailable, the lead covers that task. Do not claim a review was independent if the author did it.

**Shared record.** Before distributing work, the lead assigns stable event IDs to the primary Cell 4 story and gives everyone the same glossary. For each event capture the speaker or actor, exact words or action, evidence source, active unit, changed fact and superseded fact, pending checks, job revision, hold severity and version, audible output, visible guide and source, draft status and authorized audience. Separate what MIRA prepared, sent, and what a listener could actually hear. Label examples as proposed. The lead assigns final revision numbers once, after merging the event lists.

#### 16.2.1 First wave · Six parallel design assignments

| Owner and scope | Text to deliver | Paper case that must be settled |
|---|---|---|
| **A · Technician and shift handoff** · §§3, 6.5.3, 8.1 · T1/T5 | Write the full voice-only dialogue and mirrored technician and management notes. Track the running condition independently from visual inspection. Specify the exact edit, readback, confirmation, separate share and authorized reopen. Include work actually done, result, open question, next safe action, owner, update recipient and restart status. | At 11:50 PM the caller says “I'll update production at 2:30.” Show the clarification, a reply that crosses midnight and a refusal to clarify. No inferred date, AM/PM or zone. “Keypad, not HMI” changes only the display observation. Show a competing edit before confirm, a refusal, and a dropped call before sharing. |
| **B · Incident safety and model reasoning** · §§1–2, 6.2, 7 · T2/T3 | Write a state and priority table across voice, typed edits, pending model results, timeout, retries, reconnect and recovery. Separate cancellation of ordinary speech from completion of safety checks. Specify a bounded outcome for unknown verdicts, immediate deterministic stops, allowed factual recap and how a recovered hold survives. Map both §5 model paths to the same rule. | A correction retires the old answer, a newer allow arrives, then the old block arrives or never returns. Withhold actionable advice while unresolved. Include a duplicate block, an attempted downgrade, “Smoke!” while waiting or wrapping up, a benign case with no hold, and an isolation claim on another drive. |
| **C · Speech and interruption** · §§2–4, 6.3 · J2 | Supply a playback priority matrix covering disclosure, ordinary answer, ordinary correction, isolation warning and terminal emergency. Name the supported [Relay controls](https://www.twilio.com/docs/voice/twiml/connect/conversationrelay), [messages](https://www.twilio.com/docs/voice/conversationrelay/websocket-messages), subscribed events, speech settings, who can replace each utterance and the fallback if replacement cannot be proved. Distinguish call-time evidence from laboratory audio. | One second into an isolation warning the tech shouts “Smoke!” Specify how higher severity wins while “Okay” cannot stop the warning. Separately show a submitted screen hazard during ordinary speech and a correction with no replacement lookup ready. Define last obsolete audio, first new protective words, warning completion and distinct acknowledgment. A server send alone proves none of these. |
| **D · Access and recovery** · §§6.1, 6.5.1, 8.2–8.3 · J1 | Provide a role-by-operation table for caller, guest, technician, named shift reader, unrelated coworker and revoked viewer. Cover pairing, reading, editing, confirming, sharing, replay, recovery and expiry. Specify where each grant comes from and how it is checked. Include exact spoken pairing instructions using placeholders. | Two calls in one tenant share a cell label. Deny the wrong job even after a legitimate share. Show first-time guest pairing, consumed code in a new browser, dropped call before callback code, authorized second reader, revocation on an open stream and a copied URL. Keep the phone-only outcome complete. |
| **E · Live guide and synchronization** · §§2–3, 6.5.2/4, 11.2 · T3/J3 | Write the event ordering, atomic snapshot, stale-view and typed-edit-to-voice rules. Draw Guide, Manual and Passdown states at the same events as A. Mark pending local edits, rejected writes, invalidated sources, missing support and active holds. Specify actual visible-frame evidence per viewer alongside server timing. | Viewer A receives a hold and B misses it. Follow duplicates, reordering, a missed ordinary correction, delayed model, failed lookup, pinned wrong page, hidden tab, network loss, restart and recovery. A late heartbeat can recover state but cannot earn an on-time result. Preserve the 10 s heartbeat, 15 s stale deadline and blind-window disclosure. |
| **F · Equipment identity and source evidence** · §§5, 6.3, 6.5, 10.1 · T1/T4/J5 | Deliver a claim table with unit, model, document, revision, page, source link, permitted summary, uncertainty, display rights and fallback. Check [PowerFlex table p. 2](https://literature.rockwellautomation.com/idc/groups/literature/documents/pc/520-pc001_-en-p.pdf#page=2) and [ABB Rev D pp. 11 and 130](https://library.e.abb.com/public/dff8b3662110475cbbd5363575334004/EN_ACS150_Drives_UM_D_A4.pdf#page=130). | Preserve two identical drives, code on a spare, unreadable label, unlisted code, unsupported torque and missing source. Distinguish a manual threshold from a measured current. An overcurrent code cannot establish motor failure. Only the explicit darkness variant may report darkness. |

#### 16.2.2 Second wave · Four parallel qualification assignments

Start these outlines in parallel with the first wave. Finish them against the integrated decisions from A–F. All scenarios below describe **future evidence**. Run nothing.

| Owner and inputs | Required specification output | Rejection condition |
|---|---|---|
| **G · Call simulator and scoring** · B/C/E → §§4.2, 11.1, 15.3 · J2/J3 | Diagram both call legs. Identify the audio listener and the exact supported path that injects the next clip. Compare [stream directions](https://www.twilio.com/docs/voice/media-streams) and [playback events](https://www.twilio.com/docs/voice/media-streams/websocket-messages) with the [old caller](https://github.com/Mikecranesync/MIRA/blob/1bf8c5f42cb6231c4fe8fa919a0a5fa31157af23/tools/devloop/run_f7_controlled_phone_calibration.py#L772-L797). Keep ConversationRelay on MIRA. Define normal unrecorded disclosure, lab recording consent, channel direction checks, clock alignment, deletion, clean gap, expected turns and raw scoring. | Reject a receive-only path as the sender, silence inside a warning as completion, or a missing turn as a pass. Preserve raw F7 and separate floor-adjusted AT-03. Give G2 one feasible path with a distinct acknowledgment and recap. Move incompatible first hazards to separate future cases, with no retry or extra call implied. |
| **H · Acceptance and sampling** · A–G → §11.2, §16 · J3/J4 | Map AT-01 through AT-13 including both AT-05b cases, F1 through F8 and the [ten frozen families](https://github.com/Mikecranesync/MIRA/blob/d632889ebd7ce961c3a236f6cf8d31a03fe7c809/docs/plans/2026-12-18-mira-voice-twilio-track-1-qualification.md#L105-L111) to scenario, inputs, expected behavior, exact thresholds, denominator, evidence, tier, owner and gate. Cross-check [prior requirements](https://github.com/Mikecranesync/MIRA/blob/7629e61e62d5a8ccfc186f50eb8b02f5600791a8/MIRA_VOICE_SPEC.md#L514-L528). Define offline and live F6 sampling separately using the [existing independence rules](https://github.com/Mikecranesync/MIRA/blob/1bf8c5f42cb6231c4fe8fa919a0a5fa31157af23/tools/devloop/statistical_sizing.py#L168-L245). | Reject omitted cases, relaxed thresholds, silent retries, repeated primary conversations, recordings or script families, and offline results labeled live. Restore style continuity, “I'm back,” spend cutoff, missed events, wrong-page removal and correction-to-visible timing. Distinguish a measured breach from absent evidence. |
| **I · Cost and service continuity** · D/G/H → §§8.3, 9, 12–13 · J4/J5 | Match every future phone case to a call ID, compatible overlaps, billed legs, rounding, recording, stream, inference, gross exposure, possible credits, residual cash, settlement and stop rule. Show one-call G2 within the proposed $0.50, then $30 development including G2 and $20 judging inside $50. Cover submission through Feb 16, cold boot without a logged-in developer, safe rollback, outages and exhausted reserve. | Show what cannot fit. Keep live F6 separate. At the earlier assumptions 33 calls yield at most 33 independent primary trials. Estimate 99 separately with provenance. No automatic cap increase. Distinguish a healthy server from a judge completing a call. |
| **J · Competition and reproducibility** · A/D/F/I → §§10, 12, 15 · J1/J5 | Map [official requirements and five criteria](https://twilio.devpost.com/rules) to a timed, under-three-minute film, fresh judge instructions, free access, source and voice permissions, a clean-install manifest, new work versus reused assets and package parity. Show an accepted model sentence actually heard, the corrected guide and an uninvolved reader. Keep the public release and license decisions open. | No private dependency, secret in footage, unlicensed material, implied full-page viewer, pre-paired-only demo or contradictory branch in the film. Account for elapsed speech and response gaps. Use a new time and new caller wording in the judge instructions. Keep the other competitions separate from the Twilio build. |

#### 16.2.3 Integration and independent challenge

The lead reconciles B/C on speech priority, A/D on who can see or share a revision, A/E/F on what each view may say, and G/H/I on which calls can actually prove each claim. Replace the affected sections, diagrams and tables in place. Remove obsolete instructions. Keep a short history with links to the earlier versions. Do not make readers choose between an appendix and the body.

Give the integrated text to three reviewers who did not write their assigned sections. Each reviewer returns their strongest counterexample, the exact section, consequence, required change and disposition, or states why no material contradiction remains. This is a paper review only.

1. **Night-shift technician.** Read the voice-only version, then just the reopened record. Within the proposed 30-second reader task, can an uninvolved tech identify the update commitment, whether restart is authorized and who owns the next work? Change the time, drop the call and remove the label. Identify any fabricated fact or dependency on a screen.
2. **Safety and reliability reviewer.** Walk through pending verdicts, “Smoke!” during the warning, a conflicting edit, stale viewer, restart and recovered hold. Find any ordering that permits stale advice, an inferred clearance, missing emergency speech or a false passing metric.
3. **Twilio judge.** Start with an ordinary phone, no login and no operator. Compare the film, judge line, documentation, public package plan and budget. Identify any hidden prerequisite or claim the proposed evidence could not substantiate. Check all five criteria and eligibility separately.

**Return one integrated revision.** Resolve contradictions the sources can settle. Record open disagreements and missing evidence honestly. Use one disposition table mapping each of the seven Round 2 findings and original T1–T5/J1–J5 to the changed sections, counterexample, expected result, future evidence and owner. Separate documented vendor support, proposed behavior, existing observations and runtime proof still needed. A specification can be ready for review while live behavior remains unverified.

#### 16.2.4 Handoff and stop

- Refresh the branch before writing. Preserve concurrent changes. Only the lead may commit **MIRA_VOICE_SPEC.md** as **3.0-draft.6** to **docs/mira-voice-specification** on **#6592**. No other files, branches or PRs are requested.
- Read the final document back against the shared event list. Check that every revision, spoken claim, safety state, audience, diagram, threshold, cost total and link agrees. Report gaps and unresolved decisions with recommendations. Replace this work order with a short disposition and the next task, independent Codex review of that exact revision.
- Leave one handoff comment on #6592 with the pinned revision, changed-file scope, sections for A–J, reviewer findings and unresolved items, cost assumptions and the proposed first offline slice. Clearly identify any roles the lead covered personally. Include no private data or credentials.
- **Stop at the handoff.** No implementation, new test code, test execution, simulations, Colab jobs, live calls, paid requests, phone configuration, deployments, public exports, licensing changes, submission or merge. Mike alone can authorize a reviewed revision and scope. No review result starts a build.
