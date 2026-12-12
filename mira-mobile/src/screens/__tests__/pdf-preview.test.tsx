// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FilePreview } from "../FilePreview";

const image = "data:image/png;base64,AAAA";
const { task, renderPage } = vi.hoisted(() => ({
  task: {
    promise: Promise.resolve({
      numPages: 140,
      getPage: vi.fn(async () => ({ getViewport: () => ({ width: 612, height: 792 }) })),
    }),
    destroy: vi.fn(async () => {}),
  },
  renderPage: vi.fn(),
}));
vi.mock("unpdf", () => ({
  getResolvedPDFJS: async () => ({ getDocument: () => task }),
  renderPageAsImage: renderPage,
}));
vi.mock("../../api/use-file-bytes", () => ({
  useFileBytes: () => ({ state: "ready", bytes: { url: "blob:pdf", contentType: "application/pdf; charset=binary" } }),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("renders the cited physical page from authenticated bytes without a device handoff", async () => {
  const fetchBytes = vi.fn(async () => new Response(new Uint8Array([1, 2, 3])));
  vi.stubGlobal("fetch", fetchBytes);
  renderPage.mockResolvedValue(image);
  render(<FilePreview fileId="manual" filename="GS10 manual" page={139} />);
  const page = await screen.findByRole("img", { name: "Page 139 of GS10 manual" });
  expect(page.getAttribute("src")).toBe(image);
  expect(fetchBytes).toHaveBeenCalledWith("blob:pdf", { signal: expect.any(AbortSignal) });
  expect(renderPage).toHaveBeenCalledWith(await task.promise, 139, { width: 1600, toDataURL: true });
  expect(screen.queryByText("Open in your PDF viewer")).toBeNull();
});

it("reports an out-of-range citation without showing another page in its place", async () => {
  vi.stubGlobal("fetch", async () => new Response(new Uint8Array([1, 2, 3])));
  render(<FilePreview fileId="manual" filename="GS10 manual" page={141} />);
  expect((await screen.findByRole("alert")).textContent).toContain("Page 141 is outside this PDF (140 pages)");
  expect(renderPage).not.toHaveBeenCalled();
  expect(screen.queryByRole("img")).toBeNull();
});
