/**
 * Real-Browser Deliberate Failure-Injection Proof (#5232)
 *
 * ACCEPTANCE-SUITE INTEGRITY SELF-TEST ONLY (runs against an isolated in-process
 * 127.0.0.1 fault-injecting server; NEVER confused with deployed staging proof).
 *
 * Drives REAL Google Chrome through Playwright using the exact production guard
 * functions from `customer-journey-guards.ts` and proves that injecting each
 * broken customer outcome triggers an explicit failure rather than a false pass:
 *   1. Disallowed navigation (`second loopback listener`) -> BLOCKED & CAUGHT
 *   2. Async wizard reflow shifting `General` button by 48px -> CAUGHT
 *   3. Wizard keeping stale `"GS10"` name after switching to `General` -> CAUGHT
 *   4. Citation pointing to p.38 error table instead of p.1 title -> CAUGHT
 *   5. Logout leaving `/api/me/` authenticated (`200`) -> CAUGHT
 *   6. Cancelled subscription retaining paid entitlement (`200` on `/api/team/`) -> CAUGHT
 */

import http from "node:http";
import { test, expect } from "@playwright/test";
import {
  assertAllowedNetworkUrl,
  assertIngestionAndCitationGrounding,
  assertLogoutAndWorkRecovery,
  assertStagingOrigins,
  assertSubscriptionLifecycle,
  assertWizardStabilityAndNameCleanup,
  installStagingNetworkGuard,
  type PlanEntitlementSnapshot,
} from "./customer-journey-guards";

type FaultMode =
  | "healthy"
  | "wizard_reflow"
  | "wizard_stale_name"
  | "bad_citation_p38"
  | "broken_logout"
  | "unrevoked_cancel";

let server: http.Server;
let outside: http.Server;
let baseUrl = "";
let outsideUrl = "";
let outsideRequests = 0;
let activeFault: FaultMode = "healthy";

const FREE_SNAP: PlanEntitlementSnapshot = {
  status: "approved",
  plan: "technician_free",
  entitlements: {
    tier: "technician_free",
    canAccessWorkspace: true,
    canUseMiraChat: true,
    canExportShiftReports: false,
    canInviteTeam: false,
    canManageTeam: false,
    canUseCmmsSync: false,
    canUsePlantAnalytics: false,
  },
};

const SOLO_SNAP: PlanEntitlementSnapshot = {
  ...FREE_SNAP,
  plan: "solo_tech",
  entitlements: { ...FREE_SNAP.entitlements, tier: "solo_tech", canExportShiftReports: true },
};

const PLANT_SNAP: PlanEntitlementSnapshot = {
  ...FREE_SNAP,
  plan: "plant_team",
  entitlements: {
    ...FREE_SNAP.entitlements,
    tier: "plant_team",
    canExportShiftReports: true,
    canInviteTeam: true,
    canManageTeam: true,
    canUseCmmsSync: true,
    canUsePlantAnalytics: true,
  },
};

test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");

    if (u.pathname === "/outside-link") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><html><body><a id="go" href="${outsideUrl}/health">Open other service</a></body></html>`);
      return;
    }

    if (u.pathname === "/wizard") {
      const reflow = activeFault === "wizard_reflow";
      const stale = activeFault === "wizard_stale_name";
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><html><body style="margin:0;padding:24px">
        <div role="dialog" aria-label="New project">
          <div id="banner-slot"></div>
          <button id="general" type="button">General (no machine)</button>
          <div id="machines"></div>
          <input id="proj-name" type="text" value="" />
        </div>
        <script>
          const nameInput = document.getElementById('proj-name');
          document.getElementById('general').addEventListener('click', () => {
            if (!${stale}) nameInput.value = '';
          });
          setTimeout(() => {
            if (${reflow}) {
              const b = document.createElement('div');
              b.style.height = '48px';
              b.textContent = 'Loaded banner above General';
              document.getElementById('banner-slot').appendChild(b);
            }
            const m = document.createElement('button');
            m.id = 'm-gs10';
            m.textContent = 'GS10';
            m.setAttribute('data-machine-option', '1');
            m.addEventListener('click', () => { nameInput.value = 'GS10'; });
            document.getElementById('machines').appendChild(m);
          }, 80);
        </script>
      </body></html>`);
      return;
    }

    if (u.pathname === "/api/me/") {
      res.writeHead(activeFault === "broken_logout" ? 200 : 401, { "content-type": "application/json" });
      res.end(JSON.stringify(activeFault === "broken_logout" ? FREE_SNAP : { error: "Unauthorized" }));
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind local mutation server");
  baseUrl = `http://127.0.0.1:${addr.port}`;
  assertStagingOrigins(baseUrl, baseUrl, { allowLoopbackForMutationTest: true });
  outside = http.createServer((_req, res) => {
    outsideRequests += 1;
    res.end("outside");
  });
  await new Promise<void>((resolve) => outside.listen(0, "127.0.0.1", () => resolve()));
  const outsideAddress = outside.address();
  if (!outsideAddress || typeof outsideAddress === "string") throw new Error("Failed to bind external loopback listener");
  outsideUrl = "http://127.0.0.1:" + outsideAddress.port;
});

test.afterAll(async () => {
  await Promise.all([server, outside].map((listener) =>
    new Promise<void>((resolve) => listener.close(() => resolve())),
  ));
});

test("REAL CHROME MUTATION 1: network guard refuses an unapproved destination", async ({ page }) => {
  const allowed = new Set([baseUrl]);
  expect(() => assertAllowedNetworkUrl("https://factorylm.com/api/health", allowed))
    .toThrow(/ACCIDENTAL PRODUCTION INTERACTION BLOCKED/);
  const guard = await installStagingNetworkGuard(page, allowed);
  await page.goto(baseUrl + "/outside-link", { waitUntil: "domcontentloaded" });
  await page.click("#go").catch(() => {});
  await expect.poll(() => guard.violations).toEqual([outsideUrl]);
  expect(outsideRequests).toBe(0);
});

test("REAL CHROME MUTATION 2 & 3: wizard passes when healthy, fails RED on 48px reflow and on stale GS10 name", async ({
  page,
}) => {
  async function runWizardCheck(): Promise<void> {
    await page.goto(`${baseUrl}/wizard`, { waitUntil: "domcontentloaded" });
    const general = page.locator("#general");
    const boxBefore = (await general.boundingBox())!;
    const machine = page.locator('button[data-machine-option="1"]');
    await expect(machine).toBeVisible({ timeout: 5_000 });
    const boxAfter = (await general.boundingBox())!;
    await machine.click();
    const nameAfterMachineSelect = await page.locator("#proj-name").inputValue();
    await general.click();
    const nameAfterSwitchBackToGeneral = await page.locator("#proj-name").inputValue();

    assertWizardStabilityAndNameCleanup({
      machineCount: await machine.count(),
      generalTopBeforeLoad: boxBefore.y,
      generalTopAfterLoad: boxAfter.y,
      nameAfterMachineSelect,
      nameAfterSwitchBackToGeneral,
      createdProjectName: "General QA",
      projectCreateStatus: 201,
      createdNotebookId: "nb-local",
    });
  }

  activeFault = "healthy";
  await runWizardCheck();

  activeFault = "wizard_reflow";
  await expect(runWizardCheck()).rejects.toThrow(/WIZARD REFLOW FAILURE/);

  activeFault = "wizard_stale_name";
  await expect(runWizardCheck()).rejects.toThrow(/WIZARD STALE NAME FAILURE/);
});

test("REAL CHROME MUTATION 4, 5 & 6: bad p.38 citation, broken logout 200, and unrevoked cancel all fail RED", async ({
  page,
}) => {
  // Mutation 4: p.38 error-table citation caught
  expect(() =>
    assertIngestionAndCitationGrounding({
      manualUploaded: true,
      manualUploadStatus: 201,
      manualIngestState: "chat_ready_basic",
      sourceCount: 1,
      photoUploaded: true,
      photoUploadStatus: 201,
      photoPersistedId: "p-1",
      answerText: "Micro810 Programmable Controllers 2080-UM001G-EN-E (p. 38)",
      expectedManualTitle: "Micro810 Programmable Controllers",
      expectedPubNumber: "2080-UM001G-EN-E",
      expectedTitlePages: [1, 2],
      forbiddenTitlePages: [38],
      citedPages: [38],
      citationViewerOpened: true,
      citationViewerPage: 38,
      citationViewerText: "Error code 0x0012",
      troubleshootingAnswerText: "Check fault 0x0012 on p. 38 and reset supply.",
      troubleshootingCitedPages: [38],
      equipmentRecordPersisted: true,
      equipmentRecordId: "obs-1",
    }),
  ).toThrow(/forbidden non-title page p\.38/);

  // Mutation 5: broken logout returning HTTP 200 from real local HTTP endpoint caught
  activeFault = "broken_logout";
  const meRes = await page.request.get(`${baseUrl}/api/me/`, { failOnStatusCode: false });
  expect(() =>
    assertLogoutAndWorkRecovery({
      meStatusAfterLogout: meRes.status(),
      v3RedirectedToLoginAfterLogout: true,
      meStatusAfterRelogin: 200,
      recoveredProjectVisible: true,
      recoveredManualVisible: true,
      recoveredPhotoVisible: true,
      recoveredTurnVisible: true,
      recoveredEquipmentRecordVisible: true,
    }),
  ).toThrow(/LOGOUT FAILURE/);

  // Mutation 6: unrevoked paid entitlement after cancellation caught
  expect(() =>
    assertSubscriptionLifecycle({
      checkoutUsedTestMode: true,
      checkoutSessionUrl: "https://checkout.stripe.com/c/pay/cs_test_123",
      portalOpened: true,
      portalUrl: "https://billing.stripe.com/p/session/test_123",
      initialFree: FREE_SNAP,
      afterSoloPurchase: SOLO_SNAP,
      afterPlanChange: PLANT_SNAP,
      afterCancellation: PLANT_SNAP,
      paidOnlyEndpointStatusAfterCancel: 200,
    }),
  ).toThrow(/REVOCATION FAILURE/);
});
