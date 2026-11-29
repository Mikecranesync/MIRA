import { NextResponse, type NextRequest } from "next/server";
import { CV101_GENERATION_HEADER } from "@/capabilities/cv101-frozen-spend";
import { cv101RuntimeSpendProfile, deploymentGeneration } from "@/lib/inference/runtime-identity";
import { POST as postNotebookChat } from "../../chat/route";

// The paid walker sends to this path so a rollback to an older Hub yields a
// 404 before any provider work. Keep the same auth, stream and meter as chat.
export async function POST(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  if (!cv101RuntimeSpendProfile()) {
    return NextResponse.json({ error: "cv101_spend_grant_inactive" }, { status: 404 });
  }
  if (req.headers.get(CV101_GENERATION_HEADER) !== deploymentGeneration()) {
    return NextResponse.json({ error: "cv101_spend_wrong_generation" }, { status: 409 });
  }
  return postNotebookChat(req, context);
}
