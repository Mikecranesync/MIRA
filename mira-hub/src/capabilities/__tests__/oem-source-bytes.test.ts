// #6119: the stored copy of a public manufacturer manual. The Hub only reads it: the copy is
// written by the trusted OEM crawler with the chunks it was indexed from (mira-crawler
// ingest/source_documents.py), so the Hub never contacts a vendor. DB stubbed here; the
// real-Postgres half is oem-source-bytes.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

vi.mock("@/lib/db", () => ({ default: {} }));

import {
  OEM_SOURCE_HOSTS,
  RESOLVE_SOURCE_SQL,
  STORED_COPY_SQL,
  allowedSourceUrl,
  oemCitationLink,
  oemSourceBytes,
  oemSourceEntryId,
  pdfFilename,
  sha256Hex,
  type SourceDeps,
} from "../oem-source-bytes";

const ENTRY = "6119beef-0000-4000-8000-000000000001";
const URL_OK = "https://cache.industry.siemens.com/dl/files/g120.pdf";
const PDF = Buffer.from("%PDF-1.7\n1 0 obj\n%%EOF\n");
const READ_IN = new Date("2026-11-20T08:00:00.000Z");

type Row = { url: string; isPrivate: boolean };

/** A database that honours the resolver's predicate and holds the crawler's stored copies. */
function fakeDb(entries: Record<string, Row>, copies: Record<string, { content: Buffer; fetched_at: Date | null }> = {}) {
  const queries: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    queries.push(sql);
    if (sql === RESOLVE_SOURCE_SQL) {
      const e = entries[String(params[0])];
      return { rows: e && !e.isPrivate && /^https?:\/\//.test(e.url) ? [{ source_url: e.url }] : [] };
    }
    if (sql === STORED_COPY_SQL) {
      const c = Object.entries(copies).find(([url]) => sha256Hex(url) === params[0]);
      return { rows: c ? [c[1]] : [] };
    }
    throw new Error(`unexpected SQL: ${sql}`);
  };
  return { deps: { db: { query } } as unknown as SourceDeps, queries };
}

describe("allowedSourceUrl — https on a curated vendor host, nothing else", () => {
  it("accepts an allowlisted https manual", () => {
    expect(allowedSourceUrl(URL_OK)?.hostname).toBe("cache.industry.siemens.com");
  });
  it("refuses http, other hosts, look-alike hosts, credentials and odd ports", () => {
    expect(allowedSourceUrl("http://cache.industry.siemens.com/x.pdf")).toBeNull();
    expect(allowedSourceUrl("https://evil.example.com/x.pdf")).toBeNull();
    expect(allowedSourceUrl("https://cache.industry.siemens.com.evil.example/x.pdf")).toBeNull();
    expect(allowedSourceUrl("https://user:pw@cache.industry.siemens.com/x.pdf")).toBeNull();
    expect(allowedSourceUrl("https://cache.industry.siemens.com:8443/x.pdf")).toBeNull();
    expect(allowedSourceUrl("not a url")).toBeNull();
  });
});

describe("OEM_SOURCE_HOSTS matches the curated OEM tiers of mira-crawler/sources.yaml", () => {
  it("is exactly the hosts of 3_manufacturer and 5_reference", () => {
    const yaml = readFileSync(join(__dirname, "../../../../mira-crawler/sources.yaml"), "utf8");
    const hosts = new Set<string>();
    let tier = "";
    for (const line of yaml.split("\n")) {
      const t = /^ {2}(\d_\w+):/.exec(line);
      if (t) tier = t[1];
      const u = /url:\s*"?(https?:\/\/[^/"\s]+)/.exec(line);
      if (u && (tier === "3_manufacturer" || tier === "5_reference")) hosts.add(new URL(u[1]).hostname);
    }
    expect(hosts.size).toBeGreaterThan(5);
    expect([...OEM_SOURCE_HOSTS].sort()).toEqual([...hosts].sort());
  });
});

describe("small helpers", () => {
  it("pdfFilename is the last path segment, made safe", () => {
    expect(pdfFilename(URL_OK)).toBe("g120.pdf");
    expect(pdfFilename("https://cache.industry.siemens.com/")).toBe("manual.pdf");
  });
  it("the resolver reads only non-private rows with a web address", () => {
    expect(RESOLVE_SOURCE_SQL).toMatch(/is_private = false/);
    expect(RESOLVE_SOURCE_SQL).toMatch(/source_url ~ '\^https\?:\/\/'/);
  });
});

describe("oemSourceBytes — the stored edition, read only", () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  afterEach(() => expect(fetchSpy).not.toHaveBeenCalled());

  it("serves the crawler's stored copy with the date that edition was read in", async () => {
    const { deps } = fakeDb({ [ENTRY]: { url: URL_OK, isPrivate: false } }, { [URL_OK]: { content: PDF, fetched_at: READ_IN } });
    expect(await oemSourceBytes(ENTRY, deps)).toEqual({ kind: "ok", bytes: PDF, filename: "g120.pdf", readInAt: READ_IN.toISOString() });
  });
  it("a shared manual with no stored copy is not_stored (the viewer falls back to the vendor link) and nothing is fetched", async () => {
    const { deps } = fakeDb({ [ENTRY]: { url: URL_OK, isPrivate: false } });
    expect(await oemSourceBytes(ENTRY, deps)).toEqual({ kind: "not_stored" });
  });
  it("a non-UUID id, an unknown id, a private row and a non-http URL are not found, and no copy is looked up", async () => {
    const copies = { [URL_OK]: { content: PDF, fetched_at: READ_IN } };
    const { deps, queries } = fakeDb({ [ENTRY]: { url: URL_OK, isPrivate: true }, ["6119beef-0000-4000-8000-000000000002"]: { url: "hub-upload://t/x.pdf", isPrivate: false } }, copies);
    expect(await oemSourceBytes("../../etc", deps)).toEqual({ kind: "not_found" });
    expect(await oemSourceBytes("6119beef-0000-4000-8000-0000000000ff", deps)).toEqual({ kind: "not_found" });
    expect(await oemSourceBytes(ENTRY, deps)).toEqual({ kind: "not_found" });
    expect(await oemSourceBytes("6119beef-0000-4000-8000-000000000002", deps)).toEqual({ kind: "not_found" });
    expect(queries).not.toContain(STORED_COPY_SQL);
  });
  it("the copy is looked up by the hash of the server-resolved URL, never anything the client sent", async () => {
    const { deps, queries } = fakeDb({ [ENTRY]: { url: URL_OK, isPrivate: false } }, { [URL_OK]: { content: PDF, fetched_at: READ_IN } });
    await oemSourceBytes(ENTRY, deps);
    expect(queries).toEqual([RESOLVE_SOURCE_SQL, STORED_COPY_SQL]);
  });
  it("a copy with no read-in time still serves, with an empty date", async () => {
    const { deps } = fakeDb({ [ENTRY]: { url: URL_OK, isPrivate: false } }, { [URL_OK]: { content: PDF, fetched_at: null } });
    expect(await oemSourceBytes(ENTRY, deps)).toMatchObject({ kind: "ok", readInAt: "" });
  });
  it("the stored-copy read only selects; the Hub has no write path to it", () => {
    expect(STORED_COPY_SQL).toMatch(/^SELECT content, fetched_at FROM oem_source_documents WHERE url_sha256 = \$1$/);
  });
});

describe("oemSourceEntryId — which citations open the stored copy", () => {
  beforeEach(() => vi.stubEnv("MIRA_OEM_VIEWER", "1"));
  afterEach(() => vi.unstubAllEnvs());
  const shared = { docId: null, isPrivate: false, entryId: ENTRY, sourceUrl: URL_OK };
  it("a public manufacturer manual chunk carries its row id", () => {
    expect(oemSourceEntryId(shared)).toBe(ENTRY);
  });
  it("a private row never does, even with a web address", () => {
    expect(oemSourceEntryId({ ...shared, isPrivate: true })).toBeNull();
    expect(oemSourceEntryId({ ...shared, isPrivate: undefined })).toBeNull();
  });
  it("an upload keeps its file link alone", () => {
    expect(oemSourceEntryId({ ...shared, docId: "doc-1" })).toBeNull();
  });
  it("no web address, or no row id, is nothing to open", () => {
    expect(oemSourceEntryId({ ...shared, sourceUrl: "hub-upload://t/x.pdf" })).toBeNull();
    expect(oemSourceEntryId({ ...shared, entryId: null })).toBeNull();
  });
  it("default off: with MIRA_OEM_VIEWER unset or not 1/true, no citation opens the Hub's copy", () => {
    vi.stubEnv("MIRA_OEM_VIEWER", "");
    expect(oemSourceEntryId(shared)).toBeNull();
    vi.stubEnv("MIRA_OEM_VIEWER", "0");
    expect(oemSourceEntryId(shared)).toBeNull();
    vi.stubEnv("MIRA_OEM_VIEWER", "true");
    expect(oemSourceEntryId(shared)).toBe(ENTRY);
  });
  it("an address that is not a curated OEM host keeps its raw vendor link (no dead end)", () => {
    expect(oemSourceEntryId({ ...shared, sourceUrl: "https://forum.example.com/t/123" })).toBeNull();
    expect(oemSourceEntryId({ ...shared, sourceUrl: "http://cache.industry.siemens.com/dl/files/g120.pdf" })).toBeNull();
  });
});

describe("oemCitationLink — the page the viewer draws", () => {
  beforeEach(() => vi.stubEnv("MIRA_OEM_VIEWER", "1"));
  afterEach(() => vi.unstubAllEnvs());
  const shared = { docId: null, isPrivate: false, entryId: ENTRY, sourceUrl: URL_OK };
  it("a legacy chunk ordinal stored as the page (sourcePage === chunkIndex) is no page", () => {
    expect(oemCitationLink({ ...shared, sourcePage: 47, chunkIndex: 47 })).toEqual({ sourceEntryId: ENTRY, page: null });
  });
  it("control — a real page is kept", () => {
    expect(oemCitationLink({ ...shared, sourcePage: 906, chunkIndex: 12 })).toEqual({ sourceEntryId: ENTRY, page: 906 });
    expect(oemCitationLink({ ...shared, sourcePage: 906, chunkIndex: null })).toEqual({ sourceEntryId: ENTRY, page: 906 });
  });
  it("no Hub copy means no link at all", () => {
    expect(oemCitationLink({ ...shared, isPrivate: true, sourcePage: 9, chunkIndex: 1 })).toBeNull();
  });
});
