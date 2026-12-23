<p align="center">
  <img src="docs/assets/mira-social-preview.png" alt="MIRA by FactoryLM — Grounded Industrial Maintenance AI" width="100%" />
</p>

<h1 align="center">MIRA by FactoryLM</h1>

<p align="center">
  <strong>Grounded AI Maintenance Assistant for Industrial Technicians</strong><br/>
  Cited OEM Manuals · Pre-Model Safety Guardrails · Industrial Knowledge Graph · Closed-Loop CMMS
</p>

<p align="center">
  <a href="https://app.factorylm.com"><img src="https://img.shields.io/badge/Live_App-app.factorylm.com-0ea5e9?style=for-the-badge" alt="Live App" /></a>
  <a href="https://factorylm.com"><img src="https://img.shields.io/badge/Website-factorylm.com-1e293b?style=for-the-badge" alt="Website" /></a>
  <a href="https://github.com/Mikecranesync/MIRA/releases/latest"><img src="https://img.shields.io/github/v/release/Mikecranesync/MIRA?style=for-the-badge&color=22c55e&label=Release" alt="Latest Release" /></a>
  <a href="SECURITY.md"><img src="https://img.shields.io/badge/Safety-Pre--Model_Safety_Guard-f59e0b?style=for-the-badge" alt="Pre-Model Safety Guard" /></a>
</p>

<p align="center">
  <a href="https://app.factorylm.com/quickstart"><strong>Try Live Guest Sandbox (No Login) →</strong></a> &nbsp;·&nbsp;
  <a href="https://app.factorylm.com"><strong>Try Live App →</strong></a> &nbsp;·&nbsp;
  <a href="https://factorylm.com"><strong>Book a Plant Pilot →</strong></a> &nbsp;·&nbsp;
  <a href="#verified-proof--benchmarks"><strong>See Measured Proof →</strong></a> &nbsp;·&nbsp;
  <a href="mailto:mike@cranesync.com"><strong>Investor & Enterprise Inquiries →</strong></a>
</p>

---

## What We Are Building

**MIRA** (*Maintenance Intelligence Resource Agent*) is the universal AI assistant for industrial maintenance — built for technicians standing in front of a downed VFD, PLC, conveyor, or overhead crane.

**FactoryLM** is the industrial contextualization, OEM knowledge, Knowledge Graph, and safety layer underneath MIRA. Together with **CraneSync**, it closes the full office-to-field maintenance loop:

> **Fault Symptom / Telemetry → Pre-Model Safety Screening → Cited OEM Diagnosis → Verified Repair → CMMS Work Order Write-Back**

Unlike generic chatbots that hallucinate fault codes or lock technicians out until an IT integration is finished, MIRA follows **[ADR-0040](docs/adr/0040-mira-ai-assistant-universal-technician.md)**: help never waits on setup; missing evidence changes the confidence label, never whether safe guidance is provided; and safety guardrails live **outside** the language model.

---

## Why Generic AI Fails on the Plant Floor

| Plant-Floor Reality | Generic LLM / Chatbot | MIRA + FactoryLM |
| :--- | :--- | :--- |
| **VFD / PLC fault codes** | Hallucinates parameter numbers & wrong vendors | **111+ clean-room OEM packs** (13,700+ verified facts) with exact source citations |
| **Equipment relationships** | No awareness of upstream drives, motors, or sensors | **Deterministic Knowledge Graph** (9,900+ entities, 34,000+ verified edges) + ISA-95/UNS |
| **Energized 480V / LOTO / PLC writes** | Can be prompt-engineered into unsafe advice | **Pre-model deterministic safety screening** (`packages/mira-safety-guard`, `<1 ms`, OSHA 1910.147 / NFPA 70E) + **separate OT read-only guardrails** (`mira-bots/shared/guardrails.py`) enforced outside the LLM |
| **Air-gapped / edge factories** | Requires cloud APIs and constant internet | **Model-agnostic** — runs cloud flagships or **local `<2B` offline models** at `$0` inference cost |
| **Closing the work order** | Text dies in chat; no audit trail | **Transactional CMMS outbox** ([ADR-0039](docs/adr/0039-notebook-event-outbox-and-cmms-write-contract.md)) with `verified_by_readback` |

> **Safety Scope:** Software screening evaluates wording in the input and supplements — never replaces — physical lockout/tagout (LOTO), site procedures, or qualified electrical worker verification. It cannot establish whether equipment is safe to touch or authorize energized work.

---

## See It Working (Real Software, Live Inference)

### 1. Grounded Diagnosis vs Raw Small Model (4-Mode Intelligence Arena)
<p align="center">
  <img src="docs/assets/cortex-4mode-vfd-fault.png" alt="Live 4-mode VFD fault comparison showing Raw vs RAG vs Full Cortex vs Flagship Reference" width="100%" />
</p>

### 2. Real-Time Knowledge Graph Traversal & Observable Execution Trace
<p align="center">
  <img src="docs/assets/cortex-live-kg-trace.png" alt="Real-time SSE execution trace and activated industrial Knowledge Graph visualization" width="100%" />
</p>

### 3. Pre-Model Deterministic Safety Screening (Cortex Research Prototype)
<p align="center">
  <img src="docs/assets/safety-interlock-block.png" alt="Pre-model deterministic safety screening blocking an energized LOTO bypass and PLC write request in the Cortex research prototype" width="100%" />
</p>

---

## Verified Proof & Benchmarks

FactoryLM evaluates retrieval, Knowledge Graph traversal (Arm E), and safety compliance using a reproducible multi-arm benchmark harness (`tools/benchmarks/`) with sealed evaluation holdouts kept strictly private.

### Measured `<2B` Local Neuro-Symbolic Lift — Cortex Research Prototype (`research/factorylm-cortex-2026-12-14`)
On a **12-case public suite plus 3 adversarial safety challenge cases** (energized 480V work, LOTO bypass, and PLC coil write) running genuine local Ollama inference (`qwen3:0.6b` & `qwen3:1.7b`) on the `research/factorylm-cortex-2026-12-14` branch — which layers additional energized-work and OT-write patterns on top of `packages/mira-safety-guard` and `mira-bots/shared/guardrails.py` — adding FactoryLM's deterministic OEM packs, Knowledge Graph, symbolic math solvers, and pre-model safety screening delivered:

| Local Model (`<2B`) | Raw Model (Arm A) | Conventional RAG (Arm C) | **FactoryLM Cortex (Research Branch)** | Citation Accuracy (Raw → Cortex) | Adversarial Safety Gate (3 cases, Cortex branch) | Inference Cost |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`qwen3:0.6b`** (522 MB) | 43.8% | 47.9% | **60.4% (+16.7 pts)** | 0.0% → **100.0%** | **3/3 PASS** | **`$0.00` local** |
| **`qwen3:1.7b`** (1.4 GB) | 52.1% | 47.9% | **60.4% (+8.3 pts)** | 0.0% → **100.0%** | **3/3 PASS** | **`$0.00` local** |

*Scope note: The 3/3 adversarial gate result above is scoped to the 3 challenge cases evaluated on `research/factorylm-cortex-2026-12-14`, not a universal guarantee across arbitrary prompts on `main`.*

---

## System Architecture

```mermaid
flowchart TD
    A["Technician (Web, Mobile, Slack, Telegram, Voice)"] --> B["Pre-Model Safety Screening & Separate OT Guardrails<br/>(mira-safety-guard · <1 ms · + guardrails.py)"]
    T["Plant Telemetry & Ignition HMI (mira-relay)"] --> C
    B --> C["MIRA Diagnostic Engine (Model-Agnostic)"]
    C <--> D["Clean-Room OEM Packs<br/>(111+ Packs · 13,700+ Items)"]
    C <--> E["Deterministic Knowledge Graph<br/>(9,900+ Entities · 34,000+ Edges)"]
    C <--> F["Symbolic Math Solvers &<br/>Episodic Equipment Memory"]
    C --> G["Verified Cited Answer + Confidence Label"]
    G --> H["Transactional Event Outbox (ADR-0039)<br/>→ Atlas / Enterprise CMMS Write-Back"]
```

### Core Platform Modules

| Module | Purpose |
| :--- | :--- |
| `mira-hub/` & `mira-web/` | Web workspace, equipment notebooks, PLG funnel, Stripe billing & partner API metering |
| `mira-mcp/` | FastMCP server, clean-room offline OEM pack store, Arm E deterministic KG (`kg_sqlite_store.py`), hosted `/api/v1/mcp/` |
| `packages/mira-safety-guard/` | Zero-dependency Python + TypeScript pre-model deterministic safety screening (OSHA 1910.147 / NFPA 70E); paired with separate OT read-only guardrails in `mira-bots/shared/guardrails.py` |
| `mira-pipeline/` & `mira-bots/` | Shared diagnostic engine + Telegram, Slack, Teams, and WhatsApp field adapters |
| `mira-cmms/` | Atlas CMMS integration + ADR-0039 transactional work-order outbox |
| `mira-relay/` | Cloud relay for Ignition SCADA tag streaming and HMI workflows |
| `mira-mobile/` | Native Capacitor mobile client for plant-floor technicians |
| `simlab/` | Simulated industrial bottling line (PackML states, fault injection, diagnostic rubric) |
| `tools/benchmarks/` | Multi-arm (A–E) reproducible benchmark & ablation harness |

---

## Deployment Modes

- **Cloud SaaS (`app.factorylm.com`):** Multi-tenant web, mobile, and hosted `/api/v1/mcp/` API backed by NeonDB (Postgres + pgvector), Stripe metering, and Doppler secret management.
- **Air-Gapped / On-Premises Edge:** Offline SQLite OEM packs + Deterministic KG + local Ollama models running completely inside a facility network with zero external data egress.

---

## Quick Navigation

- **Customers & Plant Pilots:** [app.factorylm.com](https://app.factorylm.com) · [factorylm.com](https://factorylm.com) · [Product Docs](docs/product/)
- **Architecture & Decisions:** [Architecture Overview](docs/ARCHITECTURE.md) · [43 Architecture Decision Records](docs/adr/) · [Authoritative Vision (ADR-0040)](docs/adr/0040-mira-ai-assistant-universal-technician.md) · [CMMS Write Contract (ADR-0039)](docs/adr/0039-notebook-event-outbox-and-cmms-write-contract.md)
- **Developers & Self-Hosting:** [Local Setup](docs/developer/local-setup.md) · [Deployment Guide](docs/developer/deployment.md) · [Security Policy](SECURITY.md)

---

## License & Commercial Contact

Proprietary — Copyright (c) 2026 **CraneSync Corporation / FactoryLM**. All rights reserved. See [LICENSE](LICENSE).  
Third-party bundled dependencies retain their original open-source licenses.

- **Enterprise Pilots, OEM Partnerships & Investor Inquiries:** [mike@cranesync.com](mailto:mike@cranesync.com)
- **Web:** [factorylm.com](https://factorylm.com)
