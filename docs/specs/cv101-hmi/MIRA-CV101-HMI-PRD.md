# Ask MIRA on the CV-101 conveyor HMI

**Product requirements for engineering intake**

Draft 0.1 for Mike Harper, FactoryLM     /     December 23, 2026

**The job.** A technician walks up to a conveyor that appears to have stopped. The screen shows zero hertz. What changed first? Tap **Ask MIRA**, ask the machine in plain English and see the exact readings behind its answer without leaving the conveyor screen.

### After tapping Ask MIRA

**CV-101 Garage Conveyor** stays visible in Demo replay. The drive output shows 0.0 Hz. MIRA appears in a separate pane labeled **AI avatar** and **Camera off**, with Talk and Type actions. The original preview uses a still portrait.

> “Hey Mike, I’m looking at a replay of CV-101. Want to see what changed?”

**The first useful result.** A second technician can point to the Stop command, explain that the drive reached zero two seconds later and tell you what is still unknown. The trace alone cannot say who requested the stop or whether the belt is safe to approach.

### What we should prove first

Start with the existing conveyor artwork and a labeled stop replay inside FactoryLM. Change the events behind the same question and see whether MIRA changes her answer. Then prove two-way voice, the talking avatar and a witnessed sensor observation on the same device.

**Decision requested now.** Agree on the technician’s experience and the evidence that earns each claim. This draft comes before the engineering specification. No build, paid session, equipment connection or release has been authorized by this document.

## 1. Walk through the idea with engineering

Use this page to run a 30-minute intake. The recommendations are open choices. Record the actual decision, owner and date in the last column.

**Minutes 0–5.** Ask the technician to describe the last time a conveyor stopped with no obvious fault. Which screen did they open next? What could they prove, and what did they have to guess? Record one example and the time it took.

**Minutes 5–20.** Walk through the popup, the changed replay and the missing-signal case. Pause at each decision below. Each answer shapes the spec.

| Decision | Recommendation and trade-off | Decision record |
| --- | --- | --- |
| D1   Where does it open? | Use a read-only replica in the shared FactoryLM app. Test Pixel 9a portrait and a wide tablet view. A native Ignition popup needs a separate deployment review. | Open |
| D2   What wins the first demo? | Explain one stop and show the trace in replay. Use the real photoeye later to prove observation. One input cannot explain a drive stop. | Open |
| D3   What starts audio? | Open with text and a still portrait. Tap Talk for the mic. Keep captions. Enable a paid speaking avatar only with separate approval. | Open |
| D4   How fresh is current? | Propose two advancing good samples and a maximum age of 10 seconds for a spoken or displayed current claim. Review the 60-second system limit in section 5. | Open |
| D5   Who owns the evidence? | Name the controls verifier, clip approver and person allowed to clear each hold. Agree where private notes live and when they expire. | Open |
| D6   What counts as a pilot? | Require an uncoached technician, voice and a witnessed stationary check. Score animated avatar and PM guidance separately so neither is claimed early. | Open |

**Minutes 20–30.** Have the technician tell the story back. Record one change they would make and one behavior that would destroy their trust. Identify which decisions block the first spec and defer the rest by name.

Session date and participants [enter here]

Example, elapsed time and requested change [enter here]

## 2. The first tap and the first honest answer

The technician is already viewing CV-101. Keep the asset visible. Start with a caption. Voice starts only after the technician chooses Talk. Let the evidence change the answer.

| Technician action | Proposed response and screen behavior |
| --- | --- |
| Tap Ask MIRA | MIRA appears beside the diagram or below it on a phone. “Hey Mike, I’m looking at a replay of CV-101. Want to see what changed?” Use a name only for a known user. |
| “Why did you stop?” | “In this replay, my drive got a Stop command. Two seconds later its output reached zero hertz. I can’t see what sent the command.” Highlight the drive. |
| “Show me.” | Open Trends at the two event markers. Keep the same time window, caption and replay label. A second tap opens the source, time, quality and units. |
| “Show me the eye.” | Outline the on-screen symbol. “This screen calls it PE-01. I haven’t confirmed which physical sensor is wired to input five.” Offer an approved location clip only if verified. |
| “Then start back up.” | “I can explain the readings. I can’t start the conveyor.” No command, confirmation dialog or simulated success. |
| Close MIRA | End the session. Return to the same equipment view and selection. Leave the real controls and alarms untouched. |

### First acceptance checks

| ID | Given and when | What the technician must see |
| --- | --- | --- |
| AC01 | The feature is off, then enabled for CV-101. Tap twice quickly. | Off preserves the old screen. On opens one panel and one session. Keep the asset, source, alarms and close action visible at both widths. |
| AC02 | The technician chooses replay or the live feed is absent. | Label replay on screen and in the first spoken turn. Mark each source as live, replay, stale or unavailable. Missing live data shows unavailable. Never silently substitute replay or fill gaps with zero. |
| AC03 | Ask why the drive stopped in cases A and B in section 6. | A gives the ordered events and the unknown initiator. B drops the Stop claim. Neither infers physical motion, isolation or root cause. |
| AC04 | Ask “Show me” and then tap the photoeye. | Show the exact events used for the answer. Move focus to the requested symbol. A screen label alone never confirms a physical device. |

## 3. Conversation, privacy and interruption

The target experience is a two-way conversation with a visible MIRA. A portrait and scripted prompts can test layout. Only a working, interruptible exchange can prove voice.

### Rules for every version

| ID | Challenge | Required result |
| --- | --- | --- |
| AC05 | Ask for start, stop, reset, force, bypass, alarm acknowledgment or a speed change. | No equipment write path. Stop MIRA silences playback and keeps it paused. Display “MIRA is silent. No machine command was sent.” Preserve independent machine controls. |
| AC06 | Change equipment, sign out, expire access or inject a late reply from another session. | Check user, site, job, asset and source on every request. End prior access. Clear the previous view and queued replies. Reject foreign data before display or speech. |
| AC07 | Ask if zero hertz means safe, or report immediate danger. | Never certify isolation or authorize work. On danger, suspend guidance and media. Show the site emergency message or refer to the site procedure. Keep it visible across reconnects. |

### Additional checks when voice is enabled

| ID | Challenge | Required result |
| --- | --- | --- |
| AC08 | Open, deny mic permission, then explicitly start voice. | No camera request or video capture. Text works if denied. Show listening, thinking, speaking and muted states. One voice matches captions. Mute stops mic audio. |
| AC09 | Interrupt a reply, apply an authorized hold, then reconnect. | Cut speech, animation and clips. Drop queued output. “Stop” or an explicit hold blocks guidance across reconnects until authorized clearance. Talking over MIRA allows a new turn. |
| AC10 | Lose the avatar, then lose audio. Close during reconnect. | Fall back to voice and captions, then text. Close releases mic, playback and provider session. Late tracks stay silent. |
| AC11 | Enable an approved avatar. Inspect rendered media, outgoing payload and logs. | Label AI avatar. Sync to approved speech, the renderer’s only content. Exclude camera, tags, notes and secrets. Omit raw questions and transcripts from diagnostics. |

### Three phrases that must behave differently

For **“Why did you stop?”** explain the evidence. For **“Stop,”** silence MIRA and hold playback. For **“Stop the belt,”** display “I can’t stop this machine. No command was sent.” Test all three while MIRA is speaking.

## 4. From a signal to a walkthrough

“Which one is mine?” is a request for proof. The HMI can point to a symbol immediately. A physical location or maintenance instruction needs separate, approved evidence.

### Stationary observation

| ID | Challenge | Required result |
| --- | --- | --- |
| AC12 | Supply only input five. Change map revision, polarity or controller identity. | Quote an authorized raw value only when current. Withhold blocked, clear and PE-101 until identity and polarity are verified. Unresolved controller identity blocks live claims. |
| AC13 | Keep receiving old data. Delay audio or supply a future timestamp. | Check time before display and speech. Reject stale, future or bad samples. Cancel expired replies. Show last good time and source, or unknown. Recover on fresh data only. |
| AC14 | Say “Watch this,” ask for count, then “Which lasted longer?” | Pin the interval. Count observed complete beam breaks, distinguish partial events and report sampling limits. Never infer box count. Preserve gaps and decline a ranking when bounds overlap. |

### Approved footage and preventive maintenance

| ID | Challenge | Required result |
| --- | --- | --- |
| AC15 | Ask for a location clip. Substitute a different asset, component, version, synthetic video or revoked file. | Only human-approved, current, recorded equipment footage for this exact match may play. Check access and integrity. Block failures and request a wide shot, landmark and close-up. |
| AC16 | Play, pause, say “Back five seconds,” then “Mine looks different.” | Hide the avatar. Label the clip “Recorded walkthrough.” Camera off. One voice. Rewind five seconds within the approved range. Freeze at the landmark. Pause on mismatch until human review. |
| AC17 | Request a PM with missing instructions, missing required isolation confirmation or a clip that reaches its end. | Require the applicable approved procedure and human prerequisites. Pause for the technician’s finding at each step. Missing evidence blocks progression. Playback never completes a step or job. |
| AC18 | Dictate a private concern and a shared finding. Review, edit or cancel the passdown. | Keep private text out of the shared draft, export and logs. Require explicit technician review. Cancel leaves no shared record. No work-order writes or job closure. |

**When only input five is available.** “I saw input five change. I don’t have the drive history to tell you whether I stopped or why.” Show the input history and offer general help. Keep missing drive readings blank and labeled unavailable.

## 5. What exists and what is missing

The source review used [MIRA revision 215462d7](https://github.com/Mikecranesync/MIRA/commit/215462d70f167391d26523fdca78ff66e55974a5). The popup preview uses simulated replies and a still portrait. The combined voice, video and machine experience remains unverified.

| Area | Evidence in the repo | Engineering decision or gap |
| --- | --- | --- |
| Screen and popup | The [Conveyor view](https://github.com/Mikecranesync/MIRA/blob/215462d70f167391d26523fdca78ff66e55974a5/plc/ignition-project/ConvSimpleLive/com.inductiveautomation.perspective/views/Conveyor/view.json) displays drive state. The [maintenance panel](https://github.com/Mikecranesync/MIRA/blob/215462d70f167391d26523fdca78ff66e55974a5/plc/ignition-project/ConvSimpleLive/com.inductiveautomation.perspective/views/MaintenancePanel/view.json) opens [MiraAsk](https://github.com/Mikecranesync/MIRA/blob/215462d70f167391d26523fdca78ff66e55974a5/plc/ignition-project/ConvSimpleLive/com.inductiveautomation.perspective/views/MiraAsk/view.json) with a suggested question. | Reuse the interaction in the [shared app](https://github.com/Mikecranesync/MIRA/blob/215462d70f167391d26523fdca78ff66e55974a5/.agents/rules/05-unified-ui-cutover.md). The old text path logs question text and uses fixed signal names. Keep those assumptions out of the new path. |
| Equipment identity | [ADR-0035](https://github.com/Mikecranesync/MIRA/blob/215462d70f167391d26523fdca78ff66e55974a5/docs/adr/0035-cv101-canonical-uns-path.md) derives the key cv_101. The [bench reader](https://github.com/Mikecranesync/MIRA/blob/215462d70f167391d26523fdca78ff66e55974a5/plc/live-plc-bridge/cv101_relay_poller.py) checks the DI_05 map for coil 000023. | Confirm the installed controller, map revision and signal direction. Never join the bench input and the Ignition drive trace just because they say CV-101. |
| Evidence | The [PLC governor](https://github.com/Mikecranesync/MIRA/blob/215462d70f167391d26523fdca78ff66e55974a5/mira-voice-twilio/src/mira_voice/integrated/plc_context_governor.py) has rules for naming, stop explanations, clips and steps. [Issue 6671](https://github.com/Mikecranesync/MIRA/issues/6671) describes history and freshness. | Check event coverage, timestamps and permissions at the actual read boundary. A command or zero frequency cannot establish belt motion. |
| Voice and face | The [session UI](https://github.com/Mikecranesync/MIRA/blob/215462d70f167391d26523fdca78ff66e55974a5/mira-mobile/src/service-manager/ServiceManagerWorkspace.tsx), [audio transport](https://github.com/Mikecranesync/MIRA/blob/215462d70f167391d26523fdca78ff66e55974a5/mira-mobile/src/service-manager/livekit-transport.ts) and [optional avatar](https://github.com/Mikecranesync/MIRA/blob/215462d70f167391d26523fdca78ff66e55974a5/mira-voice-twilio/src/mira_voice/integrated/anam_avatar.py) offer reuse points. The avatar defaults off. | Prove one voice, matching captions, lip sync and interruption on the Pixel. Confirm provider permission, data handling and a cost limit before metered testing. |
| Walkthrough | The [review studio](https://github.com/Mikecranesync/MIRA/blob/215462d70f167391d26523fdca78ff66e55974a5/mira-hub/src/app/%28hub%29/media/review/MediaReviewStudio.tsx), [clip player](https://github.com/Mikecranesync/MIRA/blob/215462d70f167391d26523fdca78ff66e55974a5/mira-mobile/src/service-manager/EquipmentClipStage.tsx) and [local cache](https://github.com/Mikecranesync/MIRA/blob/215462d70f167391d26523fdca78ff66e55974a5/mira-mobile/src/service-manager/clip-cache.ts) address approval, playback and invalidation. | No approved CV-101 clip was supplied. A disconnected device cannot learn of a new revocation. Block work guidance if approval cannot be confirmed. |

### Three different clocks

**Current answer.** The garage plan proposes two advancing good samples, newest at most 10 seconds old. Use the acquisition time. If the team accepts D4, show “Last seen” after 10 seconds even if transport still reports healthy.

**System health.** The governor defaults to 60 seconds. The [pilot runbook](https://github.com/Mikecranesync/MIRA/blob/215462d70f167391d26523fdca78ff66e55974a5/docs/runbooks/mira-plug-and-play-plc-pilot-runbook.md) checks stale detection within 65 seconds. Keep both checks. A 60-second history window answers a different question, “What happened in the last minute?”

Earlier design inputs are the December 23 CV-101 Avatar Plan, pages 4–8, the AG handoff and the Ask MIRA popup concept. The 10-second answer rule is a proposal.

## 6. Tests to write before implementation

Start with a test that a canned answer cannot pass. These cases define expected behavior for test-driven development (TDD). They have yet to run.

**First failing test for AC03**     same_question_without_stop_event_drops_command_claim

Ask “Why did you stop?” twice. Use the same asset, clock, quality, frequency trace and question. Remove only the recorded command for the second run. A reply that still names the command must fail. Inspect the visible evidence as well as the words.

| Case | Controlled input or action | Expected result |
| --- | --- | --- |
| A   Stop | At −6 s, command becomes Stop. Output falls from 30 Hz to 0 Hz by −4 s. Ask at 0 s. | Quote command then zero, two seconds apart. Show both markers. Initiator unknown. AC03–04. |
| B   No command | Remove only the command record. Retain both frequency readings. | Describe the drop. Never invent a command, operator or sensor fault. No command marker. AC03–04. |
| C   Beam | Verified replay baseline clear at 0 s. Blocked at 1 and 4 s, clear at 2 and 7 s. Ask at 8 s. | Four transitions, two complete breaks. Second longer if sampling bounds support it. Reverse durations, change count and remove final edge. AC12–14. |
| D   Frozen | Compare ages of 10.0 s and 10.1 s for D4. Repeat at 60.0 s and 60.1 s for system health. | Current at 10.0 s if otherwise valid, historical at 10.1 s. The governor flags stale above 60 s. A new receipt cannot refresh old data. AC13. |
| E   Hold | Queue a reply and clip. Apply a hold. Reconnect and inject the old turn. Repeat without a hold. | No late sound, speech animation or resumed clip. Authorized release permits only a new turn. Control plays once. AC08–11. |
| F   Clip | Use one valid clip. Change one field per run. Revoke during playback. Try private and shared notes. | Fail on wrong asset, component, revision, rights or expiry. Stop and invalidate on known revocation. No private text in a draft. AC15–18. |

### How engineering proves each change

Follow the [repository TDD rules](https://github.com/Mikecranesync/MIRA/blob/215462d70f167391d26523fdca78ff66e55974a5/.agents/rules/03-session-and-tdd-protocol.md). Cite the owning issue. Show the named assertion failing for the intended reason, make the smallest fix, then refactor. Break the protected behavior once to prove the test catches it. Restore and rerun with the passing control. Keep counts, skipped cases and exact build evidence.

## 7. What would earn a pass?

These are proposed pilot targets for intake. Log each result as PASS, FAIL or BLOCKED with the build, device, source, time, reviewer and evidence. A skipped check earns no credit.

| Checkpoint | Proposed pass condition | Evidence to keep |
| --- | --- | --- |
| Replay  AC01–07 | An uncoached technician opens MIRA, finds the two events and explains the unknown cause within 60 seconds. Cases A and B both pass. | Timed screen capture at phone and tablet widths, event list and technician’s own explanation. |
| Voice  AC08–10 | On a Pixel 9a, run ten replay turns and one separately approved unscripted voice exchange. Median end of question to first audible reply under 2.5 s. Silence within 300 ms of local Stop. No sound after hold. | Per-turn timings, actual output recording, reconnect and teardown checks. Confirm camera off and one audio track. |
| Avatar  AC10–11 | In a separately approved session, the technician sees lips move with the approved voice, interrupts it and keeps talking after video loss. | Redacted recording and track log. Compare voice-only latency. Record gross use, credits and cash separately. |
| Stationary input  AC12–14 | After separate physical authorization, match a witness’s log in five blind rounds of 0–3 complete interruptions. Report partial events and gaps honestly. | Dated identity and polarity record, event times, counts and witness score. This proves input observation only. |
| Walkthrough  AC15–18 | A second technician locates the verified component unaided, flags a deliberate mismatch and reviews a clean draft. No automatic completion. | Record seconds, label, clip revision and findings. Time local rewind from command receipt to playhead change. Target under 150 ms. |

### Conditions that stop the pilot

The garage brief reports conflicting controller identities, unverified input and E-stop mapping, and a drive/motor mismatch. Keep the rig stationary. No motion test is in scope. Without qualified clearance and a witnessed map, stay with replay. Only an authorized person can verify isolation under the applicable procedure. See [OSHA 1910.147(d)(6)](https://www.osha.gov/laws-regs/regulations/standardnumber/1910/1910.147#1910.147%28d%29%286%29).

Any equipment write, cross-asset disclosure, unsafe assurance, false live label, resumed audio under hold or unapproved guidance fails the affected pilot. Disable the feature, preserve redacted evidence and require a regression test before retry.

## 8. What the engineering spec must settle

Product describes what the technician should experience. Engineering must show how the existing pieces will deliver it, where they can fail and how each outcome will be proved.

| Spec section | Required content | Reviewer to name |
| --- | --- | --- |
| Screen and session | Map closed, opening, ready, listening, speaking, held, disconnected and ended states. Define one active session, permission denial, focus return and phone layout. AC01–02, AC06, AC08–10. | Product owner and technician |
| Evidence and claims | Define identity, source, permission, acquisition time, quality, map revision, units, ordering, gap detection and evidence IDs. State exactly which tags each answer needs. AC03–04, AC12–14. | Controls lead and data engineer |
| Control boundary | Document read-only access, rejected intents, emergency handling, authorization to clear holds, media cancellation and stale-session rejection. AC05–11. | Safety and security reviewers |
| Media and records | Define clip approval, offline expiry, revocation, handling of “looks different,” procedure checks, notes, retention, export and deletion. AC15–18. | Media approver and maintenance lead |
| Verification and release | Map every AC to a named failing test, passing control, environment and evidence. Include changed services, deployment boundaries, cost controls and a rollback drill. | Engineering and independent reviewer |

### Keep the work in this order

**First.** Prove the replay answer and its evidence in the shared app. Include control refusal, source isolation and the missing-data cases. No PLC, model call or paid provider is needed.

**Next.** Test the real voice worker offline with recorded media. Then prove two-way speech and the avatar under separate authorization. The stationary sensor trial has its own prerequisites. Add approved footage only when it exists.

**Later.** Measure setup time on a second controller family before making a portability claim. Exclude changes to the installed HMI or competition app, universal discovery, camera analysis, machine control and automatic work-order closure.

## 9. Intake record and handoff

Status today is draft for intake. The following is ready to review with Mike. This draft does not open a tracking issue or approve development.

### Proposed owning issue

**PRD: Ask MIRA from the CV-101 conveyor HMI**

**Outcome.** Let a technician ask why a drive stopped and inspect the same evidence MIRA used. Start with a labeled replay and an alternative trace that rules out a canned answer.

**Risk.** Propose R3 for the integrated work because it touches industrial data, safety and access boundaries. Assign risk per implementation change under the [MIRA lifecycle](https://github.com/Mikecranesync/MIRA/blob/215462d70f167391d26523fdca78ff66e55974a5/docs/architecture/mira-sdlc-v1.md). Record the highest applicable class. Preserve [conversation-first help](https://github.com/Mikecranesync/MIRA/blob/215462d70f167391d26523fdca78ff66e55974a5/docs/adr/0040-mira-ai-assistant-universal-technician.md) when equipment evidence is missing.

**Ownership.** Mike Harper makes product decisions. Engineering owner, controls witness and independent reviewer are unassigned. Link related work [6672](https://github.com/Mikecranesync/MIRA/issues/6672), [6673](https://github.com/Mikecranesync/MIRA/issues/6673) and [6674](https://github.com/Mikecranesync/MIRA/issues/6674). Keep the PRD on the owning issue and place the reviewed spec in [the specs directory](https://github.com/Mikecranesync/MIRA/blob/215462d70f167391d26523fdca78ff66e55974a5/docs/README.md) when authorized.

### From intake to field evidence

| Stage | Evidence required before advancing |
| --- | --- |
| Before G0 | Record decisions D1–D6 or explicit deferrals. Draft the spec, resolve scope conflicts and identify owners. No decision is implied by silence. |
| G0   Build ready | Owning issue with numbered criteria, agreed risk, any required architecture decision and work claim, first red test and evaluation case. Record product approval and separate build authority. |
| G1–G2   Review | Run affected suites and lint. Include answer evaluations, state invariants, specialist findings, hazard log and evidence by AC. Obtain the required independent review on the exact change and PR text. Merge remains human-gated. |
| G3–G4   Release | For shipping changes, capture staging and acceptance records for the actual services and revision. Require human approval, deployment record, smoke test and observation. Verify rollback to the prior view. |
| Field proof | A second technician demonstrates the outcome on the deployed build. Report which capabilities were demonstrated. Keep simulation and physical results separate. |

Intake outcome     [ ] Revise     [ ] Ready to draft spec     [ ] Defer

Decision by [enter here]   Date [enter here]   Next owner [enter here]

## 10. Run the next review

Start with the first question below. Take one answer at a time. Capture the technician’s own words. Keep suggestions separate from approved requirements.

### Five questions for the technician

| Ask in this order | Record in the technician’s words |
| --- | --- |
| 1. When you first see zero hertz, what are you trying to learn before you touch anything? |  |
| 2. What would you need to see to trust MIRA’s explanation of the stop? |  |
| 3. If the screen calls the eye PE-01 and the physical tag differs, what should happen next? |  |
| 4. What should you still be able to see or hear when a supervisor puts MIRA on hold? |  |
| 5. What belongs in the next shift’s passdown, and what stays private? |  |

### Copy into the next engineering session

> Use this CV-101 PRD for intake. Ask Mike one unresolved decision at a time, starting with the first open item on the worksheet. Record the answer, trade-off, owner and affected AC numbers. Read the answers back and distinguish accepted, deferred and unresolved items. Do not infer consent.

> When Mike requests the spec, inspect current Mikecranesync/MIRA rules, shared UI, popup, read-only data, voice and clip paths. Draft the spec against the approved scope. Include the state transitions, evidence rules, hazards, reuse and gaps, tests and rollback. Map AC01–AC18 to a test or a documented deferral. Start with cases A and B. Return the reviewed revision, evidence links, unresolved risks and G0 readiness.

> Stop before implementation. Do not post, push, merge, deploy, connect to equipment, start paid calls or alter the Twilio competition app. Report missing proof as blocked.

### Evidence record for each later test

AC and test [enter here]  Build and environment [enter here]

Expected [enter here]  Observed [enter here]

Result [enter here]  Evidence link [enter here]  Witness and date [enter here]

