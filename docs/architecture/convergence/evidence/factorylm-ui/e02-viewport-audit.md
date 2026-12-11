# E02 five-viewport responsive and inertness audit

December 11, 2026 · Stage 1 pilot · 11:52 UTC board tick · MIRA main `6a897f97f213a3ed02b6ecbcfe293388d7313bc7`

The local UI Lab ran the synthetic grounded-answer fixture in headless Chromium 147.0.7727.15. It exercised the classic and assistant thread renderers at all five sizes, plus the simulated mobile host at both tablet sizes. Chromium confirmed the requested safe-area insets in all 14 scenarios. The sweep completed all 421 assertions and reproduced the previous run’s totals. The runner allows requests to the loopback preview only.

| Viewport | Scenarios | Pass | Fail | Failed checks |
| --- | ---: | ---: | ---: | --- |
| 390 × 844 | 2 | 62 | 2 | 2 safe area |
| 844 × 390 | 2 | 48 | 16 | 12 safe area, 4 pointer |
| 800 × 1280 | 4 | 112 | 16 | 8 safe area, 8 pointer |
| 1280 × 800 | 4 | 98 | 12 | 6 safe area, 4 pointer, 2 inertness |
| 1440 × 900 | 2 | 52 | 2 | 2 pointer |
| Loopback assertion | | 1 | 0 | |
| **Total** | **14** | **373** | **48** | **28 safe area, 18 pointer, 2 inertness** |

All 56 horizontal-overflow checks and all 114 sampled 44 × 44 CSS-pixel targets passed. Touch checks measured rendered boxes. Overlay checks sampled pointer hits at the composer’s center.

## Findings

- At 844 × 390, the source Close button extends into the synthetic 44 px right inset. After the navigation drawer closes, the Open navigation button starts at y = −18 px. The handset layout also intersects the synthetic inset at New chat, the navigation footer, and the Photo and File rows. At 800 × 1280 and 1280 × 800, the Close source viewer button begins at y = 12 px with a 24 px top inset. [Phone landscape source screenshot](e02-phone-landscape-source.png)
- The composer received pointer hits through the attachment overlay in 12 scenarios and through the open navigation drawer in 6. The source viewer blocked the same hit in all 14 scenarios.
- After Escape on the simulated 1280 × 800 mobile host, the sidebar remained visible and inert in both renderers. The [Slot 12 work claim](https://github.com/Mikecranesync/MIRA/issues/3626#issuecomment-7606950509) and [existing sidebar repair](https://github.com/Mikecranesync/MIRA/pull/6352) cover that path. [Tablet landscape navigation screenshot](e02-tablet-landscape-navigation.png)

This draft supplies verification for the shared UI owner. The findings apply to the local fixture and synthetic insets. Physical-device behavior and deployed builds remain unverified.

## Replay

From the repository root, install the locked workspace and build the existing lab, then run its static preview.

```sh
bun install --frozen-lockfile
bun run --cwd apps/factorylm-ui-lab build
PORT=4175 bun run --cwd apps/factorylm-ui-lab preview
```

In another terminal at the repository root, install Playwright's Chromium if needed and run the audit. The exit status is 1 while any assertion fails. The output directory contains measured bounds, hit-test results, and screenshots of failing phases. If screenshot capture fails, the runner records the error and continues the sweep.

```sh
(cd apps/factorylm-ui-lab && bun x playwright install chromium)
bun apps/factorylm-ui-lab/scripts/e02-viewport-audit.ts http://127.0.0.1:4175 /tmp/mira-e02-results
```

The lab verification passed 1,657 tests, the TypeScript build, bundle budget, and dependency license checks. Strict TypeScript and ESLint passed for the relocated runner. The verification lane passed both Python contract tests.

The full lab Playwright suite returned 125 passes, 1 failure, and 0 skips in both runs. The classic 844 × 390 attachment test timed out scrolling a menu control into view in the first run. In the separate replay, the navigation overlay’s Account button intercepted the Add attachment click. The assistant landscape case passed both runs.
