import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, type Locator, type Page } from "playwright";
import { expect } from "playwright/test";

const views = [
  { width: 390, height: 844, top: 24, right: 0, bottom: 24, left: 0 },
  { width: 844, height: 390, top: 0, right: 44, bottom: 22, left: 44 },
  { width: 800, height: 1280, top: 24, right: 0, bottom: 32, left: 0 },
  { width: 1280, height: 800, top: 24, right: 0, bottom: 84, left: 0 },
  { width: 1440, height: 900, top: 0, right: 0, bottom: 0, left: 0 },
] as const;
type View = (typeof views)[number];
type Category = "setup" | "inertness" | "safe-area" | "overflow" | "touch" | "pointer";
type Check = { scenario: string; category: Category; name: string; pass: boolean; observed: unknown };

const [preview, output] = process.argv.slice(2);
if (!preview || !output) throw new Error("Usage: bun e02-viewport-audit.ts http://127.0.0.1:4175 OUTPUT_DIR");
const origin = new URL(preview).origin;
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error("Use the local lab preview on 127.0.0.1.");
await mkdir(output, { recursive: true });

const checks: Check[] = [];
const externalRequests = new Set<string>();
const mobileStyles = resolve(import.meta.dirname, "../../../mira-mobile/src/unified/unified.css");

async function wrapMobileHost(page: Page) {
  // Match the lab's tablet-safe-area spec using the actual native host CSS.
  await page.addStyleTag({ path: mobileStyles });
  await page.locator(".fl-shell").evaluate((shell) => {
    const root = document.createElement("div");
    const host = document.createElement("div");
    root.className = "unified-root";
    host.className = "unified-host";
    shell.before(root);
    root.append(host);
    host.append(shell);
  });
}

async function auditScenario(page: Page, view: View, surface: "hub" | "mobile", thread: "classic" | "assistant") {
  const { width, height, ...insets } = view;
  const scenario = `${width}x${height}-${surface}-${thread}`;
  const record = (category: Category, name: string, pass: boolean, observed: unknown) =>
    checks.push({ scenario, category, name, pass, observed });

  async function panel(locator: Locator, name: string) {
    const visible = await locator.isVisible();
    const inert = await locator.evaluate((element) => Boolean(element.closest("[inert]")));
    record("inertness", name, visible && !inert, { visible, inert });
  }

  async function safeArea(locator: Locator, name: string, touchTarget = true) {
    const bounds = await locator.boundingBox();
    record("safe-area", name, Boolean(bounds &&
      bounds.x >= insets.left && bounds.y >= insets.top &&
      bounds.x + bounds.width <= width - insets.right &&
      bounds.y + bounds.height <= height - insets.bottom), { bounds, insets });
    if (touchTarget) {
      record("touch", name, Boolean(bounds && bounds.width >= 44 && bounds.height >= 44), bounds);
    }
  }

  async function overflow(name: string, layer?: Locator) {
    const boxes = await page.evaluate(() =>
      [document.scrollingElement, document.querySelector(".fl-shell__main"),
        document.querySelector(".fl-thread__viewport, .fl-conversation")].map((element) =>
        element ? [element.clientWidth, element.scrollWidth] : null));
    if (layer) boxes.push(await layer.evaluate((element) => [element.clientWidth, element.scrollWidth]));
    record("overflow", name, boxes.every((box) => box && box[0] === box[1]), boxes);
  }

  async function pointer(locator: Locator, name: string, expected: boolean) {
    const hit = await locator.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const target = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      const label = target?.closest("label");
      return {
        reachesControl: Boolean(target && (element.contains(target) ||
          (label instanceof HTMLLabelElement && label.control === element))),
        target: target?.outerHTML.split(">")[0],
      };
    });
    record("pointer", name, hit.reachesControl === expected, hit);
  }

  let lastCapture = checks.length;
  async function captureFailures(phase: string) {
    if (checks.slice(lastCapture).some((check) => !check.pass)) {
      try {
        await page.screenshot({ path: resolve(output, `${scenario}-${phase}.png`), timeout: 15_000 });
      } catch (error) {
        record("setup", `capture ${phase} screenshot`, false, String(error));
      }
    }
    lastCapture = checks.length;
  }

  try {
    const session = await page.context().newCDPSession(page);
    await session.send("Emulation.setSafeAreaInsetsOverride", { insets });
    await page.goto(`${origin}/?surface=${surface}&scenario=grounded-answer&thread=${thread}&embed=1`);
    await expect(page.getByRole("region", { name: "Conversation" })).toBeVisible();
    if (surface === "mobile") await wrapMobileHost(page);

    const appliedInsets = await page.evaluate(() => {
      const probe = document.createElement("div");
      probe.style.padding = "env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)";
      document.body.append(probe);
      const { paddingTop, paddingRight, paddingBottom, paddingLeft } = getComputedStyle(probe);
      probe.remove();
      return [paddingTop, paddingRight, paddingBottom, paddingLeft].map(parseFloat);
    });
    expect(appliedInsets, "Chromium applied the requested insets").toEqual(Object.values(insets));
    record("setup", "synthetic insets applied", true, appliedInsets);

    const sidebar = page.locator(".fl-shell__sidebar");
    const composer = page.getByRole("textbox", { name: "Ask MIRA", exact: true });
    await panel(sidebar, "initial navigation");
    await safeArea(sidebar.locator(".fl-shell__new-chat"), "New chat");
    await safeArea(sidebar.locator(".fl-shell__nav-footer"), "Navigation footer", false);
    for (const name of ["Settings", "Account · lab technician"]) {
      await safeArea(sidebar.getByRole("button", { name, exact: true }), name);
    }
    await overflow("initial navigation", sidebar);
    await captureFailures("navigation");

    const closeNavigation = sidebar.getByRole("button", { name: "Close navigation", exact: true });
    if (await closeNavigation.isVisible()) {
      await safeArea(closeNavigation, "Close navigation");
      await pointer(composer, "drawer blocks the background composer", false);
      await captureFailures("drawer");
      await closeNavigation.click();
      await expect(sidebar).toBeHidden();
      const openNavigation = page.getByRole("button", { name: "Open navigation", exact: true });
      await safeArea(openNavigation, "Open navigation");
      await captureFailures("open-navigation");
    } else if (surface === "mobile") {
      await page.keyboard.press("Escape");
      await panel(sidebar, "wide tablet navigation after Escape");
      await captureFailures("tablet-navigation");
    }

    await panel(page.getByRole("region", { name: "Conversation" }), "conversation");
    await composer.fill("E02 local viewport evidence");
    await pointer(composer, "composer receives hits with panels closed", true);
    await overflow("composing");
    const attach = page.getByRole("button", { name: "Add attachment", exact: true });
    await safeArea(attach, "Add attachment");
    await safeArea(page.getByRole("button", { name: "Send", exact: true }), "Send");
    await captureFailures("composer");

    await attach.click();
    const menu = page.getByRole("dialog", { name: "Attachment menu", exact: true });
    await panel(menu, "attachment menu");
    for (const name of ["Close attachment menu", "Photo", "File"]) {
      await safeArea(menu.getByRole("button", { name, exact: true }), name);
    }
    if (surface === "mobile") {
      for (const name of ["Camera", "Scan QR code"]) {
        const action = menu.getByRole("button", { name, exact: true });
        await expect(action).toBeEnabled();
        await safeArea(action, name);
      }
    }
    await pointer(composer, "attachment menu blocks the background composer", false);
    await overflow("attachment menu", menu);
    await captureFailures("attachment");
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await pointer(composer, "composer receives hits after attachment menu closes", true);

    const citation = page.locator(".fl-source").first();
    await citation.scrollIntoViewIfNeeded();
    await safeArea(citation, "Open cited source");
    await captureFailures("citation");
    await citation.click();
    const source = page.getByRole("dialog", { name: "Source viewer", exact: true });
    await panel(source, "source viewer");
    const closeSource = source.getByRole("button", { name: "Close source viewer", exact: true });
    await safeArea(closeSource, "Close source viewer");
    await pointer(composer, "source viewer blocks the background composer", false);
    await overflow("source viewer", source);
    await captureFailures("source");
    await closeSource.click();
    await expect(source).toBeHidden();
    await pointer(composer, "composer receives hits after source viewer closes", true);
    await captureFailures("dismissed");
    record("setup", "journey completed", true, null);
  } catch (error) {
    record("setup", "journey completed", false, String(error));
    await captureFailures("error");
  }
}

const browser = await chromium.launch({ args: ["--disable-background-networking"] });
const browserVersion = browser.version();
try {
  for (const view of views) {
    const surfaces = view.width === 800 || view.width === 1280 ? ["hub", "mobile"] as const : ["hub"] as const;
    for (const surface of surfaces) {
      for (const thread of ["classic", "assistant"] as const) {
        const context = await browser.newContext({
          viewport: { width: view.width, height: view.height },
          hasTouch: view.width !== 1440,
          reducedMotion: "reduce",
        });
        try {
          await context.route("**/*", (route) => {
            const url = route.request().url();
            if (new URL(url).origin === origin) return route.continue();
            externalRequests.add(url);
            return route.abort();
          });
          const page = await context.newPage();
          page.setDefaultTimeout(3_000);
          await auditScenario(page, view, surface, thread);
        } finally {
          await context.close();
        }
      }
    }
  }
} finally {
  await browser.close();
}
checks.push({ scenario: "run", category: "setup", name: "only loopback requests",
  pass: externalRequests.size === 0, observed: [...externalRequests] });
for (const check of checks.filter(({ pass }) => !pass)) {
  console.log(`FAIL ${check.scenario} | ${check.category} | ${check.name} | ${JSON.stringify(check.observed)}`);
}
const failed = checks.filter(({ pass }) => !pass).length;
const passing = checks.length - failed;
await Bun.write(resolve(output, "results.json"), JSON.stringify({ browserVersion, passing, failed, checks }, null, 2));
console.log(`Chromium ${browserVersion}: ${passing} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
