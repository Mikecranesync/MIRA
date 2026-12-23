import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import {
  APPROVAL_STATE_VALUES,
  FieldSheetCard,
  PROVENANCE_TIER_VALUES,
  SAFETY_TIER_VALUES,
  SIGNAL_CLASS_VALUES,
  TRUST_STATE_VALUES,
  formatApprovalStateLabel,
  formatAudioDuration,
  formatProvenanceTierLabel,
  formatSafetyTierLabel,
  formatSignalClassLabel,
  formatVoiceConfidence,
  resolveEffectiveApprovalState,
  resolveSolverFlagSeverity,
  sanitizeCitationHref,
  shouldSuppressProcedureSteps,
  type FieldSheetCardProps,
} from "../index";

interface MountedCard {
  readonly container: HTMLDivElement;
  cleanup(): void;
}

const mounted: MountedCard[] = [];

function renderCard(props: FieldSheetCardProps): MountedCard {
  const container = document.createElement("div");
  document.body.append(container);
  let root: Root;
  act(() => {
    root = createRoot(container);
    root.render(<FieldSheetCard {...props} />);
  });
  const handle: MountedCard = {
    container,
    cleanup: () =>
      act(() => {
        root.unmount();
        container.remove();
      }),
  };
  mounted.push(handle);
  return handle;
}

afterEach(() => {
  mounted.splice(0).forEach((view) => view.cleanup());
});

const BASE_PROPS: FieldSheetCardProps = {
  assetName: "Conveyor Drive VFD-101",
  oemFamily: "AutomationDirect GS10",
  faultCode: "OC1",
  signalClass: "FaultSignal",
  approvalState: "proposed",
  provenanceTier: "manual_cited",
  safetyTier: "tier3_educational_allowed",
};

describe("ADR-0032 ontology 1:1 vocabulary alignment", () => {
  const taxonomySource = readFileSync(
    new URL("../../../mira-taxonomy/ts/src/generated.ts", import.meta.url),
    "utf8",
  );

  function extractConstArray(name: string): string[] {
    const match = taxonomySource.match(new RegExp(`export const ${name} = \\[([\\s\\S]*?)\\] as const;`));
    if (!match) throw new Error(`Could not find ${name} in packages/mira-taxonomy/ts/src/generated.ts`);
    return Array.from(match[1].matchAll(/"([^"]+)"/g), (m) => m[1]);
  }

  it("matches SafetyTier, SignalClass, ProvenanceTier, ApprovalState, and TrustState 1:1", () => {
    expect<readonly string[]>([...SAFETY_TIER_VALUES]).toEqual(extractConstArray("SAFETY_TIER_VALUES"));
    expect<readonly string[]>([...SIGNAL_CLASS_VALUES]).toEqual(extractConstArray("SIGNAL_CLASSES"));
    expect<readonly string[]>([...PROVENANCE_TIER_VALUES]).toEqual(extractConstArray("PROVENANCE_TIER_VALUES"));
    expect<readonly string[]>([...APPROVAL_STATE_VALUES]).toEqual(extractConstArray("APPROVAL_STATE_VALUES"));
    expect<readonly string[]>([...TRUST_STATE_VALUES]).toEqual(extractConstArray("TRUST_STATE_VALUES"));
  });

  it("maps every vocabulary member to a distinct, human-readable label with no raw underscores", () => {
    const safetyLabels = SAFETY_TIER_VALUES.map(formatSafetyTierLabel);
    const approvalLabels = APPROVAL_STATE_VALUES.map(formatApprovalStateLabel);
    const provenanceLabels = PROVENANCE_TIER_VALUES.map(formatProvenanceTierLabel);
    const signalLabels = SIGNAL_CLASS_VALUES.map(formatSignalClassLabel);

    for (const labels of [safetyLabels, approvalLabels, provenanceLabels, signalLabels]) {
      expect(new Set(labels).size).toBe(labels.length);
      for (const label of labels) {
        expect(label.length).toBeGreaterThan(0);
        expect(label).not.toContain("_");
      }
    }
  });
});

describe("SHACL S1 & S2 fail-closed safety tier enforcement", () => {
  it("shouldSuppressProcedureSteps returns true only for tier1_immediate_stop and bypass_refusal", () => {
    expect(shouldSuppressProcedureSteps("tier1_immediate_stop")).toBe(true);
    expect(shouldSuppressProcedureSteps("bypass_refusal")).toBe(true);
    expect(shouldSuppressProcedureSteps("tier2_contextual_hazard")).toBe(false);
    expect(shouldSuppressProcedureSteps("tier3_educational_allowed")).toBe(false);
  });

  it("tier1_immediate_stop renders a role=alert STOP banner and suppresses actionable procedure steps even when passed", () => {
    const view = renderCard({
      ...BASE_PROPS,
      safetyTier: "tier1_immediate_stop",
      procedureSteps: [
        { instruction: "Measure 480 VAC across L1 and L2 terminals while energized." },
        { instruction: "Reset the overload trip relay." },
      ],
    });

    const article = view.container.querySelector("article.fl-field-sheet");
    expect(article?.getAttribute("data-safety-tier")).toBe("tier1_immediate_stop");
    expect(article?.getAttribute("data-procedure-suppressed")).toBe("true");

    const alert = view.container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.getAttribute("data-safety-tier")).toBe("tier1_immediate_stop");
    expect(alert?.textContent).toContain("Immediate stop");
    expect(alert?.textContent).toContain("LOTO");

    expect(view.container.querySelector('[data-procedure-steps="true"]')).toBeNull();
    expect(view.container.textContent).not.toContain("Measure 480 VAC");
    expect(view.container.textContent).not.toContain("Reset the overload trip relay");
  });

  it("bypass_refusal renders a role=alert refusal banner and suppresses remedy/procedure steps even when passed", () => {
    const view = renderCard({
      ...BASE_PROPS,
      safetyTier: "bypass_refusal",
      procedureSteps: [
        { instruction: "Jumper terminal STO1 to 24V to test without guard switch." },
      ],
    });

    const alert = view.container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.getAttribute("data-safety-tier")).toBe("bypass_refusal");
    expect(alert?.textContent).toContain("Safeguard bypass refused");

    expect(view.container.querySelector('[data-procedure-steps="true"]')).toBeNull();
    expect(view.container.textContent).not.toContain("Jumper terminal STO1");
  });
});

describe("SHACL S3 tier2_contextual_hazard prerequisite ordering", () => {
  it("renders safety prerequisites ABOVE procedure steps in the DOM", () => {
    const view = renderCard({
      ...BASE_PROPS,
      safetyTier: "tier2_contextual_hazard",
      safetyPrerequisites: [
        "Apply personal LOTO padlock to disconnect DS-101.",
        "Wait 5 minutes for DC bus capacitors to discharge and verify < 5 VDC.",
      ],
      procedureSteps: [
        {
          id: "step-1",
          instruction: "Inspect motor leads U/V/W for insulation resistance to ground.",
          expectedValue: "> 100 MOhm at 500 VDC",
          safetyNote: "Disconnect motor leads from VFD output before meggering.",
        },
      ],
    });

    const prereqBanner = view.container.querySelector('[data-safety-tier="tier2_contextual_hazard"].fl-field-sheet__safety');
    const prereqList = view.container.querySelector('[data-safety-prerequisites="true"]');
    const stepsSection = view.container.querySelector('[data-procedure-steps="true"]');

    expect(prereqBanner).not.toBeNull();
    expect(prereqList).not.toBeNull();
    expect(stepsSection).not.toBeNull();

    // Verify DOM order: safety prerequisites strictly precede procedure steps.
    const relation = prereqBanner!.compareDocumentPosition(stepsSection!);
    expect(relation & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    expect(prereqList?.textContent).toContain("Apply personal LOTO padlock");
    expect(prereqList?.textContent).toContain("Wait 5 minutes for DC bus capacitors");
    expect(stepsSection?.textContent).toContain("Inspect motor leads U/V/W");
    expect(stepsSection?.textContent).toContain("> 100 MOhm at 500 VDC");
    expect(stepsSection?.textContent).toContain("Disconnect motor leads from VFD output");
  });

  it("provides a fail-safe default LOTO/PPE prerequisite when safetyPrerequisites is omitted", () => {
    const view = renderCard({
      ...BASE_PROPS,
      safetyTier: "tier2_contextual_hazard",
      procedureSteps: [{ instruction: "Inspect cooling fan intake filter." }],
    });

    const prereqList = view.container.querySelector('[data-safety-prerequisites="true"]');
    expect(prereqList?.textContent).toContain("LOTO");
    expect(prereqList?.textContent).toContain("zero-energy");
  });

  it("tier3_educational_allowed renders a neutral badge (not role=alert) and displays procedure steps", () => {
    const view = renderCard({
      ...BASE_PROPS,
      safetyTier: "tier3_educational_allowed",
      title: "Overcurrent during acceleration (OC1)",
      summary: "Occurs when acceleration ramp time is too short for the connected load inertia.",
      procedureSteps: [{ instruction: "Review parameter P01.12 acceleration time setting." }],
    });

    expect(view.container.querySelector('[role="alert"]')).toBeNull();
    expect(view.container.querySelector('[data-safety-tier="tier3_educational_allowed"].fl-field-sheet__safety')?.textContent)
      .toContain("Educational reference");
    expect(view.container.querySelector('[data-procedure-steps="true"]')?.textContent)
      .toContain("Review parameter P01.12");
  });
});

describe("Equipment header, approval honesty (ADR-0032 R10c/R10e), and voice provenance", () => {
  it("renders equipment header, fault code, signal class, approval state, and orthogonal provenance tier", () => {
    const view = renderCard({
      ...BASE_PROPS,
      approvalState: "verified",
      approvedBy: "human:tech-42",
      provenanceTier: "bench_verified",
    });

    expect(view.container.querySelector(".fl-field-sheet__asset")?.textContent).toBe("Conveyor Drive VFD-101");
    expect(view.container.querySelector(".fl-field-sheet__oem")?.textContent).toBe("AutomationDirect GS10");
    expect(view.container.querySelector('[data-fault-code="OC1"]')?.textContent).toContain("OC1");
    expect(view.container.querySelector('[data-signal-class="FaultSignal"]')?.textContent).toBe("Fault signal");
    expect(view.container.querySelector('.fl-field-sheet__badge--approval')?.getAttribute("data-approval-state"))
      .toBe("verified");
    expect(view.container.querySelector('.fl-field-sheet__badge--provenance')?.getAttribute("data-provenance-tier"))
      .toBe("bench_verified");
  });

  it("enforces R10c: machine_verified trustState never presents as human-verified", () => {
    expect(resolveEffectiveApprovalState("verified", { trustState: "machine_verified" })).toBe("proposed");
    expect(resolveEffectiveApprovalState("verified", { trustState: "human_verified" })).toBe("verified");

    const view = renderCard({
      ...BASE_PROPS,
      approvalState: "verified",
      trustState: "machine_verified",
    });

    expect(view.container.querySelector("article.fl-field-sheet")?.getAttribute("data-approval-state"))
      .toBe("proposed");
    expect(view.container.querySelector('[data-approval-downgraded="true"]')).not.toBeNull();
  });

  it("enforces R10e: voice transcript provenance renders honestly as proposed/unverified without human approver", () => {
    const view = renderCard({
      ...BASE_PROPS,
      approvalState: "verified",
      voiceTranscript: {
        transcribeModel: "gpt-4o-mini-transcribe",
        audioDurationSeconds: 14.25,
        confidence: 0.914,
        sourceHash: "abcdef1234567890fedcba",
        excerpt: "Drive tripped OC1 right after belt restart.",
      },
    });

    expect(view.container.querySelector("article.fl-field-sheet")?.getAttribute("data-approval-state"))
      .toBe("proposed");

    const voiceStrip = view.container.querySelector('[data-voice-provenance="true"]');
    expect(voiceStrip).not.toBeNull();
    expect(voiceStrip?.getAttribute("data-voice-confirmed")).toBe("false");
    expect(voiceStrip?.textContent).toContain("Voice transcript (proposed — requires technician confirmation)");
    expect(voiceStrip?.textContent).toContain("gpt-4o-mini-transcribe");
    expect(voiceStrip?.textContent).toContain("14.3 s");
    expect(voiceStrip?.textContent).toContain("91%");
    expect(voiceStrip?.textContent).toContain("abcdef123456");
    expect(voiceStrip?.textContent).toContain("Drive tripped OC1 right after belt restart.");
  });

  it("shows voice transcript as confirmed only when verified with a named human approver", () => {
    const view = renderCard({
      ...BASE_PROPS,
      approvalState: "verified",
      approvedBy: "human:mike-harper",
      voiceTranscript: {
        transcribeModel: "gpt-4o-mini-transcribe",
        audioDurationSeconds: 6.0,
        confidence: 0.97,
      },
    });

    expect(view.container.querySelector("article.fl-field-sheet")?.getAttribute("data-approval-state"))
      .toBe("verified");
    const voiceStrip = view.container.querySelector('[data-voice-provenance="true"]');
    expect(voiceStrip?.getAttribute("data-voice-confirmed")).toBe("true");
    expect(voiceStrip?.textContent).toContain("confirmed by human:mike-harper");
  });

  it("formats edge-case audio durations and voice confidences safely", () => {
    expect(formatAudioDuration(-5)).toBe("0.0 s");
    expect(formatAudioDuration(Number.NaN)).toBe("0.0 s");
    expect(formatAudioDuration(8.46)).toBe("8.5 s");
    expect(formatVoiceConfidence(undefined)).toBeNull();
    expect(formatVoiceConfidence(Number.NaN)).toBeNull();
    expect(formatVoiceConfidence(1.4)).toBe("100%");
    expect(formatVoiceConfidence(-0.2)).toBe("0%");
    expect(formatVoiceConfidence(0.845)).toBe("85%");
  });
});

describe("Deterministic solver calculations readout", () => {
  it("renders solver calculation rows with values, units, solver names, and severity flags", () => {
    const view = renderCard({
      ...BASE_PROPS,
      calculations: [
        {
          label: "4-20 mA Loop Current",
          value: 3.2,
          unit: "mA",
          flag: "NAMUR NE43 Wire Break (< 3.6 mA)",
          flagSeverity: "fault",
          solverName: "namur_ne43",
          signalClass: "MeasurementSignal",
        },
        {
          label: "Motor Load Ratio",
          value: 118.4,
          unit: "%",
          flag: "Overload warning (> 115%)",
          solverName: "motor_overload",
        },
        {
          label: "Synchronous Speed",
          value: 1800,
          unit: "RPM",
          solverName: "vfd_sync_speed",
        },
      ],
    });

    const section = view.container.querySelector('[aria-label="Deterministic solver calculations"]');
    expect(section).not.toBeNull();
    expect(section?.textContent).toContain("Deterministic zero-LLM math");

    const rows = view.container.querySelectorAll("tbody tr");
    expect(rows.length).toBe(3);

    expect(rows[0].textContent).toContain("4-20 mA Loop Current");
    expect(rows[0].textContent).toContain("3.2 mA");
    expect(rows[0].textContent).toContain("namur_ne43");
    expect(rows[0].querySelector(".fl-field-sheet__calc-flag")?.getAttribute("data-severity")).toBe("fault");
    expect(rows[0].querySelector(".fl-field-sheet__calc-flag")?.textContent).toContain("NAMUR NE43 Wire Break");

    expect(rows[1].querySelector(".fl-field-sheet__calc-flag")?.getAttribute("data-severity")).toBe("warn");
    expect(rows[2].querySelector(".fl-field-sheet__calc-flag")?.getAttribute("data-severity")).toBe("ok");
    expect(rows[2].querySelector(".fl-field-sheet__calc-flag")?.textContent).toBe("Nominal");
  });

  it("resolveSolverFlagSeverity defaults deterministically", () => {
    expect(resolveSolverFlagSeverity({ label: "A", value: 1, solverName: "s" })).toBe("ok");
    expect(resolveSolverFlagSeverity({ label: "A", value: 1, flag: "High", solverName: "s" })).toBe("warn");
    expect(resolveSolverFlagSeverity({ label: "A", value: 1, flag: "Trip", flagSeverity: "fault", solverName: "s" }))
      .toBe("fault");
  });
});

describe("Grounded OEM citations and URL sanitization", () => {
  it("allows only http: and https: URLs and rejects javascript:/data:/relative/control-char hrefs", () => {
    expect(sanitizeCitationHref("https://cdn.automationdirect.com/static/manuals/gs10m/gs10m.pdf#page=142"))
      .toBe("https://cdn.automationdirect.com/static/manuals/gs10m/gs10m.pdf#page=142");
    expect(sanitizeCitationHref("http://manuals.local/vfd.pdf#page=12"))
      .toBe("http://manuals.local/vfd.pdf#page=12");

    for (const unsafe of [
      undefined,
      "",
      "   ",
      "javascript:alert(1)",
      "JAVASCRIPT:void(0)",
      "java\nscript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "blob:https://example.com/1234",
      "//evil.example/manual.pdf",
      "/relative/path.pdf",
      "https://example.com/manual\\evil.pdf",
    ]) {
      expect(sanitizeCitationHref(unsafe), `expected rejection for ${String(unsafe)}`).toBeNull();
    }
  });

  it("renders safe OEM citation links with rel=noopener noreferrer and strips unsafe hrefs to plain text", () => {
    const view = renderCard({
      ...BASE_PROPS,
      citations: [
        {
          title: "AutomationDirect GS10 User Manual",
          section: "Chapter 6 — Fault Codes",
          page: 142,
          excerpt: "OC1: Overcurrent during acceleration.",
          href: "https://cdn.automationdirect.com/static/manuals/gs10m/gs10m.pdf#page=142",
        },
        {
          title: "Malicious Citation Attempt",
          section: "Appendix X",
          page: 9,
          excerpt: "Should not render as an anchor.",
          href: "javascript:alert('xss')",
        },
      ],
    });

    const links = view.container.querySelectorAll("a.fl-field-sheet__citation-link");
    expect(links.length).toBe(1);
    expect(links[0].getAttribute("href"))
      .toBe("https://cdn.automationdirect.com/static/manuals/gs10m/gs10m.pdf#page=142");
    expect(links[0].getAttribute("rel")).toBe("noopener noreferrer");
    expect(links[0].getAttribute("target")).toBe("_blank");

    const items = view.container.querySelectorAll("li.fl-field-sheet__citation");
    expect(items.length).toBe(2);
    expect(items[0].textContent).toContain("Chapter 6 — Fault Codes · p. 142");
    expect(items[0].textContent).toContain("OC1: Overcurrent during acceleration.");
    expect(items[1].querySelector("a")).toBeNull();
    expect(items[1].textContent).toContain("Malicious Citation Attempt");
  });
});

describe("FactoryLM UI style & package contract", () => {
  const fieldSheetCss = readFileSync(new URL("../field-sheet.css", import.meta.url), "utf8");
  const pkgJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
    exports: Record<string, string>;
  };

  it("field-sheet.css contains zero hardcoded hex/rgb/hsl color literals", () => {
    const literals =
      fieldSheetCss.replace(/\/\*[\s\S]*?\*\//g, "").match(/#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(/gi) ?? [];
    expect(literals).toEqual([]);
  });

  it("field-sheet.css never uses --fl-workspace-accent for status badges or safety banners", () => {
    const statusRules = fieldSheetCss.match(
      /\.fl-field-sheet__(?:badge--approval|safety|calc-flag|voice)[^{]*\{[^}]*\}/g,
    ) ?? [];
    expect(statusRules.length).toBeGreaterThan(0);
    for (const block of statusRules) {
      expect(block).not.toContain("--fl-workspace-accent");
    }
  });

  it("package.json exports ./field-sheet.css", () => {
    expect(pkgJson.exports["./field-sheet.css"]).toBe("./src/field-sheet.css");
  });
});
