# FactoryLM Cortex

**Neuro-Symbolic Small-Model Intelligence Engine & Intelligence Arena**

FactoryLM Cortex amplifies tiny local open-weight models (`<2B` parameters via local Ollama at `$0.00` inference cost) with deterministic industrial infrastructure:

- **Deterministic Safety Boundary (`mira-safety-guard` + `guardrails.py`):** Pre- and post-LLM safety screening and read-only OT control refusal.
- **Verified OEM Knowledge Packs (`mira-mcp/oem_pack_store.py`):** Offline read-only SQLite OEM fault codes, parameters, and cross-vendor crosswalks.
- **Industrial Knowledge Graph (`mira-mcp/kg_sqlite_store.py`):** Multi-hop verified equipment/fault/resolution traversal (Arm E).
- **Deterministic Symbolic Solvers (`cortex/engine/solvers.py`):** Ohm's law, 3-phase motor FLA & overload %, VFD synchronous speed & slip, 4–20 mA NAMUR NE43 loop scaling, and temperature/pressure/voltage threshold checks.
- **Episodic Equipment Memory (`cortex/engine/episodic_memory.py`):** Persistent local SQLite store keyed by `asset_id`, `fault_code`, and `uns_path`.
- **Evidence Verifier & Adaptive Iteration (`cortex/engine/verifier.py`, `orchestrator.py`):** Extracts fault codes, parameter numbers, numeric claims, and safety statements from model output, rejects unsupported/contradictory claims, and runs targeted second-pass retrieval when needed.

## Running Locally ($0.00)

```bash
# Launch the Intelligence Arena on Tailscale dev interface (100.70.49.126:8787)
~/brain-venv/bin/python -m cortex.engine.server --host 100.70.49.126 --port 8787

# Or bind to localhost for local browser testing
~/brain-venv/bin/python -m cortex.engine.server --host 127.0.0.1 --port 8787
```

## Policy

- **Zero paid API calls:** `LocalOllamaClient` enforces loopback/LAN/Tailscale hosts only.
- **Sealed holdouts never exposed:** `holdout_100_sealed` and `unseen_30` are strictly excluded from the Arena, UI, and dev tools.
