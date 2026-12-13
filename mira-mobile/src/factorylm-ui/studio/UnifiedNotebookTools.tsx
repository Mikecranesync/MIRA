import { useState, type ReactNode } from "react";
import type { ChatCitation } from "../../lib/sse";
import { Sheet } from "../../screens/Sheet";
import {
  useShiftPassdown,
  type FixCitedPage,
  type ShiftPassdownDraftInput,
} from "../passdown/ShiftPassdown";
import { CanonicalStudioPanel } from "./CanonicalStudioPanel";

export interface UnifiedNotebookToolsOptions {
  enabled: boolean;
  notebookId: string | null | undefined;
  machineName: string | null | undefined;
  assetBinding?: string | null;
  expectedAssetEntityId: string | null;
  studioScope?: string[];
  onCitation?: (c: ChatCitation) => void;
  onOpenSensor: () => void;
  getPassdownInput: () => Partial<ShiftPassdownDraftInput>;
  renderStudio?: () => ReactNode;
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
  studioScope = [],
  onCitation = () => {},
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
      {studioOpen && notebookId && (
        <Sheet label="Studio" onClose={() => setStudioOpenFor(null)}>
          <h3>Studio</h3>
          {renderStudio ? (
            renderStudio()
          ) : (
            <CanonicalStudioPanel
              notebookId={notebookId}
              scope={studioScope}
              onCitation={onCitation}
            />
          )}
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
