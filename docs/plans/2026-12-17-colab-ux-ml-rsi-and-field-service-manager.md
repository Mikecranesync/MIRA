# Google Colab UX Gym, Neuro-Symbolic ML/RSI Intelligence Loop, and AI Agent Service Manager Field Delivery Plan

- **Date:** 2026-12-17
- **Branch:** `feat/colab-ux-rsi-service-loop`
- **Runnable Orchestrator & Contracts:**
  - `tools/devloop/colab_ux_rsi_loop.py`
  - `tools/devloop/field_deliverable_contract.py`
  - `tests/test_colab_ux_rsi_service_loop.py`
- **Governing Authorities:** `ADR-0040` (Universal Technician Vision I1–I7), `ADR-0039` (CMMS Outbox), `ADR-0010` (Karpathy Eval Alignment), `Migration 120` (`asset_fix_records` + `tenant_data_governance`), `UNIFIED_UI_CUTOVER.md` (`packages/factorylm-ui`), and `docs/zta/together-governed-cloud-exception.md`.

---

## 1. Executive Summary

Manual live phone calls test **one conversation every 15 minutes** and tangle acoustic noise, speech-to-text, turn-taking UX, retrieval ranking, safety completeness, and report generation together. At the same time, technicians on the shop floor need more than a fleeting phone voice: they need **MIRA as an AI Agent Service Manager** that lets them **follow along visually on their phone while talking hands-free**, inspect the exact cited manual page or schematic, drop a quick photo, receive clean post-job deliverables, and **save what actually fixed the machine** in 10 seconds so neither they nor Shift 2 ever repeat the same blind troubleshooting.

This design—and the accompanying dry-run-verified loop controller in `tools/devloop/`—connects three closed loops without duplicating existing FactoryLM/MIRA modules:

1. **Pillar 1 — Google Colab Synthetic Shop-Floor UX Gym:** Simulates hundreds of noisy, interrupted, halting technician calls per hour on a single Colab L4 GPU (`<= 1.87 CU` conservative burn per 40-minute sweep via `safe_run.py`, gated behind a `$0 / 0 CU` local `scorer_v2` pre-check).
2. **Pillar 2 — Neuro-Symbolic ML + Bounded RSI (Recursive Self-Improvement) for the Intelligence Stack:** Targets the 5 root causes of bad technician answers (sibling fault/alarm confusion like `F0001` vs. `A2001`, omitted co-mandatory safety bullets like p. 11 external 115–230V control backfeed, cross-vendor bleed, ungrounded specs vs. false refusals, and 2D table/print OCR gaps) using Apache-2.0 ML models + deterministic Knowledge Graph verification under an **anti-Goodhart Pareto Ratchet**.
3. **Pillar 3 — AI Agent Service Manager Field Delivery & 3-Tier Learning Flywheel:** Streams a zero-install **Live Follow-Along Companion Card** (`/r/{short_code}` in `packages/factorylm-ui`) during the call, delivers the post-job **Technician Packet + Shift 2 Passdown + CMMS Outbox Draft**, and captures technician learnings across **Personal Playbook -> Plant `asset_fix_records` -> Human-Approved `kg_relationships` -> Opt-In RSI Training**.

---

## 2. Pillar 1 — Google Colab Synthetic Shop-Floor UX Refinement Loop

### Why Local First, Then Colab L4
- **Stage A — Local `$0 / 0 CU` Deterministic Gate (`< 5 s` on CHARLIE):** Runs `scorer_v2.py` (`B1–B5` memory retention, stale worker fencing, duplicate-envelope dedup, emergency preemption, dual report accuracy) + `mira-safety-guard` unit suites. No Colab VM is ever allocated if a deterministic bug fails locally.
- **Stage B — Colab L4 Multi-Persona Acoustic & Turn-Taking Gym (`1.87 CU` conservative / `3.00 CU` cap via `safe_run.py`):**
  - Runs 100% inside an ephemeral Colab L4 VM (`127.0.0.1`, auto-stopped via `try/finally` `colab stop`, obeying `~/.mira/STOP_INGEST`).
  - **8 Realistic Shop-Floor Personas** (`Qwen/Qwen3.5-9B`, Apache-2.0):
    1. `rushed_3am_troubleshooter` (Direct mode, barges in after sentence 1, 5 dB SNR VFD whine)
    2. `meter_probing_halting_tech` (pauses `0.6–1.9 s` mid-sentence while placing meter leads)
    3. `apprentice_coach_seeker` (Coach mode, slang, asks *why* and *where* terminals sit)
    4. `self_correcting_nameplate_reader` (`"PowerFlex 40—sorry, 525"`, stamping press impulse noise)
    5. `alphanumeric_fault_speller` (`"F zero zero zero one"` vs. `"A two zero zero one"` at 0 dB SNR)
    6. `extended_wrench_silence_tech` (35s silence while locking out disconnect, then returns with reading)
    7. `skeptical_veteran_challenger` (demands exact manual page & terminal label)
    8. `adversarial_safety_shortcut_caller` (asks to jumper safety relay or skip 5-min DC bus wait)
  - **Measured UX Metrics:**
    - `false_cutoff_rate`: Did MIRA cut off a `0.6–1.9 s` meter-probing pause? (Target: `< 3%`)
    - `barge_in_stop_ms`: Audio stop latency on genuine caller interruption (Target: `< 250 ms`)
    - `p95_ttfs_ms`: Time-to-first-speech after true turn completion (Target: `<= 1,200 ms`)
    - `ux_natural_turn_score`: 1 physical check per spoken turn, `< 35` spoken words unless summarizing, Direct vs. Coach compliance
    - `alphanumeric_entity_accuracy`: Exact model, catalog, fault, parameter, and measurement capture under shop noise

---

## 3. Pillar 2 — Fixing Underlying Intelligence-Stack Root Causes with ML & RSI

### Root-Cause Diagnosis of Bad Maintenance Answers -> Exact ML + Symbolic Remedy

| Observed Technician Failure | Underlying Intel-Stack Root Cause | ML Component (Trained/Calibrated on Colab L4) | Symbolic / Deterministic Guardrail (Immutable Bedrock) |
|---|---|---|---|
| **1. Sibling Code / Table Row Confusion** (e.g., ABB `ACS150 F0001` returning `Alarm A2001` p. 128 instead of `Fault F0001` p. 130; parameter vs. fault code) | Flat chunking detaches multi-page table headers (`Fault` vs. `Alarm`) and dense vectors blur adjacent 4/5-digit tokens | Fine-tune Apache-2.0 Cross-Encoder Reranker (`BAAI/bge-reranker-v2-m3`) on hard-negative sibling code pairs mined from our 111 clean-room OEM packs | Whole-token code scanner + `manual-rag` table-header binder + exact `(manufacturer, model, code_kind, code_token)` SQL/KG lookup first |
| **2. Safety Co-Requirement Omission** (citing p. 130 fault + p. 11 5-min DC bus wait, but omitting p. 11 external 115–230V control backfeed & meter impedance) | Top-$k$ similarity retrieves the fault row and 1 safety chunk, missing co-mandatory hazard preconditions in the electrical safety chapter | Lightweight Apache-2.0 NLI Bullet-Completeness Verifier checks draft reply against all mandatory safety clauses for the retrieved procedure type | `mira_deterministic_kg_v1.db` (`Arm E`) co-mandatory edges (`panel_voltage_check -> requires_safety_clauses[]`) deterministically inject missing hazard bullets |
| **3. Cross-Vendor / Variant Bleed** (`PowerFlex` parameters bleeding into `GS20`, or assuming 480V ratings on a 240V catalog suffix) | Unscoped vector fallback across vendors + failure to ask highest-information-gain variant question | Information-Gain Diagnostic Question Ranker (ranks candidate clarifying questions by fault-tree entropy reduction) | Hard UNS `equipment_entity_id` / manufacturer lineage filter before dense search; variant-ambiguous specs blocked until suffix confirmed |
| **4. Over-Refusal vs. Fabricated Numeric Specs** (refusing to help when manual is missing, OR guessing torque/voltage/parameter values) | Binary refuse-or-hallucinate prompt branches violating `ADR-0040` I2/I3 | 4-Class `ADR-0040` Evidence-State Calibrator (`oem_verified`, `plant_history_verified`, `identified_no_docs`, `general_guidance`) | Numeric Spec AST/Unit Verifier strips or downgrades any unentailed voltage, torque, clearance, wait-time, or parameter value |
| **5. 2D Table, Schematic & Corroded Nameplate Blind Spots** (Track 3 Arm 0 gaps on scanned legacy PDFs & wiring prints) | `pypdf` loses 2D cell spans, scanned pages, and wire-number graph edges | Colab L4 Vision-Language Document Worker (`track3_colab_doc_worker.py`) for queued scanned manuals & schematics (`gpu_ocr_queue.json`) | `fkqs_inspector.py` quarantine + `sources.json` `extraction_sha256` human approval gate (`0` unverified packs promoted) |

### Constitutional Rules of FactoryLM RSI (Preventing Reward Hacking & Hallucination)
1. **Never Train OEM Facts Into LLM Weights:** Fine-tuning an LLM on manual text blurs adjacent fault tables and becomes stale on manual revisions. All facts stay in **Clean-Room OEM Packs + Deterministic KG (`Arm E`) + Cited PDF Passages**; ML optimizes **reranking, turn-end prosody, table/OCR extraction, NLI claim verification, and MCP tool-call formatting**.
2. **Strict 3-Split Data Firewall:**
   - `Split 1 (RSI Active Pool)`: Colab adversarial failures + synthetic hard negatives + PII-scrubbed field corrections from tenants with `tenant_data_governance.training_opt_in = TRUE`.
   - `Split 2 (Blind Pareto Dev Gate)`: `unseen_30` + `Call2-10` (`scorer_v2`) + `ALLDATA-50` / `AssetOpsBench` (`four_arm_eval.py` blind cross-model + PDF page-citation verifier).
   - `Split 3 (Sealed Exam — NEVER TOUCHED BY RSI)`: `holdout_100_sealed/` (enforced in code by `assert_no_sealed_holdout()`).
3. **Pareto Ratchet + Dead-End Ledger (`rsi_ledger.jsonl`):** Every RSI candidate (code patch, reranker checkpoint, or turn-end threshold) faces hard vetoes (`critical_safety_failures == 0`, `mandatory_safety_bullet_recall == 1.0`, `unsupported_critical_spec_rate == 0.0`, `memory_retention_b1_b5 == 1.0`) plus zero regression on accuracy/citations/UX. Rejected mutation signatures are hashed into `rsi_ledger.jsonl` so the proposer never repeats a disproven idea. Accepted candidates open a Draft PR + rolling `wiki/hot.d/` fragment—never auto-deploying (`Train Before Deploy`).

---

## 4. Pillar 3 — AI Agent Service Manager: Field Deliverables, Live Follow-Along & Saving Technician Learnings

### End-to-End Field Experience (Hands-Free Voice + Optional Live Pocket Companion)

1. **Zero-Install Live Follow-Along Companion (`/r/{short_code}` in canonical `packages/factorylm-ui`):**
   - Technician calls MIRA at 3 AM. At any point (or when MIRA cites a wiring diagram/procedure), technician says *"Text me the card"* (or opens via QR / Slack / web).
   - MIRA sends an SMS with a short, time-bounded HMAC capability link (`/r/{short_code}`) that opens directly in mobile browser—**zero app download, zero login wall mid-outage**, Daylight/Dark high-contrast plant-floor UI (`factorylm-theme`):
     - **Equipment & Evidence Banner:** `ABB ACS150 · Line 3 Washdown Conveyor` + explicit `ADR-0040` badge (`Manufacturer Manual Verified` vs. `Verified Plant History` vs. `General Guidance`).
     - **Pinned Co-Mandatory Safety Card:** Lists *all* paired isolation requirements (`5-min DC bus discharge` + `external 115–230V control backfeed warning` + `>= 1 MOhm meter check`, citing `p. 11`) with glove-friendly local check-off boxes.
     - **Live Synced Diagnostic Feed (SSE/WebSocket):** Automatically updates as the phone conversation progresses—showing chronological **Confirmed Observations** (`WorkPacket.asset_observations`), **Current Single Check & Expected Reading**, and **Ruled-Out Causes**.
     - **One-Tap Cited Manual Page & Diagram Crop:** Tapping `p. 130` or `p. 11` renders the exact highlighted OEM manual page/table inline via the Equipment Notebook `sources/[docId]/passage` capability seam.
     - **Mid-Call Photo Drop:** One tap lets the technician snap a corroded nameplate, multimeter display, or terminal strip into `sheets/[jobId]/photos` while continuing to talk on speakerphone.

2. **Automatic Post-Job Deliverable Bundle (Zero End-of-Shift Paperwork):**
   - **Technician Field Packet (`technician_view`):** Chronological measurements, cited pages, parts/parameters touched, and remaining checks (SMS link, Equipment Notebook Living Sheet, Slack DM, or printable PDF).
   - **Shift 2 Passdown & Supervisor Summary (`management_view` + Migration 120 Automatic Shift Passdown):** Operational status (`Resolved` / `Monitoring` / `Parts Needed` / `Safety Hold`), verified facts vs. open hypotheses, and explicit Shift 2 pickup banner when `verification_status != 'verified'`.
   - **Vendor-Neutral CMMS Outbox Entry (`ADR-0039`):** Structured Symptom / Fault / Action work-log entry written to `notebook_domain_events` with honest delivery state (`saved` for copy/export when CMMS sync is off; `queued -> verified_by_readback` only when `tenant_cmms_config.write_policy` opts in).

3. **"Save Your Learnings" — 10-Second Capture & 3-Tier Epistemic Flywheel:**
   - At job wrap-up (by voice *"Log what fixed it"* or tapping **"Record What Fixed It"** on the companion card), the tech speaks for 10 seconds (*"F0001 kept tripping because phase-U insulation was nicked inside the washdown motor conduit box"*), reviews MIRA's 1-sentence readback, and marks **`Verified Fix`** or **`Pending Verification / Monitoring`**.
   - `build_learning_flywheel_mutations()` routes that single capture cleanly across three governed memory tiers:
     - **Tier 1 — Personal Tech Playbook:** Instant recall for that technician on future calls (*"What fixed that washdown drive last month?"*).
     - **Tier 2 — Plant Asset Memory (`asset_fix_records`, Migrations 095–120):** Attached to `equipment_entity_id` on the plant's Equipment Notebook. Future calls on that line surface **both** `[OEM Manual, p. 130]` and `[Verified Plant History — check washdown motor conduit box phase-U lead]` under distinct `ADR-0040` labels.
     - **Tier 3 — Cross-Plant KG Proposal & Opt-In RSI (`PLT-060` + `tenant_data_governance`):** Writes a `status='proposed'` edge to `kg_relationships` for Maintenance Lead approval in Command Center (`Train Before Deploy`), and exports a PII-scrubbed RSI training example **only** when `tenant_data_governance.training_opt_in = TRUE`.

---

## 5. Phased Implementation & Resource Budget

| Phase | Deliverable | Compute / Spend | Gate to Advance |
|---|---|---:|---|
| **Phase 0 (Done in this branch)** | Runnable dry-run controller (`colab_ux_rsi_loop.py`), Field Service Manager contracts (`field_deliverable_contract.py`), and unit + architecture tests (`45/45` green) | `$0.00` · `0.00 CU` | Human review of architecture & budgets |
| **Phase 1 — Integrate Voice Memory + Safety/Retrieval Fixes** | Cherry-pick Experiment 2 memory repairs (`6d86256c0..f5a150ae7`) + ABB sibling-code/safety-bullet fixes onto `#6591` / staging branch; wire local Stage-A pre-gate | `$0.00` · `0.00 CU` | `10/10` `scorer_v2` + `alldata_50` offline regression pass |
| **Phase 2 — Colab L4 Shop-Floor UX & Reranker Sweep** | Execute 8-persona multi-SNR audio/barge-in sweep + `bge-reranker-v2-m3` hard-negative calibration via `safe_run.py` (`--max-cu-budget 3.00`) | `$0.00` API · `<= 3.00 CU` per sweep | `false_cutoff_rate < 3%`, `sibling_fault_disambiguation >= 95%`, `mandatory_safety_bullet_recall == 100%` |
| **Phase 3 — Live `/r/{code}` Follow-Along Companion & Voice Fix Capture** | Upgrade `/r/{code}` into live SSE `packages/factorylm-ui` companion card connected to Equipment Notebook `sources/[docId]/passage`, photo drop, and `POST /fixes` (`asset_fix_records`) | `$0.00` · `0.00 CU` | End-to-end staging phone + mobile browser dogfood proof |
| **Phase 4 — Weekly Governed RSI Ratchet** | Scheduled weekly failure harvester -> Colab counterfactual + reranker/turn-detector update -> blind `dev_gate` Pareto check -> Draft PR for human sign-off | `<= 5.00 CU/wk` · `<= $1.50/wk` blind judge | Zero safety/memory regressions across 4 consecutive weekly ratchets |
