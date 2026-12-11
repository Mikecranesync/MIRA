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
