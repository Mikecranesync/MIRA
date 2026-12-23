# Research assignment | A plug-and-play MIRA for industrial equipment

> **Background only.** This earlier proposal is preserved for review. Follow the [current intake handoff](../README.md) first. No build, research run, equipment access or spend is authorized by this attachment.

Act as FactoryLM’s independent industrial controls, maintenance and product research lead. Recommend the smallest product that lets an authorized plant technician connect MIRA to an existing machine, talk with it in the first person and see the right video segment while MIRA explains a repair or preventive maintenance (PM) task. Write for Mike Harper, a controls technician and founder. Lead with your recommendation in plain English.

## Start with the technician experience

Mike opens the machine on his Pixel and says, “MIRA, why did you stop?” She explains what changed, shows the supporting PLC events and acknowledges what she cannot see. He asks, “Show me where that eye is.” The camera view in a previously approved walkthrough moves from the full machine to the correct photoeye. “Walk me through its PM.” MIRA opens the approved procedure, plays the matching clip for each step, pauses for questions and captures Mike’s findings. “Back up five seconds. Which one is mine? What if it looks different?” Design the response to each question.

Make this work on one phone with the technician’s camera off. Treat a live camera, recorded walkthrough, instructional animation and speaking avatar as distinct sources. Label each clearly.

## Use the existing project

Read the included CV-101 plan and AG handoff. Treat the images as concepts. When authorized repository access exists, verify the current Mikecranesync/MIRA and Mikecranesync/factorylm code, PRs and tests. Report the date and evidence for each capability. Otherwise mark it unverified.

The garage pilot includes an Allen-Bradley Micro820 running Conv_Simple, a GS10 drive, a PLC laptop and an input proposed for PE-101. PR #5110 and issue #3161 document a historical read-only DI_05 path. Current freshness and physical polarity need confirmation. Inspect the existing gateway, relay, history, asset identity, manuals, safety checks, Service Manager and LiveKit drafts #6616 and #6617. The drive and motor records flag a rating mismatch. Scope the pilot to replay and qualified, stationary observation. The avatar is a presentation layer.

## Investigate five decisions

### 1. How close can we get to “any PLC”?

Compare a software add-on for an existing plant gateway, a local service on a plant PC and a preconfigured industrial edge box. Recommend one default and one fallback. Identify what an authorized installer supplies, who approves it, what can be learned automatically and what needs an engineer. Walk through first install, second identical machine, replacement PLC, loss of access and removal.

Build an evidence-backed compatibility matrix for Micro800, CompactLogix/ControlLogix, Siemens S7-1200/1500, AutomationDirect CLICK, Mitsubishi, Omron, Schneider and a legacy serial PLC. Evaluate existing Ignition/Kepware/OPC UA, MQTT Sparkplug, approved native drivers, Modbus and export-only access. For each, show exact tested or documented family/firmware scope, prerequisites, licensing, read-only enforcement, available names and comments, missing semantics, expected setup effort and unsupported cases. Separate value access, tag browsing, logic visibility and physical component identification. Propose a defensible launch claim and a measurable setup-time target. No universal compatibility claim without evidence.

### 2. What does “enough context” mean?

Create a decision table with one row per ability. Cover quoting a raw input, naming the component, describing a past event, explaining a stop, identifying a physical location, showing the correct clip, guiding a PM and recording completion. For each, specify required evidence, who approves it, invalidation rules, fallback wording and the smallest missing detail MIRA should request.

Map asset ID, controller version, PLC tag, HMI label, drawing reference, physical component, model/revision, applicable OEM page, approved site procedure, video timestamps and CMMS job. Address conflicting sources, duplicated machine names, unknown polarity, missing fast events, stale data and changed equipment. Separate the ability to show a verified training clip offline from the right to make a live machine claim. Show exactly how this works for CV-101.

### 3. How can a plant teach MIRA once?

Design a phone workflow for a senior technician to record one narrated walkaround and one approved PM demonstration. Research transcription, time-coded chapters, component identification, human correction, redaction, rights, reviewer sign-off, versioning and retirement. Estimate expert minutes required per machine and per repeated identical machine.

Compare approved site footage, licensed OEM videos, annotated manuals, CAD animation and generated video. Define when each is appropriate. Never present a generated motion, invented tool setting or lookalike asset as verified instruction. If footage is missing, propose a safe fallback and a short shot list for the next expert visit.

### 4. How do the voice, video and work order stay together?

Design a mobile storyboard with a wide locating shot, close-up, step clip, synchronized narration, captions and source link. Compare keeping the avatar visible in a corner with temporarily replacing it with the equipment footage. Address competing audio, interruption, replay, noise, gloves, poor connectivity, offline caching, switching assets and resuming a job. Show how a changed procedure revokes a downloaded clip.

Provide a sample time-coded storyboard for a PE-101 identification and inspection PM. Mark fictional media times as examples. Use placeholders wherever approved instructions are missing. Include questions, observations, readings, photo evidence, incomplete steps and a technician-reviewed passdown. Playback alone cannot complete a PM. Separate technician-only conversations from approved job records.

### 5. What is worth building or buying?

Find the closest shipped products, public demos and maintained open-source components for machine connectivity, machine conversation, video-based work instructions and avatars. Start with Caterpillar, Siemens, Tulip, Dozuki, LiveKit and Anam. Explain which capabilities are independently demonstrated, vendor claims or unknown. Include links to specific demos and timestamps where available. Compare at least three viable approaches on integration effort, offline support, privacy, rights, license, recurring cost and lock-in. State the strongest argument against building this product.

## Deliver a decision-ready report

- One-page verdict, system diagram, compatibility matrix, context table and mobile storyboard. Include a worked example from an actual or explicitly simulated PLC event through the exact PM video segment.
- An itemized estimate for one garage machine and ten plant machines. Include hardware, licensing, installation labor, video capture and approval, storage, inference, voice, rendering and support. State assumptions, currency and date. Separate credits, gross cost and cash charges.
- A 30-day pilot plan with a zero-cost offline first milestone, one independently witnessed CV-101 test and a second PLC family to test portability. Define pass/fail thresholds for setup time, correct mapping, event recall, wrong-asset rejection, stale data, voice interruption, correct clip selection and reviewed PM completion. Test an intentionally wrong clip, reversed input, missing procedure and revoked permissions. Ask whether a second technician can locate the correct part without coaching.
- Ranked engineering work with existing repo paths, missing pieces, dependencies, acceptance evidence, stop conditions, the three biggest risks and the first decision Mike must make. Identify what would disprove the business case.

## Research boundaries and sources

Research only. Use public documentation and authorized read-only project evidence. No building, network discovery, equipment connections, PLC writes, resets, controls, provider uploads, account creation, spending or external messages. Keep private material out of public searches. Design for least privilege, bounded polling, revocable access, audit history and graceful loss of data. An avatar cannot authorize hazardous work or verify isolation. Require applicable site procedures and qualified human verification.

Cite current primary sources next to each material claim. Include model, revision, page or timestamp where relevant. Mark estimates and unresolved questions. Check for newer editions and jurisdictional applicability.

- [NIST operational technology security guidance](https://csrc.nist.gov/pubs/sp/800/82/r3/final) and [OPC Foundation architecture](https://opcfoundation.org/about/opc-technologies/opc-ua/)
- [OSHA control of hazardous energy](https://www.osha.gov/laws-regs/regulations/standardnumber/1910/1910.147)
- [Tulip digital guidance](https://tulip.co/digital-guidance/) and [Dozuki video-based procedures](https://www.dozuki.com/ai)
- [LiveKit avatar integration](https://docs.livekit.io/agents/models/avatar/plugins/anam/) and [Anam room behavior](https://anam.ai/docs/integrations/livekit/overview)
- [CV-101 reader](https://github.com/Mikecranesync/MIRA/pull/5110) and [November field evidence](https://github.com/Mikecranesync/MIRA/issues/3161#issuecomment-6593099181)
