# E02 technician viewport audit · January 1, 2027 UTC

**Fail.** On MIRA base `b977ba939ef503d7ace0ad61a09ce49235ca1469`, two local Chromium 147.0.7727.15 runs agreed on all 743 outcomes. Each had 659 passes, 84 failures and zero skips. These reproduce the findings of #6504. No runtime changes are included.

The static Lab used the grounded answer fixture with classic and assistant threads. Each size ran both Hub and mobile host CSS except desktop, which ran Hub only. The runner confirmed synthetic insets and blocked off-origin requests. These measurements cover sampled controls in 18 scenarios. Physical devices and deployed builds remain unverified.

| Viewport | Insets top/right/bottom/left | Safe-area failures | Visible inert panels | Pointer failures | Overflow passes | ≥44 × 44 passes |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 390 × 844 | 24/0/24/0 | 2 | 0 | 0 | 16/16 | 52/52 |
| 844 × 390 | 0/44/22/44 | 40 | 0 | 8 | 16/16 | 52/52 |
| 800 × 1280 | 24/0/32/0 | 8 | 0 | 8 | 16/16 | 52/52 |
| 1280 × 800 | 24/0/84/0 | 10 | 2 | 4 | 16/16 | 44/44 |
| 1440 × 900 | 0/0/0/0 | 0 | 0 | 2 | 8/8 | 20/20 |

- At 1280 × 800, press Escape with mobile navigation visible. The [sidebar](1280x800-mobile-classic-tablet-navigation.png) stays visible with an inert ancestor or its own inert attribute in both thread modes. The screenshot shows visibility. The DOM check establishes inertness.
- At 390 × 844, the Hub navigation opener starts at y=8 inside the 24 px top inset. At 844 × 390, New chat starts at x=16 inside the 44 px left inset. The [source viewer](844x390-hub-classic-source.png) also places Close outside the safe rectangle. Synthetic insets reserve space without drawing a physical cutout.
- Separately, center-point hit tests reached the composer with the attachment menu open 14 times and the navigation drawer open eight times. These checks measure hit testing only. They do not establish that a user typed or sent a message.

## Replay

From the repository root, run the following in one terminal.

```sh
bun install --frozen-lockfile --ignore-scripts
cd apps/factorylm-ui-lab
bun run verify
PORT=14175 bun scripts/preview.ts
```

In another terminal, run from the repository root.

```sh
cd apps/factorylm-ui-lab
bun scripts/e02-viewport-audit.ts http://127.0.0.1:14175 /tmp/e02-results
```

The audit writes results.json and failure screenshots, then exits nonzero for any failed check. The standard Lab suite passed all 126 Playwright tests and 1,885 Bun tests. TypeScript, scoped ESLint, bundle budget, license checks and 56 Python contract tests passed.
