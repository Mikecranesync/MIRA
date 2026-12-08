import { useState, type ReactNode } from "react";
import { Sheet } from "../../screens/Sheet";
import {
  useShiftPassdown,
  type FixCitedPage,
  type ShiftPassdownDraftInput,
} from "../passdown/ShiftPassdown";

export interface UnifiedNotebookToolsOptions {
  enabled: boolean;
  notebookId: string | null | undefined;
  machineName: string | null | undefined;
  assetBinding?: string | null;
  expectedAssetEntityId: string | null;
  onOpenSensor: () => void;
  getPassdownInput: () => Partial<ShiftPassdownDraftInput>;
  renderStudio: () => ReactNode;
  renderSourcePreview: (page: FixCitedPage) => ReactNode;
}

/** Canonical unified notebook tools adapter (B13 F1): owns the unified header
 *  entry points (Sensor, Studio, Shift Passdown), the Studio dialog state and
 *  presentation, and the Shift Passdown adapter (including its Passdown source
 *  preview dialog) outside the frozen NotebookScreen. */
export function useUnifiedNotebookTools({
  enabled,
  notebookId,
  machineName,
  assetBinding,
  expectedAssetEntityId,
  onOpenSensor,
  getPassdownInput,
  renderStudio,
  renderSourcePreview,
}: UnifiedNotebookToolsOptions) {
  const [studioOpenFor, setStudioOpenFor] = useState<string | null>(null);
  const studioOpen = Boolean(enabled && notebookId && studioOpenFor === notebookId);

  const shiftPassdown = useShiftPassdown(
    enabled ? notebookId : null,
    machineName,
    undefined,
    assetBinding,
    expectedAssetEntityId,
    renderSourcePreview,
  );

  const headerActions = enabled && notebookId ? (
    <>
      <button type="button" className="unified-notebook-action" onClick={onOpenSensor}>
        Sensor
      </button>
      <button
        type="button"
        className="unified-notebook-action"
        onClick={() => setStudioOpenFor(notebookId)}
      >
        Studio
      </button>
      <button
        type="button"
        className="unified-notebook-action"
        onClick={() => shiftPassdown.openDraft(getPassdownInput())}
      >
        Shift Passdown
      </button>
    </>
  ) : null;

  const surfaces = (
    <>
      {studioOpen && (
        <Sheet label="Studio" onClose={() => setStudioOpenFor(null)}>
          <h3>Studio</h3>
          {renderStudio()}
          <button type="button" onClick={() => setStudioOpenFor(null)}>
            Close
          </button>
        </Sheet>
      )}
      {shiftPassdown.surface}
    </>
  );

  return { headerActions, surfaces };
}
