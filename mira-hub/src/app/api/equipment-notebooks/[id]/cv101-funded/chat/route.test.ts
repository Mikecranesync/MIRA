import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CV101_FROZEN_SPEND, CV101_GENERATION_HEADER } from "@/capabilities/cv101-frozen-spend";
import { cv101RuntimeSpendProfile, deploymentGeneration } from "@/lib/inference/runtime-identity";
import { POST as postNotebookChat } from "../../chat/route";
import { POST } from "./route";

const { activeGeneration } = vi.hoisted(() => ({ activeGeneration: { value: "approved-generation" } }));

vi.mock("@/lib/inference/runtime-identity", () => ({
  cv101RuntimeSpendProfile: vi.fn(),
  deploymentGeneration: () => activeGeneration.value,
}));
vi.mock("../../chat/route", () => ({ POST: vi.fn() }));

const context = { params: Promise.resolve({ id: "fixture" }) };
const proofKey = "ab".repeat(32);
const proofHeader = "x-mira-cv101-spend-proof";
function signedProof(generation: string, grantId: string = CV101_FROZEN_SPEND.runId, reservationId = 123): string {
  const payload = JSON.stringify(["mira-cv101-spend-v1", grantId, generation, reservationId]);
  return `${reservationId}.${createHmac("sha256", Buffer.from(proofKey, "hex")).update(payload).digest("hex")}`;
}
const request = (generation?: string, proof?: string) => new NextRequest(
  "http://localhost/api/equipment-notebooks/fixture/cv101-funded/chat/",
  {
    method: "POST",
    headers: {
      ...(generation ? { [CV101_GENERATION_HEADER]: generation } : {}),
      ...(proof ? { [proofHeader]: proof } : {}),
    },
    body: JSON.stringify({ message: "Read fixture" }),
  },
);

describe("funded CV-101 chat entry point", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(postNotebookChat).mockResolvedValue(new Response(null, { status: 200 }));
    activeGeneration.value = "approved-generation";
    vi.stubEnv("MIRA_CV101_SPEND_PROOF_KEY", proofKey);
    vi.mocked(cv101RuntimeSpendProfile).mockReturnValue(CV101_FROZEN_SPEND);
  });

  afterEach(() => vi.unstubAllEnvs());

  it("refuses an inactive grant before forwarding to notebook chat", async () => {
    vi.mocked(cv101RuntimeSpendProfile).mockReturnValue(null);
    expect((await POST(request(deploymentGeneration()), context)).status).toBe(404);
    expect(postNotebookChat).not.toHaveBeenCalled();
  });

  it.each([undefined, "rolled-back-generation"])("refuses generation %s before forwarding", async (generation) => {
    expect((await POST(request(generation), context)).status).toBe(409);
    expect(postNotebookChat).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", undefined],
    ["forged", `123.${"0".repeat(64)}`],
    ["wrong grant", signedProof("approved-generation", "grant-other")],
    ["changed reservation", signedProof("approved-generation").replace(/^123\./, "124.")],
  ])("refuses an invalid spend proof (%s) before forwarding", async (_scenario, proof) => {
    expect((await POST(request(deploymentGeneration(), proof), context)).status).toBe(409);
    expect(postNotebookChat).not.toHaveBeenCalled();
  });

  it("refuses an old proof after a restart even when the public generation header is refreshed", async () => {
    const proof = signedProof(deploymentGeneration());
    vi.mocked(postNotebookChat).mockResolvedValue(new Response(null, { status: 200 }));
    expect((await POST(request(deploymentGeneration(), proof), context)).status).toBe(200);
    vi.mocked(postNotebookChat).mockClear();
    activeGeneration.value = "new-process-generation";
    expect((await POST(request(deploymentGeneration(), proof), context)).status).toBe(409);
    expect(postNotebookChat).not.toHaveBeenCalled();
  });

  it("leaves authentication, metering and streaming to the shared notebook handler", async () => {
    const req = request(deploymentGeneration(), signedProof(deploymentGeneration()));
    const stream = new Response("data: fixture\n\n", { headers: { "Content-Type": "text/event-stream" } });
    vi.mocked(postNotebookChat).mockResolvedValueOnce(stream);
    expect(await POST(req, context)).toBe(stream);
    expect(postNotebookChat).toHaveBeenCalledExactlyOnceWith(req, context);
  });
});
