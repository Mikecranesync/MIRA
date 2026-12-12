import { isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { NewWorkOrderReviewStep } from "./NewWorkOrderAdapter";
import {
  activeSourceRunDiffId,
  createInitialWorkOrderDraft,
  INVALID_SOURCE_RUN_DIFF_CODE,
  parseWorkOrderPrefill,
  submitWorkOrderDraft,
  workOrderDraftReducer,
  type WorkOrderDraftAction,
  type WorkOrderDraftState,
} from "./new-work-order-logic";

// Exercise the adapter with the frozen route module unavailable at runtime.
vi.mock("@/app/(hub)/workorders/new/prefill", () => {
  throw new Error("The canonical work-order adapter must not import the legacy route parser");
});

const LABELS = {
  reviewSubmit: "Review & Submit",
  confirmDetails: "Confirm work order details",
  asset: "Asset",
  location: "Location",
  priority: "Priority",
  assignedTo: "Assigned to",
  unassignedAuto: "Unassigned (auto)",
  description: "Description",
  edit: "Edit",
};

function collectText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return collectText(node.props.children);
  return "";
}

function findButtonByText(
  node: ReactNode,
  label: string,
): { onClick?: () => void | Promise<void> } | null {
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findButtonByText(item, label);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement<{ children?: ReactNode; onClick?: () => void | Promise<void> }>(node)) {
    return null;
  }
  if (node.type === "button" && collectText(node.props.children).includes(label)) {
    return { onClick: node.props.onClick };
  }
  return findButtonByText(node.props.children, label);
}

describe("NewWorkOrderAdapter canonical telemetry-link recovery (#6353 R3 F6)", () => {
  it("rejects a stale source_run_diff_id, removes the link without losing asset/edits or auto-submitting, and sends the second explicit Save without source_run_diff_id", async () => {
    const prefill = parseWorkOrderPrefill(
      new URLSearchParams({
        prefill_title: "Torque deviation",
        prefill_description: "Initial telemetry draft",
        source_run_diff_id: "351bfe0f-6e0a-4e4b-b57c-3263e334d68b",
        prefill_equipment_id: "b3260803-610d-477b-99a1-6ceedf7f4f40",
      }),
    );
    const asset = {
      id: prefill.equipmentId!,
      name: "Conveyor CV-101",
      tag: "CV-101",
      location: "Line 1",
    };

    let state: WorkOrderDraftState = createInitialWorkOrderDraft(prefill);
    const dispatch = (action: WorkOrderDraftAction) => {
      state = workOrderDraftReducer(state, action);
    };
    dispatch({ type: "select_asset", asset });
    dispatch({ type: "set_description", description: "Technician inspected belt tension and adjusted tracking." });
    dispatch({ type: "set_priority", priority: "High" });
    dispatch({ type: "set_step", step: 3 });

    const requests: Record<string, unknown>[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requests.push(parsed);
      if (requests.length === 1) {
        return new Response(
          JSON.stringify({
            code: INVALID_SOURCE_RUN_DIFF_CODE,
            error: "Source run diff is invalid or unavailable",
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ work_order: { id: "wo-42", work_order_number: "WO-0042" } }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    });

    const renderReview = () =>
      NewWorkOrderReviewStep({
        selectedAsset: state.selectedAsset,
        priority: state.priority,
        description: state.description,
        sourceRunDiffId: activeSourceRunDiffId(state, prefill),
        sourceLinkRejected: state.sourceLinkRejected,
        submitError: state.submitError,
        submitting: state.submitting,
        labels: LABELS,
        onRemoveTelemetryLink: () => dispatch({ type: "remove_telemetry_link" }),
        onSubmit: () =>
          submitWorkOrderDraft({
            state,
            prefill,
            apiBase: "https://hub.example.test",
            fetchImpl: fetchMock,
            dispatch,
          }),
        onEditDetails: () => dispatch({ type: "set_step", step: 2 }),
      });

    // Initial render carries hidden source_run_diff_id and no recovery button.
    const initialTree = renderReview();
    const initialHtml = renderToStaticMarkup(initialTree);
    expect(initialHtml).toContain(`value="${prefill.sourceRunDiffId}"`);
    expect(initialHtml).not.toContain("Remove telemetry link");

    // First Save sends the stale source_run_diff_id and gets 400 invalid_source_run_diff.
    const firstSaveBtn = findButtonByText(initialTree, "Save Work Order");
    expect(firstSaveBtn?.onClick).toBeTypeOf("function");
    await firstSaveBtn!.onClick!();

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      equipment_id: asset.id,
      title: "Torque deviation",
      description: "Technician inspected belt tension and adjusted tracking.",
      source_run_diff_id: prefill.sourceRunDiffId,
    });
    expect(state.sourceLinkRejected).toBe(true);
    expect(state.selectedAsset).toEqual(asset);
    expect(state.description).toBe("Technician inspected belt tension and adjusted tracking.");

    // Rendered review form now exposes the canonical recovery action.
    const rejectedTree = renderReview();
    const rejectedHtml = renderToStaticMarkup(rejectedTree);
    expect(rejectedHtml).toContain("Source run diff is invalid or unavailable");
    expect(rejectedHtml).toContain("Remove telemetry link");

    // Clicking "Remove telemetry link" clears provenance, preserves asset & edits, and does NOT auto-submit.
    const removeBtn = findButtonByText(rejectedTree, "Remove telemetry link");
    expect(removeBtn?.onClick).toBeTypeOf("function");
    removeBtn!.onClick!();

    expect(requests).toHaveLength(1);
    expect(activeSourceRunDiffId(state, prefill)).toBe("");
    expect(state.selectedAsset).toEqual(asset);
    expect(state.description).toBe("Technician inspected belt tension and adjusted tracking.");
    expect(state.submitError).toBeNull();

    // Second explicit Save sends the request without source_run_diff_id while keeping asset & edits.
    const clearedTree = renderReview();
    const clearedHtml = renderToStaticMarkup(clearedTree);
    expect(clearedHtml).not.toContain(prefill.sourceRunDiffId);
    expect(clearedHtml).toContain("Conveyor CV-101");
    expect(clearedHtml).toContain("Technician inspected belt tension and adjusted tracking.");

    const secondSaveBtn = findButtonByText(clearedTree, "Save Work Order");
    expect(secondSaveBtn?.onClick).toBeTypeOf("function");
    await secondSaveBtn!.onClick!();

    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual({
      equipment_id: asset.id,
      title: "Torque deviation",
      description: "Technician inspected belt tension and adjusted tracking.",
      fault_description: "Technician inspected belt tension and adjusted tracking.",
      priority: "high",
    });
    expect(requests[1]).not.toHaveProperty("source_run_diff_id");
    expect(state.submitted).toBe(true);
    expect(state.createdWO).toEqual({ id: "wo-42", work_order_number: "WO-0042" });
  });
});
