/**
 * STRM-2 (abort path) + CMPS-1 (IME guard / auto-grow) pure helpers.
 * Run: npx vitest run src/components/equipment/notebook-chat-utils.test.ts
 */
import { describe, expect, it, vi } from "vitest";
import {
  answerContentFor,
  buildChatBody,
  historyFromTurns,
  isAbortError,
  isEnterToSend,
  nextComposerHeight,
  persistedTurns,
  postNotebookChat,
  readNotebookStream,
  retainedSafetyStreamFailure,
  restoreComposer,
  stoppedTurn,
  stoppedTurnFromAbort,
  turnFromIncompleteStream,
} from "./notebook-chat-utils";

import { visualObservationCaption } from "./notebook-chat-utils";
import { ENERGIZED_ELECTRICAL_HAZARD } from "@/lib/safety-classifier";

const enc = new TextEncoder();
const frame = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;

function streamOf(chunks: string[], opts: { abortAfter?: number } = {}) {
  let i = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      if (opts.abortAfter != null && i === opts.abortAfter) {
        // A fetch() body reader rejects with an AbortError once the signal fires.
        ctrl.error(new DOMException("The operation was aborted.", "AbortError"));
        return;
      }
      if (i >= chunks.length) {
        ctrl.close();
        return;
      }
      ctrl.enqueue(enc.encode(chunks[i++]));
    },
  });
  return stream.getReader();
}

describe("readNotebookStream", () => {
  it("ignores transport headers after the answer body starts", async () => {
    const onAttempt = vi.fn();
    const out = await readNotebookStream(streamOf([
      frame({ kind: "content", content: "Partial answer" }),
      frame({ kind: "headers", headers: { "X-Safety-Stop": "arc flash", "X-Mira-Turn-Attempt": "late" } }),
    ]), () => {}, null, { onAttempt });
    expect(out.content).toBe("Partial answer");
    expect(out.safetyNotice).toBeNull();
    expect(onAttempt).not.toHaveBeenCalled();
  });

  it("accumulates content frame by frame and returns the final turn", async () => {
    const chunks = [
      frame({ kind: "content", content: "F004 " }),
      frame({ kind: "content", content: "is undervoltage. [1]" }),
      frame({
        kind: "sources",
        citations: [{ citationId: "1", docId: "d", sourceTitle: "M", page: 1, fileId: null, quote: null }],
        sourceSnapshot: ["d"],
      }),
      frame({ kind: "evidence", basis: "oem_documentation" }),
      frame({ kind: "status", status: "answered" }),
      frame({ kind: "followups", suggestions: ["Next?"] }),
      "data: [DONE]\n\n",
    ];
    const seen: string[] = [];
    const out = await readNotebookStream(streamOf(chunks), (c) => seen.push(c));
    expect(seen).toEqual(["F004 ", "F004 is undervoltage. [1]"]);
    expect(out.content).toBe("F004 is undervoltage. [1]");
    expect(out.status).toBe("answered");
    expect(out.statusMessage).toBeNull();
    expect(out.basis).toBe("oem_documentation");
    expect(out.citations).toHaveLength(1);
    expect(out.followups).toEqual(["Next?"]);
  });

  it("handles a frame split across two chunks", async () => {
    const whole = frame({ kind: "content", content: "hello" });
    const out = await readNotebookStream(streamOf([whole.slice(0, 9), whole.slice(9)]), () => {});
    expect(out.content).toBe("hello");
  });

  it("abort mid-stream rejects with AbortError carrying the partial text (STRM-2)", async () => {
    const chunks = [
      frame({ kind: "content", content: "The F004 " }),
      frame({ kind: "content", content: "fault is" }),
      frame({ kind: "content", content: " never reached" }),
    ];
    const seen: string[] = [];
    const p = readNotebookStream(streamOf(chunks, { abortAfter: 2 }), (c) => seen.push(c));
    await expect(p).rejects.toMatchObject({ name: "AbortError", partial: "The F004 fault is" });
    expect(seen).toEqual(["The F004 ", "The F004 fault is"]);
  });
});

/**
 * ADR-0038 rule 6 — `status` is the only terminal marker a client may trust.
 * `[DONE]` is not one, and stream closure is not one. A reader that assumes
 * "answered" turns every truncation into a fabricated, cited completion.
 *
 * These five cases are the rule's contract. Cases 3-5 all FAILED before the
 * fix: the reader seeded `status: "answered"` and returned it on EOF.
 */
describe("readNotebookStream — terminal status (ADR-0038 rule 6)", () => {
  const answered = [
    frame({ kind: "content", content: "F004 is undervoltage. [1]" }),
    frame({
      kind: "sources",
      citations: [{ citationId: "1", docId: "d", sourceTitle: "M", page: 1, fileId: null, quote: null }],
      sourceSnapshot: ["d"],
    }),
    frame({ kind: "evidence", basis: "oem_documentation" }),
  ];

  it("1. a normal answered stream reports sawStatus and keeps its citations", async () => {
    const out = await readNotebookStream(
      streamOf([...answered, frame({ kind: "status", status: "answered" }), "data: [DONE]\n\n"]),
      () => {},
    );
    expect(out.sawStatus).toBe(true);
    expect(out.status).toBe("answered");
    expect(out.citations).toHaveLength(1);
  });

  it("2. an explicit non-answered terminal status is reported as sent, not overwritten", async () => {
    for (const status of ["insufficient_evidence", "error"] as const) {
      const out = await readNotebookStream(
        streamOf([frame({ kind: "status", status }), "data: [DONE]\n\n"]),
        () => {},
      );
      expect(out.sawStatus).toBe(true);
      expect(out.status).toBe(status);
    }
  });

  it("3. [DONE] without a status frame is NOT a completion", async () => {
    const out = await readNotebookStream(streamOf([...answered, "data: [DONE]\n\n"]), () => {});
    expect(out.sawStatus).toBe(false);
    expect(out.status).not.toBe("answered");
    // The partial text survives — it streamed, the technician saw it.
    expect(out.content).toBe("F004 is undervoltage. [1]");
  });

  it("4. EOF/disconnect without a status frame is NOT a completion", async () => {
    // No [DONE] either: the body just closes, which is exactly what an aborted
    // fetch looks like in the Android WebView and what a proxy cut looks like
    // everywhere. The read loop ends with done:true and does NOT throw.
    const out = await readNotebookStream(streamOf(answered), () => {});
    expect(out.sawStatus).toBe(false);
    expect(out.status).not.toBe("answered");
  });

  it("5. citations received before a truncation never make the turn look completed", async () => {
    // The exact fabricated-citation case: `sources` and `evidence` both landed,
    // so the reader holds a citation and a basis, and then the stream dies.
    const out = await readNotebookStream(streamOf(answered), () => {});
    expect(out.sawStatus).toBe(false);
    // The reader still REPORTS what it received (it is a parser, not a policy
    // layer) — but it must not claim the turn completed. The consumer drops
    // them; `sawStatus:false` is the signal that it must.
    expect(out.status).not.toBe("answered");
  });

  it("a safety frame before a truncation is still reported (safety is not suppressed)", async () => {
    const out = await readNotebookStream(
      streamOf([frame({ kind: "content", content: "Do not" }), frame({ kind: "safety", trigger: "loto" })]),
      () => {},
    );
    expect(out.sawStatus).toBe(false);
    expect(out.safetyNotice).toMatchObject({ kind: "safety_notice", trigger: "loto" });
  });
});

describe("stoppedTurn", () => {
  it("keeps the partial text and is NOT an answered turn — no citations, basis, or follow-ups", () => {
    const t = stoppedTurn(
      {
        id: "a1",
        role: "assistant" as const,
        content: "",
        citations: [{ citationId: "1" }],
        basis: "oem_documentation",
        followups: ["x"],
      },
      "The F004 fault is",
    );
    expect(t).toMatchObject({
      id: "a1",
      content: "The F004 fault is",
      status: "error",
      stopped: true,
      citations: [],
      basis: null,
      followups: [],
    });
  });
});

describe("stoppedTurn — stopped vs truncated (ADR-0038 rule 6)", () => {
  const base = { id: "a1", role: "assistant" as const, content: "" };

  it("defaults to a technician Stop, which is not a truncation", () => {
    const t = stoppedTurn(base, "partial");
    expect(t.stopped).toBe(true);
    expect(t.truncated).toBe(false);
  });

  it("a truncation is marked distinctly so it is not blamed on the technician", () => {
    const t = stoppedTurn(base, "partial", "truncated");
    expect(t.stopped).toBe(true);
    expect(t.truncated).toBe(true);
    // Still a non-answer: same evidence-stripping as a Stop.
    expect(t).toMatchObject({ status: "error", citations: [], basis: null, followups: [] });
  });

  it("both are excluded from the history the model sees", () => {
    const turns = [
      { role: "user" as const, content: "q1" },
      { ...stoppedTurn(base, "cut off", "truncated"), role: "assistant" as const },
      { ...stoppedTurn(base, "stopped short"), role: "assistant" as const },
      { role: "user" as const, content: "q2" },
    ];
    expect(historyFromTurns(turns)).toEqual([
      { role: "user", content: "q1" },
      { role: "user", content: "q2" },
    ]);
  });
});

describe("isAbortError", () => {
  it("recognises DOMException AbortError and rejects other errors", () => {
    expect(isAbortError(new DOMException("x", "AbortError"))).toBe(true);
    expect(isAbortError(new Error("boom"))).toBe(false);
    expect(isAbortError(null)).toBe(false);
  });
});

describe("isEnterToSend (CMPS-1 IME guard)", () => {
  it("Enter sends; Shift+Enter does not", () => {
    expect(isEnterToSend({ key: "Enter", shiftKey: false })).toBe(true);
    expect(isEnterToSend({ key: "Enter", shiftKey: true })).toBe(false);
    expect(isEnterToSend({ key: "a", shiftKey: false })).toBe(false);
  });
  it("Enter during an IME composition never sends", () => {
    expect(isEnterToSend({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: true } })).toBe(false);
    expect(isEnterToSend({ key: "Enter", shiftKey: false, keyCode: 229 })).toBe(false);
    expect(isEnterToSend({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: false } })).toBe(true);
  });
});

describe("nextComposerHeight (CMPS-1 auto-grow fallback)", () => {
  it("grows to scrollHeight and caps at the max", () => {
    expect(nextComposerHeight(40, 160)).toBe(40);
    expect(nextComposerHeight(400, 160)).toBe(160);
    expect(nextComposerHeight(-1, 160)).toBe(0);
  });
});

describe("historyFromTurns (stopped turns never reach the model)", () => {
  const turns = [
    { role: "user" as const, content: "What does F004 mean?" },
    { role: "assistant" as const, content: "F004 is undervoltage. [1]", status: "answered" as const },
    { role: "user" as const, content: "And F005?" },
    // Stop pressed mid-stream: partial text, status error, stopped flag (live or rehydrated).
    { role: "assistant" as const, content: "F005 is over", status: "error" as const, stopped: true },
    { role: "user" as const, content: "" }, // no content → never sent
  ];
  it("excludes the stopped partial and empty turns, keeps completed turns", () => {
    const h = historyFromTurns(turns);
    expect(h).toEqual([
      { role: "user", content: "What does F004 mean?" },
      { role: "assistant", content: "F004 is undervoltage. [1]" },
      { role: "user", content: "And F005?" },
    ]);
    expect(JSON.stringify(h)).not.toContain("F005 is over");
  });
  it("caps at the last 12 turns (CONV-3 client half)", () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ role: "user" as const, content: `q${i}` }));
    expect(historyFromTurns(many)).toHaveLength(12);
    expect(historyFromTurns(many)[0].content).toBe("q8");
  });
  it("buildChatBody carries one client request id with the retry-stable body", () => {
    const clientRequestId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    expect(buildChatBody("q", ["d1"], turns, clientRequestId)).toEqual({
      message: "q",
      sourceDocIds: ["d1"],
      history: historyFromTurns(turns),
      clientRequestId,
    });
  });
  it("excludes a safety hard-stop turn even when it has content and stopped is falsy (FLEET-003)", () => {
    const withSafety = [
      { role: "user" as const, content: "Is the panel live?" },
      {
        role: "assistant" as const,
        content: "I can't help with that — this involves LOTO/arc-flash risk. Contact a qualified electrician.",
        status: "answered" as const,
        safetyNotice: { kind: "safety_notice" as const, trigger: "arc flash" },
      },
      { role: "user" as const, content: "Ok, what about F004 then?" },
      { role: "assistant" as const, content: "F004 is undervoltage. [1]", status: "answered" as const },
    ];
    const h = historyFromTurns(withSafety);
    expect(h).toEqual([
      { role: "user", content: "Is the panel live?" },
      { role: "user", content: "Ok, what about F004 then?" },
      { role: "assistant", content: "F004 is undervoltage. [1]" },
    ]);
    // The SAFETY_STOP prose never reaches the model on a later turn.
    expect(JSON.stringify(h)).not.toContain("LOTO");
    expect(JSON.stringify(h)).not.toContain("arc-flash");
  });
});

describe("CMPS-2 — failure keeps the question, Retry re-posts the identical body", () => {
  const body = buildChatBody("What does F004 mean?", ["d1"], [
    { role: "user" as const, content: "earlier" },
    { role: "assistant" as const, content: "earlier answer", status: "answered" as const },
  ]);

  it("a 502 rejects (no fabricated answer) and the composer keeps the text", async () => {
    const fetchImpl = vi.fn(async () => new Response("bad gateway", { status: 502 }));
    await expect(
      postNotebookChat("/chat", body, new AbortController().signal, () => {}, fetchImpl as unknown as typeof fetch),
    ).rejects.toThrow("http_502");
    // The composer rule: an emptied composer gets the question back…
    expect(restoreComposer("", body.message)).toBe("What does F004 mean?");
    // …but a new draft the technician already started is never clobbered.
    expect(restoreComposer("new draft", body.message)).toBe("new draft");
  });

  it("carries an authoritative safety response header when the body is unavailable", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(null, { status: 200, headers: { "X-Safety-Stop": "exposed-conductor" } }),
    );
    const updates: Array<{ content: string; safetyNotice: unknown }> = [];
    await expect(
      postNotebookChat(
        "/chat",
        body,
        new AbortController().signal,
        (content, _citations, safetyNotice) => updates.push({ content, safetyNotice }),
        fetchImpl as unknown as typeof fetch,
      ),
    ).rejects.toMatchObject({
      safetyNotice: { kind: "safety_notice", trigger: "exposed-conductor" },
    });
    expect(updates[0]).toEqual({
      content: "",
      safetyNotice: { kind: "safety_notice", trigger: "exposed-conductor" },
    });
  });

  it("retry posts a JSON-identical body to the same URL", async () => {
    const calls: string[] = [];
    let n = 0;
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      calls.push(init.body as string);
      n += 1;
      if (n === 1) return new Response("bad gateway", { status: 502 });
      return new Response(`data: ${JSON.stringify({ kind: "content", content: "ok" })}\n\ndata: [DONE]\n\n`, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    });
    const sig = new AbortController().signal;
    await expect(postNotebookChat("/chat", body, sig, () => {}, fetchImpl as unknown as typeof fetch)).rejects.toThrow("http_502");
    const out = await postNotebookChat("/chat", body, sig, () => {}, fetchImpl as unknown as typeof fetch);
    expect(out.content).toBe("ok");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toBe(calls[0]);
    expect(JSON.parse(calls[1])).toEqual({
      message: "What does F004 mean?",
      sourceDocIds: ["d1"],
      clientRequestId: body.clientRequestId,
      history: [
        { role: "user", content: "earlier" },
        { role: "assistant", content: "earlier answer" },
      ],
    });
    expect(fetchImpl.mock.calls[0][0]).toBe(fetchImpl.mock.calls[1][0]);
  });
});

describe("persistedTurns — reload applies the STOPPED-TURN CONTRACT", () => {
  const cite = { citationId: "1", docId: "d", sourceTitle: "M", page: 1, fileId: null, quote: null };

  it("error + partial text ⇒ stopped: partial shown, no citations, no basis, out of history", () => {
    const [q, a] = persistedTurns([
      { id: "t1", question: "And F005?", answerStatus: "error", answerText: "F005 is over", evidence: [cite], basis: "oem_documentation" },
    ]);
    expect(q).toEqual({ id: "t1-q", role: "user", content: "And F005?" });
    expect(a).toEqual({ id: "t1-a", role: "assistant", content: "F005 is over", status: "error", citations: [], basis: null, stopped: true });
    // Same exclusion rule as the live path:
    expect(historyFromTurns([q, a])).toEqual([{ role: "user", content: "And F005?" }]);
  });

  it("error + null text ⇒ the existing error copy, unchanged, not stopped", () => {
    const [, a] = persistedTurns([
      { id: "t2", question: "q", answerStatus: "error", answerText: null, evidence: [], basis: null },
    ]);
    expect(a).toEqual({
      id: "t2-a",
      role: "assistant",
      content: "I couldn't find that in the selected sources.",
      status: "error",
      citations: [],
      basis: null,
    });
    expect(a).not.toHaveProperty("stopped");
  });

  it("a failed or stopped answer whose row keeps the question's photo shows no Visual observation card (#4289 F4)", () => {
    const photo = { kind: "visual_observation", fileId: "f9", capturedAt: "2026-10-05T20:00:00.000Z", provenance: "phone_photo" };
    const [, failed] = persistedTurns([{ id: "t3", question: "q", answerStatus: "error", answerText: null, evidence: [photo], basis: null }]);
    expect(failed).not.toHaveProperty("visualEvidence");
    const [, stopped] = persistedTurns([{ id: "t4", question: "q", answerStatus: "error", answerText: "The plate ", evidence: [photo], basis: null }]);
    expect(stopped).not.toHaveProperty("visualEvidence");
    // Control: an answered row still shows its card.
    const [, answered] = persistedTurns([{ id: "t5", question: "q", answerStatus: "answered", answerText: "A TP700.", evidence: [photo], basis: null }]);
    expect(answered).toHaveProperty("visualEvidence");
  });

  it("answered and insufficient_evidence rows map exactly as before (basis + evidence survive)", () => {
    const rows = persistedTurns([
      { id: "t3", question: "q", answerStatus: "answered", answerText: "A. [1]", evidence: [cite], basis: "oem_documentation" },
      { id: "t4", question: "q2", answerStatus: "insufficient_evidence", answerText: null, evidence: [] },
    ]);
    expect(rows[1]).toEqual({ id: "t3-a", role: "assistant", content: "A. [1]", status: "answered", citations: [cite], basis: "oem_documentation" });
    expect(rows[3]).toEqual({
      id: "t4-a",
      role: "assistant",
      content: "I couldn't find that in the selected sources.",
      status: "insufficient_evidence",
      citations: [],
      basis: null,
    });
  });
});

// ── Sensor S4 (D5): machine evidence rides in evidence[] / the evidence frame ──
import {
  MACHINE_HISTORY_UNAVAILABLE_CAPTION,
  MACHINE_NO_CHANGES_CAPTION,
  machineReplayCaption,
  PersistedTurn,
  recordedObservationsPhrase,
  splitEvidence,
} from "./notebook-chat-utils";

const machine = {
  kind: "machine_evidence" as const,
  assetId: "a1",
  anchorAt: "2026-08-27T23:16:31.000Z",
  pre: 5,
  post: 2,
  rowCount: 7,
  freshness: "stale" as const,
};

describe("persistedTurns tolerates non-document evidence entries (D5)", () => {
  const cite = { citationId: "1", docId: "d", sourceTitle: "M", page: 1, fileId: null, quote: null };

  it("splits the machine entry out of citations and keeps it on the turn", () => {
    const [, a] = persistedTurns([
      { id: "t9", question: "what happened?", answerStatus: "answered", answerText: "A. [1]", evidence: [cite, machine], basis: "machine_history" },
    ]);
    expect(a.citations).toEqual([cite]);
    expect(a.machineEvidence).toEqual([machine]);
    expect(a.basis).toBe("machine_history");
  });

  it("a turn without machine evidence is byte-identical to before (no machineEvidence key)", () => {
    const [, a] = persistedTurns([
      { id: "t10", question: "q", answerStatus: "answered", answerText: "A. [1]", evidence: [cite], basis: "oem_documentation" },
    ]);
    expect(a).toEqual({ id: "t10-a", role: "assistant", content: "A. [1]", status: "answered", citations: [cite], basis: "oem_documentation" });
  });

  it("a stopped turn drops machine evidence along with citations and basis", () => {
    const [, a] = persistedTurns([
      { id: "t11", question: "q", answerStatus: "error", answerText: "partial", evidence: [cite, machine], basis: "machine_history" },
    ]);
    expect(a).toEqual({ id: "t11-a", role: "assistant", content: "partial", status: "error", citations: [], basis: null, stopped: true });
  });

  it("splitEvidence drops junk that is neither a citation nor machine evidence", () => {
    expect(splitEvidence([cite, machine, null, "junk", { kind: "machine_evidence" }, { noDocId: true }])).toEqual({
      citations: [cite],
      machineEvidence: [machine],
      visualEvidence: [],
      safetyNotice: null,
      safetyStop: null,
    });
  });
});

// ── S5 D3: the persisted Visual observation card ────────────────────────────
const visual = {
  kind: "visual_observation" as const,
  fileId: "f0000000-0000-4000-8000-000000000001",
  capturedAt: "2026-08-27T23:14:21.000Z",
  provenance: "phone_photo" as const,
};

describe("persistedTurns / splitEvidence with a visual observation (S5 D3)", () => {
  const cite = { citationId: "1", docId: "d", sourceTitle: "M", page: 1, fileId: null, quote: null };

  it("splits the visual entry out of citations and keeps it on the turn, next to the machine entry", () => {
    const [, a] = persistedTurns([
      { id: "t12", question: "what is this LED?", answerStatus: "answered", answerText: "A. [1]", evidence: [cite, machine, visual], basis: "oem_documentation" },
    ]);
    expect(a.citations).toEqual([cite]);
    expect(a.machineEvidence).toEqual([machine]);
    expect(a.visualEvidence).toEqual([visual]);
    // the photo never moves the basis
    expect(a.basis).toBe("oem_documentation");
  });

  it("a turn without a photo carries no visualEvidence key (byte-identical to before)", () => {
    const [, a] = persistedTurns([
      { id: "t13", question: "q", answerStatus: "answered", answerText: "A.", evidence: [cite], basis: "oem_documentation" },
    ]);
    expect(a).not.toHaveProperty("visualEvidence");
  });

  it("a verified-photo abstention names the photo and keeps the card after reload", () => {
    const [, a] = persistedTurns([
      {
        id: "t13-photo",
        question: "what am I looking at?",
        answerStatus: "insufficient_evidence",
        answerText: "I saw your photo, but I couldn't find anything about it in the selected sources.",
        evidence: [visual],
        basis: null,
      },
    ]);
    expect(a.content).toBe("I saw your photo, but I couldn't find anything about it in the selected sources.");
    expect(a.visualEvidence).toEqual([visual]);
  });

  it("a stopped turn drops the photo along with citations and basis", () => {
    const [, a] = persistedTurns([
      { id: "t14", question: "q", answerStatus: "error", answerText: "partial", evidence: [cite, visual], basis: "oem_documentation" },
    ]);
    expect(a).toEqual({ id: "t14-a", role: "assistant", content: "partial", status: "error", citations: [], basis: null, stopped: true });
  });

  it("a malformed visual entry (no fileId / no capturedAt) is dropped, never a dead card", () => {
    expect(splitEvidence([{ kind: "visual_observation" }, { kind: "visual_observation", fileId: "f" }])).toEqual({
      citations: [],
      machineEvidence: [],
      visualEvidence: [],
      safetyNotice: null,
      safetyStop: null,
    });
  });

  it("readNotebookStream picks the visual entry off the evidence frame; absent → null", async () => {
    const withPhoto = await readNotebookStream(
      streamOf([
        frame({ kind: "content", content: "A." }),
        frame({ kind: "sources", citations: [], sourceSnapshot: [] }),
        frame({ kind: "evidence", basis: "oem_documentation", label: "x", visualEvidence: visual }),
        frame({ kind: "status", status: "answered" }),
        "data: [DONE]\n\n",
      ]),
      () => {},
    );
    expect(withPhoto.visualEvidence).toEqual(visual);
    expect(withPhoto.machineEvidence).toBeNull();
    const without = await readNotebookStream(
      streamOf([frame({ kind: "evidence", basis: "oem_documentation", label: "x" }), frame({ kind: "status", status: "answered" }), "data: [DONE]\n\n"]),
      () => {},
    );
    expect(without.visualEvidence).toBeNull();
  });

  it("the live Gate G projection names a verified photo instead of discarding the status context", async () => {
    const out = await readNotebookStream(
      streamOf([
        frame({ kind: "sources", citations: [], sourceSnapshot: ["d"] }),
        frame({ kind: "evidence", visualEvidence: visual }),
        frame({
          kind: "status",
          status: "insufficient_evidence",
          message: "I saw your photo, but I couldn't find anything about it in the selected sources.",
        }),
        "data: [DONE]\n\n",
      ]),
      () => {},
    );
    expect(out.visualEvidence).toEqual(visual);
    expect(out.statusMessage).toBe("I saw your photo, but I couldn't find anything about it in the selected sources.");
    expect(answerContentFor(out.content, out.status, out.statusMessage, out.visualEvidence)).toBe(
      "I saw your photo, but I couldn't find anything about it in the selected sources.",
    );
  });

  it("visualObservationCaption is the contract string", () => {
    expect(visualObservationCaption(visual, () => "02:14:21")).toBe("Visual observation · Photo captured · 02:14:21");
  });
});

describe("readNotebookStream picks the machine entry off the evidence frame", () => {
  it("machineEvidence is exposed alongside basis; absent → null", async () => {
    const withMachine = await readNotebookStream(
      streamOf([
        frame({ kind: "content", content: "A." }),
        frame({ kind: "sources", citations: [], sourceSnapshot: [] }),
        frame({ kind: "evidence", basis: "machine_history", label: "x", machineEvidence: machine }),
        frame({ kind: "status", status: "answered" }),
        "data: [DONE]\n\n",
      ]),
      () => {},
    );
    expect(withMachine.basis).toBe("machine_history");
    expect(withMachine.machineEvidence).toEqual(machine);

    const without = await readNotebookStream(
      streamOf([frame({ kind: "evidence", basis: "oem_documentation", label: "x" }), frame({ kind: "status", status: "answered" }), "data: [DONE]\n\n"]),
      () => {},
    );
    expect(without.machineEvidence).toBeNull();
  });
});

// ── #3841: the energized-electrical DIRECTIVE rides the evidence frame ─────────
describe("readNotebookStream — hazardEntries on the evidence frame surface as hazardNotice, never safetyNotice (#3841)", () => {
  const directive = { kind: "safety_notice" as const, trigger: ENERGIZED_ELECTRICAL_HAZARD };

  it("a directive turn completes as an answered, cited turn with hazardNotice set and safetyNotice null", async () => {
    const out = await readNotebookStream(
      streamOf([
        frame({ kind: "content", content: "De-energize first. [1]" }),
        frame({ kind: "sources", citations: [{ citationId: "1", docId: "d", sourceTitle: "M", page: 3, fileId: null, quote: null }], sourceSnapshot: ["d"] }),
        frame({ kind: "evidence", basis: "oem_documentation", hazardEntries: [directive] }),
        frame({ kind: "status", status: "answered" }),
        "data: [DONE]\n\n",
      ]),
      () => {},
    );
    expect(out.status).toBe("answered");
    expect(out.citations).toHaveLength(1);
    expect(out.hazardNotice).toEqual(directive);
    // The classic page renders `safetyNotice` as the terminal "Safety stop"
    // banner and hides citations — the directive must never land there.
    expect(out.safetyNotice).toBeNull();
  });

  it("a terminal safety frame still lands in safetyNotice and leaves hazardNotice null (control)", async () => {
    const out = await readNotebookStream(
      streamOf([frame({ kind: "safety", trigger: "arc flash" }), frame({ kind: "content", content: "Stop." }), frame({ kind: "status", status: "answered" })]),
      () => {},
    );
    expect(out.safetyNotice).toEqual({ kind: "safety_notice", trigger: "arc flash" });
    expect(out.hazardNotice).toBeNull();
  });
});

describe("persistedTurns — a directive row hydrates with hazardNotice (#3841 live == hydrated on the classic page)", () => {
  const cite = { citationId: "1", docId: "d", sourceTitle: "M", page: 3, fileId: null, quote: null };
  const directive = { kind: "safety_notice" as const, trigger: ENERGIZED_ELECTRICAL_HAZARD };

  it("keeps the citations and basis, carries hazardNotice, and never sets safetyNotice", () => {
    const [, a] = persistedTurns([
      { id: "t40", question: "q", answerStatus: "answered", answerText: "De-energize first. [1]", evidence: [directive, cite], basis: "oem_documentation" },
    ]);
    expect(a.citations).toEqual([cite]);
    expect(a.basis).toBe("oem_documentation");
    expect(a.hazardNotice).toEqual(directive);
    expect(a.safetyNotice).toBeUndefined();
  });

  it("a terminal stop row (safety_stop marker) still hydrates as safetyNotice, not hazardNotice (control)", () => {
    const stop = { kind: "safety_notice" as const, trigger: "arc flash" };
    const [, a] = persistedTurns([
      { id: "t41", question: "q", answerStatus: "answered", answerText: "Stop.", evidence: [stop, { kind: "safety_stop", trigger: "arc flash" }], basis: null },
    ]);
    expect(a.safetyNotice).toEqual(stop);
    expect(a.hazardNotice).toBeUndefined();
  });
});

describe("readNotebookStream — safety frame sets safetyNotice (FLEET-002)", () => {
  it("publishes safety before content and keeps it on later live updates", async () => {
    const updates: Array<{ content: string; safetyNotice: unknown }> = [];
    await readNotebookStream(
      streamOf([
        frame({ kind: "safety", trigger: "arc flash" }),
        frame({ kind: "content", content: "Do not approach." }),
        frame({ kind: "status", status: "answered" }),
      ]),
      (content, _citations, safetyNotice) => updates.push({ content, safetyNotice }),
    );

    expect(updates).toEqual([
      { content: "", safetyNotice: { kind: "safety_notice", trigger: "arc flash" } },
      { content: "Do not approach.", safetyNotice: { kind: "safety_notice", trigger: "arc flash" } },
    ]);
  });

  it("picks up the safety frame and exposes it as safetyNotice on the result", async () => {
    const out = await readNotebookStream(
      streamOf([
        frame({ kind: "sources", citations: [], sourceSnapshot: [] }),
        frame({ kind: "content", content: "SAFETY STOP: isolate the machine immediately." }),
        frame({ kind: "safety", trigger: "smoke coming" }),
        frame({ kind: "status", status: "answered" }),
        "data: [DONE]\n\n",
      ]),
      () => {},
    );
    expect(out.safetyNotice).toEqual({ kind: "safety_notice", trigger: "smoke coming" });
    expect(out.citations).toHaveLength(0);
    expect(out.status).toBe("answered");
  });

  it("safetyNotice is null when no safety frame is emitted", async () => {
    const out = await readNotebookStream(
      streamOf([
        frame({ kind: "content", content: "P042 sets decel time." }),
        frame({ kind: "sources", citations: [], sourceSnapshot: [] }),
        frame({ kind: "evidence", basis: "oem_documentation" }),
        frame({ kind: "status", status: "answered" }),
        "data: [DONE]\n\n",
      ]),
      () => {},
    );
    expect(out.safetyNotice).toBeNull();
  });

  it("carries an authoritative safety notice when the technician aborts after its frame", async () => {
    const result = readNotebookStream(
      streamOf(
        [
          frame({ kind: "content", content: "SAFETY STOP: isolate the machine immediately." }),
          frame({ kind: "safety", trigger: "smoke coming" }),
        ],
        { abortAfter: 2 },
      ),
      () => {},
    );

    await expect(result).rejects.toMatchObject({
      name: "AbortError",
      partial: "SAFETY STOP: isolate the machine immediately.",
      safetyNotice: { kind: "safety_notice", trigger: "smoke coming" },
    });
  });

  it("carries an already-received Safety STOP on a throwing abort", async () => {
    const p = readNotebookStream(
      streamOf([
        frame({ kind: "content", content: "SAFETY STOP: isolate now." }),
        frame({ kind: "safety", trigger: "smoke coming" }),
        frame({ kind: "status", status: "answered" }),
      ], { abortAfter: 2 }),
      () => {},
    );
    await expect(p).rejects.toMatchObject({
      name: "AbortError",
      partial: "SAFETY STOP: isolate now.",
      safetyNotice: { kind: "safety_notice", trigger: "smoke coming" },
    });
  });

  it("returns terminal truth when the reader aborts after the status frame", async () => {
    const out = await readNotebookStream(
      streamOf(
        [
          frame({ kind: "content", content: "P042 sets decel time." }),
          frame({ kind: "sources", citations: [], sourceSnapshot: [] }),
          frame({ kind: "evidence", basis: "oem_documentation" }),
          frame({ kind: "status", status: "answered" }),
          frame({ kind: "followups", suggestions: ["Never reached"] }),
        ],
        { abortAfter: 4 },
      ),
      () => {},
    );

    expect(out).toMatchObject({
      content: "P042 sets decel time.",
      status: "answered",
      basis: "oem_documentation",
      sawStatus: true,
    });
    expect(out.followups).toEqual([]);
  });
});

describe("stoppedTurnFromAbort — preserve safety, discard unsupported evidence", () => {
  it("keeps only the streamed partial and a validated safety notice", () => {
    const turn = { id: "a1", content: "", citations: [{ citationId: "1" }], basis: "oem_documentation" };
    const stopped = stoppedTurnFromAbort(turn, {
      partial: "SAFETY STOP: isolate now.",
      safetyNotice: { kind: "safety_notice", trigger: "exposed wire" },
    });

    expect(stopped).toMatchObject({
      content: "SAFETY STOP: isolate now.",
      status: "error",
      stopped: true,
      citations: [],
      basis: null,
      safetyNotice: { kind: "safety_notice", trigger: "exposed wire" },
    });
  });

  it("drops an unvalidated marker supplied by an arbitrary abort error", () => {
    expect(stoppedTurnFromAbort({ content: "" }, { partial: "partial", safetyNotice: { kind: "safety_notice" } })).not.toHaveProperty(
      "safetyNotice",
    );
  });

  it("retains a validated safety warning from a non-abort reader failure", () => {
    expect(
      retainedSafetyStreamFailure(
        Object.assign(new TypeError("network reset"), {
          partial: "SAFETY STOP",
          safetyNotice: { kind: "safety_notice", trigger: "arc flash" },
        }),
      ),
    ).toEqual({
      partial: "SAFETY STOP",
      safetyNotice: { kind: "safety_notice", trigger: "arc flash" },
    });
  });

  it("does not retain an ordinary non-abort failure without a safety warning", () => {
    expect(retainedSafetyStreamFailure(Object.assign(new TypeError("network reset"), { partial: "maybe" }))).toBeNull();
  });
});

describe("turnFromIncompleteStream — silent close uses the controller's truth", () => {
  const result = {
    content: "SAFETY STOP",
    citations: [],
    status: "error" as const,
    statusMessage: null,
    basis: null,
    followups: [],
    machineEvidence: null,
    visualEvidence: null,
    safetyNotice: { kind: "safety_notice" as const, trigger: "smoke coming" },
    sawStatus: false,
  };

  it("maps a done:true close caused by the technician's signal to Stopped", () => {
    expect(turnFromIncompleteStream({ content: "" }, result, true)).toMatchObject({
      content: "SAFETY STOP",
      stopped: true,
      truncated: false,
      safetyNotice: result.safetyNotice,
    });
  });

  it("maps the same close without an aborted signal to transport truncation", () => {
    expect(turnFromIncompleteStream({ content: "" }, result, false)).toMatchObject({
      stopped: true,
      truncated: true,
      safetyNotice: result.safetyNotice,
    });
  });
});

describe("buildChatBody — the web body carries no window selection", () => {
  // The web notebook renders machine evidence; it never selects a window (the
  // mobile lane owns REPLAY selection). Idempotency is the only fourth key.
  it("has the retry-stable client id, with no machineEvidence key", () => {
    const clientRequestId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const body = buildChatBody("q", ["d"], [], clientRequestId);
    expect(body).toEqual({ message: "q", sourceDocIds: ["d"], history: [], clientRequestId });
    expect(Object.keys(body)).toEqual(["message", "sourceDocIds", "history", "clientRequestId"]);
  });
});

describe("machineReplayCaption", () => {
  const clock = () => "23:16:31";
  it("counts, anchors and names freshness honestly", () => {
    // S5 D5 cross-lane contract: mobile's replayCardTitle shape + the shared FRESHNESS_LABEL vocabulary.
    expect(machineReplayCaption(machine, clock)).toBe("Machine Replay · 7 recorded observations around 23:16:31 · connection at capture: Stale");
    expect(machineReplayCaption({ ...machine, rowCount: 1, freshness: "live" }, clock)).toBe("Machine Replay · 1 recorded observation around 23:16:31 · connection at capture: Live");
    expect(machineReplayCaption({ ...machine, freshness: "simulated" }, clock)).toBe("Machine Replay · 7 recorded observations around 23:16:31 · connection at capture: Simulated");
    // m1: the rows are not all CHANGES — a kind:"event" row is a periodic
    // sample with no prev_value, so the caption must not claim otherwise.
    expect(machineReplayCaption(machine, clock)).not.toContain("observed change");
    expect(recordedObservationsPhrase(1)).toBe("1 recorded observation");
    expect(recordedObservationsPhrase(0)).toBe("0 recorded observations");
  });

  // §2.8: a "0 recorded observations" count reads like a real, quiet window — so it must
  // never stand in for "the backend isn't there". Two distinct sentences.
  it("an unavailable window says so instead of counting zero", () => {
    expect(machineReplayCaption({ ...machine, rowCount: 0, reason: "unavailable" }, clock)).toBe(
      MACHINE_HISTORY_UNAVAILABLE_CAPTION,
    );
    expect(machineReplayCaption({ ...machine, rowCount: 0, reason: "unavailable" }, clock)).not.toContain("recorded observation");
  });

  it("a genuinely empty window says nothing was recorded, not a zero count", () => {
    expect(machineReplayCaption({ ...machine, rowCount: 0, freshness: "unknown" }, clock)).toBe(MACHINE_NO_CHANGES_CAPTION);
    expect(machineReplayCaption({ ...machine, rowCount: 0, reason: null }, clock)).toBe(MACHINE_NO_CHANGES_CAPTION);
  });
});


describe("safety_notice round-trip (FLEET-001)", () => {
  it("splitEvidence extracts a safety_notice entry without treating it as a citation", () => {
    const entry = { kind: "safety_notice", trigger: "smoke coming" };
    const result = splitEvidence([entry]);
    expect(result.safetyNotice).toEqual(entry);
    expect(result.citations).toHaveLength(0);
    expect(result.machineEvidence).toHaveLength(0);
    expect(result.visualEvidence).toHaveLength(0);
    expect(result.safetyStop).toBeNull();
  });

  it("persistedTurns restores safetyNotice on a reloaded safety turn", () => {
    const rows: PersistedTurn[] = [
      {
        id: "t1",
        question: "smoke is coming from the panel",
        answerStatus: "answered",
        answerText: "SAFETY STOP: isolate the machine immediately.",
        evidence: [{ kind: "safety_notice", trigger: "smoke coming" }],
        basis: null,
      },
    ];
    const turns = persistedTurns(rows);
    const assistant = turns.find((t: { role: string }) => t.role === "assistant");
    expect(assistant).toBeDefined();
    expect(assistant!.safetyNotice).toEqual({ kind: "safety_notice", trigger: "smoke coming" });
    expect(assistant!.citations).toHaveLength(0);
    expect(assistant!.stopped).toBeUndefined();
  });

  it("persistedTurns does NOT surface safetyNotice as a citation", () => {
    const rows: PersistedTurn[] = [
      {
        id: "t2",
        question: "there is an exposed wire",
        answerStatus: "answered",
        answerText: "SAFETY STOP: isolate immediately.",
        evidence: [{ kind: "safety_notice", trigger: "exposed wire" }],
        basis: null,
      },
    ];
    const turns = persistedTurns(rows);
    const assistant = turns.find((t: { role: string }) => t.role === "assistant");
    expect(assistant!.citations).toHaveLength(0);
  });

  it("a normal answered turn with no safety_notice has safetyNotice undefined", () => {
    const rows = [
      {
        id: "t3",
        question: "what does P042 set",
        answerStatus: "answered",
        answerText: "P042 sets the deceleration ramp [1].",
        evidence: [{ citationId: "1", docId: "doc-a", sourceTitle: "Manual", page: 14, fileId: null, quote: null }],
        basis: "oem_documentation",
      },
    ];
    const turns = persistedTurns(rows);
    const assistant = turns.find((t: { role: string }) => t.role === "assistant");
    expect(assistant!.safetyNotice).toBeUndefined();
    expect(assistant!.citations).toHaveLength(1);
  });

  it("keeps a non-terminal electrical directive as a cited, basis-bearing answer", () => {
    const rows: PersistedTurn[] = [
      {
        id: "t-directive",
        question: "Can I measure this energized feeder?",
        answerStatus: "answered",
        answerText: "De-energize first [1].",
        evidence: [
          { kind: "safety_notice", trigger: "energized-electrical-work" },
          { citationId: "1", docId: "doc-a", sourceTitle: "Manual", page: 14, fileId: null, quote: null },
        ],
        basis: "oem_documentation",
      },
    ];

    const assistant = persistedTurns(rows).find((turn) => turn.role === "assistant")!;
    expect(assistant.safetyNotice).toBeUndefined();
    expect(assistant.citations).toHaveLength(1);
    expect(assistant.basis).toBe("oem_documentation");
  });
});
// #3521 — exhaustive proof for the safety_stop history exclusion.
// The change is two lines, so the risk is not complexity but coverage: prove
// EVERY safety case is excluded and that no other turn class is affected.
describe("historyFromTurns — exhaustive turn-class matrix (#3521)", () => {
  const user = (content: string, extra = {}) => ({ role: "user" as const, content, ...extra });
  const asst = (content: string, extra = {}) => ({ role: "assistant" as const, content, ...extra });
  const SAFETY = { kind: "safety_notice" as const, trigger: "loto" };

  describe("safety_stop turns are ALWAYS excluded", () => {
    it("excludes an assistant safety turn", () => {
      expect(historyFromTurns([asst("STOP: LOTO required", { safetyNotice: SAFETY })])).toEqual([]);
    });

    it("excludes a user turn carrying a safety notice", () => {
      expect(historyFromTurns([user("is it safe?", { safetyNotice: SAFETY })])).toEqual([]);
    });

    it("excludes it regardless of trigger value", () => {
      for (const trigger of ["loto", "arc_flash", "confined_space", "", "unknown_future_trigger"]) {
        const turns = [asst("refusal", { safetyNotice: { kind: "safety_notice", trigger } })];
        expect(historyFromTurns(turns), `trigger=${JSON.stringify(trigger)}`).toEqual([]);
      }
    });

    it("excludes it even when the notice carries NO trigger at all (ADR-0040 §2)", () => {
      // safety_stop alone must be sufficient — optional metadata is never required
      const turns = [asst("refusal", { safetyNotice: { kind: "safety_notice" } })];
      expect(historyFromTurns(turns)).toEqual([]);
    });

    it("excludes it when stopped is explicitly false (not reliant on the stopped flag)", () => {
      const turns = [asst("refusal", { safetyNotice: SAFETY, stopped: false })];
      expect(historyFromTurns(turns)).toEqual([]);
    });

    it("excludes it when the turn also claims status:answered", () => {
      // the server emits status:"answered" even for a hard stop — the notice wins
      const turns = [asst("refusal", { safetyNotice: SAFETY, status: "answered" as const })];
      expect(historyFromTurns(turns)).toEqual([]);
    });

    it("excludes ONLY the safety turn, keeping the surrounding thread intact", () => {
      const turns = [
        user("q1"), asst("a1"),
        user("q2"), asst("refusal", { safetyNotice: SAFETY }),
        user("q3"), asst("a3"),
      ];
      expect(historyFromTurns(turns).map((t) => t.content)).toEqual(["q1", "a1", "q2", "q3", "a3"]);
    });

    it("excludes every safety turn when several are present", () => {
      const turns = [
        asst("r1", { safetyNotice: SAFETY }),
        user("q"),
        asst("r2", { safetyNotice: SAFETY }),
      ];
      expect(historyFromTurns(turns).map((t) => t.content)).toEqual(["q"]);
    });
  });

  describe("no other turn class is affected", () => {
    it("an ordinary answered turn still reaches the model", () => {
      const turns = [user("q"), asst("a", { status: "answered" as const })];
      expect(historyFromTurns(turns).map((t) => t.content)).toEqual(["q", "a"]);
    });

    it("an insufficient_evidence turn still reaches the model", () => {
      const turns = [asst("I could not find that.", { status: "insufficient_evidence" as const })];
      expect(historyFromTurns(turns)).toHaveLength(1);
    });

    it("an error turn with content still reaches the model", () => {
      const turns = [asst("partial", { status: "error" as const })];
      expect(historyFromTurns(turns)).toHaveLength(1);
    });

    it("a stopped turn is still excluded (pre-existing behaviour, unchanged)", () => {
      expect(historyFromTurns([asst("partial", { stopped: true })])).toEqual([]);
    });

    it("a truncated turn (error status, no safety) still reaches the model", () => {
      // truncation is represented as stopped by the client; a bare error-status
      // turn with content is ordinary history and must NOT be swept up by #3521
      const turns = [asst("partial text", { status: "error" as const })];
      expect(historyFromTurns(turns).map((t) => t.content)).toEqual(["partial text"]);
    });

    it("an empty-content turn is still excluded (pre-existing)", () => {
      expect(historyFromTurns([asst("")])).toEqual([]);
    });

    it("the 12-turn window still applies after safety turns are removed", () => {
      const many = Array.from({ length: 20 }, (_, i) =>
        i % 5 === 0 ? asst(`s${i}`, { safetyNotice: SAFETY }) : user(`q${i}`),
      );
      const h = historyFromTurns(many);
      expect(h).toHaveLength(12);
      expect(h.every((t) => !t.content.startsWith("s"))).toBe(true);
    });
  });

  describe("combinatorial sweep — safetyNotice is decisive in every combination", () => {
    it("across stopped x status x role, a safetyNotice always excludes and its absence never does", () => {
      const roles = ["user", "assistant"] as const;
      const stoppeds = [undefined, false, true];
      const statuses = [undefined, "answered", "insufficient_evidence", "error"] as const;
      let checked = 0;

      for (const role of roles) {
        for (const stopped of stoppeds) {
          for (const status of statuses) {
            const base = { role, content: "c", ...(stopped === undefined ? {} : { stopped }), ...(status ? { status } : {}) };
            const withSafety = { ...base, safetyNotice: SAFETY };

            // with a safety notice: ALWAYS excluded
            expect(historyFromTurns([withSafety]), JSON.stringify(withSafety)).toEqual([]);

            // without one: included unless stopped (the pre-existing rule)
            const expected = stopped === true ? 0 : 1;
            expect(historyFromTurns([base]), JSON.stringify(base)).toHaveLength(expected);
            checked++;
          }
        }
      }
      expect(checked).toBe(24);
    });
  });
});
