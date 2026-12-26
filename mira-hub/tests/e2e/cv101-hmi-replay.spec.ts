/**
 * CRA-298 (M2 Stage 1 Replay, Risk: R3): Interactive real-Chromium Playwright proof on
 * Pixel 9a portrait (412x915) and wide tablet (1280x800) for Cv101HmiReplayPanel (AC01–AC07),
 * plus regression E2E proofs for Codex R3 F1, F2, F3, F4, F8, and F9.
 *
 * Self-contained ($0, offline, zero LLM): bundles the real interactive Cv101HmiReplayPanel,
 * NotebookActionsMenu, and FactoryLMShell + FactoryLM theme tokens via esbuild and exercises
 * real clicks, double-tap idempotency, Case A vs Case B markers, 2nd-tap drilldown, 3-phrase
 * routing, UUID Hub authorization & denial, storage-failure hold survival, two-tab cross-origin
 * hold reconciliation, and native modal <dialog> Tab/Escape/Back behavior inside FactoryLMShell.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

const HUB = path.resolve(__dirname, "../..");
const TOKENS_CSS = readFileSync(
  path.resolve(HUB, "../packages/factorylm-theme/src/tokens.css"),
  "utf8",
);
const WORKSPACE_CSS = readFileSync(
  path.resolve(HUB, "../packages/factorylm-theme/src/workspace.css"),
  "utf8",
).replace(/@import\s+"\.\/tokens\.css";/, "");

let cachedBundle: string | null = null;

async function getInteractiveBundle(): Promise<string> {
  if (cachedBundle) return cachedBundle;
  const { build } = await import("esbuild");
  const built = await build({
    stdin: {
      resolveDir: HUB,
      loader: "tsx",
      contents: `
        import { createElement, useReducer } from "react";
        import { createRoot } from "react-dom/client";
        import { createShellState, getFixture, PROFILES, shellReducer, type PlatformAdapter } from "@factorylm/interaction";
        import { BACK_EVENT, FactoryLMShell } from "@factorylm/ui";
        import { Cv101HmiReplayPanel } from "@/factorylm-ui/Cv101HmiReplayPanel";
        import { NotebookActionsMenu, NotebookActionsMenuProvider } from "@/factorylm-ui/notebook-actions-menu";
        import { createCv101CaseAFixture, createCv101CaseBFixture } from "@/capabilities/cv101-hmi";

        interface E2eConfig {
          mode?: "standalone" | "hub_no_trace" | "real_shell";
          variant?: "caseA" | "caseB";
          notebookId?: string;
          userId?: string | null;
          tenantId?: string | null;
          assetTag?: string | null;
          assetId?: string | null;
        }
        const cfg: E2eConfig = (window as unknown as { __CV101_CFG__?: E2eConfig }).__CV101_CFG__ ?? {};
        const counters = { silenceCount: 0, onBackCount: 0 };
        (window as unknown as { __CV101_COUNTERS__?: typeof counters }).__CV101_COUNTERS__ = counters;
        (window as unknown as { __CV101_BACK_EVENT__?: string }).__CV101_BACK_EVENT__ = BACK_EVENT;

        function RealShellHarness() {
          const [state, dispatch] = useReducer(
            shellReducer,
            undefined,
            () => createShellState(getFixture("machine-ask"), PROFILES.hub),
          );
          const adapter: PlatformAdapter = {
            attachPhoto: async () => null,
            attachFile: async () => null,
            attachCamera: async () => null,
            scanMachine: async () => null,
            shareArtifact: async () => "cancelled",
            onBack: () => {
              counters.onBackCount += 1;
              return "handled";
            },
          };
          return createElement(
            NotebookActionsMenuProvider,
            null,
            createElement(FactoryLMShell, {
              state,
              dispatch,
              adapter,
              headerActions: createElement(NotebookActionsMenu, { covered: false, build: "e2e" }),
            }),
            createElement(Cv101HmiReplayPanel, {
              enabled: true,
              notebookId: cfg.notebookId ?? "nb-cv101-shell",
              userId: cfg.userId ?? "tech-shell",
              tenantId: cfg.tenantId ?? "11111111-2222-3333-4444-555555555555",
              assetTag: cfg.assetTag ?? "CV-101",
              assetId: cfg.assetId ?? "asset-cv101-uuid",
              onSilenceAudio: () => {
                counters.silenceCount += 1;
              },
            }),
          );
        }

        const root = createRoot(document.getElementById("root")!);
        if (cfg.mode === "real_shell") {
          root.render(createElement(RealShellHarness));
        } else if (cfg.mode === "hub_no_trace") {
          root.render(
            createElement(Cv101HmiReplayPanel, {
              enabled: true,
              notebookId: cfg.notebookId ?? "nb-hub-e2e",
              userId: cfg.userId ?? "tech-hub",
              tenantId: cfg.tenantId ?? "11111111-2222-3333-4444-555555555555",
              assetTag: cfg.assetTag === undefined ? "CV-101" : cfg.assetTag,
              assetId: cfg.assetId === undefined ? "asset-cv101-uuid" : cfg.assetId,
              onSilenceAudio: () => {
                counters.silenceCount += 1;
              },
            }),
          );
        } else {
          const variant = cfg.variant ?? "caseA";
          const trace = variant === "caseB" ? createCv101CaseBFixture() : createCv101CaseAFixture();
          root.render(
            createElement(Cv101HmiReplayPanel, {
              enabled: true,
              notebookId: cfg.notebookId ?? "nb-cv101-e2e",
              userId: cfg.userId ?? "tech-e2e",
              tenantId: cfg.tenantId ?? "tenant-garage-cv101",
              trace,
              onSilenceAudio: () => {
                counters.silenceCount += 1;
              },
            }),
          );
        }
      `,
    },
    bundle: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    platform: "browser",
    alias: {
      "@": path.join(HUB, "src"),
      "@factorylm/interaction": path.resolve(HUB, "../packages/factorylm-interaction/src/index.ts"),
      "@factorylm/ui": path.resolve(HUB, "../packages/factorylm-ui/src/index.ts"),
      react: path.join(HUB, "node_modules/react"),
      "react-dom": path.join(HUB, "node_modules/react-dom"),
    },
    define: {
      "process.env.NODE_ENV": '"production"',
      "process.env.NEXT_PUBLIC_CV101_HMI_ENABLED": '"true"',
      "process.env.NEXT_PUBLIC_CV101_HMI_ALLOWED_TENANTS": '""',
    },
    banner: {
      js: 'var process = { env: { NEXT_PUBLIC_CV101_HMI_ENABLED: "true", NEXT_PUBLIC_CV101_HMI_ALLOWED_TENANTS: "" } };',
    },
  });
  cachedBundle = built.outputFiles[0]!.text;
  return cachedBundle;
}

function buildPageHtml(cfg: Record<string, unknown>, bundle: string): string {
  const safeBundle = bundle.replace(/<\/script/gi, "<\\/script");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${TOKENS_CSS}\n${WORKSPACE_CSS}\nbody{margin:0;}</style></head><body><div id="root"></div><script>window.__CV101_CFG__=${JSON.stringify(cfg)};</script><script>${safeBundle}</script></body></html>`;
}

async function mountVariant(page: import("@playwright/test").Page, variant: "caseA" | "caseB") {
  const bundle = await getInteractiveBundle();
  await page.setContent(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${TOKENS_CSS}\n${WORKSPACE_CSS}\nbody{margin:0;}</style></head><body><div id="root"></div></body></html>`,
  );
  await page.evaluate((v) => {
    (window as unknown as { __CV101_CFG__?: Record<string, unknown> }).__CV101_CFG__ = {
      mode: "standalone",
      variant: v,
    };
  }, variant);
  await page.addScriptTag({ content: bundle });
}

for (const vp of [
  { name: "Pixel 9a portrait (412x915)", width: 412, height: 915 },
  { name: "Wide tablet (1280x800)", width: 1280, height: 800 },
]) {
  test(`AC01–AC07 interactive replay, chrome, 48px targets & focus return on ${vp.name}`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });

    // Case A: double-tap Ask MIRA -> single dialog, visible non-hidden chrome, 2 markers + 2nd-tap drilldown.
    await mountVariant(page, "caseA");
    const trigger = page.getByTestId("cv101-ask-mira-trigger");
    await trigger.dblclick();
    await expect(page.getByTestId("cv101-hmi-panel")).toHaveCount(1);
    await expect(page.locator("dialog[open][data-testid='cv101-hmi-dialog']")).toHaveCount(1);

    for (const id of [
      "cv101-header-asset",
      "cv101-provenance-badge",
      "cv101-ai-disclosure",
      "cv101-alarms-strip",
      "cv101-stop-btn",
      "cv101-close-btn",
    ]) {
      await expect(page.getByTestId(id)).toBeVisible();
    }

    const stopBox = await page.getByTestId("cv101-stop-btn").boundingBox();
    const closeBox = await page.getByTestId("cv101-close-btn").boundingBox();
    expect(stopBox?.height ?? 0).toBeGreaterThanOrEqual(48);
    expect(closeBox?.height ?? 0).toBeGreaterThanOrEqual(48);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);

    await page.getByTestId("cv101-quick-why").click();
    await expect(page.getByTestId("cv101-marker-drive_command")).toBeVisible();
    await expect(page.getByTestId("cv101-marker-output_zero_hz")).toBeVisible();
    await page.getByTestId("cv101-marker-drive_command").click();
    await expect(page.getByTestId("cv101-marker-drilldown")).toBeVisible();
    await expect(page.getByTestId("cv101-drilldown-eventId")).toHaveText("evt-cv101-cmd-stop-001");
    await expect(page.getByTestId("cv101-drilldown-unit")).toHaveText("cmd_word");

    // PE-01 screen-label honesty (AC04).
    await page.getByTestId("cv101-quick-eye").click();
    await expect(page.getByTestId("cv101-pe01-badge")).toHaveAttribute("data-highlighted", "true");
    await expect(page.getByTestId("cv101-answer-text")).not.toContainText("PE-101");

    // "Stop the belt" refusal vs "Stop" silence hold (AC05).
    await page.getByTestId("cv101-question-input").fill("Stop the belt");
    await page.getByTestId("cv101-question-submit").click();
    await expect(page.getByTestId("cv101-answer-text")).toHaveText(
      "I can't stop this machine. No command was sent.",
    );

    await page.getByTestId("cv101-stop-btn").click();
    await expect(page.getByTestId("cv101-alarms-text")).toHaveText(
      "MIRA is silent. No machine command was sent.",
    );
    await expect(page.getByTestId("cv101-clear-local-hold")).toBeVisible();
    await page.getByTestId("cv101-clear-local-hold").click();

    // Close returns focus to Ask MIRA trigger (AC01).
    await page.getByTestId("cv101-close-btn").click();
    await expect(page.getByTestId("cv101-hmi-panel")).toHaveCount(0);
    await expect(trigger).toBeFocused();

    // Case B: Stop command removed -> 0 drive_command markers, 0 Hz marker present, no stop-command prose.
    await mountVariant(page, "caseB");
    await page.getByTestId("cv101-ask-mira-trigger").click();
    await page.getByTestId("cv101-quick-why").click();
    await expect(page.getByTestId("cv101-marker-drive_command")).toHaveCount(0);
    await expect(page.getByTestId("cv101-marker-output_zero_hz")).toBeVisible();
    const caseBText = (await page.getByTestId("cv101-answer-text").textContent()) ?? "";
    expect(caseBText).not.toMatch(/stop command|commanded|operator|photoeye|pe-01|pe-101|fault/i);
  });
}

test("F1: authenticated UUID tenant without trace override answers on CV-101 and denies without fixture on unauthorized scope", async ({
  page,
}) => {
  const bundle = await getInteractiveBundle();
  const uuidTenant = "11111111-2222-3333-4444-555555555555";

  // 1. Authorized CV-101 notebook under an authenticated UUID tenant (no trace prop).
  await page.setContent(
    buildPageHtml(
      {
        mode: "hub_no_trace",
        notebookId: "nb-uuid-cv101",
        userId: "user-uuid-1",
        tenantId: uuidTenant,
        assetTag: "CV-101",
        assetId: "asset-uuid-cv101",
      },
      bundle,
    ),
  );
  await page.getByTestId("cv101-ask-mira-trigger").click();
  await page.getByTestId("cv101-quick-why").click();
  await expect(page.getByTestId("cv101-marker-drive_command")).toBeVisible();
  await expect(page.getByTestId("cv101-marker-output_zero_hz")).toBeVisible();

  await page.getByTestId("cv101-stop-btn").click();
  await expect(page.getByTestId("cv101-alarms-text")).toHaveText(
    "MIRA is silent. No machine command was sent.",
  );
  await page.getByTestId("cv101-question-input").fill("There is smoke at the motor!");
  await page.getByTestId("cv101-question-submit").click();
  await expect(page.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");

  // 2. Unauthorized CV-200 notebook under the same UUID tenant -> explicit denial, zero fixture data, Stop still works.
  await page.setContent(
    buildPageHtml(
      {
        mode: "hub_no_trace",
        notebookId: "nb-uuid-cv200",
        userId: "user-uuid-1",
        tenantId: uuidTenant,
        assetTag: "CV-200",
        assetId: "20000000-0002-0000-0000-000000000007",
      },
      bundle,
    ),
  );
  await page.getByTestId("cv101-ask-mira-trigger").click();
  await expect(page.getByTestId("cv101-scope-denied")).toBeVisible();
  await expect(page.getByTestId("cv101-replica-card")).toHaveCount(0);
  const panelText = (await page.getByTestId("cv101-hmi-panel").textContent()) ?? "";
  expect(panelText).not.toContain("0.0 Hz");
  expect(panelText).not.toContain("enterprise.home_garage");

  await page.getByTestId("cv101-stop-btn").click();
  await expect(page.getByTestId("cv101-alarms-text")).toHaveText(
    "MIRA is silent. No machine command was sent.",
  );
  const silenceCount = await page.evaluate(
    () => (window as unknown as { __CV101_COUNTERS__?: { silenceCount: number } }).__CV101_COUNTERS__?.silenceCount ?? 0,
  );
  expect(silenceCount).toBeGreaterThanOrEqual(1);
});

test("F2 & F3: Stop never overwrites emergency banner and storage failure retains emergency hold across close/reopen", async ({
  context,
}) => {
  const bundle = await getInteractiveBundle();
  const page = await context.newPage();
  await page.route("http://cv101-f3.local/**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: buildPageHtml(
        {
          mode: "hub_no_trace",
          notebookId: "nb-f3-storage-fail",
          userId: "tech-f3",
          tenantId: "11111111-2222-3333-4444-555555555555",
          assetTag: "CV-101",
          assetId: "asset-cv101",
        },
        bundle,
      ),
    });
  });

  // Force localStorage.setItem to throw QuotaExceededError before the page runs.
  await page.addInitScript(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("QuotaExceededError", "QuotaExceededError");
    };
  });

  await page.goto("http://cv101-f3.local/");
  await page.getByTestId("cv101-ask-mira-trigger").click();
  await page.getByTestId("cv101-question-input").fill("Smoke coming from CV-101 motor!");
  await page.getByTestId("cv101-question-submit").click();

  await expect(page.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  await expect(page.getByTestId("cv101-hold-persistence-warning")).toBeVisible();

  // F2: Pressing Stop must NOT replace emergency warning with silence banner.
  await page.getByTestId("cv101-stop-btn").click();
  await expect(page.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  await expect(page.getByTestId("cv101-answer-text")).toContainText("Emergency hold active");
  await expect(page.getByTestId("cv101-clear-local-hold")).toHaveCount(0);

  // F3: Close and reopen under failing storage -> emergency hold MUST remain active and suppress guidance.
  await page.getByTestId("cv101-close-btn").click();
  await page.getByTestId("cv101-ask-mira-trigger").click();
  await expect(page.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  await page.getByTestId("cv101-quick-why").click();
  await expect(page.getByTestId("cv101-answer-text")).toHaveAttribute("data-answer-kind", "held_suppressed");
  await expect(page.getByTestId("cv101-answer-text")).toContainText("Emergency hold active");
  await page.close();
});

test("F4 & F8: two same-origin tabs preserve emergency hold and isolate local Stop holds by technician user", async ({
  context,
}) => {
  const bundle = await getInteractiveBundle();
  await context.route("http://cv101-tabs.local/**", async (route) => {
    const url = new URL(route.request().url());
    const userId = url.searchParams.get("user") ?? "tech-A";
    const notebookId = url.searchParams.get("nb") ?? "nb-shared-tabs";
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: buildPageHtml(
        {
          mode: "hub_no_trace",
          notebookId,
          userId,
          tenantId: "11111111-2222-3333-4444-555555555555",
          assetTag: "CV-101",
          assetId: "asset-cv101",
        },
        bundle,
      ),
    });
  });

  // F4: Tab A raises emergency; Tab B cannot answer normal turns or overwrite/clear emergency via Stop/Resume.
  const tabA = await context.newPage();
  const tabB = await context.newPage();
  await tabA.goto("http://cv101-tabs.local/?nb=nb-f4&user=tech-A");
  await tabB.goto("http://cv101-tabs.local/?nb=nb-f4&user=tech-A");

  await tabA.getByTestId("cv101-ask-mira-trigger").click();
  await tabB.getByTestId("cv101-ask-mira-trigger").click();

  await tabA.getByTestId("cv101-question-input").fill("Fire at the conveyor drive!");
  await tabA.getByTestId("cv101-question-submit").click();
  await expect(tabA.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");

  // Tab B reconciles via storage event + turn pre-reconciliation.
  await tabB.getByTestId("cv101-quick-why").click();
  await expect(tabB.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  await expect(tabB.getByTestId("cv101-answer-text")).toHaveAttribute("data-answer-kind", "held_suppressed");

  await tabB.getByTestId("cv101-stop-btn").click();
  await expect(tabB.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  await expect(tabB.getByTestId("cv101-clear-local-hold")).toHaveCount(0);

  // Reload Tab A -> emergency record survived intact.
  await tabA.reload();
  await tabA.getByTestId("cv101-ask-mira-trigger").click();
  await expect(tabA.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");

  // F8: Local Stop hold by tech-A is NOT inherited or clearable by tech-B on the same notebook/browser.
  await tabA.goto("http://cv101-tabs.local/?nb=nb-f8&user=tech-A");
  await tabA.getByTestId("cv101-ask-mira-trigger").click();
  await tabA.getByTestId("cv101-stop-btn").click();
  await expect(tabA.getByTestId("cv101-alarms-text")).toHaveText(
    "MIRA is silent. No machine command was sent.",
  );

  await tabB.goto("http://cv101-tabs.local/?nb=nb-f8&user=tech-B");
  await tabB.getByTestId("cv101-ask-mira-trigger").click();
  await expect(tabB.getByTestId("cv101-clear-local-hold")).toHaveCount(0);
  await expect(tabB.getByTestId("cv101-alarms-text")).toContainText("Alarms: None active");

  // Reloading as tech-A restores tech-A's own local hold and allows tech-A to Resume.
  await tabA.reload();
  await tabA.getByTestId("cv101-ask-mira-trigger").click();
  await expect(tabA.getByTestId("cv101-alarms-text")).toHaveText(
    "MIRA is silent. No machine command was sent.",
  );
  await expect(tabA.getByTestId("cv101-clear-local-hold")).toBeVisible();
  await tabA.getByTestId("cv101-clear-local-hold").click();
  await expect(tabA.getByTestId("cv101-alarms-text")).toContainText("Alarms: None active");

  await tabA.close();
  await tabB.close();
});

test("F9: real FactoryLMShell + More menu native <dialog> traps Tab and handles Escape & Back without navigating away", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const bundle = await getInteractiveBundle();
  await page.setContent(buildPageHtml({ mode: "real_shell" }, bundle));

  // Open via More menu inside real FactoryLMShell.
  const moreBtn = page.getByTestId("notebook-more");
  await expect(moreBtn).toBeVisible();
  await moreBtn.click();
  await page.getByTestId("notebook-more-item-cv101-hmi").click();

  const dialog = page.locator("dialog[open][data-testid='cv101-hmi-dialog']");
  await expect(dialog).toHaveCount(1);
  await expect(page.getByTestId("cv101-hmi-panel")).toBeVisible();

  // Tab navigation stays inside the native modal <dialog> and never escapes to underlying shell controls.
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press("Tab");
    const insideDialog = await page.evaluate(() => {
      const dlg = document.querySelector("dialog[open][data-testid='cv101-hmi-dialog']");
      return Boolean(dlg && document.activeElement && dlg.contains(document.activeElement));
    });
    expect(insideDialog).toBe(true);
  }

  // Escape dismisses ONLY the replay, silences audio, never calls adapter.onBack(), and returns focus to More.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("cv101-hmi-panel")).toHaveCount(0);
  await expect(moreBtn).toBeFocused();
  const afterEscape = await page.evaluate(
    () =>
      (window as unknown as { __CV101_COUNTERS__?: { silenceCount: number; onBackCount: number } })
        .__CV101_COUNTERS__,
  );
  expect(afterEscape?.silenceCount).toBe(1);
  expect(afterEscape?.onBackCount).toBe(0);

  // Reopen via More and dispatch FactoryLMShell BACK_EVENT ("factorylm:back") -> closes ONLY replay, not shell.
  await moreBtn.click();
  await page.getByTestId("notebook-more-item-cv101-hmi").click();
  await expect(dialog).toHaveCount(1);

  await page.evaluate(() => {
    const evName =
      (window as unknown as { __CV101_BACK_EVENT__?: string }).__CV101_BACK_EVENT__ ??
      "factorylm:back";
    document.dispatchEvent(new Event(evName, { bubbles: true, cancelable: true }));
  });
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("cv101-hmi-panel")).toHaveCount(0);
  await expect(moreBtn).toBeFocused();
  const afterBack = await page.evaluate(
    () =>
      (window as unknown as { __CV101_COUNTERS__?: { silenceCount: number; onBackCount: number } })
        .__CV101_COUNTERS__,
  );
  expect(afterBack?.silenceCount).toBe(2);
  expect(afterBack?.onBackCount).toBe(0);
});
