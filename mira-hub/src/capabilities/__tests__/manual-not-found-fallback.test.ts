import { describe, expect, it } from "vitest";
import { exactRatingMatch } from "../answer-validation";
import {
  MANUAL_NOT_FOUND_DIRECTIVE,
  asksForCriticalValue,
  manualNotFoundArm,
  manualNotFoundPreface,
  type GateGArmInputs,
} from "../manual-not-found-fallback";

const none: GateGArmInputs = {
  componentHold: false,
  componentScopeWithoutNotebook: false,
  libraryUnreachableForMachine: false,
  unidentifiedServiceDecline: false,
  photoPartLookup: false,
  photoPartCompatibility: false,
  libraryNotForAsk: false,
  libraryNotForAskDocumentedValue: false,
  declineForMachine: false,
  acquisitionText: false,
  unboundManualRequest: false,
  candidateAcquisitionText: false,
  missingModelManual: false,
  noEvidenceForMachine: false,
  visualEntry: false,
  wrongModelGuard: false,
  notebookRetrieval: false,
  documentedValueAsk: false,
  searchIncomplete: false,
  searchRan: true,
};

describe("manualNotFoundArm — which Gate G arms become labelled general help (ADR-0040 decision 1)", () => {
  it.each([
    ["notebookRetrieval", "notebook_no_support"],
    ["noEvidenceForMachine", "machine_no_evidence"],
    ["libraryNotForAsk", "library_other_model"],
    ["visualEntry", "photo_no_match"],
  ] as const)("%s alone converts to %s", (key, arm) => {
    expect(manualNotFoundArm({ ...none, [key]: true })).toBe(arm);
  });

  it.each([
    "componentHold",
    "componentScopeWithoutNotebook",
    "libraryUnreachableForMachine",
    "unidentifiedServiceDecline",
    "photoPartLookup",
    "photoPartCompatibility",
    "declineForMachine",
    "acquisitionText",
    "unboundManualRequest",
    "candidateAcquisitionText",
    "missingModelManual",
  ] as const)("%s keeps its refusal or question even when a convertible arm also holds", (key) => {
    expect(manualNotFoundArm({ ...none, [key]: true, noEvidenceForMachine: true, notebookRetrieval: true })).toBeNull();
  });

  it("another model's documented value is withheld; an ordinary question about it converts", () => {
    expect(manualNotFoundArm({ ...none, libraryNotForAsk: true, libraryNotForAskDocumentedValue: true })).toBeNull();
    expect(manualNotFoundArm({ ...none, libraryNotForAsk: true })).toBe("library_other_model");
  });

  it("a wrong-model guard is never answered around — whatever convertible arm also holds", () => {
    expect(manualNotFoundArm({ ...none, wrongModelGuard: true, notebookRetrieval: true })).toBeNull();
    expect(manualNotFoundArm({ ...none, wrongModelGuard: true, visualEntry: true, notebookRetrieval: true })).toBeNull();
    expect(manualNotFoundArm({ ...none, wrongModelGuard: true, libraryNotForAsk: true })).toBeNull();
    expect(manualNotFoundArm({ ...none, wrongModelGuard: true, noEvidenceForMachine: true })).toBeNull();
  });

  it("the library being unreachable outranks 'not found' — a failed search is never a miss", () => {
    expect(manualNotFoundArm({ ...none, libraryUnreachableForMachine: true, noEvidenceForMachine: true })).toBeNull();
  });

  it.each(["notebookRetrieval", "noEvidenceForMachine", "libraryNotForAsk", "visualEntry"] as const)(
    "a question asking for a documented value keeps the refusal on %s (critical values stay blocked)",
    (key) => {
      expect(manualNotFoundArm({ ...none, [key]: true, documentedValueAsk: true })).toBeNull();
    },
  );

  it.each(["notebookRetrieval", "noEvidenceForMachine", "libraryNotForAsk", "visualEntry"] as const)(
    "an incomplete search keeps the refusal on %s (never presented as not found)",
    (key) => {
      expect(manualNotFoundArm({ ...none, [key]: true, searchIncomplete: true })).toBeNull();
    },
  );

  it("nothing true → no fallback", () => {
    expect(manualNotFoundArm(none)).toBeNull();
  });
});

describe("manualNotFoundPreface — a miss stated as a miss", () => {
  const all = [
    manualNotFoundPreface("notebook_no_support"),
    manualNotFoundPreface("machine_no_evidence", { machine: "Siemens TP700 Comfort" }),
    manualNotFoundPreface("machine_no_evidence"),
    manualNotFoundPreface("library_other_model", { requestedModel: "PowerFlex 755", boundModel: "Allen-Bradley PowerFlex 525" }),
    manualNotFoundPreface("library_other_model"),
    manualNotFoundPreface("photo_no_match"),
  ];

  it("every preface labels the answer as general guidance and says where to confirm", () => {
    for (const p of all) {
      expect(p).toContain("general guidance, not from your manual");
      expect(p).toContain("Confirm any value or model-specific step");
    }
  });

  it("never claims a document lacks something — only that it was not found", () => {
    for (const p of all) expect(p).not.toMatch(/(?:does not|doesn't|do not) (?:say|contain|cover|include|list)/i);
  });

  it("names the machine and the models when known", () => {
    expect(all[1]).toContain("Siemens TP700 Comfort manual pages I have");
    expect(all[3]).toContain("for the Allen-Bradley PowerFlex 525, not the PowerFlex 755");
  });
});

describe("MANUAL_NOT_FOUND_DIRECTIVE", () => {
  it("keeps safety and honesty in force and forbids model-specific critical values and citations", () => {
    expect(MANUAL_NOT_FOUND_DIRECTIVE).toContain("every SAFETY and HONESTY instruction still applies in full");
    expect(MANUAL_NOT_FOUND_DIRECTIVE).toContain("Never state a model-specific value as fact");
    expect(MANUAL_NOT_FOUND_DIRECTIVE).toContain("what a fault or alarm code means on this model");
    expect(MANUAL_NOT_FOUND_DIRECTIVE).toContain("Never cite pages");
  });
});

describe("the exact-rating floor covers a requirement stated as fact (ADR-0040: critical values stay blocked)", () => {
  it.each([
    "It needs a 24 V DC supply.",
    "Typical drives are used in many plants, and this one needs a 24 V DC supply.",
    "The drive requires 480 V.",
    "This unit runs on 120 VAC.",
    "It requires at least 6 bar.",
    "It draws 5 A.",
    "It operates at 230 V.",
    "The drive needs a 15 A fuse.",
  ])("blocks %s", (s) => {
    expect(exactRatingMatch(s)).not.toBeNull();
  });

  it.each([
    "Check the 24 V control supply first.",
    "Most drives like this need a 24 V control supply.",
    "Read the supply voltage on the nameplate.",
    "It needs a new fuse.",
    "Measure the voltage with the panel locked out.",
    "You'll need 2 in-line fuses.",
    "The visit requires 5 a.m. access to the plant.",
    "Typical sensors require 24 V DC.",
  ])("leaves general guidance alone: %s", (s) => {
    expect(exactRatingMatch(s)).toBeNull();
  });
});

describe("Codex #6286 r1: photo arm needs a search; direct value asks keep the refusal", () => {
  it("a photo turn where no search ran keeps the refusal (F5)", () => {
    expect(manualNotFoundArm({ ...none, visualEntry: true, searchRan: false })).toBeNull();
    expect(manualNotFoundArm({ ...none, visualEntry: true, searchRan: true })).toBe("photo_no_match");
  });
  it.each([
    "what should the relief valve be set to",
    "¿Cuál es el voltaje de alimentación de este variador?",
    "how much torque on the terminal screws",
    "what size fuse does it take",
    "what is the carrier frequency setting",
    "¿qué presión de trabajo tiene la bomba?",
  ])("asks for a critical value: %s", (q) => {
    expect(asksForCriticalValue(q)).toBe(true);
  });
  it.each([
    "the drive keeps running hot, what should I check first",
    "how does a VFD work",
    "¿por qué se calienta el variador?",
    "what should I check when the conveyor stops",
    "what causes an overcurrent trip",
    "why is the motor making a grinding noise",
  ])("ordinary question, not a value ask: %s", (q) => {
    expect(asksForCriticalValue(q)).toBe(false);
  });
});
