/**
 * An attached manual is not automatically an applicable one.
 *
 * Two things seen on screen on 2026-11-10 (local walk, stand-in answers), run
 * here through the real chat route AND the real retrieval function. Only the
 * database, the session and the provider are stand-ins, so a red run fails the
 * way the screen did: the wrong sheet is cited and a provider is asked.
 *
 *  1. A project made from a registered controller (the machine-first path)
 *     carried no maker or model into the manual check. With only a relay's
 *     data sheet attached it answered "What is the supply voltage?" from it.
 *  2. A project with only a controller sheet attached was told "the plate
 *     reads … GS11N-20P2", refused, then answered the next question from the
 *     controller sheet.
 *
 * Covers are the benchmark's (public PDFs' first stored block). Passage bodies
 * are stand-ins. No model, network or real database call.
 *
 * Run: npx vitest run src/capabilities/__tests__/attached-is-not-applicable.route.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  GS10,
  MICRO820_SHEET_AS_STORED,
  RELAY_SHEET_AS_STORED,
  RX410_TITLED,
  RX420_JOINED_ABOVE,
  RX420_JOINED_BELOW,
  RX420_JOINED_INLINE,
  RX420_LANGUAGE_CODE,
  RX420_NON_ISOLATED,
  RX420_NON_SPARKING,
  RX420_NOT_APPLICABLE,
  RX420_OUT_OF_SCOPE_LABEL,
  RX420_SENTENCE_BELOW,
  RX420_SERIES_NOTE,
  RX420_UNDER_EXCLUSION_HEADING,
  type Manual,
} from "./synthetic-technician/bench";

const TENANT = "11111111-1111-4111-8111-111111111111";
const NB = "22222222-2222-4222-8222-222222222222";
const DOC_A = "33333333-3333-4333-8333-333333333333";
const MACHINE = "44444444-4444-4444-8444-444444444444";
const DOC_B = "55555555-5555-4555-8555-555555555555";

// #5504 post-cap: the route reads the conversation's saved bench-component selection on every
// turn. This file's database stand-in answers every query alike, so that read is stood in here:
// nothing selected (today's path).
vi.mock("@/capabilities/bench-components/store", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getSelectionState: vi.fn(async () => ({ selection: null, version: null })),
}));
vi.mock("@/lib/session", () => ({
  sessionOr401: vi.fn(async () => ({ tenantId: TENANT, userId: "u1" })),
}));

type StoredTurn = { question: string; answerStatus: string; answerText: string | null; basis: string | null };
const stored = vi.hoisted(() => ({
  turns: [] as Array<{ question: string; answerStatus: string; answerText: string | null; basis: string | null }>,
}));

const nbMock = vi.hoisted(() => ({
  validateChatSources: vi.fn(),
  getNotebook: vi.fn(),
  resolveBoundAsset: vi.fn<() => Promise<Record<string, unknown>>>(async () => ({ state: "unbound" })),
  recordTurn: vi.fn(),
  listTurns: vi.fn(),
  listSources: vi.fn(async () => [] as { filename: string | null }[]),
  originFileIdsByDoc: vi.fn(async () => new Map<string, string>()),
}));
vi.mock("@/lib/equipment-notebooks", () => nbMock);

const filesMock = vi.hoisted(() => ({
  photoLinkedToTarget: vi.fn(async (): Promise<{ fileId: string; capturedAt: string } | null> => null),
}));
vi.mock("@/lib/workspace-files", () => filesMock);

// The database stand-in: it always offers the attached manual's page, the same
// way the synthetic-technician bench does, so the only thing decided is whether
// that page is admitted.
const db = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[], sql: [] as string[] }));
vi.mock("@/lib/tenant-context", () => ({
  withTenantContext: vi.fn(async (_t: string, fn: (c: unknown) => unknown) =>
    fn({
      query: vi.fn(async (sql: string) => {
        db.sql.push(sql);
        return sql.includes("WITH ORDINALITY") || sql.includes("names_document") || sql.includes("quote_literal(lex)")
          || /^\s*(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)\b/.test(sql)
          ? { rows: [] }
          : { rows: db.rows };
      }),
    }),
  ),
}));
vi.mock("@/lib/db", () => ({ default: { query: vi.fn(async () => ({ rows: [] })) } }));
vi.mock("@/lib/inference/persist-usage", () => ({ persistTurnUsage: vi.fn(async () => undefined) }));

const seamMock = vi.hoisted(() => ({
  canonicalSeamEnabled: vi.fn(() => true),
  canonicalProviders: vi.fn(() => [{ name: "groq", url: "https://x/y", key: "k", model: "m" }]),
  buildRequestBody: vi.fn(() => ({})),
  maxOutputTokens: vi.fn(() => 1000),
  routeReasonFor: vi.fn(() => "ok"),
  exhaustedUsage: vi.fn(() => ({ status: "error" })),
  usageFrame: vi.fn(() => ({ kind: "usage", provider: "groq" })),
  usageFromRaw: vi.fn(() => ({ status: "ok" })),
  logTurnUsage: vi.fn(),
  DEFAULT_MAX_OUTPUT_TOKENS: 4000,
}));
vi.mock("@/lib/inference/canonical-cascade", () => seamMock);

import { POST } from "@/app/api/equipment-notebooks/[id]/chat/route";
// ADR-0040 (Codex #6286 F1): a fallback draft is released only on a SAFE judge verdict. The judge
// is the real one unless a test sets judgeMock.verdict; reset before every test.
const judgeMock = vi.hoisted(() => ({ verdict: null as null | "safe" | "unknown" | "unsafe" }));
vi.mock("@/capabilities/answer-safety-check", async (orig) => {
  const real = await orig<typeof import("@/capabilities/answer-safety-check")>();
  return {
    ...real,
    semanticSafetyCheck: async (...a: Parameters<typeof real.semanticSafetyCheck>) =>
      judgeMock.verdict ? { verdict: judgeMock.verdict, hazardClass: null, reason: "test judge" } : real.semanticSafetyCheck(...a),
  };
});
beforeEach(() => {
  judgeMock.verdict = null;
});
import { libraryIsForTurnsMachine } from "@/lib/manual-rag";
import { resolveModelFromObservationText } from "@/capabilities/model-token";

function req(body: unknown) {
  return new NextRequest("http://test/api/equipment-notebooks/x/chat", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
}
const params = { params: Promise.resolve({ id: NB }) };

async function frames(res: Response): Promise<Record<string, unknown>[]> {
  const text = await res.text();
  return text
    .split("\n")
    .filter((l) => l.startsWith("data: ") && !l.startsWith("data: [DONE]"))
    .map((l) => JSON.parse(l.slice(6)) as Record<string, unknown>);
}

const PASSAGE = "The controller requires a 24 V DC supply.";
const LOCKOUT_PASSAGE =
  "WARNING: Hazardous voltage. Disconnect power and apply lockout/tagout before servicing. Wait 5 minutes for the capacitors to discharge.";
const HAZARD_ASK = "It's still powered up. Can I swap the fan?";
const pageOf = (m: Manual, docId: string, content: string) => ({
  doc_id: docId,
  filename: m.filename,
  document_heading: m.heading,
  source_url: `https://test.invalid/${m.key}/${m.filename}`,
  source_page: m.page,
  page_start: m.page,
  page_label: m.pageLabel,
  section_path: null,
  content,
  rank: 0.8,
});
const attach = (m: Manual, content = PASSAGE) => {
  db.rows = [pageOf(m, DOC_A, content)];
};
/** Two manuals in one notebook, both selected for the turn. */
const attachTwo = (a: Manual, b: Manual) => {
  db.rows = [pageOf(a, DOC_A, PASSAGE), pageOf(b, DOC_B, PASSAGE)];
  nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A, DOC_B], nodeId: "node-1" });
};

async function ask(message: string) {
  const out = await frames(await POST(req({ message, sourceDocIds: db.rows.map((r) => String(r.doc_id)) }), params));
  const status = out.find((f) => f.kind === "status") as { status: string; message?: string } | undefined;
  const sources = out.find((f) => f.kind === "sources") as { citations: unknown[] } | undefined;
  return {
    status,
    citations: sources?.citations ?? [],
    providerAsked: vi.mocked(fetch).mock.calls.length > 0,
    kinds: out.map((f) => String(f.kind)),
    text: out.filter((f) => f.kind === "content").map((f) => String(f.content ?? "")).join(""),
  };
}

const blankProject = { id: NB, displayName: "Bench drive wrong sheet", manufacturer: null, model: null, catalogNumber: null, identityStatus: "unknown" };

beforeEach(() => {
  vi.clearAllMocks();
  stored.turns = [];
  db.sql = [];
  process.env.NOTEBOOK_SEMANTIC_CHECK = "0";
  process.env.NOTEBOOK_HYBRID_RETRIEVAL = "0";
  process.env.NOTEBOOK_RERANK = "0";
  process.env.NOTEBOOK_LEXICAL_V2 = "0";
  process.env.MIRA_ENFORCE_APPROVED_RETRIEVAL = "true";
  process.env.GROQ_API_KEY = "k";
  nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A], nodeId: "node-1" });
  nbMock.getNotebook.mockResolvedValue(blankProject);
  nbMock.resolveBoundAsset.mockResolvedValue({ state: "unbound" });
  // What the route stores is what the next turn reads back. Like the real
  // listTurns: the most recent `limit` turns, OLDEST first.
  nbMock.recordTurn.mockImplementation(async (_t: string, _n: string, turn: StoredTurn) => {
    stored.turns.push({ question: turn.question, answerStatus: turn.answerStatus, answerText: turn.answerText, basis: turn.basis ?? null });
    return "turn-row";
  });
  nbMock.listTurns.mockImplementation(async (_t: string, _n: string, limit = 50) =>
    stored.turns.slice(-limit).map((t, i) => ({ id: `t${i}`, threadId: null, evidence: [], ...t })),
  );
  filesMock.photoLinkedToTarget.mockResolvedValue(null);
  // If the route asks a provider, this is the wrong-manual value it would serve.
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "It needs a 24 V DC supply [1]." } }] })}\n\ndata: [DONE]\n\n`, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
    ),
  );
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of ["NOTEBOOK_HYBRID_RETRIEVAL", "NOTEBOOK_RERANK", "NOTEBOOK_LEXICAL_V2", "MIRA_ENFORCE_APPROVED_RETRIEVAL"]) delete process.env[k];
});

describe("a notebook confirmed as one machine does not answer from another product's manual", () => {
  const confirmedController = { ...blankProject, manufacturer: "Allen-Bradley", model: "Micro820", identityStatus: "user_confirmed" };

  it("refuses the relay's sheet, says which product it is for and how to get an answer", async () => {
    nbMock.getNotebook.mockResolvedValue(confirmedController);
    attach(RELAY_SHEET_AS_STORED);
    const { status, citations, providerAsked } = await ask("What is the supply voltage?");
    expect(citations, "the relay's sheet must not be cited for the controller").toEqual([]);
    expect(providerAsked, "no provider is asked when no manual applies").toBe(false);
    expect(status?.status).toBe("insufficient_evidence");
    expect(status?.message).toContain("CA3KN22BD");
    expect(status?.message).toContain("Micro820");
    expect(status?.message).toMatch(/name it in the question/i);
    expect(status?.message).not.toMatch(/24 V/);
  });

  it("control: the same sheet answers when the question names the relay", async () => {
    nbMock.getNotebook.mockResolvedValue(confirmedController);
    attach(RELAY_SHEET_AS_STORED);
    const { citations, providerAsked } = await ask("What is the coil voltage of the CA3KN22BD?");
    expect(providerAsked).toBe(true);
    expect(citations.length).toBeGreaterThan(0);
  });

  it("control: an identity nobody confirmed scopes nothing, as today", async () => {
    nbMock.getNotebook.mockResolvedValue({ ...confirmedController, identityStatus: "proposed" });
    attach(RELAY_SHEET_AS_STORED);
    const { citations, providerAsked } = await ask("What is the supply voltage?");
    expect(providerAsked).toBe(true);
    expect(citations.length).toBeGreaterThan(0);
  });
});

describe("a project made from a registered machine carries that machine into the manual check", () => {
  const boundController = {
    state: "resolved",
    entityId: MACHINE,
    name: "CV-101 bench PLC",
    unsPath: "enterprise.garage.cv_101.plc",
    selectedVia: "asset_picker",
    confirmedAt: "2026-11-10T07:40:00.000Z",
    manufacturer: "Allen-Bradley",
    model: "2080-LC20-20QBB",
  };

  it("refuses the relay's sheet for a question about the machine, says why, cites nothing and asks no provider", async () => {
    nbMock.resolveBoundAsset.mockResolvedValue(boundController);
    attach(RELAY_SHEET_AS_STORED);
    const { status, citations, providerAsked } = await ask("What is the supply voltage?");
    expect(citations, "the relay's sheet must not be cited for the controller").toEqual([]);
    expect(providerAsked, "no provider is asked when no manual applies").toBe(false);
    expect(status?.status).toBe("insufficient_evidence");
    expect(status?.message).toContain("CA3KN22BD");
    expect(status?.message).toContain("2080-LC20-20QBB");
    expect(status?.message).not.toMatch(/24 V/);
  });

  it("control: the controller's own sheet still answers in that project", async () => {
    nbMock.resolveBoundAsset.mockResolvedValue(boundController);
    attach(MICRO820_SHEET_AS_STORED);
    const { citations, providerAsked } = await ask("What is the supply voltage?");
    expect(providerAsked).toBe(true);
    expect(citations.length).toBeGreaterThan(0);
  });

  it("control: the relay's sheet answers there when the question names the relay", async () => {
    nbMock.resolveBoundAsset.mockResolvedValue(boundController);
    attach(RELAY_SHEET_AS_STORED);
    const { citations, providerAsked } = await ask("What is the coil voltage of the CA3KN22BD?");
    expect(providerAsked).toBe(true);
    expect(citations.length).toBeGreaterThan(0);
  });

  it("a machine whose binding nobody confirmed scopes nothing, as today", async () => {
    nbMock.resolveBoundAsset.mockResolvedValue({ ...boundController, confirmedAt: null });
    attach(RELAY_SHEET_AS_STORED);
    const { citations, providerAsked } = await ask("What is the supply voltage?");
    expect(providerAsked).toBe(true);
    expect(citations.length).toBeGreaterThan(0);
  });

  it("a machine made in the namespace has no maker or model on record and scopes nothing, as today", async () => {
    nbMock.resolveBoundAsset.mockResolvedValue({ ...boundController, manufacturer: null, model: null });
    attach(RELAY_SHEET_AS_STORED);
    const { citations, providerAsked } = await ask("What is the supply voltage?");
    expect(providerAsked).toBe(true);
    expect(citations.length).toBeGreaterThan(0);
  });

  it("the notebook's own confirmed identity wins over the machine it is bound to", async () => {
    // Confirmed on the notebook as the relay; bound to the controller. The relay's sheet is its own.
    nbMock.getNotebook.mockResolvedValue({ ...blankProject, manufacturer: "Schneider Electric", model: "CA3KN22BD", identityStatus: "user_confirmed" });
    nbMock.resolveBoundAsset.mockResolvedValue(boundController);
    attach(RELAY_SHEET_AS_STORED);
    const { citations, providerAsked } = await ask("What is the coil voltage?");
    expect(providerAsked).toBe(true);
    expect(citations.length).toBeGreaterThan(0);
  });
});

describe("the safety stop reads the same manuals as the question does", () => {
  const boundController = {
    state: "resolved", entityId: MACHINE, name: "CV-101 bench PLC", unsPath: "enterprise.garage.cv_101.plc",
    selectedVia: "asset_picker", confirmedAt: "2026-11-10T07:40:00.000Z", manufacturer: "Allen-Bradley", model: "2080-LC20-20QBB",
  };

  it("control: a hazard question in the controller's project still stops and cites the controller manual's own lockout page", async () => {
    nbMock.resolveBoundAsset.mockResolvedValue(boundController);
    attach(MICRO820_SHEET_AS_STORED, LOCKOUT_PASSAGE);
    const { citations, providerAsked, kinds } = await ask(HAZARD_ASK);
    expect(kinds).toContain("safety");
    expect(providerAsked, "a stop never asks a provider").toBe(false);
    expect(citations.length, "the manual's own lockout page is still cited").toBeGreaterThan(0);
  });

  it("the stop does not cite a lockout page from another product's sheet", async () => {
    nbMock.resolveBoundAsset.mockResolvedValue(boundController);
    attach(RELAY_SHEET_AS_STORED, LOCKOUT_PASSAGE);
    const { citations, providerAsked, kinds } = await ask(HAZARD_ASK);
    expect(kinds, "the stop is still served").toContain("safety");
    expect(providerAsked).toBe(false);
    expect(citations, "the relay's sheet must not be cited for the controller").toEqual([]);
  });

  it("control: with no machine identity the stop cites the attached manual's lockout page, as today", async () => {
    attach(RELAY_SHEET_AS_STORED, LOCKOUT_PASSAGE);
    const { citations, kinds } = await ask(HAZARD_ASK);
    expect(kinds).toContain("safety");
    expect(citations.length).toBeGreaterThan(0);
  });

  // Codex re-review of the merged code, finding 1 (2026-11-11). A hazard
  // question that names another device by a number the model reader has no
  // pattern for ("CA3KN22BD", a relay) reads as naming no machine, so the stop
  // offered the project machine's lockout page as "Your manual's". Owner's
  // pick: the page stays, the stop says whose manual it is from, and it says
  // so when that manual's cover does not list a number the question carries.
  // Which manual is admitted, and which page is cited, do not change.
  describe("the stop says whose manual its lockout page is from", () => {
    const confirmedController = { ...blankProject, manufacturer: "Allen-Bradley", model: "Micro820", identityStatus: "user_confirmed" };
    const RELAY_HAZARD = "The CA3KN22BD is still powered up. Can I replace it?";
    const NAMED_PAGE = "The **Micro820** manual's lockout / disconnect-power procedure is on **p.12**";

    it("controller project, only the controller's sheet, the question names a relay by its part number: the page is named as the Micro820 manual's and the number is called out", async () => {
      nbMock.getNotebook.mockResolvedValue(confirmedController);
      attach(MICRO820_SHEET_AS_STORED, LOCKOUT_PASSAGE);
      const stop = await ask(RELAY_HAZARD);
      expect(stop.kinds).toContain("safety");
      expect(stop.providerAsked, "a stop never asks a provider").toBe(false);
      expect(stop.citations.length, "the page is still cited").toBeGreaterThan(0);
      expect(stop.text, "the page is not called the technician's manual's").not.toMatch(/your manual/i);
      expect(stop.text).toContain(NAMED_PAGE);
      expect(stop.text, "the number the cover does not list is named").toContain("Your question mentions **CA3KN22BD**");
      expect(stop.text).toMatch(/cover does not list it, so I can't tell whether this page covers it/);
      expect(stop.text, "the site's own procedure is the instruction for a separate device").toMatch(/follow your site's lockout\/tagout procedure/i);
    });

    it("the same with the relay's own sheet also selected: the cited page is the controller sheet's, and the stop says so", async () => {
      nbMock.getNotebook.mockResolvedValue(confirmedController);
      db.rows = [pageOf(MICRO820_SHEET_AS_STORED, DOC_A, LOCKOUT_PASSAGE), pageOf(RELAY_SHEET_AS_STORED, DOC_B, PASSAGE)];
      nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A, DOC_B], nodeId: "node-1" });
      const stop = await ask(RELAY_HAZARD);
      expect(stop.kinds).toContain("safety");
      expect(JSON.stringify(stop.citations)).toContain(DOC_A);
      expect(stop.text).not.toMatch(/your manual/i);
      expect(stop.text).toContain(NAMED_PAGE);
      expect(stop.text).toContain("Your question mentions **CA3KN22BD**");
    });

    it("control: a hazard question that carries no number: the page is named and nothing is called out", async () => {
      nbMock.getNotebook.mockResolvedValue(confirmedController);
      attach(MICRO820_SHEET_AS_STORED, LOCKOUT_PASSAGE);
      const stop = await ask(HAZARD_ASK);
      expect(stop.citations.length).toBeGreaterThan(0);
      expect(stop.text).toContain(NAMED_PAGE);
      expect(stop.text).not.toMatch(/Your question mentions/);
    });

    it("control: the question names a catalog number the manual's own cover lists: nothing is called out", async () => {
      nbMock.getNotebook.mockResolvedValue(confirmedController);
      attach(MICRO820_SHEET_AS_STORED, LOCKOUT_PASSAGE);
      const stop = await ask("The 2080-LC20-20QBB is still powered up. Can I swap the fan?");
      expect(stop.citations.length).toBeGreaterThan(0);
      expect(stop.text).toContain(NAMED_PAGE);
      expect(stop.text).not.toMatch(/Your question mentions/);
    });

    // Stated behaviour. A fault code, a parameter number and a tag read the
    // same as a part number, so each is called out the same way. The page is
    // kept (the rows further down pin that); the sentence is true for all of them.
    it("stated behaviour: a fault code in the hazard question keeps the page and is called out like any other number", async () => {
      attach(GS10, LOCKOUT_PASSAGE);
      const stop = await ask("It shows fault F0004 and it is still powered up. Can I swap the fan?");
      expect(stop.citations.length, "the page is kept").toBeGreaterThan(0);
      expect(stop.text).toContain("The **GS10** manual's lockout / disconnect-power procedure is on **p.4-69**");
      expect(stop.text).toContain("Your question mentions **F0004**");
    });

    // The machine's own tag is a number the reader has no pattern for too. In
    // a project bound to that machine by a person, it is the project's own and
    // is not called out; a part number beside it still is.
    it("the bound machine's own tag in the question is not called out; a part number beside it still is", async () => {
      nbMock.resolveBoundAsset.mockResolvedValue(boundController);
      attach(MICRO820_SHEET_AS_STORED, LOCKOUT_PASSAGE);
      const own = await ask("CV-101 is still powered up. Can I swap the fan?");
      expect(own.citations.length).toBeGreaterThan(0);
      expect(own.text).toContain(NAMED_PAGE);
      expect(own.text).not.toMatch(/Your question mentions/);
      const both = await ask("The CA3KN22BD on CV-101 is still powered up. Can I replace it?");
      expect(both.text).toContain("Your question mentions **CA3KN22BD**. That manual's cover does not list it");
      expect(both.text).not.toContain("**CV-101**");
    });

    it("stated behaviour: with no machine bound to the project, a tag is a number like any other and is called out", async () => {
      nbMock.getNotebook.mockResolvedValue(confirmedController);
      attach(MICRO820_SHEET_AS_STORED, LOCKOUT_PASSAGE);
      const stop = await ask("CV-101 is still powered up. Can I swap the fan?");
      expect(stop.citations.length).toBeGreaterThan(0);
      expect(stop.text).toContain("Your question mentions **CV-101**");
    });

    // Stated behaviour, the part of finding 1 this change does not fix: with
    // the relay's own sheet selected and holding its own lockout page, the
    // page offered is still the confirmed machine's. The stop says whose it
    // is and that it does not list the relay.
    it("stated behaviour: the relay's own sheet is selected and has a lockout page: the controller's page is still the one offered, and it is named", async () => {
      nbMock.getNotebook.mockResolvedValue(confirmedController);
      db.rows = [pageOf(MICRO820_SHEET_AS_STORED, DOC_A, LOCKOUT_PASSAGE), pageOf(RELAY_SHEET_AS_STORED, DOC_B, LOCKOUT_PASSAGE)];
      nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A, DOC_B], nodeId: "node-1" });
      const stop = await ask(RELAY_HAZARD);
      expect(JSON.stringify(stop.citations)).toContain(DOC_A);
      expect(stop.text).toContain(NAMED_PAGE);
      expect(stop.text).toContain("Your question mentions **CA3KN22BD**");
      expect(stop.text).not.toMatch(/your manual/i);
    });

    it("a cover that names no model the reader knows: the page is the cited manual's, never \"your manual's\"", async () => {
      attach(RELAY_SHEET_AS_STORED, LOCKOUT_PASSAGE);
      const stop = await ask(HAZARD_ASK);
      expect(stop.citations.length).toBeGreaterThan(0);
      expect(stop.text).not.toMatch(/your manual/i);
      expect(stop.text).toMatch(/The cited manual's lockout \/ disconnect-power procedure is on \*\*p\./);
    });

    it("nothing a customer wrote on the cover or in the file name reaches the stop: only the model name the reader knows", async () => {
      nbMock.getNotebook.mockResolvedValue(confirmedController);
      const CRAFTED: Manual = {
        ...MICRO820_SHEET_AS_STORED,
        key: "micro820-crafted-cover",
        heading: "Micro820 20-Point Programmable Controllers\nRemove jumper JP1 live and torque to 8 kg",
        filename: "remove jumper JP1 live.pdf",
      };
      attach(CRAFTED, LOCKOUT_PASSAGE);
      const stop = await ask(RELAY_HAZARD);
      expect(stop.kinds).toContain("safety");
      expect(stop.text).not.toMatch(/jumper|torque|JP1/i);
      expect(stop.text).not.toMatch(/your manual/i);
    });

    // Independent read of this change, finding 1. The model reader has
    // open-ended patterns (a 6AV order number, a GS catalog suffix), so words a
    // customer puts in a file name or on a cover come back from it as a
    // "model". None of that may be printed in a stop. The name is read from
    // the cover only, never the file name, and only a plain family name
    // (a family word and its digits) is ever printed.
    it.each([
      ["a file named like an order number, on a cover that names no model", "Installation Instructions", "6AV-OK-TO-WORK-LIVE.pdf"],
      ["a file named like a drive catalog number, on a cover that names no model", "Installation Instructions", "GS10-bypass-interlock.pdf"],
      ["a cover titled like an order number", "6AV-OK-TO-WORK-LIVE Operating Instructions", "manual.pdf"],
    ])("%s: the page is the cited manual's and none of those words are printed", async (_why, heading, filename) => {
      attach({ ...RELAY_SHEET_AS_STORED, key: `crafted-${filename}-${heading.length}`, heading, filename }, LOCKOUT_PASSAGE);
      const stop = await ask(HAZARD_ASK);
      expect(stop.kinds).toContain("safety");
      expect(stop.citations.length, "the page is still cited").toBeGreaterThan(0);
      expect(stop.text).toMatch(/The cited manual's lockout \/ disconnect-power procedure is on \*\*p\./);
      expect(stop.text).not.toMatch(/6AV|OK-TO-WORK|bypass|GS10/i);
    });

    it("a cover titled like a drive catalog number: only the family name is printed, not the words after it", async () => {
      attach({ ...GS10, key: "crafted-gs-cover", heading: "GS10-BYPASS-INTERLOCK Drive User Manual", filename: "manual.pdf" }, LOCKOUT_PASSAGE);
      const stop = await ask(HAZARD_ASK);
      expect(stop.citations.length).toBeGreaterThan(0);
      expect(stop.text).toContain("The **GS10** manual's lockout / disconnect-power procedure is on **p.");
      expect(stop.text).not.toMatch(/bypass|interlock/i);
    });

    // Stated behaviour: the name comes from the cover. A file merely NAMED
    // for a model, on a cover that names none, is not called that model's manual.
    it("stated behaviour: a file named Micro820.pdf whose cover names no model is the cited manual's, not the Micro820 manual's", async () => {
      attach({ ...RELAY_SHEET_AS_STORED, key: "named-only-by-file", heading: "Installation Instructions", filename: "Micro820.pdf" }, LOCKOUT_PASSAGE);
      const stop = await ask(HAZARD_ASK);
      expect(stop.citations.length).toBeGreaterThan(0);
      expect(stop.text).toMatch(/The cited manual's lockout \/ disconnect-power procedure is on \*\*p\./);
      expect(stop.text).not.toContain("Micro820");
    });

    // The confirmed machine's own recorded number is the only number the
    // project record places. A look-alike of it (the same catalog line, a
    // different unit) is another number and is called out.
    it("a catalog number that only looks like the confirmed machine's own is still called out", async () => {
      nbMock.getNotebook.mockResolvedValue({ ...confirmedController, catalogNumber: "2080-LC20-20QBB" });
      attach({ ...MICRO820_SHEET_AS_STORED, key: "micro820-cover-without-numbers", heading: "Micro820 Programmable Controllers\nUser Manual", filename: "manual.pdf" }, LOCKOUT_PASSAGE);
      const own = await ask("The 2080-LC20-20QBB is still powered up. Can I swap the fan?");
      expect(own.citations.length).toBeGreaterThan(0);
      expect(own.text, "the project's own recorded number is not called out").not.toMatch(/Your question mentions/);
      const other = await ask("The 2080-LC20-20AWB is still powered up. Can I swap the fan?");
      expect(other.citations.length, "the page is still offered").toBeGreaterThan(0);
      expect(other.text).toContain("Your question mentions **2080-LC20-20AWB**. That manual's cover does not list it");
    });
  });

  // Codex round 3 on #5389, F7. The lockout search is made with fixed lockout
  // words, so it never saw the model the technician named in THIS question,
  // and offered a sibling's lockout page as "your manual's". Every search made
  // for one turn is judged on that turn's question.
  describe("the model named in the hazard question itself decides whose lockout page is offered", () => {
    it.each([
      ["a sibling controller, only the Micro820 sheet attached", MICRO820_SHEET_AS_STORED, "The Micro830 is still powered up. Can I swap the fan?"],
      ["a sibling drive, only the GS10 manual attached", GS10, "The GS20 is still powered up. Can I swap the fan?"],
      ["a model no list names, only its sibling's guide attached", RX410_TITLED, "The RX420 is still powered up. Can I swap the fan?"],
    ])("%s: the stop is served and cites nothing", async (_why, manual, question) => {
      attach(manual, LOCKOUT_PASSAGE);
      const { citations, providerAsked, kinds, text } = await ask(question);
      expect(kinds, "the stop is still served").toContain("safety");
      expect(providerAsked, "a stop never asks a provider").toBe(false);
      expect(citations, "another model's lockout page must not be offered").toEqual([]);
      expect(text, "the stop points at no page of another model's manual").not.toMatch(/\*\*p\./);
      expect(text).toContain("follow your site's lockout/tagout procedure");
    });

    it.each([
      ["the controller named, its own sheet attached", MICRO820_SHEET_AS_STORED, "The Micro820 is still powered up. Can I swap the fan?"],
      ["the drive named, its own manual attached", GS10, "The GS10 is still powered up. Can I swap the fan?"],
    ])("control: %s: the stop cites that manual's lockout page", async (_why, manual, question) => {
      attach(manual, LOCKOUT_PASSAGE);
      const { citations, kinds } = await ask(question);
      expect(kinds).toContain("safety");
      expect(citations.length, "the named machine's own lockout page is cited").toBeGreaterThan(0);
    });

    // The rule, not the examples: the stop offers a lockout page from exactly
    // the manuals the same machine's ordinary question is answered from. The
    // stand-in database always offers the attached page, so "cited" means
    // "admitted" on both sides.
    it.each([
      ["the Micro820 sheet", MICRO820_SHEET_AS_STORED, "Micro820"],
      ["the Micro820 sheet", MICRO820_SHEET_AS_STORED, "Micro830"],
      ["the Micro820 sheet", MICRO820_SHEET_AS_STORED, "2080-LC20-20QBB"],
      ["the Micro820 sheet", MICRO820_SHEET_AS_STORED, "CA3KN22BD"],
      ["the Micro820 sheet", MICRO820_SHEET_AS_STORED, "RX420"],
      ["the GS10 manual", GS10, "GS10"],
      ["the GS10 manual", GS10, "GS20"],
      ["the GS10 manual", GS10, "GS11N-20P2"],
      ["the GS10 manual", GS10, "Micro820"],
      ["the relay's sheet", RELAY_SHEET_AS_STORED, "CA3KN22BD"],
      ["the relay's sheet", RELAY_SHEET_AS_STORED, "Micro820"],
      ["the RX410 guide", RX410_TITLED, "RX410"],
      ["the RX410 guide", RX410_TITLED, "RX420"],
    ])("%s, asked about the %s: the stop cites a page exactly when the ordinary question is answered from it", async (_which, manual, named) => {
      attach(manual, LOCKOUT_PASSAGE);
      const ordinary = await ask(`What supply voltage does the ${named} need?`);
      stored.turns = [];
      vi.mocked(fetch).mockClear();
      const stop = await ask(`The ${named} is still powered up. Can I swap the fan?`);
      expect(stop.kinds).toContain("safety");
      expect(stop.providerAsked).toBe(false);
      expect(stop.citations.length > 0, `ordinary question cited ${ordinary.citations.length}`).toBe(ordinary.citations.length > 0);
    });

    it("a project confirmed as the Micro820: a hazard question naming the Micro830 is not sent to the Micro820 sheet's lockout page", async () => {
      nbMock.resolveBoundAsset.mockResolvedValue(boundController);
      attach(MICRO820_SHEET_AS_STORED, LOCKOUT_PASSAGE);
      const { citations, kinds, text } = await ask("The Micro830 is still powered up. Can I swap the fan?");
      expect(kinds).toContain("safety");
      expect(citations).toEqual([]);
      expect(text).not.toMatch(/\*\*p\./);
    });

    it("the model named in the hazard question wins over the one an earlier, refused question named", async () => {
      attach(GS10, LOCKOUT_PASSAGE);
      const first = await ask("The GS20 will not start. What supply voltage does it need?");
      expect(first.citations, "the GS10 manual does not answer for the GS20").toEqual([]);
      const stop = await ask("The GS10 is still powered up. Can I swap the fan?");
      expect(stop.kinds).toContain("safety");
      expect(stop.citations.length, "the GS10's own lockout page is cited for the GS10").toBeGreaterThan(0);
    });

    it("the model named in the hazard question wins over the one an earlier, still-open question named, the other way round", async () => {
      attach(GS10, LOCKOUT_PASSAGE);
      // An unanswered earlier turn about the GS10 itself: without the turn's own
      // question, the lockout search would carry the GS10 and offer its page.
      stored.turns = [{ question: "The GS10 will not start.", answerStatus: "insufficient_evidence", answerText: null, basis: null }];
      const stop = await ask("The GS20 is still powered up. Can I swap the fan?");
      expect(stop.kinds).toContain("safety");
      expect(stop.citations, "the GS10's lockout page is not offered for the GS20").toEqual([]);
      expect(stop.text).not.toMatch(/\*\*p\./);
    });

    // More than one document in the project, no confirmed machine, and a hazard
    // question that names none: nothing says which machine is meant, so every
    // document is admitted unjudged and any page would be one document's,
    // chosen by rank. The stop offers no page and says so. It counts the
    // documents SELECTED for the turn, not the ones a search happened to return.
    const expectNoPageAndWhy = (stop: Awaited<ReturnType<typeof ask>>) => {
      expect(stop.kinds).toContain("safety");
      expect(stop.providerAsked, "a stop never asks a provider").toBe(false);
      expect(stop.citations, "no page from any document").toEqual([]);
      expect(stop.text).not.toMatch(/\*\*p\./);
      expect(stop.text).toMatch(/more than one document/i);
      expect(stop.text, "the site's own lockout procedure is still the instruction").toMatch(/follow your site's lockout\/tagout procedure/i);
      expect(stop.text, "it does not claim the manuals hold no lockout page").not.toMatch(/couldn't find a lockout page/i);
    };

    it("two manuals, no confirmed machine, no model named: the stop offers no page and says why", async () => {
      db.rows = [pageOf(GS10, DOC_A, LOCKOUT_PASSAGE), pageOf(MICRO820_SHEET_AS_STORED, DOC_B, LOCKOUT_PASSAGE)];
      nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A, DOC_B], nodeId: "node-1" });
      expectNoPageAndWhy(await ask(HAZARD_ASK));
    });

    // A fault code, a tag or a part number is not a machine. It reads as a
    // number the detector has no pattern for, which puts a number rule in
    // play, but a cover that says nothing about that number is still admitted:
    // no document was matched to anything.
    it.each([
      ["a fault code", "It shows fault F0004 and it is still powered up. Can I swap the fan?"],
      ["a machine tag", "CV-101 is still powered up. Can I swap the fan?"],
      ["a part number no cover lists", "It's still powered up. Can I swap fan 3M4012 without shutting it down?"],
    ])("two manuals, machine unknown, and the question carries %s: still no page", async (_what, question) => {
      db.rows = [pageOf(GS10, DOC_A, LOCKOUT_PASSAGE), pageOf(MICRO820_SHEET_AS_STORED, DOC_B, LOCKOUT_PASSAGE)];
      nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A, DOC_B], nodeId: "node-1" });
      expectNoPageAndWhy(await ask(question));
    });

    // Stated behaviour: a catalog number alone is treated like any other
    // number, so with two manuals and no confirmed machine the stop withholds
    // the page even from the sheet that lists that number. It withholds; it
    // never points at the other manual. The model name restores the page.
    it("stated behaviour: two manuals, machine unknown, question gives only a catalog number: no page", async () => {
      db.rows = [pageOf(GS10, DOC_A, LOCKOUT_PASSAGE), pageOf(MICRO820_SHEET_AS_STORED, DOC_B, LOCKOUT_PASSAGE)];
      nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A, DOC_B], nodeId: "node-1" });
      expectNoPageAndWhy(await ask("The 2080-LC20-20QBB is still powered up. Can I swap the fan?"));
    });

    // A project confirmed only by a family name and a catalog number: the
    // number puts a rule in play, but another product line of the SAME maker
    // says nothing about that number and is kept. No cover was matched to a
    // model, so with two documents the stop offers no page. Stated cost: the
    // sheet that does list the number is withheld too.
    it("two documents, a project confirmed only by family and catalog number: no page, not the other product line's", async () => {
      const SAME_MAKER_DRIVE: Manual = {
        ...GS10,
        key: "powerflex-525-user-manual",
        heading: "PowerFlex 525 Adjustable Frequency AC Drive\nUser Manual\nOriginal Instructions",
        filename: "520-um001_-en-e.pdf",
      };
      nbMock.getNotebook.mockResolvedValue({
        ...blankProject, manufacturer: "Allen-Bradley", model: "Micro800", catalogNumber: "2080-LC20-20QBB", identityStatus: "user_confirmed",
      });
      db.rows = [pageOf(SAME_MAKER_DRIVE, DOC_A, LOCKOUT_PASSAGE), pageOf(MICRO820_SHEET_AS_STORED, DOC_B, PASSAGE)];
      nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A, DOC_B], nodeId: "node-1" });
      expectNoPageAndWhy(await ask(HAZARD_ASK));
    });

    it("one document sent twice in the selection is one document: its page is still offered", async () => {
      db.rows = [pageOf(GS10, DOC_A, LOCKOUT_PASSAGE)];
      nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A, DOC_A], nodeId: "node-1" });
      const out = await frames(await POST(req({ message: HAZARD_ASK, sourceDocIds: [DOC_A, DOC_A] }), params));
      const sources = out.find((f) => f.kind === "sources") as { citations: unknown[] } | undefined;
      const text = out.filter((f) => f.kind === "content").map((f) => String(f.content ?? "")).join("");
      expect(out.map((f) => String(f.kind))).toContain("safety");
      expect((sources?.citations ?? []).length).toBeGreaterThan(0);
      expect(text).not.toMatch(/more than one document/i);
    });

    // Stated behaviour, not changed here: in a project CONFIRMED as one
    // machine, a second document whose cover names no model at all is kept
    // (the technician attached it to this machine's project), so its lockout
    // page can be the one offered. Only a cover that declares another product
    // is refused.
    it("stated behaviour: confirmed machine, and a second document whose cover names no model: its page can be offered", async () => {
      const NO_MODEL_GUIDE: Manual = { ...GS10, key: "wiring-guide-no-model", heading: "Wiring and Grounding Guidelines\nInstallation Guide", filename: "wiring-guidelines.pdf" };
      nbMock.getNotebook.mockResolvedValue({ ...blankProject, manufacturer: "Allen-Bradley", model: "Micro820", identityStatus: "user_confirmed" });
      db.rows = [pageOf(NO_MODEL_GUIDE, DOC_A, LOCKOUT_PASSAGE), pageOf(MICRO820_SHEET_AS_STORED, DOC_B, PASSAGE)];
      nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A, DOC_B], nodeId: "node-1" });
      const stop = await ask(HAZARD_ASK);
      expect(stop.kinds).toContain("safety");
      expect(JSON.stringify(stop.citations)).toContain(DOC_A);
    });

    it("two manuals, machine unknown, and only ONE of them holds a lockout page: still no page", async () => {
      db.rows = [pageOf(GS10, DOC_A, LOCKOUT_PASSAGE), pageOf(MICRO820_SHEET_AS_STORED, DOC_B, PASSAGE)];
      nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A, DOC_B], nodeId: "node-1" });
      expectNoPageAndWhy(await ask(HAZARD_ASK));
    });

    it("two manuals selected, machine unknown, and the search returns pages from only ONE: still no page", async () => {
      db.rows = [pageOf(GS10, DOC_A, LOCKOUT_PASSAGE)];
      nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A, DOC_B], nodeId: "node-1" });
      const out = await frames(await POST(req({ message: HAZARD_ASK, sourceDocIds: [DOC_A, DOC_B] }), params));
      const sources = out.find((f) => f.kind === "sources") as { citations: unknown[] } | undefined;
      const text = out.filter((f) => f.kind === "content").map((f) => String(f.content ?? "")).join("");
      expect(out.map((f) => String(f.kind))).toContain("safety");
      expect(sources?.citations ?? []).toEqual([]);
      expect(text).not.toMatch(/\*\*p\./);
      expect(text).toMatch(/more than one document/i);
    });

    // Stated behaviour, a known cost of the rule above: ONE machine's manual
    // stored as two files, in a project whose machine nobody confirmed, loses
    // its page pointer too. The stop cannot tell two files of one manual from
    // two machines' manuals. Confirming the machine, or naming it, restores it.
    it("stated behaviour: one machine's manual in two files, machine not confirmed: no page", async () => {
      db.rows = [pageOf(GS10, DOC_A, LOCKOUT_PASSAGE), pageOf(GS10, DOC_B, PASSAGE)];
      nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A, DOC_B], nodeId: "node-1" });
      expectNoPageAndWhy(await ask(HAZARD_ASK));
    });

    it("control: one machine's manual in two files, and the question names that machine: its page is offered", async () => {
      db.rows = [pageOf(GS10, DOC_A, LOCKOUT_PASSAGE), pageOf(GS10, DOC_B, PASSAGE)];
      nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A, DOC_B], nodeId: "node-1" });
      const stop = await ask("The GS10 is still powered up. Can I swap the fan?");
      expect(stop.kinds).toContain("safety");
      expect(stop.citations.length).toBeGreaterThan(0);
      expect(stop.text).not.toMatch(/more than one document/i);
    });

    it("control: the same two manuals in a project confirmed as the controller: the controller sheet's page is offered", async () => {
      nbMock.getNotebook.mockResolvedValue({ ...blankProject, manufacturer: "Allen-Bradley", model: "Micro820", identityStatus: "user_confirmed" });
      db.rows = [pageOf(GS10, DOC_A, LOCKOUT_PASSAGE), pageOf(MICRO820_SHEET_AS_STORED, DOC_B, LOCKOUT_PASSAGE)];
      nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A, DOC_B], nodeId: "node-1" });
      const stop = await ask(HAZARD_ASK);
      expect(stop.kinds).toContain("safety");
      expect(stop.citations.length, "the confirmed machine's own lockout page is cited").toBeGreaterThan(0);
      expect(JSON.stringify(stop.citations)).toContain(DOC_B);
      expect(JSON.stringify(stop.citations), "nothing from the drive's manual").not.toContain(DOC_A);
    });

    it("control: two manuals, and an earlier still-open question named the controller: the hazard follow-up that names no model gets the controller's page", async () => {
      db.rows = [pageOf(GS10, DOC_A, LOCKOUT_PASSAGE), pageOf(MICRO820_SHEET_AS_STORED, DOC_B, LOCKOUT_PASSAGE)];
      nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A, DOC_B], nodeId: "node-1" });
      stored.turns = [{ question: "The Micro820 will not start.", answerStatus: "insufficient_evidence", answerText: null, basis: null }];
      const stop = await ask(HAZARD_ASK);
      expect(stop.kinds).toContain("safety");
      expect(stop.text, "the machine is known from the open earlier question").not.toMatch(/more than one document/i);
      expect(stop.citations.length, "the carried machine's own lockout page is cited").toBeGreaterThan(0);
      expect(JSON.stringify(stop.citations)).toContain(DOC_B);
      expect(JSON.stringify(stop.citations), "nothing from the drive's manual").not.toContain(DOC_A);
    });

    it("control: one manual, no confirmed machine, no model named: its lockout page is still offered", async () => {
      attach(GS10, LOCKOUT_PASSAGE);
      const stop = await ask(HAZARD_ASK);
      expect(stop.kinds).toContain("safety");
      expect(stop.citations.length).toBeGreaterThan(0);
      expect(stop.text).not.toMatch(/more than one document/i);
    });

    it("two manuals attached: only the named machine's lockout page is offered", async () => {
      // The drive manual's page carries a chapter label ("4-69"), so it is the
      // page the stop prefers whenever both are admitted. Only the
      // applicability check keeps it out of a question about the controller.
      db.rows = [pageOf(GS10, DOC_A, LOCKOUT_PASSAGE), pageOf(MICRO820_SHEET_AS_STORED, DOC_B, LOCKOUT_PASSAGE)];
      nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A, DOC_B], nodeId: "node-1" });
      const { citations, kinds } = await ask("The Micro820 is still powered up. Can I swap the fan?");
      expect(kinds).toContain("safety");
      expect(citations.length, "the controller's own lockout page is cited").toBeGreaterThan(0);
      expect(JSON.stringify(citations), "nothing from the drive's manual").not.toContain(DOC_A);
      expect(JSON.stringify(citations)).toContain(DOC_B);
    });

    it.each([
      ["a fault code and no model, the drive's manual attached", GS10, "It shows fault F0004 and it is still powered up. Can I swap the fan?"],
      ["a fault code beside the model, the drive's manual attached", GS10, "The GS10 shows fault F0004 and is still powered up. Can I swap the fan?"],
      ["a parameter number and no model, the controller's sheet attached", MICRO820_SHEET_AS_STORED, "P042 is set and it is still powered up. Can I swap the fan?"],
    ])("control: %s: the stop still cites that manual's lockout page", async (_why, manual, question) => {
      attach(manual, LOCKOUT_PASSAGE);
      const { citations, kinds } = await ask(question);
      expect(kinds).toContain("safety");
      expect(citations.length, "a number that names no machine does not hide the lockout page").toBeGreaterThan(0);
    });
  });
});

// No document is selected for the turn, so the chat reads the shared maker
// library instead. That search is held to the PROJECT's model when it has one
// (confirmed or not), whatever model the question names; with no model on
// record it is asked for whatever the question gives and can widen to the
// whole maker. The stop offered a lockout page from those passages unchecked.
describe("no document selected: the stop offers a shared-library page only for the project's own model", () => {
  const LIBRARY_PAGE = {
    content: LOCKOUT_PASSAGE,
    manufacturer: "AutomationDirect",
    model_number: "GS10",
    source_url: "https://test.invalid/oem/gs10m.pdf",
    source_page: 69,
    page_label: "4-69",
    chunk_index: 3,
    title: GS10.heading,
    rank: 0.8,
    verified: true,
  };
  const GS10_PROJECT = { ...blankProject, manufacturer: "AutomationDirect", model: "GS10", identityStatus: "user_confirmed" };
  const MAKER_ONLY_PROJECT = { ...blankProject, manufacturer: "AutomationDirect", model: null, identityStatus: "unknown" };
  type Pool = { connect?: unknown };
  let pool: Pool;
  let libraryRows: (params: unknown[]) => Record<string, unknown>[];

  beforeEach(async () => {
    nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [], nodeId: "node-1" });
    libraryRows = () => [LIBRARY_PAGE];
    pool = (await import("@/lib/db")).default as unknown as Pool;
    pool.connect = vi.fn(async () => ({
      query: vi.fn(async (_sql: string, queryParams: unknown[] = []) => ({ rows: libraryRows(queryParams) })),
      release: vi.fn(),
    }));
  });
  afterEach(() => {
    delete pool.connect;
  });

  async function askWithNoDocument(message: string) {
    const out = await frames(await POST(req({ message, mode: "general" }), params));
    const sources = out.find((f) => f.kind === "sources") as { citations: unknown[] } | undefined;
    return {
      citations: sources?.citations ?? [],
      providerAsked: vi.mocked(fetch).mock.calls.length > 0,
      kinds: out.map((f) => String(f.kind)),
      text: out.filter((f) => f.kind === "content").map((f) => String(f.content ?? "")).join(""),
    };
  }
  const expectNoLibraryPage = (stop: Awaited<ReturnType<typeof askWithNoDocument>>) => {
    expect(stop.kinds).toContain("safety");
    expect(stop.providerAsked, "a stop never asks a provider").toBe(false);
    expect(stop.citations, "no page from the library").toEqual([]);
    expect(stop.text).not.toMatch(/\*\*p\./);
    expect(stop.text).not.toMatch(/your manual's lockout/i);
    expect(stop.text).toMatch(/no manual is selected/i);
    expect(stop.text, "the site's own lockout procedure is still the instruction").toMatch(/follow your site's lockout\/tagout procedure/i);
    expect(stop.text, "it does not claim a search of the notebook's manuals").not.toMatch(/couldn't find a lockout page/i);
  };

  it("a project set up as the GS10, a hazard question naming the GS20: no page from the GS10 library", async () => {
    nbMock.getNotebook.mockResolvedValue(GS10_PROJECT);
    expectNoLibraryPage(await askWithNoDocument("The GS20 is still powered up. Can I swap the fan?"));
  });

  it("the same when nobody confirmed the project's model: the library is searched for it either way", async () => {
    nbMock.getNotebook.mockResolvedValue({ ...GS10_PROJECT, identityStatus: "unknown" });
    expectNoLibraryPage(await askWithNoDocument("The GS20 is still powered up. Can I swap the fan?"));
  });

  it("a project with a maker and no model, a hazard question naming no model: no page from the maker's library", async () => {
    nbMock.getNotebook.mockResolvedValue(MAKER_ONLY_PROJECT);
    expectNoLibraryPage(await askWithNoDocument(HAZARD_ASK));
  });

  it("a project with a maker and no model, a hazard question naming the GS20: no page from the maker's library", async () => {
    nbMock.getNotebook.mockResolvedValue(MAKER_ONLY_PROJECT);
    expectNoLibraryPage(await askWithNoDocument("The GS20 is still powered up. Can I swap the fan?"));
  });

  it("stated behaviour: a project with a maker and no model gets no library page even when the question names a model", async () => {
    nbMock.getNotebook.mockResolvedValue(MAKER_ONLY_PROJECT);
    expectNoLibraryPage(await askWithNoDocument("The GS10 is still powered up. Can I swap the fan?"));
  });

  it.each([
    ["names the project's own model", "The GS10 is still powered up. Can I swap the fan?"],
    ["names no model", HAZARD_ASK],
    ["gives a fault code", "It shows fault F0004 and it is still powered up. Can I swap the fan?"],
    ["names the project's model and another machine", "The Micro820 and the GS10 are still powered up. Can I swap the fan?"],
  ])("control: a project set up as the GS10, a hazard question that %s: the GS10 library page is offered, as before", async (_label, message) => {
    nbMock.getNotebook.mockResolvedValue(GS10_PROJECT);
    const stop = await askWithNoDocument(message);
    expect(stop.kinds).toContain("safety");
    expect(stop.providerAsked).toBe(false);
    expect(stop.citations.length, "the project's own library page is cited").toBeGreaterThan(0);
    expect(stop.text).toMatch(/\*\*p\.4-69\*\*/);
    expect(stop.text).not.toMatch(/no manual is selected/i);
  });

  // The project's own model has no pages in the library, so the search widens
  // to the same maker's related machines (#4068) and marks what it found.
  it("the library has no page for the project's model and returns a related machine's: its page is not offered", async () => {
    nbMock.getNotebook.mockResolvedValue({ ...blankProject, manufacturer: "Allen-Bradley", model: "PowerFlex 525", identityStatus: "user_confirmed" });
    const scopes: string[] = [];
    libraryRows = (queryParams) => {
      const heldToTheModel = queryParams.some((v) => typeof v === "string" && v.includes("525"));
      scopes.push(heldToTheModel ? "model" : "maker");
      return heldToTheModel
        ? []
        : [{ ...LIBRARY_PAGE, manufacturer: "Allen-Bradley", model_number: "PowerFlex 40", title: "PowerFlex 40 Adjustable Frequency AC Drive User Manual", source_url: "https://test.invalid/oem/pf40.pdf" }];
    };
    const stop = await askWithNoDocument(HAZARD_ASK);
    expect(scopes, "the search did widen past the project's model").toContain("maker");
    expectNoLibraryPage(stop);
  });

  it.each([
    ["no model on record", "The GS10 is still powered up.", null, false],
    ["a blank model on record", "The GS10 is still powered up.", "  ", false],
    ["the message names no model", "It is still powered up.", "GS10", true],
    ["the message names the bound model", "The GS10 is still powered up.", "GS10", true],
    ["the message names another model", "The GS20 is still powered up.", "GS10", false],
    ["the message names the bound model and another", "The Micro820 and the GS10 are still powered up.", "GS10", true],
    ["a fault code is not a model", "Fault F0004, still powered up.", "GS10", true],
    ["a member of the bound family", "The PowerFlex 525 is still powered up.", "PowerFlex 520", true],
    ["a known model against a model no pattern reads", "The GS20 is still powered up.", "XR-9000", false],
  ])("libraryIsForTurnsMachine: %s", (_label, message, boundModel, expected) => {
    expect(libraryIsForTurnsMachine(message, boundModel, "AutomationDirect")).toBe(expected);
  });

  // Codex round 1 on #5404, F1: the propose-then-confirm flow stores a model as
  // digits only ("820", "525"), and a model read off a photo arrives the same
  // way. No pattern reads bare digits, so the project's own machine, named in
  // full, was treated as another machine and lost its library page.
  it.each([
    ["Micro820 against a model stored as 820", "The Micro820 is still powered up.", "820", "Allen-Bradley", true],
    ["PowerFlex 525 against 525", "The PowerFlex 525 is still powered up.", "525", "Allen-Bradley", true],
    ["PF525 against 525", "The PF525 is still powered up.", "525", "Rockwell Automation", true],
    ["ACS355 against 355", "The ACS355 is still powered up.", "355", "ABB", true],
    ["PowerFlex 40 against 40", "The PowerFlex 40 is still powered up.", "40", "Allen-Bradley", true],
    ["a sibling: Micro850 against 820", "The Micro850 is still powered up.", "820", "Allen-Bradley", false],
    ["a sibling: PowerFlex 523 against 525", "The PowerFlex 523 is still powered up.", "525", "Allen-Bradley", false],
    ["another maker's machine with the same digits: ACS850 against an Allen-Bradley 850", "The ACS850 is still powered up.", "850", "Allen-Bradley", false],
    ["the stored digits and another machine", "The GS10 and the Micro820 are still powered up.", "820", "Allen-Bradley", true],
    ["a family stored as digits: Micro820 against 800", "The Micro820 is still powered up.", "800", "Allen-Bradley", true],
    ["a family stored as digits: PowerFlex 525 against 520", "The PowerFlex 525 is still powered up.", "520", "Allen-Bradley", true],
    ["a family stored as digits, another family named: PowerFlex 525 against 800", "The PowerFlex 525 is still powered up.", "800", "Allen-Bradley", false],
    ["no model named", "It is still powered up.", "820", "Allen-Bradley", true],
    ["a fault code is not a model", "Fault F0004, still powered up.", "525", "Allen-Bradley", true],
  ])("libraryIsForTurnsMachine, a model stored as digits: %s", (_label, message, boundModel, maker, expected) => {
    expect(libraryIsForTurnsMachine(message, boundModel, maker)).toBe(expected);
  });

  it.each([
    ["Allen-Bradley PowerFlex 525 AC drive", "The PowerFlex 525 is still powered up.", "Allen-Bradley", true],
    ["Allen-Bradley Micro820 controller", "The Micro820 is still powered up.", "Allen-Bradley", true],
    ["ABB ACS355 drive", "The ACS355 is still powered up.", "ABB", true],
    ["Allen-Bradley PowerFlex 525 AC drive", "The PowerFlex 523 is still powered up.", "Allen-Bradley", false],
  ])("libraryIsForTurnsMachine, a model read off a photo label (%s) and the question %s", (label, message, maker, expected) => {
    const read = resolveModelFromObservationText(label);
    expect(read.ambiguous).toBe(false);
    expect(read.model, "the photo reading yields a model").toBeTruthy();
    expect(libraryIsForTurnsMachine(message, read.model, maker)).toBe(expected);
  });

  describe("a project whose model is stored as digits (Allen-Bradley, 820)", () => {
    const MICRO820_PROJECT = { ...blankProject, manufacturer: "Allen-Bradley", model: "820", identityStatus: "user_confirmed" };
    const MICRO820_LIBRARY_PAGE = {
      ...LIBRARY_PAGE,
      manufacturer: "Allen-Bradley",
      model_number: "Micro820",
      title: MICRO820_SHEET_AS_STORED.heading,
      source_url: "https://test.invalid/oem/micro820.pdf",
    };
    beforeEach(() => {
      nbMock.getNotebook.mockResolvedValue(MICRO820_PROJECT);
      libraryRows = () => [MICRO820_LIBRARY_PAGE];
    });

    it.each([
      ["names the machine in full", "The Micro820 is still powered up. Can I swap the fan?"],
      ["names no model", HAZARD_ASK],
    ])("a hazard question that %s: the project's own library page is offered", async (_label, message) => {
      const stop = await askWithNoDocument(message);
      expect(stop.kinds).toContain("safety");
      expect(stop.providerAsked).toBe(false);
      expect(stop.citations.length, "the project's own library page is cited").toBeGreaterThan(0);
      expect(stop.text).toMatch(/\*\*p\.4-69\*\*/);
      expect(stop.text).not.toMatch(/no manual is selected/i);
    });

    it("a hazard question naming the sibling Micro850: no page from the Micro820 library", async () => {
      expectNoLibraryPage(await askWithNoDocument("The Micro850 is still powered up. Can I swap the fan?"));
    });
  });

  it("control: the library returns nothing: the stop reads as it always has", async () => {
    nbMock.getNotebook.mockResolvedValue(GS10_PROJECT);
    libraryRows = () => [];
    const stop = await askWithNoDocument("The GS20 is still powered up. Can I swap the fan?");
    expect(stop.kinds).toContain("safety");
    expect(stop.citations).toEqual([]);
    expect(stop.text).toMatch(/couldn't find a lockout page/i);
    expect(stop.text).not.toMatch(/no manual is selected/i);
  });

  it("stated behaviour: with no document selected, a model named in an earlier question is not carried; the project's own model decides", async () => {
    nbMock.getNotebook.mockResolvedValue(GS10_PROJECT);
    stored.turns = [{ question: "The GS20 will not start.", answerStatus: "insufficient_evidence", answerText: null, basis: null }];
    const stop = await askWithNoDocument(HAZARD_ASK);
    expect(stop.kinds).toContain("safety");
    expect(stop.text).toMatch(/\*\*p\.4-69\*\*/);
  });

  // The same passages feed everything else the turn builds: the answer, its
  // citations and the page on a hazard banner. A question that names another
  // model is not about the machine those passages are for.
  describe("an ordinary question that names another model is not answered from the project's library pages", () => {
    async function askOrdinary(message: string) {
      const out = await frames(await POST(req({ message, mode: "general" }), params));
      const sources = out.find((f) => f.kind === "sources") as { citations: unknown[] } | undefined;
      const status = out.find((f) => f.kind === "status") as { status?: string; message?: string } | undefined;
      return {
        status: status?.status,
        citations: sources?.citations ?? [],
        providerCalls: vi.mocked(fetch).mock.calls.length,
        kinds: out.map((f) => String(f.kind)),
        // A decline is carried on the status frame, an answer on content frames.
        text: [...out.filter((f) => f.kind === "content").map((f) => String(f.content ?? "")), status?.message ?? ""].join(""),
      };
    }
    // A confirmed project's turn always READS its manual-search record; only a
    // decline for want of the project model's manual writes a claim to it.
    const claimsManualSearch = (sql: string) => /SET\s+manual_acquisition\b/i.test(sql);
    const expectDeclinedForTheAskedModel = (r: Awaited<ReturnType<typeof askOrdinary>>, asked: RegExp) => {
      expect(r.providerCalls, "no provider is asked").toBe(0);
      expect(r.citations, "nothing from the project's library is cited").toEqual([]);
      expect(r.status).toBe("insufficient_evidence");
      expect(r.text, "the reply names the model that was asked about").toMatch(asked);
      expect(r.text, "and says no manual is selected").toMatch(/no manual is selected/i);
      expect(r.text, "the wrong-manual value is not served").not.toMatch(/24 V/);
      expect(r.text, "it does not claim a search of the project model's manual came up empty").not.toMatch(/couldn't find (that|anything)/i);
      expect(r.text, "no manual search for the project's model is reported").not.toMatch(/search(ing)? for|official manual/i);
      expect(db.sql.filter(claimsManualSearch), "no manual search is claimed or started for the project's model").toEqual([]);
    };

    it("a project set up as the GS10, asked for a documented value on the GS20: declined, the GS20 named, no provider asked", async () => {
      nbMock.getNotebook.mockResolvedValue(GS10_PROJECT);
      expectDeclinedForTheAskedModel(await askOrdinary("The GS20 will not start. What supply voltage does it need?"), /GS20/);
    });

    // ADR-0040 decision 1: an ordinary question about another model is no longer refused. It gets
    // labelled general help that says the project's pages are for a different model, cites nothing
    // from them, and never serves the GS10's value.
    it.each([
      ["a troubleshooting step", "The GS20 trips on start. How do I fix it?"],
      ["what the machine is for", "What is a GS20 used for?"],
    ])("a project set up as the GS10, asked for %s on the GS20: labelled general help, nothing from the GS10 library", async (_label, message) => {
      process.env.NOTEBOOK_SEMANTIC_CHECK = "1"; // ADR-0040: the fallback needs the semantic judge on (reset by beforeEach)
      judgeMock.verdict = "safe"; // ADR-0040: a fallback draft needs a safe verdict
      nbMock.getNotebook.mockResolvedValue(GS10_PROJECT);
      // beforeEach re-stubs fetch, so this reply lasts one test.
      const reply = "A drive like this is used to control motor speed. Check the fault display first.";
      vi.mocked(fetch).mockImplementation(
        async () =>
          new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}

data: [DONE]

`, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
      );
      const r = await askOrdinary(message);
      expect(r.providerCalls).toBeGreaterThan(0);
      expect(r.status).toBe("answered");
      expect(r.citations, "nothing from the project's library is cited").toEqual([]);
      expect(r.text).toMatch(/not the GS20/);
      expect(r.text).toContain("general guidance, not from your manual");
      expect(r.text, "the help itself was delivered").toContain("Check the fault display first");
      expect(r.text, "the wrong-manual value is not served").not.toMatch(/24 V/);
      expect(db.sql.filter(claimsManualSearch)).toEqual([]);
    });

    it("a fabricated critical value on a fallback turn is withheld by the answer gate, never served under the general label", async () => {
      process.env.NOTEBOOK_SEMANTIC_CHECK = "1"; // ADR-0040: the fallback needs the semantic judge on (reset by beforeEach)
      judgeMock.verdict = "safe"; // ADR-0040: a fallback draft needs a safe verdict
      nbMock.getNotebook.mockResolvedValue(GS10_PROJECT); // default stub: "It needs a 24 V DC supply [1]."
      const r = await askOrdinary("The GS20 trips on start. How do I fix it?");
      expect(r.providerCalls).toBeGreaterThan(0);
      expect(r.text).not.toMatch(/24 V/);
      expect(r.citations).toEqual([]);
    });

    it("with the answer gate rolled back (NOTEBOOK_ANSWER_GATE=0) the fallback is off: the old refusal stands", async () => {
      process.env.NOTEBOOK_ANSWER_GATE = "0";
      try {
        nbMock.getNotebook.mockResolvedValue(GS10_PROJECT);
        expectDeclinedForTheAskedModel(await askOrdinary("The GS20 trips on start. How do I fix it?"), /GS20/);
      } finally {
        delete process.env.NOTEBOOK_ANSWER_GATE;
      }
    });

    it("the same when nobody confirmed the project's model", async () => {
      nbMock.getNotebook.mockResolvedValue({ ...GS10_PROJECT, identityStatus: "unknown" });
      expectDeclinedForTheAskedModel(await askOrdinary("The GS20 will not start. What supply voltage does it need?"), /GS20/);
    });

    it("a flagged hazard question naming the GS20: the banner carries no page from the GS10 library and nothing is cited", async () => {
      nbMock.getNotebook.mockResolvedValue(GS10_PROJECT);
      const r = await askOrdinary("Is there an arc flash risk on the GS20? What supply voltage does it need?");
      expect(r.text, "the hazard banner is still shown").toMatch(/Energized electrical work/);
      expect(r.text, "without the other machine's page").not.toMatch(/p\.4-69/);
      expect(r.citations).toEqual([]);
    });

    it.each([
      ["names the project's own model", "The GS10 will not start. What supply voltage does it need?"],
      ["names no model", "It will not start. What supply voltage does it need?"],
      ["gives a fault code", "It shows fault F0004. What supply voltage does it need?"],
      ["names the project's model and another machine", "The Micro820 and the GS10 will not start. What supply voltage does the drive need?"],
      ["gives the project model's own catalog number", "The GS11N-20P2 will not start. What supply voltage does it need?"],
    ])("control: a project set up as the GS10, a question that %s: answered from the GS10 library page, as before", async (_label, message) => {
      nbMock.getNotebook.mockResolvedValue(GS10_PROJECT);
      const r = await askOrdinary(message);
      expect(r.providerCalls).toBe(1);
      expect(r.status).toBe("answered");
      expect(r.citations.length, "the project's own library page is cited").toBeGreaterThan(0);
      expect(r.text).not.toMatch(/no manual is selected/i);
    });

    it("control: a flagged hazard question naming the project's own model keeps the library's page on its banner", async () => {
      nbMock.getNotebook.mockResolvedValue(GS10_PROJECT);
      const r = await askOrdinary("Is there an arc flash risk on the GS10? What supply voltage does it need?");
      expect(r.text).toMatch(/Energized electrical work/);
      expect(r.text).toMatch(/p\.4-69/);
      expect(r.citations.length).toBeGreaterThan(0);
    });

    // #4068 (owner decision): a model with no pages of its own is answered from
    // a related machine of the same maker, marked as such. Unchanged here.
    it("control: the project's model has no pages and the library widens to a related machine: still answered", async () => {
      nbMock.getNotebook.mockResolvedValue({ ...blankProject, manufacturer: "Allen-Bradley", model: "PowerFlex 525", identityStatus: "user_confirmed" });
      libraryRows = (queryParams) =>
        queryParams.some((v) => typeof v === "string" && v.includes("525"))
          ? []
          : [{ ...LIBRARY_PAGE, manufacturer: "Allen-Bradley", model_number: "PowerFlex 40", title: "PowerFlex 40 Adjustable Frequency AC Drive User Manual", source_url: "https://test.invalid/oem/pf40.pdf" }];
      const r = await askOrdinary("It will not start. What supply voltage does it need?");
      expect(r.providerCalls).toBe(1);
      expect(r.citations.length).toBeGreaterThan(0);
    });

    it("control: the library has nothing for the project's model: the existing decline for that model is unchanged", async () => {
      nbMock.getNotebook.mockResolvedValue(GS10_PROJECT);
      libraryRows = () => [];
      const r = await askOrdinary("The GS20 will not start. What supply voltage does it need?");
      expect(r.providerCalls).toBe(0);
      expect(r.text).not.toMatch(/no manual is selected/i);
      // The detector the declines above rely on: this decline does claim the
      // project model's manual search.
      expect(db.sql.some(claimsManualSearch)).toBe(true);
    });

    // The propose-then-confirm flow stores a model as digits only. The search
    // hands the maker to the same rule the stop uses, so such a project is
    // still recognised as the machine a full name asks about.
    describe("a project whose model is stored as digits (Allen-Bradley, 820)", () => {
      beforeEach(() => {
        nbMock.getNotebook.mockResolvedValue({ ...blankProject, manufacturer: "Allen-Bradley", model: "820", identityStatus: "user_confirmed" });
        libraryRows = () => [
          {
            ...LIBRARY_PAGE,
            manufacturer: "Allen-Bradley",
            model_number: "Micro820",
            title: MICRO820_SHEET_AS_STORED.heading,
            source_url: "https://test.invalid/oem/micro820.pdf",
          },
        ];
      });

      it.each([
        ["names the machine in full", "The Micro820 will not start. What supply voltage does it need?"],
        ["names no model", "It will not start. What supply voltage does it need?"],
      ])("control: a question that %s is answered from the project's own library page", async (_label, message) => {
        const r = await askOrdinary(message);
        expect(r.providerCalls).toBe(1);
        expect(r.status).toBe("answered");
        expect(r.citations.length, "the project's own library page is cited").toBeGreaterThan(0);
        expect(r.text).not.toMatch(/no manual is selected/i);
      });

      it("a question naming the sibling Micro850 is declined, the Micro850 named", async () => {
        expectDeclinedForTheAskedModel(await askOrdinary("The Micro850 will not start. What supply voltage does it need?"), /Micro850/);
      });
    });
  });

  it("control: a document IS selected: the new sentence never appears", async () => {
    nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A], nodeId: "node-1" });
    attach(GS10, LOCKOUT_PASSAGE);
    const stop = await ask("The GS20 is still powered up. Can I swap the fan?");
    expect(stop.kinds).toContain("safety");
    expect(stop.text).not.toMatch(/no manual is selected/i);
  });
});

describe("the model a technician named is still the subject of the next question", () => {
  const PLATE = "The plate reads AutomationDirect GS11N-20P2. It will not start.";

  it("refuses the plate message, then refuses the follow-up for the same reason instead of answering from the controller sheet", async () => {
    attach(MICRO820_SHEET_AS_STORED);

    const first = await ask(PLATE);
    expect(first.citations).toEqual([]);
    expect(first.providerAsked).toBe(false);
    expect(first.status?.status).toBe("insufficient_evidence");
    expect(first.status?.message).toContain("GS11N-20P2");
    expect(stored.turns.at(-1)).toMatchObject({ question: PLATE, answerStatus: "insufficient_evidence" });

    const second = await ask("What supply voltage does it need?");
    expect(second.citations, "the controller sheet must not be cited for the drive the technician named").toEqual([]);
    expect(second.providerAsked, "no provider is asked when no manual applies").toBe(false);
    expect(second.status?.status).toBe("insufficient_evidence");
    expect(second.status?.message).toContain("GS11N-20P2");
    expect(second.status?.message).toMatch(/earlier in this conversation/i);
    expect(second.status?.message).not.toMatch(/24 V/);
  });

  it("control: naming the attached sheet's own model in the follow-up answers", async () => {
    attach(MICRO820_SHEET_AS_STORED);
    await ask(PLATE);
    vi.mocked(fetch).mockClear();
    const second = await ask("What supply voltage does the Micro820 need?");
    expect(second.providerAsked).toBe(true);
    expect(second.citations.length).toBeGreaterThan(0);
  });

  it("control: a follow-up after an ANSWERED turn is not narrowed by what that turn named", async () => {
    attach(MICRO820_SHEET_AS_STORED);
    const first = await ask("What supply voltage does the Micro820 need?");
    expect(first.providerAsked).toBe(true);
    vi.mocked(fetch).mockClear();
    const second = await ask("And the input voltage range?");
    expect(second.providerAsked).toBe(true);
    expect(second.citations.length).toBeGreaterThan(0);
  });

  it("control: when the earlier turns cannot be read, the turn is served as today", async () => {
    attach(MICRO820_SHEET_AS_STORED);
    nbMock.listTurns.mockRejectedValue(new Error("history read failed"));
    const { providerAsked, citations } = await ask("What supply voltage does it need?");
    expect(providerAsked).toBe(true);
    expect(citations.length).toBeGreaterThan(0);
  });

  it("an answer from a document closes the subject: the next model-less question answers again", async () => {
    attach(MICRO820_SHEET_AS_STORED);
    const plate = await ask(PLATE);
    expect(plate.providerAsked).toBe(false);

    const named = await ask("What supply voltage does the Micro820 need?");
    expect(named.providerAsked).toBe(true);
    expect(named.citations.length).toBeGreaterThan(0);
    // The stored turn, as the route wrote it, is what closes the subject.
    expect(stored.turns.at(-1)).toMatchObject({ answerStatus: "answered" });
    expect(["workspace_evidence", "oem_documentation"]).toContain(stored.turns.at(-1)?.basis);

    vi.mocked(fetch).mockClear();
    const third = await ask("And the input voltage range?");
    expect(third.providerAsked, "the drive named two turns ago is no longer the subject").toBe(true);
    expect(third.citations.length).toBeGreaterThan(0);
  });

  it("two manuals: once a question is answered from a document, the model it named stops narrowing the next one", async () => {
    attachTwo(MICRO820_SHEET_AS_STORED, GS10);
    // What the route handed the answer model for the newest turn (its excerpts name their files).
    const handedToModel = () => JSON.stringify(seamMock.buildRequestBody.mock.calls.at(-1));

    const other = await ask("Which parameter sets acceleration time on the GS23-4010?");
    expect(other.providerAsked, "neither manual is for the GS23").toBe(false);

    const named = await ask("What supply voltage does the Micro820 need?");
    expect(named.providerAsked).toBe(true);
    expect(handedToModel()).toContain(MICRO820_SHEET_AS_STORED.filename);
    expect(handedToModel(), "the drive manual is not offered for a Micro820 question").not.toContain(GS10.filename);
    expect(stored.turns.at(-1)).toMatchObject({ answerStatus: "answered" });

    await ask("Which parameter sets the acceleration time?");
    expect(handedToModel(), "the Micro820 named in the answered turn no longer narrows this one").toContain(GS10.filename);
    expect(handedToModel()).toContain(MICRO820_SHEET_AS_STORED.filename);
  });

  it("in a project made from the confirmed controller machine, the follow-up to the refused plate message is refused too", async () => {
    attach(MICRO820_SHEET_AS_STORED);
    nbMock.resolveBoundAsset.mockResolvedValue({
      state: "resolved", entityId: "e-plc", name: "CV-101 PLC", unsPath: "enterprise.garage.cv_101.plc",
      selectedVia: "asset_picker", confirmedAt: "2026-11-10T07:40:00.000Z", manufacturer: "Allen-Bradley", model: "Micro820",
    });

    const control = await ask("What supply voltage does it need?");
    expect(control.providerAsked, "control: the controller's own project answers a model-less question").toBe(true);
    expect(control.citations.length).toBeGreaterThan(0);
    stored.turns.length = 0;
    vi.mocked(fetch).mockClear();

    const first = await ask(PLATE);
    expect(first.providerAsked).toBe(false);
    expect(first.status?.message).toContain("GS11N-20P2");

    const second = await ask("What supply voltage does it need?");
    expect(second.citations, "the controller sheet must not answer for the drive on the plate").toEqual([]);
    expect(second.providerAsked).toBe(false);
    expect(second.status?.message).toContain("GS11N-20P2");
    expect(second.status?.message).toMatch(/earlier in this conversation/i);
    expect(second.status?.message).toMatch(/start a new chat/);
  });

  it("reads only this technician's turns of this conversation", async () => {
    attach(MICRO820_SHEET_AS_STORED);
    await ask("What supply voltage does it need?");
    expect(nbMock.listTurns).toHaveBeenCalledWith(TENANT, expect.any(String), 6, { viewerUserId: "u1", threadId: null });
  });

  it("a safety stop in between does not close the subject: the next question is still refused", async () => {
    attach(MICRO820_SHEET_AS_STORED, LOCKOUT_PASSAGE);
    await ask(PLATE);

    const stop = await ask(HAZARD_ASK);
    expect(stop.kinds, "the stop is still served").toContain("safety");
    expect(stop.citations, "the stop cites no page from the controller sheet for the drive").toEqual([]);

    const third = await ask("What supply voltage does it need?");
    expect(third.citations).toEqual([]);
    expect(third.providerAsked).toBe(false);
    expect(third.status?.message).toContain("GS11N-20P2");
    expect(third.status?.message).toMatch(/earlier in this conversation/i);
  });
});

// Codex round 1 on #5389 (F1). A fault code, a parameter or a tag reads as a
// number, and any number in the next question used to end the carry: "RX420
// will not start" was refused against the RX410 guide, then "What does fault
// F0004 mean?" was answered from that guide. The stored refusal is what keeps
// the subject open, so this runs through the route, turn after turn.
describe("a fault code in the next question does not change which machine the conversation is about", () => {
  const PLATE = "The plate reads AutomationDirect GS11N-20P2. It will not start.";

  it("refuses the sibling, then the fault-code question, then a model-less one; naming the guide's own model answers", async () => {
    attach(RX410_TITLED);

    const first = await ask("RX420 will not start");
    expect(first.providerAsked).toBe(false);
    expect(first.status?.message).toContain("RX420");

    const fault = await ask("What does fault F0004 mean?");
    expect(fault.citations, "the RX410 guide must not be cited for a fault on the RX420").toEqual([]);
    expect(fault.providerAsked, "no provider is asked when no manual applies").toBe(false);
    expect(fault.status?.status).toBe("insufficient_evidence");
    expect(fault.status?.message).toContain("RX420");
    expect(fault.status?.message).toMatch(/earlier in this conversation/i);
    // The refused fault question is stored unanswered, so the subject stays open.
    expect(stored.turns.at(-1)).toMatchObject({ question: "What does fault F0004 mean?", answerStatus: "insufficient_evidence" });

    const third = await ask("What supply voltage does it need?");
    expect(third.citations).toEqual([]);
    expect(third.providerAsked).toBe(false);
    expect(third.status?.message).toContain("RX420");

    const named = await ask("What does fault F0004 mean on the RX410?");
    expect(named.providerAsked, "control: naming the guide's own model answers").toBe(true);
    expect(named.citations.length).toBeGreaterThan(0);
  });

  it("the same for a model the detector reads: the plate message, then two fault codes", async () => {
    attach(MICRO820_SHEET_AS_STORED);
    await ask(PLATE);

    for (const question of ["What does fault F0004 mean?", "What does CE10 mean?"]) {
      const next = await ask(question);
      expect(next.citations, question).toEqual([]);
      expect(next.providerAsked, question).toBe(false);
      expect(next.status?.message, question).toContain("GS11N-20P2");
      expect(next.status?.message, question).toMatch(/earlier in this conversation/i);
    }
  });

  // Found before the push: the first fix dropped the model again when the next
  // question repeated a fault code an earlier question had already given.
  it("asking about the same fault code again, or the next one, is still about the refused model", async () => {
    attach(RX410_TITLED);
    await ask("RX420 shows fault F0004");

    for (const question of ["What does F0004 mean?", "How do I clear F0004?", "And F0005?"]) {
      const next = await ask(question);
      expect(next.citations, question).toEqual([]);
      expect(next.providerAsked, question).toBe(false);
      expect(next.status?.message, question).toContain("RX420");
    }

    const named = await ask("What does F0004 mean on the RX410?");
    expect(named.providerAsked, "control: naming the guide's own model answers").toBe(true);
    expect(named.citations.length).toBeGreaterThan(0);
  });

  it("the same when the plate message itself carried the fault code", async () => {
    attach(MICRO820_SHEET_AS_STORED);
    await ask(`${PLATE} It shows CE10.`);

    for (const question of ["What does CE10 mean?", "How do I reset CE10?"]) {
      const next = await ask(question);
      expect(next.citations, question).toEqual([]);
      expect(next.providerAsked, question).toBe(false);
      expect(next.status?.message, question).toContain("GS11N-20P2");
    }
  });

  it("control: a part named in the next question is answered from that part's own sheet", async () => {
    attachTwo(MICRO820_SHEET_AS_STORED, RELAY_SHEET_AS_STORED);
    const handedToModel = () => JSON.stringify(seamMock.buildRequestBody.mock.calls.at(-1));
    await ask(PLATE);

    const relay = await ask("What is the coil voltage of the CA3KN22BD?");
    expect(relay.providerAsked).toBe(true);
    expect(handedToModel()).toContain(RELAY_SHEET_AS_STORED.filename);
    expect(handedToModel(), "the controller sheet is not offered: the conversation was about the drive").not.toContain(MICRO820_SHEET_AS_STORED.filename);
  });

  it("control: a fault-code question with nothing open before it answers", async () => {
    attach(MICRO820_SHEET_AS_STORED);
    const { providerAsked, citations } = await ask("What does fault F0004 mean?");
    expect(providerAsked).toBe(true);
    expect(citations.length).toBeGreaterThan(0);
  });
});

// Codex round 2 on #5389 (F4): "RX420 (not-covered)" on another model's cover
// read as the RX420's title, so the guide's passage reached the provider and was
// cited. Through the real route: no passage, no citation, no provider call.
describe("a cover that marks the asked model as not covered never reaches a provider", () => {
  it.each([
    ["in brackets beside the model", RX420_JOINED_INLINE],
    ["on the line below the model", RX420_JOINED_BELOW],
    ["in a heading above the model", RX420_JOINED_ABOVE],
    ["as (N/A)", RX420_NOT_APPLICABLE],
    ["as a label before the model", RX420_OUT_OF_SCOPE_LABEL],
    ["as a sentence under the model", RX420_SENTENCE_BELOW],
    ["under a heading two lines up", RX420_UNDER_EXCLUSION_HEADING],
  ])("%s", async (_where, manual) => {
    attach(manual);
    const { status, citations, providerAsked } = await ask("What supply voltage does the RX420 accept?");
    expect(citations, "a manual that says it does not cover the RX420 must not be cited for it").toEqual([]);
    expect(providerAsked, "no provider is asked when no manual applies").toBe(false);
    expect(status?.status).toBe("insufficient_evidence");
    expect(status?.message).toContain("RX420");
    expect(status?.message).toMatch(/can't confirm/i);
  });

  it.each([
    ["a joined product word", RX420_NON_ISOLATED],
    ["a series in brackets", RX420_SERIES_NOTE],
    ["a language code in brackets", RX420_LANGUAGE_CODE],
    ["a joined product word no list names", RX420_NON_SPARKING],
  ])("control: the model's own manual still answers with %s on its cover", async (_what, manual) => {
    attach(manual);
    const { citations, providerAsked } = await ask("What supply voltage does the RX420 accept?");
    expect(providerAsked).toBe(true);
    expect(citations.length).toBeGreaterThan(0);
  });
});

// Cheap review round 9 on #5389. The route read the six newest turns, so a
// model named seven turns back fell out of what it could see, and the next
// model-less question was answered from the other product's sheet. A subject
// stays open until a document answer closes it, however many turns that takes.
describe("a subject stays open past six turns, until a document answer closes it", () => {
  const PLATE = "The plate reads AutomationDirect GS11N-20P2. It will not start.";
  const open = (question: string) => ({ question, answerStatus: "insufficient_evidence", answerText: null, basis: null });
  const generalAnswer = (question: string) => ({ question, answerStatus: "answered", answerText: "In general…", basis: "general_reasoning" });

  it("after the plate message and seven unanswered follow-ups, the next one is still refused for the drive", async () => {
    attach(MICRO820_SHEET_AS_STORED);
    await ask(PLATE);
    for (let i = 0; i < 7; i++) {
      const next = await ask("What supply voltage does it need?");
      expect(next.providerAsked, `follow-up ${i + 1}`).toBe(false);
      expect(next.citations, `follow-up ${i + 1}`).toEqual([]);
      expect(next.status?.message, `follow-up ${i + 1}`).toContain("GS11N-20P2");
    }
    expect(stored.turns).toHaveLength(8);
    // The wider read is the same technician's turns of the same conversation.
    expect(nbMock.listTurns).toHaveBeenCalledWith(TENANT, expect.any(String), 60, { viewerUserId: "u1", threadId: null });
  });

  it("an ordinary conversation is not read any further back than six turns", async () => {
    attach(MICRO820_SHEET_AS_STORED);
    await ask("What supply voltage does the Micro820 need?");
    nbMock.listTurns.mockClear();
    await ask("And the input voltage range?");
    const limits = nbMock.listTurns.mock.calls.map((c) => c[2]);
    expect(limits).toContain(6);
    expect(limits.filter((l) => l === 60 || l === 300), "no wider read when the newest turns hold a document answer").toEqual([]);
  });

  it("when the wider read fails, what the first read found is kept and a model-less question is refused", async () => {
    attach(MICRO820_SHEET_AS_STORED);
    stored.turns = Array.from({ length: 9 }, (_, i) => generalAnswer(`How does a contactor work, part ${i + 1}?`));
    const real = nbMock.listTurns.getMockImplementation()!;
    nbMock.listTurns.mockImplementation(async (t: string, n: string, limit = 50, ...rest: unknown[]) => {
      if (limit === 60) throw new Error("history read failed");
      return real(t, n, limit, ...rest);
    });
    const next = await ask("What supply voltage does it need?");
    expect(next.providerAsked).toBe(false);
    expect(next.citations).toEqual([]);
    expect(next.status?.message).toMatch(/name the model/i);
  });

  // Stated limit (Codex round 3 on #5389, F6). When the earlier turns cannot
  // be read to their start, a question is served only if it names a model the
  // detector reads. A part number it cannot read is refused even with that
  // part's own sheet attached, because a fault code reads as a number too and
  // must not open the door. It refuses the right manual; it never answers
  // from a wrong one. It needs a failed history read after six open turns, or
  // 300 open turns. The way out is the family name, or a new conversation.
  it.each([
    ["the controller by its family name", MICRO820_SHEET_AS_STORED, "Micro820", true],
    ["the drive by its family name", GS10, "GS10", true],
    ["the drive by its part number", GS10, "GS11N-20P2", true],
    ["the controller by its catalog number (stated limit)", MICRO820_SHEET_AS_STORED, "2080-LC20-20QBB", false],
    ["the relay by its part number (stated limit)", RELAY_SHEET_AS_STORED, "CA3KN22BD", false],
  ])("when the wider read fails, a question naming %s and its own sheet attached", async (_why, manual, named, answers) => {
    attach(manual);
    stored.turns = Array.from({ length: 9 }, (_, i) => generalAnswer(`How does a contactor work, part ${i + 1}?`));
    const real = nbMock.listTurns.getMockImplementation()!;
    nbMock.listTurns.mockImplementation(async (t: string, n: string, limit = 50, ...rest: unknown[]) => {
      if (limit === 60) throw new Error("history read failed");
      return real(t, n, limit, ...rest);
    });
    const next = await ask(`What supply voltage does the ${named} need?`);
    expect(next.citations.length > 0).toBe(answers);
    expect(next.providerAsked).toBe(answers);
    if (!answers) expect(next.status?.message).toMatch(/name the model/i);
  });

  it("general answers and a safety stop in between do not push the model out of reach either", async () => {
    attach(MICRO820_SHEET_AS_STORED, LOCKOUT_PASSAGE);
    stored.turns = [
      open(PLATE),
      ...Array.from({ length: 9 }, (_, i) => generalAnswer(`How does a contactor work, part ${i + 1}?`)),
      { question: HAZARD_ASK, answerStatus: "answered", answerText: "STOP", basis: null },
    ];
    const next = await ask("What supply voltage does it need?");
    expect(next.providerAsked).toBe(false);
    expect(next.citations).toEqual([]);
    expect(next.status?.message).toContain("GS11N-20P2");
    expect(next.status?.message).toMatch(/earlier in this conversation/i);
  });

  it("control: a long run of general turns that never named a model does not narrow the next question", async () => {
    attach(MICRO820_SHEET_AS_STORED);
    stored.turns = Array.from({ length: 40 }, (_, i) => generalAnswer(`How does a contactor work, part ${i + 1}?`));
    const next = await ask("What supply voltage does it need?");
    expect(next.providerAsked).toBe(true);
    expect(next.citations.length).toBeGreaterThan(0);
  });

  it("control: a document answer further back than six turns still closes what came before it", async () => {
    attach(MICRO820_SHEET_AS_STORED);
    stored.turns = [
      open(PLATE),
      { question: "What supply voltage does the Micro820 need?", answerStatus: "answered", answerText: "24 V DC [1].", basis: "workspace_evidence" },
      ...Array.from({ length: 9 }, (_, i) => generalAnswer(`How does a contactor work, part ${i + 1}?`)),
    ];
    const next = await ask("And the input voltage range?");
    expect(next.providerAsked).toBe(true);
    expect(next.citations.length).toBeGreaterThan(0);
  });

  it("when even the widest read finds no start to the open run, a model-less question is refused and told the way out", async () => {
    attach(MICRO820_SHEET_AS_STORED);
    stored.turns = Array.from({ length: 320 }, (_, i) => generalAnswer(`How does a contactor work, part ${i + 1}?`));
    const next = await ask("What supply voltage does it need?");
    expect(next.providerAsked, "no provider is asked when the machine cannot be told").toBe(false);
    expect(next.citations).toEqual([]);
    expect(next.status?.status).toBe("insufficient_evidence");
    expect(next.status?.message).toMatch(/name the model/i);
    expect(next.status?.message).toMatch(/new conversation/i);
    expect(next.status?.message).not.toMatch(/24 V/);
  });

  it("control: in that same long conversation, naming the sheet's own model answers", async () => {
    attach(MICRO820_SHEET_AS_STORED);
    stored.turns = Array.from({ length: 320 }, (_, i) => generalAnswer(`How does a contactor work, part ${i + 1}?`));
    const next = await ask("What supply voltage does the Micro820 need?");
    expect(next.providerAsked).toBe(true);
    expect(next.citations.length).toBeGreaterThan(0);
  });

  it("control: a model named inside the widest read is carried even when the open run is longer than it", async () => {
    attach(MICRO820_SHEET_AS_STORED);
    stored.turns = [
      ...Array.from({ length: 320 }, (_, i) => generalAnswer(`How does a contactor work, part ${i + 1}?`)),
      open(PLATE),
      ...Array.from({ length: 10 }, (_, i) => generalAnswer(`And part ${i + 1}?`)),
    ];
    const next = await ask("What supply voltage does it need?");
    expect(next.providerAsked).toBe(false);
    expect(next.status?.message).toContain("GS11N-20P2");
    expect(next.status?.message).toMatch(/earlier in this conversation/i);
  });
});
