import { describe, expect, it } from "vitest";
import {
  buildWorkOrderSubmitPayload,
  INVALID_SOURCE_RUN_DIFF_CODE,
  isSourceRunDiffRejection,
} from "@/factorylm-ui/new-work-order-logic";
import { parseWorkOrderPrefill } from "./prefill";

// Anomaly→work-order deep link (master-plan T4): MachineMemoryCard's "Create
// work order" button links to /workorders/new?prefill_title=…&prefill_description=…
// &source_run_diff_id=…. This is the parsing half of that contract.
describe("parseWorkOrderPrefill", () => {
  it("reads all three prefill params when present", () => {
    const params = new URLSearchParams({
      prefill_title: "[CV-101] anomaly_A1_COMM_STALE on cv101.motor_current",
      prefill_description: "warning — next check: verify VFD comm cable",
      source_run_diff_id: "d1",
    });

    expect(parseWorkOrderPrefill(params)).toEqual({
      title: "[CV-101] anomaly_A1_COMM_STALE on cv101.motor_current",
      description: "warning — next check: verify VFD comm cable",
      sourceRunDiffId: "d1",
    });
  });

  it("defaults every field to an empty string when no params are present (normal 'New work order' nav)", () => {
    const params = new URLSearchParams();

    expect(parseWorkOrderPrefill(params)).toEqual({
      title: "",
      description: "",
      sourceRunDiffId: "",
    });
  });

  it("URL-decodes values automatically via URLSearchParams", () => {
    const params = new URLSearchParams(
      "prefill_title=%5BCV-101%5D%20fault&prefill_description=critical%20%E2%80%94%20next%20check%3A%20inspect&source_run_diff_id=abc-123",
    );

    expect(parseWorkOrderPrefill(params)).toEqual({
      title: "[CV-101] fault",
      description: "critical — next check: inspect",
      sourceRunDiffId: "abc-123",
    });
  });

  it("detects a rejected source_run_diff_id and rebuilds the submit payload without it while preserving edits (#6353 R2 F5)", () => {
    const params = new URLSearchParams({
      prefill_title: "Torque deviation",
      prefill_description: "Initial telemetry draft",
      source_run_diff_id: "351bfe0f-6e0a-4e4b-b57c-3263e334d68b",
      prefill_equipment_id: "b3260803-610d-477b-99a1-6ceedf7f4f40",
    });
    const prefill = parseWorkOrderPrefill(params);
    const editedDescription = "Technician inspected belt tension and adjusted tracking.";

    const firstAttempt = buildWorkOrderSubmitPayload({
      equipmentId: prefill.equipmentId!,
      assetName: "Conveyor CV-101",
      prefillTitle: prefill.title,
      description: editedDescription,
      priority: "High",
      sourceRunDiffId: prefill.sourceRunDiffId,
    });
    expect(firstAttempt).toMatchObject({
      equipment_id: prefill.equipmentId,
      title: "Torque deviation",
      description: editedDescription,
      source_run_diff_id: prefill.sourceRunDiffId,
    });

    expect(isSourceRunDiffRejection(400, { code: INVALID_SOURCE_RUN_DIFF_CODE, error: "Source run diff is invalid or unavailable" })).toBe(true);
    expect(isSourceRunDiffRejection(400, { error: "Source run diff is invalid or unavailable" })).toBe(true);
    expect(isSourceRunDiffRejection(400, { error: "description is required" })).toBe(false);
    expect(isSourceRunDiffRejection(500, { code: INVALID_SOURCE_RUN_DIFF_CODE })).toBe(false);

    const retryWithoutLink = buildWorkOrderSubmitPayload({
      equipmentId: prefill.equipmentId!,
      assetName: "Conveyor CV-101",
      prefillTitle: prefill.title,
      description: editedDescription,
      priority: "High",
      sourceRunDiffId: "",
    });
    expect(retryWithoutLink).toEqual({
      equipment_id: prefill.equipmentId,
      title: "Torque deviation",
      description: editedDescription,
      fault_description: editedDescription,
      priority: "high",
    });
    expect(retryWithoutLink).not.toHaveProperty("source_run_diff_id");
  });
});
