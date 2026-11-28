/**
 * POST /api/equipment-notebooks/[id]/turns/[turnId]/subject
 *
 * #6146: saves the technician's answer to "is this question about this machine?", asked by the
 * notebook read (`subjectQuestion`) when a ticked number settles a question that also names
 * another maker. Body: `{ "answer": "this_machine" | "something_else", "subjectKey": "<from the
 * question>" }`. A key that no longer matches the notebook's identity and confirmation is a 409
 * (`question_changed`) and saves nothing (R2 F9).
 *
 * Only the turn's owner can answer, only on a completed turn that did not fail. Malformed ids and
 * bodies are answered before any database work (#6162), including the session lookup, which
 * reads the users table (R1 F7). A foreign or missing turn is the same 404.
 */
import { NextRequest, NextResponse } from "next/server";
import { sessionOr401 } from "@/lib/session";
import { SUBJECT_KEY_RE, isSubjectAnswer, recordSubjectAnswer } from "@/capabilities/subject-question";

export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; turnId: string }> },
) {
  const { id, turnId } = await params;
  if (!UUID_RE.test(id) || !UUID_RE.test(turnId)) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_answer" }, { status: 400 });
  }
  const fields = typeof body === "object" && body !== null ? (body as { answer?: unknown; subjectKey?: unknown }) : {};
  const { answer, subjectKey } = fields;
  if (!isSubjectAnswer(answer) || typeof subjectKey !== "string" || !SUBJECT_KEY_RE.test(subjectKey)) {
    return NextResponse.json({ error: "invalid_answer" }, { status: 400 });
  }
  const ctx = await sessionOr401();
  if (ctx instanceof NextResponse) return ctx;
  try {
    const saved = await recordSubjectAnswer({ tenantId: ctx.tenantId, notebookId: id, turnId, ownerUserId: ctx.userId, answer, subjectKey });
    if (saved === "not_found") return NextResponse.json({ error: "not_found" }, { status: 404 });
    // R2 F9: the question changed since this card was shown (the identity was corrected or
    // confirmed again). Nothing is saved; the client reads the notebook again for the new question.
    if (saved === "changed") return NextResponse.json({ error: "question_changed" }, { status: 409 });
    return NextResponse.json({ ok: true, answer });
  } catch (err) {
    console.error("[equipment-notebooks] subject answer not saved:", err);
    return NextResponse.json({ error: "answer_not_saved" }, { status: 500 });
  }
}
