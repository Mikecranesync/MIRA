# Plug-and-Play MIRA for Industrial Equipment — Independent Research & Gap-Closure Report

**Prepared for:** Mike Harper (Controls Technician & Founder, FactoryLM)
**Date:** December 23, 2026
**Scope:** Research-only architecture, market, regulatory, cost, and repo-evidence audit (zero code edits, zero network probes, zero PLC connections/writes, \$0 spend).
**Verified Repositories & Sources:** `Mikecranesync/MIRA` (`origin/main` @ `d4a9198fc`, plus Draft PRs `#6606`, `#6607`, `#6608`, `#6616`, `#6617`, merged PR `#5110`, open Issue `#3161`). `Mikecranesync/factorylm` is **UNVERIFIED** (inaccessible to this integration's scoped GitHub token). Separate "CV-101 plan", "AG handoff", and concept image files referenced in the prompt were not present in the upload directory; all CV-101 facts below were verified directly from `Mikecranesync/MIRA` repo artifacts (`docs/onboarding/cv-101-evidence/*`, `docs/dogfood/garage-cv101-kit.md`, `docs/adr/0021`, `docs/adr/0035`, PR `#5110`, Issue `#3161`).

---

## 1. One-Page Executive Verdict

### Recommendation in Plain English

**Build a read-only, video-backed "Machine Voice + Clip Guide" on top of MIRA's existing cloud spine — and treat the speaking avatar as an optional, turn-off-by-default skin, not the product.**

You already have **~70% of the hard industrial plumbing built or drafted** in `Mikecranesync/MIRA`: canonical tag ingest (`mira-relay`), Sparkplug B consumer, PLC export parser (`mira-plc-parser`), asset-to-UNS identity (`ADR-0035`), exact-manual RAG + energized-work hard stops (`mira-hub`), server-persisted guided procedures (`guided_procedure_sessions`), and a LiveKit + Gemini Live voice workspace with 3-layer deterministic safety holds (Draft PRs `#6606–#6608`, `#6616–#6617`).

What you **do not** have yet — and the exact smallest thing required to hit your technician experience on one Pixel with the camera OFF — is **three missing bridges**:

1. **Read-Only Machine-Memory Tool for the Voice Agent:** Give the LiveKit voice worker (`#6616`) a read-only tool that queries `live_signal_cache`, `tag_events`, `mira-plc-parser` logic graphs, and `guided_procedure_sessions` with strict freshness, quality, and approval gates (never guessing unmapped inputs or stale data).
2. **Approved Video-Clip & Chapter Library + Synchronized Mobile Player:** A lightweight, versioned media layer (Cloudflare R2 + signed/offline-cached MP4 chapters + SHA-256 revocation) where a senior tech records **one 5–8 minute walkaround** and **one approved PM video**, human-reviews the AI-drafted chapters/redactions, and lets MIRA jump straight to the locating shot or step clip (*"Show me where that eye is"*, *"Back up five seconds"*) while ducking/muting clip audio so voice and video never fight.
3. **Gateway-First, Read-Only Edge Packaging:** Keep `ADR-0021` as the default (**software add-on inside the plant's existing Ignition Gateway**, or OPC UA / Sparkplug B bridge via an existing Kepware/SCADA server) with **one fallback** (**a customer-hosted, read-only edge container/service on a plant PC or DIN-rail IPC** reading OPC UA or Modbus TCP and pushing outbound HTTPS/HMAC to `mira-relay`).

> [!IMPORTANT]
> **Defer the live speaking avatar (Anam) out of the MVP critical path.** Anam's LiveKit plugin adds a fixed **480 ms audio start buffer**, caps sessions at **10 minutes below the \$299/mo Growth plan**, adds **\$0.11–\$0.16/min** overage (~5–7× your voice model cost), and competes for scarce phone screen real estate when the technician actually needs to see the photoeye and wiring. Keep it behind a feature flag for executive demos only; ship the technician workflow with **equipment footage + live captions + voice waveform + source badge**.

### Defensible Launch Claim & Measurable Setup Target

- **Defensible Launch Claim:** *"Read-only industrial voice diagnostics and approved video PM guidance for plants running Ignition, Kepware, OPC UA, MQTT Sparkplug B, or approved Modbus TCP maps — zero inbound firewall ports, zero PLC writes, and zero unverified claims."* (Never claim "plug-and-play with any PLC.")
- **Measurable Setup-Time Target:**
  - **Tier 1 (Existing Ignition / Kepware / OPC UA server with symbolic tags):** **≤ 45 minutes** to first verified read-only live signal + asset binding; **≤ 20 minutes** for a second identical machine.
  - **Tier 2 (Modbus TCP / sparse register map, e.g., Micro820 / CLICK):** **≤ 90 minutes** (requires approved register map + physical polarity verification); **≤ 30 minutes** for a second identical machine.
  - **Approved Walkthrough + First PM Video Capture & Sign-off:** **25–45 expert minutes** per machine class; **5–10 minutes** verification delta per identical sister machine.

---

## 2. Current-State Evidence Audit (`Mikecranesync/MIRA`)

| Capability | Status (2026-12-23) | Repo Evidence & Date | Verified Gaps vs. End Goal |
| :--- | :--- | :--- | :--- |
| **Plant Gateway / Edge** | **DEPLOYED (scripts) / BENCH (Modbus)** | `ADR-0021` (May 2026); `ignition/webdev/`, `ignition/gateway-scripts/tag-stream.py`, `ignition/project/approved_tags.json`; `plc/live-plc-bridge/cv101_relay_poller.py` (PR `#5110`, merged 2026-11-03). | Not yet an Ignition Exchange `.modl`; `mira-connect/` is `DEFERRED` (only `modbus_driver.py`); bench laptop still had legacy PID 11412 + stopped Windows Time on 2026-11-03. |
| **Canonical Relay & Historian** | **DEPLOYED (Prod SaaS)** | `mira-relay/tag_ingest.py`, `historian_postgres.py`, `auth.py` (HMAC-SHA256 + `now` override), `mira-relay/mqtt_ingest/codecs/sparkplug_b.py` (`Dockerfile.sparkplug`). | Issue `#3161` still **OPEN**: `_derive_freshness()` maps `bad`/`stale` quality to `stale`, but if a collector stops silently, stored `live_signal_cache.freshness_status` stays `'live'` (Hub enforces 60 s read-time rule). `signal-history` API returns only numeric (`int`/`float`) tags over a 5-min window — misses boolean state edges (`DI_05`, `e_stop_active`)! |
| **PLC Offline Export Parser** | **DEPLOYED (`mira-ingest-saas`)** | `mira-plc-parser/` — parsers for Rockwell `.L5X`, PLCopen XML, Siemens `.AWL`, Structured Text, Ignition JSON, CSV tags; golden fixtures + benchmark logs (2026-06-17). | Output IR/logic graph is not yet wired to the live voice agent's stop-explanation tool. |
| **Asset Identity & UNS** | **DEPLOYED (Prod)** | `ADR-0035` (2026-08-14), `docs/dogfood/garage-cv101-kit.md`, `012_qr_permanent_binding.sql`, `PR #6359` (2026-12-06, CV-101 lookup + tablet Replay binding). | Four rival legacy UNS strings still exist in bench configs; prod nginx `/m/` QR route previously landed on `mira-web` instead of Hub (noted in `garage-cv101-kit.md`). |
| **Manuals & Exact-Revision RAG** | **DEPLOYED (Prod)** | `manual-rag.ts` (`ingest_route='v2'`), `PR #5275` (2026-11-07, refuse guided troubleshooting without exact manual), `PR #5471` (2026-11-13, pub-number matching), `PR #5464` (2026-11-13, `"back to mine"` exits look-alike). | Online-only; asset-Detail file upload previously bypassed node indexing (`nodeId: null` per `garage-cv101-kit.md`). |
| **Guided Procedures & Safety** | **DEPLOYED (Prod)** | `mira-hub/db/migrations/105_guided_procedure_sessions.sql` & `106` (`PR #4573`, 2026-10-21), `GuidedProcedure.tsx`, `energized-work-hard-stop.test.ts`, `docs/specs/safety-coverage-contract.md`. | Text/step-card only — **zero video clips, zero time-coded chapters, zero voice playback control**, zero offline clip bundle. |
| **Service Manager + LiveKit Voice** | **OPEN DRAFT PRs** | `#6608` (Hub `/api/voice/*` proxy), `#6607` (3-layer safety guard, `OEMKnowledgeStore`, `IntegratedLedger`, private notes/redaction), `#6606` (mobile workspace + Field Sheet WSS + Capacitor 8), `#6616` & `#6617` (LiveKit + Gemini Live Paid Tier, updated 2026-12-22). | Not merged; Pixel 9a live call not yet run; worker has only 3 tools (`lookup_oem_citation`, `record_private_note`, `request_visual_inspection`) — **no PLC event tool, no procedure/video controller, no Anam plugin**. |
| **Video Walkthroughs, Clips & Avatar** | **NOT BUILT (0%)** | Repo search confirms zero production video-procedure storage, chapter indexing, mobile synced player, clip revocation, or avatar code (`marketing/comic-pipeline/` is marketing only). | **Primary build gap.** |
| **`Mikecranesync/factorylm`** | **UNVERIFIED** | `gh repo view` returned `Resource not accessible by integration` (2026-12-23). | Must be audited separately if any edge/PLC code lives there. |

### Verified CV-101 Garage Rig Facts & Safety Constraints (Mandatory Pilot Guardrails)

From `docs/onboarding/cv-101-evidence/wiring_evidence.md` and `cv101_evidence_reconciliation.md` (photos `2026-07-02`, reconciled in repo) and `PR #5110` / `Issue #3161` comment `6593099181` (`2026-11-03`):

- **PLC:** Allen-Bradley Micro820 `2080-LC20-20QBB` @ `192.168.1.100:502` (EtherNet/IP + Modbus TCP). Nameplate FW `12.011` vs. live CIP rev `14.11` (likely field-updated). **Unresolved:** two MAC addresses photographed (`5C:88:16:D9:75:DC` nameplate vs. `5C:88:16:D?:E4:D7` front label) — single-PLC assumption remains **OPEN**.
- **VFD vs. Motor Rating Mismatch (CRITICAL SAFETY FINDING):** VFD is AutomationDirect DURApulse **GS11N-20P2** (1-phase 200–240 V in; **0.25 HP / 0.2 kW, 1.8 A VT / 1.6 A CT out**), driving a **1 HP, 230/460 V, 3.8 A @ 230 V FLA** 3-phase induction motor (`108074`, SN `U340156C25040052`). The drive is undersized for loaded operation (true overcurrent ceiling is ~1.8 A drive limit, not the motor's 3.8 A FLA and not `config.yaml`'s placeholder `5.0 A`). **Pilot scope MUST stay strictly restricted to recorded replay and qualified, stationary observation — zero loaded runs or unattended demos.**
- **PE-101 / `DI_05` Status:** Physical `I-00=FWD`, `I-01=REV`, `I-04=START` are label-confirmed; `I-02/I-03` (likely E-stop) and `I-05` (likely photoeye) are **not label-confirmed**. Modbus coil `000023` (`micro820/_IO_EM_DI_05`) was proven live in prod via `plc_bridge` FC1 read-only polling (250 ms sampler, 5 s heartbeat, SNTP-corrected for 45.8 s laptop drift) on 2026-11-03, **but steady-beam polarity (`blocked = true`) was explicitly left unconfirmed**.

---

## 3. System Architecture Diagram

```mermaid
flowchart TD
    subgraph Plant["Plant OT Network (Purdue Levels 0-3 - Read-Only)"]
        PLC["PLCs (Logix / S7 / Micro800 / CLICK / Modbus)"]
        GW["Primary: Existing Plant Gateway (Ignition / Kepware / OPC UA)"]
        EDGE["Fallback: Customer-Hosted Read-Only Edge Service (Plant PC / IPC)"]
        PLC -->|"Native Driver / OPC UA / Modbus Read-Only"| GW
        PLC -.->|"Fallback: OPC UA / Modbus FC1-FC4 Only"| EDGE
    end

    subgraph Cloud["MIRA Cloud Spine (Outbound HTTPS 443 Only - Zero Inbound Ports)"]
        RELAY["mira-relay (HMAC + Allowlist + Freshness Gate)"]
        DB["NeonDB (tag_events, live_signal_cache, kg_entities, guided_procedure_sessions, media_clips)"]
        R2["Object Storage (Cloudflare R2 - Versioned Approved MP4 Clips + Manifest SHA-256)"]
        HUB["mira-hub (Auth Proxy, Asset/Manual RAG, Procedure Runner, Media Approval, CMMS Sync)"]
        LK["LiveKit SFU + MIRA Voice Agent (#6616 + Read-Only PLC/Clip Tools + 3-Layer Safety Guard)"]
        AV["Optional Presentation Skin: Anam Avatar (OFF by default)"]

        GW -->|"Outbound HTTPS/HMAC or Sparkplug B"| RELAY
        EDGE -.->|"Outbound HTTPS/HMAC"| RELAY
        RELAY --> DB
        HUB <--> DB
        HUB <--> R2
        LK <-->|"Read-Only Tools + Sheet/Clip RPC"| HUB
        LK -.->|"Optional Audio->Video"| AV
    end

    subgraph Mobile["Technician Pixel Phone (Camera OFF by Default)"]
        APP["mira-mobile (Capacitor 8 + LiveKit Audio + Local Clip Player + Offline Cache)"]
        APP <-->|"WebRTC Audio + DataChannel (Clip Seek / Field Sheet)"| LK
        APP <-->|"Signed HTTPS Download + Revocation Check"| R2
        APP <-->|"Auth + Procedure Records + Passdown"| HUB
    end
```

---

## 4. Technician Experience Design (One Pixel, Camera OFF)

### Strict Source Labeling Contract (Always Visible on Screen)

Every visual and spoken element carries an unmistakable persistent badge so the technician never confuses real machine state with training footage or synthetic rendering:

| Source Type | Badge Label & Visual Cue | Audio Rule | When Used |
| :--- | :--- | :--- | :--- |
| **Approved Recorded Walkthrough** | `RECORDED WALKTHROUGH · Rev v2 · Approved YYYY-MM-DD` (amber border, timestamp scrub bar) | Original tech audio muted/ducked to −24 dB while MIRA speaks; toggleable `Original Tech Audio` button | Locating shots, component close-ups, approved PM step clips |
| **Live Technician Camera** | `LIVE CAMERA · NOT RECORDED` (red live dot; **OFF by default**) | Mic only; camera stays closed until user explicitly taps `Inspect` | Only when tech voluntarily shows a differing part or nameplate |
| **Annotated Manual / Animation** | `OEM MANUAL p.XX` or `DIAGRAM / ANIMATION (SCHEMATIC ONLY)` (blue badge) | MIRA narration only | When approved site footage is missing or showing internal schematic flow |
| **Speaking Avatar (Optional)** | `AI AVATAR (SYNTHETIC PRESENTER)` (EU AI Act Art. 50 disclosure watermark if enabled) | MIRA voice | Optional lobby/idle skin ONLY; automatically replaced by equipment footage during clips |

### Exact Turn-by-Turn Design for Mike's 5 Utterances

1. **Mike:** *"MIRA, why did you stop?"*
   - **Tools called:** `get_asset_live_state(asset="cv_101")` + `get_recent_signal_events(asset="cv_101", window_s=600, include_booleans=True)` + `get_logic_context(asset="cv_101")`.
   - **Response behavior:** MIRA speaks in first person **only for verified, fresh, approved facts** and explicitly states blind spots: *"I stopped at 14:12:08 UTC, 42 seconds ago. My `motor_running` coil dropped from true to false two seconds after `e_stop_active` went true on the Micro820 (`plc_bridge`, data age 0.4 s). I can see `DI_05` changed to true 18 seconds earlier, **but `DI_05` is still marked unconfirmed polarity and not label-confirmed as PE-101**, and I cannot see your motor overload relay or physical belt obstructions."*
   - **Screen:** Compact timeline card showing the exact PLC events (`ts`, `tag`, `old -> new`, `source`, `age`) — camera remains **OFF**.
2. **Mike:** *"Show me where that eye is."*
   - **Tools called:** `get_approved_component_clip(asset="cv_101", component="pe_101", shot_type="locate")`.
   - **Response behavior:** MIRA checks approval state. If an approved walkthrough exists, MIRA sends a LiveKit DataChannel RPC `clip.play({clip_id, start_s: 12.0, end_s: 28.0, shot: "wide_to_closeup"})`. The phone swaps the main viewport from the event timeline to the **Approved Recorded Walkthrough** starting on the wide conveyor locating shot (`0:12`) and panning/zooming to the infeed photoeye close-up (`0:19–0:28`), badge: `RECORDED WALKTHROUGH · CV-101 Rev 1`. If `pe_101` is unconfirmed on the PLC, MIRA explicitly says: *"Here is the photoeye location from the approved CV-101 walkaround; remember its PLC input mapping (`I-05`) is still awaiting physical confirmation."*
3. **Mike:** *"Walk me through its PM."*
   - **Tools called:** `start_or_resume_procedure(asset="cv_101", procedure_key="pe_101_inspection_pm")`.
   - **Response behavior:** Server checks exact asset/procedure applicability and LOTO prerequisites (OSHA 29 CFR 1910.147(d) — MIRA **cannot** verify zero energy). MIRA opens the `guided_procedure_sessions` step 1 card, queues the step-1 video loop, narrates the safety gate first (*"Before touching the bracket or wiring, follow site LOTO procedure `[SITE-LOTO-REF]` and verify zero energy yourself; tell me your name and confirm when isolated or confirm this is a stationary visual-only check"*), pauses after each step for Mike's voice observation/reading, and appends structured `StepRecord` entries to the session.
4. **Mike:** *"Back up five seconds."*
   - **Local fast path (<150 ms) + Agent sync:** Voice interrupt (barge-in) immediately halts MIRA's TTS playback (`livekit_control.py` stop gate), sends DataChannel RPC `clip.seek_relative(-5.0)`, shows a toast `↺ -5s (0:19 -> 0:14)` with captions, and replays from `t - 5s` without re-running a slow LLM turn.
5. **Mike:** *"Which one is mine? What if it looks different?"*
   - **Response behavior:**
     - *"Which one is mine?"*: MIRA freezes on the annotated close-up keyframe showing the physical landmark + asset tag (`CV-101`, infeed side opposite the GS10 cabinet, reflector mounted across belt), citing exact asset ID + model/revision from `kg_entities` (and never confusing alias `CV-200`).
     - *"What if it looks different?"*: MIRA **stops procedure progression** and switches to mismatch-protection mode: *"If the sensor body, bracket, or reflector doesn't match `[MODEL/REV]` in this clip, **do not guess or proceed with adjustments**. Tell me the part number on the label — or tap **Optional Photo Check** if you want to turn your camera on for one frame. Otherwise I will log an equipment-configuration discrepancy on the draft passdown for controls review."* (Camera stays OFF unless Mike explicitly taps to inspect.)

---

## 5. Decision 1 — How Close Can We Get to "Any PLC"?

### Architecture Comparison: Gateway Add-On vs. Plant PC Service vs. Preconfigured Edge Box

| Criterion | A. Software Add-On for Existing Plant Gateway *(Ignition / Kepware / OPC UA)* | B. Customer-Hosted Read-Only Local Service *(Docker/Windows service on Plant PC / IPC)* | C. Preconfigured Industrial Edge Box *(FactoryLM-shipped hardware)* |
| :--- | :--- | :--- | :--- |
| **OT Security / NIST SP 800-82 Rev 3 & Rev 4 Draft** | **Best:** Stays inside existing Purdue Level 3 DMZ/SCADA host; zero new fieldbus sockets (`ADR-0021`); outbound HTTPS 443 only. | **Good:** Customer IT controls host OS/patching; requires one approved Level 2/3 firewall rule to OPC UA or Modbus TCP port (read-only). | **Hardest IT review:** Rogue third-party hardware on OT VLAN triggers vendor hardware audits, patch liability, RMA logistics, UL/CE compliance. |
| **Driver Breadth** | Inherits 100% of drivers the plant already licensed and validated (Ignition 8.3 or Kepware 150+ drivers). | Limited to OPC UA (`asyncua`/Milo), Modbus TCP (`pymodbus`), and Sparkplug B unless bundled with commercial OPC server or Apache PLC4X. | Same software stack as B, plus \$400–\$1,200 hardware BOM + shipping + spares. |
| **Setup Effort** | **15–45 min** (import project/module, approve tag allowlist, set outbound HTTPS/HMAC key). | **45–90 min** (install container/service, point at OPC UA endpoint or Modbus map, approve allowlist). | **2–4 hours** (panel DIN-rail/24 VDC wiring, switch port provisioning, IP assignment, IT sign-off). |
| **MIRA Repo Fit** | **Exact match to `ADR-0021`**, `ignition/`, `mira-relay/`. | **Strong match to `mira-relay/mqtt_ingest/` + `plc/live-plc-bridge/cv101_relay_poller.py` pattern.** | Not aligned with current repo; adds hardware business overhead. |

- **Recommended Default:** **Option A — Existing Plant Gateway Add-On** (Ignition Gateway Module/Project using outbound HTTPS + HMAC-SHA256, or subscribing to an existing Sparkplug B / OPC UA server like Kepware).
- **Recommended Fallback:** **Option B — Customer-Hosted Read-Only Edge Service** (single signed binary/container running on an existing plant Windows/Linux PC or customer-supplied DIN-rail IPC, reading OPC UA or read-only Modbus TCP FC1–FC4 and pushing outbound HTTPS/HMAC to `mira-relay`). Do **not** ship FactoryLM-branded hardware boxes in year 1.

### Operational Lifecycle Walkthrough

| Lifecycle Stage | Authorized Installer Supplies | Who Approves | Learned Automatically | Needs Controls Engineer |
| :--- | :--- | :--- | :--- | :--- |
| **1. First Install** | Outbound `443` allow rule to `*.factorylm.com`, per-tenant HMAC secret, gateway/OPC UA read-only credentials, PLC export (`.L5X`/`.csv`/TIA XML) if available. | Plant Controls Lead + OT/IT Security (NIST SP 800-82r3 change control). | OPC UA / Logix tag browse tree, data types, controller revision, heartbeat/freshness, `mira-plc-parser` logic graph from export. | Tag allowlist sign-off, asset-to-UNS binding, physical component-to-tag verification (polarity, I/O terminals), LOTO reference attachment. |
| **2. Second Identical Machine** | New asset ID/QR, new PLC IP/topic prefix, clone approved template. | Controls Lead (spot-check). | Tag schema diff vs. Machine #1; detects missing/extra tags or firmware mismatch automatically. | Confirm physical polarity & any field mods; verify walkthrough video matches physical layout (5–10 min). |
| **3. Replacement PLC** | New IP/firmware + program download. | Controls Lead. | Detects controller revision / MAC / tag-hash change → automatically flags `mapping_needs_reverification` and downgrades live stop claims to read-only raw values. | Re-approve mapping delta & run 1-minute I/O sanity check before re-enabling high-confidence stop explanations. |
| **4. Loss of Access** | Nothing (automated). | Automated fail-closed. | `mira-relay` / Hub 60 s freshness gate marks asset `STALE / OFFLINE`; voice agent refuses live-state claims while keeping **offline approved manuals & cached PM clips** usable. | Restore LAN/gateway/Ignition license; auto-recovers within 10 s (proven in `PR #5110`). |
| **5. Removal** | Revoke tenant HMAC key in Hub; disable/uninstall gateway script or edge container. | Plant IT/Controls Admin. | Immediate HTTP 401 rejection on `mira-relay`; zero residual inbound paths exist. | Export/archive `guided_procedure_sessions` and CMMS records per retention policy. |

### Evidence-Backed PLC Compatibility Matrix (Dec 2026 Primary Sources)

> **Four Separate Layers (Never Conflate):** (1) **Value Access** = reading raw register/tag values; (2) **Tag Browsing** = discovering symbolic tag names over the wire; (3) **Logic Visibility** = knowing *why* rung X dropped coil Y (requires offline project export like `.L5X`/TIA/CCW — **never** reliably read over basic polling protocols); (4) **Physical Component ID** = knowing `I-05` is physically *that* photoeye on the infeed rail (requires wiring print + physical confirmation — **never** auto-discovered from any PLC).

| PLC Family | Scope / Firmware | Primary Path & Fallback | Licensing & Prerequisites | Read-Only Enforcement | Names & Comments Available? | Missing Semantics | Expected Setup Effort | Unsupported / Hard Cases |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Allen-Bradley Micro800** (`Micro820`, `Micro850`, `Micro870`) | FW v10+ (CV-101 tested FW `12.011`/CIP `14.11`, PR `#5110`) | **Primary:** Ignition 8.3 Micro800 Driver (TCP/44818) or Kepware; **Fallback:** Read-only Modbus TCP (FC1–FC4) via CCW Modbus map (`PR #5110`) | Ignition OPC UA + AB driver (~\$1,100 base) or free Modbus map in CCW (free edition = offline edits only) | Gateway read-only tag security + allowlist; Modbus poller AST-locked to FC1–FC4 only | **Modbus:** Zero names/comments (raw coils/HRs only). **Ignition Micro800/CIP:** Limited symbolic access; native ControlLogix-style browsing not supported like CLX ([Ignition 8.3 Docs](https://www.docs.inductiveautomation.com/docs/8.3/getting-started/modules-overview/core-modules/opc-ua-module/driver-modules)) | No rung logic, no tag descriptions over Modbus, no physical polarity | **60–90 min** (Modbus map + polarity test); **30–45 min** via existing Ignition | Micro810 (no Ethernet); unmapped internal variables not exposed in CCW Modbus table; sub-second pulses missed by slow (>1 s) Ignition polls |
| **Allen-Bradley ControlLogix / CompactLogix** | ≤v20.18 (Legacy driver); **v21+** (Logix driver, extended properties) | **Primary:** Ignition 8.3 Logix Driver / Kepware / Sparkplug; **Fallback:** Export `.L5X` → `mira-plc-parser` | Existing Ignition/Kepware; Studio 5000 for `.L5X` export | Ignition tag/device read-only; Logix External Access = `Read Only` per tag | **v21+:** Full symbolic browsing + controller-stored tag descriptions & extended properties ([Rockwell v21 Release Notes](https://compatibility.rockwellautomation.com/GeneratedReleaseNote.aspx?v1=51529)). **≤v20:** Names only; comments live in offline `.ACD`/`.L5X` | Rung logic & AOI internals require `.L5X` export; physical location/wiring still external | **20–45 min** (existing gateway + `.L5X`) | GuardLogix safety-locked tags (`External Access = None`); CIP Security TLS without plant PKI onboarding; v20.x high tag counts causing scan impact |
| **Siemens S7-1200 / S7-1500** (incl. **S7-1200 G2**) | S7-1200 FW ≥v4.4 / S7-1200 G2 FW ≥v4.1; S7-1500 FW ≥v2.0 | **Primary:** Onboard **OPC UA Server** (handles Optimized DBs!) or Ignition 8.3 **Siemens Enhanced Driver** (symbolic); **Fallback:** S7 PUT/GET (non-optimized DBs only) | **SIMATIC OPC UA Runtime License** required on CPU (`Basic` for S7-1200/G2; `Small`/`Medium`/`Large` for S7-1500 per [Siemens TIA v21 Docs](https://docs.tia.siemens.cloud/r/en-us/v21/configuring-automation-systems/using-opc-ua-communication-s7-1200-s7-1500-s7-1500t-s7-1200-g2/using-the-s7-1500-as-an-opc-ua-server-s7-1500-s7-1200-g2/configuring-the-opc-ua-server-s7-1500-s7-1200-g2/license-for-opc-ua-s7-1500)) | OPC UA server interface exposed with `Read` access level only (TIA Portal server interface); gateway allowlist | **OPC UA / Enhanced Driver:** Symbolic names + UDT structure. **PUT/GET:** Absolute offsets only (`DB1.DBX0.0`), zero names | Comments/LAD/SCL logic require TIA Portal export (Openness/AWL/SCL) | **30–60 min** (if OPC UA already enabled); **2–3 hr** if TIA download/license needed | Password-protected/know-how-protected OEM blocks; Optimized DBs when OPC UA license is absent and PUT/GET cannot read them; stopping line to download config |
| **AutomationDirect CLICK / CLICK PLUS** | C0/C2 Ethernet CPUs; CLICK PLUS `C2-OPCUA` module | **Primary:** Modbus TCP Server (built-in port 502) or `C2-OPCUA` plug-in OPC UA module (Dec 2026); **Fallback:** Built-in MQTT (CLICK PLUS) | Free CLICK software; `C2-OPCUA` hardware option module if OPC UA desired ([AutomationDirect CLICK PLUS](https://www.automationdirect.com/clickplcs/clickplus/features)) | Read-only Modbus FC1–FC4 poller or OPC UA read-only node ACL | **Modbus:** Zero names/comments (fixed `X/Y/C/DS/DF` → Modbus address map). **`C2-OPCUA`:** Nicknames if configured; no rung comments | Rung logic & nicknames require CSV address export from CLICK software | **45–75 min** (CSV export + Modbus map) | Basic non-Ethernet CLICK (requires RS-232/485 Modbus RTU gateway); no native Sparkplug B on base CPU |
| **Mitsubishi MELSEC** (`iQ-R`, `iQ-F / FX5U`, `Q`) | iQ-R (OPC UA module `RD81OPC96`), FX5U (SLMP/MC Protocol) | **Primary:** Existing Ignition 8.3 Mitsubishi TCP driver / Kepware MELSEC / iQ-R OPC UA module; **Fallback:** Apache PLC4X SLMP or Modbus TCP | Ignition Mitsubishi driver or Kepware Mitsubishi Suite; iQ-R OPC UA requires hardware module ([Mitsubishi iQ-R OPC UA](https://www.mitsubishielectric.com/fa/products/cnt/plcr/pmerit/it_connect/opc.html)) | Gateway read-only channel + allowlist | **SLMP/Ignition TCP:** Device addresses (`D100`, `M10`, `X0`) — **manual address import/export**, no native tag browsing unless iQ-R OPC UA module | GX Works3 label/comment CSV export required for human names & logic | **60–120 min** | Older FX3U serial-only without Ethernet module; undocumented OEM GX Works projects |
| **Omron** (`NJ`/`NX` Sysmac, legacy `CJ`/`CS`) | NJ101/NJ501/NX102/NX1P2 (Sysmac); CJ2 (FINS) | **Primary:** Onboard OPC UA (NJ501/NX102+) or Ignition 8.3 Omron NJ / FINS Driver ([Ignition 8.3 Omron Docs](https://www.docs.inductiveautomation.com/docs/8.3/ignition-modules/opc-ua/opc-ua-drivers/omron-nj-driver)); **Fallback:** Kepware Omron Suite | Onboard OPC UA requires OPC UA-capable CPU/firmware; Ignition Omron module | OPC UA read-only publish flag (`Network Publish = Input/Output` + read-only user) + gateway allowlist | **OPC UA / NJ Driver:** Symbolic variable names & structs (when Network Publish enabled). **FINS:** Memory addresses only (`D`, `CIO`, `W`) | Ladder/ST logic & comments require Sysmac Studio export; un-published variables invisible | **30–60 min** (NJ/NX); **60–90 min** (FINS) | Legacy CJ/CS without FINS Ethernet; NJ/NX variables left `Do Not Publish` requiring Sysmac download |
| **Schneider Electric Modicon** (`M340`, `M580`, `M241`/`M251`) | M340/M580 (Control Expert); M241/M251 (Machine Expert) | **Primary:** EcoStruxure OPC UA Server Expert / M580 BMENUA0100 module / Kepware; **Fallback:** Modbus TCP (Ignition has **no** native symbolic M340/M580 driver as of 2026) | EcoStruxure OPC UA Server Expert license or BMENUA0100 hardware module; Modbus TCP free ([Schneider FA411748](https://www.se.com/us/en/faqs/FA411748/)) | OPC UA read-only ACL or Modbus FC1–FC4 poller | **Modbus:** Unlocated variables unreachable! Located `%MW`/`%M` only, zero names. **OPC UA Expert:** Symbolic names via data dictionary | Unlocated variables invisible over Modbus; logic needs Control Expert `.XEF`/`.ZEF` export | **45–90 min** (OPC UA Expert); **90–150 min** (Modbus mapping) | M340/M580 programs using unlocated variables without OPC UA Server Expert or Data Dictionary enabled |
| **Legacy Serial PLC** (`SLC 5/03–5/04` DF1/DH+, `PLC-5`, Modbus RTU RS-485) | 1990s–2000s serial controllers | **Primary:** Hardware serial-to-Ethernet protocol gateway (Moxa MGate MB3180 / RTA 460 DF1 → Modbus TCP/OPC UA) feeding Ignition/Kepware; **Fallback:** **Export-only + manual log entry** | Moxa/RTA gateway (~\$250–\$900) + existing OPC server; **never** daisy-chain onto an already saturated HMI serial port | Gateway read-only mapping + passive/bounded poll cadence (≥1–2 s) | **Zero** online names/comments (`N7:0`, `B3:0/1`, holding registers only); comments exist solely in `.RSS`/`.RSP` archive | High scan-time/serial-bus contention risk; zero logic online | **2–4 hr** (hardware + bus validation) | DH+/RIO-only PLCs without spare channel; OEM-locked serial ports where adding traffic disrupts HMI/panel comms → **use export-only + manual observation** |

---

## 6. Decision 2 — What Does "Enough Context" Mean?

### Eight-Ability Governance & Fallback Decision Table

| # | Ability | Required Evidence | Who Approves | Invalidation Rules | Fallback Wording (Exact Behavior) | Smallest Missing Detail MIRA Requests |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1** | **Quote a raw input** | Allowlisted tag in `approved_tags`, `quality='good'` or `'uncertain'`, `age <= 60 s` (or explicit Replay window), `simulated` flag explicitly surfaced. | Controls Tech (allowlist seed). | `quality in ('bad','stale')`, `age > 60 s`, or tag removed from allowlist. | *"I cannot confirm the live state of `DI_05` right now — the last good reading was `[TIME]` (`[AGE]` ago) and the stream is currently stale."* | *"Confirm the edge poller/gateway is running, or switch to Replay mode to inspect the last valid window."* |
| **2** | **Name the component** | `kg_entities` row (`approval_state='verified'`) mapping `plc_tag` → `physical_component_id` + wiring print or panel-label evidence. | Controls Engineer / Senior Tech. | PLC firmware/program hash change, I/O rewire, or component still `proposed`. | *"Coil `000023` (`_IO_EM_DI_05`) is currently `true`, which is **proposed** as PE-101, but its terminal-to-tag mapping is not yet confirmed."* | *"Can you read the wire marker on PLC terminal `I-05` or confirm the photoeye input in CCW?"* |
| **3** | **Describe a past event** | Append-only `tag_events` rows (including booleans!) with SNTP/NTP-synced timestamps (`clock_offset_s` recorded) and known sampling cadence. | Automated ingestion contract (`mira-relay`). | Clock drift > 5 s uncompensated, dropped outbox readings, or event shorter than poll interval. | *"In the last 10 minutes I recorded `motor_running` dropping at `14:12:08 UTC`. Note: my poller samples every 250 ms, so sub-250 ms glitches may not appear."* | *"Tell me the exact minute the trip happened so I can widen the replay window."* |
| **4** | **Explain a stop** | Fresh/replay event sequence + verified tag-to-component map + parsed PLC logic graph (`mira-plc-parser` or approved fault rules) + explicit list of unmonitored interlocks. | Controls Engineer (logic/rule sign-off). | Any unmapped safety input, unknown polarity, or drive/motor config mismatch (e.g., CV-101 0.25 HP VFD vs 1 HP motor). | *"I see `e_stop_active` went true 2 s before `motor_running` stopped. Because `I-02/I-03` and `I-05` ladder mappings are unconfirmed, I can point to the E-stop coil but cannot rule out an unmonitored overload or jam."* | *"Check the VFD keypad code and confirm whether the E-stop mushroom is latched."* |
| **5** | **Identify physical location** | Verified `asset_id` + `component_id` linked to an **approved** locating keyframe or walkthrough video chapter (or verified CAD/photo with landmarks). | Senior Tech + Maintenance Supervisor. | Equipment relocation, guarding retrofit, or video marked `retired`/`superseded`. | *"I don't have an approved locating video for PE-101 on `CV-101`. The wiring print (`CV-101_print_set.pdf`) places it on the infeed conveyor frame."* | *"Upload one wide-to-closeup 15-second locating clip on the next PM visit."* |
| **6** | **Show the correct clip** | Exact match on `asset_class` + `model/revision` + `component_id` + `procedure_version` + `approval_status='approved'` + matching `sha256` manifest. | Maintenance Supervisor / EHS (for LOTO steps). | Procedure revision bumped, component model changed, or clip hash revoked. | *"The cached clip for PE-101 is from an older revision (`v1`, superseded) and has been blocked. Showing the approved text steps and OEM manual p.XX instead."* | *"Reconnect briefly to download approved revision `v2`, or verify against the printed site SOP."* |
| **7** | **Guide a PM** | Exact approved site procedure (`guided_procedure_sessions`) + exact OEM manual revision attached (`PR #5275`) + site LOTO ID + qualified human isolation confirmation (OSHA 1910.147(d)). | Site Maintenance / EHS Lead (procedure); Authorized Employee (live isolation). | Missing exact manual, unverified isolation on hazardous steps, or tech reports visual mismatch (*"looks different"*). | *"I cannot guide adjustments on PE-101 until you confirm site LOTO `[REF]` isolation yourself (or confirm we are doing a non-contact stationary visual inspection only)."* | *"Confirm your name and whether the machine is locked/verified zero-energy, or stationary visual-only."* |
| **8** | **Record completion** | Every required step has a structured `StepRecord` (observations, numeric readings, photo where required, pass/fail, incomplete-step reason) + **explicit technician review & sign-off** before CMMS write. | Executing Technician (review/sign-off); Supervisor (exception/passdown). | Video playback alone (0% completion credit!); unreviewed draft; missing mandatory measurement. | *"Playback finished, but Step 3's alignment reading is still blank. I saved this as an **incomplete draft** — review and confirm before I post a work order update."* | *"Give me the reflector condition (`clean/damaged`) and confirm you want to submit this passdown."* |

### Canonical Entity Mapping & Separating Offline Training vs. Live Machine Claims

```
asset_id (cmms_equipment.id / kg_entities.entity_id = cv_101, handle = "CV-101")
 ├── controller_identity  (Micro820 2080-LC20-20QBB · CIP rev 14.11 · MAC verified · program_sha256)
 ├── uns_routing_path     (enterprise.home_garage.conveyor_lab.conveyor_1 — routing ONLY per ADR-0035)
 ├── plc_tags[]           (micro820/_IO_EM_DI_05 · coil 000023 · source=plc_bridge · polarity=UNCONFIRMED)
 ├── hmi_labels[]         (Perspective view label / operator panel silkscreen "START DI:4")
 ├── drawing_refs[]       (CV-101_print_set.pdf sheet/zone · cv101_print.pdf)
 ├── physical_components[]
 │    └── pe_101 (model/rev: [PLACEHOLDER], approval_state="proposed")
 │         ├── oem_manual_pages[]    (manual_id + sha256 + exact page/section)
 │         ├── approved_procedures[] (template_id + version + loto_ref + approval_status)
 │         └── video_chapters[]      (media_id + rev + sha256 + start_ms/end_ms + shot_type)
 └── cmms_jobs[]          (guided_procedure_sessions.id <-> Atlas CMMS work_order_id)
```

- **Hard Boundary — Offline Training Clip vs. Live Machine Claim:** A phone with zero PLC/cloud connectivity MAY play an **already-downloaded, non-revoked** `APPROVED TRAINING / PM CLIP` and collect offline `StepRecord` drafts locally (synced later). It MUST display `LIVE TELEMETRY OFFLINE — TRAINING / PROCEDURE MODE ONLY` and **hard-block** any statement about current PLC state, stop causes, or energy isolation.
- **Handling Real-World Faults:**
  - *Conflicting sources (e.g., Ignition vs. `plc_bridge` DI_05):* Keep separate `source_system` identities (`PR #5110`); never silently merge; if values disagree within 5 s, declare conflict and quote both.
  - *Duplicated names (`CV-101` vs. `CV-200` Northwind alias):* Resolve strictly inside the signed-in `tenant_id` (`PR #6359`), display canonical handle + location landmark + asset photo before starting any PM.
  - *Missing fast events:* Stamp `poll_interval_ms` on every history query; when `poll_interval_ms > 250`, state the blind-spot threshold explicitly (learned directly from `PR #5110`, where 1.6 s Ignition polls missed hand-wave beam breaks).
  - *Changed equipment:* Any detected controller revision/tag-hash change OR technician *"looks different"* flag creates a `configuration_drift` alert and blocks auto-advancing procedures.

### Worked Example — CV-101 Simulated Event → Exact PM Video Segment

> **Explicitly Marked Simulation:** Because CV-101's `I-05` polarity is unconfirmed and the GS11N-20P2 (0.25 HP) is undersized for the 1 HP motor, this walkthrough uses a **stationary replay event** (`simulated=true` or bench replay):

1. **Recorded Event (`tag_events`):** At `2026-12-23T14:12:06.250Z`, `plc_bridge` logs `micro820/_IO_EM_DI_05` (`coil 000023`) transitioning `false -> true` (age `0.3 s`, `quality='good'`, `clock_source='sntp'`, `clock_offset_s=+45.8`). At `14:12:08.500Z`, `motor_running` (`C@0`) transitions `true -> false`.
2. **Context Lookup (`mira-hub`):** Resolves `CV-101` → `cv_101` (`Discharge Conveyor`, `approval_state='verified'`). Checks `pe_101` mapping: sees `approval_status='proposed'` and `polarity='unconfirmed'`. Checks VFD record: flags `GS11N-20P2 0.25HP / 1.8A ceiling` (stationary observation only).
3. **Voice Answer:** MIRA reports the exact 2.25-second sequence between `DI_05` and `motor_running`, **explicitly disclaims** that `DI_05 = PE-101` and `blocked = true` are still awaiting physical confirmation, and offers the approved stationary inspection walkthrough.
4. **Clip Dispatch:** Mike says *"Show me where that eye is."* MIRA resolves `media_clips(asset='cv_101', component='pe_101', shot='locate', status='approved')` → dispatches `clip.play(media_id='cv101_walk_v1', start_ms=12000, end_ms=28000)` over LiveKit DataChannel. Phone plays the wide-to-closeup clip from local cache (`RECORDED WALKTHROUGH · Rev v1`) with camera OFF.
5. **PM Execution:** Mike says *"Walk me through its PM."* MIRA opens `guided_procedure_sessions` (`template_id='cv101_pe101_stationary_inspect'`), displays the LOTO / stationary-only gate, plays step-2 lens-inspection clip (`[EXAMPLE 0:34–0:49]`), pauses for Mike's voice finding (*"Lens dusty, reflector bracket loose 1/8 inch"*), logs it to `records[]`, and builds a **technician-reviewed passdown draft** without closing the work order until Mike approves.

---

## 7. Decision 3 — How Can a Plant Teach MIRA Once?

### Single-Phone Senior Technician Capture Workflow

1. **Capture Pass 1 — Machine Walkaround (3–6 min, landscape 1080p30 on phone):** Senior tech scans the asset QR (`CV-101`), starts `Record Walkaround`, walks 360° around the stationary machine narrating landmarks (*"Standing at the infeed side of Discharge Conveyor CV-101... here's the main disconnect... here's the GS10 drive cabinet... here on the left rail is photoeye PE-101 and its reflector across the belt"*), pausing 3 seconds on each component nameplate.
2. **Capture Pass 2 — Approved PM Demonstration (5–12 min):** Tech records one clean demonstration of the approved PM following the site SOP (pausing at each step boundary and calling out tool sizes, tolerances, and LOTO verification points).
3. **Automated Draft Pipeline (Cloud — ~2 min wall time):**
   - **Upload & Transcode:** Original uploaded over HTTPS to private tenant-scoped Cloudflare R2 bucket; FFmpeg generates 720p H.264 MP4 (for offline mobile download, ~1.5 Mbps ≈ 11 MB/min) + keyframe thumbnails + silent/foley audio stem.
   - **Word-Level Transcription:** Deepgram Nova-3 or Whisper-large-v3 produces word-level timestamps (`~200 ms` precision).
   - **AI Draft Chaptering & Component Tagging:** LLM aligns transcript + sampled keyframes against `kg_entities` + the site SOP to propose `[start_ms, end_ms, shot_type, component_id, step_number, caption]` — strictly saved as `status='draft'` (never playable to technicians yet!).
   - **Automated Redaction Pass:** Face/badge/screen blur pass (FFmpeg + lightweight detector) and transcript regex/entity scrub (reusing MIRA's canonical IPv4/MAC/serial/credential redactor) flagged for human verification.
4. **Human Review, Rights & Sign-Off (10–20 min in `mira-hub` Web Studio):**
   - Reviewer (Controls/Maintenance Lead + EHS for LOTO steps) scrubs proposed chapters, adjusts trim handles, verifies component tags, confirms redaction of bystanders/passwords/HMI IP screens, attaches **employee/site media rights release** (work-for-hire / site training license metadata), and clicks **Approve Revision `v1`**.
   - **Immutable Versioning & Retirement:** Approved clips are immutable (`media_id`, `version`, `sha256`, `approved_by`, `approved_at`, `expires_at` / annual review). Editing creates `v2` and marks `v1` `superseded` (triggering mobile revocation). Retiring an asset/component marks clips `retired`.

### Expert Time Estimate

| Activity | First Machine of Class | Repeated Identical Machine |
| :--- | :--- | :--- |
| Walkaround + 1st PM video capture (Senior Tech) | 12–18 min | 3–5 min (delta check / asset-tag shot only) |
| Review chapters, redactions, component tags, EHS/Supervisor sign-off | 15–25 min | 2–5 min (confirm identical layout & bind `asset_id`) |
| **Total Expert Time** | **27–43 minutes** | **5–10 minutes** |

### Visual Source Comparison (Strict Anti-Hallucination Policy)

| Visual Source | Appropriate Use | Risks / Legal / Rights | Allowed as Verified Instruction? |
| :--- | :--- | :--- | :--- |
| **Approved Site Footage** | Primary default for locating shots, guarding/access, and site-specific PM steps. | Must scrub bystanders/credentials/IPs; requires site ownership/rights record. | **YES** (after named reviewer sign-off). |
| **Licensed OEM Videos** | Standard component disassembly/calibration (e.g., VFD keypad navigation) when OEM grants redistribution/embed rights. | Copyright / YouTube ToS prohibits unauthorized scraping/caching; OEM layout differs from site guarding. | **YES, with caveat badge** (`OEM REFERENCE — VERIFY SITE GUARDING`) + valid license/embed link. |
| **Annotated OEM Manuals / Prints** | Wiring diagrams, torque tables, fault code tables, exact parameter ranges. | Text/diagram only; still needs exact revision match (`PR #5275`). | **YES** (primary authority for specs/limits). |
| **CAD / Deterministic 2D/3D Animation** | Internal mechanical motion (e.g., seal orientation, airflow, schematic power path) when OEM/engineering provides STEP/SVG. | High authoring cost if not already owned by plant; schematic ≠ as-built. | **YES as schematic supplement** (`SCHEMATIC ONLY — NOT AS-BUILT`). |
| **AI-Generated Video** (Sora/Veo/Runway) | **NEVER** for maintenance steps, tool settings, wiring, or equipment appearance. | Hallucinates fasteners, wire colors, pinch points, and lookalike assets → severe safety/injury liability. | **STRICTLY FORBIDDEN** as verified instruction. |

**Missing-Footage Safe Fallback + Next-Visit Shot List:** When no approved clip exists for a component/step, MIRA displays the cited OEM manual page + approved text step, states *"No approved site video exists yet for this step,"* and automatically queues a **3-shot capture card** on the next PM work order: (1) 5-second wide machine locating shot with asset tag visible; (2) 5-second close-up of the component + nameplate; (3) 10-second demonstration of the inspection/adjustment point.

---

## 8. Decision 4 — How Do Voice, Video, and Work Order Stay Together?

### Mobile Storyboard & Layout Decision (Corner Avatar vs. Full-Width Equipment Footage)

- **Layout Recommendation:** **Replace any avatar with full-width (16:9) equipment footage the moment a locating shot or PM clip is active.** On a ~6.1" Pixel screen in portrait mode, a corner PiP avatar covers ~15–20% of the photoeye/wiring close-up, burns \$0.11–\$0.16/min in Anam video bandwidth, and adds a 480 ms start buffer ([Anam LiveKit Docs](https://anam.ai/docs/integrations/livekit/overview)). Keep the phone layout to **3 clean zones**:
  1. **Top Bar (compact):** Asset handle (`CV-101 · Discharge Conveyor`), telemetry freshness pill (`LIVE 0.4s` / `REPLAY` / `OFFLINE`), and **Source Badge** (`RECORDED WALKTHROUGH · Rev v1`).
  2. **Upper 45% (Media Stage):** Full-width clip player (wide → close-up → step clip) with high-contrast live captions + large glove-friendly scrub/transport bar (`↺ -5s`, `⏸ Pause`, `↻ Loop Step`, `🔊 Orig Audio`).
  3. **Lower 45% (Active Step & Work Order Sheet):** Current `guided_procedure_sessions` step card, LOTO/safety banner, captured voice findings/readings, `Log Finding` / `Optional Photo` (camera OFF unless tapped), and `Private Note` toggle (from `#6607`, excluded from official CMMS passdown).

### Industrial Field Hardening Rules

- **Competing Audio:** Default clip playback uses **muted/ducked (−24 dB) clip audio** while MIRA narrates so two voices never collide. If the technician taps `Original Tech Audio`, MIRA pauses her TTS automatically.
- **Interruption & Replay:** Reuse `#6616`/`#6617`'s proven barge-in & playback gate (`livekit_control.py` + `livekit-transport.ts`): speaking *"Stop"*, *"Wait"*, or *"Back up five seconds"* flushes agent audio immediately and executes local DataChannel clip seek (`<150 ms`).
- **Noise & Gloves:** Require large **52–56 dp** touch targets, push-to-talk (PTT) fallback button alongside VAD for >80 dB plant floors, mandatory live captions, and Bluetooth industrial headset/earmuff routing (`AndroidAudioRouteController.java` from `#6606`).
- **Poor Connectivity & Offline Caching:** Before walking into a dead-zone basement/cell, the tech taps `Download Asset Pack` (or auto-prefetch on Wi-Fi for assigned PMs). Pack downloads encrypted-at-rest MP4 chapters + JSON procedure manifest + SHA-256 checksums (`Capacitor Filesystem`). Voice falls back to local PTT / offline step cards when WebRTC drops; live PLC claims are hard-blocked offline.
- **Switching Assets & Resuming Jobs:** `guided_procedure_sessions` already persists server-side per `(tenant_id, notebook_id, template_id)` (`105_guided_procedure_sessions.sql`), so closing the phone or switching to another asset pauses Job A cleanly and resumes on the exact step.
- **Procedure Change → Clip Revocation:** Every cached clip pack stores `{procedure_id, version, manifest_sha256, valid_until_utc}`. On reconnect (or background sync), `mira-hub` returns `GET /api/media/manifest-check` — if a procedure is bumped or revoked, the mobile client **immediately tombstones and deletes** the superseded local MP4 and refuses playback until the newly approved revision downloads (and packs auto-expire after configurable TTL, e.g., 7 days offline, requiring sync).

### Sample Time-Coded Storyboard — PE-101 Identification & Stationary Inspection PM

> *All timestamps below are marked `[EXAMPLE]` (fictional media durations) and unapproved plant steps are marked `[PLACEHOLDER — REQUIRES APPROVED SITE PROCEDURE]`.*

| Step | Media Time `[EXAMPLE]` | Visual Shot & Source Badge | MIRA Narration & Captions | Technician Interaction & Work Order Record |
| :--- | :--- | :--- | :--- | :--- |
| **0. Gate** | `0:00–0:08` | Wide locating shot of `CV-101` (`RECORDED WALKTHROUGH · Rev v1`) | *"Starting PE-101 Stationary Inspection on `CV-101` (`Discharge Conveyor`). Verify you are at the infeed side opposite the GS10 panel. Follow site LOTO `[PLACEHOLDER: SITE-LOTO-CV101]` before touching any energized component, or confirm stationary visual-only inspection."* | **Safety Gate (Blocking):** Tech says *"Mike Harper, stationary visual-only check — conveyor is stopped and clear."* Recorded in `records[0]` (`confirmed_by`, `mode`, `ts`). |
| **1. Locate** | `0:08–0:22` | Wide → pan → close-up of PE-101 bracket & reflector (`RECORDED WALKTHROUGH`) | *"PE-101 sits on the left infeed rail 14 inches past the nose roller, aimed at the square reflector across the belt."* | Tech asks *"Back up five seconds. Which one is mine?"* → Player seeks `-5s` (`0:17 -> 0:12`), freezes annotated keyframe with landmark callout. |
| **2. Verify Match** | `0:22–0:32` | Close-up of sensor body & LED indicators (`RECORDED WALKTHROUGH`) | *"Confirm your sensor matches `[PLACEHOLDER: OEM MODEL/REV]` with power/signal LEDs on the rear cap. Tell me if anything looks different."* | Tech asks *"What if it looks different?"* → If mismatch, MIRA halts PM and logs discrepancy. If match, tech says *"Matches, green power LED steady."* → Saved to `records[1]`. |
| **3. Inspect Lens & Alignment** | `0:32–0:48` | Close-up wiping lens & checking bracket tightness (`RECORDED WALKTHROUGH`) | *"Inspect lens and reflector for dust, condensation, or loose mounting hardware. `[PLACEHOLDER: APPROVED CLEANING CLOTH SPEC]`."* | Tech says *"Lens dusty, cleaned with dry cloth; reflector bracket loose ~1/8 inch."* → Saved to `records[2]` + tech taps **Optional Photo** (single EXIF-stripped frame attached to `records[2]`). |
| **4. Private Aside** | *(paused)* | Media paused | Tech says *"Make a private note: remind Dave to bring Loctite on Friday."* | Saved via `record_private_note` (`#6607`) — **stored in technician-private scratchpad, strictly excluded from CMMS job record**. |
| **5. Incomplete Step & Passdown** | `0:48–0:58` | Summary card (no video needed) | *"Step 4 (beam-break PLC verification) is skipped because `DI_05` polarity is unconfirmed and the rig is stationary-only. Ready to review your passdown draft?"* | **Playback ≠ Completion:** Status stays `incomplete_with_findings`. Tech reviews redacted draft card (`Step 1–3 passed`, `Step 4 deferred`, `Loose reflector bracket follow-up WO recommended`) and explicitly taps/says **Approve & Submit to CMMS**. |

---

## 9. Decision 5 — What Is Worth Building vs. Buying?

### Market & Open-Source Benchmark (Verified Dec 2026)

| Product / Component | Category | Independently Demonstrated vs. Vendor Claim vs. Unknown | Pricing / License (Dec 2026) | Key Links & Dates |
| :--- | :--- | :--- | :--- | :--- |
| **Caterpillar Cat AI Assistant** (on Helios) | OEM machine conversation & service guidance | **Demonstrated:** CES 2026 in-cab prototype (Qwen3 4B + NVIDIA speech on Jetson Thor, offline); off-board VisionLink Q1 2026. **Vendor claim:** \$1.1B closed-won condition-monitoring service leads (2024). **Unknown:** Public multi-vendor PLC support (Cat-centric; other OEMs require customer consent) and standalone pricing. | Proprietary, bundled in Cat/VisionLink ecosystem | [Cat Announcement (Jan 6, 2026)](https://www.caterpillar.com/en/news/caterpillarNews/2026/cat-ai-assistant.html) · [Analysis (Nov 1, 2026)](https://imagine.ai/research/caterpillar) |
| **Siemens Industrial Copilot / Eigen Engineering Agent** | PLC engineering & operations/maintenance copilots | **Demonstrated:** Eigen Engineering Agent GA Apr 20, 2026 for TIA Portal V19–V21 (100+ pilot customers); Hermes Award 2025. **Vendor claim:** Operations Copilot (Insights Hub) & Services Copilot (Senseye) for maintenance. **Unknown:** Public pricing and non-Siemens PLC coverage (tightly coupled to Siemens stack). | Proprietary / enterprise quote (Siemens Xcelerator) | [Manufacturing AI Agents Review (Dec 10, 2026)](https://runable.com/blogs/ai-agents-for-manufacturing) · [Rework Overview (Dec 10, 2026)](https://resources.rework.com/tools/ai-agents/best-ai-agents-for-manufacturing-2026) |
| **Tulip** | Frontline apps, digital work instructions, machine connectivity | **Demonstrated:** No-code station apps, live machine/OPC UA/sensor connectivity, Tulip AI SOP-to-app composer, Operations Calling 2026 agents. **Vendor claim:** Enterprise AI agent orchestration. **Unknown:** Voice-first, camera-off conversational PLC troubleshooting with live synchronized video seek. | Essentials **\$100/interface/mo**, Pro **\$250/interface/mo** (annual, **10-interface min = \$12k–\$30k/yr floor**) | [Tulip Digital Guidance](https://tulip.co/digital-guidance/digital-work-instructions/) · [Pricing Benchmark (Nov 16, 2026)](https://usemissioncontrol.com/blog/best-digital-work-instructions-software/) |
| **Dozuki** | Controlled digital work instructions + video-to-SOP (Forge AI) | **Demonstrated:** Offline execution, revision control, Forge AI converting frontline MP4/PDF into draft SOP steps. **Vendor claim:** AI standardization speedups. **Unknown:** Public pricing (sales-quoted only) and live PLC event diagnostics / voice-driven machine troubleshooting. | Proprietary, enterprise quote only (no public pricing) | [Dozuki AI Work Instructions](https://www.dozuki.com/how-to-use-ai-standard-work) · [Dozuki vs Tulip](https://www.dozuki.com/dozuki-vs-tulip) |
| **LiveKit Agents** | Real-time WebRTC voice/video transport & agent orchestration | **Demonstrated (incl. in MIRA `#6616`/`#6617`):** Sub-second full-duplex WebRTC audio, barge-in interruption, DataChannel RPC, Python/JS SDKs. | **Apache-2.0 self-hostable**; Cloud: Build \$0 (1k min), Ship \$50/mo (5k min), Scale \$500/mo (50k min), \$0.01/min overage | [LiveKit Pricing (checked Dec 9, 2026)](https://www.open.cx/blog/livekit-pricing) · [LiveKit Docs](https://docs.livekit.io/agents/models/avatar/) |
| **Anam AI** (LiveKit plugin) | Real-time speaking avatar video track | **Demonstrated (GA Nov 2025, docs Dec 21, 2026):** Joins LiveKit room as video-only participant lip-synced to your agent's audio; `show_ai_avatar_disclosure=True` watermark; zero transcript storage in LiveKit mode; **fixed 480 ms start buffer**. **Unknown:** Field reliability over poor industrial Wi-Fi/LTE. | Free 30 min/mo; **\$12–\$999/mo** (50–8k min), **\$0.11–\$0.16/min** overage; **10-min call cap below \$299/mo** | [LiveKit Anam Guide](https://docs.livekit.io/agents/models/avatar/plugins/anam/) · [Anam LiveKit Overview (Dec 21, 2026)](https://anam.ai/docs/integrations/livekit/overview) · [Anam Pricing Analysis (Nov 11, 2026)](https://talking-avatar.dev/compare/anam) |
| **OSS Connectivity & Media Stack** (`Ignition` / `Apache PLC4X 1.0` / `pymodbus` / `Eclipse Sparkplug` / `FFmpeg` / `Cloudflare R2`) | Commodity PLC/media building blocks | **Demonstrated:** Ignition 8.3 (unlimited tags/devices per server); Apache PLC4X 1.0.0 (2026: S7, Modbus, EIP, OPC UA, SLMP, UMAS — `plc4j` mature, `plc4py` less mature); Cloudflare R2 (\$0.015/GB-mo, \$0 egress). | Ignition ~\$1,100 base perpetual; Kepware ~\$5.4k–\$10.8k yr-1 (10-machine); PLC4X/FFmpeg/Sparkplug Apache-2.0/MIT/EPL | [Ignition 8.3 Drivers (Sep 8, 2026)](https://www.docs.inductiveautomation.com/docs/8.3/getting-started/modules-overview/core-modules/opc-ua-module/driver-modules) · [Apache PLC4X Board (Sep 2026)](https://www.apache.org/foundation/board/minutes/PLC4X.html) · [R2 Pricing (Dec 15, 2026)](https://developers.cloudflare.com/r2/pricing/) |

### Three Viable Approaches Compared

| Dimension | Approach 1 (RECOMMENDED): MIRA Spine + Existing Gateway + Own R2 Video-Clip Layer + LiveKit/Gemini (Avatar OFF by Default) | Approach 2: Buy Tulip or Dozuki for Video SOPs + Integrate MIRA Voice/PLC | Approach 3: Avatar-First Cloud SaaS (LiveKit Cloud + Anam Always-On + Kepware Edge per Plant) |
| :--- | :--- | :--- | :--- |
| **Integration Effort** | **Low–Medium (3–5 wks):** Reuses `#6606–#6608`, `#6616–#6617`, `mira-relay`, `guided_procedure_sessions`. Only builds PLC-tool bridge + R2 clip layer + mobile player. | **High (6–10 wks) + Rigid:** Must sync two asset/user/WO databases; Tulip/Dozuki UIs don't natively expose LiveKit voice barge-in or `-5s` clip RPC inside one phone shell. | **Medium (4–6 wks):** Fast avatar plugin drop-in, but Kepware per-site licensing + Anam 10-min cap / 480 ms buffer degrade field UX. |
| **Offline Support** | **Strong:** Local MP4 cache + manifest SHA-256 revocation + offline procedure steps. | **Dozuki strong / Tulip partial** — but MIRA voice still loses control of Dozuki's native player. | **Poor:** Avatar rendering requires continuous high-bitrate cloud WebRTC video stream. |
| **Privacy & Rights** | **Best:** Tenant-isolated R2 + `MIRA_SENTRY_METADATA_ONLY=1` + Paid-Tier zero-training Gemini + zero third-party video vendor lock-in. | Plant SOP videos & approval audit live in third-party SaaS; enterprise DPAs required for both vendors. | Agent audio sent to Anam (no LiveKit transcript storage, but third-party processor in loop). |
| **Recurring Cost (10 machines/mo)** | **~\$165–\$340/mo** (self-hosted LiveKit on VPS + R2 + Gemini Live Paid Tier). | **\$1,000–\$2,500+/mo** platform floor (Tulip 10-interface min or Dozuki quote) **plus** MIRA costs. | **\$550–\$1,150+/mo** (Anam Growth \$299+ & overages + Kepware PSP + LiveKit Cloud). |
| **Vendor Lock-In** | **Low:** Apache-2.0 LiveKit, S3-compatible R2, standard OPC UA/Sparkplug, swappable LLM/avatar. | **High:** Proprietary SOP format & app logic trapped in Tulip/Dozuki. | **Medium–High:** Avatar UX tied to Anam pricing/concurrency limits + Kepware licensing. |

### Strongest Argument Against Building This Product

> [!WARNING]
> **Steel-Man Counterargument (Why This Could Fail Commercially):**
> 1. **The "Context Tax" Kills Plug-and-Play Economics:** Even with perfect OPC UA connectivity, 80% of brownfield plant PLCs lack clean tag descriptions, up-to-date wiring prints, and verified polarity — meaning *every* new machine still demands 1–3 hours of scarce controls-engineer time and senior-tech video capture before MIRA can safely explain a stop. If plants won't pay or staff that onboarding work, MIRA degrades into generic PDF chat.
> 2. **Incumbent Squeezing from Both Sides:** On new lines, OEMs (Caterpillar, Siemens) own the telemetry + manuals + CAD natively; on brownfield floors, Tulip/Dozuki/MaintainX already own the work-order and SOP workflow. A small startup fighting OT IT-security reviews just to earn read-only tag access *and* convincing maintenance managers to film/approve videos faces a brutal two-sided adoption hurdle.
> 3. **Voice in Loud Plants Is Often Rejected:** Above 85 dB with ear protection, technicians frequently mute voice assistants and just want a fast 15-second captioned clip + fault tree on screen.
>
> **Implication for Mike:** The product only wins if **one recorded walkaround + one approved PM video delivers immediate value even BEFORE live PLC tags are connected** (offline/manual + video PM wedge), and live read-only PLC telemetry then acts as a high-value expansion layer for Ignition/OPC UA plants.

---

## 10. Itemized Cost Estimate (USD, as of December 23, 2026)

### Assumptions
- **Currency & Date:** USD, verified against Dec 2026 public rate cards (`LiveKit`, `Gemini Live API`, `Anam`, `Cloudflare R2`, `Deepgram`, `Ignition`, `Kepware`, `OVH VPS`).
- **Usage Profile:**
  - *1 Garage Machine (CV-101 pilot):* 100 voice minutes/month (avg 5-min sessions; **effective Gemini Live cost ~\$0.04/min** accounting for conversational context re-billing per Nov 2026 benchmarks, vs. \$0.023/min single-pass list rate), 30 min stored video (500 MB), 2 hrs expert capture/review (founder sweat equity shown separately from cash).
  - *10 Plant Machines (1 site, 6 identical + 4 distinct machines):* 1,000 voice minutes/month (~33 min/day across shifts), 300 min stored video (~4.5 GB transcoded 720p), 20 hrs initial capture/approval/commissioning labor, existing plant Ignition or Kepware gateway assumed for default (fallback Kepware/Ignition license shown explicitly).
- **Credits vs. Gross vs. Net Cash:** Clearly separated below so free tiers don't hide real unit economics.

### A. One-Time Setup & Onboarding Costs

| Cost Item | 1 Garage Machine (CV-101) — Gross | 1 Garage Machine — Net Cash | 10 Plant Machines (1 Site) — Gross | 10 Plant Machines — Net Cash |
| :--- | ---: | ---: | ---: | ---: |
| **Edge Hardware** *(existing bench laptop / existing plant gateway VM; fallback DIN-rail IPC if needed: \$650)* | \$0 *(uses existing laptop)* | \$0 | \$0 *(existing gateway)* / \$650 *(if IPC needed)* | \$0 – \$650 |
| **Gateway / Driver Licensing** *(default: existing plant Ignition/OPC UA; fallback: Ignition base OPC UA \$1,100 or Kepware Mfg Suite \$5,400–\$10,800)* | \$0 *(Modbus FC1 fallback, PR `#5110`)* | \$0 | \$0 *(existing)* / \$1,100 *(new Ignition base)* | \$0 – \$1,100 |
| **Installation & Mapping Labor** *(@ \$125/hr controls eng; 1.5 hr garage; 10 hr for 10 machines: 4 distinct × 1.5 hr + 6 identical × 0.5 hr + 1 hr IT)* | \$188 *(founder time)* | \$0 *(internal)* | \$1,250 | \$1,250 *(or internal labor)* |
| **Video Capture, Redaction & Supervisor Sign-Off** *(@ \$95/hr senior tech/supv; 0.75 hr garage; 4 distinct × 0.75 hr + 6 identical × 0.15 hr = 3.9 hr)* | \$71 *(founder time)* | \$0 *(internal)* | \$371 | \$371 *(or internal labor)* |
| **Transcription & Draft Chaptering** *(Deepgram Nova-3 ~\$0.0043/min + LLM chapter pass ~\$0.05/video)* | \$0.25 | \$0.25 | \$2.50 | \$2.50 |
| **Total One-Time** | **\$259.25** | **\$0.25** | **\$1,623.50 – \$3,373.50** | **\$1,623.50 – \$3,373.50** |

### B. Monthly Recurring Costs (Steady State)

| Cost Item | 1 Garage Machine — Gross | Credits / Free Tier | 1 Garage Machine — Net Cash | 10 Plant Machines — Gross | Credits / Free Tier | 10 Plant Machines — Net Cash |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **LiveKit Transport** *(Self-hosted Apache-2.0 on existing OVH VPS vs. LiveKit Cloud Build/Ship)* | \$10 *(VPS share)* or \$1 *(Cloud 100 min)* | LiveKit Cloud Build: 1,000 min free | **\$0** *(existing VPS / Cloud free)* | \$25 *(VPS share)* or \$50 *(Cloud Ship)* | \$0 *(exceeds Build concurrency)* | **\$25** *(VPS)* / \$50 *(Cloud)* |
| **Voice + Multimodal Inference (Gemini Live Paid Tier, Zero Training)** *(~100 min @ \$0.04/min; ~1,000 min @ \$0.04/min + RAG/summary text calls)* | \$4.50 | \$0 *(Paid Tier mandatory)* | **\$4.50** | \$45.00 | \$0 *(Paid Tier mandatory)* | **\$45.00** |
| **Video Storage & Delivery (Cloudflare R2)** *(0.5 GB / 4.5 GB @ \$0.015/GB-mo, \$0 egress)* | \$0.01 | 10 GB/mo permanent free tier | **\$0.00** | \$0.07 | 10 GB/mo permanent free tier | **\$0.00** *(or \$5/mo on CF Stream)* |
| **Cloud Spine Share (NeonDB, Hub, Relay, Sentry)** *(marginal share of existing FactoryLM infra)* | \$15.00 | Existing infra | **\$0.00** *(marginal)* | \$60.00 | None | **\$60.00** |
| **Support & Gateway Maintenance** *(optional Ignition support 16–24%/yr on \$1,100 = \$18/mo; MIRA ops buffer)* | \$0.00 | Founder | **\$0.00** | \$50.00 | None | **\$50.00** |
| **Subtotal — Recommended (NO Always-On Avatar)** | **\$29.51/mo** | **−\$25.01** | **\$4.50/mo** | **\$180.07/mo** | **−\$0.07** | **\$180.00/mo** *(~\$18/machine/mo)* |
| *Optional Add-On: Anam Live Avatar* *(100 min = \$12 Starter + 50 min × \$0.16 = \$20; 1,000 min = \$299 Growth plan for >10 min call support)* | +\$20.00/mo | 30 free min/mo | **+\$15.20/mo** | +\$299.00/mo | Included in Growth | **+\$299.00/mo** *(+166% cost!)* |

---

## 11. 30-Day Pilot Plan & Pass/Fail Gates

### Milestones

- **Days 1–10 — Milestone 1 (\$0 Offline End-to-End Proof):**
  - Wire the read-only `get_asset_live_state` / `get_recent_signal_events` (including booleans!) and `clip.play` / `clip.seek_relative` DataChannel RPC into `#6616`/`#6617`.
  - Build the minimal `media_clips` DB schema + R2 signed-manifest/revocation API + Capacitor offline cache & clip player.
  - Run 100% offline against recorded CV-101 replay traces + sample synthetic MP4 chapters with sockets blocked.
- **Days 11–20 — Milestone 2 (Independently Witnessed CV-101 Stationary + Replay Test):**
  - Resolve CV-101 open items first: confirm `I-05` physical label + steady-beam polarity test (`blocked = true`), confirm 1-vs-2 Micro820 MACs, fix `live_signal_cache` silent-stop staleness (`#3161`), and enforce the GS11N-20P2 `0.25 HP / 1.8 A` stationary-only guard.
  - Record one real 5-minute CV-101 walkaround + one stationary PE-101 visual inspection PM on Pixel 9a, run human review & sign-off in Hub, and execute an **independently witnessed test** (including a **second technician locating PE-101 without coaching** using only MIRA's voice + clip!).
- **Days 21–30 — Milestone 3 (Second PLC Family Portability Test):**
  - Connect a second PLC family (recommended lowest-friction bench target: **AutomationDirect CLICK PLUS** with `C2-OPCUA` or Modbus TCP, ~\$113–\$228 hardware, OR a **CompactLogix / Siemens S7-1200** via existing Ignition/OPC UA) using the exact same allowlist + asset-binding workflow to prove portability without CV-101-specific hacks.

### Mandatory Pass/Fail Thresholds & Adversarial Tests

| Test Category | Pass Threshold | Adversarial / Negative Control Required |
| :--- | :--- | :--- |
| **Setup Time** | ≤ 45 min (OPC UA/Ignition) or ≤ 90 min (Modbus map) for 2nd PLC family; ≤ 20 min for cloned asset. | Time from clean tenant/asset creation to first verified live row — zero hidden manual SQL edits. |
| **Correct Mapping & Polarity** | 100% match between verified PLC tag, physical terminal, and polarity before making a live stop claim. | **Reversed Input Test:** Invert `DI_05` polarity flag or mark unconfirmed → MIRA MUST refuse definitive "beam blocked" claim and report raw bit + unconfirmed status. |
| **Event Recall** | ≥ 99% recall of state changes ≥ 500 ms (250 ms sampler) including boolean edges in `signal-history`. | **Fast-Pulse Disclosure Test:** Inject 100 ms pulse missed by 250 ms poll → MIRA discloses sampling resolution rather than claiming "no change occurred." |
| **Wrong-Asset Rejection** | 100% rejection of cross-tenant or mismatched asset tags (`CV-200` vs `CV-101`, unknown QR). | **Intentionally Wrong Clip Test:** Swap clip metadata/component ID to wrong conveyor → manifest validator & UI MUST block playback and surface mismatch error. |
| **Stale Data Handling** | 100% downgrade to `STALE` within ≤ 65 s of poller stop; zero stale replay masquerading as live (`#3161`). | Kill poller mid-session → MIRA stops making live claims within 65 s while offline PM clip remains playable with `LIVE TELEMETRY OFFLINE` banner. |
| **Voice Interruption & Seek** | Barge-in / *"Stop"* silences audio in ≤ 500 ms; *"Back up five seconds"* seeks clip in ≤ 300 ms with zero overlapping audio. | Trigger supervisor Hold + tech *"Back up five seconds"* while MIRA is mid-sentence over an active clip. |
| **Missing Procedure & Revoked Permissions** | 100% fail-closed refusal. | (1) Request PM for component with no approved procedure → safe fallback + 3-shot capture list. (2) Revoke HMAC key / bump procedure `v1 -> v2` → live ingest returns `401` immediately and phone deletes/blocks `v1` cached clip on sync. |
| **Reviewed PM Completion** | 0% jobs marked complete from video playback alone; 100% require `StepRecord` + technician review; private notes 100% absent from CMMS payload. | Play entire PM video to end without recording Step 3 reading → system refuses completion and saves `incomplete` draft. |
| **Second-Technician Uncoached Test** | **Independent human test:** A second technician unfamiliar with CV-101 opens the Pixel (camera OFF), asks *"Show me where that eye is,"* and physically points to PE-101 in **≤ 60 seconds with zero verbal coaching** from Mike. | Witness records pass/fail + time-to-locate + any confusion on screen. |

---

## 12. Ranked Engineering Backlog (From Today to End Goal)

| Rank | Work Item | Existing Repo Paths | Missing Pieces | Dependencies | Acceptance Evidence | Stop Condition |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **P0** | **Merge Service Manager + LiveKit Spine (`#6606–#6608`, `#6616–#6617`) & Complete 1st Pixel 9a Audio-Only Bench Call** | `mira-voice-twilio/`, `mira-hub/`, `mira-mobile/` (open Draft PRs) | Human merge approval + single <\$5 staging Pixel 9a LiveKit audio/stop verification | Mike's approval (do not merge before Dec 27 Sentry sprint settles) | Green CI on `main` + witnessed stop-hold silence on Pixel 9a | Any unapproved spend or break to `mira-voice-agent` Twilio stack |
| **P1** | **Fix Boolean Event History & Silent-Stop Staleness (`#3161`)** | `mira-relay/tag_ingest.py`, `mira-hub/src/app/api/assets/[id]/signal-history/route.ts` | Include `value_type='bool'` edges in `signal-history`, configurable window (>5 min), and read-time/DB staleness parity so stopped collectors never read `live` | None (pure `main` PR) | Pytest + Vitest proving bool edge recall + 65 s stale transition with zero replay | Any regression in `mira-relay` 246-test suite |
| **P2** | **Add Read-Only Machine-Memory & Procedure Tools to LiveKit Agent** | `mira-voice-twilio/src/mira_voice/integrated/livekit_agent.py`, `mira-hub/src/capabilities/guided-procedure-store.ts` | `NON_BLOCKING` read-only tools: `get_asset_live_state`, `get_recent_signal_events`, `start_or_resume_procedure`, `record_step_finding` enforcing the 8-row context governance table | P0 + P1 | Offline contract tests covering all 8 governance rows + reversed-polarity/stale fallbacks | Agent ever asserts unconfirmed mapping or writes to PLC |
| **P3** | **Build Approved Media-Clip Library, Review Workflow & Revocation API** | `mira-hub/db/migrations/` (after `106`), `mira-hub/src/app/api/`, Cloudflare R2 | `media_assets` + `media_chapters` + `media_approvals` tables (tenant RLS), upload → FFmpeg 720p + Deepgram/Whisper → draft chapters → human review/redaction/rights sign-off → signed SHA-256 manifest + revocation endpoint | Cloudflare R2 bucket provisioned | Unit + integration tests proving draft clips are unplayable, approved clips serve signed URLs, and bumped version revokes `v1` | Any unapproved or unredacted video served to technician role |
| **P4** | **Build Mobile Synchronized Clip Player, Voice Seek RPC & Offline Pack Cache** | `mira-mobile/src/service-manager/ServiceManagerWorkspace.tsx`, `livekit-transport.ts` | 3-zone mobile UI (source badge, 16:9 clip player, step card), DataChannel RPC (`clip.play`, `clip.seek_relative`, `clip.pause`), audio ducking, glove-sized PTT/captions, Capacitor encrypted offline cache + manifest revocation check | P2 + P3 | Vitest + Pixel 9a test proving `-5s` seek <300 ms, camera OFF throughout, zero audio collision, and offline revocation | Clip plays while revoked or camera opens without explicit tap |
| **P5** | **Package Read-Only Customer Edge Service (Fallback) & Ignition Module Bundle** | `ignition/`, `plc/live-plc-bridge/cv101_relay_poller.py`, `mira-relay/mqtt_ingest/` | Generalize `cv101_relay_poller.py` into a config-driven, read-only OPC UA + Modbus TCP + Sparkplug B Docker/Windows edge service (`ADR-0021` compliant, outbound HTTPS/HMAC only) + Ignition `.modl`/Exchange packaging | P1 | Second PLC family (CLICK PLUS or Logix/S7) onboarded in ≤45–90 min with AST no-write guard | Any write function code or inbound port opened |
| **P6** | **Optional Toggleable Anam Avatar Presentation Skin (Post-Pilot)** | `mira-voice-twilio/src/mira_voice/integrated/livekit_agent.py` | Feature-flagged `livekit-plugins-anam` with `show_ai_avatar_disclosure=True`, auto-hidden whenever equipment clip is visible | P4 + business justification | Demo-only flag; 0 ms latency impact when disabled | Never blocks MVP or forces \$299/mo Growth tier during pilot |

### Three Biggest Risks

1. **Silent Mis-Mapping & Safety Liability:** A wrong clip, wrong polarity, or unflagged equipment modification (like CV-101's 0.25 HP VFD on a 1 HP motor) causes a technician to trust bad guidance. *Mitigation:* Hard approval gates, explicit blind-spot disclosure, OSHA 1910.147 human-only isolation confirmation, and mandatory *"looks different"* hard stop.
2. **Scope Creep Before Dec 27 / Spreading Thin Across 3 Tracks:** Trying to build video/PLC/avatar while simultaneously closing the Dec 27 Sentry challenge and unmerged LiveKit PRs (`#6616–#6617`). *Mitigation:* Finish/submit Sentry sprint first, then execute P0–P4 in strict 30-day pilot sequence with zero avatar distraction.
3. **Brownfield Onboarding Friction ("Context Tax"):** Plants lacking Ignition/OPC UA or unwilling to let senior techs spend 30–45 min filming/reviewing procedures. *Mitigation:* Design the video PM + manual guide to work standalone offline on Day 1, treating live PLC tags as a clean Phase-2 plug-in.

### First Decision Mike Must Make

> **Decision Gate #1:** Confirm whether to **(A) Lock MVP scope to Voice + Approved Video Clips + Read-Only PLC Events (Avatar OFF / deferred to P6)** and schedule the 30-day pilot immediately after the Dec 27 Sentry deadline — OR **(B) Require a live speaking Anam avatar in the 30-day pilot** (accepting +480 ms response delay, \$299/mo Growth plan for >10-min sessions, and extra integration risk).

### What Would Disprove the Business Case

The business case is **disproved** (stop or pivot immediately) if during the 30-day pilot and first 3 customer discovery trials:
1. A second technician **cannot** locate the right component and complete the visual PM faster/more accurately using MIRA's voice + clip than a printed binder or YouTube/PDF search; **OR**
2. Real plants consistently refuse to invest **30–45 minutes of senior-tech + supervisor time** to film and approve even their top 5 highest-downtime machines; **OR**
3. Onboarding a second PLC family via read-only gateway/OPC UA routinely takes **> 4 hours of controls engineering + IT firewall battles**, making CAC/onboarding cost exceed what maintenance budgets will pay.

---

## 13. Regulatory & Jurisdictional Applicability Notes

- **OT Cybersecurity:** **NIST SP 800-82 Rev. 3** (final, Sep 28, 2023) is the current authoritative US federal OT security benchmark; **NIST SP 800-82 Rev. 4 Initial Public Draft** (published Sep 21, 2026) expands IIoT/cloud convergence, NIST CSF 2.0 Govern alignment, and Zero Trust principles ([NIST CSRC](https://csrc.nist.gov/pubs/sp/800/82/r4/ipd)). Both align directly with MIRA's outbound-HTTPS-only, read-only, allowlisted gateway boundary.
- **Hazardous Energy / LOTO:** **OSHA 29 CFR 1910.147** governs US general industry (with 29 OSHA-approved State Plans able to enforce stricter rules); international deployments must follow local equivalents (e.g., **EU Machinery Regulation (EU) 2023/1230**, **EN ISO 14118**, **CSA Z460** in Canada). Under every jurisdiction, **only a qualified/authorized human can execute and physically verify zero-energy isolation** — an AI voice or avatar can never authorize energized work or verify LOTO.
- **Synthetic Media Disclosure:** If the optional Anam avatar is ever enabled in EU/regulated contexts, **EU AI Act Article 50** transparency obligations apply; Anam's LiveKit plugin provides `show_ai_avatar_disclosure=True` for a burnt-in synthetic-content watermark ([LiveKit Anam Docs](https://docs.livekit.io/agents/models/avatar/plugins/anam/)).
