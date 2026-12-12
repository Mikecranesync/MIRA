# E02 five-viewport responsive and inertness audit

December 12, 2026 · Stage 1 pilot · 00:05 UTC board tick · MIRA main `ec125712bac4a09eacb38096e121c64bec334a56`

The local UI Lab ran the grounded-answer fixture in Chromium 147.0.7727.15. Both thread renderers ran at all five sizes. Both phone and tablet orientations also ran with the simulated mobile host CSS. All 18 scenarios completed with their requested synthetic safe-area insets. The runner allowed loopback requests only.

| Viewport | Scenarios | Pass | Fail | Failed checks |
| --- | ---: | ---: | ---: | --- |
| 390 × 844 | 4 | 170 | 2 | 2 safe area |
| 844 × 390 | 4 | 124 | 48 | 40 safe area, 8 pointer |
| 800 × 1280 | 4 | 156 | 16 | 8 safe area, 8 pointer |
| 1280 × 800 | 4 | 138 | 16 | 10 safe area, 4 pointer, 2 inertness |
| 1440 × 900 | 2 | 70 | 2 | 2 pointer |
| Loopback assertion | | 1 | 0 | |
| **Total** | **18** | **659** | **84** | **60 safe area, 22 pointer, 2 inertness** |

Zero checks were skipped. All 72 horizontal-overflow checks passed, including measurements of navigation, attachment, and source panels. All 220 sampled target boxes measured at least 44 × 44 CSS pixels. The former 14-scenario sweep returned 505 passes and 58 failures on the same base. The four added mobile phone scenarios contributed 22 safe-area and four pointer failures, all in landscape. The composer recovered pointer access after both the attachment menu and source viewer closed in all 18 scenarios.

## Findings

- At 844 × 390, the citation button begins at x = 38 px with a 44 px left inset. Settings and Account begin at x = 16 px. Account also extends to y = 393 px, past the safe bottom edge at y = 368 px. At 1280 × 800, the simulated Hub taskbar inset cuts across Settings and Account in both renderers.
- At 844 × 390, Close source viewer extends into the synthetic right inset, Open navigation starts at y = −18 px after the drawer closes, and the inset intersects New chat, the navigation footer, and the Photo and File rows. At 800 × 1280 and 1280 × 800, Close source viewer starts at y = 12 px with a 24 px top inset. [Phone landscape source screenshot](e02-phone-landscape-source.png)
- In the 844 × 390 mobile-host fixture, the Camera and Scan QR code buttons both start at x = 33 px with a 44 px left inset. [Mobile landscape attachment screenshot](e02-mobile-landscape-attachment.png)
- The composer received pointer hits through the attachment overlay in 14 scenarios and through the navigation drawer in eight. The source viewer blocked the same hit in all 18 scenarios.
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

Both expanded audit runs agreed on all 743 assertion outcomes.

The full Lab Playwright suite first returned 124 passes and two failures. An isolated replay returned 125 passes and one failure. Both runs skipped zero tests. The classic portrait case failed twice when the navigation overlay's Account button intercepted Add attachment. The assistant landscape case failed the same way on the first run and passed on replay.
