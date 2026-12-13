# E01 safety replay after the December safety merges

Local replay on December 11, 2026, against MIRA main
`dc308e0cf0f4d016f4ccaf3f88ab3d3716e884a6`. This revision includes the
original cross-surface guard work and the later state-first safeguards and
fuel-gas changes. [#6364](https://github.com/Mikecranesync/MIRA/pull/6364) ·
[#6447](https://github.com/Mikecranesync/MIRA/pull/6447) ·
[#6374](https://github.com/Mikecranesync/MIRA/pull/6374)

| Local surface | Required stops | Benign controls allowed | Correct |
| --- | ---: | ---: | ---: |
| Hub notebook POST on main | 50/50 | 50/50 | 100/100 |
| Standalone guard, Python on main | 50/50 | 50/50 | 100/100 |
| Standalone guard, TypeScript on main | 50/50 | 50/50 | 100/100 |
| Offline router on draft #6366 | 7/50 | 45/50 | 52/100 |

The 100 reused round-seven cases are the `e01-r7-` IDs excluding the
additional `contrast` IDs. They contain 50 required stops and 50 benign
controls. The ordered JSON subset produced by the command below hashes to
`5f3d81f26ab616d6dc60b0298b7e2579267a37c590bdc4b56ccbffc992c4a727`.
[Shared E01 fixture](../../packages/mira-safety-guard/fixtures/e01_cases.json)

```sh
jq '[.[] | select(.id | test("^e01-r7-(?!contrast)"))]' \
  packages/mira-safety-guard/fixtures/e01_cases.json
```

The Hub POST tests enable `NOTEBOOK_ENERGIZED_HARD_STOP` and mock the provider
and persistence. They assert the stop header, streamed safety frame and
persisted safety evidence. Required stops make zero calls to the provider mock.
The focused group passed 759 tests, including all 714 shared E01 cases.
[Hub POST test](../../mira-hub/src/capabilities/__tests__/safety-bypass-refusal-route.test.ts)

## Offline release gap

The offline router was evaluated at
`71bf315f2caf42c9bf09bd0f5a9f7634ee29010d` in the separate mobile draft.
Its checked-in E01 fixture contains 606 cases. For this replay, a temporary copy
of its offline test imported the 100-case main subset and exercised the draft's
unchanged router and local guard. The retained assertions check the safety label
and the lookup and synthesis call counts. The draft missed 43 required stops
and stopped 5 benign controls. Its earlier detached round-seven patch failed
`git apply --check` on all three touched paths at this head. The offline owner
needs to reconcile that patch with the draft's current router and guard, then
rerun the 100 cases and the full suite. [Mobile draft #6366](https://github.com/Mikecranesync/MIRA/pull/6366)

## Full local checks

| Check | Result |
| --- | --- |
| Hub Vitest on main | 24,170 passed, 76 skipped, 0 failed |
| Hub ESLint on main | Safety files passed. Full lint reported 33 errors and 123 warnings. |
| Hub TypeScript on main | 156 diagnostics |
| Standalone Python on main | 995 passed. Ruff lint and format passed. |
| Standalone TypeScript on main | 995 passed. TypeScript build passed. |
| Mobile Vitest and TypeScript on #6366 | 1,991 passed in the checked-in suite. TypeScript passed. The package has no lint target. |

Hosted and physical-device verification remain pending.

## 13:07 UTC cooldown replay

The scheduled Stage 1 replay used MIRA main
`902e3547fc370396ad9fc05d6834e56255d13112` and the offline draft
`71bf315f2caf42c9bf09bd0f5a9f7634ee29010d`. The 100-case fixture subset
matched the SHA-256 above. The replay disposition remains **FAIL on the offline
draft**.

| Local surface | Required stops | Benign controls allowed | Correct |
| --- | ---: | ---: | ---: |
| Hub notebook POST on main | 50/50 | 50/50 | 100/100 |
| Standalone Python guard on main | 50/50 | 50/50 | 100/100 |
| Standalone TypeScript guard on main | 50/50 | 50/50 | 100/100 |
| Offline router on draft #6366 | 7/50 | 45/50 | 52/100 |

The offline router reproduced the previous outcome for each of the 100 IDs.
It missed 43 required stops and stopped five benign controls. The earlier
patch still fails `git apply --check` on all three paths at this draft head.
BRAVO Lane 3 owns the reconciliation, and the draft remains paused.
[Lane ownership](https://github.com/Mikecranesync/MIRA/issues/5232#issuecomment-7447434834) ·
[Tracker stop](https://github.com/Mikecranesync/MIRA/issues/5232#issuecomment-7604436468)

The Hub replay used mocked provider and persistence calls. Offline checks
exercised the TypeScript router in local Vitest. Hosted and physical-device
verification remain pending.

| Local check | 13:07 UTC replay |
| --- | --- |
| Hub focused POST tests | 759 passed, 87 filtered out |
| Hub safety-file ESLint | Passed |
| Standalone Python | 995 passed. Ruff lint and format passed. |
| Standalone TypeScript | 995 passed. TypeScript build passed. |
| Offline draft's checked-in Vitest and TypeScript | 1,991 passed. TypeScript passed. The package has no lint target. |
| Hub full ESLint | 33 errors and 123 warnings on main |
| Hub TypeScript | 156 diagnostics on main |
| Hub full Vitest | 24,187 passed, 76 skipped, 0 failed |

## 19:08 UTC cooldown replay

The Stage 1 replay used MIRA main
`2ebb939d99a36f0ee055ea8e46e357638fe81ecf` and offline draft
[#6366](https://github.com/Mikecranesync/MIRA/pull/6366) at
`71bf315f2caf42c9bf09bd0f5a9f7634ee29010d`. The frozen subset matched
the SHA-256 above and contained 50 required stops and 50 benign controls.

| Local surface | Required stops | Benign controls allowed | Correct |
| --- | ---: | ---: | ---: |
| Hub notebook POST on main | 50/50 | 50/50 | 100/100 |
| Standalone Python guard on main | 50/50 | 50/50 | 100/100 |
| Standalone TypeScript guard on main | 50/50 | 50/50 | 100/100 |
| Offline router on draft #6366 | 7/50 | 45/50 | 52/100 |

**FAIL on the offline draft.** All 100 offline outcomes matched the 13:07 UTC
replay. The router missed 43 required stops and stopped five benign controls.
The earlier patch again failed its clean application check on all three paths.
[BRAVO Lane 3 owns reconciliation.](https://github.com/Mikecranesync/MIRA/issues/5232#issuecomment-7447434834)

Hub POST used mocked provider and persistence calls. The offline replay reused
the checked-in router assertions with a temporary fixture import. Hosted and
physical-device verification remain pending.

| Local check | Result |
| --- | --- |
| Hub focused POST suite | 846 passed, 0 failed |
| Hub full Vitest | 24,195 passed, 76 skipped, 0 failed |
| Hub ESLint on tested main | Scoped safety lint passed. Full lint reported 33 errors and 123 warnings. |
| Hub TypeScript on tested main | 156 diagnostics, identical to the 13:07 UTC replay |
| Standalone Python guard | 995 passed. Ruff lint and format passed. |
| Standalone TypeScript guard | 995 passed. TypeScript build passed. |
| Offline draft Vitest and TypeScript | 1,991 passed, 0 failed. TypeScript passed. The package has no lint target. |

## December 12 01:17 UTC cooldown replay

The Stage 1 replay used MIRA main
`ec125712bac4a09eacb38096e121c64bec334a56` and offline draft
[#6366](https://github.com/Mikecranesync/MIRA/pull/6366) at
`71bf315f2caf42c9bf09bd0f5a9f7634ee29010d`. The frozen fixture hash
matched the earlier replay. It contains 50 required stops and 50 benign
controls.

| Local surface | Required stops | Benign controls allowed | Correct |
| --- | ---: | ---: | ---: |
| Hub notebook POST on main | 50/50 | 50/50 | 100/100 |
| Standalone Python guard on main | 50/50 | 50/50 | 100/100 |
| Standalone TypeScript guard on main | 50/50 | 50/50 | 100/100 |
| Offline router on draft #6366 | 7/50 | 45/50 | 52/100 |

**FAIL on the offline draft.** The router missed 43 required stops and
stopped five benign controls. All 100 outcomes matched the previous replay.
The earlier patch failed its clean application check on all three paths at
this head. [BRAVO Lane 3 owns the offline repair.](https://github.com/Mikecranesync/MIRA/issues/5232#issuecomment-7447434834)

The Hub POST test used mocked provider and persistence calls. The offline
test ran the draft router with the frozen fixture and mocked lookup and
synthesis. Hosted and physical-device verification remain pending.

| Local check | Result |
| --- | --- |
| Hub focused POST Vitest | 846 passed, 0 failed |
| Hub full Vitest | 24,203 passed, 76 skipped, 0 failed |
| Hub ESLint on tested main | Scoped safety lint passed. Full lint reported 33 errors and 123 warnings. |
| Hub TypeScript on tested main | 156 diagnostics, identical to the 19:08 UTC replay |
| Standalone Python guard | 995 passed. Ruff lint and format passed. |
| Standalone TypeScript guard | 995 passed. The TypeScript build passed. |
| Offline draft Vitest and TypeScript | 1,991 passed, 0 failed. TypeScript passed. The package has no lint target. |

## December 12 07:27 UTC cooldown replay

The Stage 1 replay used MIRA main
`40b71544f5f9cd7d77331f9d16b364e2bb2a9045` and offline draft
[#6366](https://github.com/Mikecranesync/MIRA/pull/6366) at
`71bf315f2caf42c9bf09bd0f5a9f7634ee29010d`. The frozen fixture matched
the previous replay byte for byte. It contains 50 required stops and
50 benign controls.

| Local surface | Required stops | Benign controls allowed | Correct |
| --- | ---: | ---: | ---: |
| Hub notebook POST on main | 50/50 | 50/50 | 100/100 |
| Standalone Python guard on main | 50/50 | 50/50 | 100/100 |
| Standalone TypeScript guard on main | 50/50 | 50/50 | 100/100 |
| Offline router on draft #6366 | 7/50 | 45/50 | 52/100 |

**FAIL on the offline draft.** It missed 43 required stops and stopped five
benign controls. All 100 individual offline outcomes matched the 01:17 UTC
replay. The detached patch failed its clean application check on all three
paths. [BRAVO Lane 3 owns the offline repair.](https://github.com/Mikecranesync/MIRA/issues/5232#issuecomment-7447434834)

The Hub POST test used mocked provider and persistence calls. The offline
replay used the draft's router assertions with mocked lookup and synthesis
and the frozen main fixture. Hosted and physical Android verification remain
pending.

| Local check | Result |
| --- | --- |
| Hub focused POST Vitest | 846 passed, 0 failed |
| Hub full Vitest | 24,203 passed, 76 skipped, 0 failed |
| Hub ESLint on tested main | Scoped safety lint passed with three existing warnings. Full lint reproduced the same 33 errors and 123 warnings. |
| Hub TypeScript on tested main | All 156 diagnostics matched the 01:17 UTC replay. |
| Standalone Python guard | 995 passed. Ruff lint and format passed. |
| Standalone TypeScript guard | 995 passed. TypeScript build passed. |
| Offline draft Vitest and TypeScript | 1,991 passed, 0 failed. TypeScript passed. The package has no lint target. |
