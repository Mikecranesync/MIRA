import { beforeEach, describe, expect, it, vi } from "vitest";

const tenantMock = vi.hoisted(() => ({
  withTenantContext: vi.fn(),
}));
vi.mock("@/lib/tenant-context", () => tenantMock);

import { claimNotebookTurnRequest } from "@/lib/equipment-notebooks";

const TENANT = "11111111-1111-4111-8111-111111111111";
const NB = "22222222-2222-4222-8222-222222222222";
const USER_A = "tech-alice";

function wireClaim(rows: unknown[]) {
  const client = {
    query: vi.fn(async () => ({ rows, rowCount: rows.length })),
  };
  tenantMock.withTenantContext.mockImplementation(async (_t: string, fn: (c: unknown) => unknown) => fn(client));
}

beforeEach(() => vi.clearAllMocks());

describe("claimNotebookTurnRequest — server-issued creation timestamp (#6371 R2 F3)", () => {
  it("surfaces microsecond createdAt on both claimed and replayed requests", async () => {
    const createdAt = "2026-12-08T02:00:00.123456Z";
    wireClaim([{ claim_status: "claimed", claim_token: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", created_at_iso: createdAt }]);
    await expect(
      claimNotebookTurnRequest(TENANT, NB, {
        ownerUserId: USER_A,
        clientRequestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        question: "q",
        threadId: "thrd_a",
      }),
    ).resolves.toEqual({ status: "claimed", claimToken: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", createdAt });

    wireClaim([{
      claim_status: "replay",
      id: "turn-1",
      question: "q",
      answer_status: "answered",
      answer_text: "ok",
      enabled_source_doc_ids: [],
      evidence: [],
      model: null,
      basis: null,
      created_at_iso: createdAt,
    }]);
    await expect(
      claimNotebookTurnRequest(TENANT, NB, {
        ownerUserId: USER_A,
        clientRequestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        question: "q",
        threadId: "thrd_a",
      }),
    ).resolves.toEqual({
      status: "replay",
      turn: expect.objectContaining({ id: "turn-1", createdAt }),
    });
  });
});
