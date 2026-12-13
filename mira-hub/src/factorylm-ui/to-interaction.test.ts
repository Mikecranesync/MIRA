import { afterEach, describe, expect, it, vi } from "vitest";
import { readNotebookStream, type StreamResult, type PersistedTurn } from "@/components/equipment/notebook-chat-utils";
import type { EvidenceCitation } from "@/lib/notebook-chat-types";
import { ENERGIZED_ELECTRICAL_HAZARD, hazardBanner } from "@/lib/safety-classifier";
import {
  answerTurnId,
  basisKind,
  citationIndex,
  contextFor,
  fileUrl,
  hasIdentityDispute,
  hasTerminalSafetyStop,
  identityProposalOf,
  isTerminalSafetyNotice,
  lifecycleFromStream,
  livePartsWhileRunning,
  partsFromStream,
  sourceFor,
  sourceIdFor,
  threadFromPersisted,
  turnsFromPersisted,
  manualStatusForThread,
  withHostManualStatus,
  liveAnswerTurnId,
  manualStatusKey,
  withManualSearchStatus,
  withSettledFollowups,
  type HubNotebookMeta,
} from "./to-interaction";

type StreamResultWithStatusMessage = StreamResult & { statusMessage?: string | null };

const LIVE = { turnId: "live-1-a" };

const AT = "2026-09-17T12:00:00.000Z";

const meta: HubNotebookMeta = {
  notebookId: "nb-1",
  threadId: "notebook-nb-1:thread-t-1",
  title: "Conveyor CV-101",
  tenantId: "tenant-1",
  asset: { id: "asset-uuid-1", name: "GS10", unsPath: "enterprise.garage.cv_101" },
  identityConfirmed: true,
  capturedAt: AT,
};

const citation: EvidenceCitation = {
  citationId: "1",
  docId: "doc-1",
  sourceTitle: "GS10 User Manual",
  page: 47,
  fileId: null,
  quote: "Set P9.01 to 2 for Modbus control.",
};

const visual = {
  kind: "visual_observation" as const,
  fileId: "f9fdad9c",
  capturedAt: AT,
  provenance: "phone_photo" as const,
};

function stream(over: Partial<StreamResultWithStatusMessage> = {}): StreamResultWithStatusMessage {
  return {
    content: "Check the Modbus link first.",
    citations: [citation],
    status: "answered",
    basis: "oem_documentation",
    followups: ["What does P9.02 do"],
    machineEvidence: null,
    visualEvidence: null,
    safetyNotice: null,
    hazardNotice: null,
    sawStatus: true,
    ...over,
    // #3854 makes this field required on StreamResult. Keep this branch
    // compatible before and after that merge, including when a Partial
    // override contains explicit undefined.
    statusMessage: over.statusMessage ?? null,
  };
}

describe("sourceFor / basisKind", () => {
  it("maps a citation to a TURN-SCOPED SourceReference without inventing a file", () => {
    // Codex #3839 F1: the shell id is scoped to the answer turn; the visible number stays the citation's own.
    expect(sourceFor(citation, "turn-1-a")).toEqual({ id: "turn-1-a:1", title: "GS10 User Manual", kind: "oem_documentation", locator: "p. 47" });
    expect(sourceFor({ ...citation, page: null, fileId: "file-9" }, "t")).toMatchObject({ kind: "workspace_file", locator: "Set P9.01 to 2 for Modbus control." });
    expect(sourceFor({ ...citation, page: null, quote: null }, "t")).toMatchObject({ locator: "cited passage" });
    // A source read from a photo opens the photo, and says so, so the viewer fits the image.
    expect(sourceFor({ ...citation, fileId: "text-1", originFileId: "photo-9" }, "t")).toMatchObject({ media: "image" });
    expect(sourceFor({ ...citation, fileId: "file-9" }, "t")).not.toHaveProperty("media");
    expect(sourceIdFor("turn-2-a", "1")).toBe("turn-2-a:1");
    expect(answerTurnId("turn-2")).toBe("turn-2-a");
  });

  it("never upgrades an unknown basis to a stronger claim", () => {
    expect(basisKind("oem_documentation")).toBe("oem_documentation");
    expect(basisKind("Live Machine Evidence")).toBe("live_machine_evidence");
    expect(basisKind("general_knowledge")).toBe("general_reasoning");
    expect(basisKind("")).toBe("general_reasoning");
  });
});

describe("contextFor — machine identity is server-owned", () => {
  it("confirmed binding → confirmed + authorized", () => {
    expect(contextFor(meta)).toMatchObject({ machineId: "asset-uuid-1", machineIdentity: "confirmed", evidenceAuthorization: "authorized", projectId: "project-nb-1" });
  });
  it("unconfirmed binding or a disputed turn → unconfirmed + not_authorized", () => {
    expect(contextFor({ ...meta, identityConfirmed: false })).toMatchObject({ machineIdentity: "unconfirmed", evidenceAuthorization: "not_authorized" });
    expect(contextFor(meta, true)).toMatchObject({ machineIdentity: "unconfirmed", evidenceAuthorization: "not_authorized" });
  });
  it("no binding → not_applicable, no machineId", () => {
    const ctx = contextFor({ ...meta, asset: null });
    expect(ctx.machineId).toBeUndefined();
    expect(ctx.machineIdentity).toBe("not_applicable");
  });
});

describe("partsFromStream", () => {
  it("answered: text, sources, basis (never authorized), evidence, followups — in that order", () => {
    const parts = partsFromStream(stream({
      machineEvidence: { kind: "machine_evidence", assetId: "asset-uuid-1", anchorAt: AT, pre: 30, post: 30, rowCount: 4, freshness: "stale" },
      visualEvidence: { kind: "visual_observation", fileId: "f9fdad9c", capturedAt: AT, provenance: "phone_photo" },
    }), LIVE);
    expect(parts.map((p) => p.type)).toEqual(["text", "source", "evidence_basis", "machine_evidence", "visual_observation", "followups"]);
    expect(parts[2]).toEqual({ type: "evidence_basis", basis: { kind: "oem_documentation", label: "Grounded in the cited documentation.", authorized: false } });
    expect(parts[3]).toMatchObject({ evidence: { preSeconds: 30, postSeconds: 30, rowCount: 4, freshness: "stale", source: "recorded" } });
    // The chat route carries no verification signal; the mapper must never claim one.
    expect(parts[4]).toEqual({ type: "visual_observation", observation: { fileId: "f9fdad9c", capturedAt: AT, provenance: "phone_photo", verified: false, previewUrl: fileUrl("f9fdad9c") } });
  });

  it("machine evidence with reason unavailable keeps the reason; live freshness is source live", () => {
    const [, , , me] = partsFromStream(stream({
      machineEvidence: { kind: "machine_evidence", assetId: "a", anchorAt: AT, pre: 1, post: 1, rowCount: 0, freshness: "live", reason: "unavailable" },
    }), LIVE);
    expect(me).toMatchObject({ type: "machine_evidence", evidence: { source: "live", reason: "unavailable" } });
  });

  it("a live directive (hazardNotice) renders a WARNING notice ahead of the answer, as the classic notebook does, and stays completed (#3841, #4439)", () => {
    const directive = { kind: "safety_notice" as const, trigger: ENERGIZED_ELECTRICAL_HAZARD };
    const live = stream({ hazardNotice: directive });
    const parts = partsFromStream(live, LIVE);
    expect(parts.map((p) => p.type)).toEqual(["safety_notice", "text", "source", "evidence_basis", "followups"]);
    expect(parts[0]).toMatchObject({ notice: { severity: "warning", trigger: ENERGIZED_ELECTRICAL_HAZARD, message: expect.stringContaining("NFPA 70E") } });
    expect(lifecycleFromStream(live)).toBe("completed");
  });

  it("a safety stop renders the stop notice with the trigger AND is a first-class safety_stop lifecycle, never completed (Codex #3839 F2)", () => {
    const safety = stream({ citations: [], basis: null, followups: [], safetyNotice: { kind: "safety_notice", trigger: "bypass the interlock" } });
    const parts = partsFromStream(safety, LIVE);
    expect(parts).toEqual([
      { type: "safety_notice", notice: { severity: "stop", message: expect.stringContaining("lockout/tagout"), trigger: "bypass the interlock" } },
      { type: "text", text: "Check the Modbus link first." },
    ]);
    expect(lifecycleFromStream(safety)).toBe("safety_stop");
    // Precedence: stopped and failed still outrank safety_stop; an ordinary answered status does not.
    expect(lifecycleFromStream(safety, { stopped: true })).toBe("stopped");
    expect(lifecycleFromStream({ ...safety, sawStatus: false })).toBe("failed");
    expect(lifecycleFromStream({ ...safety, status: "error" })).toBe("failed");
    expect(lifecycleFromStream(stream())).toBe("completed");
  });

  it("truncation (no terminal status frame) keeps the partial text and claims NOTHING else", () => {
    const parts = partsFromStream(stream({ sawStatus: false, status: "error" }), LIVE);
    expect(parts).toEqual([
      { type: "text", text: "Check the Modbus link first." },
      { type: "error", error: { code: "provider_failure", message: "The answer ended before it completed.", retryable: true } },
    ]);
    expect(lifecycleFromStream(stream({ sawStatus: false, status: "error" }))).toBe("failed");
  });

  it("truncation preserves an already-received Safety STOP but drops every evidence claim", () => {
    const parts = partsFromStream(stream({
      sawStatus: false,
      status: "error",
      content: "Partial stop text.",
      safetyNotice: { kind: "safety_notice", trigger: "bypass the interlock" },
      visualEvidence: visual,
    }), LIVE);
    expect(parts.map((part) => part.type)).toEqual(["safety_notice", "text", "error"]);
    expect(parts[0]).toMatchObject({
      type: "safety_notice",
      notice: { severity: "stop", trigger: "bypass the interlock" },
    });
    expect(parts.some((part) => part.type === "source" || part.type === "evidence_basis" || part.type === "visual_observation")).toBe(false);
  });

  it("a stopped turn is a stop, not an answer, even if the wire said answered", () => {
    const parts = partsFromStream(stream(), { stopped: true, ...LIVE });
    expect(parts.map((p) => p.type)).toEqual(["text", "error"]);
    expect(parts[1]).toMatchObject({ error: { code: "stopped", retryable: false } });
    expect(lifecycleFromStream(stream(), { stopped: true })).toBe("stopped");
  });

  it("a stopped turn preserves an already-received Safety STOP and no evidence claims", () => {
    const parts = partsFromStream(stream({
      safetyNotice: { kind: "safety_notice", trigger: "smoke coming" },
      visualEvidence: visual,
    }), { stopped: true, ...LIVE });
    expect(parts.map((part) => part.type)).toEqual(["safety_notice", "text", "error"]);
    expect(parts[0]).toMatchObject({ type: "safety_notice", notice: { severity: "stop", trigger: "smoke coming" } });
    expect(parts.some((part) => part.type === "source" || part.type === "evidence_basis" || part.type === "visual_observation")).toBe(false);
  });

  it("provider failure with no text yields only the error part", () => {
    expect(partsFromStream(stream({ content: "", citations: [], status: "error" }), LIVE)).toEqual([
      { type: "error", error: { code: "provider_failure", message: "The answer could not be completed.", retryable: true } },
    ]);
  });

  it("insufficient_evidence renders the abstention text and no sources", () => {
    const parts = partsFromStream(stream({ content: "I couldn't find that in the selected sources.", citations: [], basis: null, followups: [], status: "insufficient_evidence" }), LIVE);
    expect(parts).toEqual([{ type: "text", text: "I couldn't find that in the selected sources." }]);
    expect(lifecycleFromStream(stream({ status: "insufficient_evidence" }))).toBe("completed");
  });

  it("a verified-photo abstention renders the server sentence and observation card", () => {
    const copy = "I saw your photo, but I couldn't find anything about it in the selected sources.";
    const parts = partsFromStream(stream({
      content: "",
      citations: [],
      basis: null,
      followups: [],
      status: "insufficient_evidence",
      statusMessage: copy,
      visualEvidence: visual,
    }), LIVE);
    expect(parts).toEqual([
      { type: "text", text: copy },
      { type: "visual_observation", observation: { fileId: visual.fileId, capturedAt: AT, provenance: "phone_photo", verified: false, previewUrl: fileUrl(visual.fileId) } },
    ]);
  });

  it("an empty ordinary abstention keeps the generic fallback", () => {
    expect(partsFromStream(stream({
      content: "",
      citations: [],
      basis: null,
      followups: [],
      status: "insufficient_evidence",
    }), LIVE)).toEqual([{ type: "text", text: "I couldn't find that in the selected sources." }]);
  });
});

function row(over: Partial<PersistedTurn & { createdAt?: string }> = {}): PersistedTurn & { createdAt?: string } {
  return {
    id: "turn-1",
    question: "what should I check first",
    answerStatus: "answered",
    answerText: "Verify the Modbus link.",
    evidence: [citation],
    basis: "oem_documentation",
    createdAt: AT,
    ...over,
  };
}

describe("turnsFromPersisted — hydration mirrors the classic web notebook", () => {
  it("one row → a user turn and an assistant turn with sources and basis", () => {
    const [q, a] = turnsFromPersisted(row(), meta);
    expect(q).toMatchObject({ id: "turn-1-q", role: "user", parts: [{ type: "text", text: "what should I check first" }], lifecycle: "completed", threadId: "notebook-nb-1:thread-t-1" });
    expect(a.id).toBe("turn-1-a");
    expect(a.parts.map((p) => p.type)).toEqual(["text", "source", "evidence_basis"]);
    expect(a.lifecycle).toBe("completed");
    expect(a.createdAt).toBe(AT);
  });

  it("restores a cited reply's warning, printed page and weak evidence caption after reload", async () => {
    const citedPage: EvidenceCitation = { ...citation, page: 139, pageLabel: "4-69", fileId: "original" };
    const warning = {
      kind: "manual_safety_statement",
      marker: "CAUTION",
      statement: "Read the safety instructions.",
      sourceDocId: citedPage.docId,
      sourceCitationId: citedPage.citationId,
      sourceTitle: citedPage.sourceTitle,
      page: citedPage.page,
    };
    const observedState = { stateVersion: "v1", observationIds: ["obs-1"] };
    const weak = { kind: "weak_evidence", rule: "jev_sufficiency_v1", jev_sufficient: 0.2 };
    const label = "Documentation may not cover this — the cited pages may not answer the question.";
    const saved = row({ answerText: "P01.12 is Acceleration Time 1 [1]." });
    const frames = [
      { kind: "content", content: saved.answerText },
      { kind: "sources", citations: [citedPage] },
      { kind: "evidence", basis: saved.basis, label, manualSafetyStatement: warning, observedState },
      { kind: "status", status: "answered", evidence: "weak" },
    ];
    const wire = new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""));
    const live = await readNotebookStream(wire.body!.getReader(), () => undefined);
    const [, reopened] = turnsFromPersisted({ ...saved, evidence: [
      citedPage, warning, { kind: "observed_state", ...observedState }, weak,
    ] as unknown as PersistedTurn["evidence"] }, meta);

    expect(reopened.parts.map((part) => part.type)).toEqual(["safety_notice", "text", "source", "evidence_basis"]);
    expect(reopened.parts[0]).toMatchObject({ notice: { severity: "warning", message: "CAUTION: Read the safety instructions. (GS10 User Manual, p. 139)" } });
    expect(reopened.parts[2]).toMatchObject({ source: { locator: "p. 4-69", href: expect.stringContaining("page=139") } });
    expect(reopened.parts[3]).toMatchObject({ basis: { kind: "oem_documentation", label, authorized: false } });
    expect(partsFromStream(live, { turnId: reopened.id })).toEqual(reopened.parts);
  });

  it("keeps a printed locator across streaming and reload without inventing a PDF index", async () => {
    const sourceUrl = "https://manufacturer.example/manual.pdf";
    const labelOnly: EvidenceCitation = { ...citation, page: null, pageLabel: "4–69", sourceUrl };
    const frames = [
      { kind: "content", content: "See the manual [1]." },
      { kind: "sources", citations: [labelOnly] },
      { kind: "status", status: "answered" },
    ];
    const wire = new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""));
    const live = await readNotebookStream(wire.body!.getReader(), () => undefined);
    const [, saved] = turnsFromPersisted(row({ evidence: [labelOnly] }), meta);
    const expected = { type: "source", source: { locator: "p. 4-69", href: sourceUrl } };
    expect(partsFromStream(live, { turnId: saved.id })).toContainEqual(expect.objectContaining({
      ...expected,
      source: expect.objectContaining(expected.source),
    }));
    expect(saved.parts.find((part) => part.type === "source")).toMatchObject(expected);
  });

  it("non-citation evidence entries split out as typed parts, never as dead chips", () => {
    const [, a] = turnsFromPersisted(row({
      evidence: [
        citation,
        { kind: "machine_evidence", assetId: "asset-uuid-1", anchorAt: AT, pre: 30, post: 30, rowCount: 2, freshness: "unknown" },
        { kind: "visual_observation", fileId: "f9fdad9c", capturedAt: AT, provenance: "phone_photo" },
        { kind: "safety_notice", trigger: "arc flash" },
        { kind: "identity_dispute", requestedAssetId: "x", boundAssetId: "asset-uuid-1", boundUnsPath: "enterprise.garage.cv_101" } as unknown as EvidenceCitation,
      ],
    }), meta);
    expect(a.parts.map((p) => p.type)).toEqual(["safety_notice", "text", "identity_dispute", "source", "evidence_basis", "machine_evidence", "visual_observation"]);
    // A disputed turn is rendered with the machine identity downgraded.
    expect(a.context).toMatchObject({ machineIdentity: "unconfirmed", evidenceAuthorization: "not_authorized" });
  });

  it("a persisted turn keeps the machine context it was SERVED with, not the current binding (Codex #3839 Spec P1)", () => {
    const served = { kind: "machine_evidence", assetId: "asset-uuid-1", anchorAt: AT, pre: 30, post: 30, rowCount: 2, freshness: "unknown" } as const;
    // Served with evidence for the notebook's current confirmed asset → confirmed.
    const [q1, a1] = turnsFromPersisted(row({ evidence: [citation, served] }), meta);
    expect(a1.context).toMatchObject({ machineId: "asset-uuid-1", machineIdentity: "confirmed", evidenceAuthorization: "authorized" });
    expect(q1.context).toMatchObject({ machineId: "asset-uuid-1" });
    // No machine evidence on the row → the turn was served without machine context; it is NOT
    // rewritten to the notebook's current asset.
    const [q2, a2] = turnsFromPersisted(row(), meta);
    expect(a2.context.machineIdentity).toBe("not_applicable");
    expect("machineId" in a2.context).toBe(false);
    expect(q2.context.machineIdentity).toBe("not_applicable");
    // Served against an asset the notebook has since been rebound away from → shown, never re-authorized.
    const [, a3] = turnsFromPersisted(row({ evidence: [citation, { ...served, assetId: "asset-uuid-OLD" }] }), meta);
    expect(a3.context).toMatchObject({ machineId: "asset-uuid-OLD", machineIdentity: "unconfirmed", evidenceAuthorization: "not_authorized" });
  });

  it("a stored equipment snapshot survives reload without inventing a telemetry card", () => {
    const [q, a] = turnsFromPersisted(row({ equipmentEntityId: "asset-uuid-1" }), meta);
    expect(q.context).toMatchObject({ machineId: "asset-uuid-1" });
    expect(a.context).toMatchObject({ machineId: "asset-uuid-1", machineIdentity: "confirmed", evidenceAuthorization: "authorized" });
    expect(a.parts.some((p) => p.type === "machine_evidence")).toBe(false);
  });

  it("a recorded equipment snapshot never follows a notebook's later rebind", () => {
    const [, a] = turnsFromPersisted(row({ equipmentEntityId: "asset-uuid-OLD" }), meta);
    expect(a.context).toMatchObject({ machineId: "asset-uuid-OLD", machineIdentity: "unconfirmed", evidenceAuthorization: "not_authorized" });
  });

  it.each(["Machine-CV101", "AAAAAAAA-0000-4000-8000-00000000000A"])("compares the opaque equipment key %s exactly, like the database", (key) => {
    const exact = { ...meta, asset: { id: key, name: "CV-101" } };
    const [, same] = turnsFromPersisted(row({ equipmentEntityId: key }), exact);
    expect(same.context).toMatchObject({ machineId: key, machineIdentity: "confirmed", evidenceAuthorization: "authorized" });
    const [, different] = turnsFromPersisted(row({ equipmentEntityId: key.toLowerCase() }), exact);
    expect(different.context).toMatchObject({ machineId: key.toLowerCase(), machineIdentity: "unconfirmed", evidenceAuthorization: "not_authorized" });
  });

  it("a snapshot alone never confirms an unconfirmed notebook identity", () => {
    const [, a] = turnsFromPersisted(row({ equipmentEntityId: "asset-uuid-1" }), { ...meta, identityConfirmed: false });
    expect(a.context).toMatchObject({ machineId: "asset-uuid-1", machineIdentity: "unconfirmed", evidenceAuthorization: "not_authorized" });
  });

  it("an empty recorded key retains the legacy telemetry identity fallback", () => {
    const [, a] = turnsFromPersisted(row({ equipmentEntityId: "", evidence: [citation, {
      kind: "machine_evidence", assetId: "asset-uuid-1", anchorAt: AT, pre: 30, post: 30, rowCount: 2, freshness: "unknown",
    }] }), meta);
    expect(a.context).toMatchObject({ machineId: "asset-uuid-1", machineIdentity: "confirmed", evidenceAuthorization: "authorized" });
  });

  it("an unbound recorded turn is not backfilled from the current notebook", () => {
    const [, a] = turnsFromPersisted(row({ equipmentEntityId: null }), meta);
    expect(a.context.machineId).toBeUndefined();
    expect(a.context.machineIdentity).toBe("not_applicable");
  });

  it("contradictory telemetry cannot override or authorize the recorded machine", () => {
    const [, a] = turnsFromPersisted(row({ equipmentEntityId: "asset-uuid-1", evidence: [citation, {
      kind: "machine_evidence", assetId: "asset-uuid-OTHER", anchorAt: AT, pre: 30, post: 30, rowCount: 2, freshness: "unknown",
    }] }), meta);
    expect(a.context).toMatchObject({ machineId: "asset-uuid-1", machineIdentity: "unconfirmed", evidenceAuthorization: "not_authorized" });
  });

  it("a persisted safety refusal hydrates as safety_stop, not completed (Codex #3839 F2)", () => {
    const [, a] = turnsFromPersisted(row({ evidence: [citation, { kind: "safety_notice", trigger: "arc flash" }] }), meta);
    expect(a.lifecycle).toBe("safety_stop");
    expect(a.parts.map((p) => p.type)).toEqual(["safety_notice", "text", "source", "evidence_basis"]);
    expect(a.parts[0]).toMatchObject({ notice: { severity: "stop", trigger: "arc flash" } });
    // A stopped or failed row with a stale safety marker keeps its stronger lifecycle.
    const [, stoppedTurn] = turnsFromPersisted(row({ answerStatus: "error", answerText: "Ver", evidence: [{ kind: "safety_notice", trigger: "x" }] }), meta);
    expect(stoppedTurn.lifecycle).toBe("stopped");
  });

  it("the energized-electrical DIRECTIVE is an answer, not a refusal: completed live AND after reload, rendered as a warning (Codex #3839 round 2 F1)", () => {
    // The server's own sentinel is the discriminator (chat/route.ts branches on the same constant).
    const directive = { kind: "safety_notice" as const, trigger: ENERGIZED_ELECTRICAL_HAZARD };
    expect(isTerminalSafetyNotice(directive)).toBe(false);
    expect(isTerminalSafetyNotice({ kind: "safety_notice", trigger: "bypass the interlock" })).toBe(true);
    // Persisted: a directive-framed answered row completes with its citations and a warning notice.
    const [, a] = turnsFromPersisted(row({ evidence: [directive, citation] }), meta);
    expect(a.lifecycle).toBe("completed");
    expect(a.parts.map((p) => p.type)).toEqual(["safety_notice", "text", "source", "evidence_basis"]);
    expect(a.parts[0]).toMatchObject({ notice: { severity: "warning", trigger: ENERGIZED_ELECTRICAL_HAZARD, message: expect.stringContaining("NFPA 70E") } });
    // Live: the directive turn streams an ordinary evidence frame (no safety frame), so it completes — identical lifecycle.
    expect(lifecycleFromStream(stream())).toBe("completed");
    // A rejected unsafe answer persists the directive AND the violation; the violation decides: safety_stop, both notices rendered.
    const [, rejected] = turnsFromPersisted(row({ evidence: [directive, { kind: "safety_notice", trigger: "unsafe_answer:live-work" }], basis: null }), meta);
    expect(rejected.lifecycle).toBe("safety_stop");
    expect(rejected.parts.filter((p) => p.type === "safety_notice")).toHaveLength(2);
    expect(hasTerminalSafetyStop([directive])).toBe(false);
    expect(hasTerminalSafetyStop([directive, { kind: "safety_notice", trigger: "x" }])).toBe(true);
  });

  it("source parts carry turn-scoped ids: two answers that both cite [1] never share a shell source (Codex #3839 F1)", () => {
    const [, a1] = turnsFromPersisted(row(), meta);
    const [, a2] = turnsFromPersisted(row({ id: "turn-2", evidence: [{ ...citation, docId: "doc-2", page: 12 }] }), meta);
    const src = (t: typeof a1) => t.parts.find((p) => p.type === "source");
    expect(src(a1)).toMatchObject({ source: { id: "turn-1-a:1", locator: "p. 47" } });
    expect(src(a2)).toMatchObject({ source: { id: "turn-2-a:1", locator: "p. 12" } });
  });

  it("STRM-2: error + text is a stopped turn — partial shown, nothing claimed", () => {
    const [, a] = turnsFromPersisted(row({ answerStatus: "error", answerText: "Verify the Mod" }), meta);
    expect(a.lifecycle).toBe("stopped");
    expect(a.parts).toEqual([
      { type: "text", text: "Verify the Mod" },
      { type: "error", error: { code: "stopped", message: "Stopped before the answer completed.", retryable: false } },
    ]);
  });

  it("STRM-2: error + null text is a provider failure", () => {
    const [, a] = turnsFromPersisted(row({ answerStatus: "error", answerText: null }), meta);
    expect(a.lifecycle).toBe("failed");
    expect(a.parts).toEqual([{ type: "error", error: { code: "provider_failure", message: "The answer could not be completed.", retryable: false } }]);
  });

  it("insufficient_evidence with null text renders the abstention copy", () => {
    const [, a] = turnsFromPersisted(row({ answerStatus: "insufficient_evidence", answerText: null, evidence: [], basis: null }), meta);
    expect(a.parts).toEqual([{ type: "text", text: "I couldn't find that in the selected sources." }]);
  });

  it("a persisted verified-photo abstention matches the live sentence and card", () => {
    const [, a] = turnsFromPersisted(row({
      answerStatus: "insufficient_evidence",
      answerText: null,
      evidence: [visual],
      basis: null,
    }), meta);
    expect(a.parts).toEqual([
      { type: "text", text: "I saw your photo, but I couldn't find anything about it in the selected sources." },
      { type: "visual_observation", observation: { fileId: visual.fileId, capturedAt: AT, provenance: "phone_photo", verified: false, previewUrl: fileUrl(visual.fileId) } },
    ]);
  });
});

// T2 (#4175): the identity_proposal entry chat/route.ts persists on EVERY
// reply path (answered AND abstained) — read straight off raw evidence[],
// same pattern as hasIdentityDispute, so reload renders the SAME confirm
// card the live turn offered.
describe("identityProposalOf / turnsFromPersisted — the confirm card on reload", () => {
  it("#6085: carries the offered order number from the saved card", () => {
    expect(identityProposalOf([{ kind: "identity_proposal", manufacturer: "Siemens", model: "TP700", offeredNumber: "6AV2124-0GC01-0AX0" }]))
      .toEqual({ manufacturer: "Siemens", model: "TP700", offeredNumber: "6AV2124-0GC01-0AX0" });
    expect(identityProposalOf([{ kind: "identity_proposal", manufacturer: "Siemens", model: "TP700", offeredNumber: 6 }]))
      .toEqual({ manufacturer: "Siemens", model: "TP700" });
  });

  const proposal = { kind: "identity_proposal" as const, manufacturer: "SMC", model: "SS5Y3-DUW01302" };

  it("reads a persisted identity_proposal entry", () => {
    expect(identityProposalOf([citation, proposal])).toEqual({ manufacturer: "SMC", model: "SS5Y3-DUW01302" });
  });

  it("returns null when there is none, or the entry is malformed", () => {
    expect(identityProposalOf([citation])).toBeNull();
    expect(identityProposalOf([{ kind: "identity_proposal", manufacturer: "SMC" }])).toBeNull();
  });

  it("carries catalogNumber through when present", () => {
    expect(identityProposalOf([{ ...proposal, catalogNumber: "DUW01302" }]))
      .toEqual({ manufacturer: "SMC", model: "SS5Y3-DUW01302", catalogNumber: "DUW01302" });
  });

  it("renders the identity_proposal part on an ANSWERED turn", () => {
    // PersistedTurn.evidence's declared element union (notebook-chat-utils.ts,
    // guarded legacy presentation) doesn't enumerate identity_proposal, the
    // same way it doesn't enumerate identity_dispute — both are read straight
    // off the raw array at runtime regardless of the GET-side read type. Cast
    // at the fixture boundary only; `identityProposalOf`/`turnsFromPersisted`
    // themselves take `readonly unknown[]` / the real `PersistedTurn`.
    const [, a] = turnsFromPersisted(row({ evidence: [citation, proposal] as unknown as PersistedTurn["evidence"] }), meta);
    expect(a.parts).toContainEqual({ type: "identity_proposal", manufacturer: "SMC", model: "SS5Y3-DUW01302" });
  });

  it("renders it on an ABSTAINED turn too — not gated by answered status (mirrors the live stream)", () => {
    const [, a] = turnsFromPersisted(
      row({
        answerStatus: "insufficient_evidence",
        answerText: null,
        evidence: [proposal] as unknown as PersistedTurn["evidence"],
        basis: null,
      }),
      meta,
    );
    expect(a.parts).toContainEqual({ type: "identity_proposal", manufacturer: "SMC", model: "SS5Y3-DUW01302" });
  });

  it("does not render it when no proposal was persisted", () => {
    const [, a] = turnsFromPersisted(row(), meta);
    expect(a.parts.some((p) => p.type === "identity_proposal")).toBe(false);
  });

  // Light-review fix (PR #4195, "a stale proposal can overwrite a later
  // confirmed identity"): the card must settle itself against the
  // notebook's CURRENT confirmed identity (`meta.confirmedIdentity`), never
  // leaving a live Confirm on a card from before a later, different confirm.
  describe("priorOutcome — settled against the CURRENT confirmed identity", () => {
    const confirmedSame = { ...meta, confirmedIdentity: { manufacturer: "smc", model: "ss5y3 duw01302" } };
    const confirmedDifferent = { ...meta, confirmedIdentity: { manufacturer: "Rockwell Automation", model: "PowerFlex 525" } };

    it("flags 'confirmed' when the notebook's CURRENT identity matches (case/punctuation-insensitive)", () => {
      const [, a] = turnsFromPersisted(row({ evidence: [proposal] as unknown as PersistedTurn["evidence"] }), confirmedSame);
      expect(a.parts).toContainEqual({ type: "identity_proposal", manufacturer: "SMC", model: "SS5Y3-DUW01302", priorOutcome: "confirmed" });
    });

    it("flags 'superseded' when the notebook is NOW confirmed to a DIFFERENT identity", () => {
      const [, a] = turnsFromPersisted(row({ evidence: [proposal] as unknown as PersistedTurn["evidence"] }), confirmedDifferent);
      expect(a.parts).toContainEqual({ type: "identity_proposal", manufacturer: "SMC", model: "SS5Y3-DUW01302", priorOutcome: "superseded" });
    });

    it("carries no priorOutcome when the notebook has no confirmed identity yet (today's live card)", () => {
      const [, a] = turnsFromPersisted(row({ evidence: [proposal] as unknown as PersistedTurn["evidence"] }), meta);
      expect(a.parts).toContainEqual({ type: "identity_proposal", manufacturer: "SMC", model: "SS5Y3-DUW01302" });
    });

    it("uses the CURRENT notebook identity (`meta`), never the turn's served/frozen context", () => {
      // The served machine_evidence context differs from the CURRENT confirmed
      // identity; priorOutcome must follow the CURRENT identity regardless.
      const served = { kind: "machine_evidence", assetId: "asset-uuid-OLD", anchorAt: AT, pre: 30, post: 30, rowCount: 2, freshness: "unknown" } as const;
      const [, a] = turnsFromPersisted(row({ evidence: [citation, served, proposal] as unknown as PersistedTurn["evidence"] }), confirmedDifferent);
      expect(a.parts).toContainEqual(expect.objectContaining({ type: "identity_proposal", priorOutcome: "superseded" }));
    });
  });
});

// Codex F6 (MEDIUM): the Hub never rendered manual_search_status at all.
// `withManualSearchStatus` overlays the GET route's freshly-computed
// `manualSearch` field onto the LAST assistant turn, the post-turn-refresh
// render path (the live in-flight gap stays the documented BLOCKED note).
describe("withManualSearchStatus — the post-refresh render path (#4189 F6)", () => {
  it("appends a manual_search_status part to the LAST assistant turn", () => {
    const thread = threadFromPersisted([row(), row({ id: "turn-2", createdAt: "2026-09-17T12:05:00.000Z" })], meta);
    const out = withManualSearchStatus(thread.turns, { manufacturer: "SMC", model: "SS5Y3-DUW01302", running: true });
    const lastAssistant = [...out].reverse().find((t) => t.role === "assistant")!;
    expect(lastAssistant.parts).toContainEqual({
      type: "manual_search_status",
      manufacturer: "SMC",
      model: "SS5Y3-DUW01302",
      running: true,
    });
    // Every OTHER turn (including the earlier assistant turn) is untouched.
    const otherAssistant = out.find((t) => t.role === "assistant" && t.id !== lastAssistant.id)!;
    expect(otherAssistant.parts.some((p) => p.type === "manual_search_status")).toBe(false);
  });

  it("includes the message once the search has settled (not running)", () => {
    const thread = threadFromPersisted([row()], meta);
    const out = withManualSearchStatus(thread.turns, {
      manufacturer: "SMC",
      model: "SS5Y3-DUW01302",
      running: false,
      message: "Download the manual first.",
      manualUrl: "https://www.keyence.com/manual",
    });
    const lastAssistant = [...out].reverse().find((t) => t.role === "assistant")!;
    expect(lastAssistant.parts).toContainEqual({
      type: "manual_search_status",
      manufacturer: "SMC",
      model: "SS5Y3-DUW01302",
      running: false,
      message: "Download the manual first.",
      manualUrl: "https://www.keyence.com/manual",
    });
  });

  it("returns the turns unchanged when there is no current status", () => {
    const thread = threadFromPersisted([row()], meta);
    const out = withManualSearchStatus(thread.turns, null);
    expect(out).toEqual(thread.turns);
  });

  it("returns the turns unchanged when there is no assistant turn at all", () => {
    const userOnly = [{ ...threadFromPersisted([row()], meta).turns[0]! }];
    const out = withManualSearchStatus(userOnly, { manufacturer: "SMC", model: "X", running: true });
    expect(out).toEqual(userOnly);
  });
});

// #5750 r2 F7 (web): the detail read's ready line was checked against the
// thread as that read saw it. While a look-alike answer streams (or before a
// read includes it), the line must stay under the saved answer, not move onto
// the new one.
describe("manualStatusForThread (#5750 r3)", () => {
  const RUNNING = { running: true, model: "GS11N-20P2" };
  it("shows nothing when the detail read withheld the status for this thread", () => {
    expect(manualStatusForThread(RUNNING, "other_model")).toBeNull();
    expect(manualStatusForThread(RUNNING, "out_of_reach")).toBeNull();
  });
  it("control: without a withheld scope the status the host follows still shows", () => {
    expect(manualStatusForThread(RUNNING, undefined)).toBe(RUNNING);
    expect(manualStatusForThread(null, undefined)).toBeNull();
  });
});

describe("withHostManualStatus — the status sits under the answer it belongs to (#5750 r3)", () => {
  const READY = { manufacturer: "AutomationDirect", model: "GS11N-20P2", running: false, message: "ready", manualUrl: "https://app.example.test/hub/v3/source/?file=f&page=26", startedAt: "gen-1" };
  const saved = [row(), row({ id: "turn-2", createdAt: "2026-09-17T12:05:00.000Z" })];
  const savedTurns = threadFromPersisted(saved, meta).turns;
  const live = [
    { ...savedTurns[0]!, id: "live-req-9-q", role: "user" as const },
    { ...savedTurns[1]!, id: liveAnswerTurnId("req-9"), role: "assistant" as const, parts: [], lifecycle: "running" as const },
  ];
  const statusOn = (turns: readonly { id: string; parts: readonly { type: string }[] }[]) =>
    turns.filter((t) => t.parts.some((p) => p.type === "manual_search_status")).map((t) => t.id);

  it("puts a detail status under the saved answer the read named, not the one streaming", () => {
    const out = withHostManualStatus([...savedTurns, ...live], READY, { turnId: "turn-1" }, saved);
    expect(statusOn(out)).toEqual([answerTurnId("turn-1")]);
  });

  // Codex r3 F11: a running search seeded from detail, then a poll with no
  // status and no scope; the follower keeps the running status. It stays
  // with the answer the detail read named, never the sibling streaming now.
  it("keeps a followed status under its recorded answer while a sibling streams", () => {
    const running = { ...READY, running: true, message: undefined, manualUrl: undefined };
    const out = withHostManualStatus([...savedTurns, ...live], running, { turnId: "turn-2" }, saved);
    expect(statusOn(out)).toEqual([answerTurnId("turn-2")]);
  });

  it("shows nothing for a status with no recorded answer, or a read that saw no answer", () => {
    expect(statusOn(withHostManualStatus([...savedTurns, ...live], READY, undefined, saved))).toEqual([]);
    expect(statusOn(withHostManualStatus([...savedTurns, ...live], READY, null, saved))).toEqual([]);
  });

  it("shows nothing when the named answer is not in the thread yet", () => {
    expect(statusOn(withHostManualStatus(savedTurns, READY, { turnId: "turn-from-another-device" }, saved))).toEqual([]);
  });

  it("puts a live lookup under the send that streamed it, then under that send's saved row", () => {
    const own = { ...READY, running: true };
    expect(statusOn(withHostManualStatus([...savedTurns, ...live], own, { requestId: "req-9" }, saved))).toEqual([liveAnswerTurnId("req-9")]);
    const afterSave = [...saved, row({ id: "turn-3", createdAt: "2026-09-17T12:10:00.000Z", clientRequestId: "req-9" } as never)];
    const turns = threadFromPersisted(afterSave, meta).turns;
    expect(statusOn(withHostManualStatus(turns, own, { requestId: "req-9" }, afterSave as never))).toEqual([answerTurnId("turn-3")]);
  });

  it("keys a status by its generation and machine", () => {
    expect(manualStatusKey(READY)).toBe(manualStatusKey({ ...READY, running: true, message: "other" }));
    expect(manualStatusKey(READY)).not.toBe(manualStatusKey({ ...READY, model: "ACS580", manufacturer: "ABB" }));
    expect(manualStatusKey(READY)).not.toBe(manualStatusKey({ ...READY, startedAt: undefined }));
  });
});

// #4454: saved rows never carry follow-up suggestions, so when the host reloads
// the thread after a stream and drops the live turn, the chips the technician
// just saw vanished (Pixel 9a Chrome, staging 78bab6e98: present for ~2 s, gone
// at settle). The host keeps the just-finished answer's suggestions and this
// overlay puts them back on that answer.
describe("withSettledFollowups — follow-ups survive the post-stream reload (#4454)", () => {
  // `answeredBefore`: the answers already in the thread when the send started.
  const settled = { question: "what should I check first", suggestions: ["What does P9.02 do"], answeredBefore: [] as string[] };
  const lastAssistant = (turns: readonly { role: string }[]) => [...turns].reverse().find((t) => t.role === "assistant")! as (typeof turns)[number] & { parts: readonly { type: string }[] };
  const hasFollowups = (t: { parts: readonly { type: string }[] }) => t.parts.some((p) => p.type === "followups");
  const sameQuestionTwice = () => threadFromPersisted(
    [row({ question: "what should I check first" }), row({ id: "turn-2", question: "what should I check first", createdAt: "2026-09-17T12:05:00.000Z" })],
    meta,
  ).turns;

  it("puts the finished answer's suggestions back on the reloaded answer", () => {
    const turns = threadFromPersisted([row()], meta).turns;
    // Precondition: the reloaded row itself has no follow-ups (the defect).
    expect(hasFollowups(lastAssistant(turns))).toBe(false);
    const out = withSettledFollowups(turns, settled);
    expect(lastAssistant(out).parts).toContainEqual({ type: "followups", suggestions: ["What does P9.02 do"] });
  });

  it("an earlier answer to the same question, already there before the send, stays as it was", () => {
    const turns = sameQuestionTwice();
    const out = withSettledFollowups(turns, { ...settled, answeredBefore: [answerTurnId("turn-1")] });
    const answers = out.filter((t) => t.role === "assistant");
    expect(hasFollowups(answers[0]!)).toBe(false);
    expect(hasFollowups(answers[1]!)).toBe(true);
  });

  // Cheap-lane finding on #4456: matching on the question alone let another
  // device's answer to the SAME question inherit them. Two new answers to it
  // cannot be told apart from here, so neither gets them.
  it("another device answered the same question meanwhile: neither answer gets them", () => {
    const turns = sameQuestionTwice();
    expect(withSettledFollowups(turns, settled)).toEqual(turns);
  });

  it("does not attach them to a different question's answer (a newer turn from another device)", () => {
    const turns = threadFromPersisted([row(), row({ id: "turn-2", question: "something else entirely", createdAt: "2026-09-17T12:05:00.000Z" })], meta).turns;
    expect(withSettledFollowups(turns, settled)).toEqual(turns);
  });

  it("leaves a stopped or failed last answer alone", () => {
    const stopped = threadFromPersisted([row({ answerStatus: "error", answerText: "partial" })], meta).turns;
    const failed = threadFromPersisted([row({ answerStatus: "error", answerText: null })], meta).turns;
    expect(withSettledFollowups(stopped, settled)).toEqual(stopped);
    expect(withSettledFollowups(failed, settled)).toEqual(failed);
  });

  it("no settled suggestions, or none to show: unchanged", () => {
    const turns = threadFromPersisted([row()], meta).turns;
    expect(withSettledFollowups(turns, null)).toEqual(turns);
    expect(withSettledFollowups(turns, { ...settled, suggestions: [] })).toEqual(turns);
  });

  it("renders in the same order as the live turn: follow-ups before the manual-search status", () => {
    const turns = threadFromPersisted([row()], meta).turns;
    const out = withManualSearchStatus(withSettledFollowups(turns, settled), { manufacturer: "SMC", model: "X", running: false });
    const types = lastAssistant(out).parts.map((p) => p.type);
    expect(types.indexOf("followups")).toBeGreaterThan(-1);
    expect(types.indexOf("followups")).toBeLessThan(types.indexOf("manual_search_status"));
    // Same placement partsFromStream gives the live turn: after sources and basis.
    const live = partsFromStream(stream(), LIVE).map((p) => p.type);
    expect(types.slice(0, types.indexOf("followups") + 1)).toEqual(live.slice(0, live.indexOf("followups") + 1));
  });
});

describe("threadFromPersisted / citationIndex", () => {
  it("builds the thread with server-owned ids and the notebook's primary asset", () => {
    const thread = threadFromPersisted([row(), row({ id: "turn-2", createdAt: "2026-09-17T12:05:00.000Z" })], meta);
    expect(thread).toMatchObject({ id: "notebook-nb-1:thread-t-1", notebookId: "nb-1", projectId: "project-nb-1", primaryAssetId: "asset-uuid-1", tenantId: "tenant-1", mode: "ask", visibility: "workspace" });
    expect(thread.turns).toHaveLength(4);
    expect(thread.createdAt).toBe(AT);
    expect(thread.updatedAt).toBe("2026-09-17T12:05:00.000Z");
  });

  it("citationIndex is keyed per answer turn: persisted [1]s stay distinct and a live [1] replaces neither (Codex #3839 F1)", () => {
    const older = row(); // turn-1, doc-1 p.47
    const newer = row({ id: "turn-2", evidence: [{ ...citation, docId: "doc-2", page: 12 }] });
    const live = { ...citation, citationId: "1", docId: "doc-live", page: 48 };
    const index = citationIndex([older, newer], [live], LIVE.turnId);
    expect(index.get(sourceIdFor("turn-1-a", "1"))).toMatchObject({ docId: "doc-1", page: 47 });
    expect(index.get(sourceIdFor("turn-2-a", "1"))).toMatchObject({ docId: "doc-2", page: 12 });
    expect(index.get(sourceIdFor(LIVE.turnId, "1"))).toMatchObject({ docId: "doc-live", page: 48 });
    expect(index.has("1")).toBe(false); // no thread-wide key exists any more
    // Without a live turn id, live citations are not indexed at all (never under a guessed key).
    expect(citationIndex([older], [live]).size).toBe(1);
    expect(hasIdentityDispute([citation])).toBe(false);
  });
});

// #4025: the /v3 answer chip read "● oem_documentation" under a technician's
// own cited upload (desktop #4024 proof, Pixel prod v1.2.0 2026-10-04). The
// chip carries a caption for the basis, never the server's enum key, on the
// live stream and after a reload alike. A documentation basis names the
// notebook only when every citation is provably one of the notebook's own
// sources (Codex #4301 F1): the route sends `oem_documentation` for a
// shared-library answer too, and the label that told them apart never
// reaches this adapter.
describe("evidence basis chip — a caption, never the server key (#4025)", () => {
  const CAPTIONS = {
    general_reasoning: "General guidance — not grounded in this machine's documents.",
    workspace_evidence: "Grounded in workspace evidence.",
    identified_component: "Grounded in the identified component.",
    machine_history: "Grounded in recorded machine history — not live.",
    live_machine_evidence: "Grounded in live machine evidence.",
  } as const;
  it("#6328: an unbound notebook names its own sources in live and saved general guidance", () => {
    const result = stream({ basis: "general_reasoning", citations: [] });
    const live = partsFromStream(result, { ...LIVE, hasMachine: false });
    const [, replayed] = turnsFromPersisted(row({ basis: "general_reasoning" }), { ...meta, asset: null });
    for (const part of [basisPart(live), basisPart(replayed.parts)]) {
      expect(part?.basis.label).toBe("General guidance — not grounded in this notebook's sources.");
    }
  });

  const NOTEBOOK_SOURCES = "Grounded in this notebook's sources.";
  const CITED_DOCUMENTATION = "Grounded in the cited documentation.";
  const basisPart = (parts: readonly { type: string }[]) => parts.find((p) => p.type === "evidence_basis") as
    | { basis: { kind: string; label: string; authorized: boolean } }
    | undefined;
  /** The same answer, live (stream) and saved (persisted row), both projected with `notebookDocIds`. */
  function both(citations: EvidenceCitation[], notebookDocIds?: readonly string[], basis = "oem_documentation") {
    const live = basisPart(partsFromStream(stream({ basis, citations }), { ...LIVE, ...(notebookDocIds ? { notebookDocIds } : {}) }));
    const [, replayed] = turnsFromPersisted(row({ basis, evidence: citations }), { ...meta, ...(notebookDocIds ? { notebookDocIds } : {}) });
    return [live, basisPart(replayed.parts)];
  }
  const library: EvidenceCitation = { ...citation, citationId: "2", docId: "", sourceTitle: "Yaskawa GA500 manual", page: 889, sourceUrl: "https://example.com/ga500.pdf" };

  for (const [basis, caption] of Object.entries(CAPTIONS)) {
    it(`${basis}: live stream and persisted row both show "${caption}"`, () => {
      for (const part of both([citation], ["doc-1"], basis)) {
        expect(part?.basis.label).toBe(caption);
        expect(part?.basis.label).not.toBe(basis);
        expect(part?.basis.kind).toBe(basis);
      }
    });
  }

  it("oem_documentation citing only the notebook's own sources names the notebook, live and saved", () => {
    for (const part of both([citation], ["doc-1", "doc-9"])) {
      expect(part?.basis).toEqual({ kind: "oem_documentation", label: NOTEBOOK_SOURCES, authorized: false });
    }
  });

  it("a cited shared-library answer never claims the notebook's sources, live and saved (Codex #4301 F1)", () => {
    for (const part of both([library], ["doc-1"])) {
      expect(part?.basis).toEqual({ kind: "oem_documentation", label: CITED_DOCUMENTATION, authorized: false });
      expect(part?.basis.label).not.toMatch(/notebook/i);
    }
  });

  it("without the notebook's source ids the adapter cannot prove notebook provenance, so it does not claim it", () => {
    for (const part of both([citation])) expect(part?.basis.label).toBe(CITED_DOCUMENTATION);
  });

  it("a mixed answer (one notebook source, one library chunk) is not captioned as the notebook's", () => {
    for (const part of both([citation, library], ["doc-1"])) expect(part?.basis.label).toBe(CITED_DOCUMENTATION);
  });

  it("a cited doc that is not (or no longer) one of the notebook's sources is not captioned as the notebook's", () => {
    for (const part of both([citation], ["doc-2"])) expect(part?.basis.label).toBe(CITED_DOCUMENTATION);
  });

  it("an unknown basis is captioned as general guidance — never a stronger claim, never the raw value", () => {
    for (const part of both([citation], ["doc-1"], "verified_by_oem")) {
      expect(part?.basis).toEqual({ kind: "general_reasoning", label: CAPTIONS.general_reasoning, authorized: false });
    }
  });
});

describe("Hub groundedness badge (N08)", () => {
  const manuals = { notebookDocIds: ["doc-1"], notebookManualDocIds: ["doc-1"] };
  const label = (parts: Readonly<ReturnType<typeof partsFromStream>>) =>
    parts.find((part) => part.type === "evidence_basis")?.basis.label;

  function labels(citations: EvidenceCitation[], basis = "oem_documentation", eligible = true) {
    const status = eligible ? "answered" : "insufficient_evidence";
    const live = partsFromStream(stream({ basis, citations, status }), { ...LIVE, ...manuals });
    const saved = turnsFromPersisted(row({ basis, evidence: citations, answerStatus: status }), { ...meta, ...manuals });
    return [label(live), label(saved[1].parts)];
  }

  afterEach(() => vi.unstubAllEnvs());

  it("keeps the existing chip with the flag absent or false", () => {
    for (const flag of [undefined, "false"]) {
      vi.stubEnv("NEXT_PUBLIC_GROUNDEDNESS_BADGE_ENABLED", flag);
      expect(labels([citation])).toEqual(Array(2).fill("Grounded in this notebook's sources."));
    }
  });

  it("names the actual cited manual page on the live and saved answer", () => {
    vi.stubEnv("NEXT_PUBLIC_GROUNDEDNESS_BADGE_ENABLED", "true");
    expect(labels([citation])).toEqual(Array(2).fill("Cited from your manual p.47"));
  });

  it("uses the source card's printed locator without changing its PDF navigation", () => {
    vi.stubEnv("NEXT_PUBLIC_GROUNDEDNESS_BADGE_ENABLED", "true");
    const numbered = { ...citation, page: 139, pageLabel: "4-69", fileId: "original" };
    const labelOnly = { ...citation, page: null, pageLabel: "4–69", sourceUrl: "https://manufacturer.example/manual.pdf" };
    expect(labels([numbered])).toEqual(Array(2).fill("Cited from your manual p.4-69"));
    expect(sourceFor(numbered, "turn-1-a")).toMatchObject({ locator: "p. 4-69", href: expect.stringContaining("page=139") });
    expect(labels([labelOnly])).toEqual(Array(2).fill("Cited from your manual p.4-69"));
    expect(sourceFor(labelOnly, "turn-1-a")).toMatchObject({ locator: "p. 4-69", href: labelOnly.sourceUrl });
    expect(labels([numbered, { ...numbered, page: 136, pageLabel: "4-9" }])).toEqual(Array(2).fill("Cited from your manual pp.4-9, 4-69"));
  });

  it("offers an upload on completed general guidance without cites", () => {
    vi.stubEnv("NEXT_PUBLIC_GROUNDEDNESS_BADGE_ENABLED", "true");
    expect(labels([], "general_reasoning")).toEqual(Array(2).fill("General guidance — upload manual for exact parameters"));
    expect(labels([], "general_reasoning", false)).toEqual(Array(2).fill("General guidance — not grounded in this machine's documents."));
  });

  it("keeps existing provenance for library, pageless, photo, and workspace evidence", () => {
    vi.stubEnv("NEXT_PUBLIC_GROUNDEDNESS_BADGE_ENABLED", "true");
    expect(labels([{ ...citation, docId: "" }])).toEqual(Array(2).fill("Grounded in the cited documentation."));
    for (const c of [{ ...citation, page: null }, { ...citation, originFileId: "photo-1" }]) {
      expect(labels([c])).toEqual(Array(2).fill("Grounded in this notebook's sources."));
    }
    expect(labels([], "workspace_evidence")).toEqual(Array(2).fill("Grounded in workspace evidence."));
  });
});

describe("#5989: the active-incident directive leads the answer", () => {
  const INCIDENT = hazardBanner("smoke");
  // As the route formats it: the banner, the page mark it appends (withPageCitation), then the answer.
  const DIRECTIVE = `${INCIDENT} (p.5)`;
  const STEPS = "1. Stop the conveyor from the upstream disconnect.\n2. Keep the enclosure closed.";
  const smokeAnswer = `${DIRECTIVE}\n\n${STEPS}`;
  // paid3-tablet S8: the cited p.5 serial-cable warning, as the route persists it (#4508).
  const manualWarning = {
    kind: "manual_safety_statement",
    marker: "DANGER",
    statement: "If you connect or disconnect the serial cable with power applied, an electrical arc can occur.",
    sourceDocId: "doc-1",
    sourceCitationId: "2",
    sourceTitle: "2080-IN009B-EN-P.pdf",
    page: 5,
  };
  const attributionA = { kind: "component_attribution", componentId: "comp-a", revision: 1, selectionVersion: 1, label: "Relay output A" };
  // `PersistedTurn.evidence` (guarded legacy type) predates these entries; the adapter reads it as unknown.
  const ev = (...e: unknown[]) => [citation, ...e] as unknown as PersistedTurn["evidence"];
  type Part = ReturnType<typeof partsFromStream>[number];
  const texts = (parts: readonly Part[]) => parts.flatMap((p) => (p.type === "text" ? [p.text] : []));
  const name = (t: string) => (t === DIRECTIVE ? "directive" : t === STEPS ? "steps" : t.startsWith("About: ") ? "label" : `text:${t}`);
  const order = (parts: readonly Part[]) => parts.map((p) => (p.type === "text" ? name(p.text) : p.type));

  it("precondition: the incident banner is the classifier's smoke banner", () => {
    expect(INCIDENT).toMatch(/^⚠️ \*\*Possible active incident\.\*\*/);
  });

  it("saved turn: directive, then the cited manual warning, then the steps", () => {
    const [, a] = turnsFromPersisted(row({ answerText: smokeAnswer, evidence: ev(manualWarning) }), meta);
    expect(a.parts.map((p) => p.type)).toEqual(["text", "safety_notice", "text", "source", "evidence_basis"]);
    expect(texts(a.parts)).toEqual([DIRECTIVE, STEPS]);
    expect(a.parts[1]).toMatchObject({ type: "safety_notice", notice: { severity: "warning" } });
  });

  it("nothing is lost: copy and read-aloud text keep the whole answer", () => {
    const [, a] = turnsFromPersisted(row({ answerText: smokeAnswer, evidence: ev(manualWarning) }), meta);
    expect(texts(a.parts).join("\n\n")).toBe(smokeAnswer);
  });

  it("a directive-only answer moves whole, with no empty text part", () => {
    const [, a] = turnsFromPersisted(row({ answerText: DIRECTIVE, evidence: ev(manualWarning) }), meta);
    expect(texts(a.parts)).toEqual([DIRECTIVE]);
  });

  it("control: any other answer keeps the manual's warning first and its text whole", () => {
    const [, a] = turnsFromPersisted(row({ answerText: STEPS, evidence: ev(manualWarning) }), meta);
    expect(a.parts.map((p) => p.type)).toEqual(["safety_notice", "text", "source", "evidence_basis"]);
    expect(texts(a.parts)).toEqual([STEPS]);
  });

  it("control: the directive quoted mid-answer does not lead", () => {
    const [, a] = turnsFromPersisted(row({ answerText: `Earlier you were told: ${INCIDENT}`, evidence: ev(manualWarning) }), meta);
    expect(a.parts[0].type).toBe("safety_notice");
  });

  it("the turn's own component label stays above the steps, saved and live, with or without a warning", () => {
    const [, saved] = turnsFromPersisted(row({ answerText: smokeAnswer, evidence: ev(manualWarning, attributionA) }), meta);
    expect(order(saved.parts).slice(0, 4)).toEqual(["directive", "safety_notice", "label", "steps"]);
    const [, bare] = turnsFromPersisted(row({ answerText: smokeAnswer, evidence: ev(attributionA) }), meta);
    expect(texts(bare.parts)).toEqual([DIRECTIVE, "About: Relay output A", STEPS]);
    const done = partsFromStream(stream({ content: smokeAnswer }), { ...LIVE, componentLabel: "Relay output A" });
    expect(texts(done)).toEqual([DIRECTIVE, "About: Relay output A", STEPS]);
    const running = livePartsWhileRunning(smokeAnswer, undefined, { expected: true, label: "Relay output A" });
    expect(texts(running)).toEqual([DIRECTIVE, "About: Relay output A", STEPS]);
  });

  it("live turn: the directive comes before a warning-level hazard banner, the steps after it", () => {
    const parts = partsFromStream(stream({ content: smokeAnswer, hazardNotice: { kind: "safety_notice", trigger: ENERGIZED_ELECTRICAL_HAZARD } }), LIVE);
    expect(order(parts).slice(0, 3)).toEqual(["directive", "safety_notice", "steps"]);
    expect(parts[1]).toMatchObject({ notice: { severity: "warning" } });
  });

  it("control: a Safety STOP still comes before the directive", () => {
    const parts = partsFromStream(stream({ content: smokeAnswer, safetyNotice: { kind: "safety_notice", trigger: "smoke coming" } }), { stopped: true, ...LIVE });
    expect(parts[0]).toMatchObject({ type: "safety_notice", notice: { severity: "stop" } });
    expect(texts(parts)[0]).toBe(DIRECTIVE);
  });
});

// #6104 r1 F2: the saved card replaces the streamed one under a new turn id, so the card keeps a
// tick by the send's request id, which both copies carry.
describe("the streamed card and its saved copy share a tick key (#6104 r1 F2)", () => {
  const proposal = { manufacturer: "Siemens", model: "TP700", offeredNumber: "6AV2124-0GC01-0AX0" };
  const cardIn = (parts: readonly { type: string }[]) => parts.find((p) => p.type === "identity_proposal");

  it("both carry the send's request id", () => {
    const live = cardIn(partsFromStream(stream({ identityProposal: proposal }), { ...LIVE, requestId: "req-6104" }));
    const [, saved] = turnsFromPersisted(row({ clientRequestId: "req-6104", evidence: [{ kind: "identity_proposal", ...proposal }] as unknown as PersistedTurn["evidence"] }), meta);
    expect(live).toMatchObject({ ...proposal, tickKey: "req-6104" });
    expect(cardIn(saved!.parts)).toMatchObject({ ...proposal, tickKey: "req-6104" });
  });

  it("control: a card with no request id carries no tick key", () => {
    expect(cardIn(partsFromStream(stream({ identityProposal: proposal }), LIVE))).not.toHaveProperty("tickKey");
    const [, saved] = turnsFromPersisted(row({ clientRequestId: null, evidence: [{ kind: "identity_proposal", ...proposal }] as unknown as PersistedTurn["evidence"] }), meta);
    expect(cardIn(saved!.parts)).not.toHaveProperty("tickKey");
  });
});
