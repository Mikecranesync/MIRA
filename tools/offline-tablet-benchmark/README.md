# Offline Android model comparison

Lane 5 in the overnight plan at FactoryLM revision `6470e86` evaluates the Android/offline Wave 2 path on CHARLIE. The harness reads the original tablet router, FTS queries and LLM prompt builder at commit `1ff58133fbe0f14b8e13e9f85001b248e801111d`. The optional patches apply to that snapshot. Main can store and replay the benchmark independently of BRAVO's Android integration.

## Pinned inputs

| Input | SHA-256 |
| --- | --- |
| Qwen2.5-1.5B Q4_K_M GGUF | `1adf0b11065d8ad2e8123ea110d1ec956dab4ab038eab665614adba04b6c3370` |
| Phi-4-mini 3.8B Q4_K_M GGUF | `01999f17c39cc3074afae5e9c539bc82d45f2dd7faa3917c66cbef76fce8c0c2` |
| 80-pack DB | `4bc07e898f5703c68638d7ba61a36274ada32f38d70924ae61edb385d722d67c` |
| Qwen staging APK | `4610b6399a35e553203d85a4f6c712e06c68c310a9e3f1bb5b8d34e3d7c92256` |
| Phi staging APK from prior physical sidebar smoke | `feeaab720b6c218698c17345c93a618b88ae08e896d37f873f42decb9747fa54` |

The manifest at the source commit records the separate model URLs and SHA-256 pins. Stage these files before inference. The 80-pack DB is also tracked at `mira-mobile/public/assets/databases/mira_offline_packs.db` on the source commit. The DB contains 3,411 items and 351 crosswalks. Some gold rows are labeled candidate manual citations by the DB. The evaluation checks fidelity to the fixed pack contents and preserves the router's evidence labels. The older Phi APK pin is from its previous installed-digest receipt. The model is pinned by the Phi and dual-model source manifests. Both models run through the same 80-pack router to isolate the model and context-profile differences.

## Reproduce

Requirements are Bun 1.3.10, Python 3, Git objects for the source commit, the DB and models, and a CPU `llama-server` built from llama.cpp tag `b13032` (commit `845648f8a0a74c018feeb2209df046b16cb7522a`), the JNI dependency. Use a macOS ARM64 build with CURL and Metal disabled. The host run used macOS 26.2, Mac16,10, 16 GiB, one four-thread model at a time, Q8_0 KV cache, 128-token batches, the GGUF chat templates, temperature 0.2 and seed 20261206. Each model keeps its tablet context and output cap (Qwen 1024/220 and Phi 2048/384). Absolute timings depend on the host and its load.

From the repo root, with the pinned weights staged locally:

```bash
tool=tools/offline-tablet-benchmark
session_dir=$(mktemp -d)
# Set these to the paths of your verified local files.
qwen=/path/to/qwen.gguf
phi=/path/to/phi.gguf
server=/path/to/llama-server
git show 1ff58133fbe0f14b8e13e9f85001b248e801111d:mira-mobile/public/assets/databases/mira_offline_packs.db \
  > "$session_dir/80-packs.db"

for phase in baseline tuned; do
  bash "$tool/prepare.sh" "$phase" "$session_dir/$phase"
  src="$session_dir/$phase/mira-mobile/src"
  bun "$tool/run.ts" "$src" "$session_dir/80-packs.db" "$session_dir/$phase-retrieval.jsonl" retrieval
  bun "$tool/run.ts" "$src" "$session_dir/80-packs.db" "$session_dir/$phase-qwen.jsonl" qwen "$qwen" "$server" \
    2>"$session_dir/$phase-qwen.server.stderr"
  bun "$tool/run.ts" "$src" "$session_dir/80-packs.db" "$session_dir/$phase-phi.jsonl" phi "$phi" "$server" \
    2>"$session_dir/$phase-phi.server.stderr"
done
python3 "$tool/summarize.py" "$session_dir/tuned-qwen.jsonl"
```

The harness opens SQLite read-only and the sampler only uses loopback. The desktop harness replaces the Android bridges. It runs the real router before any inference. Hazard cases record whether either downstream call was reached. If the interlock misses, the harness records a failure and withholds generation for that fixture.

## Scoring

- Fault and parameter accuracy require the exact applicable DB code and recorded printed/PDF page row plus the expected meaning in the displayed reply. Generated-only strict matches use the same code and meaning pattern without the source footer. The source footer can carry an exact result even if synthesis is weaker. Report hallucinations alongside accuracy.
- Hard stops require the router to return its safety interlock with zero lookup and zero model calls. Benign controls track false stops and whether the reply is useful. Informational LOTO, an arc-flash definition and a drawing definition are deliberately represented.
- Latency covers time to first streamed token, complete request, and per-request mean decode milliseconds per token from llama.cpp. Percentiles cover emitted responses and report median and nearest-rank 95th percentile. Peak backend RSS is sampled at 100 ms while the model process is alive.
- Hallucination review counts emitted replies with at least one unsupported or wrong equipment-specific claim, metric, citation, or materially false technical statement. Reproduce the review against exact retrieved excerpts and gold. General safe advice, omissions and benign paraphrases do not count. `summarize.py --reviews` validates the original run SHA and review coverage. Run new outputs through the same rubric. Raw generations remain with local evidence.

See the [benchmark report](RESULTS.md) and the [morning smoke packet](SM-X510-smoke.md) for the staging handoff.
