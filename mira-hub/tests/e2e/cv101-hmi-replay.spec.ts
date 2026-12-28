/**
 * CRA-298 (M2 Stage 1 Replay, Risk: R3): Interactive real-Chromium Playwright proof on
 * Pixel 9a portrait (412x915) and wide tablet (1280x800) for Cv101HmiReplayPanel (AC01–AC07),
 * plus regression E2E proofs for Codex R2 & R3 F1–F7.
 *
 * Self-contained ($0, offline, zero LLM): bundles the real interactive Cv101HmiReplayPanel,
 * NotebookActionsMenu, and FactoryLMShell + FactoryLM theme tokens via esbuild and exercises
 * real clicks, double-tap idempotency, Case A vs Case B markers, 2nd-tap drilldown, 3-phrase
 * routing, UUID Hub authorization & denial, storage-failure hold survival, server-authoritative
 * clearance & role revocation, version conflicts, incident-bound confirmation, mounted runtime
 * kill-switch/tenant revocation without reload, marker provenance invalidation, and live clock expiry.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  clearServerHold,
  getServerHoldState,
  raiseServerHold,
  resetServerHoldsForTests,
  resolveClearanceRole,
} from "../../src/capabilities/cv101-hmi";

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
          CASE_T0_ISO,
          CV200_NORTHWIND_ASSET_ID,
          CV200_NORTHWIND_UNS_PATH,
          createCv101CaseAFixture,
          createCv101CaseBFixture,
          createCv101MissingLiveFixture,
          type Cv101ReplayTrace,
        } from "@/capabilities/cv101-hmi";

        interface E2eConfig {
          mode?: "standalone" | "hub_no_trace" | "real_shell" | "dynamic_rerender" | "runtime_config" | "runtime_shell";
          variant?:
            | "caseA"
            | "caseB"
            | "missingLive"
            | "freshLive"
            | "tampered_cv200"
            | "tampered_uns"
            | "tampered_plc_bridge"
            | "caseA_source_changed"
            | "caseA_unit_changed"
            | "caseA_label_changed";
          notebookId?: string;
          userId?: string | null;
          tenantId?: string | null;
          userRole?: string | null;
          assetTag?: string | null;
          assetId?: string | null;
          runtimePollIntervalMs?: number;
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
            case "freshLive": {
              const t0 = Date.parse(CASE_T0_ISO);
              return {
                ...base,
                sourceSystem: "ignition_live",
                sourceMode: "live",
                evalTimeIso: CASE_T0_ISO,
                driveCommands: base.driveCommands.map((c) => ({
                  ...c,
                  source: "ignition_live:vfd_cmd_word",
                })),
                samples: [
                  {
                    eventId: "live-f1",
                    signal: "vfd_frequency",
                    value: 30.0,
                    unit: "Hz",
                    quality: "good",
                    source: "ignition_live:vfd_frequency",
                    acquisitionTime: new Date(t0 - 4_000).toISOString(),
                    receiptTime: new Date(t0 - 3_900).toISOString(),
                  },
                  {
                    eventId: "live-f2",
                    signal: "vfd_frequency",
                    value: 0.0,
                    unit: "Hz",
                    quality: "good",
                    source: "ignition_live:vfd_frequency",
                    acquisitionTime: new Date(t0 - 2_000).toISOString(),
                    receiptTime: new Date(t0 - 1_900).toISOString(),
                  },
                ],
              };
            }
            case "caseA_source_changed":
              return {
                ...base,
                driveCommands: [
                  { ...base.driveCommands[0], source: "ignition_replay:vfd_cmd_word_corrected" },
                ],
              };
            case "caseA_unit_changed":
              return {
                ...base,
                driveCommands: [
                  { ...base.driveCommands[0], unit: "bitmask" },
                ],
              };
            case "caseA_label_changed":
              return {
                ...base,
                driveCommands: [
                  { ...base.driveCommands[0], label: "Verified Stop Command" },
                ],
              };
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

        function RealShellHarness({ useRuntimeConfig }: { useRuntimeConfig: boolean }) {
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
              ...(useRuntimeConfig ? {} : { enabled: true }),
              notebookId: cfg.notebookId ?? "nb-cv101-shell",
              userId: cfg.userId ?? "tech-shell",
              tenantId: cfg.tenantId ?? "11111111-2222-3333-4444-555555555555",
              userRole: cfg.userRole ?? "technician",
              assetTag: cfg.assetTag ?? "CV-101",
              assetId: cfg.assetId ?? "asset-cv101-uuid",
              runtimePollIntervalMs: cfg.runtimePollIntervalMs,
              onSilenceAudio: () => {
                counters.silenceCount += 1;
              },
            }),
          );
        }

        const root = createRoot(document.getElementById("root")!);
        if (cfg.mode === "real_shell") {
          root.render(createElement(RealShellHarness, { useRuntimeConfig: false }));
        } else if (cfg.mode === "runtime_shell") {
          root.render(createElement(RealShellHarness, { useRuntimeConfig: true }));
        } else if (cfg.mode === "dynamic_rerender") {
          root.render(createElement(DynamicRerenderHarness));
        } else if (cfg.mode === "runtime_config") {
          root.render(
            createElement(Cv101HmiReplayPanel, {
              notebookId: cfg.notebookId ?? "nb-runtime-flag",
              userId: cfg.userId ?? "tech-runtime",
              tenantId: cfg.tenantId ?? "11111111-2222-3333-4444-555555555555",
              assetTag: cfg.assetTag ?? "CV-101",
              assetId: cfg.assetId ?? "asset-cv101",
              runtimePollIntervalMs: cfg.runtimePollIntervalMs,
              onSilenceAudio: () => {
                counters.silenceCount += 1;
              },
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

/**
 * Helper to wire real server-authoritative `/api/cv101-hmi/holds` handling inside Playwright routes
 * backed by the canonical `server-holds.ts` state machine and per-session DB-fresh roles.
 */
async function attachServerHoldsRoute(
  page: import("@playwright/test").Page,
  origin: string,
  getSession: () => {
    readonly tenantId: string;
    readonly userId: string;
    readonly role: string;
    readonly enabled?: boolean;
    readonly tenantAuthorized?: boolean;
  },
) {
  await page.route(`${origin}/api/cv101-hmi/holds**`, async (route) => {
    const sess = getSession();
    if (sess.enabled === false) {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        headers: { "cache-control": "no-store" },
        body: JSON.stringify({ enabled: false, ok: false, error: "cv101_hmi_disabled" }),
      });
      return;
    }
    if (sess.tenantAuthorized === false) {
      await route.fulfill({
        status: 403,
        contentType: "application/json",
        headers: { "cache-control": "no-store" },
        body: JSON.stringify({ ok: false, error: "tenant_not_authorized" }),
      });
      return;
    }
    const clearanceRole = resolveClearanceRole(sess.role);
    const req = route.request();
    if (req.method() === "GET") {
      const url = new URL(req.url());
      const assetId = url.searchParams.get("assetId") ?? "";
      const jobId = url.searchParams.get("jobId") ?? "";
      const hold = getServerHoldState({ tenantId: sess.tenantId, assetId, jobId });
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "cache-control": "no-store" },
        body: JSON.stringify({ ok: true, hold, clearanceRole, tenantId: sess.tenantId }),
      });
      return;
    }
    const body = (req.postDataJSON() ?? {}) as Record<string, unknown>;
    const scopeKey = {
      tenantId: sess.tenantId,
      assetId: String(body.assetId ?? ""),
      jobId: String(body.jobId ?? ""),
    };
    if (body.action === "raise") {
      const res = raiseServerHold({
        scopeKey,
        holdKind: body.holdKind === "supervisor" ? "supervisor" : "emergency",
        actorUserId: sess.userId,
        actorRole: clearanceRole,
        incidentId: typeof body.incidentId === "string" ? body.incidentId : undefined,
      });
      await route.fulfill({
        status: res.ok ? 200 : res.error === "unauthorized_hold" ? 403 : 409,
        contentType: "application/json",
        headers: { "cache-control": "no-store" },
        body: JSON.stringify({ ...res, clearanceRole }),
      });
      return;
    }
    if (body.action === "clear") {
      const res = clearServerHold({
        scopeKey,
        actorUserId: sess.userId,
        actorRole: clearanceRole,
        expectedIncidentId: typeof body.expectedIncidentId === "string" ? body.expectedIncidentId : null,
        expectedVersion: typeof body.expectedVersion === "number" ? body.expectedVersion : null,
      });
      const status = res.ok
        ? 200
        : res.error === "unauthorized_clearance"
          ? 403
          : res.error === "invalid_clearance_target"
            ? 400
            : 409;
      await route.fulfill({
        status,
        contentType: "application/json",
        headers: { "cache-control": "no-store" },
        body: JSON.stringify({ ...res, clearanceRole }),
      });
      return;
    }
    await route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ ok: false, error: "invalid_action" }),
    });
  });
}

async function mountVariant(
  page: import("@playwright/test").Page,
  variant: "caseA" | "caseB" | "freshLive",
) {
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

test.beforeEach(() => {
  resetServerHoldsForTests();
});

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

  await page.getByTestId("cv101-stop-btn").click();
  await expect(page.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  await expect(page.getByTestId("cv101-answer-text")).toContainText("Emergency hold active");
  await expect(page.getByTestId("cv101-clear-local-hold")).toHaveCount(0);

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

  const tabA = await context.newPage();
  const tabB = await context.newPage();
  await tabA.goto("http://cv101-tabs.local/?nb=nb-f4&user=tech-A");
  await tabB.goto("http://cv101-tabs.local/?nb=nb-f4&user=tech-A");

  await tabA.getByTestId("cv101-ask-mira-trigger").click();
  await tabB.getByTestId("cv101-ask-mira-trigger").click();

  await tabA.getByTestId("cv101-question-input").fill("Fire at the conveyor drive!");
  await tabA.getByTestId("cv101-question-submit").click();
  await expect(tabA.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");

  await tabB.getByTestId("cv101-quick-why").click();
  await expect(tabB.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  await expect(tabB.getByTestId("cv101-answer-text")).toHaveAttribute("data-answer-kind", "held_suppressed");

  await tabB.getByTestId("cv101-stop-btn").click();
  await expect(tabB.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  await expect(tabB.getByTestId("cv101-clear-local-hold")).toHaveCount(0);

  await tabA.reload();
  await tabA.getByTestId("cv101-ask-mira-trigger").click();
  await expect(tabA.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");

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

  const moreBtn = page.getByTestId("notebook-more");
  await expect(moreBtn).toBeVisible();
  await moreBtn.click();
  await page.getByTestId("notebook-more-item-cv101-hmi").click();

  const dialog = page.locator("dialog[open][data-testid='cv101-hmi-dialog']");
  await expect(dialog).toHaveCount(1);
  await expect(page.getByTestId("cv101-hmi-panel")).toBeVisible();

  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press("Tab");
    const insideDialog = await page.evaluate(() => {
      const dlg = document.querySelector("dialog[open][data-testid='cv101-hmi-dialog']");
      return Boolean(dlg && document.activeElement && dlg.contains(document.activeElement));
    });
    expect(insideDialog).toBe(true);
  }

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

test("R3-F1: server-authoritative clearance rejects forged localStorage and mid-session revoked supervisor, clears via authorized owner", async ({
  context,
}) => {
  const bundle = await getInteractiveBundle();
  const tenantId = "11111111-2222-3333-4444-555555555555";
  const origin = "http://cv101-r3f1.local";

  let supConfigRole = "supervisor";
  let supHoldsRole = "supervisor";

  const techTab = await context.newPage();
  const supTab = await context.newPage();
  const ownerTab = await context.newPage();

  const wireTab = async (
    tab: import("@playwright/test").Page,
    userId: string,
    getConfigRole: () => string,
    getHoldsRole: () => string,
  ) => {
    await attachServerHoldsRoute(tab, origin, () => ({
      tenantId,
      userId,
      role: getHoldsRole(),
    }));
    await tab.route(`${origin}/api/cv101-hmi/config`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "cache-control": "no-store" },
        body: JSON.stringify({
          enabled: true,
          tenantId,
          tenantAuthorized: true,
          clearanceRole: resolveClearanceRole(getConfigRole()),
        }),
      });
    });
    await tab.route(`${origin}/`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: buildPageHtml(
          {
            mode: "runtime_config",
            notebookId: "nb-r3-f1-clearance",
            userId,
            tenantId,
            assetTag: "CV-101",
            assetId: "asset-cv101",
            runtimePollIntervalMs: 60_000,
          },
          bundle,
        ),
      });
    });
  };

  await wireTab(techTab, "tech-1", () => "technician", () => "technician");
  await wireTab(supTab, "sup-revoked", () => supConfigRole, () => supHoldsRole);
  await wireTab(ownerTab, "owner-mike", () => "owner", () => "owner");

  await techTab.goto(`${origin}/`);
  await supTab.goto(`${origin}/`);
  await ownerTab.goto(`${origin}/`);

  // 1. Technician triggers emergency hold -> persisted to authoritative server; tech has no clearance control.
  await techTab.getByTestId("cv101-ask-mira-trigger").click();
  await Promise.all([
    techTab.waitForResponse((r) => r.url().includes("/api/cv101-hmi/holds") && r.request().method() === "POST"),
    (async () => {
      await techTab.getByTestId("cv101-question-input").fill("Smoke at the motor!");
      await techTab.getByTestId("cv101-question-submit").click();
    })(),
  ]);
  await expect(techTab.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  await expect(techTab.getByTestId("cv101-request-shared-clearance")).toHaveCount(0);
  await expect(techTab.getByTestId("cv101-clearance-required-notice")).toBeVisible();

  // 2. Technician fabricates a privileged clearance record directly in localStorage -> guidance MUST stay suspended!
  await techTab.evaluate(() => {
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.includes("durableHold")) {
        const cur = JSON.parse(localStorage.getItem(k) || "{}");
        localStorage.setItem(
          k,
          JSON.stringify({
            ...cur,
            holdKind: "none",
            banner: "",
            clearedIncidentId: cur.incidentId,
            clearedByRole: "safety_owner",
            authority: "server",
            version: 999,
          }),
        );
        window.dispatchEvent(new StorageEvent("storage", { key: k }));
      }
    }
  });
  await techTab.getByTestId("cv101-quick-why").click();
  await expect(techTab.getByTestId("cv101-answer-text")).toHaveAttribute("data-answer-kind", "held_suppressed");
  await expect(techTab.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");

  // 3. Supervisor opens panel while still supervisor, then role is revoked in DB BEFORE confirmation -> DENIED (403)!
  await Promise.all([
    supTab.waitForResponse((r) => r.url().includes("/api/cv101-hmi/holds") && r.request().method() === "GET"),
    supTab.getByTestId("cv101-ask-mira-trigger").click(),
  ]);
  await expect(supTab.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  await supTab.getByTestId("cv101-request-shared-clearance").click();
  await expect(supTab.getByTestId("cv101-confirm-shared-clearance-bar")).toBeVisible();

  // Revoke supervisor's DB role while client still holds stale config & confirmation bar; POST /holds must return 403.
  supHoldsRole = "technician";
  await Promise.all([
    supTab.waitForResponse(
      (r) => r.url().includes("/api/cv101-hmi/holds") && r.request().method() === "POST" && r.status() === 403,
    ),
    supTab.getByTestId("cv101-confirm-shared-clearance").click(),
  ]);
  supConfigRole = "technician";
  await expect(supTab.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  await expect(supTab.getByTestId("cv101-hold-persistence-warning")).toContainText("Clearance denied");
  await expect(supTab.getByTestId("cv101-request-shared-clearance")).toHaveCount(0);

  // 4. Currently authorized safety owner clears through the authenticated server path -> clears ALL open tabs & reload!
  await ownerTab.getByTestId("cv101-ask-mira-trigger").click();
  await expect(ownerTab.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  await ownerTab.getByTestId("cv101-request-shared-clearance").click();
  await ownerTab.getByTestId("cv101-confirm-shared-clearance").click();

  await expect(ownerTab.getByTestId("cv101-alarms-text")).toContainText("Alarms: None active");
  await expect(techTab.getByTestId("cv101-alarms-text")).toContainText("Alarms: None active");

  await techTab.reload();
  await techTab.getByTestId("cv101-ask-mira-trigger").click();
  await expect(techTab.getByTestId("cv101-alarms-text")).toContainText("Alarms: None active");

  await techTab.close();
  await supTab.close();
  await ownerTab.close();
});

test("R3-F2: failing clearance storage write and version conflict both leave panel held with visible error and suppress answers", async ({
  context,
}) => {
  const bundle = await getInteractiveBundle();
  const tenantId = "11111111-2222-3333-4444-555555555555";
  const origin = "http://cv101-r3f2.local";

  const page = await context.newPage();
  await attachServerHoldsRoute(page, origin, () => ({
    tenantId,
    userId: "owner-f2",
    role: "owner",
  }));
  await page.route(`${origin}/`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: buildPageHtml(
        {
          mode: "hub_no_trace",
          notebookId: "nb-r3-f2",
          userId: "owner-f2",
          userRole: "owner",
          tenantId,
          assetTag: "CV-101",
          assetId: "asset-cv101",
        },
        bundle,
      ),
    });
  });

  await page.goto(`${origin}/`);
  await page.getByTestId("cv101-ask-mira-trigger").click();

  // Case 1: Readable storage throws on clearance write -> panel stays HELD with visible error and suppresses answers.
  await page.getByTestId("cv101-question-input").fill("Smoke coming from CV-101!");
  await page.getByTestId("cv101-question-submit").click();
  await expect(page.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  await expect(page.getByTestId("cv101-request-shared-clearance")).toBeVisible();

  await page.evaluate(() => {
    const origSet = Storage.prototype.setItem;
    (window as unknown as { __ORIG_SET__?: typeof origSet }).__ORIG_SET__ = origSet;
    Storage.prototype.setItem = () => {
      throw new DOMException("QuotaExceededError", "QuotaExceededError");
    };
  });

  await page.getByTestId("cv101-request-shared-clearance").click();
  await page.getByTestId("cv101-confirm-shared-clearance").click();
  await expect(page.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  await expect(page.getByTestId("cv101-hold-persistence-warning")).toContainText("browser storage");
  await page.getByTestId("cv101-quick-why").click();
  await expect(page.getByTestId("cv101-answer-text")).toHaveAttribute("data-answer-kind", "held_suppressed");

  // Restore storage & test Case 2: Version conflict between reading and saving.
  await page.evaluate(() => {
    const origSet = (window as unknown as { __ORIG_SET__?: typeof Storage.prototype.setItem }).__ORIG_SET__;
    if (origSet) Storage.prototype.setItem = origSet;
  });
  await page.getByTestId("cv101-question-input").fill("Fire at drive unit!");
  await page.getByTestId("cv101-question-submit").click();
  await expect(page.getByTestId("cv101-request-shared-clearance")).toBeVisible();
  await page.getByTestId("cv101-request-shared-clearance").click();
  await expect(page.getByTestId("cv101-confirm-shared-clearance-bar")).toBeVisible();

  // Advance the hold version on the server BEFORE the supervisor clicks Confirm -> 409 Conflict!
  raiseServerHold({
    scopeKey: { tenantId, assetId: "cv_101", jobId: "notebook:nb-r3-f2" },
    holdKind: "emergency",
    actorUserId: "tech-other",
    actorRole: "technician",
    incidentId: "inc-concurrent-conflict",
  });

  await page.getByTestId("cv101-confirm-shared-clearance").click();
  await expect(page.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  await expect(page.getByTestId("cv101-hold-persistence-warning")).toContainText("Hold changed");
  await page.getByTestId("cv101-quick-why").click();
  await expect(page.getByTestId("cv101-answer-text")).toHaveAttribute("data-answer-kind", "held_suppressed");

  await page.close();
});

test("R3-F3: old clearance tombstone never erases a subsequent emergency raised during a storage write outage", async ({
  context,
}) => {
  const bundle = await getInteractiveBundle();
  const tenantId = "11111111-2222-3333-4444-555555555555";
  const origin = "http://cv101-r3f3.local";

  const page = await context.newPage();
  await attachServerHoldsRoute(page, origin, () => ({
    tenantId,
    userId: "owner-f3",
    role: "owner",
  }));
  await page.route(`${origin}/`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: buildPageHtml(
        {
          mode: "hub_no_trace",
          notebookId: "nb-r3-f3",
          userId: "owner-f3",
          userRole: "owner",
          tenantId,
          assetTag: "CV-101",
          assetId: "asset-cv101",
        },
        bundle,
      ),
    });
  });

  await page.goto(`${origin}/`);
  await page.getByTestId("cv101-ask-mira-trigger").click();

  // 1. Persist and clear Emergency 1 cleanly.
  await page.getByTestId("cv101-question-input").fill("Smoke at motor!");
  await page.getByTestId("cv101-question-submit").click();
  await expect(page.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  await page.getByTestId("cv101-request-shared-clearance").click();
  await page.getByTestId("cv101-confirm-shared-clearance").click();
  await expect(page.getByTestId("cv101-alarms-text")).toContainText("Alarms: None active");

  // 2. Make setItem throw while getItem still succeeds, then raise Emergency 2.
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("QuotaExceededError", "QuotaExceededError");
    };
  });
  await page.getByTestId("cv101-question-input").fill("Fire coming from the drive!");
  await page.getByTestId("cv101-question-submit").click();
  await expect(page.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  await expect(page.getByTestId("cv101-hold-persistence-warning")).toBeVisible();

  // 3. Submit an evidence question and close/reopen -> Emergency 2 and warning MUST remain active!
  await page.getByTestId("cv101-quick-why").click();
  await expect(page.getByTestId("cv101-answer-text")).toHaveAttribute("data-answer-kind", "held_suppressed");
  await page.getByTestId("cv101-close-btn").click();
  await page.getByTestId("cv101-ask-mira-trigger").click();
  await expect(page.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  await expect(page.getByTestId("cv101-hold-persistence-warning")).toBeVisible();

  await page.close();
});

test("R3-F4: confirmation opened for Incident 1 invalidates and cannot clear Incident 2 raised in a second tab", async ({
  context,
}) => {
  const bundle = await getInteractiveBundle();
  const tenantId = "11111111-2222-3333-4444-555555555555";
  const origin = "http://cv101-r3f4.local";

  const supTab = await context.newPage();
  const techTab = await context.newPage();

  for (const [tab, userId, role] of [
    [supTab, "sup-f4", "owner"],
    [techTab, "tech-f4", "technician"],
  ] as const) {
    await attachServerHoldsRoute(tab, origin, () => ({ tenantId, userId, role }));
    await tab.route(`${origin}/`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: buildPageHtml(
          {
            mode: "hub_no_trace",
            notebookId: "nb-r3-f4",
            userId,
            userRole: role,
            tenantId,
            assetTag: "CV-101",
            assetId: "asset-cv101",
          },
          bundle,
        ),
      });
    });
  }

  await supTab.goto(`${origin}/`);
  await techTab.goto(`${origin}/`);
  await supTab.getByTestId("cv101-ask-mira-trigger").click();
  await techTab.getByTestId("cv101-ask-mira-trigger").click();

  // Incident 1 raised in techTab -> supervisor opens confirmation bar bound to Incident 1.
  await techTab.getByTestId("cv101-question-input").fill("Smoke at drive!");
  await techTab.getByTestId("cv101-question-submit").click();
  await expect(supTab.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  const inc1Id = await supTab.getByTestId("cv101-alarms-strip").getAttribute("data-hold-incident-id");
  expect(inc1Id).toBeTruthy();

  await supTab.getByTestId("cv101-request-shared-clearance").click();
  await expect(supTab.getByTestId("cv101-confirm-shared-clearance-bar")).toHaveAttribute(
    "data-target-incident-id",
    inc1Id!,
  );

  // Incident 2 raised in techTab BEFORE supervisor confirms -> supTab's confirmation bar invalidates immediately!
  await techTab.getByTestId("cv101-question-input").fill("Fire at conveyor motor!");
  await techTab.getByTestId("cv101-question-submit").click();

  await expect(supTab.getByTestId("cv101-confirm-shared-clearance-bar")).toHaveCount(0);
  await expect(supTab.getByTestId("cv101-alarms-text")).toContainText("Emergency hold active");
  const inc2Id = await supTab.getByTestId("cv101-alarms-strip").getAttribute("data-hold-incident-id");
  expect(inc2Id).toBeTruthy();
  expect(inc2Id).not.toBe(inc1Id);

  // Requires a fresh confirmation bound to Incident 2 to clear.
  await supTab.getByTestId("cv101-request-shared-clearance").click();
  await expect(supTab.getByTestId("cv101-confirm-shared-clearance-bar")).toHaveAttribute(
    "data-target-incident-id",
    inc2Id!,
  );
  await supTab.getByTestId("cv101-confirm-shared-clearance").click();
  await expect(supTab.getByTestId("cv101-alarms-text")).toContainText("Alarms: None active");

  await supTab.close();
  await techTab.close();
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

test("R2-F3, R2-F5 & R3-F6: in-place trace or marker source/unit/label replacement clears stale markers immediately and drafts clear on close/identity change", async ({
  page,
}) => {
  const bundle = await getInteractiveBundle();
  await page.setContent(buildPageHtml({ mode: "dynamic_rerender", variant: "caseA" }, bundle));

  await page.getByTestId("cv101-ask-mira-trigger").click();
  await page.getByTestId("cv101-quick-why").click();
  await expect(page.getByTestId("cv101-marker-drive_command")).toBeVisible();
  await page.getByTestId("cv101-marker-drive_command").click();
  await expect(page.getByTestId("cv101-marker-drilldown")).toBeVisible();

  // R3-F6: Replacing ONLY source, ONLY unit, or ONLY label invalidates existing answer & drilldown immediately.
  for (const variant of [
    "caseA_source_changed",
    "caseA_unit_changed",
    "caseA_label_changed",
  ] as const) {
    await page.evaluate((v) => {
      const update = (window as unknown as { __CV101_UPDATE__?: (fn: (s: Record<string, string>) => Record<string, string>) => void }).__CV101_UPDATE__;
      update?.((s) => ({ ...s, variant: v }));
    }, variant);
    await expect(page.getByTestId("cv101-marker-drilldown")).toHaveCount(0);
    await expect(page.getByTestId("cv101-answer-text")).toHaveCount(0);
    await page.getByTestId("cv101-quick-why").click();
    await page.getByTestId("cv101-marker-drive_command").click();
    await expect(page.getByTestId("cv101-marker-drilldown")).toBeVisible();
  }

  // Case A -> Case B in-place invalidation.
  await page.evaluate(() => {
    const update = (window as unknown as { __CV101_UPDATE__?: (fn: (s: Record<string, string>) => Record<string, string>) => void }).__CV101_UPDATE__;
    update?.((s) => ({ ...s, variant: "caseB" }));
  });
  await expect(page.getByTestId("cv101-marker-drive_command")).toHaveCount(0);
  await expect(page.getByTestId("cv101-marker-drilldown")).toHaveCount(0);
  await expect(page.getByTestId("cv101-answer-text")).toHaveCount(0);

  await page.getByTestId("cv101-quick-why").click();
  await expect(page.getByTestId("cv101-marker-drive_command")).toHaveCount(0);
  await expect(page.getByTestId("cv101-marker-output_zero_hz")).toBeVisible();

  await page.evaluate(() => {
    const update = (window as unknown as { __CV101_UPDATE__?: (fn: (s: Record<string, string>) => Record<string, string>) => void }).__CV101_UPDATE__;
    update?.((s) => ({ ...s, variant: "missingLive" }));
  });
  await expect(page.getByTestId("cv101-provenance-badge")).toHaveText("Unavailable");
  await expect(page.getByTestId("cv101-telemetry-freq")).toContainText("--");
  await expect(page.getByTestId("cv101-marker-output_zero_hz")).toHaveCount(0);
  await page.getByTestId("cv101-quick-why").click();
  await expect(page.getByTestId("cv101-answer-text")).toHaveAttribute("data-answer-kind", "unavailable");

  // R2-F5: Unsent draft clears on Close + Reopen and on userId/tenantId change.
  await page.getByTestId("cv101-question-input").fill("Unsent private job details");
  await page.getByTestId("cv101-close-btn").click();
  await page.getByTestId("cv101-ask-mira-trigger").click();
  await expect(page.getByTestId("cv101-question-input")).toHaveValue("");

  await page.getByTestId("cv101-question-input").fill("Prior technician secret draft");
  await page.evaluate(() => {
    const update = (window as unknown as { __CV101_UPDATE__?: (fn: (s: Record<string, string>) => Record<string, string>) => void }).__CV101_UPDATE__;
    update?.((s) => ({ ...s, userId: "tech-B", tenantId: "22222222-3333-4444-5555-666666666666" }));
  });
  await expect(page.getByTestId("cv101-hmi-panel")).toHaveCount(0);
  await page.getByTestId("cv101-ask-mira-trigger").click();
  await expect(page.getByTestId("cv101-question-input")).toHaveValue("");
});

test("R3-F5: runtime disablement and tenant revocation tear down mounted panel and menu WITHOUT page reload", async ({
  context,
}) => {
  const bundle = await getInteractiveBundle();
  const origin = "http://cv101-r3f5.local";

  for (const mode of ["disable_flag", "revoke_tenant"] as const) {
    let runtimeEnabled = true;
    let tenantAuthorized = true;
    const page = await context.newPage();

    await page.route(`${origin}/api/cv101-hmi/config`, async (route) => {
      if (!runtimeEnabled) {
        await route.fulfill({
          status: 404,
          contentType: "application/json",
          headers: { "cache-control": "no-store" },
          body: JSON.stringify({ enabled: false, error: "cv101_hmi_disabled" }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "cache-control": "no-store" },
        body: JSON.stringify({
          enabled: true,
          tenantId: "11111111-2222-3333-4444-555555555555",
          tenantAuthorized,
          clearanceRole: "supervisor",
        }),
      });
    });
    await page.route(`${origin}/`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: buildPageHtml({ mode: "runtime_shell", runtimePollIntervalMs: 300 }, bundle),
      });
    });

    await page.goto(`${origin}/`);
    const moreBtn = page.getByTestId("notebook-more");
    await moreBtn.click();
    await expect(page.getByTestId("notebook-more-item-cv101-hmi")).toBeVisible();
    await page.getByTestId("notebook-more-item-cv101-hmi").click();
    await expect(page.getByTestId("cv101-hmi-panel")).toBeVisible();
    await page.getByTestId("cv101-question-input").fill("Unsent active draft");

    // Flip runtime kill switch OR tenant authorization WITHOUT reloading the page!
    if (mode === "disable_flag") {
      runtimeEnabled = false;
    } else {
      tenantAuthorized = false;
    }

    // Open dialog closes, audio is silenced, and menu entry unregisters automatically within poll window.
    await expect(page.getByTestId("cv101-hmi-panel")).toHaveCount(0);
    await expect(page.locator("dialog[open][data-testid='cv101-hmi-dialog']")).toHaveCount(0);
    const silenceCount = await page.evaluate(
      () => (window as unknown as { __CV101_COUNTERS__?: { silenceCount: number } }).__CV101_COUNTERS__?.silenceCount ?? 0,
    );
    expect(silenceCount).toBeGreaterThanOrEqual(1);

    // More button itself hides when the sole menu item unregisters, and the cv101-hmi item is gone.
    await expect(page.getByTestId("notebook-more")).toHaveCount(0);
    await expect(page.getByTestId("notebook-more-item-cv101-hmi")).toHaveCount(0);
    await page.close();
  }
});

test("R3-F7: frozen live trace expires Live badge past 10s and updates health state & answer past 60s without prop changes", async ({
  page,
}) => {
  await page.clock.install();
  await mountVariant(page, "freshLive");

  await page.getByTestId("cv101-ask-mira-trigger").click();
  await expect(page.getByTestId("cv101-provenance-badge")).toHaveText("Live");
  await expect(page.getByTestId("cv101-hmi-panel")).toHaveAttribute("data-provenance-mode", "live");
  await expect(page.getByTestId("cv101-hmi-panel")).toHaveAttribute("data-system-health-stale", "false");

  // Advance clock > 10 s without changing trace props -> Live badge expires to Stale ("Last seen ...").
  await page.clock.runFor(10_500);
  await expect(page.getByTestId("cv101-hmi-panel")).toHaveAttribute("data-provenance-mode", "stale");
  await expect(page.getByTestId("cv101-provenance-badge")).toContainText("Stale");
  await expect(page.getByTestId("cv101-hmi-panel")).toHaveAttribute("data-system-health-stale", "false");

  // Advance clock > 60 s total -> system health marks stale AND subsequent answer reflects the >60 s outage.
  await page.clock.runFor(52_000);
  await expect(page.getByTestId("cv101-hmi-panel")).toHaveAttribute("data-system-health-stale", "true");
  await expect(page.getByTestId("cv101-alarms-text")).toContainText("System health stale");

  await page.getByTestId("cv101-quick-why").click();
  await expect(page.getByTestId("cv101-answer-text")).toContainText("telemetry outage >60 s");

  // Control: deterministic replay trace stays Replay after advancing > 120 s.
  await mountVariant(page, "caseA");
  await page.getByTestId("cv101-ask-mira-trigger").click();
  await expect(page.getByTestId("cv101-provenance-badge")).toHaveText("Replay");
  await page.clock.runFor(125_000);
  await expect(page.getByTestId("cv101-provenance-badge")).toHaveText("Replay");
  await expect(page.getByTestId("cv101-hmi-panel")).toHaveAttribute("data-provenance-mode", "replay");
});
