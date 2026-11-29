---
name: design-ship-routine
description: Use whenever shipping a visible change to mira-web — a new view, restyled component, copy/layout edit on `/`, `/cmms`, `/pricing`, `/limitations`, etc. Captures the snapshot-before → implement → snapshot-after → PR → merge → deploy → verify-live → screenshot-proof loop with Playwright assertions. Skip only for invisible changes (server logic, routing).
# Manual-only: it ends in a merge, a production deploy and a GitHub comment, each needing a person's go-ahead. Never auto-invoke.
disable-model-invocation: true
---

# design-ship-routine

The routine for shipping any visible mira-web change end-to-end: from "I'm about to edit a UI file" through "the change is live on factorylm.com and verified."

## Why this exists

Three failure modes this prevents:

1. **Shipping unstyled pages** — `head()` references root-relative `/_tokens.css`, etc. If a `serveStatic` mount is missing, the CSS 404s and the page renders with browser defaults. Looks broken on prod.
2. **No visual diff** — without before/after screenshots a reviewer can't see what actually changed; six months later we can't tell what shipped when.
3. **"Looks fine on my machine"** — a deploy that builds + boots is not a deploy that *renders*. The verify step asserts the live DOM has the right markers AND that token colors actually loaded.

## When to invoke

> **Check the UI cutover rule first** (`.claude/rules/factorylm-unified-ui-cutover.md`). The mira-web presentation tree (`mira-web/src/views/`, `mira-web/public/**`) is feature-frozen. New screens and new presentation go into the shared shell (`packages/factorylm-theme/**`, `packages/factorylm-interaction/**`, `packages/factorylm-ui/**`, `apps/factorylm-ui-lab/**`) and the bounded adapter root `mira-web/src/factorylm-ui/**`. Editing a guarded legacy path is allowed only for a qualified exception: the PR body needs the `## Lifecycle guard rationale` section the rule describes, and the guard clears only on an independent Codex review of the exact current head and body. There is no label bypass. If the change is new presentation in a guarded path and no exception applies, stop and ask.

**Use for** the snapshot, verify and proof loop on: a qualified legacy correction under an audited exception, a change to the bounded adapter root, header/footer/nav fixes, and email templates. Everything below about `head()`, Wave-B components and the verification map applies only to such audited legacy corrections.

**Skip** for: server-only logic (no markup change), routing changes that don't alter rendered HTML, copy in robots/sitemap, or alt text only.

## The loop

```
┌─────────────────────────────────────────────────────────┐
│ 1. snapshot:before  → capture local state pre-change   │
│ 2. implement        → TDD if backend; design tokens    │
│ 3. snapshot:after   → capture local state post-change  │
│ 4. PR with screenshots committed to design-history/    │
│ 5. merge            → owner's go-ahead (merge-pr)      │
│ 6. deploy           → owner dispatches deploy-vps.yml  │
│ 7. verify:live      → Playwright assertions + screenshot│
│ 8. if fail → rollback, fix, goto 5                     │
│ 9. if pass → propose issue close + live screenshot     │
└─────────────────────────────────────────────────────────┘
```

## Step-by-step

### 1. Snapshot BEFORE (local)

Boot dev server and capture the current state:

```bash
cd mira-web
PLG_JWT_SECRET=test STRIPE_SECRET_KEY=sk_test STRIPE_WEBHOOK_SECRET=whsec \
NEON_DATABASE_URL=postgresql://x:y@localhost/db RESEND_API_KEY=re_x \
bun run src/server.ts &
# wait for /api/health
bun run snapshot:before http://localhost:3000/<route> <issue-label>
```

`<issue-label>` is the spec ID lowercased (e.g. `so070-cmms`, `so100-home`, `so104-pricing`). The script auto-prefixes today's date and creates `docs/design-history/<date>-<label>/before-{desktop,mobile}.png` (1440×900 + 390×844, full-page).

### 2. Implement

- **Backend changes:** TDD. Write the test for the storage/util layer first, run it red, implement until green. Use dependency-injection (storage interface + in-memory adapter for tests) when the code touches NeonDB, so unit tests skip the `@neondatabase/serverless` Client import bug that breaks the existing test suite.
- **View changes:** new pages go into the shared shell, not `mira-web/src/views/`. For an audited legacy correction only, keep to the existing TypeScript helpers (`head()` + Wave-B components). Don't write static HTML files.
- **Tokens, not hex.** Reference `var(--fl-navy-900)`, never `#1B365D` directly.
- **One H1, no skipped headings, semantic `<label>` even when visually-hidden.**

### 3. Snapshot AFTER (local)

Restart the dev server (so new code is loaded), then:

```bash
bun run snapshot:after http://localhost:3000/<route> <issue-label>
```

This appends `after-{desktop,mobile}.png` to the same `docs/design-history/<date>-<label>/` folder.

### 4. Open PR

Commit the code AND the 4 screenshots together. PR body should reference the visual diff path:

```
## Visual diff
docs/design-history/<date>-<label>/{before,after}-{desktop,mobile}.png
```

Stack PRs cleanly — if the change depends on Wave A+B foundation (`/_tokens.css`, head partial), set the base branch to that PR, not `main`. After parent merges, rebase + retarget to main.

### 5. Merge to main

Hand the PR to `merge-pr`, which needs the user's explicit go-ahead. Keep the title conventional (`feat(web):` / `fix(web):` / `refactor(web):`).

### 6. Deploy

Production deploy is owner-only. The owner dispatches the exact-SHA workflow after the staging receipt exists:

```bash
gh workflow run deploy-vps.yml -f approved_rc_sha=<40-hex> -f approved_release_tag=<vX.Y.Z> -f services=mira-web
```

The agent never SSHes to the VPS and never runs `docker compose` against prd (`docs/environments.md` hard rule 2; `tools/hooks/prod-guard.sh` blocks it). Wait for the owner to confirm the deploy, then run verify:live.

`ensureSchema()` in `mira-web/src/lib/quota.ts` runs DDL at boot. A change that adds or alters a table goes through `apply-migrations.yml` first (dry-run, then apply), and the PR body must call out any boot-time DDL.

### 7. Verify live

```bash
cd mira-web
bun run verify:live https://factorylm.com <surface>
```

Where `<surface>` is one of `home`, `cmms`, `sample`, `legacy-home`, `legacy-cmms`. Surfaces are defined in `mira-web/scripts/verify-deployment.ts` and assert:

- HTTP 200 (rejects 4xx/5xx)
- Required selectors present (e.g. `.fl-hero-h1`, `#fl-magic-form`)
- Forbidden selectors absent (regression markers from legacy markup)
- Computed styles match design tokens (e.g. hero H1 must be `rgb(27, 54, 93)` = `--fl-navy-900`, NOT browser default black — catches the `/_tokens.css` 404 failure mode)
- Live screenshot saved to `docs/design-history/<date>-<label>/live-{desktop,mobile}.png`

Exit code 0 = verified. Non-zero = halt and rollback.

### 8. If verify fails

Don't paper over. Read the failure list:

- "required selector missing: ..." → the deploy didn't include the new view → check the deploy run's SHA and ask the owner to redeploy
- "forbidden selector present" → legacy code still serving → verify the route table, check container actually restarted
- "color = rgb(0, 0, 0) matches forbidden default" → tokens.css 404 → check the `serveStatic` mounts, hit `/_tokens.css` directly to confirm
- "HTTP 5xx" → server boot failed → ask the owner for the container logs

Ask the owner to roll back to the previous release, fix on a new branch, ship through the loop again.

### 9. If verify passes

After a merge your checkout may be on main, so never commit or push there. Put the live screenshots on a new branch:

```bash
git switch -c docs/live-proof-<label> origin/main
git add docs/design-history/<date>-<label>/live-*.png
git commit -m "docs: live verify proof for <issue-label>"
```

Then ask the user before pushing and opening the PR. Draft the issue comment linking the design-history folder and the close, and ask the user before posting either.

## Surface configs (extend as you ship)

Each surface in `verify-deployment.ts` has a config:

```ts
home: {
  path: "/",
  label: "so100-home",
  required: [".fl-hero-h1", ".fl-trust-band", ...],
  forbidden: [".equipment-fade", "#beta-form"],  // legacy markers
  styleAssertions: [
    { selector: ".fl-hero-h1", property: "color", matches: /^rgb\(27,\s*54,\s*93\)$/ },
    { selector: ".fl-hero", property: "background-image", notEqual: ["none"] },
  ],
}
```

Extend this map only for a surface covered by an audited legacy exception. The discipline of writing the assertions BEFORE you ship doubles as a design checklist — what does this page need to be considered correct?

## Tools

| Tool | What | Where |
|------|------|-------|
| `bun run snapshot:before/after` | Playwright capture, pre/post local edits | `mira-web/scripts/design-snapshot.ts` |
| `bun run verify:live` | Playwright assertions + live capture | `mira-web/scripts/verify-deployment.ts` |
| Output dir | All screenshots + verify proof | `docs/design-history/<date>-<label>/` |
| Browser | Bundled Chromium via Playwright | `~/Library/Caches/ms-playwright/` |

## Gotchas

- **Run from `mira-web/` directory.** The dev server and bun scripts assume this cwd.
- **Don't depend on Chrome.app** in the script. Playwright manages its own Chromium.
- **Pre-existing test failures.** `bun test` on full suite shows ~14 failures from `@neondatabase/serverless` Client import — not caused by design changes. Run `bun test src/views/__tests__/ src/lib/__tests__/{head,components,magic-link}.test.ts` to exercise just the design-system surface.
- **Stacked PRs.** If the change builds on a still-open foundation PR (e.g. Wave A+B), `git rebase` onto its branch. After foundation merges, rebase onto main and retarget the PR.

## What NOT to do

- ❌ Skip `snapshot:before` because "you remember what it looked like." Six months later, you won't.
- ❌ Verify against `localhost` and call it shipped. The verify step exists to catch deployment regressions, not local ones.
- ❌ Edit static HTML in `public/*.html` for new pages. Server-render via `renderXxx()` views so the foundation flows through.
- ❌ Inline brand hex codes. Always use `var(--fl-*)` tokens.
- ❌ Open a PR without the screenshot pair committed. The diff isn't reviewable without it.
