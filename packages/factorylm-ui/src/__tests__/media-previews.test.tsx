/**
 * Photo thumbnails and openable references (owner ask, 2026-10-05).
 *
 * Before this: a photo the technician took rendered as a table of its file
 * UUID, and tapping a citation opened a panel that said "Document content is
 * not connected". A host that knows where the bytes live now says so on the
 * part (`previewUrl` on a visual observation, `href` on a source) and the
 * shell renders it the way any site does: a thumbnail that opens the full
 * photo, and a document that opens at the cited page.
 *
 * Run: cd apps/factorylm-ui-lab && bun test ../../packages/factorylm-ui/src/__tests__/media-previews.test.tsx
 */
import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import type { InteractionPart, ShellFixture } from "@factorylm/interaction";
import { renderHarness, type HarnessView } from "./harness";

const views: HarnessView[] = [];
afterEach(() => { views.splice(0).forEach((v) => v.cleanup()); });

function withParts(map: (p: InteractionPart) => InteractionPart) {
  return (f: ShellFixture): ShellFixture => ({
    ...f,
    thread: { ...f.thread, turns: f.thread.turns.map((t) => ({ ...t, parts: t.parts.map(map) })) },
  });
}

function render(fixture: "machine-evidence" | "grounded-answer", map?: (p: InteractionPart) => InteractionPart): HarnessView {
  const view = renderHarness({ surface: "web", fixture, ...(map ? { transformFixture: withParts(map) } : {}) });
  views.push(view);
  return view;
}

const PHOTO = "/api/namespace/files/file-nameplate/";
const photoWithPreview = (p: InteractionPart): InteractionPart =>
  p.type === "visual_observation" ? { ...p, observation: { ...p.observation, previewUrl: PHOTO } } : p;
const sourceWith = (href: string) => (p: InteractionPart): InteractionPart =>
  p.type === "source" ? { ...p, source: { ...p.source, href } } : p;

function photoCard(view: HarnessView): HTMLElement {
  const card = view.container.querySelector<HTMLElement>('[data-part-type="visual_observation"]');
  if (!card) throw new Error("no visual_observation card rendered");
  return card;
}

function openFirstSource(view: HarnessView): HTMLElement {
  const chip = view.container.querySelector<HTMLButtonElement>('[data-part-type="source"]');
  if (!chip) throw new Error("no source chip rendered");
  view.click(chip);
  const viewer = document.querySelector<HTMLElement>('[aria-label="Source viewer"]');
  if (!viewer) throw new Error("source viewer did not open");
  return viewer;
}

describe("photo observation", () => {
  it("shows a thumbnail of the photo that opens the full-size image", () => {
    const card = photoCard(render("machine-evidence", photoWithPreview));
    const img = card.querySelector("img");
    expect(img?.getAttribute("src")).toBe(PHOTO);
    expect(img?.getAttribute("loading")).toBe("lazy");
    expect(img?.getAttribute("alt")).toContain("Photo");
    const link = img?.closest("a");
    expect(link?.getAttribute("href")).toBe(PHOTO);
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toContain("noopener");
  });

  it("does not print the raw file id once the photo itself is shown", () => {
    const card = photoCard(render("machine-evidence", photoWithPreview));
    expect(card.textContent).not.toContain("file-nameplate");
    expect(card.getAttribute("data-file-id")).toBe("file-nameplate");
  });

  it("control — without a preview address the card stays facts-only, file id included", () => {
    const card = photoCard(render("machine-evidence"));
    expect(card.querySelector("img")).toBeNull();
    expect(card.textContent).toContain("file-nameplate");
  });

  it("refuses a same-site-looking path a browser would send to another site", () => {
    const card = photoCard(render("machine-evidence", (p) =>
      p.type === "visual_observation" ? { ...p, observation: { ...p.observation, previewUrl: "/\\evil.example/x.jpg" } } : p));
    expect(card.querySelector("img")).toBeNull();
    expect(card.querySelector("a")).toBeNull();
  });

  it("refuses an address that is not a web or same-site path", () => {
    const card = photoCard(render("machine-evidence", (p) =>
      p.type === "visual_observation" ? { ...p, observation: { ...p.observation, previewUrl: "javascript:alert(1)" } } : p));
    expect(card.querySelector("img")).toBeNull();
    expect(card.querySelector("a")).toBeNull();
  });
});

describe("source viewer", () => {
  it("shows a cited photograph as a whole, fitted image rather than a native-size frame", () => {
    const href = "/api/namespace/files/photo-9/";
    const viewer = openFirstSource(render("grounded-answer", (p) =>
      p.type === "source" ? { ...p, source: { ...p.source, href, media: "image" } } : p));
    const img = viewer.querySelector("img.fl-source-viewer__image");
    expect(img?.getAttribute("src")).toBe(href);
    expect(viewer.querySelector("iframe")).toBeNull();
  });

  it("opens a same-site document inline at the cited page, with a link to open it in a new tab", () => {
    const href = "/api/namespace/files/doc-1/#page=47";
    const viewer = openFirstSource(render("grounded-answer", sourceWith(href)));
    const frame = viewer.querySelector("iframe");
    expect(frame?.getAttribute("src")).toBe(href);
    const open = Array.from(viewer.querySelectorAll("a")).find((a) => a.textContent?.includes("Open document"));
    expect(open?.getAttribute("href")).toBe(href);
    expect(open?.getAttribute("target")).toBe("_blank");
    expect(viewer.textContent).not.toContain("not connected");
  });

  it("links an off-site manual without embedding it (other sites refuse to be framed)", () => {
    const href = "https://literature.example.com/manual.pdf#page=12";
    const viewer = openFirstSource(render("grounded-answer", sourceWith(href)));
    expect(viewer.querySelector("iframe")).toBeNull();
    const open = Array.from(viewer.querySelectorAll("a")).find((a) => a.textContent?.includes("Open document"));
    expect(open?.getAttribute("href")).toBe(href);
  });

  it("control — without an address it says the original isn't available, and links nothing", () => {
    const viewer = openFirstSource(render("grounded-answer"));
    expect(viewer.querySelector("iframe")).toBeNull();
    expect(viewer.querySelector("a")).toBeNull();
    expect(viewer.textContent).toContain("isn't available");
  });

  it("refuses an address that is not a web or same-site path", () => {
    const viewer = openFirstSource(render("grounded-answer", sourceWith("javascript:alert(1)")));
    expect(viewer.querySelector("iframe")).toBeNull();
    expect(viewer.querySelector("a")).toBeNull();
  });

  // #4285 Codex F1: browsers normalise "/\\host" and "/<tab>/host" to another
  // origin, so a path that only LOOKS same-site must never be framed or linked.
  it.each([
    ["slash-backslash", "/\\evil.example/doc.pdf"],
    ["slash-tab-slash", "/\t/evil.example/doc.pdf"],
    ["slash-newline-slash", "/\n/evil.example/doc.pdf"],
  ])("refuses a %s address that a browser would send to another site", (_label, href) => {
    const viewer = openFirstSource(render("grounded-answer", sourceWith(href)));
    expect(viewer.querySelector("iframe")).toBeNull();
    expect(viewer.querySelector("a")).toBeNull();
  });
});

// Staging proof on #4285 showed "Open document in a new tab" rendering like plain
// text (the shell's base styles flatten anchors). It is an action, so it wears the
// accent ink and an underline, and both openers show a focus ring.
describe("open affordances look like links", () => {
  const css = readFileSync(new URL("../conversation.css", import.meta.url), "utf8");
  const rule = (selector: string) => css.split("\n").find((l) => l.startsWith(`${selector} {`)) ?? "";
  it("the source viewer's open link is accent-coloured and underlined", () => {
    const open = rule(".fl-source-viewer__open");
    expect(open).toContain("color: var(--fl-workspace-accent-ink)");
    expect(open).toContain("text-decoration: underline");
  });
  it("both openers show a keyboard focus ring", () => {
    expect(css).toMatch(/\.fl-source-viewer__open:focus-visible, \.fl-photo:focus-visible \{ outline: 2px solid var\(--fl-workspace-accent\)/);
  });
  it("source viewer stays opaque with isolated stacking (no semi-transparent chat bleed-through)", () => {
    const viewer = rule(".fl-source-viewer");
    expect(viewer).toContain("isolation: isolate");
    expect(viewer).toContain("background: var(--fl-workspace-surface, var(--fl-surface))");
    const slideEnd = css.match(/@keyframes flViewerSlideEnd\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
    const slideUp = css.match(/@keyframes flViewerSlideUp\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
    expect(slideEnd).not.toMatch(/opacity:\s*0/);
    expect(slideUp).not.toMatch(/opacity:\s*0/);
  });
});
