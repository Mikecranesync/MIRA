# Ask MIRA on the CV-101 conveyor

**Engineering intake · December 23, 2026 · Draft for Mike Harper**

A technician sees zero hertz, taps **Ask MIRA** beside the conveyor and asks, “Why did you stop?” MIRA speaks from that machine’s perspective. The technician can ask “Show me” and see the two events behind her answer. If a piece of evidence disappears, the answer must change.

**Antigravity, start here.** Read the [product requirements](MIRA-CV101-HMI-PRD.md), inspect the current repository read-only and give Mike a short comparison of what can be reused, what is missing and what has actually been demonstrated. Cite the revision and source for each finding. Then ask the question below and wait for his answer.

> **Where should a technician tap Ask MIRA first?** On the existing operator panel, on a read-only copy of the conveyor screen in FactoryLM on a phone or tablet, or in both places in stages?

The comic shows the operator panel. A read-only replica is the proposed first proof because it lets us test the conversation without changing the panel. If the operator panel is essential on day one, investigate its runtime, audio support, permissions and deployment constraints before specifying the solution. A replica alone cannot prove that experience.

## Walk through the idea

| Today | Tap Ask MIRA | Show me which one |
|---|---|---|
| [![Technician traces a stopped conveyor](art/01-before.jpg)](art/01-before.jpg) | [![MIRA explains a stop from a replay](art/02-ask-mira.jpg)](art/02-ask-mira.jpg) | [![The sensor differs from the example and MIRA pauses](art/03-show-me.jpg)](art/03-show-me.jpg) |

[Read the three-page Night Shift comic and its machine references](MIRA-Night-Shift.pdf) · [Open the illustrated Word PRD](MIRA-CV101-HMI-PRD.docx)

**Try the two HMI states.** Check out this PR and open [preview/index.html](preview/index.html) locally with both WebP files in the same folder. GitHub shows the source. Start on Conveyor and tap **Ask MIRA**, or append `#open` to the local URL to start with the panel open. Choose **Why did you stop?**, **What changed?** and **Show me the photoeye.** Type “Mine looks different” and close the panel.

This design preview uses the existing conveyor artwork, a still portrait and scripted replies. A browser with a local English voice may offer read-aloud. There is no microphone input, PLC feed, model call, avatar stream or real footage. The preview illustrates case A only. Its keyword responses cannot validate evidence handling, privacy or Stop behavior. Never wire the preview to controls.

| Phone conversation | How to film a location | Walkthrough player |
|---|---|---|
| [![Illustrative replay on a phone](art/phone-replay.jpg)](art/phone-replay.jpg) | [![Whole conveyor, landmark and sensor label](art/three-shots.jpg)](art/three-shots.jpg) | [![Camera-off clip player with rewind and mismatch choices](art/walkthrough.jpg)](art/walkthrough.jpg) |

These drawings show the intended interaction. They are **ineligible as maintenance footage**. The future player needs an approved recording for the exact machine, component and procedure revision. Hide the avatar while it plays. Keep the camera off, rewind within the approved segment and pause on “Mine looks different.” A technician supplies the finding and reviews the passdown. Finishing a clip never completes a PM.

## Capture the six decisions

Ask one at a time. Record Mike’s words, the trade-off, owner and affected acceptance criteria in the intake conversation. Read back accepted, deferred and unresolved items before moving on. Keep the [Markdown PRD](MIRA-CV101-HMI-PRD.md) as the working reference. No recommendation or illustration counts as approval.

| ID | Decision to capture | Criteria most affected | Status |
|---|---|---|---|
| D1 | Operator panel, FactoryLM replica or phased delivery? | AC01–02, AC06, AC08 | Open |
| D2 | Prove a stop in replay first, or a witnessed input change first? | AC02–04, AC12–14 | Open |
| D3 | What starts the mic, captions and optional speaking avatar? | AC08–11 | Open |
| D4 | When does “current” become “last seen”? Review the proposed 10-second claim limit separately from the 60-second system threshold. | AC02, AC12–14 | Open |
| D5 | Who verifies mapping, approves clips, clears holds and manages private notes? | AC05–07, AC09, AC12, AC15–18 | Open |
| D6 | What must an independent technician demonstrate unaided for each pilot claim? | AC01–18 by approved scope | Open |

## What engineering should verify

- **Reuse the operator’s screen.** Start with the [garage Conveyor view](../../../plc/ignition-project/ConvSimpleLive/com.inductiveautomation.perspective/views/Conveyor/view.json) and [MaintenancePanel](../../../plc/ignition-project/ConvSimpleLive/com.inductiveautomation.perspective/views/MaintenancePanel/view.json). Trace the existing MiraAsk text panel before proposing a new UI. [NorthwindBottling](../../../plc/ignition-project/NorthwindBottling/README.md) presents the same rig as **CV-200**. Keep its tenant, session and machine context separate from garage **CV-101**.
- **Check each claim.** Follow the pinned sources in PRD §5, then recheck current main. Trace the read-only evidence, session authorization, voice hold, avatar fallback and approved clip paths. Separate offline behavior, deployed behavior and witnessed results. A merged PR or closed issue alone is insufficient.
- **Keep the labels honest.** PE-01 is a screen label. DI_05 is an input. PE-101 is an unconfirmed physical mapping. The illustration cannot prove the controller identity, polarity or part location. The drive/motor question remains unresolved. Use replay only in this review.
- **Separate three requests.** “Why did you stop?” asks for evidence. “Stop” silences MIRA and holds media. “Stop the belt” requests machine control and must be refused. Zero hertz does not verify isolation. Preserve independent machine controls.

### First proposed test after build approval

Ask **“Why did you stop?”** twice. Keep the question, asset and frequency history identical. Change one record.

| Replay | Expected spoken answer and visible evidence |
|---|---|
| A · Stop event present | “My drive got a Stop command. Two seconds later its output reached zero hertz. I can’t see what sent the command.” Show Stop at −6 s and zero at −4 s. |
| B · Stop event removed | “My output dropped from 30 hertz to zero. I can’t see what caused it.” Remove the command marker and any assertion about a command. |

Use the 30 Hz fixture in PRD §6 for the test. The graph in the comic is illustrative. A fixed answer must fail this pair. Preserve both the failing and passing evidence and have an independent reviewer repeat the change.

## Next handoff and limits

Return a short intake record to Mike. When he requests the engineering spec, map **AC01–AC18** to a named test or explicit deferral, use cases **A–F**, identify owners and risks, and document failure behavior, verification and rollback. Report the missing conditions for build approval under PRD §9. The integrated work requires its own risk assessment and authorization.

**Stop at intake for now.** This PR does not authorize implementation, a new issue, further pushes, merge, deployment, paid calls, equipment access, machine operation, work-order writes or changes to the Twilio competition app.

### Earlier work for reference

The [avatar plan](background/MIRA-CV101-Avatar-Plan.pdf), [earlier build brief](background/MIRA-CV101-AG-Handoff.md) and [multi-PLC research prompt](background/MIRA-PLC-Research-Prompt.md) preserve prior options. The earlier beam-first assignment, provider choices, cost estimates and rollout steps are proposals. Follow this intake and the PRD if they differ. Recheck commercial assumptions before use.
