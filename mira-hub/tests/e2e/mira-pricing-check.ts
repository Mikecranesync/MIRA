import { expect, type Page } from "@playwright/test";

export async function assertMiraPricing(page: Page, web: string) {
  const res = await page.goto(web + "/pricing", { waitUntil: "domcontentloaded" });
  expect(res?.status()).toBe(200);
  await expect(page).toHaveTitle(/FactoryLM/i);

  const pathname = new URL(page.url()).pathname;
  if (pathname === "/pricing") {
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
      "href",
      "https://factorylm.com/pricing",
    );
    const body = await page.locator("body").innerText();
    expect(body).toContain("$0");

    // PR smoke checks the deployed site before the candidate is deployed.
    // Explicit candidate URLs exercise the four-plan contract below.
    const founderSolo = page.locator('[data-plan="solo-technician"]');
    if (web === "https://factorylm.com" && (await founderSolo.count()) > 0) {
      await expect(founderSolo).toBeVisible();
      await expect(page.locator('[data-plan="plant-team"]')).toBeVisible();
      await expect(page.locator('a[href="/api/checkout/session"]').first()).toBeVisible();
      expect(body).toContain("$97");
      return;
    }
    for (const plan of ["free", "solo-tech", "plant-team", "connected-pilot"]) {
      await expect(page.locator('[data-plan="' + plan + '"]')).toBeVisible();
    }
    // A plan is either purchasable (checkout link) or, with no Stripe price set, offers Talk to us.
    for (const plan of ["solo-tech", "plant-team"]) {
      const card = page.locator('[data-plan="' + plan + '"]');
      const action = card.locator(
        'a[href="/api/checkout/session?product=' + plan + '"], a[href^="mailto:mike@factorylm.com"]',
      );
      await expect(action).toHaveCount(1);
      await expect(action).toBeVisible();
    }
    for (const price of ["$29", "$499", "$2,500+"]) expect(body).toContain(price);
    return;
  }

  // PLG_CHECKOUT_ENABLED off (#5747/#4570): /pricing 302s to /demo with Email Mike CTA.
  expect(pathname).toBe("/demo");
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
    "href",
    "https://factorylm.com/demo",
  );
  const body = await page.locator("body").innerText();
  expect(body).not.toMatch(/\$\s?\d/);

  const cta = page.locator('a[href^="mailto:mike@factorylm.com"]', { hasText: /Email Mike/i }).first();
  await expect(cta).toBeVisible();
}
