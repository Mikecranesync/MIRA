import { expect, test, type Page } from "playwright/test";
import { fileURLToPath } from "node:url";

const viewport = { width: 2304, height: 1440 };
const topInset = 24;
const taskbarInset = 84;
const safeBottom = viewport.height - taskbarInset;
const mobileCss = (file: string) =>
  fileURLToPath(new URL(`../../../mira-mobile/src/${file}`, import.meta.url));

async function wrapInMobileHost(page: Page) {
  await page.addStyleTag({ path: mobileCss("unified/unified.css") });
  // Recreate the native host below the top inset with the real lab sidebar.
  await page.locator(".fl-shell").evaluate((shell) => {
    const root = document.createElement("div");
    root.className = "unified-root";
    const host = document.createElement("div");
    host.className = "unified-host";
    shell.before(root);
    root.append(host);
    host.append(shell);
  });
}

test.use({ viewport, hasTouch: true });

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setSafeAreaInsetsOverride", {
    insets: { top: topInset, bottom: taskbarInset },
  });
});

test("the inset mobile host keeps the wide sidebar footer above the taskbar", async ({ page }) => {
  await page.goto("/?surface=mobile&scenario=project-tree&embed=1");
  await wrapInMobileHost(page);
  const sidebar = page.locator(".fl-shell__sidebar");
  const footer = sidebar.locator(".fl-shell__nav-footer");
  const result = await footer.evaluate((element) => ({
    footerBottom: element.getBoundingClientRect().bottom,
    sidebarBottom: element.parentElement!.getBoundingClientRect().bottom,
    sidebarTop: element.parentElement!.getBoundingClientRect().top,
  }));
  expect(result.sidebarTop).toBe(topInset);
  expect(result.sidebarBottom).toBe(viewport.height);
  expect(result.footerBottom).toBeLessThanOrEqual(safeBottom);
});

test("the Latest button stays outside the reply viewport and still scrolls to the end", async ({ page }, testInfo) => {
  await page.goto("/?surface=mobile&scenario=grounded-answer&thread=assistant&embed=1");
  await wrapInMobileHost(page);
  const thread = page.locator(".fl-thread__viewport");
  await thread.locator('[data-role="assistant"]').first().evaluate((reply) => {
    const paragraph = document.createElement("p");
    paragraph.textContent = "Example answer text for the tablet layout. ".repeat(530);
    reply.append(paragraph);
  });
  await thread.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect.poll(() => thread.evaluate((element) => element.scrollTop)).toBeGreaterThan(350);
  await thread.hover();
  await page.mouse.wheel(0, -350);
  const latest = page.getByRole("button", { name: "Jump to latest" });
  await expect(latest).toBeVisible();
  const threadBounds = (await thread.boundingBox())!;
  const latestBounds = (await latest.boundingBox())!;
  expect(latestBounds.y).toBeGreaterThanOrEqual(threadBounds.y + threadBounds.height);
  await page.screenshot({ path: testInfo.outputPath("latest-landscape.png") });
  await latest.click();
  await expect(latest).toBeHidden();
  await expect.poll(() => thread.evaluate((element) =>
    element.scrollHeight - element.scrollTop - element.clientHeight,
  )).toBeLessThanOrEqual(2);
});

test("the large source photo and its Close control clear the taskbar", async ({ page }, testInfo) => {
  await page.setContent(`
    <div class="unified-root" style="position: relative; --fl-workspace-space-4: 16px">
      <div class="sheet-backdrop">
        <div class="sheet" role="dialog" aria-label="Nameplate source">
          <h3>Nameplate source</h3>
          <p>Searchable source</p>
          <img style="width: 100%; height: 60vh; object-fit: contain" alt="">
          <button>Close</button>
        </div>
      </div>
    </div>`);
  await page.addStyleTag({ path: mobileCss("app.css") });
  await page.addStyleTag({ path: mobileCss("unified/unified.css") });
  const dialog = page.getByRole("dialog");
  const close = dialog.getByRole("button", { name: "Close" });
  await close.click({ trial: true });
  for (const locator of [dialog, dialog.locator("img"), close]) {
    const bounds = (await locator.boundingBox())!;
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(safeBottom);
  }
  await page.screenshot({ path: testInfo.outputPath("photo-landscape.png") });
});

test("scanner and LOOK controls stay above the native taskbar during scroll", async ({ page }, testInfo) => {
  await page.setContent(`
    <div class="unified-root" style="position: relative; --fl-workspace-space-4: 16px">
      <div class="sheet-backdrop">
        <div class="sheet" role="dialog" aria-label="Sensor">
          <div style="height: 1500px">Example LOOK evidence</div>
          <button>← Modes</button>
          <div class="sensor-overlay" role="dialog" aria-label="Scan FactoryLM QR">
            <div class="content bottompad">
              <button>← Sensor</button>
              <div class="scanbox"><div class="scan-overlay"><button>Start scanner</button></div></div>
              <label>Or enter the asset tag manually <input></label>
              <button>Go</button>
            </div>
          </div>
        </div>
      </div>
    </div>`);
  await page.addStyleTag({ path: mobileCss("app.css") });
  await page.addStyleTag({ path: mobileCss("unified/unified.css") });
  const scanner = page.getByRole("dialog", { name: "Scan FactoryLM QR" });
  const scanContent = (await scanner.locator(".content").boundingBox())!;
  expect(scanContent.y).toBeGreaterThanOrEqual(topInset);
  expect(scanContent.y + scanContent.height).toBeLessThanOrEqual(safeBottom);
  for (const label of ["← Sensor", "Start scanner", "Go"]) {
    const button = scanner.getByRole("button", { name: label, exact: true });
    await button.click({ trial: true });
    const bounds = (await button.boundingBox())!;
    expect(bounds.y + bounds.height, label).toBeLessThanOrEqual(safeBottom);
  }
  await page.screenshot({ path: testInfo.outputPath("scanner-landscape.png") });

  await scanner.evaluate((element) => element.remove());
  const look = page.getByRole("dialog", { name: "Sensor", exact: true });
  const modes = look.getByRole("button", { name: "← Modes" });
  await modes.click({ trial: true });
  const bounds = (await modes.boundingBox())!;
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(safeBottom);
  await page.screenshot({ path: testInfo.outputPath("look-landscape.png") });
});
