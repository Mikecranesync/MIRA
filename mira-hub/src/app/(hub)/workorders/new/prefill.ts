// Anomaly→work-order prefill (master-plan T4). The MachineMemoryCard "Create
// work order" button deep-links here with ?prefill_title=&prefill_description=
// &source_run_diff_id=. Kept as a pure, unit-testable function (no DOM/RTL in
// this repo — same pattern as ../[id]/wo-photo-upload.ts) so the parsing logic
// is directly testable without rendering the full page.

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
