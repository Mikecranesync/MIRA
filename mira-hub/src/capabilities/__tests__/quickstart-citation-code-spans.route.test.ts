/**
 * #6442 — literal `[1]` inside inline or fenced code must never select a
 * retrieved source or suppress Quickstart's no-citation grounding notice.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ManualChunk } from "@/lib/manual-rag";

vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers({ "x-forwarded-for": "203.0.113.42" })) }));

const tenant = vi.hoisted(() => ({
  withTenantContext: vi.fn(async (_t: string, fn: (c: unknown) => Promise<unknown>) => fn({})),
}));
vi.mock("@/lib/tenant-context", () => tenant);

const cascade = vi.hoisted(() => ({ cascadeComplete: vi.fn() }));
vi.mock("@/lib/llm/cascade", () => cascade);

const rag = vi.hoisted(() => ({ retrieveManualChunks: vi.fn(async () => [] as ManualChunk[]) }));
vi.mock("@/lib/manual-rag", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/manual-rag")>()),
  retrieveManualChunks: rag.retrieveManualChunks,
}));

import { POST } from "@/app/api/quickstart/ask/route";

function req(body: unknown): Request {
  return new Request("http://test/api/quickstart/ask/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const chunk = (i: number): ManualChunk => ({
  content: `chunk ${i}`,
  manufacturer: "AutomationDirect",
  modelNumber: "GS10",
  sourceUrl: `mira://seeds/gs10/${i}`,
  sourcePage: i,
  title: `GS10 ${i}`,
  rank: 1,
  verified: true,
} as ManualChunk);

beforeEach(() => {
  process.env.NEON_DATABASE_URL = "postgres://test";
  process.env.QUICKSTART_TENANT_ID = "11111111-1111-4111-8111-111111111111";
  vi.clearAllMocks();
  rag.retrieveManualChunks.mockResolvedValue([chunk(1)]);
});

describe("POST /api/quickstart/ask — code-span literal [n] handling (#6442)", () => {
  it("preserves literal inline `[1]`, returns no citations, and adds the grounding notice", async () => {
    cascade.cascadeComplete.mockResolvedValue({
      content: "Enter `[1]` to select the first slot.",
      provider: "groq",
    });

    const body = await (await POST(req({ question: "How do I select slot one on the keypad?" }))).json();
    expect(body.citations).toEqual([]);
    expect(body.answer).toContain("Enter `[1]` to select the first slot.");
    expect(body.answer).toMatch(/General guidance/i);
  });

  it("preserves literal fenced `[1]`, returns no citations, and adds the grounding notice", async () => {
    cascade.cascadeComplete.mockResolvedValue({
      content: "Send the slot selector:\n```\n[1]\n```",
      provider: "groq",
    });

    const body = await (await POST(req({ question: "What syntax selects slot one?" }))).json();
    expect(body.citations).toEqual([]);
    expect(body.answer).toContain("```\n[1]\n```");
    expect(body.answer).toMatch(/General guidance/i);
  });

  it("preserves literal indented-code `[1]`, returns no citations, and adds the grounding notice (#6471 r1 F3)", async () => {
    cascade.cascadeComplete.mockResolvedValue({
      content: "Send the slot selector:\n\n    [1]",
      provider: "groq",
    });

    const body = await (await POST(req({ question: "What syntax selects slot one?" }))).json();
    expect(body.citations).toEqual([]);
    expect(body.answer).toContain("Send the slot selector:\n\n    [1]");
    expect(body.answer).toMatch(/General guidance/i);
  });

  it("control: a real [1] in a list item's indented second paragraph still ships source 1 (#6471 r1 F3)", async () => {
    cascade.cascadeComplete.mockResolvedValue({
      content: "1. Open the keypad menu.\n\n    Slot one is selected from page two [1].",
      provider: "groq",
    });

    const body = await (await POST(req({ question: "How do I select slot one on the GS10?" }))).json();
    expect(body.citations.map((c: { index: number }) => c.index)).toEqual([1]);
    expect(body.answer).not.toMatch(/General guidance/i);
  });

  it("positive control: ships source 1 when a real prose [1] citation is present alongside inline `[1]`", async () => {
    cascade.cascadeComplete.mockResolvedValue({
      content: "Enter `[1]` to select the first slot [1].",
      provider: "groq",
    });

    const body = await (await POST(req({ question: "How do I select slot one on the GS10?" }))).json();
    expect(body.citations.map((c: { index: number }) => c.index)).toEqual([1]);
    expect(body.answer).toBe("Enter `[1]` to select the first slot [1].");
  });
});
