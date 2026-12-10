/**
 * #4693: web /v3 had no account, sign-out or help anywhere (151 controls on a
 * Pixel, none of them). The drawer footer now names the signed-in account and
 * offers Sign out, like the mobile host. Rendered with renderToStaticMarkup —
 * the hub's node vitest pattern (see ScopePicker.notice.test.tsx).
 */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { HubAccountFooter } from "./HubAccountFooter";
import { NotebookActionsMenu, NotebookActionsMenuProvider } from "./notebook-actions-menu";

const html = (email: string | null, signingOut = false, build?: string | null) =>
  renderToStaticMarkup(<HubAccountFooter email={email} signingOut={signingOut} build={build} onSignOut={() => {}} />);

describe("HubAccountFooter", () => {
  it("names the signed-in account and offers an enabled Sign out", () => {
    const out = html("tech@example.com");
    expect(out).toContain("tech@example.com");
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
