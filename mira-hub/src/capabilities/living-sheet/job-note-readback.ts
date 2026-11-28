export const JOB_NOTE_HEADER = "Saved job notes from the job sheet";
export const JOB_NOTE_TRACE_REASON = "job_record_readback";

type NoteTarget = { kind: "machine" | "job"; name: string };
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
  const subject = /^(?:the )?(?:(open|current) )?(?:(.+) job|job(?: (.+))?)$/.exec(question[2]);
  if (!subject) return null;
  const [,, beforeJob, afterJob] = subject;
  const target: NoteTarget | null = beforeJob ? { kind: "machine", name: beforeJob } :
    afterJob?.startsWith("for ") ? { kind: "machine", name: afterJob.slice(4) } :
    afterJob ? { kind: "job", name: afterJob.replace(/^named /, "") } : null;
  if (target && (target.name.length > 120 || !/^[\p{L}\p{N}_. -]+$/u.test(target.name) ||
      /\b(?:and|or|what|how|why|should|can|may|then|also)\b/.test(target.name))) return null;
  return { mine, target, unfinishedOnly: subject[1] === "open" };
}

/** An equipment code is an exact token at the start of the confirmed asset's label. */
export function jobNoteTargetMatches(target: NoteTarget | null, machine: { entityId: string; name: string; unsPath: string }, job?: { id: string; title: string }): boolean {
  if (target === null) return true;
  if (target.kind === "job") return !!job && [job.id, job.title].some((label) => canonical(label) === target.name);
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
  return text.replace(/[\\`*_[\]<>#|~]/g, "\\$&").replace(/\n/g, "\n> ");
}
