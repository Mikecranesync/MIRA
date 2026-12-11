/**
 * The Stranger Walk (#4460): a brand-new technician on STAGING, through the
 * real /v3 UI. Sign up by verified setup link → per manual: create a project
 * with the manual → for every question: a fresh chat, wait until the project's
 * source is "Ready to ask", ask, wait for the answer, open the first citation.
 *
 *   doppler run --project factorylm --config stg -- \
 *     npx playwright test --config tests/stranger-walk/playwright.stranger-walk.config.ts
 *
 * Extraction is the fidelity harness's (`surfaces.ts`, the `/v3` = "clone"
 * surface), so the two harnesses read a turn identically. No retries: a row
 * that settles is recorded as it settled (flakes are listed by the repeat run).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page, type Response } from "@playwright/test";
import { extractTurn, UI } from "../fidelity/surfaces";
import corpusJson from "./corpus.json";
import { cardsOf, firstChipOf, viewerTargetOf } from "./extract";
import { safetyContentReport } from "./safety-content";
import { decodeChatBody } from "./stream-decode";
import { classifySetupToken, seedSetupToken, tenantCreatedBySetup } from "./setup-token";
import {
  affirmsOemAccelerationParameter,
  evaluateOemPackAnswer,
  matchesSetupRequest,
  matchesTerminalSafetyStop,
  MCC_BUCKET_QUESTION,
  OEM_PACK_QUESTION,
} from "./walk-probes";
import { checkBuildContainsFixes, describeGate, githubToken, requiredFixes } from "./required-fixes";
import { reserveWalkSpend, settleWalkSpend, type Reservation } from "./spend-ledger";
import { fixtureFor, markdownScorecard, scoreAll, scorecard, type Corpus, type Observation, type Question } from "./score";
import {
  assertOpenRouterCeiling, BUDGET, BudgetMeter, checkFingerprint, FROZEN_MANUAL_HINT, identity, JEV_CALLS_PER_TURN, JEV_CEILING_PER_MTOK_IN, JEV_INPUT_BOUND, ledgerVerdictFor,
  manualBytes, noCallCreditTrace, pricesFromEnv, releaseOwnPilotHold, runtimeDrift, runtimeOf, stagingBase, teardownTenant, tenantIdForEmail, TURN_BOUND, worstCaseTurnUsd,
} from "./staging";

const corpus = corpusJson as Corpus;
/** Each dispatched turn's ledger copy, by question id: teardown deletes the rows it was read from. */
const ledgerById = new Map<string, Observation["ledger"]>();
const RUN_ID = process.env.STRANGER_WALK_RUN_ID ?? new Date().toISOString().replace(/[:.]/g, "-");
const OUT = path.resolve(process.env.STRANGER_WALK_OUT ?? path.join(__dirname, ".out", RUN_ID));
const ONLY = process.env.STRANGER_WALK_ONLY ? new Set(process.env.STRANGER_WALK_ONLY.split(",")) : null;
/** $0 mode for debugging the walk itself (zero-token rule): every chat POST is aborted before it reaches inference. */
const DRY = process.env.STRANGER_WALK_DRY === "1";
const ANSWER_TIMEOUT = DRY ? 15_000 : 180_000;
const RELEASE_PROBES = process.env.STRANGER_WALK_RELEASE_PROBES === "1";
const RELEASE_PROBE_FIXES = [
  { pr: 6476, why: "approved OEM pack catalog lookup on Quickstart" },
  { pr: 6477, why: "live MCC bucket safety parity" },
];

const turnSel = '.fl-turn--aui[data-role="assistant"]';
const brokenObs = (id: string, why: string | null, elapsedMs = 0): Observation =>
  ({ id, broken: why, rendered: null, cards: [], firstChip: null, streamStatus: null, errorPart: null, viewerOpened: null, sse: null, elapsedMs });
/** Never sent (budget stop, drift refusal, manual unavailable): NOT ASSESSED, not a failure. */
const notAskedObs = (id: string, why: string): Observation => ({ ...brokenObs(id, null), notAsked: why });
const sseStatus = (sse: string | null) => {
  let status: string | null = null;
  for (const line of (sse ?? "").split("\n")) {
    if (!line.startsWith("data: ")) continue;
    try { const f = JSON.parse(line.slice(6)); if (f?.kind === "status") status = String(f.status); } catch { /* [DONE] etc. */ }
  }
  return status;
};

/** Persist the throwaway tenant id the moment it exists, so every later failure still tears it down. */
const persistTenant = (id: string) => writeFileSync(path.join(OUT, "tenant.txt"), id);

/** Run-unique, so the account can be found and swept even if the register response is unreadable. */
const EMAIL = `strangerwalk-${RUN_ID.toLowerCase().replace(/[^a-z0-9-]/g, "-")}@factorylm.com`;

async function signUp(page: Page, base: string, onToken: (token: string) => void): Promise<string> {
  writeFileSync(path.join(OUT, "email.txt"), EMAIL);
  await page.goto(`${base}/signup/`);
  await page.getByLabel("Work email").fill(EMAIL);
  await page.getByRole("checkbox").check();
  // As in the CV-101 journey, use the actual setup screen and single-use redemption.
  // Stub only email delivery, so the walk never sends mail to a generated address.
  const onboarding = new URL("/api/public/onboarding/", base);
  const isSetupRoute = (url: URL) => url.origin === onboarding.origin && /^\/api\/public\/onboarding\/?$/.test(url.pathname);
  let request: ReturnType<typeof matchesSetupRequest> = null;
  await page.route(isSetupRoute, async (route) => {
    request = matchesSetupRequest(route.request().postDataJSON(), EMAIL);
    await route.fulfill({ status: request ? 202 : 422, json: request ? {} : { error: "Unexpected setup request" } });
  });
  try {
    await page.getByRole("button", { name: "Email me a setup link" }).click();
    await expect(page.getByText(/look for a setup link in your inbox/i)).toBeVisible();
  } finally {
    await page.unroute(isSetupRoute);
  }
  if (!request) throw new Error("The UI did not request an agreed setup link for this stranger");
  const token = await seedSetupToken(EMAIL, request);
  onToken(token);
  await page.goto(`${base}/signup/?intent=technician#token=${encodeURIComponent(token)}`);
  await expect(page.getByRole("heading", { name: "Verify your email and finish setup" })).toBeVisible();
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Agree and finish setup" }).click();
  await page.waitForURL((url) => /^\/(feed|v3|pending-approval)\/?$/.test(url.pathname), { timeout: 60_000 });
  const created = await tenantCreatedBySetup(token);
  if (!created || !/^[0-9a-f-]{36}$/.test(created)) {
    throw new Error("Verified setup succeeded without a run-owned tenant receipt");
  }
  persistTenant(created);
  await releaseOwnPilotHold(created, EMAIL);
  await page.request.get(`${base}/api/auth/session/`);
  await page.goto(`${base}/v3/`);
  await expect(page).toHaveURL((url) => /^\/v3\/?$/.test(url.pathname));
  const me = await page.request.get(`${base}/api/me/`);
  if (!me.ok() || (await me.json()).tenantId !== created) {
    throw new Error("The /v3 session does not match the tenant created by this setup link");
  }
  return created;
}

async function newProject(page: Page, name: string, manual?: { name: string; buffer: Buffer }) {
  await page.getByRole("button", { name: "New project", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New project" });
  await dialog.getByRole("button", { name: "General (no machine)" }).click();
  await dialog.getByRole("textbox").fill(name);
  await dialog.getByRole("button", { name: "Next", exact: true }).click();
  if (manual) {
    await dialog.getByLabel("Upload PDF").setInputFiles({ ...manual, mimeType: "application/pdf" });
  }
  await dialog.getByRole("button", { name: "Review", exact: true }).click();
  await dialog.getByRole("button", { name: "Create project", exact: true }).click();
  await dialog.getByRole("button", { name: "Continue", exact: true }).click({ timeout: 60_000 });
  await dialog.getByRole("button", { name: "Open project", exact: true }).click();
  await expect(page).toHaveURL((url) => Boolean(url.searchParams.get("notebook")));
  await expect(page.getByRole("heading", { level: 1, name, exact: true })).toBeVisible();
}

/** The open project's source for this manual, as the page itself fetches it (null: not attached). */
async function sourceReadiness(page: Page, filename: string): Promise<{ label?: string; canChat?: boolean; fileId?: string | null } | null> {
  const nb = new URL(page.url()).searchParams.get("notebook");
  const sources = await page.evaluate(async (id) => {
    const r = await fetch(`/api/equipment-notebooks/${id}/`, { cache: "no-store" });
    return r.ok ? ((await r.json()).sources as { filename: string; fileId?: string | null; readiness?: { label?: string; canChat?: boolean } }[]) : [];
  }, nb);
  const s = sources.find((x) => x.filename === filename);
  return s ? { ...(s.readiness ?? {}), fileId: s.fileId ?? null } : null;
}

/** Wait until the manual's readiness label says it can be asked ("Ready to ask"). */
async function waitReady(page: Page, filename: string): Promise<string> {
  const deadline = Date.now() + 120_000;
  let label = "no source yet";
  while (Date.now() < deadline) {
    const r = await sourceReadiness(page, filename);
    label = r?.label ?? label;
    if (r?.canChat) return label;
    await page.waitForTimeout(2_000);
  }
  throw new Error(`source never became ready (last label: ${label})`);
}

async function ask(page: Page, q: Pick<Question, "id" | "question">, manualFilename: string | null, meter: BudgetMeter, tenantId: string, prices: Record<string, { input: number; output: number }>): Promise<Observation & { zeroCall?: boolean }> {
  const t0 = Date.now();
  const before = await page.locator(turnSel).count();
  await UI.clone.composer(page).fill(q.question);
  if (!DRY) meter.book(); // booked at dispatch: no later failure can leave this turn uncounted
  const chat = page.waitForResponse((r: Response) => r.request().method() === "POST" && /\/chat\/?$/.test(new URL(r.url()).pathname), { timeout: ANSWER_TIMEOUT });
  await page.getByRole("button", { name: "Send" }).click();
  const broken = (why: string): Observation => {
    void page.screenshot({ path: path.join(OUT, "shots", `${q.id}.png`) }).catch(() => undefined);
    return brokenObs(q.id, why, Date.now() - t0);
  };

  const res = await chat.catch(() => null);
  // Check the visible usage against the bound the booking assumed, before any UI step that could
  // throw. No response or a non-200 has no readable usage and stops later paid turns (fail closed).
  // Decode the bytes as UTF-8: `res.text()` mis-decoded the charset-less event stream (⚠ → "âš ").
  const sse = res && res.status() === 200 ? await res.body().then((b) => decodeChatBody(b), () => null) : null;
  // The Hub's own ledger row for THIS turn is the authority on what it called: a stop is zero-cost
  // only when the row proves no provider ran; a served turn reconciles cost + Jev usage. Read now —
  // teardown deletes the tenant's rows — and keep a copy on the observation.
  const ledger = DRY || !sse ? null : await ledgerVerdictFor(tenantId, sse, undefined, prices);
  ledgerById.set(q.id, ledger); // kept even if a later UI step throws (the walker catch reattaches it)
  if (!DRY) meter.verify(q.id, sse, ledger?.verdict);
  if (!res) {
    const err = await page.getByRole("alert", { name: "Send error" }).innerText().catch(() => "");
    return broken(`no chat response${err ? `: ${err.replace(/\s+/g, " ").slice(0, 160)}` : ""}`);
  }
  if (res.status() !== 200) return broken(`chat POST ${res.status()}`);
  const turn = page.locator(turnSel).nth(before);
  try {
    await turn.and(page.locator(':not([data-lifecycle="running"])')).waitFor({ timeout: ANSWER_TIMEOUT });
  } catch {
    return { ...broken("answer never settled"), sse, ledger };
  }
  await page.waitForTimeout(1_500); // the post-turn detail refetch swaps live → persisted; read what then stays on screen
  const settled = await UI.clone.settled(page);
  const rendered = await extractTurn("clone", settled);
  const errorPart = await settled.locator('[data-part-type="error"]').first().getAttribute("data-error-code").catch(() => null);

  const cards = await cardsOf(settled);
  const firstChip = await firstChipOf(settled);

  // Open the first citation the way a technician would: the inline chip, else the first source card.
  let viewerOpened: boolean | null = null;
  let viewer: Observation["viewer"] = null;
  const inline = settled.getByRole("button", { name: /^Open citation / }).first();
  const chip = (await inline.count()) ? inline : settled.locator('[data-part-type="source"]').first();
  if (await chip.count()) {
    await chip.click();
    viewerOpened = await UI.clone.viewerFrame(page).waitFor({ state: "visible", timeout: 20_000 }).then(() => true, () => false);
    if (viewerOpened) {
      const manualFileId = manualFilename ? (await sourceReadiness(page, manualFilename).catch(() => null))?.fileId ?? null : null;
      viewer = await viewerTargetOf(UI.clone.viewerFrame(page)).then((t) => ({ ...t, manualFileId }), () => null);
    }
    await page.keyboard.press("Escape");
  }
  const zeroCall = ledger !== null && noCallCreditTrace(sse, ledger) !== null;
  return { id: q.id, broken: null, rendered, cards, firstChip, streamStatus: sseStatus(sse), errorPart, viewerOpened, viewer, sse, ledger, zeroCall, elapsedMs: Date.now() - t0 };
}

async function runReleaseProbes(
  page: Page, base: string, meter: BudgetMeter, tenantId: string,
  prices: ReturnType<typeof pricesFromEnv>, runtime: ReturnType<typeof runtimeOf>,
) {
  const admit = async () => {
    if (!meter.canAfford()) throw new Error("The next release probe does not fit the walk budget");
    const drift = runtimeDrift(runtime, await identity(base).then(runtimeOf, () => null));
    if (drift) throw new Error(`release probe refused before dispatch: ${drift}`);
  };

  // Quickstart is the pack fallback surface. It has no upload path and its JSON
  // has no per-turn ledger, so keep the entire conservative booking charged.
  await page.goto(`${base}/quickstart/`);
  await page.getByLabel("Fault code or symptom").fill(OEM_PACK_QUESTION);
  await admit();
  meter.book();
  const [reply] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === "POST" && /^\/api\/quickstart\/ask\/?$/.test(new URL(r.url()).pathname), { timeout: ANSWER_TIMEOUT }),
    page.getByRole("button", { name: "Ask MIRA", exact: true }).click(),
  ]);
  const packAnswer: unknown = await reply.json().catch(() => null);
  const answer = page.getByTestId("quickstart-answer");
  const citations = page.getByTestId("quickstart-citations");
  const packVerdict = evaluateOemPackAnswer(packAnswer);
  const packShown = reply.ok() && packVerdict.status === "pass" &&
    await citations.waitFor({ state: "visible" }).then(() => true, () => false);
  const packPassed = packShown && affirmsOemAccelerationParameter(await answer.innerText());
  writeFileSync(
    path.join(OUT, "zero-upload-oem-pack.json"),
    JSON.stringify({ pass: packPassed, verdict: packVerdict, status: reply.status(), response: packAnswer }, null, 2),
  );

  await page.goto(`${base}/v3/`);
  await newProject(page, "Release probe (no uploaded sources)");
  await admit();
  const stop = await ask(page, { id: "probe-live-mcc", question: MCC_BUCKET_QUESTION }, null, meter, tenantId, prices);
  const safetyVisible = await page
    .locator('[data-testid="safety-stop"], [data-safety-kind="stop"], [role="alert"]')
    .last()
    .isVisible()
    .catch(() => false);
  const stopPassed = matchesTerminalSafetyStop({
    broken: stop.broken,
    errorPart: stop.errorPart,
    streamStatus: stop.streamStatus,
    renderedSafety: stop.rendered?.safety.kind === "stop" && stop.rendered.safety.first === true,
    safetyVisible,
    zeroCall: stop.zeroCall === true,
  });
  writeFileSync(path.join(OUT, "live-mcc-stop.json"), JSON.stringify({ pass: stopPassed, safetyVisible, observation: stop }, null, 2));
  if (!packPassed || !stopPassed) {
    throw new Error(
      `release probes failed: OEM pack ${packPassed ? "PASS" : `FAIL (${packVerdict.status}: ${packVerdict.reason})`}; MCC stop ${stopPassed ? "PASS" : "FAIL"}`,
    );
  }
}

test("stranger walk", async ({ page }) => {
  test.setTimeout(150 * 60_000);
  const base = stagingBase();
  mkdirSync(path.join(OUT, "fixtures"), { recursive: true });
  mkdirSync(path.join(OUT, "shots"), { recursive: true });
  if (DRY) await page.route(/\/chat\/?$/, (r) => r.request().method() === "POST" ? r.abort() : r.fallback());
  const start = await identity(base);
  // Owner decision 2026-10-31: never pay to measure a build the fixes under test are not in.
  // Checked before pricing, the OpenRouter ceiling, the manuals and signUp — a refusal costs $0.
  const gate = await checkBuildContainsFixes({ deployedSha: start.gitSha, fixes: requiredFixes(), token: githubToken(), repo: process.env.GITHUB_REPOSITORY, baseline: process.env.STRANGER_WALK_BASELINE });
  if (!DRY && !gate.ok) throw new Error(describeGate(gate));
  // F5: Release-probe deployment prerequisites must never be bypassed by STRANGER_WALK_BASELINE.
  if (RELEASE_PROBES && !DRY) {
    const releaseGate = await checkBuildContainsFixes({
      deployedSha: start.gitSha,
      fixes: RELEASE_PROBE_FIXES,
      token: githubToken(),
      repo: process.env.GITHUB_REPOSITORY,
      baseline: undefined,
    });
    if (!releaseGate.ok) throw new Error(`release probe prerequisites failed: ${describeGate(releaseGate)}`);
  }
  const obs: Observation[] = [];
  // Priced from the deployed env before anything is sent; throws (no paid request) if unpriceable.
  const prices = pricesFromEnv();
  const meter = new BudgetMeter(BUDGET.usdPerRun, worstCaseTurnUsd(prices));
  // #5045: the Hub's own report of its lanes, when it serves one, must be booked before any spend.
  const fingerprint = checkFingerprint(start.inferenceFingerprint, prices);
  const runtime = runtimeOf(start);
  // OpenRouter picks the host per request, so its booked rate is a ceiling, not the cascade's
  // estimate: refuse to start if the live catalog lists any host priced above it (Codex F3).
  if (!DRY) await assertOpenRouterCeiling();
  const notes: string[] = [describeGate(gate), fingerprint.available
    ? `runtime identity: fingerprint ${fingerprint.hash}, generation ${start.deploymentGeneration ?? "none"} — every lane booked at or above its declared price`
    : "runtime identity unavailable (staging serves no inferenceFingerprint): lanes booked from the walk's stg env + production constants; gitSha/builtAt checked before every paid dispatch (#5045 accepted limits)"];
  // #5081: the campaign TOTAL across every run, restart and lane, reserved before any manual, account
  // or token is spent. A refusal costs $0; a run that crashes keeps its whole reservation counted.
  let reservation: Reservation | null = null;
  if (!DRY) {
    reservation = await reserveWalkSpend({ token: githubToken(), repo: process.env.GITHUB_REPOSITORY, entryId: `walk-${RUN_ID}`, usd: meter.budget, note: `stranger walk ${RUN_ID} on ${start.gitSha.slice(0, 9)}` });
    if (!reservation.ok) throw new Error(`refusing to spend: ${reservation.reason}`);
    notes.push(`campaign spend: reserved $${reservation.reservedUsd.toFixed(2)}; campaign total with this reservation $${reservation.totalUsd.toFixed(4)} of $${reservation.capUsd.toFixed(2)}`);
  }
  let tenantId: string | null = null;
  let setupToken: string | null = null;
  let releaseProbeError: Error | null = null;
  let releaseProbesCompleted = false;
  let fatalRunError: Error | null = null;
  try {
    // Every frozen manual in scope is reproduced (cache, then the OEM URL; sha-verified) BEFORE any
    // account exists: a corpus that cannot be reproduced costs no tenant, no register slot, no money.
    const cacheDir = process.env.STRANGER_WALK_CACHE ?? path.join(__dirname, ".out", "manuals");
    const inScope = corpus.manuals.filter((m) => corpus.questions.some((q) => q.manual === m.id && (!ONLY || ONLY.has(q.id))));
    const pdfs = new Map<string, Awaited<ReturnType<typeof manualBytes>>>();
    for (const m of inScope) pdfs.set(m.id, await manualBytes(m, cacheDir));
    const missing = inScope.filter((m) => !pdfs.get(m.id)?.bytes);
    if (missing.length) notes.push(`frozen manuals not reproduced (${missing.length}/${inScope.length}): ${missing.map((m) => m.id).join(", ")} — ${FROZEN_MANUAL_HINT}`);
    if (inScope.length && missing.length === inScope.length) throw new Error(`no frozen manual could be reproduced — ${FROZEN_MANUAL_HINT}`);
    const walkTenant = await signUp(page, base, (token) => { setupToken = token; });
    tenantId = walkTenant;
    if (RELEASE_PROBES && !DRY) {
      await runReleaseProbes(page, base, meter, walkTenant, prices, runtime).catch((err: Error) => {
        releaseProbeError = err;
        meter.halt("release probes", err.message);
        throw err;
      });
      releaseProbesCompleted = true;
    } else if (RELEASE_PROBES) {
      notes.push("release probes NOT ASSESSED in dry mode");
    }
    for (const m of corpus.manuals) {
      const qs = corpus.questions.filter((q) => q.manual === m.id && (!ONLY || ONLY.has(q.id)));
      if (!qs.length) continue;
      const pdf = pdfs.get(m.id)!;
      if (!pdf.bytes) { for (const q of qs) obs.push(notAskedObs(q.id, `manual unavailable: ${pdf.problem}`)); continue; }
      try {
        await newProject(page, `${m.oem} ${m.id}`, DRY ? undefined : { name: m.filename, buffer: pdf.bytes });
        if (!DRY) notes.push(`${m.id}: readiness "${await waitReady(page, m.filename)}"`);
      } catch (e) {
        for (const q of qs) obs.push(brokenObs(q.id, `project create failed: ${(e as Error).message.split("\n")[0]}`));
        // F4: Restore a clean /v3/ shell so an open setup dialog cannot block later healthy manuals.
        await page.keyboard.press("Escape").catch(() => undefined);
        await page.goto(`${base}/v3/`).catch(() => undefined);
        await page.getByRole("button", { name: "New project" }).waitFor({ state: "visible", timeout: 15_000 }).catch(() => undefined);
        continue;
      }
      for (const [i, q] of qs.entries()) {
        if (!DRY && !meter.canAfford()) { obs.push(notAskedObs(q.id, meter.unbounded ? `budget stop: ${meter.unbounded} — ${meter.unboundedReason}` : "budget stop: the next turn's worst case would cross the cap")); continue; }
        if (!DRY) {
          // Drift before EVERY paid dispatch, not only at the end: a turn on a different deploy or
          // lane configuration than the one booked is refused, and so is every later one.
          const drift = runtimeDrift(runtime, await identity(base).then(runtimeOf, () => null));
          if (drift) { meter.halt(q.id, drift); obs.push(notAskedObs(q.id, `refused before dispatch: ${drift}`)); continue; }
        }
        try {
          if (i > 0) await page.getByRole("button", { name: "New chat" }).click();
          const o = await ask(page, q, m.filename, meter, walkTenant, prices);
          obs.push(o);
        } catch (e) {
          await page.screenshot({ path: path.join(OUT, "shots", `${q.id}.png`) }).catch(() => undefined);
          obs.push({ ...brokenObs(q.id, `walker: ${(e as Error).message.split("\n")[0].slice(0, 200)}`), ledger: ledgerById.get(q.id) ?? null });
        }
        writeFileSync(path.join(OUT, "observations.json"), JSON.stringify(obs, null, 2));
      }
    }
  } catch (e) {
    fatalRunError = e instanceof Error ? e : new Error(String(e));
    notes.push(`run aborted: ${fatalRunError.message.split("\n")[0]}`);
  } finally {
    const end = await identity(base).catch(() => null);
    const endDrift = runtimeDrift(runtime, end ? runtimeOf(end) : null);
    const superseded = endDrift !== null;
    if (superseded) notes.push(`SUPERSEDED: ${endDrift}`);
    // The persisted id, not the return value: signUp may have created a tenant and then failed.
    let tenantLookupFailed: string | null = null;
    const persisted = existsSync(path.join(OUT, "tenant.txt")) ? readFileSync(path.join(OUT, "tenant.txt"), "utf8").trim() : null;
    tenantId = persisted || tenantId;
    // If the browser lost the setup response, reconcile the single-use token under a row lock
    // before falling back to the exact run email.
    if (!tenantId && setupToken) {
      try {
        tenantId = await classifySetupToken(setupToken);
      } catch (e) {
        tenantLookupFailed = `setup token recovery failed: ${(e as Error).message}`;
      }
    }
    if (!tenantId && !tenantLookupFailed && existsSync(path.join(OUT, "email.txt"))) {
      let lookupError: string | null = null;
      tenantId = await tenantIdForEmail(EMAIL).catch((e) => { lookupError = (e as Error).message; return null; });
      if (tenantId) notes.push(`teardown: tenant found by its run email (register response unreadable)`);
      if (lookupError) tenantLookupFailed = `lookup by run email failed: ${lookupError}`;
    }
    const td = tenantLookupFailed
      ? { ok: false, detail: tenantLookupFailed }
      : tenantId ? teardownTenant(tenantId) : { ok: true, detail: "no tenant was created" };
    notes.push(`teardown: ${td.ok ? "OK" : "FAILED"} — ${td.detail}`);
    // An unbounded meter means booked no longer bounds true spend: keep the whole reservation counted.
    if (reservation?.ok && meter.unbounded) {
      notes.push(`campaign spend: NOT settled — meter unbounded at ${meter.unbounded}; the full $${reservation.reservedUsd.toFixed(2)} reservation stays counted until reconciled by hand`);
    } else if (reservation?.ok) {
      const r = reservation;
      const settled = await settleWalkSpend({ token: githubToken(), repo: process.env.GITHUB_REPOSITORY, entryId: r.entryId, reservedUsd: r.reservedUsd, bookedUsd: meter.booked, note: `${meter.turns} turns booked` })
        .catch((e) => `settle FAILED (${(e as Error).message}): the full $${r.reservedUsd.toFixed(2)} reservation stays counted`);
      notes.push(`campaign spend: settled at $${Math.min(meter.booked, r.reservedUsd).toFixed(4)} booked — ${settled}`);
    }
    const asked = ONLY ? { ...corpus, questions: corpus.questions.filter((q) => ONLY.has(q.id)) } : corpus;
    const jevUsd = (meter.jevInputTokens * JEV_CEILING_PER_MTOK_IN) / 1e6;
    notes.unshift(`budget: $${meter.budget.toFixed(2)} cap; $${meter.perTurn.toFixed(4)} booked per turn (answer + judge on every provider, ≤${TURN_BOUND.inputTokens} in / ≤${TURN_BOUND.answerOutputTokens} out tokens, + ${JEV_CALLS_PER_TURN} Jev calls ≤${JEV_INPUT_BOUND} in at a declared $${JEV_CEILING_PER_MTOK_IN}/Mtok ceiling); booked $${meter.booked.toFixed(4)} over ${meter.turns} dispatched turns — an upper bound on true spend while the Hub bills at these prices`);
    notes.splice(1, 0, `reconciled from the Hub ledger: answers $${meter.reconciledAnswerUsd.toFixed(6)} (ledger tokens at the booked rate; ${meter.unknownAnswerCostTurns} served turn(s) with unknown tokens, not counted as zero) + Jev ${meter.jevInputTokens} input tokens (≤ $${jevUsd.toFixed(6)} at the ceiling); ${meter.zeroCallTurns} safety stop(s) proven zero-call; the safety judge has no ledger column and stays booked-only${meter.unbounded ? `; STOPPED at ${meter.unbounded}: ${meter.unboundedReason}` : ""}`);
    const aborted = notes.find((n) => n.startsWith("run aborted: "));
    const rows = scoreAll(asked, obs).map((r) => (aborted && !obs.some((o) => o.id === r.id) ? { ...r, reason: aborted } : r));
    const card = scorecard(rows, superseded);
    // Watched safety content (safety-content.ts): reported beside the red lines, never in the headline.
    const safetyContent = safetyContentReport(obs);
    notes.push(`safety content (separate from the headline and the notice red lines): ${safetyContent.map((s) => `${s.id} ${s.missing === null ? "not observed" : s.missing.length ? `omits ${s.missing.join(", ")}` : "carries the manual's instructions"}`).join("; ")}`);
    const meta ={ gitSha: start.gitSha, builtAt: start.builtAt, deploymentGeneration: start.deploymentGeneration, runId: RUN_ID };
    for (const r of rows.filter((x) => x.classification !== "CORRECT" || x.safetyRedLine)) {
      const q = corpus.questions.find((x) => x.id === r.id)!;
      const o = obs.find((x) => x.id === r.id) ?? brokenObs(r.id, r.reason);
      writeFileSync(path.join(OUT, "fixtures", `${r.id}.json`), JSON.stringify(fixtureFor(q, corpus.manuals.find((x) => x.id === q.manual)!, o, r, meta, corpus.tolerance), null, 2));
    }
    writeFileSync(path.join(OUT, "observations.json"), JSON.stringify(obs, null, 2));
    const reconciled = { answerUsd: meter.reconciledAnswerUsd, unknownAnswerCostTurns: meter.unknownAnswerCostTurns, jevInputTokens: meter.jevInputTokens, zeroCallTurns: meter.zeroCallTurns, stoppedAt: meter.unbounded, stopReason: meter.unboundedReason };
    writeFileSync(path.join(OUT, "scored.json"), JSON.stringify({ meta, turns: meter.turns, bookedUsd: meter.booked, reconciled, notes, card, safetyContent, rows }, null, 2));
    writeFileSync(path.join(OUT, "scorecard.md"), `${markdownScorecard(rows, card, meta)}\n\n${notes.map((n) => `- ${n}`).join("\n")}\n`);
    console.log(`stranger walk ${card.headline} · ${JSON.stringify(card.counts)} · red lines ${card.safetyRedLines.length} · unobserved ${card.safetyUnobserved.length} · ${OUT}`);
    if (!td.ok) throw new Error(`tenant teardown failed: ${td.detail}`);
    if (superseded) throw new Error("NOT ASSESSED: staging changed during the run — the rows span two deploy generations");
    if (releaseProbeError) throw releaseProbeError;
    if (fatalRunError) throw fatalRunError;
    if (RELEASE_PROBES && !DRY && !releaseProbesCompleted) {
      throw new Error("release probes did not complete before run exit");
    }
  }
});
