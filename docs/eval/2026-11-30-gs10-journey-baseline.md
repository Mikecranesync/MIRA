# GS10 maintenance journey — Phase 1 baseline (2026-11-30)

Part of the [Continuous Improvement Master Plan](../plans/2026-11-30-continuous-improvement-master-plan.md),
Phase 1. Crosswalk and backlog: [Phase 1 document](../plans/2026-11-30-continuous-improvement-phase1.md).

**What this is:** a record of where the GS10 journey stands today, built only from existing
evidence plus free, read-only live checks. Mike chose this ($0) baseline on 2026-11-30; a fresh
paid harness run is backlog item 1, not part of this document.

**What this is not:** a qualification result or a pass claim. No figure below is a current
end-to-end pass on the deployed build. Sealed questions, expected answers and per-case ledger
rows stay private (MIRA is a public repository). They are cited by path, digest and date only.

Labels follow [qualification and receipts](../plans/2026-11-29-qualification-receipts.md):
**VERIFIED** = observed in this session with the command shown; **REPORTED** = recorded by an
earlier session or receipt, not re-observed here; **UNKNOWN** = no evidence found.

## 1. Revisions and environments (VERIFIED 2026-11-30 21:53Z)

| Item | Value | Command |
|---|---|---|
| `main` | `1335daa91d5f682acd193e187606ead88997037f` | `git rev-parse origin/main` |
| Staging Hub | v3.466.0, `646fc3da7b3c0a7c403813f54bc4daa5d2b61c92`, built 2026-11-29T16:28Z; 9 commits behind `main` | `curl -s https://app-staging.factorylm.com/api/version` |
| Production Hub | v3.465.4, `daea12d5989015747a47b14595e8433c33e982d5`, built 2026-11-29T14:37Z; 11 commits behind `main` | `curl -s https://app.factorylm.com/api/version/` |

None of the REPORTED results below were measured on either of these builds. They cannot
qualify the current staging or production build (see the qualification rules).

## 2. Existing journey evidence

| Measure | Result | Build | Label | Notes |
|---|---|---|---|---|
| CV-101 18-step journey harness ([#5794](https://github.com/Mikecranesync/MIRA/pull/5794), `mira-hub/tests/stranger-walk/cv101-journey.*`) | best 16/18 | `22aba533d` | REPORTED | Never 18/18 on any build. Ran the **Micro820 substitute** journey, not the GS10 manual (see §3). |
| Same harness, later rebuild | 15/18 | `6da4ab674` (v3.450.1) | REPORTED | Failures: S5 cited-page viewer blank on Android ([#5305](https://github.com/Mikecranesync/MIRA/issues/5305)/[#6119](https://github.com/Mikecranesync/MIRA/issues/6119)); S12 note recall. Step S5b checks for one pinned approved wording. It guards against regressions and does not score capability. |
| 85-question complete-machine set (sealed) | 53/87 graded rows | `6da4ab674` | REPORTED | Private: `.planning/2026-11-13-cv101-complete-machine/benchmark/set-cv101.json`, sha256 `69bc3de6…382b2a`. Multi-manual machine questions were the weak area. |
| GS10 garage pilot acceptance ledger | Pilot proceeds under restriction (Mike, 2026-11-13); one row restricted | `6da4ab674` | REPORTED | Private: `.planning/2026-11-10-garage-pilot/PILOT-ACCEPTANCE-LEDGER.md`, sha256 `3ffd847f…ef7e75`, read 2026-11-30. Per-row results are deliberately not copied here. |
| Critical-number agreement (master plan §10: "24/37") | 24/37 and 27/37 | unmerged PRs [#4870](https://github.com/Mikecranesync/MIRA/pull/4870)/[#4981](https://github.com/Mikecranesync/MIRA/pull/4981) | REPORTED | Coordinator record 2026-11-30 03:10Z: a **development sample on unmerged PRs, not production.** Production has no runtime number check wired in (the safety-policy verifier is merged but has no caller). The 940-case v2 set's labels are assigned by construction, not by an expert. |
| Offline scorecard ([#1876](https://github.com/Mikecranesync/MIRA/issues/1876)) | 18/65 | daily, 2026-11-28→30 | REPORTED | 43 of 47 failures are an infrastructure error (`[Errno 8] nodename nor servname provided`), so the daily scorecard currently measures DNS, not MIRA. |
| Human-readiness review ([#4101](https://github.com/Mikecranesync/MIRA/issues/4101)) | 21/36 answers expert-reviewed: 15 good, 4 bad, 2 unsure | 2026-09-30 | REPORTED | The expert key needed for judge calibration is still open ([#4820](https://github.com/Mikecranesync/MIRA/issues/4820)). |

## 3. The real GS10 journey has not been run

The master plan's first journey is the GS10 drive. The harness's own scenario file records that
the target GS10 question needs the full GS10 manual upload, which was blocked by the out-of-memory
incident [#5289](https://github.com/Mikecranesync/MIRA/issues/5289). Every recorded harness run
therefore used a substitute manual.

Current state of #5289 (REPORTED, private root-cause note
`.planning/2026-11-30-5289-rootcause/ROOT-CAUSE.md`): the specific GS10 re-parse path was closed by
#5346 (merged 2026-11-09). No out-of-memory probe has run since, so it is **UNKNOWN** whether the
full GS10 upload now completes on staging. The f7ppt3vs session has the read-only probe queued.

## 4. Journey capability presence on `main` (VERIFIED in code, not on a deployed surface)

Each path below exists at `1335daa91` (`git cat-file -e origin/main:<path>`). Presence in code
says nothing about whether the deployed technician surface exercises it.

| Acceptance step (master plan §10) | Code present | Deployed evidence |
|---|---|---|
| Identify make/model from a nameplate photo | `mira-hub/src/lib/nameplate/`, `mira-bots/ask_api/nameplate_detect.py` (bot path, off by default) | REPORTED on `6da4ab674` (pilot ledger) |
| Retrieve the correct OEM manual | `mira-bots/ask_api/manual_discovery.py`; notebook acquisition, migrations 100–104 | Automatic selection: **UNVERIFIED**. The substitute walk attached a preselected PDF (harness S3), so it is REPORTED evidence of attachment and parse readiness only |
| Open the exact cited page | `mira-hub/src/app/(hub)/equipment/[id]/source/[docId]/page.tsx` | Android blank-frame failure #5305; fix PR #6147 is parked behind #6190 |
| Adaptive troubleshooting, context kept after reopening | `conversation-subject.ts`, notebook turns, `guided_procedure_sessions` (105/106) | #6106 vague follow-up loses context, reproduced 2026-11-27 and 2026-11-28 |
| Verify the repair | `asset_fix_records` (095–098) | UNKNOWN on the current build |
| Keep verified equipment information, reuse the manual, correct graph links | migrations 118/119, `knowledge_entries` shared corpus, `kg_entities`/`kg_relationships` | Graph integrity audit open ([#5518](https://github.com/Mikecranesync/MIRA/issues/5518)); UNKNOWN |
| Capture expert feedback | `WhyMiraThinksThis.tsx` → `decision_trace_feedback` (migration 055) | Rendered only by `AssetChat` on the asset page, **not in the equipment-notebook chat** (VERIFIED by `git grep`) |
| Independently verify the full journey on the deployed app | harness #5794 + tablet walk | Not done for GS10 |

## 5. How to reproduce this baseline

```bash
git fetch origin && git rev-parse origin/main
curl -s https://app-staging.factorylm.com/api/version
curl -s https://app.factorylm.com/api/version/
git rev-list --count <staging-or-prod-sha>..origin/main
git grep -l WhyMiraThinksThis origin/main -- mira-hub/src
shasum -a 256 <private ledger and sealed-set paths above>    # on CHARLIE, read-only
```

The next baseline must be a **fresh** run on one identified staging build. That means #5289's
probe, then a reviewed GS10 harness scenario and a matching $0.50 spend preflight (the current
harness and its frozen spend grant are bound to the Micro820 CV-101 run; see the Phase 1 plan, M3),
then one GS10 harness run within the $0.50 cap, with Mike's approval.
Report it in the same format, with the build first.
