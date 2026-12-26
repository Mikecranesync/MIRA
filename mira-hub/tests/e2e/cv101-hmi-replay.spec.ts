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
        import { createElement, useReducer, useState } from "react";
        import { createRoot } from "react-dom/client";
        import { createShellState, getFixture, PROFILES, shellReducer, type PlatformAdapter } from "@factorylm/interaction";
        import { BACK_EVENT, FactoryLMShell } from "@factorylm/ui";
        import { Cv101HmiReplayPanel } from "@/factorylm-ui/Cv101HmiReplayPanel";
        import { NotebookActionsMenu, NotebookActionsMenuProvider } from "@/factorylm-ui/notebook-actions-menu";
        import {
          CV200_NORTHWIND_ASSET_ID,
          CV200_NORTHWIND_UNS_PATH,
          createCv101CaseAFixture,
          createCv101CaseBFixture,
          createCv101MissingLiveFixture,
          type Cv101ReplayTrace,
        } from "@/capabilities/cv101-hmi";

        interface E2eConfig {
          mode?: "standalone" | "hub_no_trace" | "real_shell" | "dynamic_rerender" | "runtime_config";
          variant?: "caseA" | "caseB" | "missingLive" | "tampered_cv200" | "tampered_uns" | "tampered_plc_bridge";
          notebookId?: string;
          userId?: string | null;
          tenantId?: string | null;
          userRole?: string | null;
          assetTag?: string | null;
          assetId?: string | null;
        }
        const cfg: E2eConfig = (window as unknown as { __CV101_CFG__?: E2eConfig }).__CV101_CFG__ ?? {};
        const counters = { silenceCount: 0, onBackCount: 0 };
        (window as unknown as { __CV101_COUNTERS__?: typeof counters }).__CV101_COUNTERS__ = counters;
        (window as unknown as { __CV101_BACK_EVENT__?: string }).__CV101_BACK_EVENT__ = BACK_EVENT;

        function buildTrace(variant: E2eConfig["variant"], tenantId: string): Cv101ReplayTrace {
          const base = createCv101CaseAFixture(tenantId);
          switch (variant) {
            case "caseB":
              return createCv101CaseBFixture(tenantId);
            case "missingLive":
              return createCv101MissingLiveFixture(tenantId);
            case "tampered_cv200":
              return { ...base, assetId: CV200_NORTHWIND_ASSET_ID, unsPath: CV200_NORTHWIND_UNS_PATH };
            case "tampered_uns":
              return { ...base, unsPath: "enterprise.other_plant.line_9.conveyor_9" };
            case "tampered_plc_bridge":
              return { ...base, sourceSystem: "plc_bridge" };
            default:
              return base;
          }
        }

        function DynamicRerenderHarness() {
          const [state, setState] = useState<{
            variant: E2eConfig["variant"];
            userId: string;
            tenantId: string;
          }>({
            variant: cfg.variant ?? "caseA",
            userId: cfg.userId ?? "tech-A",
            tenantId: cfg.tenantId ?? "11111111-2222-3333-4444-555555555555",
          });
          (window as unknown as { __CV101_UPDATE__?: typeof setState }).__CV101_UPDATE__ = setState;
          const trace = buildTrace(state.variant, state.tenantId);
          return createElement(Cv101HmiReplayPanel, {
            enabled: true,
            notebookId: cfg.notebookId ?? "nb-dynamic",
            userId: state.userId,
            tenantId: state.tenantId,
            assetTag: "CV-101",
            assetId: "asset-cv101",
            trace,
            onSilenceAudio: () => {
              counters.silenceCount += 1;
            },
          });
        }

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
              userRole: cfg.userRole ?? "technician",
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
        } else if (cfg.mode === "dynamic_rerender") {
          root.render(createElement(DynamicRerenderHarness));
        } else if (cfg.mode === "runtime_config") {
          // enabled prop intentionally omitted -> fetches GET /api/cv101-hmi/config at runtime (R2-F6).
          root.render(
            createElement(Cv101HmiReplayPanel, {
              notebookId: cfg.notebookId ?? "nb-runtime-flag",
              userId: cfg.userId ?? "tech-runtime",
              tenantId: cfg.tenantId ?? "11111111-2222-3333-4444-555555555555",
              assetTag: cfg.assetTag ?? "CV-101",
              assetId: cfg.assetId ?? "asset-cv101",
            }),
          );
        } else if (cfg.mode === "hub_no_trace") {
          root.render(
            createElement(Cv101HmiReplayPanel, {
              enabled: true,
              notebookId: cfg.notebookId ?? "nb-hub-e2e",
              userId: cfg.userId ?? "tech-hub",
              tenantId: cfg.tenantId ?? "11111111-2222-3333-4444-555555555555",
              userRole: cfg.userRole ?? "technician",
              assetTag: cfg.assetTag === undefined ? "CV-101" : cfg.assetTag,
              assetId: cfg.assetId === undefined ? "asset-cv101-uuid" : cfg.assetId,
              onSilenceAudio: () => {
                counters.silenceCount += 1;
              },
            }),
          );
        } else {
          const tenantId = cfg.tenantId ?? "tenant-garage-cv101";
          const trace = buildTrace(cfg.variant ?? "caseA", tenantId);
          root.render(
            createElement(Cv101HmiReplayPanel, {
              enabled: true,
              notebookId: cfg.notebookId ?? "nb-cv101-e2e",
              userId: cfg.userId === undefined ? "tech-e2e" : cfg.userId,
              tenantId: cfg.tenantId === undefined ? "tenant-garage-cv101" : cfg.tenantId,
              userRole: cfg.userRole ?? "technician",
              assetTag: cfg.assetTag,
              assetId: cfg.assetId,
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
      "process.env.NEXT_PUBLIC_API_BASE": '""',
    },
    banner: {
      js: 'var process = { env: { NEXT_PUBLIC_API_BASE: "" } };',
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

test("R2-F1: technician cannot clear emergency hold, authorized owner clears it across reopen and another open tab", async ({
  context,
}) => {
  const bundle = await getInteractiveBundle();
  await context.route("http://cv101-r2f1.local/**", async (route) => {
    const url = new URL(route.request().url());
    const role = url.searchParams.get("role") ?? "technician";
    const userId = url.searchParams.get("user") ?? "tech-1";
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: buildPageHtml(
        {
          mode: "hub_no_trace",
          notebookId: "nb-r2-f1-clearance",
          userId,
          userRole: role,
          tenantId: "11111111-2222-3333-4444-555555555555",
          assetTag: "CV-101",
          assetId: "asset-cv101",
        },
        bundle,
      ),
    });
  });

  const techTab = await context.newPage();
  const ownerTab = await context.newPage();
  await techTab.goto("http://cv101-r2f1.local/?role=technician&user=tech-1");
  await ownerTab.goto("http://cv101-r2f1.local/?role=owner&user=owner-mike");

  // Technician triggers emergency hold and has NO clearance button.
  await techTab.getByTestId("cv101-ask-mira-trigger").click();
  await techTab.getByTestId("cv101-question-input").fill("Smoke at the motor!");
  await techTab.getByTestId("cv101-question-submit").click();
  await expect(techTab.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  await expect(techTab.getByTestId("cv101-request-shared-clearance")).toHaveCount(0);
  await expect(techTab.getByTestId("cv101-clearance-required-notice")).toBeVisible();

  // Safety owner opens in second tab, sees emergency hold + authorized clearance button, and confirms clearance.
  await ownerTab.getByTestId("cv101-ask-mira-trigger").click();
  await expect(ownerTab.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  await ownerTab.getByTestId("cv101-request-shared-clearance").click();
  await expect(ownerTab.getByTestId("cv101-confirm-shared-clearance-bar")).toBeVisible();
  await ownerTab.getByTestId("cv101-confirm-shared-clearance").click();

  // Owner tab clears cleanly, AND technician's already-open tab syncs to ready via storage event!
  await expect(ownerTab.getByTestId("cv101-alarms-text")).toContainText("Alarms: None active");
  await expect(techTab.getByTestId("cv101-alarms-text")).toContainText("Alarms: None active");

  // Reopening after reload stays cleared.
  await techTab.reload();
  await techTab.getByTestId("cv101-ask-mira-trigger").click();
  await expect(techTab.getByTestId("cv101-alarms-text")).toContainText("Alarms: None active");

  await techTab.close();
  await ownerTab.close();
});

test("R2-F2: tampered explicit traces (CV-200, wrong UNS, plc_bridge) are denied with zero telemetry display", async ({
  page,
}) => {
  const bundle = await getInteractiveBundle();
  for (const variant of ["tampered_cv200", "tampered_uns", "tampered_plc_bridge"] as const) {
    await page.setContent(
      buildPageHtml(
        {
          mode: "standalone",
          variant,
          notebookId: "nb-r2-f2",
          userId: "user-1",
          tenantId: "11111111-2222-3333-4444-555555555555",
          assetTag: "CV-101",
          assetId: "asset-cv101",
        },
        bundle,
      ),
    );
    await page.getByTestId("cv101-ask-mira-trigger").click();
    await expect(page.getByTestId("cv101-scope-denied")).toBeVisible();
    await expect(page.getByTestId("cv101-replica-card")).toHaveCount(0);
    await expect(page.getByTestId("cv101-trends-card")).toHaveCount(0);
  }
});

test("R2-F3 & R2-F5: in-place trace switch clears stale markers immediately and unsent drafts clear on close and identity change", async ({
  page,
}) => {
  const bundle = await getInteractiveBundle();
  await page.setContent(buildPageHtml({ mode: "dynamic_rerender", variant: "caseA" }, bundle));

  await page.getByTestId("cv101-ask-mira-trigger").click();
  await page.getByTestId("cv101-quick-why").click();
  await expect(page.getByTestId("cv101-marker-drive_command")).toBeVisible();
  await page.getByTestId("cv101-marker-drive_command").click();
  await expect(page.getByTestId("cv101-marker-drilldown")).toBeVisible();

  // Rerender in-place from Case A -> Case B without remounting: stale command prose, marker & drilldown disappear immediately.
  await page.evaluate(() => {
    const update = (window as unknown as { __CV101_UPDATE__?: (fn: (s: Record<string, string>) => Record<string, string>) => void }).__CV101_UPDATE__;
    update?.((s) => ({ ...s, variant: "caseB" }));
  });
  await expect(page.getByTestId("cv101-marker-drive_command")).toHaveCount(0);
  await expect(page.getByTestId("cv101-marker-drilldown")).toHaveCount(0);
  await expect(page.getByTestId("cv101-answer-text")).toHaveCount(0);

  // Asking on Case B produces Case B evidence (0 drive_command, 1 output_zero_hz).
  await page.getByTestId("cv101-quick-why").click();
  await expect(page.getByTestId("cv101-marker-drive_command")).toHaveCount(0);
  await expect(page.getByTestId("cv101-marker-output_zero_hz")).toBeVisible();

  // Rerender in-place to missing live telemetry -> stale Case B markers vanish immediately, Unavailable + "--" shown.
  await page.evaluate(() => {
    const update = (window as unknown as { __CV101_UPDATE__?: (fn: (s: Record<string, string>) => Record<string, string>) => void }).__CV101_UPDATE__;
    update?.((s) => ({ ...s, variant: "missingLive" }));
  });
  await expect(page.getByTestId("cv101-provenance-badge")).toHaveText("Unavailable");
  await expect(page.getByTestId("cv101-telemetry-freq")).toContainText("--");
  await expect(page.getByTestId("cv101-marker-output_zero_hz")).toHaveCount(0);
  await page.getByTestId("cv101-quick-why").click();
  await expect(page.getByTestId("cv101-answer-text")).toHaveAttribute("data-answer-kind", "unavailable");

  // R2-F5: Unsent draft clears on Close + Reopen.
  await page.getByTestId("cv101-question-input").fill("Unsent private job details");
  await page.getByTestId("cv101-close-btn").click();
  await page.getByTestId("cv101-ask-mira-trigger").click();
  await expect(page.getByTestId("cv101-question-input")).toHaveValue("");

  // R2-F5: Unsent draft clears and panel closes on userId/tenantId change on the same mounted component.
  await page.getByTestId("cv101-question-input").fill("Prior technician secret draft");
  await page.evaluate(() => {
    const update = (window as unknown as { __CV101_UPDATE__?: (fn: (s: Record<string, string>) => Record<string, string>) => void }).__CV101_UPDATE__;
    update?.((s) => ({ ...s, userId: "tech-B", tenantId: "22222222-3333-4444-5555-666666666666" }));
  });
  await expect(page.getByTestId("cv101-hmi-panel")).toHaveCount(0);
  await page.getByTestId("cv101-ask-mira-trigger").click();
  await expect(page.getByTestId("cv101-question-input")).toHaveValue("");
});

test("R2-F6: runtime /api/cv101-hmi/config controls activation and immediate kill switch without rebuilding", async ({
  context,
}) => {
  const bundle = await getInteractiveBundle();
  let runtimeEnabled = true;
  const page = await context.newPage();

  await page.route("http://cv101-r2f6.local/api/cv101-hmi/config", async (route) => {
    if (runtimeEnabled) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "cache-control": "no-store" },
        body: JSON.stringify({
          enabled: true,
          tenantId: "11111111-2222-3333-4444-555555555555",
          tenantAuthorized: true,
          clearanceRole: "supervisor",
        }),
      });
    } else {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        headers: { "cache-control": "no-store" },
        body: JSON.stringify({ enabled: false, error: "cv101_hmi_disabled" }),
      });
    }
  });
  await page.route("http://cv101-r2f6.local/", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: buildPageHtml({ mode: "runtime_config" }, bundle),
    });
  });

  await page.goto("http://cv101-r2f6.local/");
  await expect(page.getByTestId("cv101-ask-mira-trigger")).toBeVisible();

  // Toggle runtime kill switch OFF without changing the client bundle -> fresh client immediately hides panel.
  runtimeEnabled = false;
  await page.reload();
  await page.waitForTimeout(150);
  await expect(page.getByTestId("cv101-ask-mira-trigger")).toHaveCount(0);
  await page.close();
});
