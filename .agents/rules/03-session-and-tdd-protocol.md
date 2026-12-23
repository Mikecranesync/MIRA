# Multi-Session Governance, Session Discipline, Worktrees, Workflow & TDD Law

Canonical always-on rulebook consolidating `multi-session-protocol`, `session-discipline`, `subagent-worktree-isolation`, `agent-workflow-guardrails`, `skill-routing`, and `prove-the-test-fails`.

**Precedence:** System instructions, security constraints, repo rules (`.agents/rules/`, `AGENTS.md`, `docs/environments.md`), and explicit human authorization take precedence. This protocol is repository-scoped — never install it machine-wide or into unrelated repos.

---

## 1. Multi-Session Protocol (Claims, Overlap, Adversarial Gate, Closeout)

1. **Inspect before editing:** Check current checkout, branch, HEAD, remotes, `git worktree list`, open PRs (`gh pr list` searching by content, not just title), and changed-file lists of plausibly overlapping PRs. Never duplicate an existing canonical effort.
2. **Claim only unclaimed work — with a durable claim:** Use an assigned GitHub issue, a convergence-unit record (`docs/architecture/convergence/units/`), an existing canonical PR carrying the work, or a `[WORK-CLAIM]` marker (`Slice`, `Convergence unit`, `Owner/session`, `Branch`, `Worktree`, `Base SHA`, `Expected files/systems`, `Status: ACTIVE | BLOCKED | RELEASED | COMPLETE`, `Last updated`).
   - **Post-claim reread resolves races:** Immediately after posting, reread open PRs + issues + markers for the slice. Earliest-created ACTIVE claim wins deterministically; if you lost, set your claim to `RELEASED` and coordinate on the winner's thread before editing.
   - **Handoff & stale claims:** Update `Owner/session:` and `Last updated:` on handoff. An ACTIVE claim is stale only when BOTH claim record and branch are idle `24+` hours — takeover requires posting idle evidence on the claim's thread (never silently, never while the branch moves). Ask the human when in doubt.
3. **Isolate & check overlap twice:** Work in an isolated worktree/branch; record a rollback point (branch + base SHA, or R0 for architecture work) before substantial edits. Recheck `origin/main`, open PRs, changed files, and `REGISTRY.yaml` immediately before pushing. Resolve late collisions by coordination, never force-push or silent overwrite.
4. **Substantial work:** Architecture, shared contracts, migrations/schemas, security/auth/tenant isolation, concurrency/idempotency, data integrity/reliability, production automation, cross-cutting/multi-service refactors, governance protocol changes, or anything risking data loss/exposure/outage/hard rollback. When uncertain, classify as substantial (requires rollback point, adversarial gate, and session closeout).
5. **Adversarial review gate (fail-closed, durable GitHub ledger):**
   - Load `scripts/adversarial-review-trusted.sh` from the PR's immutable captured base SHA (`origin/<base>`) — never execute review runners/renderers/prompts/policies from the candidate branch.
   - **Roles:** Implementer implements/remediates; Codex reviews read-only with evidence-backed findings. Runtime behavior, tests, contracts, architecture, and source evidence outrank either model's opinion. The expired 2026-09 Claude-reviews-Claude carve-out was deleted 2026-10-03 — never appoint a substitute reviewer.
   - **Exact-SHA & budget:** Review budgets, `run_id` reservations, verdicts, and dispositions are counted strictly from GitHub PR comments (restarts never reset budget; crashed reservations stay consumed). `GREEN` applies only to the exact reviewed commit + PR body; any push or body edit makes it stale. Max 3 autonomous rounds before human escalation.
   - **CONVERGED ends the loop (owner decision 2026-10-18, `docs/architecture/mira-sdlc-v1.md` §4.3):** An exact-head, exact-body verdict with zero BLOCKER and zero HIGH is `CONVERGED` — request no further rounds, file each MEDIUM as a follow-up issue, post the `[REVIEW-FOLLOWUPS]` record (use `--review-only` until #4524 lands), and hand merge to the human.
   - **Fail closed on missing tooling:** If review tooling is missing, broken, unauthorized, malformed, or timed out, never simulate or skip it — preserve implementation/test evidence and report `PARTIAL` or `BLOCKED`.
6. **Hard human gates:** Never merge, deploy to production, bypass CI, weaken gates/tests, rewrite shared history, or destroy data without explicit human authorization. Report `PARTIAL` or `BLOCKED` whenever required gates are incomplete.
7. **Bounded continuation & closeout:** After finishing the assigned slice, identify the next unclaimed slice in the closeout report; start it only if explicitly authorized. Substantial work ends with the full `SESSION CLOSEOUT` block (`Status`, `Owned slice`, `Worktree`, `Branch`, `PR`, `Base SHA`, `HEAD SHA`, `Protocol location`, `CLAUDE.md integration`, `Changes`, `Validation/tests`, `CI`, `Adversarial review`, `Reviewed SHA`, `Unresolved findings`, `Rollback`, `Collision check`, `Next unclaimed slice`, `Authorization to begin next slice`, `Human action required`; write `n/a` if inapplicable, never omit).

---

## 2. Session Discipline

1. **Premise verification:** Before implementing, verify every file path, table/column, symbol, bug status (`git log`), branch/env, and plan number against the actual codebase. Surface mismatches before editing.
2. **Regression recheck (net, not gross):** Re-run the *full* affected suite and compare before/after counts. Distinguish pre-existing `main` failures from branch-introduced regressions; never report "+N" from a single fixture.
3. **Scoped commits:** Name paths explicitly (`git add path/a path/b`); never `git add -A` / `git add .` over foreign or untracked WIP (never sweep `tools/__init__.py`, `ANTIGRAVITY_*.md`, stray worktree artifacts, scratch logs). Never touch/drop/clear another session's stash. Verify `git status -s` before every atomic conventional commit.
4. **Migration / seed safety:** Confirm prerequisite migrations exist in the target env, validate live column/enum/unique constraints (UUID vs TEXT, `ON CONFLICT` targets), and promote strictly `dev → staging → prod` via `apply-migrations.yml` (`dry-run` then `apply`) — never hand-edit prod schema or seed prod first.
5. **Long-task checkpointing:** Write handoff checkpoints to `.planning/STATE.md` early and after each phase. Commit durable slices before launching long (30+ min) background evals/builds.
6. **Self-contradictory PR status means re-query:** Never report a PR as "blocked" without naming the specific blocker. `pending=0 fail=[] state=BLOCKED` is stale/contradictory; `mergeable=UNKNOWN` means uncomputed (never guess `CLEAN`). Run `tools/pr-merge-blocker.sh <n>` to intersect reported checks with required branch contexts.

---

## 3. Sub-Agent Worktree Isolation & Teardown

1. **Isolate mutating sub-agents:** Any sub-agent that will `Edit`/`Write`/`git commit` MUST run in an isolated git worktree (`isolation: "worktree"`) or have explicit `git status -s` proof of a clean checkout with no parallel writers. Read-only sub-agents (research, search, review) are exempt. If isolation is skipped, state why explicitly in the dispatch prompt.
2. **Creating a worktree is an obligation to remove it (#worktree-clutter RCA):** The harness auto-removes worktrees only when zero changes occurred — every useful worktree survives until explicitly removed. Push the branch, run `git worktree remove <path>`, and clean up merged/dead branches in the same session.
3. **Never leave a worktree holding `main`** (git allows one checkout per branch with no TTL, blocking the shared checkout). Use `git worktree add --detach <path> origin/main` instead.
4. **Don't delete other sessions' worktrees on a guess** (squash-merge makes `git branch --merged` a weak signal). Use read-only `tools/worktree-health.sh` (`--strict` exits 1 on findings) to audit leftovers.
5. **Scripts using `git worktree add`** MUST either (a) clean up on every exit path via `trap cleanup EXIT`, or (b) use a **fixed** path (e.g. `.claude/worktrees/<stable-name>`) with a defensive `git worktree remove --force "$WT" 2>/dev/null` pre-clean — never a `$$`/timestamp/run-id path without guaranteed `trap` cleanup.

---

## 4. System-Driven Agent Workflow Guardrails & Skill Routing

- **Single source of truth (no split-brain rules):** `AGENTS.md` stays lean (`<= 140` lines) as the top-level map; canonical detailed rules live in `.agents/rules/` (never duplicated across `AGENTS.md`, `CLAUDE.md`, or `.claude/rules/`); root `CLAUDE.md` is a minimal shim pointing to `AGENTS.md` and `.agents/rules/`. Flag conflicts or drift before editing.
- **Verification loops before claiming done:** Run an explicit verification command (tests, typecheck, build, or targeted repro) and report the exact command + real result. If a check cannot run locally, state what was skipped and why.
- **Reusable skills/tools over repeated prompts:** When a multi-step workflow repeats more than once, promote it into a small, composable script, tool, or skill.
- **Non-destructive, review-first changes:** Default to **Draft PRs** for structural, architectural, or rule changes; no silent deletions, no force-pushes, no CI/lint-blocking changes without owner approval.
- **Skill routing (consult before broad exploration):**
  - Retrieval/grounding regression checks → `bot-grounding-tests`
  - Diagnosing missing, irrelevant, or uncited retrieval → `retrieval-diagnostics`
  - QA/Playwright review or deployed-env QA planning → `qa`
  - Checking capability closure ("is it done?") → `finish-capability`
  - Preparing a session handoff or resuming recorded work → `session-handoff`
  Read via the Skill tool or `.agents/skills/<name>/SKILL.md` (load only the matching guide; guidance adds no action authority).

---

## 5. Prove The Test Fails (Golden Rule of TDD)

**A test is not a valid test until you have made it fail on the thing it names.** Green tests and vacuous tests look identical until you break the behavior under test and watch *that specific test* go red.

1. **Red before green on the real regression:** Mutate the specific protected behavior and confirm *that* test fails by name — then restore and confirm green.
2. **Record real counts both ways:** `2 failed, 21 passed` is proof; `1 error during collection` or silent skips are not.
3. **Mutate under CI conditions:** Match CI env vars, installed packages, and worker settings.
4. **Isolate to one field:** A rejection test ("rejected when `sha` is missing") must be valid except for that single field, so an unrelated validator cannot mask a deleted rule.
5. **Assert preconditions, never assume them** (empty tenant, missing file, disabled flag).
6. **Pin the environment; never inherit it:** Patch `os.environ` vars the code reads so local/CI env cannot silently backfill setup.
7. **Always include a control:** Pair every "must reject" test with a "must accept" test (and vice versa).
8. **Guards get this doubly:** Every CI gate, `PreToolUse` hook, schema constraint, or approval check must be proven to fail on the regression it blocks — a check that runs in an ungated job or skips on missing deps is not a guard (issue #3648, `ci.yml:453`).

*Exempt:* an already-failing test you are fixing, pure assertion-preserving refactors, or deleting a test.

---

## Cross-References

- `docs/adversarial-review-workflow.md` + `docs/architecture/mira-sdlc-v1.md` §4.3
- `docs/tech-debt/2026-07-27-worktree-clutter-rca.md` + `tools/worktree-health.sh`
- `tools/pr-merge-blocker.sh` + `.planning/STATE.md`
- `.agents/rules/01-safety-and-security.md` — destructive command floor and prod guards
- `.agents/rules/04-evidence-and-engineering.md` — Karpathy principles and debugging conventions
