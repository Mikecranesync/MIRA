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
2. **Option B — Native Twilio Voice Android SDK (`com.twilio:voice-android`) via Custom Capacitor 8 Plugin:** Keeps voice and synchronized visuals on the same screen inside FactoryLM, evaluates `Jetpack Core-Telecom` (`CallStyle` foreground service for Android 16 / `targetSdk 36`), eliminates manual 6-digit pairing via authenticated server binding, and lowers per-minute Twilio leg cost (`~$0.004/min` VoIP vs. `$0.0085/min` PSTN). Requires a native APK release for the plugin and permissions.
3. **Option C — Public PSTN + Manual 6-Digit Browser Pairing Only:** Already built and G1-approved for the Twilio competition's zero-install judge flow, but too high-friction for daily FactoryLM mobile app technicians.

## Proposed decision and veto conditions

Prefer B with A as the explicit human fallback. Keep C independently operable. The value is one screen and fewer pairing steps. Confirm distribution terms, egress authority, device behavior and actual cost before adopting B. A sample app license does not establish redistribution rights for the SDK. If a dependency conflicts with AGENTS.md, keep the fake adapter and A/C until an approved substitute or documented owner exception exists.

- The existing cookie jar authenticates to Hub alone. Hub authorizes membership and budget eligibility, then calls the private voice broker. The broker owns atomic admission, Twilio identity binding and one-use socket tickets. A VoiceGrant is a bearer credential. Expiry cannot enforce single use or bound pre-webhook charges.
- The incident ledger owns holds, equipment generations and disclosures. REST commands and authenticated WebSocket snapshots share that authority. Audio transport, visual synchronization and safety state advance independently.
- Core-Telecom owns endpoint requests and call arbitration. Twilio handles media. Omit AudioSwitch in this design. Prove privacy on route loss and process recovery on Pixel before adopting the combination.
- Keep server.url unset, allowNavigation empty and signed OTA fingerprint checks intact. Ship native permissions, secure storage, an independent native external-launch and dialer hold guard (blocking both companion URLs and E.164-normalized known public voice DIDs across primary and secondary contacts under an offline-safe destination policy) and the bridge through APK, and enforce a minimum safe client baseline (`minSafeVoiceApkVersion` / `nativeFingerprint` whose embedded recovery bundle and native shell both enforce the guard, plus a minimum rollback-compatible bundle floor). Because an untouched legacy APK (`< minSafeVoiceApkVersion`) running its embedded bundle offline cannot enforce a future bundle floor or native guard, require verified replacement or retirement of all unguarded legacy clients for pilot tenants before relying on cross-device hold continuity (any reachable app-originated public launcher on an untouched legacy install blocks pilot eligibility). Gate integrated UI on negotiated support. Roll back to verified human dialer and documentation-only fallback whenever integrated continuity cannot be established or an incident hold is unresolved; never route a held app incident into the separate public external companion store or known public voice DIDs for procedural guidance, while keeping independent public competition dialing and pairing operable.
- Isolate provider configuration, routes, storage, quotas and kill switch from the public DID, /twilio/voice and /companion/join. The competition flow has independent regression and rollback tests.

The linked specification controls phase gates, tests and failure behavior. This proposal grants no build, spend, publication or deployment authority.
