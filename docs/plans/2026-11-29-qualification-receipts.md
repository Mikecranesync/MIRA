# Qualification and receipts

Status: PROPOSED addition to [#6114](https://github.com/Mikecranesync/MIRA/pull/6114).
Owner: Mike; documentation author: BRAVO Codex. Assignment and outcomes stay in
[#5232](https://github.com/Mikecranesync/MIRA/issues/5232). The private pilot ledger
stays with its CHARLIE owner; ask that owner for acceptance evidence.

The goal is more verified product outcomes per agent hour. Reuse
[DELIVERY](../../DELIVERY.md)'s ownership, two-hour heartbeat, stop conditions,
24-hour stale-claim rule and discover → recover → reuse → integrate → repair →
verify → independently review → reassign loop. This adds qualification and receipts,
not application code, a new queue, a registry or new parser labels.

## A. Outcome classes and existing labels

| Class | Evidence label | State | Rule |
|---|---|---|---|
| PASS | VERIFIED | unchanged | Receipt required; name the verified scope. |
| DIFF_REGRESSION | VERIFIED | unchanged; FAIL verdict | The owner fixes the regression and keeps the work. |
| PREEXISTING_FAILURE | VERIFIED | unchanged | Cite the same failure on the full base SHA, same host, command and environment variables. Mike still decides whether it blocks, under DELIVERY's existing rule. |
| ENVIRONMENT_BLOCKED | NOT TESTED | BLOCKED | Give the exact error line, what would unblock it and the owner. |
| FLAKY | VERIFIED | unchanged | At least three reruns on the same SHA, showing both outcomes; retain every result and receipt. |
| UNVERIFIED | REPORTED or NOT TESTED | unchanged | Name what was not run or cannot be substantiated. |

Classes are prose after the evidence label, for example:

```text
Evidence: NOT TESTED — ENVIRONMENT_BLOCKED: SecurityFatalError
State: BLOCKED
Stage: local
```

Keep the existing [report parser](../../tools/mission-control/reports.py)'s enums:
evidence VERIFIED / REPORTED / NOT TESTED; state ACTIVE / BLOCKED / HANDOFF /
COMPLETE; stage local / review/CI / staging / device / human / production. PASS,
FAIL and the classes above are verdicts or explanatory prose, never new enum values.
A VERIFIED failure means the failure was observed, not that the gate passed.

**ENVIRONMENT_BLOCKED and FLAKY never satisfy a gate. They let the worker move on
to already-authorized work; they never let the change through.**

The [evidence lifecycle](../../tools/mission-control/lifecycle.py) still separates
IMPLEMENTED → TESTED → REVIEWED → DEPLOYED → FIELD-VERIFIED. A local pass cannot
establish review, deployment, device or human acceptance.

## B. Compare baseline and candidate

Put the candidate's full SHA first in the report, then label the base separately.
Run the full base SHA in a detached worktree, then the candidate, on the **same
host, command and environment variables**. Pin relevant dependency versions and
configuration; keep secret values in Doppler, not in receipts. Save each run's log
inside its own worktree and link the two receipts from the candidate report.

Follow [ship-pr §2 and §4](../../.claude/skills/ship-pr/SKILL.md) for regression,
preexisting-failure and CI triage. Use
[pr-merge-blocker](../../tools/pr-merge-blocker.sh) and its
[existing implementation](../../tools/pr_merge_blocker.py) to name one actionable
blocker; use the installed `ci-wait.sh` in the user's Claude `ci-fix` skill to wait
for terminal CI honestly. These are existing tools, not a request for a new comparer.
The installed helper is machine-local, not a repository dependency; if absent,
report the missing tool rather than inventing a successful wait.

An environment signature on both revisions remains ENVIRONMENT_BLOCKED; it is not
a tested-product pass. Different-SHA or different-host outcomes do not prove flakiness.
Reuse the [consistency pattern](../../tests/regime1_telethon/campaign/consistency.py):
STABLE_PASS / STABLE_FAIL / FLAKY describe repeated observations. FLAKY here requires
N ≥ 3 same-SHA reruns with mixed outcomes. Neither a label nor Mike's decision about
a preexisting failure silently overrides another gate.

## C. Receipt, within the existing report

Extend the existing [#5314 Item/Receipt proposal](https://github.com/Mikecranesync/MIRA/pull/5314#issuecomment-6839435783),
not a second report template. `Item:` names the existing issue/PR. `Receipt:` holds
the exact command and may also link the backing record; the remaining lines describe
that run. Every pass or fail claim carries:

```text
Receipt: <command>
Host: <BRAVO|CHARLIE|ALPHA>  Worktree: <absolute path>
SHA: <full 40-hex>  Time: <UTC, to the second>  Exit: <code>
Tree: clean | DIRTY — <files>
Log: <path inside this worktree>  Count: <tests passed/failed/skipped>
Retained: <reviewer-accessible URL>  sha256: <digest of the retained copy>
Not verified: <list, or none>
```

- A claim citing a log outside its own worktree is **invalid**. Resolve symlinks
  before checking containment; a worktree-local link to a shared log is still outside.
  Keep the log, command exit status, counts and exact revision together.
- **The tree must be the commit.** Immediately before the run,
  `git status --porcelain --untracked-files=all` must print nothing; record
  `Tree: clean` and keep that (empty) output with the receipt. Write the log to a
  uniquely named path inside this worktree (for example `evidence/<ticket>-<UTC time>.log`).
  Do **not** add a directory exclusion for it: `.git/info/exclude` is shared by every
  linked worktree of the checkout, so an `evidence/` entry would hide a sibling
  worktree's untracked files from its own clean-tree check. After the run, repeat the
  status check; the only permitted difference is that one log path.
- **Inputs must be the commit too.** A test that reads an ignored fixture or local
  data file (not installed dependencies) can pass here and fail on any other checkout
  of the same SHA. Such a run is provisional: `REPORTED — UNVERIFIED: local input`,
  and the file is named under `Not verified`. An exact-SHA PASS needs a clean rerun
  whose inputs are committed, or pinned (name and sha256) and retained where the
  reviewer can read them. A run with any tracked change or untracked input records
  `Tree: DIRTY — <files>` and is provisional: `REPORTED — UNVERIFIED: dirty tree`,
  never an exact-SHA PASS. Commit, then rerun from a clean checkout of that commit
  before handoff or gate use.
- **Capture is not retention.** The worktree log proves capture; it does not survive
  teardown. Before removing the worktree, and before a receipt is used at a handoff
  or gate, preserve a copy the reviewer can read: a `<details>` block in a comment on
  the implementation PR or issue (the report parser never reads `<details>`), or a CI
  artifact of the same SHA. The copy must stay readable through the whole review and
  gate window, not just until capture. A CI artifact whose retention is shorter than
  that window (smoke-test failure evidence expires after three days) is not enough on
  its own: also keep a durable copy such as the PR comment. Redact secrets and tenant data, and say so if you did; a
  long log may keep the summary and every failure, marked as trimmed. Put the URL and
  the sha256 of the retained copy on `Retained:`, next to the original Host,
  Worktree, SHA and Time, so any reader can recompute the match. A receipt whose only
  log is a removed or private path stays REPORTED at handoff.
- Start the block with `Goal / slice:` and the candidate SHA: the existing parser
  selects the **first 40-character SHA** in the block, even inside a link, and treats
  **every `#n`** as a release candidate. Write `#n` only for the candidate; cite other
  PRs and issues by URL or inside `<details>` (DELIVERY's parser constraints). Place
  every `<details>` block on its own line **after** all report and receipt fields:
  the parser drops everything after the first one.
  Baseline receipts identify their own worktree and base SHA later. Do not copy a
  prior receipt onto a new head. Avoid pipelines that replace the command's exit code with `tail`'s.
- Fill the existing DELIVERY report, choosing one lane marker and strict enum
  value per field; append these receipt lines to that same block. Use
  `Evidence: VERIFIED — DIFF_REGRESSION; FAIL: <scope>` for an observed regression.
  The parser accepts the prose but does not validate receipt completeness or logs.
- Message delivery and ownership are checked read-only. Delivery requires a visible
  receiver reply or ACK on claude-peers or GitHub; otherwise mark it UNPUBLISHED,
  even when sending or queueing succeeded. Ownership is the claim record plus a
  moving branch, not a stale peer badge. Never ping someone twice to confirm.

## D. Qualification checklist: defect class first

Use the short linked checklist in the
[defect-workflow skill](../../.claude/skills/defect-workflow/SKILL.md).

1. **Preflight.** Run [CodeGraph preflight](../../tools/codegraph-preflight.sh) for
   non-documentation coding and the [lifecycle guard](../../tools/ui_surface_lifecycle_guard.py)
   for guarded paths, with the trusted-base [registry](../architecture/convergence/REGISTRY.yaml)
   and exact PR body. Record an explicit N/A where appropriate.
2. **List defect classes before coding.** Include sibling paths, failure/error
   paths, short/empty input, timing margins, ID formats, tenant scope and
   Python/TypeScript parity. State the relevant cases and justified exclusions.
3. **Red.** Reproduce the real regression with a failing test and record
   passed/failed/skipped counts. Collection errors, skips or deselection are not red proof.
4. **Green.** Run the regression and preservation controls after the fix; record counts.
5. **Mutation proof.** Follow [prove-the-test-fails](../../.claude/rules/prove-the-test-fails.md):
   commit before mutating, break the named behavior, capture the named test's red
   counts, restore and capture green. Rerun the proof if a refactor moved the mutated lines.
6. **Sibling sweep.** Grep for the same defect class elsewhere. List the searched
   paths, matches and dispositions, including relevant failure paths and language parity.
7. **Pre-handoff review.** Use a read-only subagent, briefed as the root reviewer
   with the full goal, defect classes, sibling findings and evidence. It must inspect
   the complete claimed outcome, not just repeat the author's passing checks.

This is doctrine, not a hook. It **adds to**, and never replaces, the independent
review lane and its three-round cap in the
[multi-session protocol](../../.claude/rules/multi-session-protocol.md) and
[adversarial-review workflow](../adversarial-review-workflow.md). Independent review
must come from a different session and bind the exact head and body, using the
[trusted-base launcher](../../scripts/adversarial-review-trusted.sh). An author
cannot independently approve their own change. A pre-handoff subagent is not that
independent approval and grants no paid-round, merge or deploy authority.

## E. Blocks and finishing

**Blocked:**

1. Report it once, with the receipt, exact blocker, unblocking action and owner.
2. Afterward edit only the **same owner comment**, and only when something changes.
   No repeated hold messages and no unchanged heartbeat comments while stopped.
3. Move to other work only under an existing authorization: a claim, assigned
   issue or standing instruction. A blocked change retains its red gate and owner.
4. Otherwise stop and send one message to the coordinator naming the highest-value
   unclaimed item in #5232. Mark delivery UNPUBLISHED until a receiver ACK is visible.

**Finished:**

1. Close the claim as COMPLETE for the **proven slice only**; preserve unverified
   product, runtime and acceptance scope.
2. Retain each receipt's log as in §C. Before removing the worktree or closing the
   claim, open the retained URL from outside the worktree and recompute its sha256
   against `Retained:`. Only then remove the worktree under the
   [teardown rule](../../.claude/rules/subagent-worktree-isolation.md); never the reverse.
3. Update the lane's existing owner-managed `[DELIVERY-UPDATE]` and #5232's existing
   combined summary, then post SESSION CLOSEOUT using
   [multi-session protocol §9](../../.claude/rules/multi-session-protocol.md#9-session-closeout-required-for-substantial-work)
   and the existing [ORCHESTRATOR HANDOFF](https://github.com/Mikecranesync/MIRA/blob/daea12d5989015747a47b14595e8433c33e982d5/docs/ORCHESTRATOR.md).
   A specialist sends the material update to the designated lane/summary owners;
   it does not overwrite another active owner's comment. Until acknowledged and
   incorporated, that reconciliation stays pending rather than being reported done.
4. Take the next already-authorized item, or stop and send the one coordinator
   message above. This follows multi-session protocol §8, bounded continuation.

## F. Four walkthroughs of past incidents — not proofs

These illustrate reporting for the incidents in the build brief. **Every SHA, time,
command, path, exit code and count below is illustrative, not an executed receipt
or a claim about an incident's historical test count.** The repeated `1111…` SHA
stands for the candidate; replace every field with measured values for real work.
The log paths describe example outputs, not repository source files.

### 1. Send/Stop: the 400 ms guard misses a 450 ms tap

```text
Evidence: VERIFIED — DIFF_REGRESSION; FAIL: second tap at 450 ms cancels the answer
State: ACTIVE
Stage: local
Receipt: npm --prefix mira-hub test -- src/factorylm-ui/hub-host-busy-operation-5923.test.ts
Host: BRAVO  Worktree: /worktrees/send-stop
SHA: 1111111111111111111111111111111111111111  Time: 2026-11-29T00:00:01Z  Exit: 1
Tree: clean
Log: /worktrees/send-stop/evidence/450ms.log  Count: 7 passed/1 failed/0 skipped
Not verified: CI, staging, device, human acceptance
```

The owner retains the work, lists timing-margin and sibling Send/Home/Stop paths
before coding, and fixes the class. A green 400 ms test alone cannot close it.

### 2. #4681: an existing build-environment failure

```text
Evidence: NOT TESTED — ENVIRONMENT_BLOCKED: SecurityFatalError
State: BLOCKED
Stage: local
Receipt: npm --prefix mira-hub run build
Host: BRAVO  Worktree: /worktrees/4681
SHA: 1111111111111111111111111111111111111111  Time: 2026-11-29T00:00:02Z  Exit: 1
Tree: clean
Log: /worktrees/4681/evidence/build.log  Count: 0 passed/0 failed/0 skipped; build aborted
Not verified: successful build, CI, staging, device
```

The same signature on the base does not prove product behavior. Report once:
unblock by repairing the build environment, owner F4 in #6185 (unassigned — needs
Mike until assigned). The gate stays red. Edit the same owner comment only on
change, and move only to already-authorized work. Never turn SecurityFatalError
into `exit 0`.

### 3. A build log from another worktree

```text
Evidence: REPORTED — UNVERIFIED: prior PASS retracted; log belongs to another worktree
State: ACTIVE
Stage: local
Receipt: npm --prefix mira-hub run build (RETRACTED receipt; not proof)
Host: BRAVO  Worktree: /worktrees/candidate-a
SHA: 1111111111111111111111111111111111111111  Time: 2026-11-29T00:00:03Z  Exit: 0
Log: /worktrees/candidate-b/evidence/build.log  Count: unknown; prior result invalid
Not verified: candidate-a build and all later stages
```

The mismatched log invalidates the earlier receipt regardless of its green text.
Retract the status as REPORTED; a rerun needs its own log and measured exit code.

### 4. An agent finishes its documentation slice

```text
Evidence: VERIFIED — PASS: documentation whitespace check only
State: COMPLETE
Stage: local
Receipt: git diff --check
Host: BRAVO  Worktree: /worktrees/docs
SHA: 1111111111111111111111111111111111111111  Time: 2026-11-29T00:00:04Z  Exit: 0
Tree: clean
Log: /worktrees/docs/evidence/diff-check.log  Count: 0 passed/0 failed/0 skipped; 1 documentation check passed
Retained: <PR comment URL>  sha256: 2222222222222222222222222222222222222222222222222222222222222222
Not verified: independent review, hosted CI, merge, adoption
```

COMPLETE is appropriate only after **all** acceptance for the owned documentation
slice is proven; this one whitespace receipt alone is insufficient. Close that
claim, reconcile the existing lane report and #5232 summary, post SESSION CLOSEOUT,
then take the next authorized item or stop. Request a different-session exact-SHA/body
review; never count the author's own validation as independent review.

## G. Metrics and decisions

The [baseline posted on #5232](https://github.com/Mikecranesync/MIRA/issues/5232#issuecomment-7255923133)
records the sample, comment IDs and method: median one consumed round across the
last ten converged PRs; 0/20 sampled claim comments with a full receipt; zero explicit
retractions in 16 retained public weekly records; zero repeated public holds in one
observed blocked session. The last two are public-record observations with private
and unretained history unobserved, not fleet-wide zero-event claims.

Post the baseline in #5232 now, then edit the same metric comment **14 days after
merge**, retaining the baseline and a dated comparison. Use the actual merge time;
an unmerged draft has no follow-up due date yet. This creates no new scheduler or
registry. The coordinator owns the reminder and follow-up; record its ACK or leave
ownership pending. Keep the sampling rule and denominator stable:

- Median review rounds to convergence, from the last ten converged PRs. Use the
  existing durable review ledger; distinguish consumed rounds from iteration labels
  and record the convergence comment for each PR.
- Retracted status reports per week: count explicit retractions in the named
  observation window and sources, not inferred mistakes. GitHub edits without
  retained history and private/peer-only messages are visibility gaps, not zero events.
- Repeated hold messages per blocked session: define the observed session cohort,
  count unchanged hold messages after its initial block report, and expose missing
  conversation history. Do not extrapolate a public-comment sample to all sessions.
- Share of pass/fail claims with a full receipt, from a fixed sample of 20 comments.
  List comment IDs, selection order, every required field and worktree-local log
  attribution; report both numerator and denominator. A link or test count alone
  is not a full receipt. Receipt presence does not prove the linked log was checked.

Hook follow-ups are recorded separately in [#6185](https://github.com/Mikecranesync/MIRA/issues/6185#issuecomment-7255923401),
each marked unassigned — needs Mike:
F1 per-worktree logs; F2 guard receipts; F3 environment signatures that **still block**;
F4 repair the actual build environment; F5 rm-guard fail-closed behavior; F6 a
human-decided shared-checkout refresh preserving WIP. Every implementation needs
red mutation proof under the existing doctrine. This PR edits no hook.

Open decisions for Mike:

- Where do [#5138](https://github.com/Mikecranesync/MIRA/issues/5138)'s open children
  live now? #5138 is CLOSED (2026-11-18), so do not anchor new work to it; #5379 is
  an example child to reconcile through the coordinator.
- F3: is a human-set, per-SHA override marker acceptable? No override is approved here.
- F6: whether/how to refresh the shared BRAVO main checkout, preserving its dirty
  WIP and local-only commit. Never reset it automatically.
