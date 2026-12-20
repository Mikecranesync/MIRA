# ADR-0041: One-Touch Service Manager — Hybrid Twilio Voice Android SDK + Conventional Dialer in Capacitor 8

- **Status:** Proposed (Phase 1 Planning — Pending Owner Review & Build Authorization)
- **Date:** 2026-12-20
- **Deciders:** Mike (product owner), Engineering
- **Extends / Amends:** [ADR-0034](0034-native-mobile-static-capacitor-client.md) (Native mobile static Capacitor client & signed OTA boundary)
- **Honors:** [ADR-0040](0040-mira-ai-assistant-universal-technician.md) (Invariants I1–I7: conversation-first, safety non-negotiable, context upgrades never gates)
- **Full Specification:** [2026-12-20-one-touch-service-manager-spec.md](../specs/2026-12-20-one-touch-service-manager-spec.md)

## Context

`mira-mobile` is a static Vite + React 18 bundle inside a **Capacitor 8** native shell (`com.factorylm.mira`, Android `targetSdk 36`) with signed OTA web updates (`@capawesome/capacitor-live-update`, ADR-0034). PR #6602 (`v3.501.0`) shipped an OTA-only `UnifiedVoiceCompanion` launcher that opens `https://voice.factorylm.com/companion/join` in the external system browser.

While that launcher preserves ADR-0034's trust boundary, real plant-floor testing exposed a fundamental UX gap: a technician on a single smartphone must dial a PSTN number, switch to a browser, listen for a 6-digit pairing code, and type it in — breaking hands-free focus and separating voice from visual manuals and camera capture.

Additionally, auditing `mira-mobile/capacitor.config.ts` revealed a critical platform constraint: `CapacitorHttp.enabled: true` patches `window.fetch` on Android and buffers streaming SSE responses into a single chunk, preventing real-time SSE updates inside the packaged WebView unless WebSocket (`wss://`) or native plugin events are used.

## Options Considered

1. **Option A — Native Android Dialer (`tel:`) Only:** Zero native plugin work and `$0` Twilio cost for human calls, but leaves the FactoryLM app, cannot automatically bind an authenticated MIRA session without spoofable Caller ID, and cannot synchronize manuals/camera in-app.
2. **Option B — Native Twilio Voice Android SDK (`com.twilio:voice-android`) via Custom Capacitor 8 Plugin:** Keeps voice and synchronized visuals on the same screen inside FactoryLM, uses `com.twilio:audioswitch` + `Jetpack Core-Telecom` (`CallStyle` foreground service for Android 16 / `targetSdk 36`), eliminates manual 6-digit pairing via server-minted short-lived `VoiceGrant` JWTs, and lowers per-minute Twilio leg cost (`~$0.004/min` VoIP vs. `$0.0085/min` PSTN). Requires a native APK release for the plugin and permissions.
3. **Option C — Public PSTN + Manual 6-Digit Browser Pairing Only:** Already built and G1-approved for the Twilio competition's zero-install judge flow, but too high-friction for daily FactoryLM mobile app technicians.

## Decision

Adopt **Hybrid Option B + Option A**, while **preserving Option C untouched** for public / zero-install competition callers:

1. **Integrated MIRA Mode (Option B):** Build a thin Capacitor 8 Android plugin (`CapacitorTwilioVoice`) wrapping `com.twilio:voice-android`, `com.twilio:audioswitch`, and `Jetpack Core-Telecom` (`foregroundServiceType="phoneCall|microphone"` + `NotificationCompat.CallStyle`). Calling `POST /api/voice/sessions` using the existing Hub NextAuth session mints a 120-second single-use `VoiceGrant` JWT and a 30-second single-use `ws_ticket`, binding `CallSid ↔ job_id` server-side with zero manual 6-digit code.
2. **Conventional Telephone Mode & Offline Fallback (Option A):** Configurable E.164 destination (or secondary human contact) dials directly through Android `ACTION_DIAL` (`tel:`), incurring zero Twilio cost and zero server-side toll-fraud exposure. The Twilio TwiML App webhook **never** executes `<Dial>` to arbitrary numbers.
3. **Real-Time UI Sync over WebSocket:** The packaged React app renders the Live Field Sheet, `unpdf` OEM manual viewer, and `@capacitor/camera` photo uploader natively inside the local bundle, syncing over authenticated `wss://voice.factorylm.com/ws/companion` (bypassing `CapacitorHttp` SSE buffering).
4. **ADR-0034 Trust Boundary Preserved:** `server.url` remains **unset** and `allowNavigation` remains **empty**. The native VoIP plugin and Android manifest permissions ship strictly via the **native APK path** (bumping `nativeFingerprint`), while all React UI/UX screens remain eligible for **signed OTA** updates once the native shell is installed.
5. **Public Competition Path Preserved:** `POST /twilio/voice` continues to serve ordinary PSTN callers on the public DID with 6-digit `/companion/join` pairing untouched.

## Consequences

- **Positive:** One-touch, same-device voice + synchronized manual + mid-call camera UX; zero manual pairing in the happy path; zero toll-fraud surface; lower per-minute Twilio leg cost; full Android 16 (`targetSdk 36`) compliance.
- **Trade-offs:** Requires one native APK release (and iOS CallKit parity in a later phase) plus a Twilio API Key (`SK...`) and TwiML App SID (`AP...`) stored in Doppler before Phase B/C build begins.
- **No Unilateral Changes:** This ADR is `Proposed` only; zero production code, APK builds, or Twilio config changes occur until Mike explicitly authorizes Phase A/B/C/D implementation.
