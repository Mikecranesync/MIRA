import { isUuid } from "@/capabilities/bench-components/validate";
import { LABEL_FIELD_MAX } from "./types";

export const JOB_NOTE_HEADER = "Saved job notes from the job sheet";
export const JOB_NOTE_TRACE_REASON = "job_record_readback";

type NoteTarget = { kind: "machine" | "jobId" | "jobTitle"; name: string };
type NoteQuestion = { mine: boolean; target: NoteTarget | null; unfinishedOnly: boolean };

function canonical(text: string): string {
  return text.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

/** Accept one complete note-readback question, with an optional exact job target. */
export function parseJobNoteQuestion(message: string): NoteQuestion | null {
  const text = canonical(message).replace(/\s*\?$/, "");
  const question = /^(what did i (?:note|write down|record)|show(?: me)? (?:my|the|saved) notes|what (?:are|were) (?:my|the|saved) notes)(?: (?:on|for|from) (.+))?$/.exec(text);
  if (!question) return null;
  const mine = /\b(?:i|my)\b/.test(question[1]!);
  if (!question[2]) return { mine, target: null, unfinishedOnly: false };
  const subject = /^(?:the )?(?:(open|current) )?(.+)$/.exec(question[2]);
  if (!subject) return null;
  const [, scope, label] = subject;
  const unfinishedOnly = scope === "open" || scope === "current";
  let target: NoteTarget | null = null;
  let quoted = false;
  if (label === "job") {
    return { mine, target, unfinishedOnly };
  } else if (label.startsWith("job named ")) {
    const name = label.slice("job named ".length);
    const delimited = /^"(.+)"$/.exec(name);
    if (name.includes('"') && !delimited) return null;
    quoted = delimited !== null;
    target = { kind: "jobTitle", name: delimited?.[1] ?? name };
  } else if (label.startsWith("job for ")) {
    target = { kind: "machine", name: label.slice("job for ".length) };
  } else if (label.startsWith("job ")) {
    const name = label.slice("job ".length);
    const id = name.replace(/^id /, "");
    if (name.startsWith("id ") && !isUuid(id)) return null;
    target = isUuid(id) ? { kind: "jobId", name: id } : { kind: "jobTitle", name };
  } else if (label.endsWith(" job")) {
    target = { kind: "machine", name: label.slice(0, -" job".length) };
  } else {
    return null;
  }
  if (target.name.length > LABEL_FIELD_MAX || (!quoted &&
      (!/^[\p{L}\p{N}_. ()-]+$/u.test(target.name) ||
       /\b(?:and|or|what|how|why|should|can|may|then|also)\b/.test(target.name)))) return null;
  return { mine, target, unfinishedOnly };
}

/** An equipment code is an exact token at the start of the confirmed asset's label. */
export function jobNoteTargetMatches(target: NoteTarget | null, machine: { entityId: string; name: string; unsPath: string }, job?: { id: string; title: string }): boolean {
  if (target === null) return true;
  if (target.kind === "jobId") return job !== undefined && canonical(job.id) === target.name;
  if (target.kind === "jobTitle") return job !== undefined && canonical(job.title) === target.name;
  const code = machine.name.match(/^[a-z]+-\d+(?=\s|$)/i)?.[0];
  return [machine.entityId, machine.name, machine.unsPath, machine.unsPath.split(".").at(-1), code]
    .some((label) => label && canonical(label) === target.name);
}

/** Stored readbacks remain visible in chat, but prior note text is response-only. */
export function withoutJobNoteAnswers<T extends { role: string; content: string }>(history: readonly T[]): T[] {
  return history.map((turn) => turn.role === "assistant" && turn.content.trimStart().startsWith(JOB_NOTE_HEADER)
    ? { ...turn, content: "[Saved job notes were shown directly from the job sheet.]" }
    : turn);
}

/** Render stored text as text even when the Markdown renderer sees special characters. */
export function jobNoteLiteral(text: string): string {
  return text.replace(/[\\`*_[\]<>#|~&!+=-]/g, "\\$&")
    // A channel label at the start of a quoted line must not become a list marker.
    .replace(/^([ \t]*\d{1,9})([.)])(?=[ \t]|$)/gm, "$1\\$2")
    // Markdown decodes these as text after it has decided whether a line starts a code block.
    .replace(/^[ \t]+/gm, (indent) => indent.replace(/[ \t]/g, (char) => `&#${char.charCodeAt(0)};`))
    .replace(/\r\n?|\n/g, "\n> ");
}
