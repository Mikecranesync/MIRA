# E02 five-viewport responsive and inertness audit

December 11, 2026 · Stage 1 pilot · 17:58 UTC board tick · MIRA main `2ebb939d99a36f0ee055ea8e46e357638fe81ecf`

The local UI Lab ran the grounded-answer fixture in Chromium 147.0.7727.15. Both thread renderers ran at all five sizes, and the two tablet sizes also ran with the simulated mobile host CSS. All 14 scenarios completed with their requested synthetic safe-area insets. The runner allowed loopback requests only.

| Viewport | Scenarios | Pass | Fail | Failed checks |
| --- | ---: | ---: | ---: | --- |
| 390 × 844 | 2 | 80 | 2 | 2 safe area |
| 844 × 390 | 2 | 60 | 22 | 18 safe area, 4 pointer |
| 800 × 1280 | 4 | 156 | 16 | 8 safe area, 8 pointer |
| 1280 × 800 | 4 | 138 | 16 | 10 safe area, 4 pointer, 2 inertness |
| 1440 × 900 | 2 | 70 | 2 | 2 pointer |
| Loopback assertion | | 1 | 0 | |
| **Total** | **14** | **505** | **58** | **38 safe area, 18 pointer, 2 inertness** |

Zero checks were skipped. All 56 horizontal-overflow checks passed, including measurements of navigation, attachment, and source panels. All 164 sampled target boxes measured at least 44 × 44 CSS pixels. The previous runner reproduced 373 passes and 48 failures on the same UI tree. The added checks found 10 more safe-area violations and confirmed that the composer recovered pointer access after both the attachment menu and source viewer closed in all 14 scenarios.

## Findings

- At 844 × 390, the citation button begins at x = 38 px with a 44 px left inset. Settings and Account begin at x = 16 px. Account also extends to y = 393 px, past the safe bottom edge at y = 368 px. At 1280 × 800, the simulated Hub taskbar inset cuts across Settings and Account in both renderers.
- At 844 × 390, Close source viewer extends into the synthetic right inset, Open navigation starts at y = −18 px after the drawer closes, and the inset intersects New chat, the navigation footer, and the Photo and File rows. At 800 × 1280 and 1280 × 800, Close source viewer starts at y = 12 px with a 24 px top inset. [Phone landscape source screenshot](e02-phone-landscape-source.png)
- The composer received pointer hits through the attachment overlay in 12 scenarios and through the navigation drawer in six. The source viewer blocked the same hit in all 14 scenarios.
- After Escape on the simulated 1280 × 800 mobile host, the sidebar remained visible and inert in both renderers. Slot 12 owns that repair. [Existing repair draft](https://github.com/Mikecranesync/MIRA/pull/6352) · [Tablet landscape navigation screenshot](e02-tablet-landscape-navigation.png)

The draft records fixture evidence under synthetic insets. Deployed builds and physical devices remain unverified.

## Replay

From the repository root, install the locked workspace and build the existing lab, then run its static preview.

```sh
bun install --frozen-lockfile
bun run --cwd apps/factorylm-ui-lab build
PORT=4175 bun run --cwd apps/factorylm-ui-lab preview
```

In another terminal, run the audit. The runner exits 1 on failed checks and writes measured bounds, pointer targets and screenshots to the output folder.

```sh
(cd apps/factorylm-ui-lab && bun x playwright install chromium)
bun apps/factorylm-ui-lab/scripts/e02-viewport-audit.ts http://127.0.0.1:4175 /tmp/mira-e02-results
```

Lab verification passed 1,657 tests. The TypeScript build, scoped ESLint, bundle budget, license audit, and both Python verification-lane contract tests passed.

The 58 audit failures reproduced on a separate replay. The first full Lab Playwright run passed 125 tests and failed one classic portrait attachment case. The navigation overlay's Account button intercepted Add attachment. A separate full run passed all 126 tests. Both runs skipped zero tests.
