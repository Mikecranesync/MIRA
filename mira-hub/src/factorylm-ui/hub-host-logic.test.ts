import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENERGIZED_ELECTRICAL_HAZARD } from "@/lib/safety-classifier";
import type { HubNotebook } from "./notebook-tree";
import { createManualSearchDriver } from "./manual-search-driver";
import {
  applyConfirmIdentityResult,
  createLatestLoadTracker,
  homeSendPlan,
  identityConfirmBody,
  isUnboundNotebook,
  landingSelection,
  NO_PROJECT_ERROR,
  chatBodyFor,
  guidedDeadEndBody,
  detailQueryFor,
  draftAfterSendSucceeded,
  enabledDocIds,
  currentReadyManualId,
  errorMessageFor,
  fixtureFor,
  NETWORK_FAILURE_MESSAGE,
  sendFailureMessage,
  groundingLineFor,
  historyRows,
  needsSavedTurnRefresh,
  latestRequestGate,
  metaFor,
  newThreadId,
  newChatUnderRoute,
  notebookSourceDocIds,
  openNotebookSelection,
  retainedStreamInterruption,
  searchForSelection,
  selectionFromSearch,
  shellThreadId,
  stoppedStreamResult,
  type HubSelection,
} from "./hub-host-logic";

describe("settled stream while the saved history read is pending (#6107)", () => {
  const answer = { ...stoppedStreamResult({}), status: "answered" as const, sawStatus: true, content: "Previous answer." };
  const retained = {
    clientRequestId: "request-1", question: "Previous question?", result: answer,
    precedingAnswerIds: new Set<string>(), precedingRequestIds: new Set<string>(),
  };

  it("supplies the confirmed answer in history before its saved row and avoids a duplicate after hydration", () => {
    const saved = { id: "turn-1", clientRequestId: retained.clientRequestId, question: retained.question, answerStatus: "answered", answerText: answer.content, evidence: [] };
    expect(historyRows([], [retained])).toEqual([
      { role: "user", content: retained.question },
      { role: "assistant", content: answer.content, status: "answered" },
    ]);
    expect(historyRows([saved], [retained])).toEqual(historyRows([saved]));
    expect(historyRows([{ ...saved, answerStatus: "error", answerText: "Stale partial" }], [retained])).toEqual(historyRows([saved]));
  });

  it("keeps an older retained exchange before a newer saved exchange, even after hydration", () => {
    const anchor = { id: "anchor", clientRequestId: "anchor-request", question: "Anchor", answerStatus: "answered", answerText: "Anchor answer", evidence: [] };
    const older = { id: "older", clientRequestId: retained.clientRequestId, question: retained.question, answerStatus: "answered", answerText: answer.content, evidence: [] };
    const newer = { id: "newer", clientRequestId: "other-tab", question: "Other tab", answerStatus: "answered", answerText: "Newer answer", evidence: [] };
    const anchored = { ...retained, precedingRequestIds: new Set([anchor.clientRequestId]) };
    const expected = historyRows([anchor, older, newer]);
    expect(historyRows([anchor, newer], [anchored])).toEqual(expected);
    expect(historyRows([anchor, older, newer], [anchored])).toEqual(expected);
  });

  it("keeps an unseen older turn before a newer retained exchange across tabs (#6371 R2 F3)", () => {
    const first = {
      id: "turn-a", clientRequestId: "req-a", question: "First tab question",
      answerStatus: "answered", answerText: "First tab answer", evidence: [],
      createdAt: "2026-12-08T02:00:00.000100Z",
    };
    const secondSaved = {
      id: "turn-b", clientRequestId: "req-b", question: "Second tab question",
      answerStatus: "answered", answerText: "Second tab answer", evidence: [],
      createdAt: "2026-12-08T02:00:00.000200Z",
    };
    const secondRetained = {
      clientRequestId: "req-b", question: secondSaved.question,
      result: { ...answer, content: secondSaved.answerText },
      precedingAnswerIds: new Set<string>(), precedingRequestIds: new Set<string>(),
      serverCreatedAt: secondSaved.createdAt,
    };
    const expected = historyRows([first, secondSaved]);
    // With microsecond server timestamps: A (100us) stays before B (200us) before and after hydration.
    expect(historyRows([first], [secondRetained])).toEqual(expected);
    expect(historyRows([first, secondSaved], [secondRetained])).toEqual(expected);
    // Even with a shared anchor that B saw while A was pending: [anchor, A, B] before and after hydration.
    const anchor = {
      id: "turn-0", clientRequestId: "req-0", question: "Anchor",
      answerStatus: "answered", answerText: "Anchor answer", evidence: [],
      createdAt: "2026-12-08T01:59:59.000000Z",
    };
    const anchoredSecond = { ...secondRetained, precedingRequestIds: new Set([anchor.clientRequestId]) };
    const expectedWithAnchor = historyRows([anchor, first, secondSaved]);
    expect(historyRows([anchor, first], [anchoredSecond])).toEqual(expectedWithAnchor);
    expect(historyRows([anchor, first, secondSaved], [anchoredSecond])).toEqual(expectedWithAnchor);
    // Without timestamps (older server), an exchange with no known predecessor stays after saved history.
    const untimedSecond = { ...secondRetained, serverCreatedAt: null };
    expect(historyRows([{ ...first, createdAt: undefined }], [untimedSecond])).toEqual(expected);
  });

  it("places an older retained exchange ahead of a newer saved turn when server timestamps prove it came first", () => {
    const olderSaved = {
      id: "turn-older", clientRequestId: "req-older", question: "Older question",
      answerStatus: "answered", answerText: "Older answer", evidence: [],
      createdAt: "2026-12-08T02:00:00.100000Z",
    };
    const newerSaved = {
      id: "turn-newer", clientRequestId: "req-newer", question: "Newer question",
      answerStatus: "answered", answerText: "Newer answer", evidence: [],
      createdAt: "2026-12-08T02:00:00.200000Z",
    };
    const olderRetained = {
      clientRequestId: "req-older", question: olderSaved.question,
      result: { ...answer, content: olderSaved.answerText },
      precedingAnswerIds: new Set<string>(), precedingRequestIds: new Set<string>(),
      serverCreatedAt: olderSaved.createdAt,
    };
    const expected = historyRows([olderSaved, newerSaved]);
    expect(historyRows([newerSaved], [olderRetained])).toEqual(expected);
    expect(historyRows([olderSaved, newerSaved], [olderRetained])).toEqual(expected);
  });

  it("keeps interrupted and terminal safety-stop text out of outgoing history", () => {
    const interrupted = { ...retained, result: { ...answer, sawStatus: false } };
    const safetyStop = { ...retained, result: { ...answer, safetyNotice: { kind: "safety_notice" as const, trigger: "safeguard_bypass" } } };
    expect(historyRows([], [interrupted])).toEqual([]);
    expect(historyRows([], [safetyStop])).toEqual([{ role: "user", content: retained.question }]);
  });

  it("offers a saved-turn read only when the terminal stream has no visible answer", () => {
    expect(needsSavedTurnRefresh(answer)).toBe(false);
    expect(needsSavedTurnRefresh({ ...answer, content: "", status: "insufficient_evidence" })).toBe(false);
    expect(needsSavedTurnRefresh({ ...answer, content: " " })).toBe(true);
    expect(needsSavedTurnRefresh({ ...answer, content: "", status: "error" })).toBe(true);
    expect(needsSavedTurnRefresh({ ...answer, sawStatus: false })).toBe(false);
  });
});

describe("sendFailureMessage — #4311 the browser's network wording never reaches the banner", () => {
  it.each(["Failed to fetch", "Load failed", "NetworkError when attempting to fetch resource."])(
    "maps the engine text %j to plain language",
    (text) => {
      expect(sendFailureMessage(new TypeError(text))).toBe(NETWORK_FAILURE_MESSAGE);
    },
  );
  it("still maps an engine phrase that a runtime decorated with a suffix (cheap-lane finding on #4348)", () => {
    expect(sendFailureMessage(new TypeError("Failed to fetch (while sending)"))).toBe(NETWORK_FAILURE_MESSAGE);
    expect(sendFailureMessage(new TypeError("Load failed: connection reset"))).toBe(NETWORK_FAILURE_MESSAGE);
  });
  it("does not map a plain message that merely mentions fetching later in the sentence", () => {
    expect(sendFailureMessage(new Error("MIRA couldn't fetch that manual just now."))).toBe("MIRA couldn't fetch that manual just now.");
  });
  it("passes a route message through unchanged", () => {
    const plain = errorMessageFor("message_too_long", 400);
    expect(sendFailureMessage(new Error(plain))).toBe(plain);
  });
  it("never yields an empty banner", () => {
    expect(sendFailureMessage(new Error(""))).toMatch(/couldn't answer/);
    expect(sendFailureMessage(undefined)).toMatch(/couldn't answer/);
  });
});

describe("draftAfterSendSucceeded — #4311 the composer lets go of a retried question", () => {
  it("clears the draft when it still holds the question that was retried", () => {
    expect(draftAfterSendSucceeded("why F004 on PF525", "why F004 on PF525")).toBe("");
  });
  it("leaves a different draft alone (the technician typed something new)", () => {
    expect(draftAfterSendSucceeded("and what about F005", "why F004 on PF525")).toBeNull();
  });
  it("is a no-op when the composer is already empty (a normal send)", () => {
    expect(draftAfterSendSucceeded("", "why F004 on PF525")).toBeNull();
  });
});

describe("stoppedStreamResult", () => {
  it("keeps only partial text and an authoritative safety notice from an abort", () => {
    const result = stoppedStreamResult(Object.assign(new DOMException("aborted", "AbortError"), {
      partial: "SAFETY STOP",
      safetyNotice: { kind: "safety_notice", trigger: "smoke coming" },
    }));
    expect(result).toMatchObject({
      content: "SAFETY STOP",
      citations: [],
      status: "error",
      statusMessage: null,
      basis: null,
      machineEvidence: null,
      visualEvidence: null,
      safetyNotice: { kind: "safety_notice", trigger: "smoke coming" },
      sawStatus: false,
    });
  });

  it("retains a safety warning as failed, not stopped, after a network reader error", () => {
    const retained = retainedStreamInterruption(
      Object.assign(new TypeError("network reset"), {
        partial: "SAFETY STOP",
        safetyNotice: { kind: "safety_notice", trigger: "arc flash" },
      }),
    );

    expect(retained).toMatchObject({
      stopped: false,
      result: {
        content: "SAFETY STOP",
        citations: [],
        basis: null,
        safetyNotice: { kind: "safety_notice", trigger: "arc flash" },
        sawStatus: false,
      },
    });
  });

  it("does not retain an ordinary non-abort failure with no safety determination", () => {
    expect(retainedStreamInterruption(Object.assign(new TypeError("network reset"), { partial: "maybe" }))).toBeNull();
  });
});

describe("chatBodyFor — general help is always available (Codex #3839 Spec P1, PRD law 6)", () => {
  const sel = { notebookId: "nb-1", threadId: "t1" };
  const history = historyRows([{ id: "1", question: "q1", answerStatus: "answered", answerText: "a1", evidence: [] }]);
  it("with no enabled sources the turn is sent in general mode, the only mode the route serves zero sources in", () => {
    const body = chatBodyFor("what is a VFD", [], history, sel);
    expect(body).toMatchObject({ message: "what is a VFD", sourceDocIds: [], mode: "general", threadId: "t1" });
    expect(body.history).toHaveLength(2);
  });
  it("with sources it is the ordinary cited turn — no mode key at all", () => {
    const body = chatBodyFor("q", ["doc-a"], history, sel);
    expect(body.sourceDocIds).toEqual(["doc-a"]);
    expect("mode" in body).toBe(false);
  });
  // #4019: a photo turn rides the /look fileId, like mobile's send. With no
  // document sources it stays in general mode — the route refuses a non-general
  // zero-source turn even with a photo (422, found by the live /v3 proof).
  it("a photo rider carries visualEvidence; with no sources the turn is general", () => {
    const rider = { visualEvidence: { fileId: "f-1", capturedAt: "2026-09-26T19:00:00Z" } };
    const body = chatBodyFor("what is this", [], history, sel, rider);
    expect(body.visualEvidence).toEqual(rider.visualEvidence);
    expect(body.mode).toBe("general");
  });
  it("a photo rider on a notebook with sources is the ordinary grounded turn", () => {
    const rider = { visualEvidence: { fileId: "f-1", capturedAt: "t" } };
    const body = chatBodyFor("what is this", ["doc-a"], history, sel, rider);
    expect(body.visualEvidence).toEqual(rider.visualEvidence);
    expect("mode" in body).toBe(false);
  });
  it("no rider leaves the body byte-identical to before", () => {
    // clientRequestId is minted per call; everything else must match.
    const strip = (b: ReturnType<typeof chatBodyFor>) => ({ ...b, clientRequestId: "" });
    expect(strip(chatBodyFor("q", [], history, sel, undefined))).toEqual(strip(chatBodyFor("q", [], history, sel)));
    expect("visualEvidence" in chatBodyFor("q", ["d"], [], sel)).toBe(false);
  });
  // TASK-S3: the chat route reads this literal field name off the body
  // (chat/route.ts:5498 `const jobId = b?.livingSheetJobId`) — never a
  // differently-named rider.
  it("a livingSheetJobId rider is carried through only when provided", () => {
    const body = chatBodyFor("q", ["doc-a"], history, sel, { livingSheetJobId: "job-1" });
    expect(body.livingSheetJobId).toBe("job-1");
    expect("livingSheetJobId" in chatBodyFor("q", ["doc-a"], history, sel)).toBe(false);
  });
  it("the legacy selection posts threadId null, a named thread posts its id", () => {
    expect(chatBodyFor("q", ["d"], [], { notebookId: "nb", threadId: "legacy" }).threadId).toBeNull();
    expect(chatBodyFor("q", ["d"], [], { notebookId: "nb", threadId: "abc" }).threadId).toBe("abc");
  });
  it("the loading error is the text the Composer shows when the hook throws (before the list or the notebook has loaded)", () => {
    expect(NO_PROJECT_ERROR).toMatch(/Still loading your projects/);
    expect(NO_PROJECT_ERROR).not.toMatch(/Pick a project first/);
  });
});

describe("errorMessageFor — every route error code in plain language (Codex #3839 Spec P2)", () => {
  it("maps each code the route can return", () => {
    for (const code of [
      "no_sources_selected",
      "approved_context",
      "notebook_not_found",
      "message_too_long",
      "message_required",
      "invalid_thread_id",
      "machine_evidence_invalid",
      "invalid_json",
    ]) {
      const text = errorMessageFor(code, 400);
      expect(text).not.toBe("MIRA couldn't answer that just now.");
      expect(text).not.toMatch(/\b[45]\d\d\b/);
      expect(text).not.toMatch(/_/);
    }
    expect(errorMessageFor("message_too_long", 400)).toMatch(/too long/);
  });
  it("412 without a code is the approved-context line; anything else unknown is the generic line", () => {
    expect(errorMessageFor("", 412)).toMatch(/approved context/);
    expect(errorMessageFor("something_new", 500)).toBe("MIRA couldn't answer that just now.");
  });
});

describe("detailQueryFor — every detail load names its thread (Codex #3839 review: legacy must not hydrate every thread)", () => {
  it("the legacy selection asks for ?threadId=legacy explicitly — never an omitted parameter", () => {
    expect(detailQueryFor({ notebookId: "nb-1", threadId: "legacy" })).toBe("?threadId=legacy");
  });
  it("a named thread is passed through, URL-encoded", () => {
    expect(detailQueryFor({ notebookId: "nb-1", threadId: "t/1 x" })).toBe("?threadId=t%2F1%20x");
  });
  it("no selection shape produces an empty query", () => {
    for (const threadId of ["legacy", "abc", "3f2a:ok"]) expect(detailQueryFor({ notebookId: "nb", threadId })).toMatch(/^\?threadId=.+/);
  });
});

describe("latestRequestGate — a superseded detail load never commits (Codex #3839 F3)", () => {
  it("select A, select B, B resolves, then A resolves late: only B is current", () => {
    const gate = latestRequestGate();
    const a = gate.begin();
    const b = gate.begin();
    expect(gate.isCurrent(b)).toBe(true); // B resolves first → commit
    expect(gate.isCurrent(a)).toBe(false); // A resolves late → dropped
  });
  it("a selection change retires every outstanding token even before a new load begins", () => {
    const gate = latestRequestGate();
    const a = gate.begin();
    gate.invalidate();
    expect(gate.isCurrent(a)).toBe(false);
    const c = gate.begin();
    expect(gate.isCurrent(c)).toBe(true);
  });
  it("the same token stays current while nothing else happens (the happy path still commits)", () => {
    const gate = latestRequestGate();
    const t = gate.begin();
    expect(gate.isCurrent(t)).toBe(true);
    expect(gate.isCurrent(t)).toBe(true);
  });
});

function nb(over: Partial<HubNotebook> = {}): HubNotebook {
  return {
    id: "nb-1", displayName: "Conveyor CV-101", manufacturer: "Automation Direct", model: "GS10",
    catalogNumber: null, serialNumber: null, equipmentType: null, assetTag: null, locationLabel: null,
    identityStatus: "user_confirmed", identityConfidence: null, identitySourceType: null, nodeId: "n",
    sourceCount: 1, lastOpenedAt: null, createdAt: "2026-09-17T00:00:00Z", asset: null, ...over,
  };
}

/**
 * #4444: opening a notebook (sidebar project click, a `?notebook=` link with no
 * thread) resumed its most recently updated thread, so a technician's new
 * question landed under an old, unrelated conversation. Opening a notebook now
 * starts a fresh chat; earlier threads stay listed in the sidebar and a link
 * that names a thread still opens exactly that thread.
 */
describe("openNotebookSelection — #4444 opening a notebook starts a fresh chat", () => {
  const withThreads = nb({ threads: [
    { id: "old", notebookId: "nb-1", title: "a", createdAt: "", updatedAt: "2026-09-01T00:00:00Z", turnCount: 1, sharedLegacy: false },
    { id: "new", notebookId: "nb-1", title: "b", createdAt: "", updatedAt: "2026-09-17T00:00:00Z", turnCount: 1, sharedLegacy: false },
  ] });

  it("opens a new, empty thread, not the most recent one", () => {
    const sel = openNotebookSelection(withThreads, () => "fresh-1");
    expect(sel).toEqual({ notebookId: "nb-1", threadId: "fresh-1" });
    expect(shellThreadId(sel)).toBe("notebook-nb-1:thread-fresh-1");
  });

  it("opens a fresh thread for a notebook with no threads too, not the shared legacy one", () => {
    expect(openNotebookSelection(nb(), () => "fresh-2")).toEqual({ notebookId: "nb-1", threadId: "fresh-2" });
  });

  it("mints the id exactly as New chat does", () => {
    const random = () => "3f2a-UUID-like:ok";
    expect(openNotebookSelection(withThreads, () => newThreadId(random)).threadId).toBe(newThreadId(random));
    // Default minter: a real id in the server's thread grammar, never an existing thread.
    const minted = openNotebookSelection(withThreads).threadId;
    expect(minted).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/);
    expect(["old", "new", "legacy"]).not.toContain(minted);
  });
});

describe("metaFor — identity is server-owned", () => {
  const sel = { notebookId: "nb-1", threadId: "t1" };
  it("confirmed only when identity is user-confirmed AND the binding has confirmedAt", () => {
    const bound = nb({ asset: { entityId: "asset-1", name: null, assetTag: null, selectedVia: null, confirmedBy: "u", confirmedAt: "2026-09-17T00:00:00Z" } });
    expect(metaFor(bound, sel, "tenant-1", "T")).toMatchObject({ asset: { id: "asset-1", name: "Automation Direct GS10" }, identityConfirmed: true, threadId: "notebook-nb-1:thread-t1" });
    const selectedOnly = nb({ asset: { entityId: "asset-1", name: null, assetTag: null, selectedVia: "qr", confirmedBy: null, confirmedAt: null } as never });
    expect(metaFor(selectedOnly, sel, null, "T").identityConfirmed).toBe(false);
    expect(metaFor(nb({ identityStatus: "candidate", asset: { entityId: "asset-1", name: null, assetTag: null, selectedVia: null, confirmedBy: "u", confirmedAt: "x" } }), sel, null, "T").identityConfirmed).toBe(false);
  });
  it("unbound notebook → no asset, not confirmed", () => {
    expect(metaFor(nb(), sel, null, "T")).toMatchObject({ asset: null, identityConfirmed: false });
  });

  // Light-review fix (PR #4195): `confirmedIdentity` tracks identityStatus +
  // manufacturer/model DIRECTLY — independent of the asset-binding gate
  // `identityConfirmed` uses above. The #4120 identity_proposal confirm
  // route never creates an asset binding, so `nb()`'s default (user_confirmed,
  // asset: null) is the realistic shape that field must still cover.
  it("confirmedIdentity reflects identityStatus+manufacturer/model regardless of asset binding", () => {
    expect(metaFor(nb(), sel, null, "T")).toMatchObject({
      identityConfirmed: false,
      confirmedIdentity: { manufacturer: "Automation Direct", model: "GS10" },
    });
    expect(metaFor(nb({ identityStatus: "verified" }), sel, null, "T").confirmedIdentity)
      .toEqual({ manufacturer: "Automation Direct", model: "GS10" });
  });

  it("confirmedIdentity is null when the identity isn't settled, or manufacturer/model is missing", () => {
    expect(metaFor(nb({ identityStatus: "candidate" }), sel, null, "T").confirmedIdentity).toBeNull();
    expect(metaFor(nb({ identityStatus: "unknown" }), sel, null, "T").confirmedIdentity).toBeNull();
    expect(metaFor(nb({ manufacturer: null, model: null }), sel, null, "T").confirmedIdentity).toBeNull();
  });

  // #4025: the /v3 basis chip names the notebook only for citations among its
  // own sources, so meta must carry them — and carry nothing when the host
  // has not loaded them (the chip then never claims the notebook).
  it("carries the notebook's own source ids when given its sources, and none otherwise", () => {
    const sources = [
      { docId: "a", matchState: "user_confirmed" as const },
      { docId: "r", matchState: "rejected" as const },
    ];
    expect(metaFor(nb(), sel, null, "T", sources).notebookDocIds).toEqual(["a"]);
    expect(metaFor(nb(), sel, null, "T").notebookDocIds).toBeUndefined();
  });

  it("only identifies acquired manuals, even on reload from older generic uploads tagged manual", () => {
    const acquisition = { discoveryUrl: "https://oem.example/search", finalUrl: "https://oem.example/manual.pdf", decisionMethod: "exact_model" };
    const sources = [
      { docId: "work-order", sourceRole: "manual", matchState: "user_confirmed" as const, matchEvidence: null },
      { docId: "drawing", sourceRole: "drawing", matchState: "user_confirmed" as const, matchEvidence: acquisition },
      { docId: "manual", sourceRole: "manual", matchState: "verified" as const, matchEvidence: acquisition },
      { docId: "excluded", sourceRole: "manual", matchState: "rejected" as const, matchEvidence: acquisition },
    ];
    expect(metaFor(nb(), sel, null, "T", sources)).toMatchObject({
      notebookDocIds: ["work-order", "drawing", "manual"],
      notebookManualDocIds: ["manual"],
    });
  });
});

describe("enabledDocIds / historyRows / groundingLineFor", () => {
  it("cites only sources that are switched on AND approved (the server's rule)", () => {
    expect(enabledDocIds([
      { docId: "a", enabledByDefault: true, matchState: "user_confirmed" },
      { docId: "b", enabledByDefault: false, matchState: "user_confirmed" },
      { docId: "c", enabledByDefault: true, matchState: "rejected" },
      { docId: "v", enabledByDefault: true, matchState: "verified" },
    ])).toEqual(["a", "v"]);
  });
  it("#5456: a switched-on suggestion is never sent; the server would refuse the whole turn", () => {
    expect(enabledDocIds([
      { docId: "a", enabledByDefault: true, matchState: "user_confirmed" },
      { docId: "s", enabledByDefault: true, matchState: "candidate" },
    ])).toEqual(["a"]);
  });
  it("the notebook's own sources are every non-rejected source, enabled or not (#4025 basis caption)", () => {
    expect(notebookSourceDocIds([
      { docId: "a", matchState: "user_confirmed" },
      { docId: "b", matchState: "user_confirmed" },
      { docId: "c", matchState: "rejected" },
      { docId: "", matchState: "user_confirmed" },
    ])).toEqual(["a", "b"]);
  });
  it("history excludes stopped and failed answers but keeps their questions", () => {
    expect(historyRows([
      { id: "1", question: "q1", answerStatus: "answered", answerText: "a1", evidence: [] },
      { id: "2", question: "q2", answerStatus: "error", answerText: "partial", evidence: [] },
      { id: "3", question: "q3", answerStatus: "error", answerText: null, evidence: [] },
      { id: "4", question: "q4", answerStatus: "insufficient_evidence", answerText: "I couldn't find that", evidence: [] },
    ])).toEqual([
      { role: "user", content: "q1" }, { role: "assistant", content: "a1", status: "answered" },
      { role: "user", content: "q2" },
      { role: "user", content: "q3" },
      { role: "user", content: "q4" }, { role: "assistant", content: "I couldn't find that", status: "insufficient_evidence" },
    ]);
  });
  it("history drops a TERMINAL safety refusal's text but keeps a directive-framed answer (Codex #3839 round 2 F2)", () => {
    expect(historyRows([
      { id: "1", question: "q1", answerStatus: "answered", answerText: "a1", evidence: [] },
      // Hard stop: persisted as an ordinary answered row whose text is the refusal sentence.
      { id: "2", question: "bypass the interlock", answerStatus: "answered", answerText: "⛔ SAFETY STOP …", evidence: [{ kind: "safety_notice", trigger: "bypass the interlock" }] },
      // Energized-electrical directive: a real answer, framed by NFPA 70E — stays.
      { id: "3", question: "q3", answerStatus: "answered", answerText: "De-energize first, then …", evidence: [{ kind: "safety_notice", trigger: ENERGIZED_ELECTRICAL_HAZARD }] },
      // Rejected unsafe answer: directive AND violation persisted — the violation decides.
      { id: "4", question: "q4", answerStatus: "answered", answerText: "⛔ SAFETY STOP …", evidence: [{ kind: "safety_notice", trigger: ENERGIZED_ELECTRICAL_HAZARD }, { kind: "safety_notice", trigger: "unsafe_answer:x" }] },
    ])).toEqual([
      { role: "user", content: "q1" }, { role: "assistant", content: "a1", status: "answered" },
      { role: "user", content: "bypass the interlock" },
      { role: "user", content: "q3" }, { role: "assistant", content: "De-energize first, then …", status: "answered" },
      { role: "user", content: "q4" },
    ]);
  });
  it("grounding line never over-claims", () => {
    expect(groundingLineFor(null, 0)).toMatch(/Pick a project/);
    expect(groundingLineFor(nb(), 0)).toMatch(/no selected sources yet — general help only, nothing is cited/);
    expect(groundingLineFor(nb(), 1)).toBe("Answers cite 1 selected source for Conveyor CV-101.");
    expect(groundingLineFor(nb({ asset: { entityId: "a", name: null, assetTag: null, selectedVia: null, confirmedBy: null, confirmedAt: null } }), 3)).toBe("Answers cite 3 selected sources for Automation Direct GS10.");
  });
});

describe("fixtureFor / newThreadId", () => {
  it("builds a hub-surface fixture around the persisted thread", () => {
    const sel = { notebookId: "nb-1", threadId: "t1" };
    const meta = metaFor(nb(), sel, "tenant-1", "2026-09-17T12:00:00Z");
    const fx = fixtureFor(nb(), sel, [{ id: "r1", question: "q", answerStatus: "answered", answerText: "a", evidence: [], createdAt: "2026-09-17T12:00:00Z" }], meta, [], []);
    expect(fx.id).toBe("hub-nb-1");
    expect(fx.review.surfaces).toEqual(["hub"]);
    expect(fx.thread.id).toBe("notebook-nb-1:thread-t1");
    expect(fx.thread.turns).toHaveLength(2);
    expect(fx.activeContext.machineIdentity).toBe("not_applicable");
  });
  it("mints a thread id the server accepts", () => {
    const id = newThreadId(() => "3f2a-UUID-like:ok");
    expect(id).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/);
    expect(newThreadId(() => "")).toMatch(/^t\d+$/);
  });
});

describe("HOME (no notebook selected) — L0 unbound Ask on the Hub host", () => {
  const nb = (id: string, over: Partial<HubNotebook> = {}): HubNotebook =>
    ({ id, displayName: id, manufacturer: null, model: null, asset: null, threads: [], updatedAt: "2026-09-01T00:00:00.000Z", ...over } as unknown as HubNotebook);
  const bound = (id: string): HubNotebook => nb(id, { manufacturer: "Rockwell", model: "PowerFlex 525", asset: { entityId: "e1" } as never });

  it("a fresh mount lands on HOME, not in the first notebook's latest thread (09-07 cold-launch failure)", () => {
    expect(landingSelection([nb("a"), nb("b")])).toBeNull();
  });

  it("a HOME send goes to an UNBOUND notebook, never the last-opened machine notebook (its identity would ride the turn as machine context — #3875 F1)", () => {
    // The list is ordered by last opened: the machine notebook is first.
    expect(homeSendPlan([bound("gs10-line-3"), nb("general")])).toEqual({ kind: "existing", notebookId: "general" });
    expect(homeSendPlan([bound("gs10-line-3"), nb("scratch", { manufacturer: "  " })])).toEqual({ kind: "existing", notebookId: "scratch" });
  });

  it("among unbound notebooks the one named General wins — a notebook's name is machine context too", () => {
    expect(homeSendPlan([bound("m"), nb("conveyor-4"), nb("general", { displayName: "General" })])).toEqual({ kind: "existing", notebookId: "general" });
  });

  it("with only machine notebooks, a HOME send must CREATE a general one", () => {
    expect(homeSendPlan([bound("a"), bound("b")])).toEqual({ kind: "create", body: { displayName: "General", identitySourceType: "user" } });
  });

  it("a HOME send with no notebooks at all must CREATE one — a stranger can always ask", () => {
    expect(homeSendPlan([])).toEqual({ kind: "create", body: { displayName: "General", identitySourceType: "user" } });
  });

  it("before the list has loaded it does NOT send — a send then would create a duplicate General (#3875 F2)", () => {
    expect(homeSendPlan(null)).toEqual({ kind: "loading" });
  });

  it("the created project is the same contract the legacy New-notebook button posts", () => {
    const plan = homeSendPlan([]);
    expect(plan.kind).toBe("create");
    if (plan.kind === "create") expect(Object.keys(plan.body)).toEqual(["displayName", "identitySourceType"]);
  });

  it("isUnboundNotebook: a binding OR a manufacturer/model makes a notebook machine-scoped", () => {
    expect(isUnboundNotebook({ asset: null, manufacturer: null, model: null })).toBe(true);
    expect(isUnboundNotebook({ asset: null, manufacturer: "Siemens", model: null })).toBe(false);
    expect(isUnboundNotebook({ asset: null, manufacturer: null, model: "G120" })).toBe(false);
    expect(isUnboundNotebook({ asset: { entityId: "e" } as never, manufacturer: null, model: null })).toBe(false);
  });
});

describe("selectionFromSearch / searchForSelection — addressable conversations (#3922)", () => {
  /** The shape the mobile New-project form produces: identity confirmed from
   *  manufacturer+model, no asset binding (asset: null) — 18 of 19 notebooks in
   *  the walked tenant. It must be addressable exactly like a bound one. */
  const mobileUnbound = nb({
    id: "7a352ed1-5f8a-48d6-b66c-1ff641fea9d4",
    displayName: "EMU-WALK-3898-verify",
    manufacturer: "AutomationDirect",
    model: "GS10",
    identityStatus: "user_confirmed",
    asset: null,
    threads: [
      { id: "t-old", notebookId: "7a352ed1-5f8a-48d6-b66c-1ff641fea9d4", title: "ports", createdAt: "", updatedAt: "2026-09-20T22:00:00Z", turnCount: 2, sharedLegacy: false },
      { id: "t-new", notebookId: "7a352ed1-5f8a-48d6-b66c-1ff641fea9d4", title: "temperature", createdAt: "", updatedAt: "2026-09-21T01:00:00Z", turnCount: 3, sharedLegacy: false },
    ],
  });
  const bound = nb({
    id: "nb-bound",
    displayName: "CV-101",
    asset: { entityId: "asset-cv101", name: null, assetTag: null, selectedVia: null, confirmedBy: "u", confirmedAt: "2026-09-01T00:00:00Z" },
    threads: [{ id: "t-b", notebookId: "nb-bound", title: "faults", createdAt: "", updatedAt: "2026-09-19T00:00:00Z", turnCount: 4, sharedLegacy: false }],
  });
  const list = [bound, mobileUnbound];

  it("opens the exact thread a link names in an UNBOUND (asset: null) notebook", () => {
    const sel = selectionFromSearch("?notebook=7a352ed1-5f8a-48d6-b66c-1ff641fea9d4&thread=t-old", list);
    expect(sel).toEqual({ notebookId: "7a352ed1-5f8a-48d6-b66c-1ff641fea9d4", threadId: "t-old" });
    expect(shellThreadId(sel!)).toBe("notebook-7a352ed1-5f8a-48d6-b66c-1ff641fea9d4:thread-t-old");
  });
  it("opens the exact thread a link names in a BOUND notebook", () => {
    expect(selectionFromSearch("?notebook=nb-bound&thread=t-b", list)).toEqual({ notebookId: "nb-bound", threadId: "t-b" });
  });
  it("a notebook without a thread opens a fresh chat, not its most recent thread (#4444); legacy is addressable", () => {
    expect(selectionFromSearch("?notebook=7a352ed1-5f8a-48d6-b66c-1ff641fea9d4", list, () => "fresh-1")).toEqual({ notebookId: "7a352ed1-5f8a-48d6-b66c-1ff641fea9d4", threadId: "fresh-1" });
    expect(selectionFromSearch("?notebook=nb-bound&thread=legacy", list, () => "unused")).toEqual({ notebookId: "nb-bound", threadId: "legacy" });
  });
  it("a link that names a thread never mints one (#4444 control)", () => {
    const mint = vi.fn(() => "fresh-x");
    expect(selectionFromSearch("?notebook=nb-bound&thread=t-b", list, mint)).toEqual({ notebookId: "nb-bound", threadId: "t-b" });
    expect(mint).not.toHaveBeenCalled();
  });
  it("keeps a well-formed thread id that has no server row yet (a reloaded New chat)", () => {
    expect(selectionFromSearch("?notebook=nb-bound&thread=fresh-1234", list)).toEqual({ notebookId: "nb-bound", threadId: "fresh-1234" });
  });
  it("falls back to HOME for no/unknown notebook and to a fresh chat for a malformed thread id", () => {
    expect(selectionFromSearch("", list)).toBeNull();
    expect(selectionFromSearch("?thread=t-b", list)).toBeNull();
    expect(selectionFromSearch("?notebook=nope&thread=t-b", list)).toBeNull();
    expect(selectionFromSearch("?notebook=nb-bound&thread=%20%3Cscript%3E", list, () => "fresh-2")).toEqual({ notebookId: "nb-bound", threadId: "fresh-2" });
    expect(selectionFromSearch("?notebook=nb-bound&thread=" + "x".repeat(121), list, () => "fresh-3")).toEqual({ notebookId: "nb-bound", threadId: "fresh-3" });
  });
  it("round-trips: the written query string re-selects the same conversation; HOME writes none", () => {
    // Includes a freshly opened notebook (#4444): its minted thread has no server
    // row yet, so once the host writes it to the URL a reload must return to it.
    for (const sel of [
      { notebookId: "7a352ed1-5f8a-48d6-b66c-1ff641fea9d4", threadId: "t-old" },
      { notebookId: "nb-bound", threadId: "legacy" },
      openNotebookSelection(bound, () => newThreadId(() => "6c1e-fresh")),
    ]) {
      expect(selectionFromSearch(searchForSelection(sel), list, () => "never")).toEqual(sel);
    }
    expect(searchForSelection(null)).toBe("");
    expect(searchForSelection({ notebookId: "a b", threadId: "t:1" })).toBe("?notebook=a+b&thread=t%3A1");
  });
});

describe("applyConfirmIdentityResult — the post-await confirm race (Codex round 5 F16, #4195)", () => {
  const A: HubSelection = { notebookId: "nb-a", threadId: "legacy" };
  const B: HubSelection = { notebookId: "nb-b", threadId: "legacy" };

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const NO_SEARCH = { searching: false } as const;
  const DUMMY_PROPOSAL = { manufacturer: "SMC", model: "SS5Y3-DUW01302" } as const;
  const noopSeed = () => {};

  it("the technician having moved to B before the POST resolves: A's confirm seeds NOTHING and refreshes NOTHING", async () => {
    const loadDetail = vi.fn(async () => undefined);
    const fetchStatus = vi.fn(async () => null); // the driver's own GET seam — never reached
    const driver = createManualSearchDriver({ fetchStatus, onStateChange: () => {} });

    await applyConfirmIdentityResult(
      A.notebookId,
      { manufacturer: "SMC", model: "SS5Y3-DUW01302" },
      { searching: true, startedAt: "gen-a" },
      {
        loadDetail,
        seedDriver: (nbId, status) => driver.seed(nbId, status),
        currentSelection: () => B, // the technician is now on B
      },
    );

    expect(loadDetail).not.toHaveBeenCalled();
    expect(driver.current()).toBeNull();

    // No polling started for A's (discarded) generation — advancing time
    // triggers zero fetchStatus calls, for either notebook.
    await vi.advanceTimersByTimeAsync(20000);
    expect(fetchStatus).not.toHaveBeenCalled();
  });

  it("control: the technician is STILL on A when the POST resolves — loadDetail refreshes A and the driver follows A's generation", async () => {
    const loadDetail = vi.fn(async () => undefined);
    const fetchStatus = vi.fn(async () => ({ manufacturer: "SMC", model: "SS5Y3-DUW01302", running: false, message: "Found it.", startedAt: "gen-a" }));
    const driver = createManualSearchDriver({ fetchStatus, onStateChange: () => {} });

    await applyConfirmIdentityResult(
      A.notebookId,
      { manufacturer: "SMC", model: "SS5Y3-DUW01302" },
      { searching: true, startedAt: "gen-a" },
      {
        loadDetail,
        seedDriver: (nbId, status) => driver.seed(nbId, status),
        currentSelection: () => A,
      },
    );

    expect(loadDetail).toHaveBeenCalledWith(A);
    expect(driver.current()?.phase).toBe("following");
    expect(driver.current()?.key).toBe("nb-a|gen-a");

    await vi.advanceTimersByTimeAsync(4000);
    expect(fetchStatus).toHaveBeenCalledWith(A.notebookId);
    expect(driver.current()?.phase).toBe("resolved");
  });

  it("returning to A later hydrates normally from A's OWN authoritative GET — never from the discarded confirm", async () => {
    const loadDetail = vi.fn(async () => undefined);
    const fetchStatus = vi.fn(async () => null);
    const driver = createManualSearchDriver({ fetchStatus, onStateChange: () => {} });

    // A's confirm is discarded (navigated to B mid-flight — proven above).
    await applyConfirmIdentityResult(
      A.notebookId,
      { manufacturer: "SMC", model: "SS5Y3-DUW01302" },
      { searching: true, startedAt: "gen-a" },
      { loadDetail, seedDriver: (nbId, status) => driver.seed(nbId, status), currentSelection: () => B },
    );
    expect(driver.current()).toBeNull();

    // The technician returns to A. `hub-host.tsx`'s own `loadDetail` effect
    // seeds the driver from A's fresh GET — exactly `select(A)` → `loadDetail(A)`
    // would do, never from anything the discarded confirm computed.
    driver.seed(A.notebookId, { manufacturer: "SMC", model: "SS5Y3-DUW01302", running: true, startedAt: "gen-a-2" });
    expect(driver.current()?.phase).toBe("following");
    expect(driver.current()?.key).toBe("nb-a|gen-a-2"); // A's SECOND, independent generation — not gen-a
  });

  it("#4219 Codex F1: does not resolve until A's detail refresh has finished, so the ready outcome is never shown on stale sources", async () => {
    let finishRefresh!: () => void;
    const loadDetail = vi.fn(() => new Promise<void>((r) => { finishRefresh = r; }));
    let settled = false;
    const done = applyConfirmIdentityResult(A.notebookId, DUMMY_PROPOSAL, NO_SEARCH, { loadDetail, seedDriver: noopSeed, currentSelection: () => A }).then(() => { settled = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(loadDetail).toHaveBeenCalledWith(A);
    expect(settled).toBe(false);
    finishRefresh();
    await done;
    expect(settled).toBe(true);
  });

  it("#4219 Codex F1: a failed refresh does not turn the already-saved confirmation into a failure, and reports 'failed'", async () => {
    const loadDetail = vi.fn(async () => { throw new Error("detail GET failed"); });
    await expect(applyConfirmIdentityResult(A.notebookId, DUMMY_PROPOSAL, NO_SEARCH, { loadDetail, seedDriver: noopSeed, currentSelection: () => A })).resolves.toBe("failed");
    expect(loadDetail).toHaveBeenCalledWith(A);
  });

  it("#4219 Codex r2 F1: a refresh that did not apply (HTTP error, no data) reports 'failed'", async () => {
    const loadDetail = vi.fn(async () => false);
    await expect(applyConfirmIdentityResult(A.notebookId, DUMMY_PROPOSAL, NO_SEARCH, { loadDetail, seedDriver: noopSeed, currentSelection: () => A })).resolves.toBe("failed");
  });

  it("#4219 Codex r2 F1: an applied refresh reports 'refreshed'; a moved selection reports 'skipped'", async () => {
    await expect(applyConfirmIdentityResult(A.notebookId, DUMMY_PROPOSAL, NO_SEARCH, { loadDetail: vi.fn(async () => true), seedDriver: noopSeed, currentSelection: () => A })).resolves.toBe("refreshed");
    await expect(applyConfirmIdentityResult(A.notebookId, DUMMY_PROPOSAL, NO_SEARCH, { loadDetail: vi.fn(async () => true), seedDriver: noopSeed, currentSelection: () => B })).resolves.toBe("skipped");
  });

  it("#4219 Codex r3 F1: the selection moving away while the refresh runs reports 'skipped', not 'refreshed'", async () => {
    let current: HubSelection = A;
    const loadDetail = vi.fn(async () => { current = B; return true; });
    await expect(applyConfirmIdentityResult(A.notebookId, DUMMY_PROPOSAL, NO_SEARCH, { loadDetail, seedDriver: noopSeed, currentSelection: () => current })).resolves.toBe("skipped");
  });

  it("no selection at all: refreshes NOTHING", async () => {
    const loadDetail = vi.fn(async () => undefined);
    await applyConfirmIdentityResult(A.notebookId, DUMMY_PROPOSAL, NO_SEARCH, { loadDetail, seedDriver: noopSeed, currentSelection: () => null });
    expect(loadDetail).not.toHaveBeenCalled();
  });

  it("a search that STARTED (searching:true) is seeded even on a 'failed' scope refresh — the search itself is a server-side fact independent of this refresh", async () => {
    const loadDetail = vi.fn(async () => { throw new Error("detail GET failed"); });
    const seeded: Array<[string, unknown]> = [];
    const outcome = await applyConfirmIdentityResult(
      A.notebookId,
      DUMMY_PROPOSAL,
      { searching: true, startedAt: "gen-a" },
      { loadDetail, seedDriver: (nbId, status) => seeded.push([nbId, status]), currentSelection: () => A },
    );
    expect(outcome).toBe("failed");
    expect(seeded).toEqual([[A.notebookId, { manufacturer: "SMC", model: "SS5Y3-DUW01302", running: true, startedAt: "gen-a" }]]);
  });

  it("a search that STARTED is NOT seeded when the outcome is 'skipped' (the technician already left this notebook)", async () => {
    const loadDetail = vi.fn(async () => true);
    const seeded: Array<[string, unknown]> = [];
    const outcome = await applyConfirmIdentityResult(
      A.notebookId,
      DUMMY_PROPOSAL,
      { searching: true, startedAt: "gen-a" },
      { loadDetail, seedDriver: (nbId, status) => seeded.push([nbId, status]), currentSelection: () => B },
    );
    expect(outcome).toBe("skipped");
    expect(seeded).toEqual([]);
  });
});

describe("createLatestLoadTracker — a superseded load reports the load that replaced it (#4219 Codex r3 F1)", () => {
  function deferredBool() {
    let resolve!: (v: boolean) => void;
    const promise = new Promise<boolean>((r) => { resolve = r; });
    return { promise, resolve };
  }

  it("a superseded load resolves with the REPLACEMENT load's failure, not its own abort", async () => {
    const tracker = createLatestLoadTracker();
    const first = deferredBool();
    const second = deferredBool();
    const a = tracker.start(async (follow) => { await first.promise; return follow(); }); // gets superseded
    const b = tracker.start(async () => second.promise);
    first.resolve(true);
    second.resolve(false); // the replacement GET fails
    await expect(a).resolves.toBe(false);
    await expect(b).resolves.toBe(false);
  });

  it("a superseded load resolves true when the replacement applied", async () => {
    const tracker = createLatestLoadTracker();
    const gate = deferredBool();
    const a = tracker.start(async (follow) => { await gate.promise; return follow(); });
    tracker.start(async () => true);
    gate.resolve(true);
    await expect(a).resolves.toBe(true);
  });

  it("follows a chain of replacements to the newest", async () => {
    const tracker = createLatestLoadTracker();
    const g1 = deferredBool();
    const g2 = deferredBool();
    const a = tracker.start(async (follow) => { await g1.promise; return follow(); });
    tracker.start(async (follow) => { await g2.promise; return follow(); });
    tracker.start(async () => false);
    g1.resolve(true);
    g2.resolve(true);
    await expect(a).resolves.toBe(false);
  });

  it("control: a load nothing superseded keeps its own result", async () => {
    const tracker = createLatestLoadTracker();
    await expect(tracker.start(async () => true)).resolves.toBe(true);
  });
});

describe("guidedDeadEndBody — the guided dead-end hand-off (WP-1, owner decision 2026-10-21)", () => {
  const sel = { notebookId: "nb-1", threadId: "t1" };
  const history = historyRows([]);
  it("is a general-mode turn with no sources that names the guided session", () => {
    const body = guidedDeadEndBody("what else could cause this", "s-1", history, sel);
    expect(body).toMatchObject({ message: "what else could cause this", sourceDocIds: [], mode: "general", threadId: "t1", guidedEscalation: { sessionId: "s-1" } });
  });
  it("an ordinary send never carries the dead-end claim", () => {
    expect("guidedEscalation" in chatBodyFor("q", [], history, sel)).toBe(false);
  });
});

describe("manual readiness is scoped to the committed sources", () => {
  const status = { manufacturer: "ABB", model: "ACS355", running: false, sourceState: "ready" as const, readySourceDocId: "exact" };
  const exact = { docId: "exact", enabledByDefault: true, matchState: "verified" as const, readiness: { canChat: true } };

  it("binds ready to the very document supplied to the next send", () => {
    expect(currentReadyManualId(status, [exact])).toBe("exact");
    expect(currentReadyManualId(status, [{ ...exact, docId: "different" }])).toBeNull();
    expect(currentReadyManualId(status, [{ ...exact, enabledByDefault: false }])).toBeNull();
    expect(currentReadyManualId(status, [{ ...exact, readiness: { canChat: false } }])).toBeNull();
  });
});

describe("every way the Hub sends a chat question", () => {
  const HOST = readFileSync(new URL("./hub-host.tsx", import.meta.url), "utf8");
  const start = HOST.indexOf("const hooks: HostHooks = {");
  const hooksObject = HOST.slice(start, HOST.indexOf("\n  };", start));
  /** The body of `const <name> = useCallback(` up to its end. */
  const callback = (name: string) => {
    const at = HOST.indexOf(`const ${name} = useCallback(`);
    expect(at, name).toBeGreaterThan(0);
    return HOST.slice(at, HOST.indexOf("\n  }, [", at));
  };

  it("posts to the chat route from exactly one place, send()", () => {
    expect(HOST.match(/\/chat\/`/g)).toHaveLength(1);
    expect(callback("send")).toContain("/chat/`");
  });

  // #5746 (Mike, 2026-11-26): the Hub asks the chat route nothing about the manual. A question
  // asked while the project's manual is prepared gets the route's reply, as on main.
  it("sends no manual-wait request and handles no manual refusal", () => {
    expect(callback("send")).toContain('headers: { "Content-Type": "application/json", "x-mira-progress": "1" }');
    for (const word of ["x-mira-manual-wait", "manual_not_ready", "manual_unavailable", "manualWait"]) expect(HOST).not.toContain(word);
  });

  // r6 F7: Try again on a send the detail/scope queue paused goes through the composer, and a new
  // send retires it before it posts.
  it("a send that starts retires the queue's paused Try again first", () => {
    const send = callback("send");
    const retire = send.indexOf("setSendPaused(false);");
    expect(retire).toBeGreaterThan(0);
    expect(retire).toBeLessThan(send.indexOf("/chat/`"));
  });

  it("gives the shell its checked composer send and offers no first-run chips", () => {
    expect(start).toBeGreaterThan(0);
    expect(hooksObject).toMatch(/\n    onComposerSend,\n/);
    expect(hooksObject).toContain("groundingLine:");
    expect(HOST).not.toMatch(/suggestChips/);
  });
});

describe("identityConfirmBody (#6085)", () => {
  it("sends the ticked number", () => {
    expect(identityConfirmBody({ manufacturer: "Siemens", model: "TP700", offeredNumber: "6AV2124-0GC01-0AX0", confirmedNumber: "6AV2124-0GC01-0AX0" }))
      .toEqual({ manufacturer: "Siemens", model: "TP700", confirmedNumber: "6AV2124-0GC01-0AX0" });
  });
  it("never sends a number that was only offered", () => {
    expect(identityConfirmBody({ manufacturer: "Siemens", model: "TP700", offeredNumber: "6AV2124-0GC01-0AX0" }))
      .toEqual({ manufacturer: "Siemens", model: "TP700" });
  });
  it("control: keeps the catalog number as before", () => {
    expect(identityConfirmBody({ manufacturer: "SMC", model: "SS5Y3", catalogNumber: "DUW01302" }))
      .toEqual({ manufacturer: "SMC", model: "SS5Y3", catalogNumber: "DUW01302" });
  });
});

it("#6319: creates a fresh chat for the route's notebook before that notebook hydrates", () => {
  const notebooks = [{ id: "project-a" }, { id: "project-b" }] as HubNotebook[];
  const mint = () => "new-thread";
  expect(newChatUnderRoute("?notebook=project-b&thread=old", notebooks, mint))
    .toEqual({ notebookId: "project-b", threadId: "new-thread" });
  expect(newChatUnderRoute("?notebook=unknown", notebooks, mint)).toBeNull();
  expect(newChatUnderRoute("", notebooks, mint)).toBeNull();
});
