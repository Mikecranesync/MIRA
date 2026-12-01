import { describe, expect, it } from "vitest";
import { exactRatingMatch } from "../answer-validation";
import {
  MANUAL_NOT_FOUND_DIRECTIVE,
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
  it.each([
    ["notebookRetrieval", "notebook_no_support"],
    ["noEvidenceForMachine", "machine_no_evidence"],
    ["libraryNotForAsk", "library_other_model"],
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

  it("Codex #6286 r2 F5: a photo miss keeps its refusal in this PR (the photo arm is not converted)", () => {
    expect(manualNotFoundArm({ ...none, visualEntry: true })).toBeNull();
    expect(manualNotFoundArm({ ...none, visualEntry: true, notebookRetrieval: true })).toBeNull();
  });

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
