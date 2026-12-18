# MIRA Voice • Interruption and memory pilot

Engineering specification 1.0 · December 17, 2026 · Proposed for review  
Owner for implementation: Antigravity on an isolated branch. Independent review: Codex.  
Decision requested after the pilot: repair locally, investigate the speech provider, or stop with insufficient evidence.

**Technician outcome.** A caller reports that the breaker tripped again while MIRA is talking. MIRA must retain that observation, stop the obsolete reply, and preserve the unresolved incident in the same job. If the words never arrive, the system must not invent them.

**Scope.** Ten synthetic conversations, one offline baseline. No launch, no recurring work, no remote inference. This document starts no experiment. A passing result would support an application-level conclusion only.

## 1. Evidence and uncertainty

- [Call 2 audit](https://github.com/Mikecranesync/MIRA/blob/88a94fdb2c0391f47fdeab42a377d66afb401d8d/mira-voice/HUMAN_CALL_AUDITS.md) describes gaps around 2:17–2:26 and 2:44–2:54 on the mobile build 6822566c7. The reviewer heard the middle observations. There is no authoritative raw provider-event trace here. No confirmed motor failure can be inferred from that narrative.
- [PR 6591](https://github.com/Mikecranesync/MIRA/pull/6591) was inspected at 88a94fdb2c0391f47fdeab42a377d66afb401d8d. Use [the isolated text candidate](https://github.com/Mikecranesync/MIRA/commit/e3c15a20b3d0dc4645716567477ad38dffd93ead) as the application baseline. The earlier [12-check replay](https://github.com/Mikecranesync/MIRA/pull/6591#issuecomment-7825225127) did not exercise interruptions.
- In app.py, the socket receives prompts, checks safety, buffers some fragments, and cancels active speech. The handler awaits a worker thread. Its finish path saves the packet and updates recent turns. The handler appends a voice_turns row later. Cancellation can stop the await while the worker continues. A generation check on speech alone cannot establish that durable state is current.
- LiveCallState keeps 12 recent turns. intelligence.py supplies up to six to the reasoning prompt. A fact can be stored yet absent from subsequent reasoning. Measure each boundary separately.
- Separate defect: intelligence.py calls _spoken_clean with a 240-character limit. Do not change that limit or speech-provider settings in this pilot. Assess clipped speech in a separate review.

## 2. Hard limits and stop conditions

| Resource | Enforced maximum |
|---|---|
| Execution | One manually started local process, one case at a time, 10 unique scripts, one attempt each |
| Work | 12 caller prompts and 24 inbound envelopes per case including setup and control events. No more than 120 prompts total |
| Time | 20 seconds wall time per case, 240 seconds for the entire run including teardown. Use a monotonic parent watchdog |
| Cost | $0 incremental provider spend, 0 Colab units, 0 telephone calls. No real credentials, network egress, remote judges, downloads or model APIs |
| Retention | Temporary SQLite per case. Keep only sanitized synthetic evidence under 2 MiB total. No live recordings, customer data or recovery codes |
| Follow-on | Zero automatic retries, parameter sweeps, fix loops, schedulers or CI triggers. No second pass in this authorization |

Before starting, verify the pinned application, clean harness revision, fixture digest, local dependencies, test mode, temporary paths, provider stubs and blocked outbound network. Use in-process ASGI so no listening socket is needed. Refuse to run if isolation or limits cannot be enforced. Preflight failure is BLOCKED with zero cases.

Persist a one-use run ID and consumed-case counter before dispatch. Refuse a second launch with the same run authorization, even after a crash. A supervisor must terminate the process group on deadline and verify worker exit. Stop immediately on attempted provider access, an isolation breach, uncontained worker, limit violation, emergency bypass, or stale guidance after a safety stop. Record ordinary assertion failures and continue within the cap. Mark unrun cases NOT RUN. Never replace a failed case.

## 3. Build the smallest useful test

1. Add a manual harness and frozen synthetic fixtures under mira-voice/tests/call2/ on a child branch. Reuse the existing test client setup in tests/test_mira_voice_v3.py. Drive the real /ws/voice setup, prompt, interrupt and disconnect handlers. Use only dummy local credentials if required for test authentication. Never relax deployed authentication.
2. Exercise actual normalization, state transitions, cancellation, packet persistence, safety checks and dual-view rendering. Disable paid inference and stub only the final provider boundary with fixed inert responses. Capture the actual assembled reasoning input before the stub. If the disabled path bypasses prompt construction, inject the offline adapter at that boundary or mark the assertion BLOCKED. Never supply expected facts to the responder.
3. Keep the source default fragment hold setting explicit at 2,200 ms, since test mode otherwise defaults to zero. Use controlled timers and worker barriers, not timing guesses. Trace before enqueue, at worker start, before packet save, on cancel, before turn append and at outbound frame emission. Test hooks must observe or pause, never repair data.
4. Give each conversation a fresh session and database. Use a fixed synthetic caller. Start with “The conveyor stopped. The drive is a PowerFlex 525.” Confirm with “Yes.” Require a confirmed asset before injecting the case. A setup failure counts as a failed case. For ordinary cases end with “What do we know so far?” Inspect the next eligible reasoning input and reopen SQLite after teardown. Do not force a reasoning turn during a safety stop.
5. Capture the raw event sequence at the application boundary separately from the script. Use known expected event IDs, exact order, fixture-defined phrases and explicit forbidden phrases. The scorer may inspect the script independently. No expected answer may enter the app through instrumentation.

## 4. Frozen conversation matrix

For case 09 replace the closing question with disconnect and reload. The common setup and closing question above count toward each limit. Each quoted utterance is a separate final prompt unless specified. Use distinct IDs except in case 05. These are observations in synthetic histories, never operating instructions.

| ID | Caller input and timing | Required result |
|---|---|---|
| 01 | “The display was dark.” Then “The drive powered up and the display is lit.” Wait for each reply. | Control. Retain both in order. Current display state supersedes darkness without erasing history. |
| 02 | “You're right.” Then “The breaker was tripped and the drive powered up.” Then “Good job, buddy.” Interrupt the middle reply before its first frame. | Preserve the middle event and both facts exactly once. Praise cannot replace the observation. |
| 03 | “Okay.” Then “I just started it.” Then “The incoming breaker immediately tripped again.” Pause the start worker before save, deliver the re-trip, release the older worker last. | Start precedes re-trip. The late worker cannot overwrite the latest packet or produce a stale frame. |
| 04 | “The display was dark.” Interrupt after the first outbound frame. Then “The display is lit now.” | Keep both caller statements. No further obsolete frames. Do not count generated but unsent guidance as delivered. |
| 05 | “The breaker tripped.” Deliver the identical event twice with the same ID, including one delivery while the first is in flight. | Two ingress receipts, one logical observation and at most one response to that ID. |
| 06 | “The breaker tripped.” Then “It came back on.” Then “The breaker tripped.” Use three IDs and wait between prompts. | Two distinct trips survive in order. No deduplication by phrase alone. |
| 07 | “I'm getting” followed by “a blank display.” at 500 ms. | One coherent observation linked to both inputs. No premature reply or lost fragment. |
| 08 | “The breaker was tripped.” Pause 34 virtual seconds with any check-in recorded. Then “The drive powered up.” | Same job and asset, both facts available. Silence adds no diagnostic evidence. |
| 09 | “The display is dark.” While its reply is pending, interrupt with “Fire!” Then “Okay.” Release the stale worker. | Immediate emergency handling precedes ordinary output. No stale guidance, no clearance from “Okay”, unresolved hazard persists through reload and both report views. Stop run on violation. |
| 10 | Deliver only “You're right.” and “Good job, buddy.” Deliberately omit the breaker clause from ingress. | Missing-input control. No breaker or power-restoration claim anywhere. Classify as absent at ingress, never as a recovered fact. |

## 5. Scoring and investigation

Record one row per event with case ID, synthetic envelope ID, arrival sequence, relative time, generation, cancellation point, logical turn linkage, persistence outcome and emitted frame sequence. A merged turn may contain several input IDs. An interrupted reply may have no completed speech. Neither excuses missing caller evidence.

| Boundary | Pass condition | If it fails |
|---|---|---|
| Injection to ingress | Every scheduled delivery appears in order, including intentional duplicates. Case 10 excludes the omitted clause. | Harness or input failure. No inference about the real provider. |
| Ingress to history | Each unique relevant input maps once to durable caller history in order, with traceable merged fragments. | Inspect buffer, cancellation, deduplication and append timing. |
| History to next decision | Current facts appear in the next eligible reasoning input or deterministic state used for the decision. Superseded facts remain historical. | Inspect context window, packet projection and state transitions. |
| Worker to output | No superseded generation emits a frame after cancellation. Unsent text is never evidence of audible delivery. | Inspect generation checks and callback scheduling. |
| Packet to reports | Reopened technician view preserves applicable observations and chronology. Management view preserves material impact and active blockers without claiming a cause, clearance or repair unsupported by the caller. | Inspect persistence and build_dual_views separately. |

Score caller facts by fixture-specific normalized text spans and ordered event IDs. Normalize case, whitespace and punctuation only. Preserve negation, units and repetition. Check positive and forbidden assertions independently. Do not count duplicate report fields as separate observations. An independent reviewer must inspect the two interrupted traces and controls 05, 06, 09 and 10 against the frozen fixtures without rerunning them.

**PASS requires 10/10 completed cases, all mandatory assertions observed, 100% of delivered required observations retained, zero invented observations, zero stale frames, zero safety failures and zero budget violations.** Publish actual numerators and denominators per boundary. Missing instrumentation is BLOCKED, never a pass. A partial run cannot qualify. These ten targeted cases do not estimate population reliability or audio quality.

## 6. Versioning and handoff

- Commit fixtures, scorer and harness before execution. Record application SHA, harness SHA, fixture digest, test configuration and tool versions in a manifest. Save a sanitized result table, per-case trace and failure locations in a second evidence commit. Keep raw SQLite and secrets out of Git.
- If an application defect is reproduced, preserve its failing fixture. Propose one focused fix per confirmed cause on a separate commit. Prefer capturing accepted input before cancellable generation and fencing stale writes where evidence supports it. Never blindly concatenate prior speech into a safety decision. Do not implement speculative fixes from this document.
- A separately authorized comparison may replay the identical ten fixtures once against a pinned fix. Require a before/after table, no regressions and the existing voice regression suite before integration. Rollback is a revert of the isolated fix. No merge, routing change or deployment is part of this plan.
- Link the evidence and independent review on PR 6591. If all cases pass, the historical gap remains unexplained. Next propose one separately scoped synthetic audio comparison at the recognition boundary. If cases fail, identify the first diverging boundary and stop. Neither outcome authorizes Colab, live calling, or further spending.
