export interface WorkOrderPrefill {
  title: string;
  description: string;
  sourceRunDiffId: string;
  equipmentId?: string;
}

/** Anything with a `.get(name)` lookup — a URLSearchParams or Next's
 * ReadonlyURLSearchParams both satisfy this without importing next/navigation
 * types here. */
interface SearchParamsLike {
  get(name: string): string | null;
}

export function parseWorkOrderPrefill(searchParams: SearchParamsLike): WorkOrderPrefill {
  const sourceRunDiffId = searchParams.get("source_run_diff_id") ?? "";
  const equipmentId = sourceRunDiffId ? searchParams.get("prefill_equipment_id") : null;
  return {
    title: searchParams.get("prefill_title") ?? "",
    description: searchParams.get("prefill_description") ?? "",
    sourceRunDiffId,
    ...(equipmentId ? { equipmentId } : {}),
  };
}

export const INVALID_SOURCE_RUN_DIFF_CODE = "invalid_source_run_diff";

export function isSourceRunDiffRejection(
  status: number,
  body: { code?: unknown; error?: unknown } | null | undefined,
): boolean {
  if (status !== 400 || !body) return false;
  return body.code === INVALID_SOURCE_RUN_DIFF_CODE ||
    (typeof body.error === "string" && /source run diff/i.test(body.error));
}

export function buildWorkOrderSubmitPayload(input: {
  equipmentId: string;
  assetName: string;
  prefillTitle: string;
  description: string;
  priority: string;
  sourceRunDiffId?: string | null;
}): Record<string, string> {
  const trimmed = input.description.trim();
  const source = input.sourceRunDiffId?.trim() ?? "";
  return {
    equipment_id: input.equipmentId,
    title: input.prefillTitle || `Issue: ${input.assetName}`,
    description: trimmed,
    fault_description: trimmed,
    priority: input.priority.toLowerCase(),
    ...(source ? { source_run_diff_id: source } : {}),
  };
}

export type WorkOrderAssetOption = {
  id: string;
  name: string;
  tag: string;
  location: string;
};

export type CreatedWorkOrder = {
  id: string;
  work_order_number: string;
};

export type WorkOrderDraftState = {
  step: 1 | 2 | 3;
  assetQuery: string;
  selectedAsset: WorkOrderAssetOption | null;
  description: string;
  priority: string;
  prefillCleared: boolean;
  sourceLinkCleared: boolean;
  sourceLinkRejected: boolean;
  submitted: boolean;
  submitting: boolean;
  submitError: string | null;
  createdWO: CreatedWorkOrder | null;
};

export type WorkOrderDraftAction =
  | { type: "set_step"; step: 1 | 2 | 3 }
  | { type: "set_asset_query"; query: string }
  | { type: "select_asset"; asset: WorkOrderAssetOption | null }
  | { type: "set_description"; description: string }
  | { type: "set_priority"; priority: string }
  | { type: "submit_start" }
  | { type: "submit_rejected"; error: string; sourceLinkRejected: boolean }
  | { type: "submit_network_error" }
  | { type: "submit_succeeded"; createdWO: CreatedWorkOrder }
  | { type: "remove_telemetry_link" }
  | { type: "reset_after_create" };

export function createInitialWorkOrderDraft(prefill: WorkOrderPrefill): WorkOrderDraftState {
  return {
    step: 1,
    assetQuery: "",
    selectedAsset: null,
    description: prefill.description,
    priority: "Medium",
    prefillCleared: false,
    sourceLinkCleared: false,
    sourceLinkRejected: false,
    submitted: false,
    submitting: false,
    submitError: null,
    createdWO: null,
  };
}

export function activePrefillTitle(state: WorkOrderDraftState, prefill: WorkOrderPrefill): string {
  return state.prefillCleared ? "" : prefill.title;
}

export function activeSourceRunDiffId(state: WorkOrderDraftState, prefill: WorkOrderPrefill): string {
  return state.prefillCleared || state.sourceLinkCleared ? "" : prefill.sourceRunDiffId;
}

export function workOrderDraftReducer(
  state: WorkOrderDraftState,
  action: WorkOrderDraftAction,
): WorkOrderDraftState {
  switch (action.type) {
    case "set_step":
      return { ...state, step: action.step };
    case "set_asset_query":
      return { ...state, assetQuery: action.query };
    case "select_asset":
      return { ...state, selectedAsset: action.asset };
    case "set_description":
      return { ...state, description: action.description };
    case "set_priority":
      return { ...state, priority: action.priority };
    case "submit_start":
      return { ...state, submitError: null, submitting: true };
    case "submit_rejected":
      return {
        ...state,
        submitError: action.error,
        sourceLinkRejected: action.sourceLinkRejected,
        submitting: false,
      };
    case "submit_network_error":
      return {
        ...state,
        submitError: "Network error — please try again",
        submitting: false,
      };
    case "submit_succeeded":
      return {
        ...state,
        sourceLinkRejected: false,
        submitting: false,
        createdWO: action.createdWO,
        submitted: true,
      };
    case "remove_telemetry_link":
      return {
        ...state,
        sourceLinkCleared: true,
        sourceLinkRejected: false,
        submitError: null,
      };
    case "reset_after_create":
      return {
        step: 1,
        assetQuery: "",
        selectedAsset: null,
        description: "",
        priority: "Medium",
        prefillCleared: true,
        sourceLinkCleared: false,
        sourceLinkRejected: false,
        submitted: false,
        submitting: false,
        submitError: null,
        createdWO: null,
      };
  }
}

export async function submitWorkOrderDraft(input: {
  state: WorkOrderDraftState;
  prefill: WorkOrderPrefill;
  apiBase: string;
  fetchImpl?: typeof fetch;
  dispatch: (action: WorkOrderDraftAction) => void;
}): Promise<void> {
  const { state, prefill, apiBase, dispatch } = input;
  if (!state.selectedAsset || !state.description.trim() || state.submitting) return;
  const fetchFn = input.fetchImpl ?? fetch;
  const sourceRunDiffId = activeSourceRunDiffId(state, prefill);
  const prefillTitle = activePrefillTitle(state, prefill);
  dispatch({ type: "submit_start" });
  try {
    const res = await fetchFn(`${apiBase}/api/work-orders/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildWorkOrderSubmitPayload({
          equipmentId: state.selectedAsset.id,
          assetName: state.selectedAsset.name,
          prefillTitle,
          description: state.description,
          priority: state.priority,
          sourceRunDiffId,
        }),
      ),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      dispatch({
        type: "submit_rejected",
        error: err.error ?? `Failed (${res.status})`,
        sourceLinkRejected: Boolean(sourceRunDiffId) && isSourceRunDiffRejection(res.status, err),
      });
      return;
    }
    const data = (await res.json()) as { work_order: CreatedWorkOrder };
    dispatch({
      type: "submit_succeeded",
      createdWO: { id: data.work_order.id, work_order_number: data.work_order.work_order_number },
    });
  } catch {
    dispatch({ type: "submit_network_error" });
  }
}
