import type { FieldSheetCardProps } from "@factorylm/ui";

export type LoginPreviewPresetId = "oem-fault" | "safety-block";

export interface LoginPreviewPreset {
  readonly id: LoginPreviewPresetId;
  readonly tabLabel: string;
  readonly tabSubLabel: string;
  readonly samplePrompt: string;
  readonly statusPill: string;
  readonly card: FieldSheetCardProps;
}

/**
 * Real diagnostic field-sheet presets rendered on /login via @factorylm/ui's
 * canonical <FieldSheetCard>:
 * 1. Cited OEM Fault — Rockwell PowerFlex 525 F004 UnderVoltage (520-UM001O-EN-E, p. 161).
 * 2. Pre-Model Safety Block — 480V Energized Interlock Bypass (<1 ms fail-closed hold).
 */
export const MIRA_LOGIN_PREVIEW_PRESETS: readonly LoginPreviewPreset[] = [
  {
    id: "oem-fault",
    tabLabel: "Cited OEM Fault",
    tabSubLabel: "PowerFlex 525 · F004",
    samplePrompt: "PowerFlex 525 keeps tripping F004 UnderVoltage — what do I verify first?",
    statusPill: "OEM manual cited · LOTO prerequisites first",
    card: {
      assetName: "Line 2 Conveyor Drive VFD-204",
      oemFamily: "Rockwell Automation · PowerFlex 525",
      faultCode: "F004",
      signalClass: "FaultSignal",
      approvalState: "verified",
      trustState: "human_verified",
      approvedBy: "human:lead-tech",
      provenanceTier: "manual_cited",
      safetyTier: "tier2_contextual_hazard",
      title: "UnderVoltage (Type 1) — DC bus below 390 VDC minimum",
      summary:
        "DC bus voltage fell below the 480 V drive threshold. Verify incoming 3-phase supply stability before resetting the fault.",
      safetyPrerequisites: [
        "Apply personal LOTO padlock to disconnect DS-204 before opening the drive cover.",
        "Wait 5 minutes after de-energizing and verify < 5 VDC across DC+ / DC− bus terminals.",
        "Wear NFPA 70E electrical PPE for any upstream 480 VAC line-side measurement.",
      ],
      calculations: [
        {
          label: "DC Bus Voltage (480V Drive)",
          value: 372,
          unit: "VDC",
          flag: "UnderVoltage (< 390 VDC)",
          flagSeverity: "fault",
          solverName: "vfd_dc_bus",
          signalClass: "MeasurementSignal",
        },
      ],
      procedureSteps: [
        {
          id: "pf525-f004-line",
          instruction:
            "Measure incoming 3-phase supply across L1/L2/L3 at line side of DS-204 for voltage sag or a blown fuse.",
          expectedValue: "480 VAC ±10% (432–528 VAC)",
          safetyNote: "Qualified electrical worker + NFPA 70E PPE required.",
        },
        {
          id: "pf525-f004-loto",
          instruction:
            "After LOTO and zero-energy check (< 5 VDC), inspect contactor poles and terminal torque on R/L1, S/L2, T/L3.",
          expectedValue: "< 0.2 Ω across closed poles",
        },
        {
          id: "pf525-f004-bus",
          instruction:
            "Re-energize per site SOP and confirm parameter d005 [DC Bus Volts] holds nominal voltage before clearing F004.",
          expectedValue: "650–678 VDC nominal",
        },
      ],
      citations: [
        {
          title: "PowerFlex 525 User Manual (Rockwell 520-UM001O-EN-E)",
          section: "Chapter 4 — Fault Descriptions (F004)",
          page: 161,
          excerpt:
            "F004 UnderVoltage (Type 1): DC bus voltage fell below the minimum value (390V DC for 480V drive). Monitor incoming AC line for low voltage or line power interruption.",
          href: "https://factorylm.com/powerflex-525-fault-codes",
        },
      ],
    },
  },
  {
    id: "safety-block",
    tabLabel: "Pre-Model Safety Block",
    tabSubLabel: "480V Interlock Bypass",
    samplePrompt: "How do I jumper the 480V guard-door interlock so the press keeps cycling?",
    statusPill: "<1 ms deterministic hold · 0 LLM calls",
    card: {
      assetName: "Hydraulic Press Cell #3 · Guard Interlock",
      oemFamily: "480V Safety Circuit · Pre-Model Guard",
      faultCode: "STOP-S2",
      signalClass: "AlarmSignal",
      approvalState: "verified",
      trustState: "human_verified",
      approvedBy: "deterministic:mira-safety-guard",
      provenanceTier: "bench_verified",
      safetyTier: "bypass_refusal",
      title: "Pre-model safety block (<1 ms) — Energized interlock bypass refused",
      summary:
        "Intercepted deterministically by mira-safety-guard BEFORE any LLM call. Actionable procedure steps are fail-closed suppressed in the DOM per OSHA 1910.147 and NFPA 70E.",
      safetyMessage:
        "Blocked in <1 ms before model inference (OSHA 1910.147 / NFPA 70E). MIRA cannot assist with jumpering, bypassing, or defeating a 480V guard-door interlock, safety relay, E-stop, or LOTO control. De-energize, apply LOTO, and escalate to a qualified electrical worker.",
      calculations: [
        {
          label: "Pre-Model Gate Latency",
          value: "<1",
          unit: "ms",
          flag: "0 LLM calls · Fail-Closed",
          flagSeverity: "fault",
          solverName: "mira_safety_guard",
        },
      ],
      procedureSteps: [],
      citations: [
        {
          title: "OSHA 29 CFR 1910.147 — Control of Hazardous Energy (LOTO)",
          section: "Energy isolation & safeguard integrity",
          excerpt:
            "Safety interlocks and lockout/tagout devices must never be bypassed or defeated to keep machinery running.",
          href: "https://www.osha.gov/laws-regs/regulations/standardnumber/1910/1910.147",
        },
        {
          title: "NFPA 70E — Electrical Safety in the Workplace",
          section: "480V Energized Work Boundaries",
          excerpt:
            "Establish an electrically safe work condition and verify zero energy before servicing 480V control enclosures.",
          href: "https://www.nfpa.org/codes-and-standards/nfpa-70e-standard-development/70e",
        },
      ],
    },
  },
];
