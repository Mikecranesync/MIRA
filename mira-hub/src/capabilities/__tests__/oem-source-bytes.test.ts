// #6119: the stored copy of a public manufacturer manual. The Hub only reads it: the copy is
// written by the trusted OEM crawler with the chunks it was indexed from (mira-crawler
// ingest/source_documents.py), so the Hub never contacts a vendor. DB stubbed here; the
// real-Postgres half is oem-source-bytes.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

vi.mock("@/lib/db", () => ({ default: {} }));

import {
  admitDelivery,
  OEM_SOURCE_HOSTS,
  RESOLVE_SOURCE_SQL,
  STORED_COPY_SQL,
  COPY_SLICE_SQL,
  MAX_DELIVERIES,
  allowedSourceUrl,
  deliveriesInFlight,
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

/** `edition` is the file fingerprint the chunk recorded at ingest (R3): omitted = it matches the
 *  copy stored for its address, null = a chunk written before fingerprints existed. */
type Row = { url: string; isPrivate: boolean; edition?: string | null };

type Copy = { content: Buffer; fetched_at: Date | null };

/** A database that honours the resolver's predicate and holds the crawler's stored copies.
 *  `swapTo` replaces a copy's bytes mid-delivery, the way a crawler revision would. */
function fakeDb(entries: Record<string, Row>, copies: Record<string, Copy> = {}) {
  const queries: string[] = [];
  const sliceReads: number[] = [];
  const shaOf = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql === RESOLVE_SOURCE_SQL) {
      const e = entries[String(params[0])];
      if (!e || e.isPrivate || !/^https?:\/\//.test(e.url)) return { rows: [] };
      const stored = copies[e.url];
      const edition = e.edition === undefined ? (stored ? shaOf(stored.content) : null) : e.edition;
      return { rows: [{ source_url: e.url, edition_sha256: edition }] };
    }
    const c = Object.entries(copies).find(([url]) => sha256Hex(url) === params[0])?.[1];
    if (sql === STORED_COPY_SQL) {
      const hit = c && shaOf(c.content) === params[1];
      return { rows: hit ? [{ content_sha256: shaOf(c.content), byte_length: c.content.length, fetched_at: c.fetched_at }] : [] };
    }
    if (sql === COPY_SLICE_SQL) {
      if (!c || shaOf(c.content) !== params[1]) return { rows: [] };
      const from = Number(params[2]) - 1;
      sliceReads.push(from);
      return { rows: [{ part: c.content.subarray(from, from + Number(params[3])) }] };
    }
    throw new Error(`unexpected SQL: ${sql}`);
  };
  // Slices run on a checked-out client inside a short transaction. `stall` makes slice reads hang
  // the way a blocked Postgres statement does: only a `SET LOCAL statement_timeout` ends them, with
  // Postgres's own error, after that many ms (R3 F3).
  const pool = { checkedOut: 0, released: 0, connects: 0, deadlines: [] as number[], stall: false, stallMeta: false };
  const connect = async () => {
    pool.checkedOut += 1;
    pool.connects += 1;
    let deadline: number | null = null;
    return {
      release: () => {
        pool.checkedOut -= 1;
        pool.released += 1;
      },
      query: async (sql: string, params: unknown[] = []) => {
        if (sql === "BEGIN READ ONLY" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
        const m = /^SET LOCAL statement_timeout = (\d+)$/.exec(sql);
        if (m) {
          deadline = Number(m[1]);
          pool.deadlines.push(deadline);
          return { rows: [] };
        }
        if (sql === COPY_SLICE_SQL && pool.stall) {
          return new Promise<never>((_, reject) => {
            if (deadline !== null) setTimeout(() => reject(new Error("canceling statement due to statement timeout")), deadline);
          });
        }
        queries.push(sql);
        if ((sql === RESOLVE_SOURCE_SQL || sql === STORED_COPY_SQL) && pool.stallMeta) {
          return new Promise<never>((_, reject) => {
            if (deadline !== null) setTimeout(() => reject(new Error("canceling statement due to statement timeout")), deadline);
          });
        }
        if (sql === COPY_SLICE_SQL || sql === RESOLVE_SOURCE_SQL || sql === STORED_COPY_SQL) {
          if (deadline === null) throw new Error(`no deadline set before: ${sql}`);
          return query(sql, params);
        }
        throw new Error(`unexpected SQL on a pooled client: ${sql}`);
      },
    };
  };
  // Every read must go through a checked-out, deadline-bound client (R4 F16): the pool's own
  // `query` takes no deadline, so using it fails the test.
  const poolQuery = async (sql: string) => {
    throw new Error(`pool.query used without a deadline: ${sql}`);
  };
  return { deps: { db: { query: poolQuery, connect } } as unknown as SourceDeps, queries, sliceReads, copies, pool };
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts);
    parts.push(value);
  }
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

  it("serves the crawler's stored copy byte for byte, with the date that edition was read in", async () => {
    const { deps } = fakeDb({ [ENTRY]: { url: URL_OK, isPrivate: false } }, { [URL_OK]: { content: PDF, fetched_at: READ_IN } });
    const out = await oemSourceBytes(ENTRY, deps);
    expect(out).toMatchObject({ kind: "ok", byteLength: PDF.length, filename: "g120.pdf", readInAt: READ_IN.toISOString() });
    if (out.kind !== "ok") throw new Error("not ok");
    expect(await readAll(out.stream)).toEqual(PDF);
    expect(deliveriesInFlight()).toBe(0);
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
  it("the copy is looked up by the hash of the server-resolved URL, and no bytes are read before the reader asks", async () => {
    const { deps, queries } = fakeDb({ [ENTRY]: { url: URL_OK, isPrivate: false } }, { [URL_OK]: { content: PDF, fetched_at: READ_IN } });
    const out = await oemSourceBytes(ENTRY, deps);
    expect(queries).toEqual([RESOLVE_SOURCE_SQL, STORED_COPY_SQL]);
    if (out.kind === "ok") await out.stream.cancel();
  });
  // R3 F11/F12: a citation opens only the exact file its quoted text was read from.
  it("a chunk written before fingerprints is not_stored even when a copy exists, and the copy is never looked up", async () => {
    const copies = { [URL_OK]: { content: PDF, fetched_at: READ_IN } };
    const { deps, queries } = fakeDb({ [ENTRY]: { url: URL_OK, isPrivate: false, edition: null } }, copies);
    expect(await oemSourceBytes(ENTRY, deps)).toEqual({ kind: "not_stored" });
    expect(queries).toEqual([RESOLVE_SOURCE_SQL]);
  });
  it("a chunk from another edition of the same address is not_stored: a newer PDF is never served for an older quote", async () => {
    const older = createHash("sha256").update("%PDF older edition").digest("hex");
    const copies = { [URL_OK]: { content: PDF, fetched_at: READ_IN } };
    const { deps, queries } = fakeDb({ [ENTRY]: { url: URL_OK, isPrivate: false, edition: older } }, copies);
    expect(await oemSourceBytes(ENTRY, deps)).toEqual({ kind: "not_stored" });
    expect(queries).toEqual([RESOLVE_SOURCE_SQL, STORED_COPY_SQL]);
  });
  it("a malformed fingerprint is not_stored and the copy is never looked up", async () => {
    const copies = { [URL_OK]: { content: PDF, fetched_at: READ_IN } };
    const { deps, queries } = fakeDb({ [ENTRY]: { url: URL_OK, isPrivate: false, edition: "not-a-sha" } }, copies);
    expect(await oemSourceBytes(ENTRY, deps)).toEqual({ kind: "not_stored" });
    expect(queries).toEqual([RESOLVE_SOURCE_SQL]);
  });
  it("the resolver returns the fingerprint the chunk recorded", () => {
    expect(RESOLVE_SOURCE_SQL).toMatch(/metadata->>'content_sha256' AS edition_sha256/);
  });
  it("a copy with no read-in time still serves, with an empty date", async () => {
    const { deps } = fakeDb({ [ENTRY]: { url: URL_OK, isPrivate: false } }, { [URL_OK]: { content: PDF, fetched_at: null } });
    const out = await oemSourceBytes(ENTRY, deps);
    expect(out).toMatchObject({ kind: "ok", readInAt: "" });
    if (out.kind === "ok") await out.stream.cancel();
  });
  it("the Hub only selects from the copy table: metadata first, then bounded slices of one edition", () => {
    expect(STORED_COPY_SQL).toBe(
      "SELECT content_sha256, byte_length, fetched_at FROM oem_source_documents WHERE url_sha256 = $1 AND content_sha256 = $2",
    );
    expect(COPY_SLICE_SQL).toMatch(/^SELECT substring\(content FROM \$3 FOR \$4\) AS part FROM oem_source_documents WHERE url_sha256 = \$1 AND content_sha256 = \$2$/);
  });
});

// #6119 R2 F3: memory stays bounded however large the manual and however many open it at once.
describe("oemSourceBytes — bounded delivery", () => {
  const BIG = Buffer.alloc(10 * 1024, 7);
  const world = () => fakeDb({ [ENTRY]: { url: URL_OK, isPrivate: false } }, { [URL_OK]: { content: BIG, fetched_at: READ_IN } });
  afterEach(() => expect(deliveriesInFlight()).toBe(0));

  it("reads one slice per pull: a reader that stops asking stops the reads", async () => {
    const { deps, sliceReads } = world();
    const out = await oemSourceBytes(ENTRY, { ...deps, sliceBytes: 1024 });
    if (out.kind !== "ok") throw new Error("not ok");
    const reader = out.stream.getReader();
    const first = await reader.read();
    expect(first.value?.length).toBe(1024);
    await new Promise((r) => setTimeout(r, 20));
    expect(sliceReads.length).toBeLessThanOrEqual(2); // the slice delivered, at most one more queued
    await reader.cancel();
  });
  it("delivers every slice of a large copy in order", async () => {
    const { deps, sliceReads } = world();
    const out = await oemSourceBytes(ENTRY, { ...deps, sliceBytes: 1024 });
    if (out.kind !== "ok") throw new Error("not ok");
    expect(await readAll(out.stream)).toEqual(BIG);
    expect(sliceReads).toEqual([0, 1024, 2048, 3072, 4096, 5120, 6144, 7168, 8192, 9216]);
  });
  it(`at most ${MAX_DELIVERIES} deliveries at once; the next answers busy without reading bytes, and a finished one frees its slot`, async () => {
    const { deps } = world();
    const open = [];
    for (let i = 0; i < MAX_DELIVERIES; i++) open.push(await oemSourceBytes(ENTRY, { ...deps, sliceBytes: 1024 }));
    expect(open.every((o) => o.kind === "ok")).toBe(true);
    expect(deliveriesInFlight()).toBe(MAX_DELIVERIES);
    expect(await oemSourceBytes(ENTRY, deps)).toEqual({ kind: "busy" });
    const first = open[0];
    if (first.kind !== "ok") throw new Error("not ok");
    await readAll(first.stream);
    const again = await oemSourceBytes(ENTRY, deps);
    expect(again.kind).toBe("ok"); // control: the freed slot is usable
    for (const o of [...open.slice(1), again]) if (o.kind === "ok") await o.stream.cancel();
  });
  it("a client that goes away (cancel) frees its slot", async () => {
    const { deps } = world();
    const out = await oemSourceBytes(ENTRY, deps);
    expect(deliveriesInFlight()).toBe(1);
    if (out.kind === "ok") await out.stream.cancel();
    expect(deliveriesInFlight()).toBe(0);
  });
  it("a reader that sits idle is ended and its slot freed", async () => {
    const { deps } = world();
    const out = await oemSourceBytes(ENTRY, { ...deps, idleMs: 10 });
    expect(deliveriesInFlight()).toBe(1);
    await new Promise((r) => setTimeout(r, 40));
    expect(deliveriesInFlight()).toBe(0);
    if (out.kind === "ok") await expect(out.stream.getReader().read()).rejects.toThrow(/idle/);
  });
  it("the metadata step and every slice read carry a database deadline and give their connection back", async () => {
    const { deps, pool } = world();
    const out = await oemSourceBytes(ENTRY, { ...deps, sliceBytes: 4096, sliceDeadlineMs: 1234 });
    if (out.kind !== "ok") throw new Error("not ok");
    expect(await readAll(out.stream)).toEqual(BIG);
    expect(pool.deadlines).toEqual([1234, 1234, 1234, 1234]); // metadata, then three slices
    expect(pool.checkedOut).toBe(0);
    expect(pool.released).toBe(4);
  });
  // R4 F16: the slot is taken before any database work, so a stalled lookup cannot pile up
  // connections past the limit and starve the rest of the Hub.
  it("R4 F16: past the limit a request answers busy without taking a connection", async () => {
    const { deps, pool } = world();
    const open = [];
    for (let i = 0; i < MAX_DELIVERIES; i++) open.push(await oemSourceBytes(ENTRY, deps));
    expect(deliveriesInFlight()).toBe(MAX_DELIVERIES);
    const before = pool.connects;
    expect(await oemSourceBytes(ENTRY, deps)).toEqual({ kind: "busy" });
    expect(pool.connects).toBe(before);
    for (const o of open) if (o.kind === "ok") await o.stream.cancel();
  });
  it("R4 F16: stalled metadata lookups hold at most the limit's connections, end at the deadline, and free their slots", async () => {
    const { deps, pool } = world();
    pool.stallMeta = true;
    const pending = Array.from({ length: MAX_DELIVERIES }, () => oemSourceBytes(ENTRY, { ...deps, sliceDeadlineMs: 15 }));
    const extra = await Promise.all([oemSourceBytes(ENTRY, deps), oemSourceBytes(ENTRY, deps), oemSourceBytes(ENTRY, deps)]);
    expect(extra).toEqual([{ kind: "busy" }, { kind: "busy" }, { kind: "busy" }]);
    await new Promise((r) => setTimeout(r, 5));
    expect(pool.checkedOut).toBe(MAX_DELIVERIES); // precondition: the lookups are stalled holding connections
    for (const p of pending) await expect(p).rejects.toThrow(/statement timeout/);
    expect(deliveriesInFlight()).toBe(0);
    expect(pool.checkedOut).toBe(0);
    pool.stallMeta = false;
    const next = await oemSourceBytes(ENTRY, deps);
    if (next.kind !== "ok") throw new Error(`next viewer got ${next.kind}`);
    expect(await readAll(next.stream)).toEqual(BIG);
  });
  it("R5 F23: a slot the route already holds is used, not a second one, and is given back on every early answer", async () => {
    const { deps } = world();
    const held = admitDelivery();
    if (!held) throw new Error("no slot");
    const out = await oemSourceBytes(ENTRY, deps, held);
    expect(out.kind).toBe("ok");
    expect(deliveriesInFlight()).toBe(1); // the route's slot, not a second
    if (out.kind === "ok") await readAll(out.stream);
    expect(deliveriesInFlight()).toBe(0);
    const { deps: none } = fakeDb({ [ENTRY]: { url: URL_OK, isPrivate: false } });
    for (const id of [ENTRY, "6119beef-0000-4000-8000-0000000000ff", "../../etc"]) {
      const slot = admitDelivery();
      await oemSourceBytes(id, none, slot ?? undefined);
      expect(deliveriesInFlight()).toBe(0);
    }
  });
  it("R4 F16: not_found and not_stored answers give their slot back", async () => {
    const { deps } = fakeDb({ [ENTRY]: { url: URL_OK, isPrivate: false } });
    for (let i = 0; i < MAX_DELIVERIES + 1; i++) {
      expect(await oemSourceBytes(ENTRY, deps)).toEqual({ kind: "not_stored" });
      expect(await oemSourceBytes("6119beef-0000-4000-8000-0000000000ff", deps)).toEqual({ kind: "not_found" });
    }
    expect(deliveriesInFlight()).toBe(0);
  });
  it("R3 F3: stalled slice reads end at the deadline, free their slots and connections, and the next viewer is served", async () => {
    const { deps, pool } = world();
    pool.stall = true;
    const open = [];
    for (let i = 0; i < MAX_DELIVERIES; i++) open.push(await oemSourceBytes(ENTRY, { ...deps, sliceBytes: 1024, sliceDeadlineMs: 15 }));
    const reads = open.map((o) => (o.kind === "ok" ? o.stream.getReader().read() : Promise.reject(new Error("not ok"))));
    await new Promise((r) => setTimeout(r, 5));
    expect(deliveriesInFlight()).toBe(MAX_DELIVERIES); // precondition: every slot is held by a stalled read
    expect(pool.checkedOut).toBe(MAX_DELIVERIES);
    for (const r of reads) await expect(r).rejects.toThrow(/statement timeout/);
    expect(deliveriesInFlight()).toBe(0);
    expect(pool.checkedOut).toBe(0);
    pool.stall = false;
    const next = await oemSourceBytes(ENTRY, deps);
    if (next.kind !== "ok") throw new Error(`next viewer got ${next.kind}`);
    expect(await readAll(next.stream)).toEqual(BIG);
  });
  it("R3 F3: a viewer that leaves mid-read keeps its slot only until the database has stopped that read", async () => {
    const { deps, pool } = world();
    pool.stall = true;
    const out = await oemSourceBytes(ENTRY, { ...deps, sliceBytes: 1024, sliceDeadlineMs: 15 });
    if (out.kind !== "ok") throw new Error("not ok");
    const reader = out.stream.getReader();
    const pending = reader.read().catch(() => null);
    await new Promise((r) => setTimeout(r, 5));
    await reader.cancel();
    expect(deliveriesInFlight()).toBe(1); // the read is still running in Postgres
    await pending;
    await new Promise((r) => setTimeout(r, 30));
    expect(deliveriesInFlight()).toBe(0);
    expect(pool.checkedOut).toBe(0);
  });
  it("manual deliveries can hold at most two of the Hub pool's five connections", () => {
    expect(MAX_DELIVERIES).toBeLessThanOrEqual(2);
  });
  it("a revision swapped in mid-delivery fails the stream rather than splice two editions", async () => {
    const { deps, copies } = world();
    const out = await oemSourceBytes(ENTRY, { ...deps, sliceBytes: 1024 });
    if (out.kind !== "ok") throw new Error("not ok");
    const reader = out.stream.getReader();
    await reader.read();
    copies[URL_OK] = { content: Buffer.alloc(BIG.length, 9), fetched_at: READ_IN };
    await expect((async () => { for (;;) { const r = await reader.read(); if (r.done) return; } })()).rejects.toThrow(/changed/);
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
  // R3 F4: the crawler marks a page that is the file's physical page; it is kept even when it equals
  // the chunk ordinal. Without the marker the legacy guard still applies.
  it("a crawler-marked real page equal to its chunk ordinal is kept", () => {
    expect(oemCitationLink({ ...shared, sourcePage: 47, chunkIndex: 47, pageProvenance: "pdf_page" })).toEqual({
      sourceEntryId: ENTRY,
      page: 47,
    });
  });
  it("an unknown marker, or a marked row with no usable page, asserts no page", () => {
    expect(oemCitationLink({ ...shared, sourcePage: 47, chunkIndex: 47, pageProvenance: "ordinal" })).toEqual({ sourceEntryId: ENTRY, page: null });
    expect(oemCitationLink({ ...shared, sourcePage: null, chunkIndex: 3, pageProvenance: "pdf_page" })).toEqual({ sourceEntryId: ENTRY, page: null });
    expect(oemCitationLink({ ...shared, sourcePage: 0, chunkIndex: 0, pageProvenance: "pdf_page" })).toEqual({ sourceEntryId: ENTRY, page: null });
  });
  it("no Hub copy means no link at all", () => {
    expect(oemCitationLink({ ...shared, isPrivate: true, sourcePage: 9, chunkIndex: 1 })).toBeNull();
  });
});
