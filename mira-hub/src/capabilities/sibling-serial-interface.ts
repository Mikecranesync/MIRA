import { catalogIdentifierView } from "./catalog-identifier";
import { citationSourceKey } from "./citation-source-key";
import { sameModelFamily, unlistedModelNumbers, type ModelNumber } from "./manual-applicability";

const RS = "RS[ -]?(?:232C?|422|485)(?:\\s*[/,]\\s*(?:RS[ -]?)?(?:232C?|422|485))*";
const INTERFACE_LABEL = "(?:(?:level|serial)\\s+)?interface";
const INTERFACE_CELL = new RegExp(`^${RS}$`, "i");

export function isSerialInterfaceCell(text: string): boolean {
  return INTERFACE_CELL.test(text.trim());
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A whole-turn comparison can be answered from the two model rows alone. */
export function siblingSerialInterfaceQuestion(question: string): [ModelNumber, ModelNumber] | null {
  const models = unlistedModelNumbers(question);
  if (models.length !== 2 || !sameModelFamily(models[0], models[1])) return null;

  const modelPhrase = (model: ModelNumber) => {
    const identifier = escapeRegex(catalogIdentifierView(model.label).text);
    const qualifier = String.raw`(?:\s+(?:(?:serial\s+interface\s+)?terminals?|models?|modules?))?`;
    return String.raw`(?:the\s+)?(?:Beckhoff\s+)?${identifier}${qualifier}`;
  };
  const pair = String.raw`${modelPhrase(models[0])}(?:\s+(?:vs\.?|versus|and|or)\s+|\s*[/&,]\s*)${modelPhrase(models[1])}`;
  const polite = String.raw`(?:please\s+)?(?:(?:can\s+you\s+)?tell\s+me\s+)?`;
  const which = String.raw`which(?:\s+(?:one|model|terminal))?`;
  const standard = String.raw`(?:is|uses?|supports?|has)\s+(?:(?:the|an?)\s+)?(?:RS[ -]?)?(?:232C?|422|485)(?:\s+(?:one|model|terminal|serial interface|interface|port))?`;
  const pairFirst = String.raw`(?:(?:between|comparing|compare|for|of)\s+)?${pair}(?:\s*[,;:–—-]\s*|\s+)${which}`;
  const questionFirst = String.raw`${which}\s+(?:of|between)\s+${pair}`;
  // Only known standalone syntax takes the deterministic path. An extra
  // clause about baud rates, wiring, or ratings needs ordinary generation.
  const standalone = new RegExp(String.raw`^\s*${polite}(?:${pairFirst}|${questionFirst})\s+${standard}\s*[?!.]*\s*$`, "i");
  return standalone.test(catalogIdentifierView(question).text) ? [models[0], models[1]] : null;
}

export type SerialInterfaceEvidence = { quote: string; standards: string[] };
export type ModelSerialInterfaceProof = SerialInterfaceEvidence & { modelKey: string };
const standardsOf = (value: string): string[] =>
  [...value.toUpperCase().matchAll(/232C?|422|485/g)].map(([standard]) => `RS-${standard}`);

const MODEL_CELL = "[A-Z]+[0-9][A-Z0-9]*(?:-[A-Z0-9]+)*";
const CELL_GAP = "(?:\\s*\\|\\s*|[ \\t]+)";
const TECHNICAL_HEADER = new RegExp(`^\\|?\\s*(?:Technical data${CELL_GAP})?(${MODEL_CELL})${CELL_GAP}(${MODEL_CELL})\\s*\\|?$`, "i");
const TECHNICAL_ROW = new RegExp(`^\\|?\\s*${INTERFACE_LABEL}:?${CELL_GAP}(${RS})${CELL_GAP}(${RS})\\s*\\|?$`, "i");
// On older uploads, recognize only a complete two-column interface row. A
// different heading or undeclared line closes the fragment. Never pair a
// model mention elsewhere on the page with a protocol from free text.
const MODEL_FIRMWARE_NOTE = new RegExp(`^(${MODEL_CELL}) from FW[0-9]+:\\s`, "i");
const TABLE_CONTINUATION = /^(?:Data transfer (?:channels|rate)\b|Data buffer\b|Bit transfer\b|default:|from firmware \d|also \d|any integer baud rate |\d+(?:\.\.\.|…)\d+|(?:\d+\s+)?stop bit\b|[\s|:-]+$)/i;

function oldTechnicalTableEvidence(lines: string[], model: ModelNumber): SerialInterfaceEvidence[] {
  const evidence: SerialInterfaceEvidence[] = [];
  let qualified: { header: string; index: 1 | 2; models: string[] } | null = null;
  for (const line of lines) {
    const header = TECHNICAL_HEADER.exec(line);
    if (header) {
      const [first, second] = unlistedModelNumbers(`${header[1]} ${header[2]}`);
      const index = first?.key === model.key ? 1 : second?.key === model.key ? 2 : null;
      qualified = first && second && index && sameModelFamily(first, second)
        ? { header: line, index, models: [header[1].toUpperCase(), header[2].toUpperCase()] }
        : null;
    } else if (qualified) {
      const row = TECHNICAL_ROW.exec(line);
      if (row) {
        evidence.push({ quote: `${qualified.header}\n${line}`, standards: standardsOf(row[qualified.index]) });
        qualified = null;
      } else if (!TABLE_CONTINUATION.test(line)) {
        const firmwareModel = MODEL_FIRMWARE_NOTE.exec(line)?.[1].toUpperCase();
        if (!firmwareModel || !qualified.models.includes(firmwareModel)) qualified = null;
      }
    }
  }
  return evidence;
}

/** Choose a row with an explicit model-to-interface association. A model name
 * in a heading or an unlabeled sequence of standards supplies no association. */
export function serialInterfaceEvidence(
  text: string,
  model: ModelNumber,
  tableModels: readonly string[] = [],
): SerialInterfaceEvidence[] {
  const modelLabel = escapeRegex(model.label);
  const modelRow = new RegExp(`^${modelLabel}\\s*:\\s*${INTERFACE_LABEL}\\s*:?\\s+(${RS})$`, "i");
  const namedCell = new RegExp(`^(${RS})\\s*\\(${modelLabel}\\)$`, "i");
  const explicitList = new RegExp(`^${INTERFACE_LABEL}\\s*:\\s*(.+)$`, "i");
  const modelCell = new RegExp(`^${RS}\\s*\\([A-Z0-9-]+\\)$`, "i");
  if (tableModels.length > 0 && (tableModels.length !== 1 || tableModels[0] !== model.key)) return [];
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const explicit = lines.flatMap((quote) => {
    const row = modelRow.exec(quote);
    if (row) return [{ quote, standards: standardsOf(row[1]) }];
    const list = explicitList.exec(quote);
    if (!list) return [];
    const cells = list[1].split(/,\s*(?=RS)/i);
    // Each cell names its own model, so the order conveys no applicability.
    if (!cells.every((cell) => modelCell.test(cell))) return [];
    return cells.flatMap((cell) => {
      const match = namedCell.exec(cell);
      // Keep the verbatim model cell so the citation cannot reintroduce a sibling's claim.
      return match ? [{ quote: cell, standards: standardsOf(match[1]) }] : [];
    });
  });
  return tableModels.length ? explicit : [...explicit, ...oldTechnicalTableEvidence(lines, model)];
}

type SerialSource = Parameters<typeof citationSourceKey>[0] & {
  content: string;
  tableModels?: readonly string[];
  serialInterfaceProofs?: readonly ModelSerialInterfaceProof[];
};

/** The lookup already narrowed these pages to exact model evidence. Reuse the
 * same document-and-page numbering as the prompt and source chips. */
export function siblingSerialInterfaceAnswer(question: string, chunks: readonly SerialSource[]): string | null {
  const models = siblingSerialInterfaceQuestion(question);
  if (!models) return null;
  const pages = [...new Set(chunks.map(citationSourceKey))];
  const lines = models.map((model) => {
    for (const chunk of chunks) {
      if (!chunk.tableModels?.includes(model.key)) continue;
      // Merged page text may name standards excluded by the per-model lookup.
      const evidence = chunk.serialInterfaceProofs
        ? chunk.serialInterfaceProofs.find(({ modelKey }) => modelKey === model.key)
        : serialInterfaceEvidence(chunk.content, model, chunk.tableModels)[0];
      if (evidence) return `**${model.label}** uses ${evidence.standards.join(" / ")} [${pages.indexOf(citationSourceKey(chunk)) + 1}].`;
    }
    return `The selected pages don’t verify the interface for **${model.label}**.`;
  });
  return chunks.length ? lines.join("\n\n") : null;
}
