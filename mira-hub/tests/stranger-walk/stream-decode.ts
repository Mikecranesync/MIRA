/**
 * Chat stream text as the Hub sent it (#4460). The event stream carries no charset, so
 * Playwright's `res.text()` read it as Windows-1252 (⚠ → "âš "). Capture decodes the bytes as
 * UTF-8; recordings made before that fix are repaired byte-for-byte (stream-decode.test.ts).
 */

import { readNotebookStream } from "@/components/equipment/notebook-chat-utils";

/** Replay captured bytes without normalizing the event boundaries the Hub received. */
export function readCapturedHubStream(sse: string) {
  const bytes = new TextEncoder().encode(sse);
  const reader = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  }).getReader();
  return readNotebookStream(reader, () => {});
}

export function decodeChatBody(bytes: Uint8Array): string {
  return repairIfMisdecoded(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8"));
}

/**
 * #5988: over CDP to Android Chrome (CV_TARGET=tablet) Playwright's `res.body()` itself hands back
 * the stream already read as Windows-1252, so ⛔ arrives as "â›”". Repair it only when the text is a
 * byte-wise mis-decode whose bytes are valid UTF-8; a correctly decoded stream (any character above
 * U+00FF, or a repair that would produce U+FFFD) is returned unchanged.
 */
export function repairIfMisdecoded(text: string): string {
  let repaired: string;
  try {
    repaired = repairMisdecodedStream(text);
  } catch {
    return text;
  }
  return repaired.includes("\uFFFD") && !text.includes("\uFFFD") ? text : repaired;
}

// Windows-1252 code points for bytes 0x80-0x9F; any other char < 0x100 is its own byte.
const CP1252 = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008DŽ\u008F\u0090‘’“”•–—˜™š›œ\u009DžŸ";

export function repairMisdecodedStream(misdecoded: string): string {
  const bytes = [...misdecoded].map((ch) => {
    const i = CP1252.indexOf(ch);
    if (i >= 0) return 0x80 + i;
    const c = ch.codePointAt(0)!;
    if (c > 0xff) throw new Error(`not a byte-wise mis-decode: U+${c.toString(16)}`);
    return c;
  });
  return Buffer.from(bytes).toString("utf8");
}

const ANSWER_TRAILERS = new Set(["identity_proposal", "manual_search_status", "followups", "component"]);

/** Require the Hub's single-data-line SSE frames, one answer status, and delimited [DONE]. */
export function closedAnswerFrames(sse: string | null, status: string, allowAnswerTrailers = false): Record<string, unknown>[] | null {
  const events = (sse ?? "").split(/\r?\n\r?\n/);
  if (events.pop() !== "" || events.pop() !== "data: [DONE]") return null;
  const frames: Record<string, unknown>[] = [];
  for (const event of events) {
    if (!event.startsWith("data: ") || /[\r\n]/.test(event)) return null;
    let frame: Record<string, unknown> | null;
    try { frame = JSON.parse(event.slice(6)); } catch { return null; }
    if (!frame || typeof frame.kind !== "string") return null;
    frames.push(frame);
  }
  const statusIndex = frames.findIndex((frame) => frame.kind === "status");
  if (statusIndex < 0 || frames[statusIndex].status !== status) return null;
  const trailers = frames.slice(statusIndex + 1);
  if (status === "insufficient_evidence" || allowAnswerTrailers) {
    return trailers.every((frame) => ANSWER_TRAILERS.has(String(frame.kind))) ? frames : null;
  }
  return trailers.length === 0 ? frames : null;
}

/** One trace identifies the stream and any trace headers forwarded by the progress wrapper. */
export function closedTraceId(frames: readonly Record<string, unknown>[]): string | null {
  const traces = frames.filter((frame) => frame.kind === "trace");
  const trace = traces[0]?.traceId;
  if (traces.length !== 1 || typeof trace !== "string" || !/^[a-f0-9]{32}$/.test(trace)) return null;
  const conflictingHeader = frames.some((frame) =>
    frame.kind === "headers" && frame.headers !== null && typeof frame.headers === "object" &&
    Object.entries(frame.headers).some(([name, value]) => name.toLowerCase() === "x-mira-trace-id" && value !== trace),
  );
  return conflictingHeader ? null : trace;
}
