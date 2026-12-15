/**
 * #4693: web /v3 had no account, sign-out or help anywhere (151 controls on a
 * Pixel, none of them). The drawer footer now names the signed-in account and
 * offers Sign out, like the mobile host. Rendered with renderToStaticMarkup —
 * the hub's node vitest pattern (see ScopePicker.notice.test.tsx).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ensureAppVersion,
  getAppVersionSnapshot,
  resetAppVersionStoreForTest,
  retryAppVersion,
  subscribeAppVersion,
} from "./app-version";
import { HubAccountFooter } from "./HubAccountFooter";
import { NotebookActionsMenu, NotebookActionsMenuProvider } from "./notebook-actions-menu";

const html = (email: string | null, signingOut = false, build?: string | null) =>
  renderToStaticMarkup(<HubAccountFooter email={email} signingOut={signingOut} build={build} onSignOut={() => {}} />);

describe("HubAccountFooter", () => {
  it("names the signed-in account and offers an enabled Sign out", () => {
    const out = html("tech@example.com");
    expect(out).toContain("tech@example.com");
    expect(out).toMatch(/<a\b[^>]*\bhref="\/upgrade\/?"[^>]*>Plans and billing<\/a>/);
    expect(out).toMatch(/<button type="button">Sign out<\/button>/);
  });

  it("while signing out, the button says so and cannot be pressed twice", () => {
    const out = html("tech@example.com", true);
    expect(out).toMatch(/<button type="button" disabled="">Signing out…<\/button>/);
    expect(out).not.toContain(">Sign out<");
  });

  it("control: with no email known, Sign out is still offered and no empty account line renders", () => {
    const out = html(null);
    expect(out).toContain(">Sign out<");
    expect(out).not.toContain("fl-card__meta");
    expect(out).not.toContain("Plans and billing");
  });

  it("shows the build version label in the /v3 drawer footer when supplied (#6408)", () => {
    const out = html("tech@example.com", false, "v3.481.4 · 60bc433");
    expect(out).toContain("v3.481.4 · 60bc433");
    expect(out).toContain('data-testid="hub-build-version"');
  });

  it("shows the build version label inside the /v3 More menu dialog when supplied (#6408)", () => {
    const out = renderToStaticMarkup(
      <NotebookActionsMenuProvider>
        <NotebookActionsMenu covered={false} build="v3.481.4 · 60bc433" />
      </NotebookActionsMenuProvider>,
    );
    expect(out).toContain("v3.481.4 · 60bc433");
    expect(out).toContain('data-testid="notebook-more-version"');
  });

  it("control: omits the version line in the /v3 More dialog when build is absent", () => {
    const out = renderToStaticMarkup(
      <NotebookActionsMenuProvider>
        <NotebookActionsMenu covered={false} build={null} />
      </NotebookActionsMenuProvider>,
    );
    expect(out).not.toContain("notebook-more-version");
  });
});

describe("shared app-version store retry recovery (#6461)", () => {
  afterEach(() => {
    resetAppVersionStoreForTest();
  });

  it("recovers from an initial 503 with one deduplicated retry and updates both mounted consumers", async () => {
    let calls = 0;
    const fakeFetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("Service Unavailable", { status: 503 });
      }
      return new Response(JSON.stringify({ version: "3.481.5", gitSha: "d203d67a7c29" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const drawerUpdates: (string | null)[] = [];
    const moreUpdates: (string | null)[] = [];
    const unsubDrawer = subscribeAppVersion(() => drawerUpdates.push(getAppVersionSnapshot()));
    const unsubMore = subscribeAppVersion(() => moreUpdates.push(getAppVersionSnapshot()));

    // Initial mount during transient 503: both mounted consumers remain empty, one fetch fires.
    const [firstA, firstB] = await Promise.all([ensureAppVersion(fakeFetch), ensureAppVersion(fakeFetch)]);
    expect(firstA).toBeNull();
    expect(firstB).toBeNull();
    expect(getAppVersionSnapshot()).toBeNull();
    expect(fakeFetch).toHaveBeenCalledTimes(1);

    // Endpoint recovers; opening drawer + More shares ONE deduplicated retry and updates BOTH consumers.
    const [retryA, retryB] = await Promise.all([retryAppVersion(fakeFetch), retryAppVersion(fakeFetch)]);
    expect(retryA).toBe("v3.481.5 · d203d67");
    expect(retryB).toBe("v3.481.5 · d203d67");
    expect(getAppVersionSnapshot()).toBe("v3.481.5 · d203d67");
    expect(fakeFetch).toHaveBeenCalledTimes(2);
    expect(drawerUpdates).toEqual(["v3.481.5 · d203d67"]);
    expect(moreUpdates).toEqual(["v3.481.5 · d203d67"]);

    // Subsequent surface opens reuse the cached label without another fetch.
    expect(await retryAppVersion(fakeFetch)).toBe("v3.481.5 · d203d67");
    expect(fakeFetch).toHaveBeenCalledTimes(2);

    unsubDrawer();
    unsubMore();
  });

  it("recovers after a network rejection and renders the recovered label in both surfaces", async () => {
    let calls = 0;
    const fakeFetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error("network down");
      return new Response(JSON.stringify({ gitSha: "abcdef123456" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    expect(await ensureAppVersion(fakeFetch)).toBeNull();
    const recovered = await retryAppVersion(fakeFetch);
    expect(recovered).toBe("build abcdef1");
    expect(getAppVersionSnapshot()).toBe("build abcdef1");
    expect(fakeFetch).toHaveBeenCalledTimes(2);

    // SSR stays isolated (getServerSnapshot returns null), while rendering the recovered snapshot populates both surfaces.
    const ssrHtml = renderToStaticMarkup(
      <HubAccountFooter email="tech@example.com" signingOut={false} onSignOut={() => {}} />,
    );
    expect(ssrHtml).not.toContain("hub-build-version");

    const footerHtml = renderToStaticMarkup(
      <HubAccountFooter email="tech@example.com" signingOut={false} build={recovered} onSignOut={() => {}} />,
    );
    const moreHtml = renderToStaticMarkup(
      <NotebookActionsMenuProvider>
        <NotebookActionsMenu covered={false} build={recovered} />
      </NotebookActionsMenuProvider>,
    );
    expect(footerHtml).toContain("build abcdef1");
    expect(moreHtml).toContain("build abcdef1");
  });

  it("wires retryAppVersion on both drawer open and More dialog open in production sources", () => {
    const dir = resolve(__dirname);
    const hostSrc = readFileSync(resolve(dir, "hub-host.tsx"), "utf8");
    const footerSrc = readFileSync(resolve(dir, "HubAccountFooter.tsx"), "utf8");
    const moreSrc = readFileSync(resolve(dir, "notebook-actions-menu.tsx"), "utf8");
    expect(hostSrc).toContain("open={view.navigationVisible}");
    expect(footerSrc).toContain("if (open && build === undefined) void retryAppVersion();");
    expect(moreSrc).toContain("if (build === undefined) void retryAppVersion();");
  });
});
