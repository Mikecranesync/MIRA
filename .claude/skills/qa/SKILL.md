---
name: qa
description: "QA against a deployed environment. Use when asked to run QA or a Playwright/E2E spec, verify a deploy, or regression-check the live site. Confirms the latest commit is actually live before trusting a failure, then reports pass/skip/fail counts."
---

> **Guidance loads automatically; actions ask first.** Checking which build is live is read-only. Running a spec against a deployed environment needs the user's go-ahead naming the environment, and posting to a GitHub issue needs them to confirm the drafted text.

# qa

Run an E2E/Playwright spec against a deployed environment **without** the recurring false negative where the spec fails only because the deploy hadn't landed. The fix is one extra step at the front: prove the build is live before you trust a failure.

## Why this exists

QA specs were repeatedly diagnosed as "VPS not deployed" — the spec ran against stale prod, failed, and the failure looked like a regression. A failure against a stale deploy is **inconclusive**, not a finding (see `.claude/rules/debugging-conventions.md` §2).

## The loop

1. **Confirm the build is live FIRST.** Before running any assertion:
   - Get the expected commit: `git rev-parse --short HEAD` (or the PR's merge sha).
   - Probe prod for it — a `/api/health` version field, image age, or a behavioural marker unique to this change.
   - If the live build is older than the change under test → **stop**. The deploy hasn't landed; await it before running the spec, and never trigger a deploy from here. Do NOT report the spec result as a regression.
2. **After the user's go-ahead naming the environment, run the spec against the deployed URL** (not localhost — localhost can't catch deploy regressions). Against production, run only read-only specs; a spec that creates accounts, sends email or touches billing targets staging:
   - Hub proof specs: `mira-hub/tests/e2e/*-proof.spec.ts` (for example `folder-brain-proof.spec.ts`).
   - mira-web visible surfaces: prefer `bun run verify:live` (see "Checking an audited `mira-web` correction" in `.claude/rules/factorylm-unified-ui-cutover.md`).
   - AskMira / kiosk: follow `docs/runbooks/kiosk-askmira-deploy-and-verify.md`.
   - On Windows hosts with Defender, the Playwright CDP/websocket handshake can be blocked — use the documented fallback (`chrome --headless=new --screenshot=...` or the playwright MCP) rather than connectOverCDP.
3. **Report pass / skip / fail counts** explicitly — not "looks good". Quote failing assertions verbatim.
4. **Capture evidence** — screenshot of the green (or red) state to `tools/web-review-runs/<date>-pr-<N>/` or `docs/promo-screenshots/` per the screenshot rule.
5. **Update the linked GitHub issue** — draft the `gh issue comment <N>` text (counts + evidence path), show it to the user, and post only after they confirm. Cross-link the PR ↔ issue both directions.

## Done-when

The spec ran against a confirmed-live build, counts are reported, evidence is saved, and the linked issue is updated.

## What NOT to do

- ❌ Run the spec before confirming the build is live, then call a stale-deploy failure a regression.
- ❌ Verify against localhost and call the deploy verified.
- ❌ Report "QA passed" without the pass/skip/fail counts and a screenshot.
- ❌ Use `connectOverCDP` on a Windows host where Defender blocks it.
