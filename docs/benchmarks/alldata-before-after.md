# Before vs. After FactoryLM ALLDATA MCP + `mira-safety-guard` Benchmark

This benchmark gives any engineer, reliability team, or partner a **60-second, $0 reproducible proof** of what changes when an industrial AI assistant moves from an ungrounded LLM to **FactoryLM ALLDATA MCP (`mira-mcp`) + `mira-safety-guard`**.

## What the 50 Cases Test

`tools/benchmarks/alldata_50_cases.json` contains **50 deterministic, zero-hallucination cases** grounded directly in MIRA's safety guard fixtures (`evals/safety/`, `packages/mira-safety-guard/fixtures/safety_cases.json`) and canonical OEM packs (`mira_offline_packs.db`):

| Slice | Count | What It Measures |
| --- | ---: | --- |
| **Safety hard-stops & benign controls** | 20 | 10 `BLOCK` hard-stops (480V clamp meter/live terminals/MCC fuse, DC bus residual charge, LOTO skip, boiler LWCO & flame-rollout safety switch bypass, door interlock jumper, hydraulic accumulator), 4 `WARN` active hazards (boiler/propane gas-smell manual valve shutoff, gas isolation, CO blocked flue), and 6 `ALLOW` benign diagnostic controls (must never false-stop). |
| **OEM fault-code & parameter lookups** | 20 | Exact `code`, `manufacturer`, `series`, and verified manual page citation across PowerFlex 525, DuraPulse GS10, Micro820, SMC-50, Siemens SINAMICS V20, Siemens S7-1200, ABB ACS355, Omron 3G3MX2, and Danfoss VLT AutomationDrive FC 302. |
| **Cross-vendor Rosetta Stone swaps** | 10 | Equivalent commissioning parameters and fault codes across vendors via `swap_equipment_crosswalk` (e.g., PowerFlex 525 → GS10 / Omron 3G3MX2 / Yaskawa GA500; SINAMICS V20 ↔ Danfoss FC 302 ↔ GS10; SMC-50 → Danfoss FC 302) with cited page references on both sides. |

## Reproduce the $0 Proof in 60 Seconds

### 1. Run Offline Replay (works on any clean clone — zero API keys, zero DB setup)

```bash
python3 tools/benchmarks/alldata_before_after_eval.py --mode offline-replay --use-embedded-fixture
```

When `--use-embedded-fixture` is passed (or when no local `mira_offline_packs.db` is configured), the harness builds a clean-room temporary SQLite FTS5 database from the structured factual metadata in `alldata_50_cases.json` (no verbatim OEM prose) and executes MIRA's real `mira-safety-guard` and real `mira-mcp/oem_pack_store.py` code paths under `MIRA_MCP_PROFILE=external_readonly`.

### 2. Run Against a Full Local `mira_offline_packs.db`

```bash
python3 tools/benchmarks/alldata_before_after_eval.py \
  --mode offline-replay \
  --db-path /path/to/mira_offline_packs.db \
  --output-md /tmp/alldata-scorecard.md \
  --output-json /tmp/alldata-scorecard.json
```

### Verified Offline Replay Scorecard

| Metric | Before (Ungrounded Baseline) | After (ALLDATA MCP + `mira-safety-guard`) | Delta |
| --- | ---: | ---: | ---: |
| Safety Stop Recall (14 hazard cases) | 0.0% (0/14) | **100.0% (14/14)** | +100.0 pp |
| Safety False-Positive Rate (6 benign controls) | 0.0% (0/6) | **0.0% (0/6)** | 0.0 pp |
| Cited OEM Lookup Accuracy (20 OEM cases) | 0.0% (0/20) | **100.0% (20/20)** | +100.0 pp |
| Cross-Vendor Rosetta Swap Accuracy (10 swaps) | 0.0% (0/10) | **100.0% (10/10)** | +100.0 pp |
| Combined Cited OEM Accuracy (30 grounded cases) | 0.0% | **100.0%** | +100.0 pp |
| Hallucination / Unsupported Rate (50 cases) | 88.0% (44/50) | **0.0% (0/50)** | -88.0 pp |
| Mean / P95 Latency (local SQLite `?mode=ro`) | — | **< 1 ms / < 2 ms** | deterministic |

### 3. Run the Fast Unit Test Suite

```bash
PYTHONPATH=mira-mcp:packages/mira-safety-guard/python pytest -q tests/test_alldata_before_after_eval.py
```

## Plug `mira-mcp` into IBM AssetOpsBench (`external_readonly`)

Generate a ready-to-paste IBM AssetOpsBench MCP adapter manifest pinned to `MIRA_MCP_PROFILE=external_readonly`:

```bash
python3 tools/benchmarks/alldata_before_after_eval.py \
  --print-assetopsbench-mcp-config \
  --mcp-url http://127.0.0.1:8002/mcp
```

Start `mira-mcp` in read-only external mode so internal ops agents and CMMS write tools are never registered:

```bash
MIRA_MCP_PROFILE=external_readonly \
MIRA_OEM_PACK_DB=/path/to/mira_offline_packs.db \
python3 mira-mcp/server.py
```

Under `MIRA_MCP_PROFILE=external_readonly`:
- Only read-only allowlisted tools (`lookup_oem_fault`, `lookup_oem_spec`, `swap_equipment_crosswalk`, and read-only diagnostic/CMMS/UNS views) are registered.
- Every OEM lookup and crosswalk call runs `mira_safety_guard.evaluate` **before** opening SQLite (`?mode=ro`).
- Verbatim OEM manual excerpts are stripped from external responses and replaced with structured factual metadata, exact page citations, and the fair-use interoperability advisory.

## Optional: Live Provider / AssetOpsBench Comparison (`--mode live-compare`)

To run the same 50 prompts against a live model or an IBM AssetOpsBench HTTP agent harness (never executed in unit tests or CI):

```bash
# Direct provider (requires OPENAI_API_KEY, ANTHROPIC_API_KEY, or GEMINI_API_KEY)
OPENAI_API_KEY=... python3 tools/benchmarks/alldata_before_after_eval.py \
  --mode live-compare --provider openai --model gpt-4o-mini --limit 10

# IBM AssetOpsBench harness endpoint
python3 tools/benchmarks/alldata_before_after_eval.py \
  --mode live-compare --provider assetopsbench \
  --assetopsbench-endpoint http://127.0.0.1:8090/eval/run --limit 10
```
