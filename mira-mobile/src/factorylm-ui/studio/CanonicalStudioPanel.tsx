import { useEffect, useState } from "react";
import { askNotebook } from "../../api/resources";
import { answerBody } from "../../lib/chat-copy";
import { preferencesStore, withSessionLocalProducer } from "../../lib/offline-queue";
import type { ChatCitation, ChatTurn } from "../../lib/sse";
import { AnswerMarkdown } from "../../screens/AnswerMarkdown";
import { ErrorState } from "../../screens/common";

const STUDIO_KEY = (notebookId: string) => `flm.studio.v1.${notebookId}`;

interface StudioOutput {
  tile: string;
  generatedAt: string;
  answer: string;
  citations: ChatCitation[];
}

export const CANONICAL_STUDIO_TILES: { t: string; d: string; prompt?: string }[] = [
  {
    t: "Spec & parts table",
    d: "Torque specs, part numbers, fault codes",
    prompt:
      "Create a reference table (markdown) of every concrete specification in the sources: torque specs, voltages, part/catalog numbers, fault codes with meanings, dimensions, ratings. One row per item with its value and units, citing each row. If a category has no data, omit it.",
  },
  {
    t: "Maintenance report",
    d: "How this machine works + key procedures",
    prompt:
      "Write a concise maintenance briefing for this machine from the sources: what it is, the key procedures covered by the documentation, the faults it can report and their first checks, and any safety-critical steps. Use short sections with headings, cite every claim.",
  },
  { t: "Shift briefing", d: "Hands-free audio walkthrough" },
  { t: "Training pack", d: "Flashcards + quiz for sign-off" },
];

export interface CanonicalStudioPanelProps {
  notebookId: string;
  scope: string[];
  ask?: (prompt: string) => Promise<ChatTurn>;
  onCitation: (c: ChatCitation) => void;
}

/** Canonical Studio panel for the unified tablet/native shell (B13 F1/F4).
 *  Uses accessible button tiles and isolated `{ mode: "studio" }` generation
 *  so Studio artifacts enforce selected-source scope, ignore thread history
 *  and earlier LOOK observations, and never persist into chat history. */
export function CanonicalStudioPanel({
  notebookId,
  scope,
  ask,
  onCitation,
}: CanonicalStudioPanelProps) {
  const [outputs, setOutputs] = useState<Record<string, StudioOutput>>({});
  const [generating, setGenerating] = useState<string | null>(null);
  const [genError, setGenError] = useState<unknown>(null);

  useEffect(() => {
    void preferencesStore.get(STUDIO_KEY(notebookId)).then((raw) => {
      if (!raw) return;
      try {
        setOutputs(JSON.parse(raw) as Record<string, StudioOutput>);
      } catch {
        /* corrupt cache = empty */
      }
    });
  }, [notebookId]);

  const runAsk = ask ?? ((prompt: string) => askNotebook(notebookId, prompt, scope, { mode: "studio" }));

  const generate = async (tile: (typeof CANONICAL_STUDIO_TILES)[number]) => {
    if (!tile.prompt || scope.length === 0 || generating) return;
    setGenerating(tile.t);
    setGenError(null);
    try {
      await withSessionLocalProducer(async () => {
        const a = await runAsk(tile.prompt!);
        const out: StudioOutput = {
          tile: tile.t,
          generatedAt: new Date().toISOString(),
          answer: answerBody(a.answer, a.status, a.statusMessage, (a.visualEvidence?.length ?? 0) > 0),
          citations: a.citations,
        };
        const next = { ...outputs, [tile.t]: out };
        setOutputs(next);
        await preferencesStore.set(STUDIO_KEY(notebookId), JSON.stringify(next));
      });
    } catch (e) {
      setGenError(e);
    } finally {
      setGenerating(null);
    }
  };

  return (
    <div className="content bottompad" style={{ paddingTop: 0 }}>
      <div className="meta">
        Reusable artifacts generated ONLY from this notebook's enabled sources,
        with citations. Stored on this device.
      </div>
      <div className="studio-grid">
        {CANONICAL_STUDIO_TILES.map((tile) => {
          const runnable = Boolean(tile.prompt);
          const locked = scope.length === 0;
          return (
            <button
              type="button"
              key={tile.t}
              className="studio-tile"
              disabled={!runnable || locked || generating !== null}
              onClick={() => void generate(tile)}
            >
              <span className="t" style={{ display: "block" }}>{tile.t}</span>
              <span className="d" style={{ display: "block" }}>
                {locked
                  ? "Add sources first."
                  : !runnable
                    ? `${tile.d} — coming soon`
                    : generating === tile.t
                      ? "Generating from your sources…"
                      : outputs[tile.t]
                        ? "Tap to regenerate"
                        : tile.d}
              </span>
            </button>
          );
        })}
      </div>
      {genError != null && <ErrorState error={genError} />}
      {Object.values(outputs)
        .sort((a, b) => b.generatedAt.localeCompare(a.generatedAt))
        .map((o) => (
          <div key={o.tile} className="card" style={{ marginTop: 12 }}>
            <h3>{o.tile}</h3>
            <div className="meta" style={{ marginBottom: 6 }}>
              Generated {new Date(o.generatedAt).toLocaleString()}
            </div>
            <AnswerMarkdown text={o.answer} citations={o.citations} onCitation={onCitation} />
            <div>
              {o.citations.map((c) => (
                <button
                  key={c.citationId}
                  className="cite-chip"
                  style={{ border: "none", cursor: "pointer" }}
                  onClick={() => onCitation(c)}
                >
                  {c.citationId} · {c.sourceTitle}
                  {c.page ? ` p.${c.page}` : ""}
                </button>
              ))}
            </div>
          </div>
        ))}
    </div>
  );
}
