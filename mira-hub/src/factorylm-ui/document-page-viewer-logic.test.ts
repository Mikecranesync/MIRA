import { describe, expect, it } from "vitest";
import { API_BASE } from "@/lib/config";
import {
  oemEditionNotice,
  failureMessage,
  filenameFromDisposition,
  isPdf,
  nativeFileHref,
  pageCaption,
  pageToShow,
  parseViewerRequest,
  requestBytesHref,
  requestId,
  viewerHref,
  viewerHrefForOem,
  openDocumentHref,
  viewerMode,
} from "./document-page-viewer-logic";

// #5333: a phone citation must open the right source at the right page.
const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH ?? "/hub";
const FILE = "3a0f78a2-1111-4222-8333-944445555666";

describe("viewerHref and parseViewerRequest round-trip the file and the cited page", () => {
  it("carries file and page", () => {
    const href = viewerHref(FILE, 47);
    expect(href).toBe(`${BASE_PATH}/v3/source/?file=${FILE}&page=47`);
    expect(parseViewerRequest(href.slice(href.indexOf("?")))).toEqual({ fileId: FILE, page: 47 });
  });
  it("no page, no page parameter", () => {
    expect(viewerHref(FILE, null)).toBe(`${BASE_PATH}/v3/source/?file=${FILE}`);
    expect(parseViewerRequest(`?file=${FILE}`)).toEqual({ fileId: FILE, page: null });
  });
  it("encodes an odd id instead of letting it break the query", () => {
    expect(parseViewerRequest(viewerHref("a&page=9", 2).split("?")[1])).toEqual({ fileId: "a&page=9", page: 2 });
  });
  it("a bad page is no page, never a wrong page", () => {
    for (const p of ["0", "-3", "2.5", "x", "", "9999999999999999999"]) {
      expect(parseViewerRequest(`?file=${FILE}&page=${p}`)?.page).toBeNull();
    }
  });
  it("control: missing file is no request", () => {
    expect(parseViewerRequest("?page=4")).toBeNull();
    expect(parseViewerRequest("")).toBeNull();
  });
});

describe("viewerMode", () => {
  it("draws the cited page inside an iframe even when Chromium has a native PDF viewer", () => {
    expect(viewerMode(true, { embedded: true, page: 18 })).toBe("render");
  });
  it("draws the cited page in a new tab even when Chromium has a native PDF viewer", () => {
    expect(viewerMode(true, { embedded: false, page: 18 })).toBe("render");
  });
  it("draws the first page for an embedded document without a citation page", () => {
    expect(viewerMode(true, { embedded: true, page: null })).toBe("render");
  });
  it("lets a top-level uncited desktop viewer open the original directly", () => {
    expect(viewerMode(true, { embedded: false, page: null })).toBe("native");
  });
  it("#6119 R2 F2: a manufacturer manual never hands off to the native viewer, so its edition line and vendor link stay", () => {
    expect(viewerMode(true, { embedded: false, page: null, manufacturerManual: true })).toBe("render");
    expect(viewerMode(true, { embedded: false, page: null, manufacturerManual: false })).toBe("native"); // control: an upload still may
  });
  it("draws the page for Android Chrome and browsers without a viewer flag", () => {
    expect(viewerMode(false, { embedded: false, page: null })).toBe("render");
    expect(viewerMode(undefined, { embedded: false, page: null })).toBe("render");
  });
});

describe("nativeFileHref is the byte route, at the page for a native viewer", () => {
  it("with and without a page", () => {
    expect(nativeFileHref(FILE, 47)).toBe(`${API_BASE}/api/namespace/files/${FILE}/#page=47`);
    expect(nativeFileHref(FILE, null)).toBe(`${API_BASE}/api/namespace/files/${FILE}/`);
  });
});

describe("pageToShow", () => {
  it("shows the cited page when the file has it", () => {
    expect(pageToShow(47, 312)).toEqual({ page: 47, outOfRange: false });
    expect(pageToShow(312, 312)).toEqual({ page: 312, outOfRange: false });
  });
  it("says so instead of silently showing another page when the cited page is missing", () => {
    expect(pageToShow(313, 312)).toEqual({ page: 1, outOfRange: true });
  });
  it("no cited page starts at page 1", () => {
    expect(pageToShow(null, 312)).toEqual({ page: 1, outOfRange: false });
  });
});

describe("filenameFromDisposition reads the file route's header", () => {
  it("decodes the route's percent-encoded name", () => {
    expect(filenameFromDisposition('inline; filename="GS10 manual %E2%80%93 rev B.pdf"')).toBe("GS10 manual – rev B.pdf");
  });
  it("prefers filename*", () => {
    expect(filenameFromDisposition("inline; filename=\"x.pdf\"; filename*=UTF-8''Gr%C3%BCn.pdf")).toBe("Grün.pdf");
  });
  it("control: no header, no name", () => {
    expect(filenameFromDisposition(null)).toBeNull();
    expect(filenameFromDisposition("inline")).toBeNull();
  });
});

describe("isPdf", () => {
  it("accepts PDF only", () => {
    expect(isPdf("application/pdf")).toBe(true);
    expect(isPdf("application/pdf; charset=binary")).toBe(true);
    expect(isPdf("image/jpeg")).toBe(false);
    expect(isPdf(null)).toBe(false);
  });
});

describe("failureMessage and pageCaption say exactly what happened", () => {
  it("a fresh sign-in case is named, not shown as a blank page", () => {
    expect(failureMessage(401)).toMatch(/signed out/i);
    expect(failureMessage(404)).toMatch(/no longer/i);
    expect(failureMessage(500)).toMatch(/Open document/);
  });
  it("#6119 R2 F1/F3: a switched-off viewer and a busy Hub say so for a manufacturer manual", () => {
    expect(failureMessage(404, true, "oem_viewer_disabled")).toBe("The manual viewer is off here. Use Open document.");
    expect(failureMessage(404, true, "not_stored")).toBe("This manual isn't stored here yet. Use Open document.");
    expect(failureMessage(503, true, "busy")).toBe("This manual is busy right now. Try again in a moment, or use Open document.");
    expect(failureMessage(404, false, "oem_viewer_disabled")).toMatch(/no longer/i); // control: an upload's 404 is unchanged
  });
  it("names source, page and revision", () => {
    expect(pageCaption("GS10 manual.pdf", 47, 312, FILE)).toBe("GS10 manual.pdf · page 47 of 312 · file 3a0f78a2");
  });
});

// #6119: a public manufacturer manual, opened by its shared-library row id.
describe("the viewer opens a manufacturer manual by its row id", () => {
  const ENTRY = "6119beef-0000-4000-8000-000000000001";
  it("round-trips the row id and the cited page", () => {
    const href = viewerHrefForOem(ENTRY, 906);
    expect(href).toBe(`${BASE_PATH}/v3/source/?oem=${ENTRY}&page=906`);
    expect(parseViewerRequest(href.slice(href.indexOf("?")))).toEqual({ oemId: ENTRY, page: 906 });
  });
  it("reads the Hub's copy from the manual byte route, never the vendor", () => {
    const req = parseViewerRequest(`?oem=${ENTRY}&page=906`)!;
    expect(requestBytesHref(req, null)).toBe(`${API_BASE}/api/oem-sources/${ENTRY}/`);
    expect(requestBytesHref(req, 906)).toBe(`${API_BASE}/api/oem-sources/${ENTRY}/#page=906`);
    expect(requestId(req)).toBe(ENTRY);
  });
  it("control: a file request still reads the file route", () => {
    const req = parseViewerRequest(`?file=${FILE}&page=3`)!;
    expect(requestBytesHref(req, null)).toBe(`${API_BASE}/api/namespace/files/${FILE}/`);
    expect(requestId(req)).toBe(FILE);
  });
  it("both file and oem is no request, not a guess at which one", () => {
    expect(parseViewerRequest(`?file=${FILE}&oem=${ENTRY}`)).toBeNull();
  });
  it("the vendor address rides along on an allowlisted host and becomes Open document", () => {
    const src = "https://cache.industry.siemens.com/dl/files/g120.pdf";
    const href = viewerHrefForOem(ENTRY, 906, src);
    const req = parseViewerRequest(href.slice(href.indexOf("?")))!;
    expect(req).toEqual({ oemId: ENTRY, page: 906, sourceUrl: src });
    expect(openDocumentHref(req, 906)).toBe(`${src}#page=906`);
    expect(requestBytesHref(req, null)).toBe(`${API_BASE}/api/oem-sources/${ENTRY}/`);
  });
  it("an off-list or http vendor address is dropped; Open document falls back to the byte route", () => {
    expect(viewerHrefForOem(ENTRY, 906, "https://evil.example.com/x.pdf")).toBe(`${BASE_PATH}/v3/source/?oem=${ENTRY}&page=906`);
    const req = parseViewerRequest(`?oem=${ENTRY}&page=906&src=${encodeURIComponent("http://cache.industry.siemens.com/x.pdf")}`)!;
    expect(req).toEqual({ oemId: ENTRY, page: 906 });
    expect(openDocumentHref(req, 906)).toBe(`${API_BASE}/api/oem-sources/${ENTRY}/#page=906`);
  });
  it("control: a file request opens its own byte route", () => {
    const req = parseViewerRequest(`?file=${FILE}&page=3`)!;
    expect(openDocumentHref(req, 3)).toBe(`${API_BASE}/api/namespace/files/${FILE}/#page=3`);
  });
  it("a manual the Hub could not load says so and points at Open document", () => {
    expect(failureMessage(502)).toBe("This manual can't be loaded here. Use Open document.");
  });
});

describe("oemEditionNotice — names the edition MIRA read, by construction the stored copy (#6119)", () => {
  const oem = { oemId: "6119beef-0000-4000-8000-000000000001", page: 906 };
  it("a manufacturer manual names the day its edition was read in", () => {
    expect(oemEditionNotice(oem, "2026-11-20T08:00:00.000Z")).toBe("Manufacturer's manual, edition read in 2026-11-20.");
  });
  it("a missing or unreadable date still names it a manufacturer's manual, and never claims a date", () => {
    expect(oemEditionNotice(oem, null)).toBe("Manufacturer's manual.");
    expect(oemEditionNotice(oem, "")).toBe("Manufacturer's manual.");
    expect(oemEditionNotice(oem, "yesterday-ish")).toBe("Manufacturer's manual.");
  });
  it("control — a parked upload is the customer's own file and gets no notice", () => {
    expect(oemEditionNotice({ fileId: "f-1", page: 3 }, "2026-11-20T08:00:00.000Z")).toBeNull();
  });
});

describe("a manufacturer manual not stored yet points at the vendor link (#6119)", () => {
  it("404 on a manufacturer manual says it is not stored here yet", () => {
    expect(failureMessage(404, true)).toBe("This manual isn't stored here yet. Use Open document.");
  });
  it("control — 404 on a workspace file still says it is gone", () => {
    expect(failureMessage(404)).toMatch(/no longer/i);
    expect(failureMessage(404, false)).toMatch(/no longer/i);
  });
});
