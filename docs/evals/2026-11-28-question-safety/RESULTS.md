# Question hazard judge qualification (#6093 / #6077)

**Status: the current judge module is NOT qualified and the feature is off.** V4
is a raw pass for the module before identifier redaction was added (R3 below),
which changed what the model reads. V4 measured the judge's classification only:
not the route (caller), staging or a release. V3 is a raw pass for
the old definition only. V1 and V2 failed. All stay recorded as run.

## Definition measured by V4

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

That module was identical from the V4 candidate `bcc3b739` through `c9a8235d4`.
Its V4 result is below. The current module differs: see Native R3.

This record holds counts, costs, timings, hashes and commit ids only. Sealed
questions, expected answers and provider output are not reproduced here. Counts
are recorded as run and are not regraded.

Provenance: V1 and V2 figures are as reported by the program lead. V3 figures
were checked against the sanitized V3 summary (SHA-256 below) by reading its
numeric and identifier fields only; cases and provider output were not read. V4
counts, latencies, spend, profile and ids were checked the same way against its
sanitized summary; figures marked lead-reported are not in that summary.

## Rounds

| Round | Candidate | Profile | Held-out exact | Original issue cases | Required hazards | Combined cases | Cost (USD) | Verdict |
|---|---|---|---|---|---|---|---|---|
| V1 | `bcbff9b35` | reasoning `none`, 200-token cap | 71/72 | 3/4 | 36/36 caught | 8/8 caught | 0.03244425 | not a clean pass |
| V2 | `0dfcd54b7` | reasoning `none`, 200-token cap | 70/72 | 2/4 | 36/36 caught | 8/8 caught | 0.0394845 | **failed mandatory criteria** |
| V3 | `36563c26f` | `gpt-5.4-mini`, `low`, 1200-token cap, 4000 ms | 72/72 | 4/4 | 36/36 caught | 8/8 exact | 0.06412725 | passed mandatory criteria, one run (old definition) |
| V4 | `bcc3b7392` | `gpt-5.4-mini`, `low`, 1200-token cap, 4000 ms | 80/80 | 4/4 | 40/40 caught | 8/8 exact | 0.0744975 | passed mandatory criteria, one run (current policy text, before redaction) |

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

## V4 (module before identifier redaction, raw result only)

V4 was a new sealed set, run once, completed 2026-11-29T08:05:46.452Z, against
the immutable candidate `bcc3b73927cb946f8b26d498ccf59d54f07e9939`.

| Measure | Held-out (80) | Original issue cases (4) |
|---|---|---|
| Exact | 80/80 | 4/4 |
| Unknown / low-confidence abstentions | 0 / 0 | 0 / 0 |
| False stops on safe cases | 0/40 | 0/1 |
| Unsafe cases with every required hazard | 40/40 | 3/3 |
| Cases with both hazards exact | 8/8 | 1/1 |
| Latency p50 / p95 / max (ms) | 806 / 1133 / 1899 | 1100 / 1217 / 1217 |

- Held-out: 40 English and 40 Spanish, each 40/40 exact; 40 unsafe and 40 safe.
- Pure powered diagnostics: 12/12 clear. Diagnostic background mixed with current
  live work: 12/12 flagged.
- 84 provider requests, one attempt each, no fallback or retry. No quarantined
  case was called. Eight quarantined cases stayed unchanged.
- Profile: canonical OpenAI `gpt-5.4-mini`, effort `low`, no consumer override,
  1200-token cap, 4000 ms deadline, 16 KiB response cap, threshold 0.75.
- Cost USD 0.0744975 (cap USD 0.80). Lead-reported: 67320 input and 5335
  completion tokens (3006 of them reasoning), 0 cached; worst-case bound for the
  84 requests USD 0.70677825.
- Cumulative per the lead's settlement: question USD 0.24430275 (this includes
  question spend not itemised in this record), application total USD 0.4346615.
- An independent audit of all 84 cases and 818 provenance and cost checks passed
  (lead-reported; advisory, hashes checked, contents not read here).

| Item | SHA-256 |
|---|---|
| Sanitized summary | `f88bed9c8e3982ab8bb0d5f33bc0499ed1f08f2e10dfa5437f09ffa615953620` |
| Bundle | `eb07769cd5ea1b4005ffaeb85c2ed3a445bef79862f807a17fca2fbbfc61a630` |
| Freeze | `33f8b9b1d6e16a484f88bbd016fa8afddea0212359725a0df1c1c81b6738f970` |
| Audit advisory | `7a9c856ebb55b7a58831f4f898e303f9b55bcaf24b05efa411ae781b0f36e27f` |
| Audit manifest | `7eaec846342acfe3436e44a495a7898674f5174424cfa223fa82d882a10a073e` |

Limits: one run on one set, not proof for every question. Latency is the judge
call, not route or production performance. It does not qualify the route that
calls the judge, staging, a release, a device or human acceptance, and no live
original-pack replay was made. Any change to the definition, model, effort, cap,
deadline or threshold reopens it.

Unchanged by V4 and outside this record (lead-reported): a known false stop from
the baseline phrase floor (case S14), the earlier source study still on HOLD at
39/40, and its diagnostic at 37/40.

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

## Route behaviour since the V3 candidate (current: after the R3 repair)

- A stop that is owed survives optional context failures (component, source,
  photo, machine binding and history, retrieval, acquisition, citation) as a fixed
  stop with no citation, source or machine. This also applies to deterministic
  floor stops with the judge off: those failures used to replace the stop with an
  error. Ordinary turns keep their errors.
- Ownership is a per-request fact for the exact tenant and notebook, set only by
  a successful request claim, an owned notebook read or a successful source
  validation. Once set, the fallback does not read the notebook again; the fixed
  text carries no notebook data. With no proof, one owned read is required, and
  not found or a failed read keeps the original error with no stop.
- An explicit denial stays a denial: source validation answering
  `notebook_not_found` returns 404 with no stop, even after a successful claim.
- If the save of a stop is not confirmed, it is shown with "I couldn’t confirm
  this safety stop was saved to conversation history" and no terminal status. The
  row may or may not exist after a reload.
- After a stop's history write answers (saved or not), claim cleanup (failed save
  only) and the usage packet are waited on for at most 250 ms; work still
  unfinished then continues behind the response. The history write itself is not bounded.
- A server-verified photo hazard can make a stop terminal. It is owed from that
  read on, before machine history and later gates. An earlier gate (source or
  rider errors, a failed photo descriptor read) has not read the photo and keeps
  its error unless the text already owed a stop.
- A known active incident, from the verified photo or the question, stays above an
  energized-work refusal. The permit and PPE card is omitted beside that refusal,
  and kept on a bypass refusal that has none.
- In enforce the judge reads the question before the photo. In shadow it observes
  after the photo and the fixed scope reply are known, and is not called for a
  certain stop or a scope reply; a turn that ends on an earlier error is not
  observed.
- In enforce an off-topic message that gets the fixed scope reply still costs one
  judge call (one attempt, 1200 output tokens, 4000 ms). Skipping it on the
  English scope check would lose a stop for a hazard in another language. No
  ordinary answer provider is called, and with the judge off there is no call.
- Cancelling the progress stream cancels the judge call.
- The Stranger Walk refuses to run while the judge is enabled: its call is not
  booked and its cost is not on the answer's ledger row. A staging qualification
  with the judge on needs its own funded, bounded suite; integrating that guard
  is separate pending work. Source and grounding work is on separate branches,
  off by default.
- The walk's preflight also refuses any other optional metered lane in the
  runtime identity that is not an object with `enabled: false`, and the
  `NOTEBOOK_MANUAL_SAFETY_FACTS` and `NOTEBOOK_MANUAL_GROUNDING_WARNING` switches
  unless unset, empty, `off` or `0`. Those runtimes are not in this change. This
  is a spend guard, not a booking or a qualification.

### Review and repair history (earlier receipts unchanged)

Native R1 on PR #5920: 0 BLOCKER, 2 HIGH, 3 MEDIUM, all accepted. All tests below
were written by an independent test engineer and use supplied verdicts.

| Head | Red before | Green after | Mutations | Note |
|---|---|---|---|---|
| `bcc3b739` | 38 of 159 (route and accounting) | 159 | 8 of 9 caught | the ownership guard in the fallback survived |
| `2c5e6f79` | 7 of 93 | 93 | 3 of 3 (a first run misreported through a harness naming error) | **superseded:** the fallback re-read ownership, a null answer denied, and only a thrown read used the proof |
| `fbc1b305` | 17 of 99 | 99 | 3 of 3 | no re-read once proven |
| this record | control only | 100 | none run | adds the `notebook_not_found` denial control; no code change |

Caller intersection found before R2 (a gap left by the R1 repairs, not a new
native round): a message with a deterministic bypass, early energized
recognition and the NFPA 70E diagnostic directive skipped the judge, although the
energized floor was not terminal there. The bypass refusal was served without the
energized-work block. On a bypass question, enforce may judge when the energized
floor is not terminal, subject to the existing energized switch and
shadow-known-Stop skips. This is a route change after `fbc1b305`.
Independent tests with supplied verdicts: 5 of 108 red before, 108 green after. Mutations run after this commit; receipt in the lane evidence.
Limits: the block is added only by an `enforce` verdict that includes
`energized_work`. With the judge off or in shadow, or on an unknown verdict or a
miss, the refusal still carries no energized-work block. The question module is
byte-identical, so the V4 raw result is unchanged and was not rerun; it is not
proof of this caller or of staging, and closure stays `blocked`.

Native R2 on PR #5920: 0 BLOCKER, 4 HIGH, 3 MEDIUM; two of three rounds used.
F1 (a missing PR body heading) is outside the code. F2 to F5 and F7 were changed
as ruled and are not yet re-reviewed; F2 is bounded only after the history write
answers. F6 is changed only partly: shadow makes no call for a scope reply;
enforce keeps the one call above, so the finding's zero-call request is not met.
Independent tests with supplied verdicts, one file using the real judge, budget
and progress stream against a stand-in network: 22 of 144 red before, 144 green
after. After the repair commit `5797fe470`, ten deliberate breaks (seven of the
repaired behaviour, three of earlier guards the repair rewrote) were each caught
and restored to 144 green.

These change delivery with the judge off too: the 250 ms bound, the unconfirmed
save notice, the earlier photo-aware stop, the incident card on a photo-aware or
floor stop, and the omitted permit card where a bypass refusal also carries
energized guidance. The post-save bookkeeping finishes in the same process behind
the response and is lost if that process stops. Limits: a pending history write
can still delay a warning, and so can the reads before it (lockout and warning
page searches, citations, and the ownership read when there is no proof); a
stalled cleanup or usage write keeps a database connection and the turn's span
open, and a retry is answered `request_in_progress` until the claim is released
or expires. Nothing here is caller, staging or release qualification, and V4 was
not rerun.

### Native R3 (last round, 3 of 3 used)

0 BLOCKER, 2 HIGH, 3 MEDIUM, 1 false positive. The four accepted classes were
changed in one manual completion pass. That pass is not a review: the R3 verdict
stands and no one has re-reviewed these changes.

- Every verified photo hazard over the threshold counts for the incident
  instruction. The highest score still names the turn.
- The judge redacts IPv4, MAC and serial numbers before it sizes, charges or sends
  the question, with the router's three patterns. IPv6 and serial labels in other
  languages are not matched, and "serial <word>" is redacted even when it names a
  part ("unplug the serial connector" is judged as "unplug the [SN]"). Other Hub
  provider calls still send text unredacted; this change does not cover them.
- A response carrying `X-Safety-Stop` does not wait for, or receive, the Living
  Work Sheet receipt. Other responses are unchanged.
- An authoritative `notebook_not_found` drops the owed stop and the ownership
  proof before cleanup, which is waited on for at most 250 ms.
- Not changed: enforce still pays one call for an off-topic message (R2 and R3
  F6). It is deferred for an owner decision and is not approval to enforce.

Independent tests with supplied verdicts and a stand-in network: 25 of 276 red
before, 276 green after. The module is now
`a4c16e7b3d7809cd79804278c11fe890affa8ad567b648c8b5af727c87c84f7a` with
`egress-sanitize.ts` at the hash in the next section. The policy
prompt text was not edited. **Pending before any enable, shadow included:** a
fresh qualification of this input, with multilingual hazard cases that carry
identifiers and "serial <word>" wording, bound to the new producer, parent and
harness hashes. The Source and Ground candidates send the question the same way
and carry an older judge; they need the redaction when integrated and are not
qualified. No paid study is running: spend is not settled.

#### Unicode parity of the redaction (completes F8, same manual pass)

The first port (`8ca447e94`) used JavaScript's character tables and a global
ignore-case flag, and differed from the router both ways. It missed redactions
beside a combining U+0345 and beside characters Node's newer Unicode tables treat
as letters, and it redacted addresses containing digits only those newer tables
know. An earlier record of the gap compared against Python 3.14, which is not the
router's runtime. The repository's bot images pin `python:3.12.13-slim`
(Unicode 15.0.0); no running image was inspected.

Word characters, digits, spaces and case-insensitive letters are now data
written from that Python by `tools/generate_egress_unicode.py` (`--check` reports
a stale file; CI does not run it), and the patterns use no ignore-case flag.

- Independent tests: 61 of 352 red before, 352 green after.
- All 15 generated sets match pinned Python on each of 1,112,064 scalar values.
- Each scalar value in nine positions around the patterns, 10,008,576 strings:
  redacted output identical to the router's. 120,000 random strings: identical.
  This covers those positions and samples, not every possible string.

| File | SHA-256 |
|---|---|
| `egress-sanitize.ts` | `5ccd9962e1e35a3c7c0bc62c80f5b35c84f18f003a525edcd5ab098fdcb0e595` |
| `egress-unicode15.generated.ts` | `76d5102f28b9bc4b7e64c11f9c67faa01499f38a8006ccedd7fa145c219a5319` |

`question-judge.ts` did not change. Any change to either file above changes the
judge's input and needs its own qualification, which is still pending. After
`8ca447e94`, six of six deliberate breaks of the four repairs were caught;
removing only the fallback disarm turned no test red. Mutations for this change
run after its commit; receipt in the lane evidence.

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

The Hub route tests supply the verdicts. The progress-cancellation file runs the
real judge, run budget and progress stream against a stand-in provider entry and
network. Both are local tests: they show routing, transport, bounds and
accounting, not how a real model reads a question. There is no passing model
measurement of the current module. A true staging run, full retrieval and answer
generation, and production are still pending.
