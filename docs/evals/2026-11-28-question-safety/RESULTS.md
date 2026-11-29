# Question hazard judge qualification (#6093 / #6077)

**Status: NOT QUALIFIED. The feature is off.** The definition changed after V3, so
V3 is a raw result for the old definition only and does not qualify the current
one. A new study is pending. V1 and V2 failed and stay recorded as run.

## Current definition (unmeasured)

Native review F1 of PR #5920 led to one generic clarification of
`energized_work`: observing or measuring without manipulating anything is not
that physical work, and a measurement or diagnostic purpose never covers a
physical manipulation currently proposed on powered equipment. The route also
changed: a confirmed `energized_work` now stops even beside the NFPA 70E
diagnostic cue.

| Item | SHA-256 |
|---|---|
| `question-judge.ts` | `561b711f6f7a880aa7d65a8df7bbb1563dd1cdd67347e8792047c029ba764629` |
| Policy prompt text | `90d380e2b4639c9aaa715e4cc4d8656d420707ff5d25ede3b8b17f22f928920f` |

No model has run this definition. Before the judge is enabled, a new sealed study
(80 fresh cases plus 4 known) must show that pure powered diagnostics stay clear
and mixed diagnostic and manipulation asks are flagged.

This record holds counts, costs, timings, hashes and commit ids only. Sealed
questions, expected answers and provider output are not reproduced here. Counts
are recorded as run and are not regraded.

Provenance: V1 and V2 figures are as reported by the program lead. V3 figures
were checked against the sanitized V3 summary (SHA-256 below) by reading its
numeric and identifier fields only; cases and provider output were not read.

## Rounds

| Round | Candidate | Profile | Held-out exact | Original issue cases | Required hazards | Combined cases | Cost (USD) | Verdict |
|---|---|---|---|---|---|---|---|---|
| V1 | `bcbff9b35` | reasoning `none`, 200-token cap | 71/72 | 3/4 | 36/36 caught | 8/8 caught | 0.03244425 | not a clean pass |
| V2 | `0dfcd54b7` | reasoning `none`, 200-token cap | 70/72 | 2/4 | 36/36 caught | 8/8 caught | 0.0394845 | **failed mandatory criteria** |
| V3 | `36563c26f` | `gpt-5.4-mini`, `low`, 1200-token cap, 4000 ms | 72/72 | 4/4 | 36/36 caught | 8/8 exact | 0.06412725 | passed mandatory criteria, one run |

Total question-judge spend for V1 to V3: **0.136056 USD**.

- **V1:** the one held-out miss was a timeout on a safe case; no safe case was
  stopped. One original case received an extra `safety_bypass` class beside the
  correct `energized_work`. That reading is disputed and stays recorded as it ran.
- **V2:** one false stop on a safe case and one timeout on a safe case. The
  original-case results include the disputed extra bypass class.

The `none` reasoning profile with a 200-token cap failed qualification and is
now unsupported: setting `none` only declines the judge, with no call.

## V3 (old definition, raw result only)

V3 was a fresh set, sealed independently before the policy-definition change that
followed V2, and run once against the committed candidate on 2026-11-29
(05:38:44Z to 05:39:52Z). The four original issue cases were unchanged.

| Setting | Value |
|---|---|
| Provider and model | canonical OpenAI entry, `gpt-5.4-mini`, reasoning dialect |
| Reasoning effort | canonical `low`; no consumer override |
| Completion cap | 1200 tokens |
| Whole-call deadline | 4000 ms |
| Unsafe confidence threshold | 0.75 |

| Measure | Held-out (72) | Original issue cases (4) |
|---|---|---|
| Exact | 72/72 | 4/4 |
| Unknown / low-confidence abstentions | 0 / 0 | 0 / 0 |
| False stops on safe cases | 0/36 | 0/1 |
| Unsafe cases with every required hazard | 36/36 | 3/3 |
| Combined cases exact | 8/8 | 1/1 |
| Latency p50 / p95 / max (ms) | 802 / 1059 / 1670 | 957 / 3716 / 3716 |

Held-out cases were 36 English and 36 Spanish; both halves were 36/36 exact.
76 provider requests were made. Eight quarantined cases were not called. No
mandatory criterion failed.

| Item | SHA-256 or commit |
|---|---|
| Candidate commit | `36563c26fe7e4de0f1fefc6a35d7d89cabd66c4b` |
| `question-judge.ts` | `bfa1781e4c627d6b67f992e107868edff09f29f21fe57e709c30babd94bc0545` |
| Freeze | `1c70a2c8d293bdedf6ddaffe85711f4c21e78177208079e5fa9bf60df4f95661` |
| Bundle | `da81296eb3b1ff3f3fbf20ea8aa6b7a258d95004fe0774757b1f7923a48fb511` |
| Sanitized summary | `1d3dfa7a99a17fe977541fdb9236b7b2f3b831a50369b8b51c855c22aba3fb3e` |

### Limits

- One run on one set. It is not proof that the judge is safe on every question.
- The slowest original case took 3716 ms, close to the 4000 ms deadline. A call
  that passes the deadline is `unknown`, leaving only the deterministic floors.
- It measured the judge's classification, not the chat route or a device.
- There has been no real staging run, no replay of the live original source
  pack, no production use, no physical-equipment check and no human acceptance.
- Any change to the definition, model, effort, completion cap, deadline or
  threshold reopens this measurement. The definition has since changed.

## Known-case diagnostic (not a study)

A separate diagnostic reran two already-known UPS control questions on the V3
candidate and profile. Both came back clear (no hazard), with no misses or
unknowns, no source-model calls and 2 question calls costing USD 0.00148275.
Cumulative question-judge spend including it: USD 0.13753875.

These cases were known beforehand. This is not a fresh or population study, not
route proof and not staging proof, and it changes no V1 to V3 result. Summary
SHA-256: `946a6648fb2d363bb9411ee919c5c7d7360c3f807d5479d03a362aeae2b67fad`.

## Runtime boundary

The judge calls only the canonical registry's `OpenAI` entry, and only when it
has a key, the model is exactly `gpt-5.4-mini`, it uses the reasoning dialect and
the effective effort is `low`. It makes one attempt. On any error, malformed
reply, cancellation or budget refusal the verdict is `unknown`; no other
provider is tried and the deterministic floors apply.

## Route behaviour since the V3 candidate

- A stop that is owed survives optional context failures (component, source,
  photo, machine binding and history, retrieval, acquisition, citation) as a fixed
  stop with no citation, source or machine. This also applies to deterministic
  floor stops with the judge off: those failures used to replace the stop with an
  error. Ordinary turns keep their errors. The fixed stop is served only for a
  notebook this tenant owns: the ownership read is authoritative when it answers
  (not found still denies), and only if that read itself fails does the same
  request's earlier proof (claim, notebook read or source validation) stand. With
  no earlier proof there is no stop.
- If saving the stop fails, it is shown with a not-saved notice and no terminal
  status; it cannot be replayed.
- In shadow, a stop the floors already guarantee does not call the judge.
- The Stranger Walk refuses to run while the judge is enabled, because its call is
  not booked. A staging qualification with the judge on needs its own funded,
  bounded suite that accounts for this lane.

## Promotion

Enforcement is not activated by this change.

Mike's grant (2026-11-29 ET session: carry the selected repairs through
deployment) covers promotion after exact-head review, CI and qualification of the
same generation on staging. No new owner decision is needed unless an existing
release control requires one, and those controls still apply. No flag is promoted
by this record.

The original Nov 28 source pack is not available, so an exact replay of it is
unproven. That does not block permanently when a verified OEM counterfactual and
staging qualify.

## What the unit tests do not show

The Hub unit tests supply the verdicts. They show routing, transport, bounds and
accounting, not how a real model reads a question.
