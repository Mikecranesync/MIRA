import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CV101_FROZEN_SPEND, CV101_GENERATION_HEADER } from "@/capabilities/cv101-frozen-spend";
import { cv101RuntimeSpendProfile, deploymentGeneration } from "@/lib/inference/runtime-identity";
import { POST as postNotebookChat } from "../../chat/route";
import { POST } from "./route";

vi.mock("@/lib/inference/runtime-identity", () => ({
  cv101RuntimeSpendProfile: vi.fn(),
  deploymentGeneration: () => "approved-generation",
}));
vi.mock("../../chat/route", () => ({ POST: vi.fn() }));

const context = { params: Promise.resolve({ id: "fixture" }) };
const request = (generation?: string) => new NextRequest(
  "http://localhost/api/equipment-notebooks/fixture/cv101-funded/chat/",
  {
    method: "POST",
    headers: generation ? { [CV101_GENERATION_HEADER]: generation } : undefined,
    body: JSON.stringify({ message: "Read fixture" }),
  },
);

describe("funded CV-101 chat entry point", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(cv101RuntimeSpendProfile).mockReturnValue(CV101_FROZEN_SPEND);
  });

  it("refuses an inactive grant before forwarding to notebook chat", async () => {
    vi.mocked(cv101RuntimeSpendProfile).mockReturnValue(null);
    expect((await POST(request(deploymentGeneration()), context)).status).toBe(404);
    expect(postNotebookChat).not.toHaveBeenCalled();
  });

  it.each([undefined, "rolled-back-generation"])("refuses generation %s before forwarding", async (generation) => {
    expect((await POST(request(generation), context)).status).toBe(409);
    expect(postNotebookChat).not.toHaveBeenCalled();
  });

  it("leaves authentication, metering and streaming to the shared notebook handler", async () => {
    const req = request(deploymentGeneration());
    const stream = new Response("data: fixture\n\n", { headers: { "Content-Type": "text/event-stream" } });
    vi.mocked(postNotebookChat).mockResolvedValueOnce(stream);
    expect(await POST(req, context)).toBe(stream);
    expect(postNotebookChat).toHaveBeenCalledExactlyOnceWith(req, context);
  });
});
