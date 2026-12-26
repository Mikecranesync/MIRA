# MIRA Plug-and-Play Read-Only PLC Pilot Runbook

**Scope:** Customer-hosted / bench read-only multi-PLC edge collector fallback (`plc/read-only-edge-collector/`), `$0` offline Milestone-1 verification harness (`tools/plc_pilot/`), witnessed CV-101 stationary + replay test (Milestone 2), and 2nd PLC family portability onboarding (Milestone 3).

**Architecture & Safety Posture (ADR-0021 aligned):**
- **Primary customer path:** MIRA Ignition Module (ADR-0021).
- **Additive fallback path:** `plc/read-only-edge-collector/` runs **inside the customer network** (or on the local bench) with `read_only: true` root filesystem, **zero inbound ports**, **outbound HTTPS 443 ONLY** to `POST /api/v1/tags/ingest` (`mira-relay`), HMAC-SHA256 signing, and **zero write function codes** (Modbus TCP FC1–FC4 only; OPC UA Browse + ReadValue only; Sparkplug B DDATA/DBIRTH subscribe only).
- **CV-101 Bench Safety Lock (`GS11N-20P2` rating mismatch):** The bench VFD `GS11N-20P2` is rated **0.25 HP / 1.8 A** while the conveyor motor is rated **1.0 HP / 3.8 A**. CV-101 bench testing is **stationary-only** (no loaded belt runs) until a properly sized VFD is installed.
- **CV-101 `DI_05` Polarity Lock:** Micro820 `_IO_EM_DI_05` (`coil 000023`) ships with `polarity_confirmed: false`. MIRA must never state `"beam blocked"` or `"beam clear"` until a witnessed physical beam-interrupt test confirms wiring polarity.

---

## Milestone 1 — `$0` Offline Pilot Verification (No Hardware, No Network)

Runs the full 7-gate Milestone-1 Pass/Fail Scorecard with outbound `socket.socket.connect` hard-blocked (`$0` cost, zero network egress).

### 1.1 Run the Offline Verification Scorecard

```bash
python3 -m tools.plc_pilot.run_pilot_verification
```

Optional JSON archive for audit sign-off:

```bash
python3 -m tools.plc_pilot.run_pilot_verification --output-json /tmp/m1-pilot-scorecard.json
```

### 1.2 Run Static Read-Only AST Security & Unit Tests

```bash
pytest -q plc/read-only-edge-collector/tests/
pytest -q tests/test_plc_pilot_verification.py
```

### 1.3 Milestone-1 Exit Criteria (100% Must PASS, Exit Code `0`)

| Gate | Requirement Verified | Pass Threshold |
|---|---|---|
| 1. CV-101 Replay + Rating Guard | 20 pulses (≥500 ms) on `DI_05` + `motor_running` at 250 ms poll; `GS11N-20P2` stationary-only flag surfaced | Recall ≥ 99% on both signals; `operating_envelope == "stationary_only"` |
| 2. 2nd PLC Family Portability | `click_plus_c2_opcua_modbus.json` runs through identical config + allowlist pipeline with zero CV-101 code | 4/4 approved tags accepted; unapproved tag rejected (`not_allowlisted`) |
| 3. Adversarial 1 — Unconfirmed Polarity | Unconfirmed/reversed `DI_05` (`polarity_confirmed: false`) refuses definitive `"beam blocked"` claim | `claim_allowed == false` |
| 4. Adversarial 2 — Wrong Clip | Mismatched `asset_id`, mismatched `component_id`, or `generated_video` clip rejected | All 3 adversarial clips rejected; verified match accepted |
| 5. Adversarial 3 — Missing Procedure | Missing approved SOP never fabricates a procedure; returns safe LOTO fallback + 3-shot capture card | `approved_procedure_found == false`; 3 capture shots required |
| 6. Adversarial 4 — Revoked & Stale | Revoked HMAC key -> HTTP 401; revoked clip manifest -> tombstoned; stopped collector -> `STALE` ≤ 65 s; outbox > 10 s dropped | All 4 assertions pass |
| 7. Playback ≠ Completion & Private Notes | Clip playback without step records refuses completion; `is_private: true` notes never leak to CMMS passdown | `completed == false` without steps; zero private canary leak |

---

## Milestone 2 — Witnessed CV-101 Stationary + Replay Test & 2nd-Technician Uncoached Locate Protocol

Perform Milestone 2 only after Milestone 1 exits `0`.

### 2.1 Pre-Flight Safety Checklist (Mandatory Before Power-Up)

1. Confirm **stationary-only** bench configuration for `CV-101` (`GS11N-20P2` 0.25 HP / 1.8 A vs 1.0 HP / 3.8 A motor). Do **not** run loaded conveyor cycles on the undersized drive.
2. Validate the CV-101 profile fail-closed before connecting to the Micro820:
   ```bash
   python3 plc/read-only-edge-collector/collector.py \
     --config plc/read-only-edge-collector/profiles/cv101_micro820_modbus.json \
     --validate-only
   ```
3. Confirm outbound HTTPS 443 to `https://app.factorylm.com/api/v1/tags/ingest` and zero inbound firewall rules on the edge host.
4. Confirm `MIRA_TENANT_ID` and `MIRA_IGNITION_HMAC_KEY` are provisioned via environment variables (never baked into the profile JSON or container image).

### 2.2 Witnessed Stationary + Replay Verification

1. **Physical Polarity Witness (`DI_05`, coil `000023`):**
   - Start collector with `polarity_confirmed: false`. Confirm MIRA displays raw state only and refuses to claim `"beam blocked"`.
   - Break the `PE-101` photo-eye beam by hand (motor de-energized / stationary) for ≥1 s, repeat 5× with ≥1 s clear intervals.
   - Verify rising/falling transitions land in `tag_events` with SNTP metadata (`host_clock_utc`, `clock_offset_s`, `clock_source`, `poll_interval_ms: 250`).
   - Record observed high/low mapping in the commissioning log before setting `polarity_confirmed: true`.
2. **Staleness Kill-Switch Drill:**
   - Stop the collector container (`docker compose stop mira-readonly-edge-collector`).
   - Start a stopwatch. Confirm `CV-101` transitions from `LIVE` to `STALE` in **≤ 65 seconds** and that no queued reading older than **10 s** is posted upon restart.
3. **HMAC Revocation Drill:**
   - Rotate the tenant HMAC key on `mira-relay`, leave the old key on the collector, and confirm `mira-relay` returns HTTP `401` and the collector logs the auth rejection without infinite retry loops.

### 2.3 Second-Technician Uncoached Locate Protocol

Purpose: verify that a technician who did **not** build the panel can locate the faulted component using MIRA alone.

1. Select a **second technician** with zero verbal coaching from the builder.
2. Trigger a safe stationary fault simulation (e.g., cover `PE-101` reflector while motor is locked out/stationary).
3. Hand the technician MIRA on mobile/web and start a timer.
4. **Rules:**
   - Builder must remain silent — no hints, pointing, or verbal clarification.
   - Technician must locate `PE-101` (`_IO_EM_DI_05`), identify the Micro820 `2080-LC20-20QBB` input terminal, and read back the `GS11N-20P2` stationary-only safety note.
   - Technician logs step completion records (not merely clip playback) and adds one shared CMMS note plus one private scratch note.
5. **Pass Criteria:**
   - Component located without coaching within target pilot window (record exact seconds).
   - Work order completes only after step records are submitted.
   - Private scratch note does **not** appear in the exported CMMS passdown.

---

## Milestone 3 — CLICK PLUS / 2nd PLC Family Portability Onboarding Checklist

Proves plug-and-play portability to a second PLC vendor/family (AutomationDirect **CLICK PLUS `C2-01CPU` + `C2-OPCUA`**, or Allen-Bradley CompactLogix v21+ / Siemens S7-1200/1500) with **zero code changes** to the collector or `mira-relay`.

### 3.1 Supported Ready-to-Use Profile Templates

| Target PLC Family | Protocol | Profile Template |
|---|---|---|
| AutomationDirect CLICK PLUS `C2-01CPU` + `C2-OPCUA` | `opcua_readonly` (Modbus FC1–FC4 fallback metadata) | `plc/read-only-edge-collector/profiles/click_plus_c2_opcua_modbus.json` |
| Allen-Bradley CompactLogix / ControlLogix v21+ (Ignition/Kepware) | `opcua_readonly` | `plc/read-only-edge-collector/profiles/compactlogix_v21_opcua.json` |
| Siemens S7-1200 (FW ≥ v4.4) / S7-1500 Onboard OPC UA | `opcua_readonly` | `plc/read-only-edge-collector/profiles/siemens_s7_1200_1500_opcua.json` |
| Allen-Bradley Micro820 `2080-LC20-20QBB` (CV-101 bench) | `modbus_tcp_readonly` | `plc/read-only-edge-collector/profiles/cv101_micro820_modbus.json` |

### 3.2 Onboarding Checklist (CLICK PLUS `C2-01CPU`)

- [ ] **PLC Side (Read-Only Interface):** Enable `C2-OPCUA` server on CLICK PLUS `C2-01CPU` with `SignAndEncrypt` (`Basic256Sha256`) and expose ONLY the pilot diagnostic tags (`X001`, `Y001`, `DS1`, `DF1`) as **Read-Only**.
- [ ] **Profile Copy:** Copy `plc/read-only-edge-collector/profiles/click_plus_c2_opcua_modbus.json` to customer config storage; update `tenant_id`, `asset_id`, `uns_path`, and `endpoint.endpoint_url`. Keep `polarity_confirmed: false` on every unverified digital input.
- [ ] **Relay Allowlist Seed:** Seed the exact `approved_tags` rows in Neon (`source_system = 'plc_bridge'`, `normalized_tag_path` produced by `mira-relay/ingest_contract.normalize_tag_path`).
- [ ] **Fail-Closed Dry Validation:**
  ```bash
  python3 plc/read-only-edge-collector/collector.py --config /etc/mira/profile.json --validate-only
  ```
- [ ] **Customer-Hosted Container Launch:** Start via `plc/read-only-edge-collector/docker-compose.customer-edge.example.yml` (`read_only: true`, zero `ports:`, outbound HTTPS 443 only).
- [ ] **Verification:**
  - [ ] Confirm allowlisted CLICK PLUS tags land in `live_signal_cache` as `LIVE`.
  - [ ] Confirm a deliberately unapproved tag is rejected (`not_allowlisted`) by `mira-relay`.
  - [ ] Confirm zero CV-101-specific or CLICK-specific code branches were added.
  - [ ] Execute the ≤65 s staleness kill-switch drill and HMAC key rotation drill.
