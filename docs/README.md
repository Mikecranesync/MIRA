# MIRA Documentation

**MIRA** — Maintenance Intelligence & Response Assistant
**Version:** v0.4.1 (Config 1 MVP)
**Status:** Phase 1 hardening complete · Phase 2 adapters built · Phase 3 prompt versioning locked · Phase 4 architecture docs complete

---

## 4-Bucket Documentation Taxonomy (CI-Enforced)

Every **new** documentation file in this repository MUST live in one of **4 canonical governed buckets**:

| # | Bucket | Path | Lifecycle | Put It Here When… |
|---|--------|------|-----------|-------------------|
| 1 | **ADRs** | [`docs/adr/`](adr/) | Immutable (append-only; supersede rather than rewrite) | Recording an architectural decision, trade-off, or irreversible design choice (*why* we chose X over Y) |
| 2 | **Specs** | [`docs/specs/`](specs/) | Frozen once approved (versioned) | Writing functional/technical specifications, PRDs, interface contracts, or schemas (*what* must be built) |
| 3 | **Runbooks** | [`docs/runbooks/`](runbooks/) | Operational (kept current) | Documenting deploy, rollback, incident response, troubleshooting, or on-call procedures (*how* to operate it) |
| 4 | **Wiki** | [`wiki/`](../wiki/) | Living reference | Maintaining domain knowledge, system guides, onboarding notes, playbooks, and evolving context |

### Structural Exceptions & Canonical Root Docs

Outside the 4 buckets, only these minimal structural locations are permitted without grandfathering:

- **`docs/architecture/`** — Machine-generated architecture maps (`container-map.md`, `convergence/REGISTRY.yaml`) and C4 diagrams
- **`docs/agents/`** — Cross-harness agent portability documentation
- **`docs/README.md`** — This 4-bucket taxonomy index
- **Canonical root `*.md` files** — `AGENTS.md`, `CHANGELOG.md`, `CLAUDE.md`, `MODULES.md`, `PLAN.md`, `README.md`, `SECURITY.md`

### How the CI Ratchet Works (`.docs-taxonomy-allowlist.txt`)

- **Enforcement:** `tests/test_docs_taxonomy.py` runs in the blocking `Architecture Check` job on **every PR** (including docs-only PRs).
- **No new sprawl:** Any new stray root `*.md`, new direct `docs/<file>`, or new ad-hoc `docs/<subdir>/` fails CI and directs the author to the 4 canonical buckets above.
- **Grandfathered legacy entries:** Pre-existing non-canonical root docs and `docs/` top-level entries are pinned in [`.docs-taxonomy-allowlist.txt`](../.docs-taxonomy-allowlist.txt) (`root:<file>`, `docs-dir:<dir>`, `docs-file:<file>`).
- **Safe shrinkage:** Deleting grandfathered files or folders never breaks CI — cleanup waves can migrate or delete legacy docs freely and prune stale allowlist lines when convenient.

---

## Architecture

| Diagram | Description |
|---------|-------------|
| [System Context](architecture/c4-context.md) | MIRA as black box — actors and external systems |
| [Container Map](architecture/c4-containers.md) | All 9 Docker containers, networks, Ollama on host |
| [Component Detail](architecture/c4-components.md) | mira-bots internals — adapters, workers, FSM, inference router |
| [Deployment](architecture/c4-deployment.md) | Physical topology — Mac Mini + cloud dependencies |
| [Fault Flow](architecture/c4-dynamic-fault-flow.md) | End-to-end sequence: photo → diagnostic question |

---

## Setup Guides

| Platform | Status | Guide |
|----------|--------|-------|
| Telegram | Live | Bot token in Doppler |
| Slack | Live | Slack tokens in Doppler |
| Microsoft Teams | Built — awaiting Azure setup | [SETUP_TEAMS.md](SETUP_TEAMS.md) |
| WhatsApp | Built — awaiting Twilio setup | [SETUP_WHATSAPP.md](SETUP_WHATSAPP.md) |

---

## Reference

| Document | Description |
|----------|-------------|
| [PRD v1.0](PRD_v1.0.md) | Config 1 MVP implementation plan — source of truth |
| [AUDIT.md](AUDIT.md) | Baseline system state, risk register, hardening results |
| [CHANGELOG](../CHANGELOG.md) | Root-level version history |
| [Hardware Independence](HARDWARE_INDEPENDENCE.md) | MIRA runs on any Docker host |
| [GitHub Setup](GITHUB_SETUP.md) | Repository and CI configuration |
| [Test Results Baseline](TEST_RESULTS_BASELINE.md) | Baseline acceptance test results |
| [Bottom Layer Tests](BOTTOM_LAYER_TEST_RESULTS.md) | Integration tests — all 7 pass |

---

## Prompt Versioning

| File | Description |
|------|-------------|
| `mira-bots/prompts/diagnose/active.yaml` | **Live system prompt** — swap to roll out new version |
| `mira-bots/prompts/diagnose/v0.1-baseline.yaml` | Locked baseline — do not edit |
| `mira-bots/prompts/diagnose/CHANGELOG.md` | Prompt version history |
| `mira-bots/prompts/golden_dataset/v0.1.json` | 8 locked acceptance test cases |

---

## System Summary

```
Technician (Slack / Telegram / Teams / WhatsApp)
    │
    ▼
mira-bots (4 adapters) → Claude API (LLM inference)
    │                          │
    ▼                          ▼
mira-ingest (:8002) ←→ NeonDB + PGVector (RAG)
    │
    ▼
mira-bridge (Node-RED :1880) ← SQLite mira.db (shared state)
    │
    ▼
mira-mcp (:8009/:8001) — 4 MCP tools
    │
    ▼
mira-core (Open WebUI :3000) + mira-mcpo (:8000)
    │
    ▼
Ollama on host :11434 (Metal GPU — qwen2.5vl:7b, glm-ocr, nomic-embed)
```

---

## Infrastructure Quick Reference

| Resource | Value |
|----------|-------|
| Machine | Mac Mini M4 16 GB · 192.168.1.11 |
| Tailscale | 100.86.236.11 |
| NeonDB | ep-purple-hall-ahimeyn0-pooler.c-3.us-east-1.aws.neon.tech |
| Tenant ID | 78917b56-f85f-43bb-9a08-1bb98a6cd6c3 |
| GitHub | github.com/Mikecranesync/MIRA (private) |
| Secrets | Doppler factorylm/prd |
| Ollama | localhost:11434 (host, Metal GPU) |
