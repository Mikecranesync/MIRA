import { expect, test } from "playwright/test";

const TOP_INSET = 24;
const TASKBAR_INSET = 84;

for (const [orientation, viewport] of [
  ["portrait", { width: 800, height: 1280 }],
  ["landscape", { width: 1280, height: 800 }],
] as const) {
  test.describe(`Android tablet in ${orientation}`, () => {
    test.use({ hasTouch: true, viewport });

    test("keeps navigation usable and Sign out above the taskbar", async ({ page }) => {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setSafeAreaInsetsOverride", {
        insets: { top: TOP_INSET, bottom: TASKBAR_INSET },
      });
      await page.goto("/?surface=mobile&theme=light&scenario=project-tree");

      const shell = page.locator(".fl-shell");
      const sidebar = page.getByRole("complementary", { name: "FactoryLM navigation" });
      await expect(shell).toHaveAttribute("data-top-layer", "");
      await expect(page.locator(".fl-scrim")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Open navigation" })).toBeHidden();
      await expect(sidebar).toBeVisible();
      await expect(sidebar).not.toHaveAttribute("inert", "");

      const createProject = sidebar.getByRole("button", { name: "New project" });
      await createProject.tap();
      await expect(shell).toHaveAttribute("data-navigation-visible", "false");
      await createProject.tap();

      // Force the fixture tree to overflow so scrolling is tested in both orientations.
      const navScroll = sidebar.locator(".fl-shell__nav-scroll");
      await navScroll.evaluate((element) => {
        const spacer = document.createElement("div");
        spacer.style.blockSize = "1500px";
        element.append(spacer);
      });
      await navScroll.hover();
      await page.mouse.wheel(0, 320);
      await expect.poll(() => navScroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

      await shell.evaluate((element) => element.scrollIntoView({ block: "start" }));
      const signOut = sidebar.getByRole("button", { name: "Sign out" });
      const safeArea = await signOut.evaluate((button) => {
        const sidebar = button.closest("aside")!;
        const bounds = sidebar.getBoundingClientRect();
        return {
          topPadding: parseFloat(getComputedStyle(sidebar).paddingBlockStart),
          footerClearance: Math.min(bounds.bottom, window.innerHeight) - button.getBoundingClientRect().bottom,
        };
      });
      expect(safeArea.topPadding).toBeGreaterThanOrEqual(TOP_INSET);
      expect(safeArea.footerClearance).toBeGreaterThanOrEqual(TASKBAR_INSET);
      await signOut.tap();
      await page.getByText("Adapter log (3)").click();
      await expect(page.getByRole("list", { name: "Adapter log" }).getByRole("listitem")).toHaveText([
        "createProject", "createProject", "signOut",
      ]);
    });
  });
}
