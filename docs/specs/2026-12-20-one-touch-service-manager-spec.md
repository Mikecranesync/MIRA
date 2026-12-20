# Engineering Specification: FactoryLM One-Touch Service Manager

**Status:** Phase 1 — Engineering Specification & UX Plan (Review Gate — No Production Code)  
**Date:** 2026-12-20  
**Target Surface:** `mira-mobile` (Capacitor 8 + Vite + React 18) + `mira-voice-twilio` (`https://voice.factorylm.com`) + `mira-hub`  
**Related ADRs:** [ADR-0034](../adr/0034-native-mobile-static-capacitor-client.md), [ADR-0040](../adr/0040-mira-ai-assistant-universal-technician.md), [ADR-0041](../adr/0041-one-touch-service-manager-voice-sdk.md)  
**Competition & Safety Baselines:** PR #6591 (`feat/mira-voice-conversationrelay`), PR #6592 (`docs/mira-voice-specification`), PR #6602 (`594689f99`), `feat/mira-voice-g2-live-and-ui` (`c2b721391`)

---

## 1. Audit of Existing Architecture

### 1.1 Ground-Truth Codebase & Branch Inventory (Verified 2026-12-20)

| Component | Verified Location / Ref | What Exists Today | Reusable As-Is | Missing / Needs Revision |
|---|---|---|---|---|
| **Native Mobile Shell (`mira-mobile`)** | `origin/main` (`594689f99`, `v3.501.0`) | Capacitor 8 (`@capacitor/android ^8.0.0`, `applicationId: com.factorylm.mira`, `minSdk 24`, `compileSdk/targetSdk 36`), Vite 6 + React 18, signed OTA via `@capawesome/capacitor-live-update 8.4.1`, `@capacitor/camera ^8`, `unpdf 1.6.2`, `CapacitorHttp` cookie jar, FactoryLM `--fl-*` tokens. | Shell, auth cookie jar, signed OTA pipeline, camera plugin, PDF renderer (`unpdf`), FactoryLM design tokens, 5-tab unified workspace. | No native VoIP plugin (`com.twilio:voice-android`), no `RECORD_AUDIO` / `BLUETOOTH_CONNECT` / `FOREGROUND_SERVICE_PHONE_CALL` manifest permissions, no persistent Call Service Manager button. |
| **Voice Companion Helper (`voice-companion.ts`)** | `mira-mobile/src/unified/voice-companion.ts` & `UnifiedVoiceCompanion.tsx` (merged in PR #6602) | HTTPS-only base URL normalizer (`DEFAULT_VOICE_COMPANION_BASE_URL = "https://voice.factorylm.com"`), strips `?t=` URL tokens, `sanitizeVoicePhoneHref()` (`tel:` validator for 7–15 digits), external browser launcher (`window.open(..., "_blank")`) for `/companion/join` and `/companion/join-reader`. | URL hygiene, zero-`?t=` enforcement, E.164 sanitization base, `preferencesStore` persistence pattern. | Opens external system browser (forces context switch away from app), requires manual 6-digit pairing, no programmable Service Manager settings (name, mode, plant defaults, admin lock, secondary contact, audio routing, test call), no automatic session binding. |
| **Standalone Voice Service (`mira-voice-twilio`)** | `origin/feat/mira-voice-g2-live-and-ui` (`c2b721391`) | FastAPI + SQLite WAL + Twilio `<ConversationRelay>` (`Deepgram` STT + `Google en-US-Journey-D` TTS) + Direct OpenAI `gpt-5.4-mini` (`store: false`, zero Anthropic/Claude), 20-entry verified OEM store (`ABB ACS150 F0001 p. 130` etc.), monotonic safety holds (`HAZARD_TERMINAL`, zero verbal unlock, zero "Restart Authorized"), human-ready Companion UI + `GET /api/field/session` cookie auto-resume, shift vs. management orthogonal release & live SSE revocation, 160 offline + Playwright tests. | Entire voice intelligence pipeline, `IncidentController`, `SafetyEnforcer`, `OEMKnowledgeStore`, `SQLiteIncidentLedger`, `ReportingService`, `SSEBroker`, `SQLiteACLStore`, public PSTN `/twilio/voice` + `/companion/join` competition path. | No `POST /api/voice/sessions` authenticated session minting, no Twilio `VoiceGrant` AccessToken minting for native SDK, no `CallSid`-to-session server binding for VoIP SDK calls, no WebSocket companion event stream (required to bypass `CapacitorHttp` SSE buffering), no mid-call photo ingestion endpoint. |
| **Reference Prototype & Spec** | PR #6591 (`d632889eb`), PR #6592 (`f7ffc2f46`) | PR #6591 holds reference Twilio route script (`configure_twilio_route.py`); PR #6592 holds Draft 10 competition spec (`MIRA_VOICE_SPEC.md`, Codex-approved). | Competition governance, 4-number settlement ledger, `D6` brute-force protection, `D7` OEM citation contract, `G6` budget guardrails. | Draft 10 assumes PSTN + manual 6-digit browser pairing; does not cover native in-app VoIP SDK automatic session association. |
| **ADR-0034 & ADR-0040** | `docs/adr/0034-*.md`, `docs/adr/0040-*.md` | ADR-0034 mandates local static bundle + signed OTA (no `server.url`, no `allowNavigation`), native plugins via APK only. ADR-0040 binds I1–I7 (help never waits on setup; safety is non-negotiable; labels distinguish evidence). | All trust boundaries and product invariants stand. | Needs **ADR-0041** to authorize the native Twilio Voice Capacitor 8 plugin + Android 16 Telecom foreground service while keeping `server.url` unset and `allowNavigation` empty. |

### 1.2 Independent Live Deployment Verification (Verified 2026-12-20 05:16 ET, `$0.00`)

- **DNS:** `voice.factorylm.com` resolves to `40.160.141.61`.
- **TLS:** Valid Let's Encrypt certificate (`CN=voice.factorylm.com`, issuer `YE2`, valid `2026-12-19` to `2027-03-19`).
- **Health:** `GET https://voice.factorylm.com/health` → `HTTP 200 OK`, `git_commit_sha: c2b721391f6c754f15e388492876254c74b4556a`, `companion_bundle_sha256: 7c10da47...`, `offline_only_mode: false`.
- **Webhook Security:** Unsigned `POST https://voice.factorylm.com/twilio/voice` → `HTTP 403`; validly signed `POST` → `HTTP 200 OK` returning `<ConversationRelay url="wss://voice.factorylm.com/ws/voice?token=..." ...>`.
- **WebSocket Gate:** Unauthenticated `wss://voice.factorylm.com/ws/voice?token=invalid` → rejected `HTTP 403` through nginx.
- **Critical Native Transport Catch (`mira-mobile/capacitor.config.ts`):** `CapacitorHttp.enabled: true` patches `window.fetch` on Android and buffers streaming SSE responses into a single chunk. Therefore, real-time voice-to-UI synchronization inside the packaged React app **must** use native WebSocket (`wss://voice.factorylm.com/ws/companion`) or native Capacitor plugin events — **never** `window.fetch` SSE.

---

## 2. Programmable Call Service Manager Button & Settings

### 2.1 Persistent Button Placement & Ergonomics
- **Placement:** Persistent floating or top-header primary action button (`Call Service Manager` with phone icon + active-call pulse indicator) visible on Home, Work Orders, Assets, and Chat tabs — never buried inside Settings.
- **Gloved & One-Handed Ergonomics:**
  - Minimum touch target: **`56 × 56 dp`** for the primary Call / Hang-Up buttons, **`>= 48 × 48 dp`** for all in-call controls (Mute, Speaker, Bluetooth, Camera, Notes), with `>= 12 dp` spacing between adjacent targets to prevent gloved mis-taps.
  - Bottom-thumb reachable zone for primary call actions on 6.1–6.7" phones (Pixel 9 / 9a) and tablets (Galaxy Tab S9 FE).
  - High contrast (`>= 7:1` AAA for Safety Hold & Hang-Up, `>= 4.5:1` AA for all body/control labels) using canonical FactoryLM tokens (`--fl-accent` for action, `--fl-ok` for active live call, `--fl-warn` for reconnecting/caution, `--fl-fault` for safety hold & hang-up).
  - Full TalkBack / accessibility labels (`aria-label`, `role="status"`, `aria-live="assertive"` on safety holds).
- **Double-Tap & Accidental Dial Prevention:**
  - Immediate state lock (`idle → preparing`) on first tap with 1,500 ms debounce + visual spinner ("Connecting…") so gloved double-taps can never place duplicate calls.
  - Optional 1-tap confirm sheet when configured in Conventional Phone mode on shared devices.

### 2.2 Programmable Configuration Schema

| Setting | Type / Validation | Default / Behavior | Security & Governance |
|---|---|---|---|
| **Service Manager Display Name** | `string` (1–40 chars, plain text) | `"MIRA Service Manager"` (or plant override, e.g., `"Line 2 Maintenance Lead"`) | Rendered on button tooltip, Connecting screen, and Android CallStyle notification. |
| **Operating Mode** | Enum: `integrated_mira` \| `conventional_phone` | `integrated_mira` when tenant voice entitlement is active; `conventional_phone` otherwise. | Switches cleanly between VoIP SDK + auto Field Sheet vs. native `tel:` dialer. |
| **Primary Telephone Number** | Strict **E.164** (`+[country][subscriber]`, 8–15 digits, libphonenumber validation) | Empty unless configured by plant admin or user — **never hardcoded in source or APK**. | Validated client + server; blocks premium-rate/short-code patterns (`900`, `976`, `*`, `#`, `;`, `,` DTMF injection). |
| **International Support** | Country selector + E.164 normalization | Supports `+1`, `+44`, `+49`, `+52`, `+61`, etc. | Country allowlist enforced by plant admin in `integrated_mira` mode. |
| **Plant-Specific Defaults** | Server-synced via `GET /api/voice/config` | Inherited automatically from signed-in tenant/plant profile. | Cached locally for offline display; refreshed on app foreground. |
| **Administrator-Managed Lock** | `destination_locked_by_admin: boolean` | `false` for personal setups; `true` for managed plants. | When `true`, non-admin technicians see read-only destination & mode (prevents unauthorized number swaps). Server enforces RBAC on `PUT /api/voice/config`. |
| **Optional Secondary Contact** | E.164 number + display label (e.g., `"Plant Control Room"`) | Optional fallback shown on failure/offline/safety escalation screens. | Always dials via local Android `tel:` intent (zero server-side outbound dialing). |
| **Explicit Test-Call Action** | Two-tier button: `Run $0.00 Connection Check` (default) + `Place Test Call` | `$0.00` check tests HTTPS `/health`, auth token mint, mic permission, and audio route; live test call requires explicit confirmation dialog stating estimated cost. | Never runs automatically; rate-limited to prevent accidental spend. |
| **Audio Routing Preference** | Enum: `auto_bluetooth` \| `speaker` \| `earpiece` | `auto_bluetooth` (Bluetooth headset if connected → Speakerphone fallback for hands-free panel work). | Enforced natively via `com.twilio:audioswitch` in Integrated mode; advisory hint in Conventional mode. |

---

## 3. Calling Architecture Evaluation

### 3.1 Comparison Matrix

| Criterion | Option A: Native Android Dialer (`tel:`) | Option B: Twilio Voice Android SDK (Capacitor 8 Plugin) | Option C: Public PSTN + Manual 6-Digit Pairing (Existing) |
|---|---|---|---|
| **Same-Device Seamless UX** | Poor — leaves FactoryLM app for Android Phone app; technician must switch back manually. | **Best** — stays inside FactoryLM; voice continues seamlessly while viewing Field Sheet, OEM PDFs, and taking photos. | Fair — requires dialing PSTN, putting on speaker, switching to browser, and typing 6-digit code. |
| **Automatic Session Binding** | **Impossible** without relying on Caller ID (insecure/spoofable) or manual pairing. | **Native & Cryptographic** — server mints short-lived `VoiceGrant` + `session_id`; Twilio passes `session_id` + `CallSid` directly to `/twilio/voice`. | Manual 6-digit spoken code (90 s TTL). |
| **Conventional Phone Destination** | **Best** — native carrier call to any human supervisor / on-call number at `$0.00` Twilio cost. | Requires paid Twilio PSTN outbound leg + toll-fraud exposure (unnecessary risk). | N/A (only dials MIRA DID). |
| **Plant Wi-Fi / Cellular Handover** | Carrier voice works even with zero data (strongest fallback). | VoIP uses Wi-Fi/5G; Twilio SDK `call.reconnecting` handles IP handover, falls back gracefully to Option A/C on total data loss. | Carrier voice works on cellular; Companion UI needs data. |
| **Android 16 (`targetSdk 36`) Support** | Standard `ACTION_DIAL` intent — zero extra permissions. | Supported via `com.twilio:voice-android` + `com.twilio:audioswitch` + `Jetpack Core-Telecom` + `FOREGROUND_SERVICE_PHONE_CALL\|MICROPHONE`. | Standard browser + phone app. |
| **Delivery Path (APK vs. OTA)** | **OTA-capable** (`tel:` link already in `voice-companion.ts`). | **Native APK required** for Capacitor plugin + manifest permissions; all React screens remain **OTA-capable** afterward. | **OTA-capable** (already shipped in PR #6602). |
| **Competition Public Number** | Compatible. | **100% Preserved** — public PSTN DID continues to route to `/twilio/voice` with zero app install required for judges. | Existing competition path. |

### 3.2 Recommended Architecture: **Hybrid B + A (Preserving C Unchanged)**

1. **Integrated MIRA Mode (Option B — Default):** Custom Capacitor 8 Android plugin (`CapacitorTwilioVoice`) wrapping `com.twilio:voice-android` + `com.twilio:audioswitch` + `Jetpack Core-Telecom` (`CallsManager` + `CallStyle` foreground notification). Connects via VoIP directly to Twilio TwiML App → `https://voice.factorylm.com/twilio/voice` → `<ConversationRelay>` → existing `IncidentController` + OpenAI `gpt-5.4-mini`. **Zero PSTN carrier leg required** (cheaper than PSTN, instant automatic session binding, zero 6-digit code).
2. **Conventional Telephone Mode & Offline Fallback (Option A):** Native Android `ACTION_DIAL` (`tel:` intent) to the configured human supervisor or secondary contact (or MIRA public DID when data is completely lost). **Zero Twilio toll-fraud risk**, zero server-side outbound dialing.
3. **Public Competition Path (Option C — Preserved Untouched):** Ordinary callers without the app dial the public Twilio DID (`0010`), hear MIRA immediately, and pair via 6-digit code at `https://voice.factorylm.com/companion/join`.

### 3.3 Native APK vs. Signed OTA Boundary (ADR-0034 Compliance)

| Change | Delivery Mechanism | Why |
|---|---|---|
| `com.twilio:voice-android`, `com.twilio:audioswitch`, `androidx.core:core-telecom` Gradle deps | **Native APK** (bumps `nativeFingerprint`) | Native bytecode & JNI libraries cannot ship over OTA (ADR-0034 Rule 7). |
| `RECORD_AUDIO`, `BLUETOOTH_CONNECT`, `POST_NOTIFICATIONS`, `FOREGROUND_SERVICE_PHONE_CALL`, `FOREGROUND_SERVICE_MICROPHONE`, `CallService` manifest entry | **Native APK** | Android manifest & runtime permissions are compile-time APK properties. |
| Call Service Manager button, Settings UI, 12-screen React workspace, Live Field Sheet, `unpdf` Manual Viewer, Camera upload UI, Report Review, History | **Signed OTA** (`@capawesome/capacitor-live-update`) | Pure HTML/CSS/JS inside packaged local origin; verified via compiled RSA-4096 public key. |
| Backend session minting, `VoiceGrant` issuance, WebSocket event stream, photo ingestion | **Server deploy** (`voice.factorylm.com` / `mira-hub`) | Zero mobile binary impact. |

---

## 4. Architecture & Call Lifecycle Diagrams

### 4.1 Current vs. Proposed Architecture

```mermaid
flowchart LR
  subgraph Current["Current Architecture (Two-Step / Manual Pairing)"]
    P1["Technician Phone<br/>(Native Dialer)"] -->|"PSTN Call"| T1["Twilio DID 0010"]
    T1 -->|"POST /twilio/voice"| V1["mira-voice-twilio<br/>(voice.factorylm.com)"]
    V1 <-->|"ConversationRelay WSS"| T1
    V1 -->|"gpt-5.4-mini (store:false)"| O1["OpenAI API"]
    B1["Separate Browser Tab<br/>(/companion/join)"] -->|"Manual 6-Digit Code"| V1
    V1 -->|"SSE Snapshot"| B1
  end

  subgraph Proposed["Proposed Architecture (One-Touch Same-Device Hybrid B + A)"]
    APP["FactoryLM Mobile App<br/>(Capacitor 8 + React)"] -->|"1. POST /api/voice/sessions<br/>(NextAuth Cookie)"| V2["mira-voice-twilio<br/>(voice.factorylm.com)"]
    APP <-->|"2. VoIP Audio (Twilio Voice SDK<br/>+ AudioSwitch + Core-Telecom)"| T2["Twilio TwiML App<br/>& ConversationRelay"]
    T2 <-->|"3. Signed Webhook + WSS<br/>(Bound session_id + CallSid)"| V2
    V2 <-->|"4. Real-Time Sync WSS<br/>(/ws/companion)"| APP
    V2 -->|"gpt-5.4-mini + OEM Store<br/>+ SafetyEnforcer"| O2["OpenAI API"]
    APP -.->|"Conventional Mode / Offline Fallback<br/>(ACTION_DIAL tel:)"| DIAL["Android Native Dialer"]
    PUB["Public Caller (Competition)<br/>No App Required"] -->|"PSTN Call + 6-Digit Fallback"| T2
  end
```

### 4.2 Automatic Session Creation & Complete Call Lifecycle

```mermaid
sequenceDiagram
  autonumber
  actor Tech as Technician (Same Phone)
  participant UI as FactoryLM React UI
  participant Plug as CapacitorTwilioVoice (Android)
  participant Voice as mira-voice-twilio (VPS)
  participant Twilio as Twilio Voice + ConversationRelay
  participant AI as OpenAI gpt-5.4-mini + OEM Store

  Tech->>UI: Tap "Call Service Manager"
  UI->>UI: Lock button (1.5s debounce), show "Connecting"
  UI->>Voice: POST /api/voice/sessions (NextAuth session + optional asset/WO context)
  Voice-->>UI: 200 {session_id, job_id, voice_jwt (TTL 120s), ws_ticket (single-use, TTL 30s)}
  par Start Native VoIP & Real-Time UI Sync
    UI->>Plug: connect(voice_jwt, {session_id, job_id})
    Plug->>Plug: Start Core-Telecom CallStyle Foreground Service + AudioSwitch
    Plug->>Twilio: VoIP Connect (VoiceGrant, custom params: session_id)
  and
    UI->>Voice: Open WSS /ws/companion (Auth header/subprotocol with single-use ws_ticket)
    Voice-->>UI: snapshot (initial safety_tier=0, equipment, context)
  end
  Twilio->>Voice: Signed POST /twilio/voice (CallSid, session_id)
  Voice->>Voice: Verify single-use session_id, bind CallSid <-> job_id, enforce tenant/rate caps
  Voice-->>Twilio: 200 TwiML <Connect><ConversationRelay url="wss://voice.factorylm.com/ws/voice?token=..."/>
  Twilio-->>Plug: Call Connected (audio active)
  Plug-->>UI: onCallConnected(CallSid) -> Transition to "Active Call + Live Field Sheet"

  loop Natural Conversation + Synchronized Visuals
    Tech->>Plug: Speaks ("ABB ACS150 showing F0001, display went dark")
    Plug->>Twilio: VoIP Audio -> Deepgram STT
    Twilio->>Voice: WS prompt transcript
    Voice->>AI: Grounded inference + OEM lookup + SafetyEnforcer
    AI-->>Voice: Reply + Citation (3AFE68576032 Rev D p.130) + Safety Hold
    par Speak & Push Visuals Simultaneously
      Voice-->>Twilio: TTS tokens -> VoIP Audio to Technician
    and
      Voice-->>UI: WSS events (equipment_confirmed, citation_verified, safety_hold_updated)
    end
    Tech->>UI: Tap "Manual p.130" or "Take Photo" (voice stays uninterrupted!)
    UI->>Voice: POST /api/field/sheets/{job_id}/attachments (multipart photo)
    Voice-->>Twilio: Injects visual observation into active conversation context
  end

  Tech->>UI: Tap "End Call"
  UI->>Plug: disconnect()
  Plug->>Twilio: Hangup -> Stop Foreground Service
  Voice-->>UI: WSS call_completed + draft passdown summary
  UI->>Tech: Show "Technician Report Review" (Private Shift vs. Separate Mgmt Approval)
```

### 4.3 Security & Authorization Contract
- **No Caller-ID-Only Auth:** Caller ID is never trusted for authorization. Integrated calls authenticate via the existing Hub NextAuth session (`CapacitorHttp` cookie jar) before `POST /api/voice/sessions` mints a **120-second single-use `VoiceGrant` JWT** and a **30-second single-use `ws_ticket`**.
- **Server-Side `CallSid` Binding:** When Twilio invokes `POST /twilio/voice` with the custom `session_id`, the server verifies that `session_id` is unused, unexpired, belongs to the authenticated `tenant_id`/`user_id`, and atomically binds `CallSid ↔ job_id`. Any replay or mismatched `session_id` fails closed (`403`).
- **Zero Secrets or Tokens in URLs:** `ws_ticket` is exchanged via WebSocket `Sec-WebSocket-Protocol` or first authenticated frame / `HttpOnly` cookie — never `?t=` query params.
- **Cross-Tenant & Stale Isolation:** Every API/WS call checks `(tenant_id, user_id, job_id, grant_revoked_at)`. Signing out or switching tenants revokes active grants, disconnects the WebSocket, and purges local cache (ADR-0034 Rule 6).
- **ADR-0040 Compliance:** Immediate help is allowed with **zero** asset or work order selected (`asset_id: null`). If the technician already has an asset or work order open, it is passed as optional background context that MIRA confirms only before asset-specific or safety-critical guidance.

---

## 5. Unified Technician Experience (12 Screens)

| # | Screen | Core Purpose | Key Controls & Invariants |
|---|---|---|---|
| **1** | **Home with Call Button** | Persistent one-touch entry point across the app | Large `56 dp` **Call Service Manager** button, current destination label, quick status chip (`Ready` / `Conventional Phone`), recent session shortcut. |
| **2** | **Service Manager Config** | Programmable destination & behavior | Display name, Integrated MIRA vs. Conventional Phone toggle, E.164 phone input + country code, plant-default badge, admin-lock indicator, secondary contact, audio route preference, `$0.00` Connection Check + confirmed Test Call. |
| **3** | **Connecting** | Honest pre-call progress (never fakes connected!) | Step indicator (`Creating secure session → Connecting audio → Ready`), destination name, big red **Cancel** button, auto-timeout to failure recovery at 15 s. |
| **4** | **Active Voice Conversation** | Hands-free live call controls | Live audio waveform, call timer, **Mute**, **Speaker**, **Bluetooth**, **Camera**, **Add Note**, **Manual**, and **End Call** (`56 dp` red). Persistent top mini-bar when viewing docs/sheets. |
| **5** | **Live Field Sheet** | Real-time synchronized job record | Safety Hold banner at top, Confirmed Equipment (`ABB · ACS150 · F0001`), Verified OEM Manual card, chronological Call Notes & Equipment Checks, inline quick-note input. |
| **6** | **Manual & Diagram Viewer** | In-app OEM PDF viewing during call | Renders exact page pushed by MIRA (`unpdf` canvas + pinch zoom + highlight callout) **while persistent green top Call Bar keeps audio uninterrupted**. |
| **7** | **Camera / Photo Submission** | Capture nameplate/panel photo mid-call | Launches `@capacitor/camera` without releasing VoIP audio focus; preview + 1-tap **Send to MIRA** uploads to `/attachments` and MIRA acknowledges verbally. |
| **8** | **Safety Intervention** | Unmissable high-contrast hazard override | Full-width red **Emergency Safety Hold — Do Not Restart** banner, LOTO checklist, zero verbal unlock, optional 1-tap **Call Secondary / Plant Control** (`tel:`). Persists across reconnects. |
| **9** | **Reconnecting** | Honest network-drop state | Amber banner (`Audio reconnecting — safety hold stays active`), 15 s retry countdown, 1-tap **Switch to Phone Call (`tel:`)** fallback, **never** silently places a second paid VoIP call. |
| **10** | **Call Completed** | Clean wrap-up transition | Call duration, equipment confirmed, safety status summary, primary CTA **Review & Confirm Passdown**, secondary **Resume / Call Back**. |
| **11** | **Technician Report Review** | Privacy-preserving handoff & approval | Guided `1. Confirm Passdown → 2. Share with Next Shift (Private / Shift) → 3. Approve Management Summary (Separate Approval)` with live Management Preview and instant **Revoke**. |
| **12** | **Session History & Resume** | Past calls & durable job records | Chronological list with equipment tag, safety hold badge, status pill (`Draft` / `Shared` / `Approved`), 1-tap reopen Field Sheet or start follow-up call with prior context. |

### Audio Focus & Non-Competing Microphone Rule
- During an active VoIP call, the native plugin holds `AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE` + `MODE_IN_COMMUNICATION`.
- Any in-app WebView speech-to-text / dictation mic button is **disabled** while a VoIP call is active to guarantee zero competing microphone capture or duplicate audio.
- Opening `@capacitor/camera` uses still-photo capture mode (`CameraResultType.Uri`), never video-with-audio, so `RECORD_AUDIO` stays exclusively owned by Twilio Voice SDK.

---

## 6. Voice & Visual Synchronization Event Model

All live visual updates travel over a single authenticated WebSocket (`/ws/companion`) carrying monotonic `(job_revision, safety_version)` headers:

| Event Type | Direction | Payload Summary | UI Behavior |
|---|---|---|---|
| `snapshot` | Server → App | Full `job_revision`, `safety_header`, `equipment`, `observations[]`, `citations[]`, `release_state`, `management_preview` | Monotonic merge (rejects stale `job_revision < lastJobRevision`; never downgrades `safety_version`). |
| `safety_hold_updated` | Server → App | `safety_tier`, `safety_version`, `hazard_active`, `reason`, `loto_steps[]` | Immediately surfaces high-contrast Safety Intervention banner; persists across reconnects. |
| `equipment_confirmed` | Server → App | `vendor`, `model`, `fault_code`, `physical_unit`, `withdrawn_prior` | Updates Confirmed Equipment card; renders quiet amber withdrawal note when corrected. |
| `citation_verified` | Server → App | `manual_number`, `revision`, `printed_page`, `summary`, `official_pdf_url`, `focus_now: true` | Updates Verified OEM Manual card; shows non-blocking toast `"MIRA opened ABB ACS150 p. 130 — Tap to view"` (never steals focus if typing). |
| `observation_recorded` | Server → App | `scope`, `text`, `rev`, `source: "voice" \| "tech" \| "photo"` | Appends to Field Notes & Passdown timeline. |
| `photo_uploaded` | App → Server | Multipart image via `POST /api/field/sheets/{job_id}/attachments` + optional caption | Server runs vision/nameplate check, emits `observation_recorded`, and injects summary into active ConversationRelay LLM context. |
| `call_state_changed` | Native Plugin → UI | `connecting \| connected \| reconnecting \| disconnected \| failed` | Drives top Call Bar and Reconnecting screen honestly. |

---

## 7. Real-World Failure Handling Matrix

**Three Unbreakable Invariants:**
1. **Never silently place a second paid call** on timeout, double-tap, or reconnect failure.
2. **Never indicate a connection that has not been established** (`Connecting` stays amber/neutral until native `onConnected` fires).
3. **Never clear a safety hold because a call disconnected, crashed, or reconnected.**

| # | Failure Scenario | Detection | Deterministic Recovery Path |
|---|---|---|---|
| 1 | **Poor plant Wi-Fi (high packet loss / jitter)** | Twilio SDK `onCallQualityWarningsChanged` (`high-jitter`, `low-mos`) | Show subtle amber `"Weak Wi-Fi"` chip; keep call alive; offer 1-tap **Switch to Cellular / Phone Call** (`tel:`) without silent redial. |
| 2 | **Total cellular / Wi-Fi data loss** | OS `ConnectivityManager` + SDK `onReconnecting` → `onDisconnected` | Transition to **Reconnecting** screen (15 s cap); preserve Field Sheet locally (read-only); offer 1-tap **Call via Regular Phone (`tel:`)** which uses carrier voice. |
| 3 | **Wi-Fi ↔ Cellular handover** | Twilio SDK ICE restart (`onReconnecting` → `onReconnected`) | Native SDK renegotiates media over new interface; WebSocket auto-reconnects with fresh `ws_ticket` and merges monotonic `snapshot`. |
| 4 | **Bluetooth headset disconnects** | `AudioSwitch` device list change | Automatically routes audio to **Speakerphone** (or Earpiece per setting) and announces chip `"Bluetooth lost — switched to Speaker"`. |
| 5 | **Screen locks mid-call** | Android `KeyguardManager` | `Jetpack Core-Telecom` `CallStyle` foreground service keeps VoIP audio alive; lock-screen notification shows **Mute / Speaker / End Call**; returning unlocks directly to active sheet. |
| 6 | **App sent to background** | `App.addListener('appStateChange')` | Audio stays live in foreground service; returning to foreground triggers `< 15 s` resync (`[inert]` until fresh snapshot merges). |
| 7 | **Incoming regular phone call** | Android Telecom audio focus / `CALL_STATE_RINGING` | Native Telecom puts MIRA VoIP call on **hold/muted** cleanly; when GSM call ends, technician taps **Resume MIRA** (never double-audio). |
| 8 | **Denied microphone / BT / notification permission** | `ContextCompat.checkSelfPermission` pre-flight | Block VoIP connect cleanly; show plain-English explanation + **Open App Settings** button + **Use Regular Phone (`tel:`)** fallback. |
| 9 | **Incorrect / invalid configured number** | E.164 validator (`sanitizeVoicePhoneHref`) | Inline validation error on Settings; disables Call button until valid E.164 or reset to plant default. |
| 10 | **Gloved double-tap on Call button** | `callState !== 'idle'` + 1,500 ms lock | Second tap ignored completely; zero duplicate session minting or calls. |
| 11 | **Dropped call mid-diagnosis** | SDK `onDisconnected` with error code | Show **Call Dropped** card with preserved notes & active safety hold; explicit **Call Back & Resume Job** button (never auto-redials). |
| 12 | **Expired session / token** | HTTP `401`/`403` on `/sessions` or WS close `4403` | Prompt re-authentication via existing Hub login; preserve unsaved local note draft in memory until signed back in. |
| 13 | **Backend (`voice.factorylm.com`) unavailable** | `/api/voice/sessions` timeout / `5xx` | Show `"MIRA Voice unreachable"` + 1-tap **Call Secondary / Human Supervisor (`tel:`)** fallback. |
| 14 | **Shared technician device** | Sign-out / user switch / idle timeout | Sign-out revokes active session grants, terminates call, clears `Preferences` & local sheet cache (zero cross-user leakage). |
| 15 | **Multiple simultaneous technicians** | Per-session `job_id` + `session_hmac` + plant concurrency cap | Isolated SQLite WAL jobs & WebSocket rooms; `D6` IP-safe rate limiter prevents one tech from locking out coworkers on shared plant Wi-Fi. |

---

## 8. Cost & Security Analysis

### 8.1 Estimated Cost Comparison (Gross vs. Cash)

**Verified Unit Rates (US, 100% gross uncached list rates, incl. 15% Twilio tax/fees buffer):**
- **Twilio ConversationRelay:** `$0.0700/min` (`× 1.15` tax buffer = `$0.08050/min`)
- **Option B — VoIP SDK Client Leg:** `~$0.0040/min` (`× 1.15` = `$0.00460/min`) → **Total Twilio = `$0.08510/min`**
- **Option C — PSTN Inbound Local Leg:** `$0.0085/min` (`× 1.15` = `$0.009775/min`) → **Total Twilio = `$0.090275/min`**
- **OpenAI `gpt-5.4-mini` Inference (`store: false`):** Measured on `CALL-G2-01` (`$0.00326` for 3 min ≈ `$0.0011/min` typical; conservative ceiling `$0.0119/min` used for worst-case budgeting).
- **Available OpenAI Credits:** `$0.00` assumed in cash floor unless verified on OpenAI billing export (4-number settlement ledger reports `openai_gross_usd`, `openai_credit_applied_usd`, `openai_residual_cash_usd`, `twilio_settled_all_in_usd` separately).
- **Fixed Monthly Infrastructure:** Existing VPS (`$0` incremental) or dedicated Render Starter / Fly.io (`~$8–$10/mo`) + Twilio local DID (`$1.15/mo`).

| Call Duration | Arch B: VoIP SDK + Relay (Twilio) | Arch B: OpenAI (Typical / Ceiling) | Arch B: Total Gross (Typical / Ceiling) | Arch C: PSTN + Relay (Twilio) | Arch C: Total Gross (Typical / Ceiling) | Arch A: Conventional `tel:` |
|---|---:|---:|---:|---:|---:|---:|
| **5 min** | `$0.4255` | `$0.0055` / `$0.0595` | **`$0.43` / `$0.49`** | `$0.4514` | **`$0.46` / `$0.51`** | `$0.00` (carrier plan) |
| **15 min** | `$1.2765` | `$0.0165` / `$0.1785` | **`$1.29` / `$1.46`** | `$1.3541` | **`$1.37` / `$1.53`** | `$0.00` (carrier plan) |
| **30 min** | `$2.5530` | `$0.0330` / `$0.3570` | **`$2.59` / `$2.91`** | `$2.7083` | **`$2.74` / `$3.07`** | `$0.00` (carrier plan) |
| **60 min** | `$5.1060` | `$0.0660` / `$0.7140` | **`$5.17` / `$5.82`** | `$5.4165` | **`$5.48` / `$6.13`** | `$0.00` (carrier plan) |

*Note: Cash cost equals Gross cost unless verified OpenAI credits offset the OpenAI line; Twilio ConversationRelay & Voice minutes are always cash after the Jan 25 promo credit expiry.*

### 8.2 Security, Toll Fraud & Privacy Controls
- **Zero Unrestricted Server-Side Dialing:** The TwiML App webhook for Integrated MIRA mode **only** returns `<Connect><ConversationRelay .../>` — it **never** executes `<Dial>` to any client-supplied phone number. Conventional phone calls dial strictly from the technician's own Android dialer (`ACTION_DIAL`), eliminating Twilio toll-fraud exposure completely.
- **Destination Authorization:** Admin-locked plant configs enforce RBAC server-side (`PUT /api/voice/config` requires `plant_admin`/`owner`).
- **Rate Limits & Call Caps:** `10 min` soft cue / `11 min` hard hangup (configurable per tenant), per-user daily cap (`5 calls / 25 min / day`), max concurrent calls (`3` normal, `1` when reserve `< $3.00`), and `D6` shared-Wi-Fi-safe auth throttling.
- **Privacy & Retention:** Audio recording **OFF** by default (`MIRA_RECORDING_ENABLED=false`), OpenAI `store: false` enforced, zero secrets/phone numbers/tokens in Android logcat (`loggingBehavior: "none"` in `capacitor.config.ts`) or server logs, and strict separation between Private/Shift Passdown and Management Report.

---

## 9. Verification Plan & Acceptance Matrix

> **Evidence Rule:** A mocked or emulator test **never** establishes real telephone or VoIP audio functionality. Real physical Pixel 9 + real Twilio/OpenAI verification is mandatory before calling any calling phase complete.

| # | Test Area | Environment | Automated / Physical Method | Measurable Acceptance Criterion |
|---|---|---|---|---|
| 1 | **UI, Settings & E.164 Validation** | Vitest + Playwright (CI, `$0`) | Simulated technician unit + mobile viewport (`390×844`) tests | 100% pass; invalid/premium/DTMF numbers blocked; admin-lock hides edits; zero horizontal overflow; touch targets `>= 48px`. |
| 2 | **Automatic Session Creation & Binding** | Pytest + Android Emulator (`$0`) | Mock Twilio webhook + `POST /api/voice/sessions` | `CallSid` bound atomically; replayed `session_id` → `403`; zero 6-digit prompt in integrated happy path. |
| 3 | **Wrong-Session & Cross-Tenant Isolation** | Pytest + Playwright (`$0`) | Two-tenant / two-user concurrent harness | User B / Tenant B receives `403` on User A's `job_id`, WS, and attachments; sign-out purges cache. |
| 4 | **Single-Device Voice + Visual Operation** | **Physical Pixel 9** (Live, bounded cap) | Real VoIP call on Pixel 9 speaking ABB ACS150 F0001 script | Audio bidirectional; OEM manual `p. 130` card appears on same screen `< 2.5 s` after MIRA speaks; zero 6-digit code typed. |
| 5 | **Voice Continuity During PDF & Camera** | **Physical Pixel 9** (Live) | Open `unpdf` p. 130 + capture nameplate photo mid-call | Audio stays unbroken (`0` drops); photo uploads and MIRA verbally references it within 1 turn; no mic conflict. |
| 6 | **Network Interruption & Handover** | **Physical Pixel 9** (Live) | Toggle Wi-Fi off mid-call (Wi-Fi → 5G) + Airplane mode 10 s | Wi-Fi→5G recovers via ICE; Airplane mode shows honest `Reconnecting` + `tel:` fallback; **0** silent duplicate calls. |
| 7 | **Lock Screen, Background & BT Drop** | **Physical Pixel 9** (Live) | Lock screen, switch to Home, disconnect BT headset | `CallStyle` notification keeps audio live; BT disconnect auto-switches to Speaker with toast. |
| 8 | **Safety Hold Persistence** | Pytest + **Physical Pixel 9** | Trigger `"smoke from panel"` → force disconnect + reconnect | `HAZARD_TERMINAL` red banner stays locked across disconnect/reconnect; verbal clear rejected; zero `"Restart Authorized"`. |
| 9 | **Conventional Phone Fallback** | Android Emulator + Pixel 9 | Switch mode to Conventional Phone → tap Call | Launches Android `ACTION_DIAL` with E.164 number; `$0.00` Twilio spend. |
| 10 | **Report Accuracy & Privacy** | Playwright + Pytest (`$0`) | Confirm → Share Shift → Approve Mgmt → Revoke | Private notes never leak to Management Preview/Reader; Revoke closes reader `< 1 s`. |
| 11 | **Public Competition PSTN Regression** | Pytest + Live G2 check | Dial public DID `0010` without app + pair via 6-digit code | Existing no-install judge workflow passes 100% unchanged. |
| 12 | **Native Fingerprint & OTA Guard** | CI (`mira-mobile` tests) | Verify `native-fingerprint-wiring.test.ts` + `android-secret-hygiene.test.ts` | Old APK refuses VoIP OTA bundle; logcat contains zero cookies/JWTs. |

---

## 10. Phased Implementation Roadmap & Minimum Competition-Ready Scope

### 10.1 Recommended Minimum Competition-Ready Implementation (Before Jan 18 Freeze)
- **Keep the existing public PSTN DID (`0010`) + `https://voice.factorylm.com` + human-ready Companion UI untouched as the zero-install judge submission** (already G1-approved and live on HTTPS).
- **Ship Phase A (OTA-Only, `$0.00` native risk)** immediately to `mira-mobile`: upgrade `UnifiedVoiceCompanion` with the persistent programmable **Call Service Manager** button, E.164 settings, admin-lock, conventional `tel:` mode, and embedded in-app session history — zero APK rebuild required.

### 10.2 Full Phased Roadmap (Post-Authorization Only)

| Phase | Scope | Delivery | Dependencies / Gate |
|---|---|---|---|
| **Phase A (OTA-Only Quick Win)** | Persistent Call Service Manager button, full programmable Settings UI, E.164 validation, admin-lock, Conventional Phone mode, `$0.00` Connection Check, improved single-phone launch flow. | Signed OTA (`mira-mobile`) | Explicit Mike build authorization. |
| **Phase B (Backend Session & WS Sync)** | `POST /api/voice/sessions`, Twilio `VoiceGrant` JWT minting, `CallSid` binding, `/ws/companion` authenticated WebSocket, `POST /attachments` mid-call photo endpoint, full automated pytest suite. | Server deploy (`voice.factorylm.com`) | Phase A + Twilio API Key (`SK...`) + TwiML App SID (`AP...`) in Doppler. |
| **Phase C (Native Android VoIP Plugin)** | `CapacitorTwilioVoice` Kotlin plugin (`com.twilio:voice-android`, `com.twilio:audioswitch`, `Jetpack Core-Telecom`, `CallStyle` foreground service for `targetSdk 36`), bump `nativeFingerprint`. | Native APK (Firebase App Dist / Play) | Phase B + Android emulator + physical Pixel 9 acceptance suite. |
| **Phase D (Unified In-App Field Sheet & Docs)** | In-app Live Field Sheet, `unpdf` synchronized manual viewer with persistent top Call Bar, mid-call `@capacitor/camera` submission, Report Review, History & Resume. | Signed OTA (`mira-mobile`) | Phase C APK installed on Pixel 9 + full 12-row acceptance sign-off. |
