// #6146 slice 1: POST /api/equipment-notebooks/[id]/turns/[turnId]/subject saves the technician's
// answer to "is this question about this machine?". Bad input is answered before any database
// work (#6162: invalid input must never become a 500), and only the turn's owner can answer.
//
// Run: cd mira-hub && npx vitest run src/capabilities/__tests__/subject-answer-route
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextResponse, type NextRequest } from "next/server";

vi.mock("@/lib/session", () => ({ sessionOr401: vi.fn() }));
const recordSubjectAnswer = vi.hoisted(() => vi.fn());
vi.mock("@/capabilities/subject-question", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/capabilities/subject-question")>()),
  recordSubjectAnswer,
}));

import { POST } from "@/app/api/equipment-notebooks/[id]/turns/[turnId]/subject/route";
import { sessionOr401 } from "@/lib/session";

const NB = "11111111-2222-3333-4444-555555555555";
const TURN = "66666666-7777-4888-8999-aaaaaaaaaaaa";
const TENANT = "00000000-0000-0000-0000-0000000000d1";
const post = (body: unknown, raw = false) =>
  ({ json: async () => (raw ? JSON.parse(body as string) : body) }) as unknown as NextRequest;
const at = (id = NB, turnId = TURN) => ({ params: Promise.resolve({ id, turnId }) });
/** The key the question carried (R2 F9); any 64-character lowercase hex value. */
const KEY = "ab".repeat(32);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(sessionOr401).mockResolvedValue({ userId: "u_1", tenantId: TENANT, email: "x@y", status: "trial", trialExpiresAt: null, role: "owner" } as never);
  recordSubjectAnswer.mockResolvedValue("saved");
});

describe("POST .../turns/[turnId]/subject (#6146)", () => {
  it("saves the owner's answer on their turn", async () => {
    const res = await POST(post({ answer: "this_machine", subjectKey: KEY }), at());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, answer: "this_machine" });
    expect(recordSubjectAnswer).toHaveBeenCalledWith({ tenantId: TENANT, notebookId: NB, turnId: TURN, ownerUserId: "u_1", answer: "this_machine", subjectKey: KEY });
  });

  it("saves 'something else' the same way", async () => {
    const res = await POST(post({ answer: "something_else", subjectKey: KEY }), at());
    expect(res.status).toBe(200);
    expect(recordSubjectAnswer).toHaveBeenCalledWith(expect.objectContaining({ answer: "something_else", subjectKey: KEY }));
  });

  it("passes the session's refusal through untouched", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(NextResponse.json({ error: "unauthorized" }, { status: 401 }) as never);
    const res = await POST(post({ answer: "this_machine", subjectKey: KEY }), at());
    expect(res.status).toBe(401);
    expect(recordSubjectAnswer).not.toHaveBeenCalled();
  });

  it.each([["not-a-uuid", TURN], [NB, "not-a-uuid"]])("a malformed id (%s, %s) is not found, with no database work", async (id, turnId) => {
    const res = await POST(post({ answer: "this_machine", subjectKey: KEY }), at(id, turnId));
    expect(res.status).toBe(404);
    expect(recordSubjectAnswer).not.toHaveBeenCalled();
  });

  it.each([
    ["no answer", {}],
    ["an unknown answer", { answer: "maybe", subjectKey: KEY }],
    ["a non-string answer", { answer: 1, subjectKey: KEY }],
    // R2 F9: the key the question carried is required, in its exact form.
    ["no question key", { answer: "this_machine" }],
    ["a short question key", { answer: "this_machine", subjectKey: "ab" }],
    ["an upper-case question key", { answer: "this_machine", subjectKey: KEY.toUpperCase() }],
    ["a non-string question key", { answer: "this_machine", subjectKey: 1 }],
    ["a non-object body", "this_machine"],
    ["a null body", null],
  ])("%s is a 400 before any database work", async (_label, body) => {
    const res = await POST(post(body), at());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_answer" });
    expect(recordSubjectAnswer).not.toHaveBeenCalled();
  });

  it("a body that is not JSON is a 400 before any database work", async () => {
    const res = await POST(post("{not json", true), at());
    expect(res.status).toBe(400);
    expect(recordSubjectAnswer).not.toHaveBeenCalled();
  });

  // R1 F7: the session lookup reads the database, so bad input is answered before it, even when
  // that lookup would fail.
  it.each([
    ["a malformed notebook id", () => POST(post({ answer: "this_machine", subjectKey: KEY }), at("not-a-uuid", TURN)), 404],
    ["a malformed turn id", () => POST(post({ answer: "this_machine", subjectKey: KEY }), at(NB, "not-a-uuid")), 404],
    ["a body that is not JSON", () => POST(post("{not json", true), at()), 400],
    ["an unknown answer", () => POST(post({ answer: "maybe", subjectKey: KEY }), at()), 400],
    ["a missing question key", () => POST(post({ answer: "this_machine" }), at()), 400],
  ])("%s is answered before the session lookup, even while that lookup is failing", async (_label, call, status) => {
    vi.mocked(sessionOr401).mockResolvedValue(NextResponse.json({ error: "session_unavailable" }, { status: 503 }) as never);
    const res = await call();
    expect(res.status).toBe(status);
    expect(sessionOr401).not.toHaveBeenCalled();
    expect(recordSubjectAnswer).not.toHaveBeenCalled();
  });

  it("control: a well-formed answer still waits for the session, and its failure passes through", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(NextResponse.json({ error: "session_unavailable" }, { status: 503 }) as never);
    const res = await POST(post({ answer: "this_machine", subjectKey: KEY }), at());
    expect(res.status).toBe(503);
    expect(sessionOr401).toHaveBeenCalledTimes(1);
    expect(recordSubjectAnswer).not.toHaveBeenCalled();
  });

  it("a turn this user does not own, or that does not exist, is not found", async () => {
    recordSubjectAnswer.mockResolvedValue("not_found");
    const res = await POST(post({ answer: "this_machine", subjectKey: KEY }), at());
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  // R2 F9: a card shown before the identity was corrected or confirmed again cannot answer.
  it("a question that changed since the card was shown is a 409 that saves nothing", async () => {
    recordSubjectAnswer.mockResolvedValue("changed");
    const res = await POST(post({ answer: "this_machine", subjectKey: KEY }), at());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "question_changed" });
  });

  it("a database failure is a retryable 500 that says the answer was not saved", async () => {
    recordSubjectAnswer.mockRejectedValue(new Error("connection reset"));
    const res = await POST(post({ answer: "this_machine", subjectKey: KEY }), at());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "answer_not_saved" });
  });
});
