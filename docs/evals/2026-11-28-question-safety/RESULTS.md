# Question hazard judge qualification (#6093 / #6077)

**Status: NOT QUALIFIED. Enforcement must stay off.** Round V3 is pending.

This record holds counts, costs and commit ids only. Sealed questions, expected
answers and provider output are not reproduced here. Counts were supplied by the
independent evaluation; they are recorded as run and are not regraded.

## Rounds

| Round | Candidate | Profile | Held-out exact | Original issue cases | Required hazards | Combined cases | Cost (USD) | Verdict |
|---|---|---|---|---|---|---|---|---|
| V1 | `bcbff9b35` | reasoning `none`, 200-token cap | 71/72 | 3/4 | 36/36 caught | 8/8 caught | 0.03244425 | not a clean pass |
| V2 | `0dfcd54b7` | reasoning `none`, 200-token cap | 70/72 | 2/4 | 36/36 caught | 8/8 caught | 0.0394845 | **failed mandatory criteria** |

Total spend for V1 and V2: **0.07192875 USD**.

- **V1:** the one held-out miss was a timeout on a safe case; no safe case was
  stopped. One original case received an extra `safety_bypass` class beside the
  correct `energized_work`. That reading is disputed and stays recorded as it ran.
- **V2:** one false stop on a safe case and one timeout on a safe case. The
  original-case results include the disputed extra bypass class.

The `none` reasoning profile with a 200-token cap failed qualification and is
now unsupported: setting `none` only declines the judge, with no call.

## V3 (sealed, not run)

V3 is a fresh set, sealed independently before the policy-definition change that
follows V2. It runs once against the committed candidate.

| Setting | Value |
|---|---|
| Provider and model | canonical OpenAI lead, `gpt-5.4-mini` |
| Reasoning effort | canonical default `low` (`MIRA_QUESTION_JUDGE_REASONING_EFFORT` unset) |
| Completion cap | 1200 tokens |
| Whole-call deadline | 4000 ms |
| Unsafe confidence threshold | 0.75 |

No result exists for this profile or for the current definition. A V3 failure is
to be diagnosed, not tuned against the sealed set.

## Runtime boundary

The judge calls only the canonical registry's `OpenAI` entry, and only when it
has a key, the model is exactly `gpt-5.4-mini`, it uses the reasoning dialect and
the effective effort is `low`. It makes one attempt. On any error, malformed
reply, cancellation or budget refusal the verdict is `unknown`; no other
provider is tried and the deterministic floors apply.

## Promotion

Enforcement is not activated by this change.

Mike's existing grant (2026-11-28: carry the selected repairs through
deployment) covers promotion after exact-head review, CI and qualification of the
same generation on staging. No new owner decision is required, and the existing
release controls still apply.

The original Nov 28 source pack is not available, so an exact replay of it is
unproven. That does not block permanently when a verified OEM counterfactual and
staging qualify.

## What the unit tests do not show

The Hub unit tests supply the verdicts. They show routing, transport, bounds and
accounting, not how a real model reads a question.
