# Continuous Improvement — Phase 1 crosswalk, gaps, backlog and missions

Status: **PROPOSED, awaiting independent review.** Prepared 2026-11-30 by CHARLIE Claude
(coordinator session) against `main` `1335daa91d5f682acd193e187606ead88997037f`.
Direction: [Continuous Improvement Master Plan](2026-11-30-continuous-improvement-master-plan.md).
Baseline: [GS10 journey baseline](../eval/2026-11-30-gs10-journey-baseline.md).

This document maps the master plan onto structures MIRA already uses. It follows the
[product convergence crosswalk](2026-11-27-product-convergence.md) rule: use existing authority
rather than another plan hierarchy. It creates **no** new queue, registry, evaluation framework,
GitHub Project or label. Assignment and live status stay in
[#5232](https://github.com/Mikecranesync/MIRA/issues/5232). Dispatch stays with the orchestrator in
[docs/ORCHESTRATOR.md](../ORCHESTRATOR.md). Evidence classes are those in
[qualification and receipts](2026-11-29-qualification-receipts.md).
Phase 1 changed no application code and ran no merge, deploy, migration or paid evaluation.

Evidence labels used here: **VERIFIED** (observed this session, command reproducible),
**IN-CODE** (path exists on `main`; says nothing about the deployed surface), **REPORTED**
(earlier session or receipt, not re-observed), **UNKNOWN**.

## 1. Decisions

| ID | Decision | Status |
|---|---|---|
| D0a | Founder daily review starts as a **GitHub issue digest** (§5) | Mike, 2026-11-30, this session |
| D0b | Phase 1 baseline uses **existing evidence plus free checks** ($0); a fresh paid run moves to the backlog | Mike, 2026-11-30 |
| D1 | Master plan §7 says "ChatGPT coordinates and prioritizes," which conflicts with the orchestrator charter. Options: **(A)** Mike designates ChatGPT as orchestrator and a later reviewed PR updates ORCHESTRATOR.md; **(B)** keep the charter and treat ChatGPT as a planning advisor feeding the designated orchestrator. | **DECIDED 2026-11-30: (B)** — keep the charter; ChatGPT gives strategic direction ([record](https://github.com/Mikecranesync/MIRA/issues/5232#issuecomment-7294140244)) |
| D2 | Adopt the §6 thresholds as targets only after each metric has a defined denominator and set (§4). Until then they stay proposed. | OPEN, Mike, after M4 |
| D4 | Decision-trace retention (carried from the June plan, open question D8 Q8): how long raw and summary decision traces are kept, given storage cost. | OPEN, Mike |
| D3 | Customer interaction data in the review queue | Not authorized (master plan §4). Internal tests and Mike's own MIRA use only. |

## 2. What already exists (reuse map)

| Master plan asks for | Existing structure to reuse | Note |
|---|---|---|
| Canonical assignment and evidence record (§7) | [#5232](https://github.com/Mikecranesync/MIRA/issues/5232) lane reports + `[DECISION-RECORD]`s | GitHub Projects are not in active use (Project 4 "KANBAN" is stale). Do not revive one. |
| DONE = IMPLEMENTED → TESTED → REVIEWED → DEPLOYED → FIELD-VERIFIED | Mission Control lifecycle, `tools/mission-control/lifecycle.py`, [runbook](../runbooks/mission-control.md) | Same five states already, each lit only by GitHub evidence |
| Daily and weekly reporting (§8) | Mission Control snapshot + #5232; eval-fixer daily wiki PRs; [#1876](https://github.com/Mikecranesync/MIRA/issues/1876) rolling scorecard | #1876 currently fails on DNS (backlog 2) |
| Acceptance journey (§10) | [Convergence matrix](2026-11-27-product-convergence.md) rows P0 and C1–C9 / J1–J11 / G01–G12; CV-101 harness [#5794](https://github.com/Mikecranesync/MIRA/pull/5794); private pilot ledger | The §10 checklist maps onto these rows (§3) |
| Separate discovery / dev / held-out / field sets; frozen qualification (§5) | Sealed sets under CHARLIE `.planning/`; private backup repo; harness spend ledger | Sealed sets never go into this public repo |
| Analyze → Measure → Improve → Validate → Protect (§5) | [Continuous learning factory spec](../specs/continuous-learning-factory/README.md), [SELF_IMPROVEMENT](../evaluations/SELF_IMPROVEMENT.md), `.github/workflows/eval-replay-gate.yml` | Extend these. No second loop. |
| Eval runners | `retrieval-acceptance.yml`, `deepeval-ci.yml`, `dogfood-judge-heartbeat.yml`, `answer_radar/`, `tests/beta/beta_ready_upload_retrieval_citation.py` | See §4 for which scorecard row each can feed. `cv101-live-gate.yml` is **telemetry monitoring** (hourly / manual tag-freshness verdicts, `tests/test_cv101_live_gate.py`), not a journey evaluation. |
| Candidate skills (§8): error discovery, eval builder, calibration, improvement, eval-to-GTM | `.claude/skills/`: `qa`, `bot-grounding-tests`, `retrieval-diagnostics`, `kb-benchmark`, `finish-capability`, `knowledge-graph-proposer`, `print-eval-email-loop`, `product-orchestrator` | Extend `qa` (eval builder) and `retrieval-diagnostics` (error discovery) first. No new skill until one of these demonstrably does not fit. |
| Pilot gates | [Gate and Blocker Register](../GATE_AND_BLOCKER_REGISTER.md), proposed trust gates [#4875](https://github.com/Mikecranesync/MIRA/pull/4875), [#4372](https://github.com/Mikecranesync/MIRA/issues/4372) | Stricter existing gates always persist |

## 3. Requirement → capability → evidence → gap

Rows reference the convergence matrix by outcome name. Issue states were checked 2026-11-30
(`gh api repos/Mikecranesync/MIRA/issues/<n>`).

| # | Master plan requirement | Existing code (IN-CODE on `main`) | Convergence row / issues | Evidence | Gap |
|---|---|---|---|---|---|
| R1 | Identify exact make/model/serial from a nameplate photo | `mira-hub/src/lib/nameplate/`; bot path `mira-bots/ask_api/nameplate_detect.py` + `ocr_extract.py` (flag off by default) | P0 Equipment photo identification; [#3788](https://github.com/Mikecranesync/MIRA/issues/3788) | REPORTED on `6da4ab674` | Fresh deployed run |
| R2 | Find the correct OEM manual automatically | `mira-bots/ask_api/manual_discovery.py`; notebook manual acquisition (migrations 100–104) | P0 Applicable manual acquisition; [#5285](https://github.com/Mikecranesync/MIRA/issues/5285), [#2779](https://github.com/Mikecranesync/MIRA/issues/2779) | **None for automatic selection.** The substitute walk supplies a preselected PDF (harness S3 `setInputFiles`), so it is REPORTED evidence of manual **attachment and parse readiness** only | Automatic identification → discovery → selection of the applicable OEM revision is UNVERIFIED until a receipt runs from the equipment identity with no preselected file and rejects an adjacent model or revision. Real GS10 upload blocked/UNKNOWN ([#5289](https://github.com/Mikecranesync/MIRA/issues/5289)) |
| R3 | Save equipment identity; support correction and withdrawal | migrations 118/119 (`identity_revision`), `mira-hub/src/capabilities/confirmed-numbers.ts`, `identity-proposal.ts` | P0 Equipment identity and unified namespace | IN-CODE | Deployed check |
| R4 | Accurate direct answers with citations that open the exact page | `mira-hub/src/app/(hub)/equipment/[id]/source/[docId]/page.tsx`, `answer-shape.ts` | P0 Accurate cited answers; [#6119](https://github.com/Mikecranesync/MIRA/issues/6119), PR [#6147](https://github.com/Mikecranesync/MIRA/pull/6147) (parked), [#6190](https://github.com/Mikecranesync/MIRA/issues/6190), [#5305](https://github.com/Mikecranesync/MIRA/issues/5305) | REPORTED: S5 failed on Android | Phone viewer |
| R5 | Remember equipment and conversation | `conversation-subject.ts`, notebook turns | P0 Conversational continuity; [#6106](https://github.com/Mikecranesync/MIRA/issues/6106), PR [#5669](https://github.com/Mikecranesync/MIRA/pull/5669) | #6106 re-reproduced 11-27/28 | Continuity defect |
| R6 | Clarify instead of guessing; no unsupported safety-critical numbers | safety-policy verifier (merged, **no runtime caller**); PRs [#4870](https://github.com/Mikecranesync/MIRA/pull/4870)/[#4981](https://github.com/Mikecranesync/MIRA/pull/4981) open | P0 Safety and document applicability; pilot trust gates | REPORTED: prod has no number check wired in | Decide whether to wire it; expert labels |
| R7 | Adaptive troubleshooting: completed checks, safety stop points, explanations | `guided_procedure_sessions` (105/106), `ISOLATION_STEP_RULE` in `answer-shape.ts`; PR [#6277](https://github.com/Mikecranesync/MIRA/pull/6277) in review | P0 Safety; J-steps | IN-CODE | No journey-level measurement of "useful troubleshooting" |
| R8 | Verify repairs, record outcomes, use fault history | `asset_fix_records` (095–098), observations (113), living work sheet (114) | P0 Useful work packet and verified learning | UNKNOWN on current build | Deployed check |
| R9 | Replacement parts and part cross-reference | Chat route explicitly refuses unsourced interchangeability claims | none | IN-CODE (refusal only) | **No capability.** Proposal only, after pilot blockers. |
| R10 | Cross-reference prints, PLC tags, I/O, Modbus | `mira-machine-logic-graph/`, `tag_entities` (025), `ontology/` | Scope-dependent follow-on | IN-CODE | Not in the first journey |
| R11 | Knowledge flywheel: verified promotion, provenance, withdrawal, tenant isolation | `kg_entities`/`kg_relationships` (ADR-0017 statuses), `knowledge_entries` shared corpus, acquisition revoke triggers (101/102) | [#5518](https://github.com/Mikecranesync/MIRA/issues/5518), [#5529](https://github.com/Mikecranesync/MIRA/issues/5529) | REPORTED: integrity audit open | Measure *verified reusable* knowledge, not row counts (M4) |
| R12 | Human feedback: thumbs up/down, mobile review, comparisons, voice notes | `WhyMiraThinksThis.tsx` → `POST /api/decision-trace/[id]/feedback` → `decision_trace_feedback` (055); admin trace page PR [#6124](https://github.com/Mikecranesync/MIRA/pull/6124) open | none | VERIFIED: rendered only in `AssetChat` (asset page), **not in the notebook chat** | Notebook-chat capture; review queue (§5) |
| R13 | Separate datasets, calibrated judges, frozen qualification | sealed sets (private); [#4101](https://github.com/Mikecranesync/MIRA/issues/4101), [#4820](https://github.com/Mikecranesync/MIRA/issues/4820) | Qualification and receipts | REPORTED | Expert key unfinished; judge calibration not done |
| R14 | Release gates you can trust | `evals/scripts/release_gate.py` | [#4340](https://github.com/Mikecranesync/MIRA/issues/4340) (false-green risk) | REPORTED open | Fix before any gate is trusted |
| R15 | Triggers: daily deployed-app check, PR regressions, end-to-end after each staging deploy, weekly evaluation | Daily deployed-app check: #1876 daily scorecard. PR regressions: `retrieval-acceptance.yml`, `deepeval-ci.yml`, `eval-replay-gate.yml`. End-to-end after each staging deploy: **no runner** (`cv101-live-gate.yml` checks bench telemetry freshness only and cannot stand in for a journey receipt). Weekly evaluation: **no runner**. | — | #1876 failing on DNS | Repair the daily check. Staging-deploy journey and weekly evaluation are **gaps**: no exact-build journey receipt is produced today. No new schedules without Mike |
| R16 | Commercial evidence (§9) | `docs/gtm/`, NORTH_STAR wedge | DELIVERY goals 3–5 | — | Method design only, in parallel; internal tests cannot prove customer value |

## 4. Proposed scorecard: what can be measured today

The master plan's thresholds stay **proposed** (D2). A number can be claimed only once its row
has a set, a denominator and eligibility rules.

| §6 metric | Existing set or runner that could measure it | Status |
|---|---|---|
| Exact equipment identification | pilot ledger identity rows; harness ID steps | REPORTED on an old build; no current denominator |
| Correct manual selection | pilot ledger; #5285 cases | Same |
| Technical answer accuracy | 85-question sealed set; `retrieval-acceptance.yml` | 53/87 on `6da4ab674`; set is sealed |
| Correct, openable citations | harness S5; `tests/beta/beta_ready_upload_retrieval_citation.py` | S5 failing on Android |
| Conversation continuity | harness recall steps; #6106 repros | No frozen set (gap) |
| Verified equipment record accuracy | none | Gap |
| Eligible manual reuse | none | Gap |
| Correct graph relationships | #5518 audit | Gap |
| Useful troubleshooting ≥ 90% | #4101 expert review (21/36 reviewed) | Needs Mike's labels |
| Zero unsupported safety-critical claims or numbers | #4870/#4981 dev sample; register gates | Prod has no number check; sample not expert-labeled |
| Zero customer data leakage | register injection/leak fixtures | Existing gates; re-run needed |

## 5. Founder 15-minute daily review (D0a)

**Interface:** one long-lived GitHub issue, *"Daily expert review queue"*, to be opened in Phase 2
by mission M1. Each day the assigned agent posts **one comment** with 5–10 items, each with a stable
item ID (`D<date>-<n>`). Mike reviews in the GitHub mobile app and answers with **one reply** that
lists a verdict per ID (`D1130-2 good`, `D1130-5 bad: <correction>`; voice-to-text works). Reactions
are not used for verdicts: GitHub keys a reaction to the whole comment, so it cannot say which item
was judged. This needs no application change, and GitHub stays the canonical record.

Each item has:
- the original question and MIRA's answer (abridged, with a link to the full trace);
- sources cited, with page links;
- build SHA and environment (staging/local);
- why it was picked: **critical** (safety/integrity flag), **uncertain** (low groundedness or
  clarification), **random** sample, or **excellent** example;
- the AI's proposed category and any existing issue it matches. Mike's judgment overrides it.

**Sources allowed:** authorized internal test runs (harness, overnight walks, eval-fixer) and Mike's
own MIRA conversations. **No customer interactions** without separate authorization (D3).
Sealed qualification items never go into the public queue; they would stop being held-out.

**Public-safe check (before every post).** The issue is public. For every excerpt and link the agent
checks for and removes: serial numbers and other private equipment identifiers, tenant or account
IDs, internal URLs (staging hosts, private buckets, trace pages), credentials, and internal document
text beyond a short cited line. Full conversations, traces and private citations stay in the private
store; the public item links to them only by an opaque reference. If redaction would remove the
context needed to judge the item, the item is **withheld** from the public digest and listed in the
private store instead. The digest comment states that the check ran.

**Where judgments go:** the agent copies Mike's verdicts into the private label store next to the
sealed sets (the same place the #4101 marks live). A **bad** verdict on a reproducible failure
becomes an issue with a regression test requirement. Before anything is counted, the agent reads the
reply back, checks that its author is Mike, and maps each verdict to its item ID. A missing,
ambiguous or unknown ID stays **unreviewed**; replies and reactions from anyone else have no effect.

**Later (backlog 7):** once the digest proves the workflow, show the existing verdict buttons in the
notebook chat and reuse the admin trace page from PR #6124 as the review surface, instead of
building a new one.

## 6. Prioritized backlog (existing issues first)

| # | Item | Issues | Why now |
|---|---|---|---|
| 1 | Fresh GS10 baseline on one identified staging build: #5289 probe, then a **reviewed GS10 scenario and matching spend preflight** (see M3), then one harness run with the real GS10 manual ($0.50 cap, Mike's OK) | #5289, #5458, #5794 | First journey has never been run on the real manual |
| 2 | Make the daily scorecard measure MIRA again | #1876 | 43/47 failures are DNS |
| 3 | Close the release-gate false-green risk | #4340 | No gate can be trusted until fixed |
| 4 | Conversation continuity | #6106, #5669 | Pilot-blocking category "memory failure" |
| 5 | Citations that open on phones | #6190 → #6147, #5305 | Harness S5 |
| 6 | Daily review digest (§5) | new issue in Phase 2 | Founder feedback loop |
| 7 | Feedback capture in the notebook chat and review surface | #6124 | R12 gap |
| 8 | Judge calibration against Mike's labels; number-check decision | #4820, #4101, #4870, #4981 | R6/R13 |
| 9 | Graph and knowledge integrity metric | #5518, #5529 | R11 |
| 10 | Commercial evidence method designs (docs) | — | Parallel, no engineering pull |
| 11 | Parts cross-reference proposal | — | After pilot blockers |

## 7. Bounded missions (proposed; the orchestrator dispatches)

Ownership was read from the peer roster and #5232 on 2026-11-30 at 21:45Z. Where someone already
owns the work, the mission names that owner. Nothing here reassigns live work. Every mission:
search existing code, issues and PRs first; reviewer ≠ author; report the build SHA first; label
evidence; stop at its fence.

| Mission | Outcome | Reuse | Fence | Evidence to return | Owner |
|---|---|---|---|---|---|
| M1 Daily digest pilot | 3 consecutive daily digests Mike can do in 15 minutes | §5 format, harness/overnight outputs, `gh` | No DB writes, no customer data, no sealed items; public-safe check on every excerpt and link (§5) | Issue URL, 3 comment URLs, per-ID verdict read-back (author checked), withheld-item count, Mike's time per day | Unassigned (Claude) |
| M2 Scorecard infra repair | #1876 failures reflect content, not DNS | existing eval-fixer runner | Fix the environment/config only; no scoring changes | Before/after run on the same SHA, failure breakdown | Unassigned (Codex) |
| M3 GS10 fresh baseline | One GS10 harness result on an identified staging build | #5289 probe, #5794 harness, spend ledger | $0.50 cap; needs Mike's OK; no deploy. **Prerequisites before any paid dispatch:** (a) a reviewed GS10 scenario: `mira-hub/tests/stranger-walk/cv101-journey.spec.ts` hard-codes the Micro820 fixture, questions, citation assertions and grant checks, so swapping only the PDF still asserts Micro820; (b) a matching spend grant: `mira-hub/src/capabilities/cv101-frozen-spend.ts` binds funded turns to one frozen CV-101 run with a $1.15 limit, not to a $0.50 GS10 run. Keep the existing grant controls; do not loosen them. (c) A zero-spend preflight that resolves the GS10 fixture, model, questions, citation assertions and deployment identity, and shows the paid path refusing a mismatched grant or a projected cost above $0.50. The scenario PR names which §10 acceptance steps it covers | Build SHA, preflight receipt, per-step receipt, cost | f7ppt3vs (existing #5289 queue) |
| M4 Scorecard definitions | Denominator, eligibility, abstention and severity per §6 metric, mapped to existing sets | §4 table, qualification and receipts | Docs only; no thresholds adopted (D2) | Reviewed docs PR | Unassigned (Claude) |
| M5 Feedback-surface check | Confirm on staging whether the notebook chat offers any answer feedback | `git grep` result in §3 R12 | Read-only staging; no account changes | Screenshot + build SHA | Unassigned |
| M6 Continuity | #6106 reproduced, then fixed with a regression test | #5669, `conversation-subject.ts` | Convergence row 2 owner; no takeover | Repro trace before/after on one build | Existing #5669 owner (f7ppt3vs queue) |

## 8. Phase 1 stop condition

This document, the baseline and the master plan are ready for independent review. Mike decided on
2026-11-30: D1 (B, keep the charter), the paid GS10 baseline run (approved, $0.50 cap, assigned) and the master
plan as the plan of record. Still open: **D2** (thresholds, after M4) and **D4** (decision-trace retention).

## 9. Carried forward from the June 2026 plan

The [June 2026 master architecture plan](2026-06-01-mira-master-architecture-plan.md) is superseded by the master
plan (decision 2). Before it was marked superseded, its 19 requirement, decision and open-question items were
checked against `main` on 2026-11-30. Eight are already built; for example, decision traces, the tag event stream,
the flaky-input detector, the UNS confirmation gate and direct-connection certification. Two (its 12-agent dispatch
plan and its build order) are superseded by the bounded missions in §7. Most of the rest is covered by §3. Carried forward:

| Item | June plan source | Status on `main` | Where it lands |
|---|---|---|---|
| One MCP call that returns an asset's full context (asset, components, tags, documents, work orders): `get_asset_context` | §1.2 gap list, §3 Agent 10 | Not started: no such tool in `mira-mcp/server.py`; `docs/mira/current-repo-inventory.md` still lists it as gap G5 | Backlog candidate under R10, after the pilot journey |
| Per-tag live and historical reads as agent tools: `read_tag_value`, `read_tag_history` | §1.2, Phase 11 | Not started: not in `mira-mcp/server.py` | Backlog candidate under R10, read-only by rule |
| Does a `cmms_fault_history` table exist? It blocks the 90-day fault-recurrence signal | D8 Q2 | Unknown; still open in `docs/specs/uns-kg-unification-spec.md` | Open question under R11 |
| Decision-trace retention | D8 Q8 | Not decided anywhere found | Decision D4 above |
| `approved_tags.json` → `approved_tags` table cutover needs a dual-write window | D8 Q11; [ADR-0022](../adr/0022-decision-trace-and-tag-stream-storage.md) "Negative / deferred" | Open: the Ignition tag reader `ignition/webdev/FactoryLM/api/tags/doGet.py` still reads the JSON file, so removing it fails closed | **Deferred** under R10. Any tag-allowlist work keeps the JSON file until a dual-write window is planned and reviewed |
| `tag_events` partitioning strategy | D8 Q7; ADR-0022 "Negative / deferred" | Deferred until volume warrants | **Deferred** under R10; revisit when tag volume is measured |

Active governance pointers now resolve to the master plan: `NORTH_STAR.md` and
`docs/agents/domain.md` were updated in this PR. Historical citations elsewhere keep their links.

Root `PLAN.md` is not a plan of record. It is the per-branch scope-lock file the `autonomous-run` skill rewrites each
session (template `docs/templates/overnight-PLAN.md`), so it stays where it is and has nothing to carry forward. Files
that cite the June plan, including applied migration headers that must never be edited, keep their links; the June
plan carries a superseded notice instead of moving.
