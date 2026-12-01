# Shared Claude/Codex skills: implementation and evaluation

Date: 2026-11-29. Scope: the MIRA project library on CHARLIE, plus the personal Graphify duplicate found during evaluation. This is a local candidate evaluation, not proof that main or other fleet nodes have installed it.

## Result

Claude and Codex discover the same **53 project skills**, resolving to the same canonical files. There are **25 automatically eligible guidance skills** and **28 explicit-invocation operational skills**. Native loader checks reported no Codex errors or duplicate names; Claude exposes every canonical project name. Native inventory checks used no model inference. Architecture checks: **37 passed** (including safe-YAML tag rejection); skills lint, Ruff, and whitespace checks clean.

The canonical library remains `.claude/skills/`. Every Codex entry under `.agents/skills/` is a relative symlink. Eight root aliases expose the marketing collection to Claude. The 30 removed marketing-copy files match the canonical originals after the obsolete `.Codex/` path substitution; no marketing procedures were discarded. All seven formerly omitted operational skills have manual-only metadata in both clients. Availability grants no merge, deploy, device, or spending authority.

Five routine task categories have short routing guidance: regression-test selection, retrieval diagnosis, QA, completion checks, and handoff. Claude loads a project routing rule; Codex has the same routes in its root map and native description matching. Only relevant skill bodies/references load. The grounding guide now leads with the established two-command test selection and its coverage limits; history and examples moved into an optional reference. Startup inventory now lists folder-based skill files.

Separately, the stale personal Codex Graphify copy was backed up and linked to the existing Claude source on CHARLIE. Its broad “any codebase question” trigger was replaced by the already-established named Graphify trigger, and host-specific wording was made neutral. This local change is outside the PR and does not migrate other private or plugin-managed libraries.

## Controlled measurements

Two read-only tasks × two clients × before/after × two repetitions = **16 core runs**. Tasks were (1) find the existing offline recall/gate/prompt regression checks, and (2) assess synthetic Playwright evidence with mismatched expected/deployed commits. Prompts did not name a skill. Identical source/test fixtures were frozen at `2e62f0ab217d28178d486441facb9542af2998e7`. Skill libraries, bundled command/runbook references, routing, and the documented personal Graphify fix were the variables.

| Client / task | Before mean tokens | After mean tokens | Change | Before → after tool calls |
|---|---:|---:|---:|---:|
| Claude: grounding checks | 114,440.5 | 48,515 | −57.6% | 6 → 2 |
| Claude: simple QA evidence | 32,246.5 | 40,901 | **+26.8%** | 1 → 2 |
| Claude: equal task mix | 73,343.5 | 44,708 | **−39.0%** | 3.5 → 2 |
| Codex: grounding checks | 224,559.5 | 94,113.5 | −58.1% | 14 → 6.5 |
| Codex: simple QA evidence | 61,167.5 | 48,413 | −20.9% | 2 → 2.5 |
| Codex: equal task mix | 142,863.5 | 71,263.25 | **−50.1%** | 8 → 4.5 |

Tokens are cumulative client-reported input plus output across the task, **including cached input once**. They are not initial-context size or a dollar bill. Mean fresh-input tokens fell 61.5% for Claude and 26.4% for Codex; cache warming and run order prevent a reliable invoice-saving claim. Claude used `claude-haiku-5-5` at low effort; Codex used the configured `gpt-6.2-sol` at medium effort. Compare within each client, not model against model.

The candidate passed **8/8 core tasks**, versus **6/8 baseline tasks**. The two baseline failures were Claude's incomplete or incorrectly combined pytest selection. Candidate traces loaded the expected skill in **10/10 runs**, including the two extra probe runs below. Codex's irrelevant Graphify exploration disappeared. Tool calls fell about 43% for the equal task mix in each client. Exact identical repeated-tool calls were already zero in both variants; the improvement is less rediscovery/exploration, not proof that all repeated work is eliminated.

Loading QA guidance added overhead to Claude's simple evidence task. Automatic skill use is therefore not a universal token saving; task fit and a short useful procedure matter more than the number of installed skills.

## Extra probe and limits

A third prompt, introduced after the guide was shortened, asked about dropped lexical snippets and mock limitations. Both clients automatically selected the grounding guide and returned the correct three files/two invocations. Codex's full response passed. Claude added an inaccurate claim that the engine test does not exercise the quality gate. It exercises the worker path with high-score mocked chunks; that still does not establish low-score lexical exemption. This probe is **1/2 fully correct** and demonstrates that correct routing does not guarantee every generated explanation. No claim of perfect model accuracy is made.

The gate unit test mirrors logic locally, and the worker test mocks recall and the LLM. These checks do not establish deployed retrieval correctness or a real database-to-answer chain. The benchmark selected commands; it did not run those application tests or access staging.

This is a small, task-specific sample, not a fleet-wide savings estimate. Full production chats include different user instructions, plugins, tools, models, and cache conditions. Codex's isolated fixtures disabled project-document loading; native skill matching was measured, while its additional root routing sentence is not included in the token estimate. Claude's native project rule was measured. Both clients retained normal host overhead; one Codex trace also read the cluster map. Raw traces remain local and are not published here.

Earlier iterations are retained locally: description-only Claude routing selected the grounding skill only once in two runs and produced a bad command when skipped. This motivated the concise project rule. Initial exploratory runs that inherited launcher stdin were excluded wholesale; measured runs use `stdin=DEVNULL`. No failing measured result was silently deleted. The extra probe is reported separately and excluded from before/after averages.

## Reproducibility and rollout

Sanitized per-run metrics and grading outcomes are in `2026-11-29-shared-skills-metrics.json`. The local audit retains prompts, fixture manifests/hashes, invocation arguments, answers, tool traces, grades, and raw usage receipts, plus aggregate reports generated with the existing skill-evaluation aggregator. Candidate evaluation was built from owner head `62975bdc0e2c7831265b3f0b8b13212400a22efa` plus this commit's grounding/routing/startup changes.

After normal review and merge, use a checkout with real symlinks (`core.symlinks=true`; Windows also needs symlink capability), refresh/reopen client sessions, run `python3 tools/skills_lint.py`, and verify native discovery again. The dirty shared working checkout was not replaced. Other fleet nodes and plugin/private global libraries are not represented as migrated.

The PR's existing formal review round budget is exhausted. No new paid formal review or merge was initiated by this evaluation. A current-head/current-body formal verdict and human merge decision remain separate from these local checks.
