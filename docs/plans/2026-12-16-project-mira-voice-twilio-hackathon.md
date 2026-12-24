# PROJECT MIRA VOICE — Twilio Voice AI Hackathon 2027
## Verified Asset Inventory, 4-Team Execution Plan & Proof-of-Work Benchmark

> **Historical planning record · superseded December 18, 2026.** Use the [current Twilio Track 1 plan](2026-12-18-mira-voice-twilio-track-1-qualification.md) and [owner decision #6594](https://github.com/Mikecranesync/MIRA/issues/6594). Claude retired December 15. Antigravity builds after approval. Codex designs and reviews. Voice targets the direct OpenAI API using eligible project credits. This earlier inventory, schedule and benchmark carry no authorization to build, call or spend.

**Mission Owner:** Mike (FactoryLM)  
**Date:** 2026-12-16  
**Track:** Track 1 — The Voice AI Agent (`https://twilio.devpost.com/`)  
**Deadlines:** Internal submission-ready **Jan 18, 2027** | Official deadline **Jan 25, 2027, 8 PM ET** | Judging **Feb 4–16, 2027**  
**Primary Objective:** Win Track 1 AND accelerate FactoryLM's permanent model-independent industrial intelligence engine across voice, web, mobile, and MCP.

---

## 1. Independently Verified Asset Inventory (CHARLIE, 2026-12-16)

Every figure below was independently measured on `/Users/charlienode/MIRA` (`main` @ `c1351f8f7`) — historical leads were not assumed.

| Asset Domain | Historical Lead | Verified Live State on CHARLIE | Status |
|---|---|---|---|
| **OEM Knowledge Packs (v2 / v3)** | ~167 manifests, ~17,000 items | `v2.db`: **119** manifests / **14,594** items (`v2_external.db`: **111** / **13,719**); `corpus_v3`: **167** manifests / **17,022** items in `.planning/track3-work/corpus_v3/` | Working (research-stranded in `.planning/`; must mount for runtime) |
| **Rosetta Stone Cross-Mfr Mappings** | ~4,700 mappings | `v2.db`: **2,020** mappings / 55 concepts; `corpus_v3`: **4,778** mappings / **109** canonical concepts | Working (wired in `mira-mcp/oem_pack_store.py`) |
| **Deterministic Knowledge Graph (Arm E)** | ~13,000 entities, ~47,000 rels | `kg_v1.db`: **9,928** entities / **34,049** rels; `kg_v3.db`: **13,292** entities / **47,466** rels; `mira-mcp/kg_sqlite_store.py` (1,501 LOC, merged on `main` #6576) | Working (`<15 ms` local SQLite; `query_industrial_kg` missing from `server.py`) |
| **PDF RAG Corpus** | ~132 PDFs | `clean_full_pdf_rag_v3.db`: **92** docs / **56,075** chunks | Working (needs voice-latency mounting) |
| **Deterministic SafetyGuard** | — | `packages/mira-safety-guard/` (Python + TS, **26** rules, **39** fragments, **993** test cases, `<1 ms` `BLOCK`/`WARN`/`ALLOW`) | Working (duplicated by `mira-bots/shared/guardrails.py` — voice uses `mira-safety-guard` directly) |
| **Benchmarks & Small-Model Amplification** | — | `tools/benchmarks/four_arm_eval.py` (Arms A–E, SHA-256 locked, spend-capped); `research/factorylm-cortex-2026-12-14` (`qwen3:0.6b` **0% → 100% verified citations**, 43.8% → 60.4% overall at **728 ms** mean latency, `$0.00`). Sealed sets (never opened): `unseen_30` (30), `holdout_100_sealed` (100), `track3-sealed` (300) | Working (zero voice/ASR-noise arm yet — added in `mira-voice/bench_voice_proof.py`) |
| **Twilio / Voice Runtime** | — | **Zero** Twilio Voice / ConversationRelay code existed before this mission (only WhatsApp webhook in `mira-bots/whatsapp/bot.py`). Host Python already has `fastapi`, `uvicorn`, `websockets`, `httpx`, `openai`, `anthropic`. | **Built today** in `mira-voice/` (branch `feat/mira-voice-conversationrelay`) |
| **Work Packets & Sessions** | — | Hub TS `work-packet/` (15 files), `passdown-draft.ts`, plus 4 fragmented session stores (`019`/`063`/`105`/SQLite) | Fragmented — unified for voice in `mira-voice/session_store.py` |

---

## 2. Competition Intelligence & Judging Scorecard (Team 1)

Official Track 1 requirements (`twilio.devpost.com`):
- **Permitted Stack:** Twilio **ConversationRelay** (recommended baseline) or Agent Connect / Media Streams / Elastic SIP.
- **Required Deliverables:** Working voice agent + public open-source repo (Apache-2.0/MIT) + **<3 min YouTube demo** (live phone call working in first 10–15 s) + **live dial-in phone number** (maintained Feb 4–16, 2027) + text/architecture write-up.
- **Stage Two Judging Criteria (5 equally weighted, 20% each):**
  1. **Technological Implementation:** Real-time ConversationRelay WebSocket streaming, instant speech/DTMF interruption cancellation, low latency (`<1.2s` TTFT), industrial ASR fault-code normalization, non-trivial deterministic KG + OEM pack + SafetyGuard backend.
  2. **Design:** Natural 3 AM colleague cadence, spoken model-number confirmation, zero markdown/URLs read aloud, graceful error recovery, consent-gated SMS work-packet handoff.
  3. **Potential Impact:** Solves a real high-stakes industrial problem (3 AM unplanned downtime at $10k–$50k/hr) with zero app install and zero invented specs.
  4. **Innovation & Idea:** First hands-free phone agent backed by a deterministic OEM Knowledge Graph + `<1 ms` OSHA/NFPA SafetyGuard + verifiable page citations + proof-of-work small-model amplification benchmark.
  5. **Presentation:** Live dial-in call in first 15 seconds (noisy plant fault → barge-in → LOTO safety warning → exact OEM manual page → SMS work packet → live Arm A vs. MIRA Voice proof table).

---

## 3. Four-Team Engineering Organization

| Team | Owner / Worktree | Core Deliverables | Acceptance Bar |
|---|---|---|---|
| **Team 1 — Competition Intelligence** | CTO / `docs/plans/` | Track 1 rules audit, continuous 5-criteria judging scorecard, <3 min demo script, public repo & dial-in uptime checklist (Feb 4–16) | 100% Devpost checklist verified by Jan 18 |
| **Team 2 — Twilio & Real-Time Voice** | `mira-voice/` (`feat/mira-voice-conversationrelay`) | ConversationRelay TwiML + WebSocket server, instant barge-in `interrupt` task cancellation, DTMF confirmation/consent, spoken industrial normalizer, latency & cost-per-call telemetry, live Twilio phone number deployment | `<1.2s` TTFT, 100% interrupt cancel, live dial-in passing 20-call soak |
| **Team 3 — Industrial Intelligence** | `mira-voice/intelligence.py` + `mira-mcp/` | Model-independent engine wiring `mira_safety_guard` (`BLOCK`/`WARN`/`ALLOW`), `oem_pack_store` (17k items, 4.7k Rosetta Stone crosswalks), `kg_sqlite_store` (Arm E, 47k rels), fact/symptom/hypothesis/action separation, work-packet & session recovery | 0% invented facts, 100% critical hazard interception, 100% citation page match |
| **Team 4 — AI Research & Proof-of-Work Benchmark** | `mira-voice/bench_voice_proof.py` + `tools/benchmarks/four_arm_eval.py` | **Proof-of-Work Benchmark:** **Arm A (Standalone language model)** vs. **Arm B (Conventional PDF RAG)** vs. **Arm C (MIRA Voice: affordable/low-latency model + OEM Packs + Arm E KG + SafetyGuard)** on spoken/ASR-noisy industrial maintenance calls | Reproducible scorecard proving citation lift (0% → 95%+), safety compliance (100%), and sub-1.2s latency at fraction of flagship cost |

---

## 4. Proof-of-Work Benchmark Plan (Team 4)

Every public claim in our hackathon submission and commercial GTM is backed by one reproducible, commit-pinned benchmark comparing:
- **Arm A — Standalone Language Model** (bare frontier or affordable LLM with zero FactoryLM knowledge architecture — baseline showing hallucinated fault codes, 0% verifiable OEM page citations, and inconsistent safety boundaries).
- **Arm B — Conventional PDF RAG** (standard chunked retrieval without deterministic OEM packs, Rosetta Stone crosswalks, Arm E KG, or `<1 ms` SafetyGuard).
- **Arm C — MIRA Voice (FactoryLM Industrial Intelligence + Affordable Low-Latency Model)** (spoken industrial normalizer + `<1 ms` `mira-safety-guard` + sub-10ms OEM packs + Arm E KG + concise spoken synthesis + structured work packet).

Metrics reported per arm on every run: **Fault/Spec Accuracy %**, **Verified OEM Citation %**, **Critical Safety Compliance % (Recall + Zero-False-Block Precision)**, **Honest Abstention % on Unlisted Faults**, **TTFT / End-to-End Latency (ms)**, and **Cost per 5-Minute Call ($USD)**.

---

## 5. Execution Timeline to Submission

- **Dec 16–20 (Sprint 1 — Live Vertical Slice):** Ship `mira-voice/` ConversationRelay server, deterministic intelligence core, work-packet persistence, and `bench_voice_proof.py` (in progress now on `feat/mira-voice-conversationrelay`). Mount `corpus_v3` SQLite packs + `kg_v3` read-only bundle.
- **Dec 21–Jan 4 (Sprint 2 — Live Telephony & Field Hardening):** Provision Twilio phone number + WSS endpoint, tune ConversationRelay STT/TTS voices, industrial vocabulary hints, background-noise resilience, SMS work-packet consent delivery, and live call latency/cost telemetry.
- **Sprint 3 — proposed comparison only.** After separate approval, compare the same pinned, eligible OpenAI model with and without FactoryLM evidence using isolated synthetic cases. Preserve safety controls in both arms. The approved run manifest governs test count and cost. Record gross usage, credits applied and Twilio charges separately.
- **Jan 15–18 (Internal Freeze):** Freeze judging deployment, record <3 min live-call YouTube demo, verify public open-source repo + dial-in number + architecture write-up.
- **Jan 25, 8 PM ET:** Official Devpost submission. **Feb 4–16:** Keep judging phone number & telemetry healthy.
