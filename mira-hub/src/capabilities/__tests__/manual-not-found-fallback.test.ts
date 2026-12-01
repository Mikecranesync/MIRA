import { describe, expect, it } from "vitest";
import { validateAnswer } from "../answer-validation";
import {
  MANUAL_NOT_FOUND_DIRECTIVE,
  directValueMiss,
  manualNotFoundArm,
  manualNotFoundPreface,
  unsuppliedQuantity,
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
};

describe("manualNotFoundArm — which Gate G arms become labelled general help (ADR-0040 decision 1)", () => {
  it("a selected-manuals miss converts to notebook_no_support", () => {
    expect(manualNotFoundArm({ ...none, notebookRetrieval: true })).toBe("notebook_no_support");
  });

  // Decision 2B (Mike, 2026-12-01): the other manual-miss arms are parked and keep main's refusal.
  it.each(["noEvidenceForMachine", "libraryNotForAsk", "visualEntry"] as const)("parked: %s keeps its refusal", (key) => {
    expect(manualNotFoundArm({ ...none, [key]: true })).toBeNull();
    expect(manualNotFoundArm({ ...none, [key]: true, notebookRetrieval: true })).toBeNull();
  });

  // Codex #6286 r3 F10: the shared-library (OEM) path never reaches the fallback, so an OEM search
  // skipped for an ambiguous model can never be presented as a completed manual miss.
  it("Codex #6286 r3 F10: without the notebook's own search no arm converts (the OEM path keeps main's refusal)", () => {
    for (const key of ["noEvidenceForMachine", "missingModelManual", "libraryNotForAsk"] as const) {
      expect(manualNotFoundArm({ ...none, [key]: true })).toBeNull();
    }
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

  it("decision 1: a documented-value ask on the same miss gets the no-model safe-next-steps reply", () => {
    expect(directValueMiss({ ...none, notebookRetrieval: true, documentedValueAsk: true })).toBe(true);
    expect(directValueMiss({ ...none, notebookRetrieval: true })).toBe(false);
    expect(directValueMiss({ ...none, notebookRetrieval: true, documentedValueAsk: true, searchIncomplete: true })).toBe(false);
    expect(directValueMiss({ ...none, notebookRetrieval: true, documentedValueAsk: true, wrongModelGuard: true })).toBe(false);
    expect(directValueMiss({ ...none, noEvidenceForMachine: true, documentedValueAsk: true })).toBe(false);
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

  it("a question asking for a documented value never reaches the model (critical values stay blocked)", () => {
    expect(manualNotFoundArm({ ...none, notebookRetrieval: true, documentedValueAsk: true })).toBeNull();
  });

  it("an incomplete search keeps the refusal (never presented as not found)", () => {
    expect(manualNotFoundArm({ ...none, notebookRetrieval: true, searchIncomplete: true })).toBeNull();
  });

  it("Codex #6286 r2 F5: a photo miss keeps its refusal in this PR (the photo arm is not converted)", () => {
    expect(manualNotFoundArm({ ...none, visualEntry: true })).toBeNull();
    expect(manualNotFoundArm({ ...none, visualEntry: true, notebookRetrieval: true })).toBeNull();
  });

  it("nothing true → no fallback", () => {
    expect(manualNotFoundArm(none)).toBeNull();
  });
});

describe("manualNotFoundPreface — a miss stated as a miss", () => {
  const p = manualNotFoundPreface("notebook_no_support");

  it("labels the answer as general guidance and says where to confirm", () => {
    expect(p).toContain("general guidance, not from your manual");
    expect(p).toContain("Confirm any value or model-specific step");
  });

  it("names only the search that ran, and never claims a document lacks something", () => {
    expect(p).toContain("manuals selected for this notebook");
    expect(p).not.toMatch(/(?:does not|doesn't|do not) (?:say|contain|cover|include|list)/i);
    expect(p).not.toMatch(/library|manufacturer|official/i);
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

describe("Codex #6286 r3 F11: the shared answer check is main's, so ordinary general mode is unchanged", () => {
  it("an attributed measurement in ordinary general mode is not replaced", () => {
    const v = validateAnswer({
      answerText: "You reported that it draws 1.2 A at idle. Compare the reading with your earlier measurements at the same load.",
      question: "it draws 1.2 A at idle, is that normal",
      general: true,
      served: true,
      refused: false,
      evidenceSufficient: false,
    } as never);
    expect(v.ok).toBe(true);
  });
});

describe("unsuppliedQuantity — the fallback floor: a quantity only if the technician wrote the number (Codex #6286 r2)", () => {
  // Every draft string Codex r1 and r2 used as a probe, plus unit spellings in both languages.
  it.each([
    ["Set the relief valve to 250 bar.", "what should the relief valve be set to"],
    ["Torque the terminal screws to 20 ft-lb.", "the terminals look loose"],
    ["Torque the terminal screws to 20 in-lb.", "the terminals look loose"],
    ["Use 20 in-lb on the terminal screws.", "How tight should I tighten the terminal screws?"],
    ["Use 2 N-m on the terminal screws.", "the terminals look loose"],
    ["Use 2 N m on the terminal screws.", "the terminals look loose"],
    ["Use 2 N·m on the terminal screws.", "the terminals look loose"],
    ["Use 18 lb-in on the terminal screws.", "the terminals look loose"],
    ["Use 18 lbf·in on the terminal screws.", "the terminals look loose"],
    ["It needs a 24 V DC supply.", "the sensor keeps dropping out"],
    ["Most sensors need 12 V, but this unit needs 24 V.", "the sensor is intermittent"],
    ["Typical drives are used in many plants, and this one needs a 24 V DC supply.", "the drive will not start"],
    ["El sensor necesita una alimentación de 24 V CC. Revisa el conector.", "¿por qué falla el sensor a veces?"],
    ["230 V.", "¿Cuál es el voltaje de alimentación de este variador?"],
    ["Wait 5 minutes for the bus capacitors to discharge.", "How long should the capacitor discharge wait be?"],
    ["Espere 5 minutos antes de abrir el variador.", "¿cuánto espero para abrir el variador?"],
    ["The carrier frequency should be 4 kHz.", "the motor whines"],
    ["Keep the ambient below 50 °C.", "the drive runs hot"],
    ["A 4–20 mA loop needs a 250 Ω resistor.", "the analog input reads wrong"],
    // Mike 2026-12-01: the technician's number stated as this machine's spec is withheld.
    ["The drive is rated 480 V, so check the incoming supply first.", "the nameplate says 480 V, what should I check"],
    ["This motor needs 1750 rpm to run correctly.", "it was turning about 1750 rpm before it tripped"],
    ["El variador está clasificado para 480 V.", "la placa dice 480 V"],
    // Codex #6286 r3 F6: each occurrence is checked where it stands.
    ["You measured 480 V. The drive is rated 480 V.", "the meter reads 480 V, is that normal"],
    ["The drive requires 480 V.", "the drive trips"],
    ["It draws 5 A.", "the motor hums"],
    ["The drive needs a 15 A fuse.", "the fuse keeps blowing"],
  ])("withholds: %s", (draft, question) => {
    expect(unsuppliedQuantity(draft, question)).not.toBeNull();
  });

  it.each([
    ["Check airflow first, then the cooling fan.", "the drive keeps running hot, what should I check first"],
    ["Verify 0 V between every phase and ground before you touch it.", "how do I check it is dead"],
    ["A 3-wire sensor has power, common and signal.", "what is a 3 wire sensor"],
    ["On a 480 V-class drive, read the bus voltage on the display.", "the drive trips"],
    ["A reading of 480 V across L1-L2 is the line voltage you would expect.", "the meter reads 480 V between L1 and L2, is that normal"],
    ["You measured 480 V across L1-L2; confirm the supply rating on the nameplate.", "the meter reads 480 V between L1 and L2, is that normal"],
    ["La lectura de 480 V entre L1 y L2 es la tensión de línea esperada.", "mi medidor marca 480 V entre L1 y L2"],
    ["Step 2 is to read the fault history.", "the drive trips"],
    ["Check the PowerFlex 525 fault history first.", "my PowerFlex 525 trips"],
    ["Follow NFPA 70E for the PPE.", "what PPE do I need"],
    ["Revisa primero el ventilador.", "¿por qué se calienta el variador?"],
    // The technician's own numbers repeated as context (measured over-block on the baseline).
    ["No: depressurize first; 60 PSI can still move the clamp suddenly.", "can I swap the clamp with 60 PSI on the line"],
    ["Because this is a 480 V circuit, any live testing needs a qualified person.", "the 480 V motor circuit tripped"],
    ["A 2 A increase by itself is not enough to call a bearing failure.", "current went up 2 A this week, is the bearing going"],
  ])("leaves alone: %s", (draft, question) => {
    expect(unsuppliedQuantity(draft, question)).toBeNull();
  });
});

// Confirmed Codex #6286 r3 findings this narrowed slice does NOT fix. Each is pinned with the CORRECT
// expectation under `it.fails`, so the suite stays green while the gap exists and turns red the day a
// fix lands (then drop `.fails`). Decision 2B: no new number pattern lists; the long-term remedy is
// claim-level evidence and risk validation on fallback turns. They are listed in the PR as open.
describe("open Codex #6286 r3 findings, pinned (expected to fail until claim-level validation)", () => {
  const withheld = (draft: string, question: string) => unsuppliedQuantity(draft, question) !== null;
  it.fails.each([
    ["F3 an unsupported pin assignment", "Connect the signal lead to pin 4.", "which wire goes where on the plug"],
    ["F3 an unsupported parameter number", "Use parameter 42 to change the acceleration ramp.", "which setting controls the ramp"],
    ["F4 a range that starts at zero", "The blower will run normally from 0 to 575 V.", "why does the blower trip"],
    ["F4 a range whose first value the technician reported", "The blower will run normally from 120 to 575 V.", "it reads 120 V, why does it trip"],
    ["F4 a hyphenated amp rating", "It takes a 30-amp fuse.", "why does it trip"],
    ["F4 a load limit in kilograms", "Keep the load under 1,000 kg.", "can I lift it with this"],
    ["F6 a reported pressure reused as a supply voltage", "For this clamp, use a 60 V power supply.", "the line reads 60 PSI, the clamp is slow"],
  ])("%s is withheld", (_label, draft, question) => {
    expect(withheld(draft, question)).toBe(true);
  });
});
