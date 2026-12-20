# Engineering Specification: FactoryLM One-Touch Service Manager

**Status:** Phase 1 — Engineering Specification & UX Plan (Review Gate — No Production Code)  
**Date:** 2026-12-20  
**Target Surface:** `mira-mobile` (Capacitor 8 + Vite + React 18) + `mira-voice-twilio` (`https://voice.factorylm.com`) + `mira-hub`  
**Related ADRs:** [ADR-0034](../adr/0034-native-mobile-static-capacitor-client.md), [ADR-0040](../adr/0040-mira-ai-assistant-universal-technician.md), [ADR-0041](../adr/0041-one-touch-service-manager-voice-sdk.md)  
**Competition & Safety Baselines:** PR #6591 (`feat/mira-voice-conversationrelay`), PR #6592 (`docs/mira-voice-specification`), PR #6602 (`594689f99`), `feat/mira-voice-g2-live-and-ui` (`c2b721391`)

---

## Decision for AG

**Hold implementation for independent P0 review and owner authorization.** One coordinated integration branch, one accepted technician journey, separately reversible changes. The fastest useful milestone is a disconnected simulator spanning all three components. A single handoff does not authorize a single production cutover.

A technician can ask immediately without choosing an asset. On a supported authenticated phone, one deliberate tap opens audio and the matching Field Sheet without a pairing code. Missing context narrows claims. Preserve human help, end-call and site escalation even when authentication, funds or evidence are unavailable.

## 1. Assembly instructions

Start from MIRA 594689f99 plus the reviewed docs patch on 78bfe505c. Voice lives separately at c2b721391. Record full resolved SHAs, verify ancestry and reconcile intervening changes before coding. Bring the reviewed mira-voice-twilio source, tests and dependency metadata into an isolated integration checkout. Exclude deployment scripts, generated evidence, secrets and live configuration. First run unchanged public pairing, hold, audience and mobile launcher tests. Preserve failures. Do not infer mobile support from G1.

| Slice | Edit and reuse | Exit evidence |
|---|---|---|
| 0 · Contract | Freeze the examples below as shared JSON fixtures for TypeScript, Python and Kotlin. Use fake clock, provider, camera and network. | Independent reviewer signs off P0-01 through P0-06. Resolve dependency and data processing permissions before adding SDKs or sending data. |
| A · Existing APK | Extend mira-mobile/src/unified/voice-companion.ts and the existing unified launcher. Personal display name, mode, number, secondary contact and preference scoped by user and tenant. Keep external companion. | Old APK and web preview exercise personal dialer and cancel. No microphone, server lock or integrated availability claims. |
| B · Native feasibility | Follow src/plugins/build-config.ts registration pattern and Android MainActivity. Build a debug-only call adapter with deterministic local media first. | Pixel matrix below. Require separately authorized isolated provider proof for real media. If blocked, stop native promotion and retain fake adapter. |
| C · Binding and recovery | Hub route under mira-hub/src/app/api/voice, voice adapter under mira-voice-twilio/src/mira_voice. Extend incident_controller.py, incident_ledger.py, db.py, reporting.py and acl_auth.py. Keep ws_gateway.py provider traffic separate from mobile WSS. | Concurrency, isolation, spending, recovery and migration tests below pass. Managed settings begin here. |
| D · Integrated OTA | Wire one reducer into the existing unified shell, camera, PDF renderer and app restoration callbacks. Ship session history here only. | Full journey on signed matching APK and OTA, physical Pixel and old-client rollback. |
| E · Limited pilot | Explicit tenant allowlist, owner, spending authorization, support contact and expiry. | Record join success, time to first sheet, drops, lost operations, stale evidence, duplicate charges, cost and technician feedback. Owner reviews before expansion. |

**AG execution order.** First create a shared fake implementing the exact interfaces below. Drive one tap → reservation → authenticated snapshot → hold → drop → restore → end → review before adding vendor code. Once fixtures freeze, prepare A, the B harness and C contract tests independently. Gate full C on B evidence. Swap one adapter at a time. Keep each slice in its own commit. Produce one review PR with a matrix of commit, command, environment, pass/fail/skip, artifact digest and rollback for every row. Explicitly label simulated, hardware and provider proofs.

## 2. Mobile boundaries

### 2.1 Persistent Button Placement & Ergonomics
- **Placement:** Persistent floating or top-header primary action button (`Call Service Manager` with phone icon + active-call pulse indicator) visible on Home, Work Orders, Assets, and Chat tabs — never buried inside Settings.
- **Gloved & One-Handed Ergonomics:**
  - Minimum touch target: **`56 × 56 dp`** for the primary Call / Hang-Up buttons, **`>= 48 × 48 dp`** for all in-call controls (Mute, Speaker, Bluetooth, Camera, Notes), with `>= 12 dp` spacing between adjacent targets to prevent gloved mis-taps.
  - Bottom-thumb reachable zone for primary call actions on 6.1–6.7" phones (Pixel 9 / 9a) and tablets (Galaxy Tab S9 FE).
  - High contrast (`>= 7:1` AAA for Safety Hold & Hang-Up, `>= 4.5:1` AA for all body/control labels) using canonical FactoryLM tokens (`--fl-accent` for action, `--fl-ok` for active live call, `--fl-warn` for reconnecting/caution, `--fl-fault` for safety hold & hang-up).
  - Full TalkBack / accessibility labels (`aria-label`, `role="status"`, `aria-live="assertive"` on safety holds).

Use an immediate pending state and persist the operation ID before dispatch. A second tap returns to the current attempt. Normalize presentation separators, reject schemes, extensions, pauses, USSD and malformed international numbers. Require a leading plus, nonzero country prefix and at most 15 digits. Distinguish syntax from reachability. Show normalized destination before handing off to the system dialer. Prove the old APK opens a dialer with user confirmation, otherwise offer copy-number and the existing browser launcher. Never request CALL_PHONE or send the destination to Twilio.

Bridge contract v1 exposes capabilities(), currentCall(), connect(attempt, grant), mute(), requestEndpoint(), end() and events keyed by attempt and monotonic native sequence. Capabilities advertise protocol, native fingerprint, secure queue, media and endpoint support. Require compatible signed bundle, server flag, user entitlement and complete native capability set. Missing, outdated, revoked or unknown means A only. Restore currentCall before connect. Native service owns the SDK Call across WebView destruction. Never persist the grant. For managed configuration use versioned Hub GET/PUT /api/voice/settings with admin role, tenant scope and If-Match. Server enforces locks on writes and admission. Disable stale managed destinations offline. A local dialer cannot enforce plant-wide device restrictions.

### Twelve-screen acceptance map

| Screens | Demonstrate on device |
|---|---|
| 1 Home / 2 Settings | Button follows navigation. Config distinguishes personal and managed settings. Preflight checks capabilities without a billable call. |
| 3 Connecting / 4 Active | Cancel works before binding. At 15 seconds offer recovery and status lookup. Show connected timer only after actual media, separate sheet state and persistent mute/end bar. |
| 5 Field Sheet / 6 Manual | Live notes show provenance and save status. Open the cited page with zoom and exact model, edition and page label. Handle missing PDFs without substituting another source. |
| 7 Camera / 8 Hold | Consent, preview and cancel. A hold preempts the camera, PDF and audio. Show the human escalation action and preserve End. |
| 9 Reconnecting / 10 Completed | Distinguish sheet loss from audio loss. Show pending writes, actual termination status and callback cost warning. |
| 11 Review / 12 History | Independent audience controls, restricted history query, explicit reopen of the same job with fresh authorization and no automatic call. |

The [interactive mock](../prototypes/one-touch-service-manager/index.html) uses fictional inputs. It stores only the demo hold in browser storage. Notes and approvals reset on reload. Use a fresh browser context for a different incident. With Python Playwright and Chromium installed, run `python docs/prototypes/one-touch-service-manager/check.py`. This exercises UI state only.

## 3. P0-03 · Identity, call admission and cost

1. Mobile sends POST /api/voice/sessions to its configured Hub origin via src/api/client.ts with CSRF protection, Idempotency-Key, optional job reference and capability version. Hub resolves subject, tenant, membership, entitlement and job ACL from the session. Reject origin redirects and foreign IDs. Never forward cookies to voice. Recheck on renewal, writes, reads and audience changes. Revocation closes sockets and stops paid work.
2. Hub calls a private authenticated broker over mutually authenticated TLS. Bind assertion issuer, audience, subject, tenant, session, job, scope, expiry and unique nonce. Atomically consume nonce. For new jobs allocate identity server-side. One SQLite writer transaction reserves budget and one active attempt per tenant/user and job, records request digest and unique operation key, and allocates an opaque SDK identity per attempt. Same key and body returns status, different body conflicts. Competing devices get the existing attempt or conflict. Commit before returning secrets. Use unique constraints and a durable reconciliation queue. Never replay credentials in cached responses.
3. Return attempt ID, job ID, session ID, SDK grant (outgoing only, dedicated app, proposed 120 s) and one-use socket ticket (30 s). Hold credentials in memory only. A lost response uses authenticated GET /api/voice/sessions/{id} or same-key lookup. Expired unbound attempts remain blocked until provider reconciliation. No retry of SDK connect on timeout.
4. Dedicated POST /integrated/twiml validates the Twilio signature against the configured public URL and complete form using the official validator. Check account, expected client identity and pending attempt against the reservation. Ignore caller-supplied tenant, destination and job. Atomically bind one unique CallSid. Identical signed retries return the recorded decision without another relay. Reject other SIDs, expired or terminal attempts and unsigned callbacks before model work. Authenticate relay handshake and bind its start to the same SID. Never route arbitrary Dial. Signed status events deduplicate and cannot reopen terminal calls.
5. Track reserved → connecting → bound → ending → settled, with uncertain outcomes quarantined. End, fallback or kill switch stops inference and requests hanging up the bound leg. Release funds only after reconciliation. Explicit human fallback remains available with a warning if termination is uncertain. Never auto-redial. A second paid attempt requires terminal proof plus a fresh tap. Measure rejected provider legs separately. Admission alone cannot guarantee zero duplicate billing.

**Default spend is zero.** Before enabled service require configured per-attempt, user/day, tenant/day and global limits, provider concurrency/rate controls, image count/bytes, model tokens and maximum turns. Reserve worst permitted usage including rounding, in-flight charges and fees atomically before work. Deny on missing limits, stale accounting or insufficient funds. Enforce an 11-minute maximum with an independent watchdog and provider termination control. Test a crashed process, delayed settlement and cap race. If termination or provider-side exposure cannot be bounded, keep paid mode disabled. Preserve local escalation and notes at cutoff. Reconcile provider usage to each SID and separate model gross, applied credits, residual cash and settled Twilio charges.

### Admission and cancellation ordering

Before allocating any job, the broker must query unresolved incidents for the authenticated tenant and technician across devices, plus site and equipment holds applicable to the requested context. Use the server incident index even when the request omits job_id. Within the same transaction as admission, attach the existing authorized incident if unambiguous. Multiple matches, missing scope, inaccessible records or uncertain index freshness restrict the session to documentation and human escalation without revealing foreign details. Recheck at binding and before guidance. Changing asset or device cannot escape a hold. Test a terminal hold followed by process death and a fresh no-reference tap on another device.

Persist the creation key before sending. Cancel using authenticated POST /api/voice/attempts/cancel with that key even when no session ID is known. In the same serialization domain as create and bind, upsert a tenant/actor/key cancellation tombstone. Check it before reserving, issuing credentials or binding. Cancel wins over late creation and duplicate delivery. If binding already won, fence further media work immediately and enqueue idempotent termination. Reject late client grants after local cancel. Retain tombstones beyond all retry and credential windows and reject expired creation keys. Reconcile pending cancellations every minute, release proven unused reservations, escalate uncertain provider state after five minutes and keep new paid admission blocked until resolved. Test cancel before create, lost create response and simultaneous bind/cancel in both orders.

### Integration seams to freeze before connecting adapters

| Interface | Response and invariant |
|---|---|
| Hub POST /api/voice/sessions | 201 returns attempt_id, session_id, job_id, expires_at, grant, ws_ticket and reserved amount in integer micro-USD. 200 replay returns identifiers and state only. 409 busy, 429 quota, 503 uncertain. Use Cache-Control no-store. |
| Hub GET /api/voice/sessions/{id} and POST /{id}/end under the same collection | Return current attempt, media status, binding status and settlement state. End is idempotent including before the callback. A late callback after cancellation is rejected. |
| Hub POST /api/voice/sessions/{id}/ticket | Reauthorize and issue a fresh single-consumption WSS ticket. Never return a second SDK grant for a pending attempt. |
| Hub POST /api/voice/jobs/{job}/attachments | Return a scoped upload intent. Complete via attach operation after sanitization and server digest validation. Expire incomplete uploads. |
| Hub POST /api/voice/jobs/{job}/preview | Return audience, exact rendered bytes, digest, revision and expiry. Confirmation, share, approval and revocation are distinct operations. |
| Hub GET /api/voice/jobs and GET /api/voice/jobs/{job} | Cursor pagination scoped to current user and tenant. Reauthorize on every page. Retired evidence excluded from current guidance. |

All paths are proposals. Hub proxies authenticated commands to one private broker. Use tenant-qualified foreign keys and unique constraints for operation IDs, active reservations and provider SIDs. Keep public incidents in a separate store. Legacy records without a trusted tenant mapping are ineligible for integrated access. Log only opaque correlation IDs, state transitions, policy reasons and usage counters. Never log authorization frames, cookies, grants, image URLs or note content.

## 4. P0-02 and P0-06 · Recovery contract

Use dedicated WSS /integrated/field. Allow only expected client origins. Authenticate first frame within five seconds with a hashed-at-rest, atomically consumed ticket bound to the session and ACL. No query credentials, data before authentication or secrets in logs. Renew through Hub. Reconnect the sheet independently of media using capped exponential backoff with jitter and last applied sequence. Heartbeat timeout marks the view stale. Never start media from a socket event.

Example acceptance fixture for one job, with opaque IDs abbreviated.

```json
{"v":1,"type":"snapshot","tenant":"t1","session":"s1","job":"j1","seq":41,"job_revision":17,"safety_version":4,"hold":"HAZARD_TERMINAL","asset_id":"a2","asset_epoch":3,"fact_epoch":9,"observations":[],"citations":[],"grants":[]}
```

- Persist ledger mutation and ordered event in one transaction. Snapshot and watermark come from the same consistent read. Buffer following events until applied. Every delta repeats the envelope plus event ID and payload. Ignore duplicates. On a gap, unknown schema or stale watermark freeze actionable content and request a full snapshot. Recheck ACL before replay. A valid same-job escalation applies immediately even across gaps. Reject mismatched identities before rendering.
- Boot, reconnect, missing cache or unbound call starts UNKNOWN/RESTORING. Render the maximum saved and incoming hold for that incident before any content. Never emit a synthetic normal snapshot. Only authenticated bound state at or beyond saved versions may end restoration. Use the ledger’s enforce_monotonic_hold. A terminal hold has no app unlock. A new session, asset correction, end, note or acknowledgement cannot lower it. An unresolved incident cannot be bypassed by starting another call. Unknown or held suppresses procedural guidance in speech, queued audio, manuals and UI. Interrupt queued output on escalation. Keep escalation and documentation available. If safety cannot be established, fail closed.
- correct_equipment increments asset_epoch and retires prior results. Every observation, file, recommendation, retrieval, spoken claim and citation captures asset ID and epoch at submission. Compare again at commit, playback and render. On correction cancel queued output, clear viewer and caches, mark earlier evidence for reconfirmation and invalidate previews. Never relabel a stale upload. Bind derived advice to fact_epoch as well. Require exact model, manual edition, document hash and page. Without an asset, allow general help and explicitly unassigned notes only.

## 5. P0-01, P0-04 and P0-05 · Evidence and disclosure

- Blank observation entry only. Show equipment or unassigned, reporter, observed time, exact text, value and unit if provided. Server stamps authenticated actor and receipt time. Label technician reports separately from AI suggestions and independently reviewed evidence with reviewer and source. No inferred measurement, automatic verification or hold release.
- Before showing Pending, atomically persist operation UUID, subject/tenant/job, asset generation, base revision, encrypted payload and file digest in app-private storage protected by Android Keystore. Exclude backups. Flush edits on input and before camera handoff. Show Saving until durable, Failed on storage error and Saved only after server acknowledgement. On process recreation restore only after same-account authentication. Lock queue on expiry. Warn before intentional discard, destroy keys, files and caches on logout/account switch and cancel workers. Never promise recovery after deliberate erasure or failed local writes.
- Hub POST /api/voice/jobs/{job}/operations accepts operation ID, kind, expected revision, epoch and payload. Persist deduplication result with mutation. Retry transport failures with same ID. Return committed revision and sequence on success, 401 locks, 403 denies, 409 requires refresh and explicit rebase, 413 rejects oversized media. Check prior identical operation before revision conflict after authorization. Never auto-replay consent or approvals.
- Capture stills only. Stage encrypted locally, preview, strip EXIF/GPS by re-encoding and review the sanitized image. Obtain explicit upload consent and separate model-processing opt-in per image. Reject unauthorized processors or absent retention policy. Bind short-lived upload authorization to tenant, job, epoch, digest, size and type. Validate decoded content and quarantine before attaching. Private by default. Delete temporary copies on cancel or acknowledgement. Require tenant-approved expiry, deletion audit including derived copies and backup expiry, and provider retention terms before enabling photos. No training, raw media in logs or automatic report inclusion.
- Reuse ReportingService. Show actual passdown revision and audience-specific bytes before consent. confirm_content(r) enables independent share_shift(r) and approve_management_report(r, previewDigest). Server binds preview to actor, job, revision, safety version, audience, expiry and exact redacted bytes. Publish immutable reviewed bytes only after atomic compare-and-set. Default deny private notes, identifiers, raw transcript and photos. Any edit, correction or escalation invalidates stale previews and pending grants. Revoke active access, disconnect readers and require fresh review. Revocation cannot recall downloaded copies. Audit audience, actor, revision and time. Honor existing pending-safety restrictions.

**Revocation ordering.** Maintain an independent grant generation per tenant, job and audience. Bind preview, approval, publication, queued delivery and reader authorization to the current generation. Revoke atomically increments it even if no grant exists yet, withdraws access and invalidates outstanding previews for that audience. Recheck generation at delivery. A stale approval or its replay cannot recreate a grant, even for identical content and safety versions. Require a fresh preview and explicit consent. Test delayed approval and duplicate requests after management revocation while shift access stays valid, then reverse the audiences.

## 6. Physical and adversarial acceptance

Use [Android Core-Telecom](https://developer.android.com/develop/connectivity/telecom/voip-app/telecom) as sole endpoint and focus coordinator. Register CallsManager with MANAGE_OWN_CALLS. Review RECORD_AUDIO, BLUETOOTH_CONNECT, POST_NOTIFICATIONS, FOREGROUND_SERVICE and phoneCall/microphone types with their specific permissions. Start in foreground with required grants and timely CallStyle notification. Twilio transports audio. Prove audio isolation before endpoint transitions. On headset loss suspend media until private routing is confirmed or user explicitly chooses speaker. If impossible, terminate safely. Verify [Twilio webhook validation](https://www.twilio.com/docs/usage/webhooks/webhooks-security) and exact SDK and transitive licenses against repository rules. Obtain explicit cloud and data-processing approval for any new egress.

| Test | Inject | Required observation |
|---|---|---|
| Identity | Two tenants, swapped jobs, reused ticket, forged callback, revoked membership | Zero foreign frames, files, reports or model turns. |
| Race | Concurrent taps on two devices, lost response, two SIDs, out-of-order end | One accepted binding and relay, no automatic second connect. Reconcile actual provider charges. |
| Recovery | Snapshot above, duplicate 41, gap 43, stale 40, process kill and lower hold | No normal frame or unsafe speech. Restore authoritative state before rendering evidence. |
| Equipment | Start PF525 lookup and photo, correct to ABB ACS150, deliver both late | Neither old result visible, spoken or published. Hold survives. |
| Durability | Offline edit, full disk, camera kill, lost ACK, switch account | Accurate status, exactly one committed operation on retry, zero cross-account recovery. |
| Privacy | Edit after preview, concurrent revoke, private canary, expired approval | Stale approval rejected, byte-identical authorized snapshot, canary absent from both audiences. |
| Pixel 9 Android 16 | Repeat lock/unlock, camera return, Bluetooth loss, cellular interruption, Wi-Fi handover, process death and permission denial with and without emergency | Record build, fingerprint, route, audible leakage, first-frame hold, gaps and SID count. No surprise speaker, silent redial or lost committed note. External camera cannot guarantee an overlay. Disable external capture during holds and require in-app preview for continuous coverage. |
| Rollback | Disable flag mid-call, old signed OTA, restart broker, public pairing regression | Deny new sessions, drain/end paid legs, preserve holds and queue readability, restore A/C independently. Use additive migrations and rehearse restore before rollout. |

Any unsafe output, tenant leak, stale asset, unapproved disclosure, unaccounted charge or missing device proof blocks promotion. Preserve red receipts. Pilot requires independent review and explicit owner approval.

## 7. Cost scenarios

These are historical planning inputs. Reprice before pilot. Rows above 11 minutes aggregate separate explicitly initiated sessions. Rounding and image-heavy usage can increase actual totals. At these rates the buffered leg difference is $51.75 per 10,000 minutes. The reason to choose native voice is workflow continuity.

**Draft assumptions (US, 100% gross uncached list rates, incl. 15% Twilio tax/fees buffer):**
- **Twilio ConversationRelay:** `$0.0700/min` (`× 1.15` tax buffer = `$0.08050/min`)
- **Option B — VoIP SDK Client Leg:** `~$0.0040/min` (`× 1.15` = `$0.00460/min`) → **Total Twilio = `$0.08510/min`**
- **Option C — PSTN Inbound Local Leg:** `$0.0085/min` (`× 1.15` = `$0.009775/min`) → **Total Twilio = `$0.090275/min`**
- **OpenAI `gpt-5.4-mini` Inference (`store: false`):** Measured on `CALL-G2-01` (`$0.00326` for 3 min ≈ `$0.0011/min` typical; sensitivity case `$0.0119/min` used for worst-case budgeting).
- **Available OpenAI Credits:** `$0.00` assumed in cash floor unless verified on OpenAI billing export (4-number settlement ledger reports `openai_gross_usd`, `openai_credit_applied_usd`, `openai_residual_cash_usd`, `twilio_settled_all_in_usd` separately).
- **Fixed Monthly Infrastructure:** Existing VPS (`$0` incremental) or dedicated Render Starter / Fly.io (`~$8–$10/mo`) + Twilio local DID (`$1.15/mo`).

| Aggregate minutes | Arch B: VoIP SDK + Relay (Twilio) | Arch B: OpenAI (Typical / High) | Arch B: Total Gross (Typical / High) | Arch C: PSTN + Relay (Twilio) | Arch C: Total Gross (Typical / High) | Arch A: Conventional `tel:` |
|---|---:|---:|---:|---:|---:|---:|
| **5 min** | `$0.4255` | `$0.0055` / `$0.0595` | **`$0.43` / `$0.49`** | `$0.4514` | **`$0.46` / `$0.51`** | `$0.00` (carrier plan) |
| **15 min** | `$1.2765` | `$0.0165` / `$0.1785` | **`$1.29` / `$1.46`** | `$1.3541` | **`$1.37` / `$1.53`** | `$0.00` (carrier plan) |
| **30 min** | `$2.5530` | `$0.0330` / `$0.3570` | **`$2.59` / `$2.91`** | `$2.7083` | **`$2.74` / `$3.07`** | `$0.00` (carrier plan) |
| **60 min** | `$5.1060` | `$0.0660` / `$0.7140` | **`$5.17` / `$5.82`** | `$5.4165` | **`$5.48` / `$6.13`** | `$0.00` (carrier plan) |


## Appendix · Original audit at PR creation

These observations belong to the original author. They are not current deployment acceptance.

### 1.1 Ground-Truth Codebase & Branch Inventory (Verified 2026-12-20)

| Component | Verified Location / Ref | What Exists Today | Reuse candidates | Missing / Needs Revision |
|---|---|---|---|---|
| **Native Mobile Shell (`mira-mobile`)** | `origin/main` (`594689f99`, `v3.501.0`) | Capacitor 8 (`@capacitor/android ^8.0.0`, `applicationId: com.factorylm.mira`, `minSdk 24`, `compileSdk/targetSdk 36`), Vite 6 + React 18, signed OTA via `@capawesome/capacitor-live-update 8.4.1`, `@capacitor/camera ^8`, `unpdf 1.6.2`, `CapacitorHttp` cookie jar, FactoryLM `--fl-*` tokens. | Shell, auth cookie jar, signed OTA pipeline, camera plugin, PDF renderer (`unpdf`), FactoryLM design tokens, 5-tab unified workspace. | No native VoIP plugin (`com.twilio:voice-android`), no `RECORD_AUDIO` / `BLUETOOTH_CONNECT` / `FOREGROUND_SERVICE_PHONE_CALL` manifest permissions, no persistent Call Service Manager button. |
| **Voice Companion Helper (`voice-companion.ts`)** | `mira-mobile/src/unified/voice-companion.ts` & `UnifiedVoiceCompanion.tsx` (merged in PR #6602) | HTTPS-only base URL normalizer (`DEFAULT_VOICE_COMPANION_BASE_URL = "https://voice.factorylm.com"`), strips `?t=` URL tokens, `sanitizeVoicePhoneHref()` (`tel:` validator for 7–15 digits), external browser launcher (`window.open(..., "_blank")`) for `/companion/join` and `/companion/join-reader`. | URL hygiene, zero-`?t=` enforcement, E.164 sanitization base, `preferencesStore` persistence pattern. | Opens external system browser (forces context switch away from app), requires manual 6-digit pairing, no programmable Service Manager settings (name, mode, plant defaults, admin lock, secondary contact, audio routing, test call), no automatic session binding. |
| **Standalone Voice Service (`mira-voice-twilio`)** | `origin/feat/mira-voice-g2-live-and-ui` (`c2b721391`) | FastAPI + SQLite WAL + Twilio `<ConversationRelay>` (`Deepgram` STT + `Google en-US-Journey-D` TTS) + Direct OpenAI `gpt-5.4-mini` (`store: false`, zero Anthropic/Claude), 20-entry verified OEM store (`ABB ACS150 F0001 p. 130` etc.), monotonic safety holds (`HAZARD_TERMINAL`, zero verbal unlock, zero "Restart Authorized"), human-ready Companion UI + `GET /api/field/session` cookie auto-resume, shift vs. management orthogonal release & live SSE revocation, 160 offline + Playwright tests. | `IncidentController`, `SafetyEnforcer`, `OEMKnowledgeStore`, `SQLiteIncidentLedger`, `ReportingService`, `SSEBroker`, `SQLiteACLStore`, public PSTN `/twilio/voice` + `/companion/join` competition path. | No `POST /api/voice/sessions` authenticated session minting, no Twilio `VoiceGrant` AccessToken minting for native SDK, no `CallSid`-to-session server binding for VoIP SDK calls, no WebSocket companion event stream (required to bypass `CapacitorHttp` SSE buffering), no mid-call photo ingestion endpoint. |
| **Reference Prototype & Spec** | PR #6591 (`d632889eb`), PR #6592 (`f7ffc2f46`) | PR #6591 holds reference Twilio route script (`configure_twilio_route.py`); PR #6592 holds Draft 10 competition spec (`MIRA_VOICE_SPEC.md`, Codex-approved). | Competition governance, 4-number settlement ledger, `D6` brute-force protection, `D7` OEM citation contract, `G6` budget guardrails. | Draft 10 assumes PSTN + manual 6-digit browser pairing; does not cover native in-app VoIP SDK automatic session association. |
| **ADR-0034 & ADR-0040** | `docs/adr/0034-*.md`, `docs/adr/0040-*.md` | ADR-0034 mandates local static bundle + signed OTA (no `server.url`, no `allowNavigation`), native plugins via APK only. ADR-0040 binds I1–I7 (help never waits on setup; safety is non-negotiable; labels distinguish evidence). | All trust boundaries and product invariants stand. | Needs **ADR-0041** to authorize the native Twilio Voice Capacitor 8 plugin + Android 16 Telecom foreground service while keeping `server.url` unset and `allowNavigation` empty. |

### 1.2 Original author’s deployment snapshot (Verified 2026-12-20 05:16 ET, `$0.00`)

- **DNS:** `voice.factorylm.com` resolves to `40.160.141.61`.
- **TLS:** Valid Let's Encrypt certificate (`CN=voice.factorylm.com`, issuer `YE2`, valid `2026-12-19` to `2027-03-19`).
- **Health:** `GET https://voice.factorylm.com/health` → `HTTP 200 OK`, `git_commit_sha: c2b721391f6c754f15e388492876254c74b4556a`, `companion_bundle_sha256: 7c10da47...`, `offline_only_mode: false`.
- **Webhook Security:** Unsigned `POST https://voice.factorylm.com/twilio/voice` → `HTTP 403`; validly signed `POST` → `HTTP 200 OK` returning `<ConversationRelay url="wss://voice.factorylm.com/ws/voice?token=..." ...>`.
- **WebSocket Gate:** Unauthenticated `wss://voice.factorylm.com/ws/voice?token=invalid` → rejected `HTTP 403` through nginx.
- **Critical Native Transport Catch (`mira-mobile/capacitor.config.ts`):** `CapacitorHttp.enabled: true` patches `window.fetch` on Android and buffers streaming SSE responses into a single chunk. Therefore, real-time voice-to-UI synchronization inside the packaged React app **must** use native WebSocket (`wss://voice.factorylm.com/ws/companion`) or native Capacitor plugin events — **never** `window.fetch` SSE.

---
