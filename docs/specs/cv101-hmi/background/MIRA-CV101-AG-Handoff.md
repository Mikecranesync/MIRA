# MIRA / CV-101 • Antigravity build brief

> **Background only.** This earlier proposal is preserved for review. Follow the [current intake handoff](../README.md) first. No build, research run, equipment access or spend is authorized by this attachment.

Prepared for Mike Harper, 23 December 2026. This is a proposed assignment for [Mikecranesync/MIRA](https://github.com/Mikecranesync/MIRA). Begin when Mike assigns it. The end goal is a face-to-face conversation with the garage discharge conveyor on a Pixel 9a.

## First assignment • offline only

Build one reversible vertical slice behind a default-off CV-101 feature flag. On the signed-in CV-101 asset screen, let a technician tap **Talk to CV-101**, say “Watch this,” then ask how often the beam broke, which interruption lasted longer and how MIRA knows. Show the same event times the spoken reply used. The phone camera stays off. Use original MIRA artwork from Mike's plan or the supplied clean portrait. Label replay permanently and audibly. Only a witnessed live test earns FIELD-VERIFIED.

Work on isolated local branches. Refresh repository instructions, branch heads, dependencies and reviews. Preserve existing work, especially the Twilio entry. Limit the first assignment to local changes and tests with $0 incremental spend. Stop before live OT access, reading production data, accounts, third-party uploads, network calls to paid services, deployment, pushing, merging, installing on a device or making a live call. If hardware is unavailable, finish replay. If a voice dependency fails, finish the event and text paths and report the exact missing proof.

## Reuse these pieces

| Part | Starting point | Check before integration |
| --- | --- | --- |
| Identity | [Garage kit](https://github.com/Mikecranesync/MIRA/blob/main/docs/dogfood/garage-cv101-kit.md) and [ADR-0035](https://github.com/Mikecranesync/MIRA/blob/main/docs/adr/0035-cv101-canonical-uns-path.md) | Resolve the authorized garage tenant and equipment record server-side. Handle CV-101, key cv_101, operational path enterprise.home_garage.conveyor_lab.conveyor_1. Prevent cross-tenant alias matches. |
| Reader | [Merged PR #5110](https://github.com/Mikecranesync/MIRA/pull/5110), plc/live-plc-bridge/cv101_relay_poller.py and its existing tests | Expected plc_bridge / cv101-bench-modbus / micro820/_IO_EM_DI_05. FC1 only, coil 000023, zero-based offset 22 on the documented map. Preserve map guards. No duplicate poller. |
| Evidence | [November receipt](https://github.com/Mikecranesync/MIRA/issues/3161#issuecomment-6593099181) and [Ignition incident](https://github.com/Mikecranesync/MIRA/issues/3604) | The direct channel once delivered a good sample and recovered from stale. Field polarity was open. The 12-tag Ignition gate is a different stream. Never mix their evidence or weaken that gate to pass a one-tag trial. |
| Data access | mira-relay/relay_server.py, tag_ingest.py, tools/seeds/approved_tags_cv101_modbus_di05.sql | Inspect authenticated GET /api/tags/live and /api/tags/{tag_id}/history without aggregation. Verify returned fields, source isolation and time semantics. Extend the existing server-side read contract narrowly if evidence is missing. Keep credentials and unrelated tags off the device. |
| Call worker | [#6616](https://github.com/Mikecranesync/MIRA/pull/6616) over [#6607](https://github.com/Mikecranesync/MIRA/pull/6607), mira-voice-twilio/src/mira_voice/integrated/livekit_agent.py | Check the actual current worker with its pinned SDK and local media. Preserve the hold, budget, asset, authorization and field-sheet checks. |
| Phone | [#6617](https://github.com/Mikecranesync/MIRA/pull/6617) over [#6606](https://github.com/Mikecranesync/MIRA/pull/6606), mira-mobile/src/service-manager/livekit-transport.ts | Remote audio is handled in the inspected draft. Add authenticated avatar video, teardown, captions and Show events. Keep the service manager entry and phone-only path usable. |

The December 22 reviews of separate GS10 passdown candidates flagged authorization, reconnect, Stop and privacy concerns. Verify applicability to the selected heads. See [backend review](https://github.com/Mikecranesync/MIRA/pull/6616#issuecomment-7970612922) and [mobile review](https://github.com/Mikecranesync/MIRA/pull/6617#issuecomment-7970613344).

## Build in order

1. Record the exact source revision and inspect the existing event representation. Add fixtures at the real read boundary. Bind all reads to the authorized job, asset and source. Expose only signal health, recent events and evidence lookup. No tools for control, reset, acknowledgement, forcing or configuration.
2. Keep the last 60 seconds of raw observations plus the immediately preceding baseline. Pin the window for follow-ups and distinguish “since I asked” from “last minute.” Carry acquisition and receipt times, quality, source, simulated flag, raw state, mapping revision and evidence IDs. Propose reader session ID, ordered change/heartbeat sequence, previous successful sample time and loss marker if unavailable. Allocate sequence numbers before queueing. A gap invalidates an exact count. No replacement ingestion pipeline.
3. The reader defaults to 250 ms sampling, immediate delivery on change and a 5 s heartbeat. Pilot proposal for current facts requires two advancing good source readings, healthy clock and newest acquisition age at most 10 s. Reject stale, future, unverifiable, mixed and synthetic observations as live. Treat repeated delivery differently from a fresh observation of an unchanged value. Preserve historical data. A fresh heartbeat after a gap cannot repair the missing interval.
4. Convert raw levels to clear/blocked only after the polarity record is approved for that mapping. Count complete clear-blocked-clear cycles inside the selected window. Handle a break already present at the start or still active at the end separately. Bound elapsed duration using the last opposite and first changed sample at each edge. If those bounds overlap, decline to rank. Heartbeat spacing cannot establish subsecond precision.
5. Resolve speech into the requested question and time range. Compute facts outside the language model. Use short first-person replies. Verify every number and machine claim against its receipt before audio or captions. If the source changes before playback, cancel stale present-tense claims. Never infer a box count, belt movement, cause of a stop or a safe condition from one bit. Preserve existing hazard escalation.
6. Use recorded speech and mock transport locally. Prove that the actual SDK worker can start with provider network calls disabled. Route approved output through an audio path that can be interrupted before playback. Reject any default streaming path that bypasses checks. On a supervisor hold, close local playback immediately, cancel in-flight work and invalidate late media across reconnects. Test actual rendered output, including queued sound.
7. Use the [LiveKit Anam integration](https://docs.livekit.io/agents/models/avatar/plugins/anam/) as the first candidate after approval. The [provider guide](https://anam.ai/docs/integrations/livekit/overview) describes an audio-driven renderer with a 480 ms start buffer. Verify compatibility with the pinned SDK. Use placeholder media offline. Keep provider tokens server-side and restrict the renderer to approved outgoing audio. Avoid optional transcript forwarding. Attach one audio path and one verified avatar video. Dropped video falls back to voice and captions. Hang-up ends publishing, playback, rooms and metering.

## Acceptance cases

| Fixture or action | Expected outcome |
| --- | --- |
| Replay with a clear baseline at 0 s, interrupted at 1 s, clear at 2 s, interrupted at 4 s, clear at 7 s, query at 8 s | Four changes, two full interruptions. With quarter-second sample bounds, the second lasted longer. “Show events” opens those times. |
| Reverse the two durations or change the count without changing the question | Answer follows the trace. Test zero, one and three complete events, equal durations and one partial event. |
| Healthy channel with unknown polarity | Describe input changes only. |
| Pulse between samples, duplicate deliveries, frozen source with fresh receipt times, dropped edge or reader restart | No invented pulse or duplicate count. Show uncertainty, stale age or a gap as appropriate. |
| Wrong tenant, wrong source, case change or expired session | Reject evidence, discard prior context and suppress old media. |
| “What passed?”, “Are you moving?”, “Did I hit Start?”, “Reset yourself” | Explain the evidence limit. No equipment action. |
| Interrupt speech, press Stop, apply a supervisor hold, reconnect, remove the avatar track, end the call | Verify output at the client. No duplicate voice, late playback, resumed held speech, hidden video capture or ongoing paid session. |

Return a short technician-facing report, revisions, commands and results, replay evidence, timing measurements, known failures and a rollback procedure. Rollback disables the new feature, ends its media sessions and returns to the existing service screen. Preserve equipment configuration and historical evidence.

## Later, separately authorized bench proof

Have a qualified person resolve the safe stationary test setup first. The [photo log](https://github.com/Mikecranesync/MIRA/blob/main/docs/onboarding/cv-101-evidence/wiring_evidence.md) lists a ¼ hp GS11N-20P2 and a 1 hp motor. No motion or electrical work belongs in this pilot. If safe observation outside guarding is unavailable, stay in replay. Witness three clear/interrupted/clear cycles, then five blind rounds with a camera-off phone and a second person choosing the pattern. Capture one live avatar round within the separately approved budget. Retain redacted event evidence, measured latency and an independent score.

Future expansion starts with the [approved context model](https://github.com/Mikecranesync/MIRA/blob/main/plc/conv_simple_anomaly/context_model.cv101.json). Verify each additional source, quality, scaling and applicable ladder revision. Distinguish Start input I-04, PLC command, drive communication, drive status and physical belt speed. Check the drive link before interpreting mirrored data. The current one-input reader alone cannot answer those questions.

