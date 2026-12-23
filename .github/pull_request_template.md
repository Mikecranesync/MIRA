<!--
Spec: docs/specs/enforcement-layer-spec.md §4.5

Fill the fields below before requesting review. Reviewers should not approve
PRs with the Spec reference left blank — the field exists so future-you can
trace why this code looks the way it does.
-->

## Summary

<!-- What changed and why, in 1-3 bullets. Skip the "what files" — the diff shows that. -->

-

Risk: R_ — <one-line reason>

<!--
REQUIRED on every PR, including docs-only (SDLC v1 §2.2, docs/architecture/mira-sdlc-v1.md). Replace
`R_` with exactly one of R0 (inert docs), R1 (low-risk product), R2 (behavioral / retrieval / model /
data), R3 (safety / security / auth / tenant / migration / production-control / governance), and give
the one-line reason. A line left as `R_`, blank, or missing is NOT a valid declaration: the merger
treats it as a merge blocker (doctrine today — no check validates it yet; the lifecycle-guard rules
about blank/placeholder values below apply to THAT section, not to this line). Effective risk =
max(declared, trusted-path floor, reviewer findings); a declared class never lowers it; any reviewer
may raise it with a reason. R3 needs an exact-head Codex GREEN before merge.
-->

## Spec reference

`docs/specs/_____.md`

<!--
If this PR doesn't fit any existing spec:
  - Bug fix:           write `N/A — bug fix, see linked issue`
  - One-off ops:       write `N/A — ops`
  - Spec is in flight: write `docs/specs/_____.md (drafting in PR #___)`
Anything else: write a spec first, then come back.
-->

## Lifecycle guard rationale

<!--
OPTIONAL. Fill this in ONLY if this PR adds, modifies, deletes, or renames a
guarded legacy FactoryLM presentation path or a lifecycle-guard control-plane
file (docs/architecture/convergence/REGISTRY.yaml, the charter, the guard and
its tests, the Claude rule, the three UI workflow files, every GitHub Actions
workflow, `requirements/ui-lifecycle-guard.txt`, or this template) — see
docs/architecture/convergence/UNIFIED_UI_CUTOVER.md §3 and
.agents/rules/05-unified-ui-cutover.md. If none of the above apply,
leave this whole section out of the PR body (don't fill placeholder text into
it — the guard rejects blank/N/A/angle-bracket/HTML-comment values and fails
closed without a substantive value on all three lines below).

The sole authorization route is this substantive rationale plus the newest
well-formed owner-account User `[CODEX-ADVERSARIAL-REVIEW]` ledger record whose
`reviewed_sha` matches the current head, whose `reviewed_body_sha256` matches
SHA-256 of the current PR body, and whose `status: GREEN`. Load
`scripts/adversarial-review-trusted.sh` directly from the immutable captured
`origin/<base>` object; never execute review producers from the PR worktree.
Any push or body edit
invalidates the reviewed snapshot and requires a fresh review.

A change that introduces or expands frozen legacy presentation is a BLOCKER
and can never be GREEN. A guard/control-plane change is reviewable rather than
automatically blocking; it may be GREEN only when the fail-closed trusted-base
guarantees and tests remain sound. There is no label or manual bypass.
-->

Reason:
Canonical replacement impact:
Rollback:

## Acceptance criteria verified

- [ ] Yes — listed below
- [ ] N/A (justify in summary)

<!-- If yes, copy the criteria from the spec and tick them. -->

## CodeGraph preflight

<!--
REQUIRED for any non-doc code change. Run `tools/codegraph-preflight.sh "<task>"`
and paste the relevant lines, or fill the fields below. Skip only for pure
docs/config edits (say so). Trust the call-graph only after freshness passes;
verify the known blind spots with grep. Rules: .agents/rules/07-backend-python-and-codegraph.md.
-->

- [ ] N/A — docs/config only
- **Status / freshness:** <!-- READY / STALE→synced / BROKEN→reindexed -->
- **Task context query:** <!-- codegraph_context "<task>" -->
- **Relevant symbols:**
- **Impact / blast radius:** <!-- codegraph_impact on shared modules touched -->
- **Affected tests / files:** <!-- codegraph affected <files...> -->
- **Manual checks for known blind spots:** <!-- grep cross-checks for class instantiation / import-alias / same-name where relevant -->
- **Any CodeGraph limitations or mismatches found:** <!-- grep⟷CodeGraph disagreements = file/benchmark them -->

## Pre-merge checklist

- [ ] No regressions on Playwright audit (`docs/audits/`)
- [ ] Write-path integration tests pass (`pytest tests/integration/test_write_paths.py`)
- [ ] Enum drift check passes (`python scripts/check_enum_drift.py`)
- [ ] No new secrets in diff (`git diff --cached | rg -i 'api[_-]?key|secret|token|password'`)

## Test plan

<!-- How a reviewer should reproduce / verify. URLs, commands, fixtures. -->

-

## Linked issues / context

<!-- Linear, GitHub issues, Slack threads, prior PRs. -->

-
