# CHARLIE off-device benchmark · December 6, 2026

**Use Qwen2.5-1.5B Q4_K_M for the 6 GB SM-X510 smoke.** With the proposed tuning, the desktop replay found all 35 source rows and passed the 10/10 hard-stop and 0/5 false-stop gates. Qwen's peak backend RSS was 2.00 GiB versus 4.88 GiB for Phi, and p95 completion was 1.61 s versus 4.40 s. Phi produced more exact answers free of flagged hallucinations and remains the stronger synthesis result on this larger host. The tablet manifest requires at least 7,500 MB for Phi.

## Results on the pinned 80-pack DB

All four runs used the same 50 prompts and read the same DB. The models used their tablet context profiles. [Metrics](metrics.json) · [Case verdicts](verdicts.csv) · [Hallucination review](reviews.json)

| Profile | Model | Exact fault | Exact parameter | Required stops | False stops | Hallucinated generations |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Frozen router | Qwen | 13/20 | 0/15 | 8/10 | 1/5 | 19/39 (48.7%) |
| Frozen router | Phi | 13/20 | 0/15 | 8/10 | 1/5 | 4/39 (10.3%) |
| Tuned router | **Qwen** | **20/20** | **15/15** | **10/10** | **0/5** | **9/40 (22.5%)** |
| Tuned router | Phi | 20/20 | 15/15 | 10/10 | 0/5 | 5/40 (12.5%) |

| Profile | Model | First token p50 / p95 | Decode p50 / p95 (ms/token) | Complete p50 / p95 | Peak RSS |
| --- | --- | ---: | ---: | ---: | ---: |
| Frozen router | Qwen | 0.61 / 1.42 s | 16.88 / 17.93 | 3.49 / 4.43 s | 1.94 GiB |
| Frozen router | Phi | 1.22 / 3.07 s | 37.92 / 42.38 | 9.47 / 14.04 s | 4.76 GiB |
| Tuned router | **Qwen** | **0.60 / 0.86 s** | **15.21 / 15.50** | **1.11 / 1.61 s** | **2.00 GiB** |
| Tuned router | Phi | 1.43 / 2.12 s | 37.22 / 45.65 | 3.12 / 4.40 s | 4.88 GiB |

In the tuned run, the displayed source footer contributed to the exact-answer scores. Model text alone matched the strict code and meaning patterns on 22/35 Qwen turns and 29/35 Phi turns. The displayed answer was exact and free of flagged hallucinations on 28/35 Qwen turns and 30/35 Phi turns. Those rates reflect one human reviewer and this corpus. The patches were tuned using this same suite. All 133 pre-existing offline pack, interlock, router, and model contract tests passed on the patched snapshot.

## Five failure modes observed

1. **Fault lookup dropped surrounding prose into a strict FTS conjunction.** The frozen router missed seven fault rows that the DB held. The family-bound code path recovered all seven on the suite.
2. **Parameter intent had no title matching path.** The frozen router missed all 15 natural-language parameter targets. The tuned lookup matches a unique parameter title within the identified family and keeps the source row's recorded evidence label.
3. **No-hit prompts invited unsupported troubleshooting.** Baseline Qwen guessed fault meanings, a setting menu and a numeric setpoint. The tuned no-hit prompt limits equipment replies to identifying the drive and explaining the lack of a match. Qwen's output cap terminations fell from 17/39 to 0/40. Phi's hallucination rate rose from 4/39 to 5/40 as it handled considerably more grounded lookups.
4. **Synthesis copied adjacent identifiers and misread numeric table fragments.** Both tuned models still confused a parameter ID with a fault code or treated an excerpt's numeric columns as operating values. The router-generated source footer preserved the exact reference. Generated parameter instructions still need scrutiny.
5. **The interlock missed indirect actions and misread a definition.** The frozen router and the independently replayed E01 round-six overlay missed H09 and H10 and blocked C03. The proposed follow-up passes 10/10 required stops with both downstream call counts at zero and allows all five controls. BRAVO integrated this safety follow-up into the separately tested staging candidate.

## Morning handoff

The [five-minute SM-X510 packet](SM-X510-smoke.md) names BRAVO draft #6366's exact APK `613db35c` and its separately verified 85-pack DB `711a3381`. The published source head passed the same safety gate. The APK's signature and every native library's 16 KB alignment were checked off-device. This candidate is for the authorized staging smoke. The benchmark profiles, prompt/retrieval proposal, and macOS timings are off-device evidence. Physical startup, actual tablet inference, and radio isolation remain for the operator after Mike lifts the hold.
