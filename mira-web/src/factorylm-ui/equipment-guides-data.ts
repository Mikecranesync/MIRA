/**
 * Verified OEM equipment fault-code guides and maintenance knowledge pillars.
 *
 * ZERO-INVENTION RULE:
 * Every fault code, fault name, parameter reference, document publication number,
 * revision, and page reference below was verified directly against the cited OEM
 * manual on 2026-12-06 (PowerFlex 525 verified 2026-11-25 on /powerflex-525-fault-codes).
 */
import { readFileSync } from "node:fs";
import { FAULT_GUIDES } from "./fault-guides-data.js";
import { classifyFaultEntry, isGuideQuarantined } from "./fault-verification.js";
import {
  validateEquipmentGuide,
  type EquipmentCatalogCard,
  type EquipmentGuide,
  type GuideFaq,
  type KnowledgePillar,
} from "./content-system.js";

function hasStringFields(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return required.every((key) => typeof record[key] === "string")
    && optional.every((key) => record[key] === undefined || typeof record[key] === "string");
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isSourceCitation(value: unknown): boolean {
  return hasStringFields(value, [
    "title", "publicationNumber", "revision", "publishedDate", "section", "pages", "verifiedDate", "scopeNote",
  ], ["officialUrl"]);
}

function isPackEquipmentGuide(guide: unknown): guide is EquipmentGuide {
  if (!hasStringFields(guide, [
    "slug", "path", "manufacturer", "exactModel", "series", "equipmentCategory",
    "title", "metaDescription", "eyebrow", "h1", "lede", "updated",
  ], ["cautionNote"])) return false;

  return (guide.kind === undefined || guide.kind === "fault")
    && isStringArray(guide.aliases)
    && guide.aliases.every((alias) => /^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*\/?$/.test(alias))
    && isSourceCitation(guide.source)
    && (guide.secondarySource === undefined || isSourceCitation(guide.secondarySource))
    && Array.isArray(guide.faults)
    && guide.faults.every((fault) => hasStringFields(
      fault, ["code", "name", "faultType", "pageRef", "summary"], ["manualUrl"],
    ) && isStringArray(fault.oemChecks))
    && hasStringFields(guide.clearing, ["heading", "safetyNote"], ["pageRef"])
    && isStringArray(guide.clearing.steps)
    && Array.isArray(guide.faqs)
    && guide.faqs.every((faq) => hasStringFields(faq, ["question", "answer"]))
    && Array.isArray(guide.relatedLinks)
    && guide.relatedLinks.every((link) => hasStringFields(link, ["href", "title", "subtitle"]));
}

export function loadPackEquipmentGuides(
  read: () => string = () => readFileSync(new URL("./pack-equipment-guides.generated.json", import.meta.url), "utf8"),
): readonly EquipmentGuide[] {
  try {
    const guides: unknown = JSON.parse(read());
    if (!Array.isArray(guides)) throw new TypeError("expected an array of guides");
    if (!guides.every(isPackEquipmentGuide) || guides.some((guide) => validateEquipmentGuide(guide).length > 0)) {
      throw new TypeError("invalid equipment guide");
    }
    return Object.freeze(guides);
  } catch (error) {
    console.error("Unable to load pack-equipment-guides.generated.json:", error instanceof Error ? error.message : error);
    return [];
  }
}

export const PACK_EQUIPMENT_GUIDES = loadPackEquipmentGuides();

export const CONTENT_LAST_UPDATED = "2026-12-06";

/** OEM drive references and focused fault guides displayed on the /equipment hub.
 *  PowerFlex 525 links to its existing canonical 48-code page (/powerflex-525-fault-codes). */
export const EQUIPMENT_CATALOG_CARDS: readonly EquipmentCatalogCard[] = [
  {
    path: "/powerflex-525-fault-codes",
    manufacturer: "Allen-Bradley",
    exactModel: "PowerFlex 525",
    summary: "Complete 48-code fault table with Type 1 / Type 2 reset classification and manual fault-clearing steps.",
    publicationNumber: "520-UM001O-EN-E",
    revision: "September 2025",
    pages: "pp. 159–163",
    codeCountLabel: "48 verified codes",
  },
  {
    path: "/powerflex-755-fault-codes",
    manufacturer: "Allen-Bradley",
    exactModel: "PowerFlex 755",
    summary: "Core drive, ground-fault, phase-short, safety-board, and N-1 fault codes with configuration parameters and HIM clearing steps.",
    publicationNumber: "750-PM001Q-EN-P",
    revision: "November 2024",
    pages: "pp. 308–332, 348",
    codeCountLabel: "22 verified codes",
  },
  {
    path: "/durapulse-gs10-fault-codes",
    manufacturer: "AutomationDirect",
    exactModel: "DuraPulse GS10",
    summary: "Keypad fault mnemonics (ocA, ocd, ocn, GFF, ovA, Lvn, oH1, EoL1, Sto, oPL1–3) with action levels, reset conditions, and OEM checks.",
    publicationNumber: "GS10_UMW",
    revision: "1st Ed., Rev C",
    pages: "pp. 6–17 to 6–38",
    codeCountLabel: "24 verified codes",
  },
  {
    path: "/siemens-sinamics-g120-fault-codes",
    manufacturer: "Siemens",
    exactModel: "SINAMICS G120 / G120C",
    summary: "Power-unit, motor, STO, and communication faults (F07011, F07801, F07900, F30001–F30021) with fault buffer parameters and OEM remedies.",
    publicationNumber: "A5E34263257B AF",
    revision: "Edition 09/2017, FW V4.7 SP9",
    pages: "pp. 359–367",
    codeCountLabel: "24 verified codes",
  },
  {
    path: "/abb-acs580-fault-codes",
    manufacturer: "ABB",
    exactModel: "ACS580",
    summary: "Hexadecimal fault codes (2310 Overcurrent, 2330 Earth leakage, 3130 Input phase loss, 3210/3220 DC link, 4210/4290 cooling, 5091 STO, 7121/7122, 7510 FBA) with exact parameter references.",
    publicationNumber: "3AXD50000016097",
    revision: "Rev J (EN), 2025-10-01",
    pages: "pp. 538, 553–565",
    codeCountLabel: "26 verified codes",
  },
  ...PACK_EQUIPMENT_GUIDES.filter((guide) => !isGuideQuarantined(guide.slug)).map((guide): EquipmentCatalogCard => {
    const verifiedCount = guide.faults.filter((f) => Boolean(classifyFaultEntry(guide, f).verificationTier)).length;
    return {
      path: guide.path,
      manufacturer: guide.manufacturer,
      exactModel: guide.exactModel,
      summary: guide.lede,
      publicationNumber: guide.source.publicationNumber,
      revision: guide.source.revision,
      pages: guide.source.pages,
      codeCountLabel: `${verifiedCount} verified faults`,
    };
  }),
  ...FAULT_GUIDES.map((guide): EquipmentCatalogCard => ({
    path: guide.path,
    title: guide.h1,
    manufacturer: guide.manufacturer,
    exactModel: guide.exactModel,
    summary: guide.lede,
    publicationNumber: guide.source.publicationNumber,
    revision: guide.source.revision,
    pages: guide.source.pages,
    codeCountLabel: guide.faults.map(({ code }) => code).join(" / "),
  })),
];

export const KNOWLEDGE_PILLARS: readonly KnowledgePillar[] = [
  {
    id: "vfd-fault-codes",
    title: "VFD Fault Codes & Drive Diagnostics",
    categoryLabel: "Drives",
    status: "demonstrated",
    summary: "Fast, exact fault-code lookup across variable frequency drives without confusing similar codes across product families.",
    whatMiraDoesToday: "Looks up fault meanings, reset conditions, and parameter checks from the exact drive manual attached to an equipment notebook, citing the page number.",
    scopeNote: "Verified guides live for PowerFlex 525, PowerFlex 755, DuraPulse GS10, SINAMICS G120/G120C, and ABB ACS580; attach a readable OEM PDF in MIRA to work alongside your manuals (see /limitations for scope).",
    links: [
      { label: "PowerFlex 525", href: "/powerflex-525-fault-codes" },
      { label: "PowerFlex 755", href: "/powerflex-755-fault-codes" },
      { label: "DuraPulse GS10", href: "/durapulse-gs10-fault-codes" },
      { label: "SINAMICS G120", href: "/siemens-sinamics-g120-fault-codes" },
      { label: "ABB ACS580", href: "/abb-acs580-fault-codes" },
      { label: "PowerFlex 525 parameters", href: "/parameters/powerflex-525" },
      { label: "SINAMICS G120 parameters", href: "/parameters/siemens-sinamics-g120" },
    ],
  },
  {
    id: "plc-troubleshooting",
    title: "PLC Troubleshooting & I/O Diagnostics",
    categoryLabel: "Controls",
    status: "demonstrated",
    summary: "Controller major/minor faults, I/O module communication loss, and hardware manual lookups for Allen-Bradley, Siemens, AutomationDirect, and Beckhoff systems.",
    whatMiraDoesToday: "Answers controller and I/O questions from attached OEM hardware and programming manuals, plus clearly labeled general maintenance guidance when no manual is attached.",
    scopeNote: "Demonstrated today via manuals and technician descriptions. Direct live PLC tag/data reading is not enabled on the public web workspace and requires a scoped plant rollout.",
    links: [
      { label: "Fault code library", href: "/blog/fault-codes" },
      { label: "Start free in MIRA", href: "https://app.factorylm.com/signup/" },
    ],
  },
  {
    id: "oem-equipment-manuals",
    title: "OEM Equipment Manuals & Source Citations",
    categoryLabel: "Documentation",
    status: "demonstrated",
    summary: "Keep each machine's exact OEM user manual, programming manual, and hardware guide organized inside its own equipment notebook.",
    whatMiraDoesToday: "Searches your confirmed machine manuals, cites exact page numbers (opening directly to the page on desktop), and refuses to invent model-specific values when the manual does not cover them.",
    scopeNote: "Always confirm the exact model number and catalog revision on the nameplate so sibling manuals are never mixed up.",
    links: [
      { label: "How to start in 3 steps", href: "/start" },
      { label: "Limitations & safety", href: "/limitations" },
    ],
  },
  {
    id: "electrical-prints",
    title: "Electrical Prints & Schematic Lookups",
    categoryLabel: "Prints",
    status: "partial_or_scoped",
    summary: "Look up component tags, relay labels, and drawing notes inside readable PDF electrical print sets alongside the machine's OEM manuals.",
    whatMiraDoesToday: "Searches readable text in attached PDF print sets for component references and notes, citing the sheet number so you can verify on the original drawing.",
    scopeNote: "Current limitation: complete multi-sheet circuit tracing and interpreting scanned/image-only schematics with no readable text are not established capabilities.",
    links: [
      { label: "Electrical print limits", href: "/limitations#prints" },
      { label: "Request a print walkthrough", href: "/demo" },
    ],
  },
  {
    id: "industrial-sensors",
    title: "Industrial Sensors & Field Devices",
    categoryLabel: "Field Devices",
    status: "demonstrated",
    summary: "Photoelectric sensors, safety relays, encoders, analog 4–20 mA loops, and thermistor/PTC protection diagnostics.",
    whatMiraDoesToday: "Attaches sensor and relay datasheets to the same machine notebook as the drive or PLC so technicians can cross-check wiring specs, ratings, and indicator states.",
    scopeNote: "Check ratings tables against the exact catalog suffix on the device label before replacing or wiring a field sensor.",
    links: [
      { label: "Create an equipment notebook", href: "https://app.factorylm.com/signup/" },
    ],
  },
  {
    id: "maintenance-troubleshooting",
    title: "Structured Maintenance Troubleshooting & Shift Continuity",
    categoryLabel: "Operations",
    status: "demonstrated",
    summary: "Start troubleshooting immediately with general industrial maintenance knowledge and build machine-specific memory across shifts.",
    whatMiraDoesToday: "Combines general troubleshooting discipline, safety guardrails (LOTO / energized-work cautions), verified OEM citations, and Shift Passdown notes in one equipment notebook.",
    scopeNote: "MIRA never replaces qualified personnel, site LOTO procedures, or arc-flash/NFPA 70E requirements.",
    links: [
      { label: "Free for technicians", href: "/free-technicians" },
      { label: "Security & trust", href: "/trust" },
    ],
  },
  {
    id: "unified-namespace",
    title: "Unified Namespace (UNS) & Digital Transformation",
    categoryLabel: "Architecture",
    status: "partial_or_scoped",
    summary: "Organize plant equipment, manuals, drawings, and maintenance history under a consistent site / area / line / machine hierarchy.",
    whatMiraDoesToday: "Structures equipment notebooks and human-reviewed equipment identity so verified knowledge accumulates around each physical machine.",
    scopeNote: "Plant-wide UNS integration, live PLC/Ignition context, and optional CMMS connections are separately scoped plant rollouts — MIRA stands alone today.",
    links: [
      { label: "MIRA & the Unified Namespace", href: "/mira" },
      { label: "Plan a plant rollout", href: "/demo" },
    ],
  },
];

export const KNOWLEDGE_HUB_FAQS: readonly GuideFaq[] = [
  {
    question: "How is MIRA different from a generic PDF chatbot?",
    answer:
      "MIRA is a general industrial maintenance AI assistant that becomes increasingly equipment-specific as verified OEM manuals, equipment identity, and maintenance history accumulate around each machine. It checks model applicability, cites exact manual pages, applies industrial safety guardrails, and says when a manual does not verify a machine-specific rating instead of guessing.",
  },
  {
    question: "Where do the fault codes on FactoryLM's equipment pages come from?",
    answer:
      "Every equipment fault guide is compiled directly from primary OEM manuals (such as Rockwell 520-UM001O-EN-E, Rockwell 750-PM001Q-EN-P, AutomationDirect GS10_UMW Rev C, Siemens A5E34263257B AF, and ABB 3AXD50000016097 Rev J) with exact publication numbers, revisions, and page citations.",
  },
  {
    question: "Can technicians use MIRA for free on their own machines?",
    answer:
      "Yes. Individual maintenance technicians can create a free personal MIRA workspace at app.factorylm.com/signup with a verified work email, no trial deadline, and no credit card. Plant teams can book a 30-minute demo with founder Mike Harper or review team rollout options.",
  },
  {
    question: "Does MIRA read live PLC data or write work orders to my CMMS?",
    answer:
      "Not in the standalone web workspace today. MIRA stands alone and does not read live PLC tags or write work orders to a CMMS; optional CMMS connections and plant-wide UNS integrations are separately scoped.",
  },
];

/** The 4 new dynamically rendered OEM equipment guides (PowerFlex 525 stays on its existing 48-code page). */
export const EQUIPMENT_GUIDES: readonly EquipmentGuide[] = [
  // ── 1. Allen-Bradley PowerFlex 755 ──────────────────────────────────────
  {
    slug: "powerflex-755",
    path: "/powerflex-755-fault-codes",
    aliases: ["/equipment/powerflex-755", "/powerflex-755-fault-codes/", "/equipment/powerflex-755/"],
    manufacturer: "Allen-Bradley",
    exactModel: "PowerFlex 755",
    series: "PowerFlex 750-Series AC Drives",
    equipmentCategory: "Variable Frequency Drive (VFD)",
    title: "PowerFlex 755 Fault Codes: List & Manual Pages",
    metaDescription:
      "22 verified Allen-Bradley PowerFlex 755 fault codes from Rockwell 750-PM001Q-EN-P (Nov 2024), with fault type, config parameters, and HIM clearing steps.",
    eyebrow: "Drive fault codes · Allen-Bradley PowerFlex 755",
    h1: "PowerFlex 755 fault codes",
    lede: "Verified PowerFlex 755 drive faults from Rockwell Automation 750-PM001Q-EN-P (November 2024), with fault types, configuration parameters, and OEM checks.",
    updated: CONTENT_LAST_UPDATED,
    source: {
      title: "PowerFlex 750-Series AC Drives Programming Manual",
      publicationNumber: "750-PM001Q-EN-P",
      revision: "Revision Q",
      publishedDate: "November 2024",
      section: "Chapter 6 Troubleshooting — Table 10 Drive Fault and Alarm Types, Descriptions, and Actions",
      pages: "pp. 308–332, 348 (Manually Clearing Faults p. 312)",
      officialUrl: "https://literature.rockwellautomation.com/idc/groups/literature/documents/pm/750-pm001_-en-p.pdf",
      verifiedDate: CONTENT_LAST_UPDATED,
      scopeNote:
        "Applies to PowerFlex 750-Series (PowerFlex 753 / 755) Port 0 drive faults in Table 10. Frame 8 and larger drives also report Inverter (Port 10, p. 335), Converter (Port 11, p. 340), and Precharge (Port 11, p. 345) faults; check the Port number shown on the HIM.",
    },
    faults: [
      {
        code: "2",
        name: "Auxiliary Input",
        faultType: "Resettable Fault (Coast)",
        pageRef: "Table 10, p. 316",
        summary: "An auxiliary input interlock is open; the digital input assigned in P157 [DI Aux Fault] forced this fault.",
        oemChecks: ["Check the external interlock wired to the digital input assigned in P157 [DI Aux Fault].", "Confirm the application condition allows the drive to energize the motor."],
      },
      {
        code: "3",
        name: "Power Loss",
        faultType: "Configurable (P449 [Power Loss Actn])",
        pageRef: "Table 10, p. 316",
        summary: "DC bus voltage remained below [Pwr Loss n Level] of nominal for longer than [Pwr Loss n Time].",
        oemChecks: ["Verify incoming AC line power and review P449–P455 Power Loss parameters."],
      },
      {
        code: "4",
        name: "UnderVoltage",
        faultType: "Configurable (P460 [UnderVltg Action])",
        pageRef: "Table 10, p. 316",
        summary: "DC bus voltage indicated in P11 [DC Bus Volts] fell below the threshold set in P461 [UnderVltg Level].",
        oemChecks: ["Inspect incoming AC supply lines for sags or power interruption.", "Compare P11 [DC Bus Volts] against P461 [UnderVltg Level]."],
      },
      {
        code: "5",
        name: "OverVoltage",
        faultType: "Resettable Fault (Coast)",
        pageRef: "Table 10, p. 316",
        summary: "DC bus voltage exceeded the maximum value (see P11 [DC Bus Volts]).",
        oemChecks: ["Monitor P11 [DC Bus Volts] and incoming AC line voltage.", "Check deceleration profile and dynamic braking / bus regulator configuration."],
      },
      {
        code: "7",
        name: "Motor Overload",
        faultType: "Configurable (P410 [Motor OL Actn])",
        pageRef: "Table 10, p. 316",
        summary: "An internal electronic motor overload trip occurred.",
        oemChecks: ["Check P7 [Output Current], P26 [Motor NP Amps], P413 [Mtr OL Factor], and P414 [Mtr OL Hertz].", "Inspect mechanical load for excess drag or binding."],
      },
      {
        code: "8",
        name: "Heatsink OvrTemp",
        faultType: "Resettable Fault (Coast)",
        pageRef: "Table 10, p. 316",
        summary: "Drive heatsink temperature exceeded limit (P943 [DriveTemp Pct] reached 100%, P952 Fault Status A Bit 3).",
        oemChecks: ["Check heatsink cooling fans, airflow obstructions, and enclosure ambient temperature.", "Verify drive load against rated continuous current."],
      },
      {
        code: "12",
        name: "HWOverCurrent",
        faultType: "Resettable Fault (Coast)",
        pageRef: "Table 10, p. 316–317",
        summary: "Drive output current exceeded the hardware current trip limit.",
        oemChecks: ["Check motor and external wiring to drive output terminals for a grounded condition.", "Check drive programming and excess mechanical load.", "Perform an Insulation Resistance (IR) test on wiring to the motor (after lockout)."],
      },
      {
        code: "13",
        name: "Ground Fault",
        faultType: "Resettable Fault (Coast)",
        pageRef: "Table 10, p. 317",
        summary: "A current path to earth ground greater than 25% of drive rating was detected.",
        oemChecks: ["Check motor and external wiring to output terminals for a grounded condition.", "Perform an Insulation Resistance (IR) test on motor cables and windings (after lockout)."],
      },
      {
        code: "14",
        name: "GroundWarning",
        faultType: "Configurable (P466 [GroundWarn Actn])",
        pageRef: "Table 10, p. 317",
        summary: "Ground current exceeded the warning level configured in P467 [GroundWarn Lvl].",
        oemChecks: ["Inspect motor cabling and review P467 [GroundWarn Lvl]."],
      },
      {
        code: "15",
        name: "Load Loss",
        faultType: "Configurable (P441 [Load Loss Action])",
        pageRef: "Table 10, p. 317",
        summary: "Output torque current stayed below P442 [Load Loss Level] longer than P443 [Load Loss Time].",
        oemChecks: ["Check for broken belt, sheared coupling, or dry-running pump/load.", "Review P441–P443 load loss settings."],
      },
      {
        code: "17",
        name: "Input Phase Loss",
        faultType: "Configurable (P462 [InPhase LossActn])",
        pageRef: "Table 10, p. 317",
        summary: "Incoming AC supply phase loss condition detected.",
        oemChecks: ["Check upstream fuses, disconnect, and all three incoming AC line phases.", "Review P462 [InPhase LossActn]."],
      },
      {
        code: "38 / 39 / 40",
        name: "Phase U / V / W to Gnd",
        faultType: "Resettable Fault (Coast)",
        pageRef: "Table 10, p. 318",
        summary: "A phase-to-ground fault was detected between the drive and motor on phase U (38), V (39), or W (40).",
        oemChecks: ["With power locked out, rotate U/T1, V/T2, W/T3 connections per manual procedure.", "If the fault follows the wire, suspect field wiring/motor; if no change, suspect the drive."],
      },
      {
        code: "41 / 42 / 43",
        name: "Phase UV / VW / WU Short",
        faultType: "Resettable Fault (Coast)",
        pageRef: "Table 10, p. 318",
        summary: "Excessive current detected between output phases UV (41), VW (42), or WU (43).",
        oemChecks: ["Lock out power, disconnect motor leads, and test phase-to-phase resistance on cable and motor."],
      },
      {
        code: "55",
        name: "Ctrl Bd Overtemp",
        faultType: "Resettable Fault (Coast)",
        pageRef: "Table 10, p. 319",
        summary: "The temperature sensor on the main control board detected excessive heat.",
        oemChecks: ["Check ambient temperature inside enclosure against product temperature requirement and verify cabinet cooling."],
      },
      {
        code: "58",
        name: "Module Defaulted",
        faultType: "Resettable Fault (Coast)",
        pageRef: "Table 10, p. 319",
        summary: "The module was commanded to write default parameter values.",
        oemChecks: ["Reload saved application parameter configuration and verify settings before restarting."],
      },
      {
        code: "61 / 62",
        name: "Shear Pin 1 / Shear Pin 2",
        faultType: "Configurable (P435 / P438)",
        pageRef: "Table 10, p. 319",
        summary: "Programmed torque/current threshold in P436 [Shear Pin1 Level] or P439 [Shear Pin2 Level] was exceeded.",
        oemChecks: ["Inspect driven machinery for mechanical jam or overload.", "Verify P435–P440 shear pin parameters."],
      },
      {
        code: "64",
        name: "Drive OverLoad",
        faultType: "Alarm 1 / Fault (P940)",
        pageRef: "Table 10, p. 319 (P952 p. 166)",
        summary: "Drive thermal overload condition (P940 [Drive OL Count] reached 100%).",
        oemChecks: ["Reduce load or duty cycle and verify drive current rating matches the application."],
      },
      {
        code: "78",
        name: "FluxAmpsRef Rang",
        faultType: "Resettable Fault / Alarm 2",
        pageRef: "Table 10, p. 320",
        summary: "Flux current calculated or measured during Static or Rotate Autotune exceeded P26 [Motor NP Amps].",
        oemChecks: ["Verify motor nameplate parameters P25 [Motor NP Volts] through P30 [Motor NP Power] match the motor nameplate."],
      },
      {
        code: "79",
        name: "Excessive Load",
        faultType: "Resettable Fault (Coast)",
        pageRef: "Table 10, p. 320",
        summary: "Motor failed to reach speed or load exceeded autotune / drive limits.",
        oemChecks: ["Check mechanical load, brakes, and coupling before repeating startup or autotune."],
      },
      {
        code: "211",
        name: "Safety Brd Fault",
        faultType: "Resettable Fault (Coast)",
        pageRef: "Table 10, p. 325",
        summary: "A Safety option module (20-750-S, 20-750-S1, or 20-750-ATEX) indicated a fault.",
        oemChecks: ["Verify ENABLE jumper or safety option module supply (for 20-750-S STO: below 17 V DC indicates Not Enable; below 11 V DC faults).", "Consult the option module manual (750-UM002, 750-RM001, or 750-UM003)."],
      },
      {
        code: "212 / 213",
        name: "Safety Jmpr Out / Safety Jumper In",
        faultType: "Resettable Fault (Coast)",
        pageRef: "Table 10, p. 325",
        summary: "212: SAFETY jumper is missing and no Safety option module is installed. 213: SAFETY jumper is installed while a Safety option module is present.",
        oemChecks: ["Lock out power and install (212) or remove (213) the SAFETY jumper to match installed hardware."],
      },
      {
        code: "360 / 361",
        name: "N-1 See Manual / Rerate See Manual",
        faultType: "Resettable Fault (Coast)",
        pageRef: "Table 10, p. 331 (N-1 p. 348)",
        summary: "Frame 8+ parallel configuration changed (number of active inverters reduced or drive rating changed).",
        oemChecks: ["Follow the N-1 and Re-Rate procedure on p. 348 and verify Port 10 P21 [Effctv I Rating] and P20 [Recfg Acknowledg]."],
      },
    ],
    clearing: {
      heading: "Manually clearing a PowerFlex 755 fault",
      pageRef: "750-PM001Q-EN-P, p. 312 & p. 364",
      safetyNote:
        "Lock out per site procedure before inspecting power wiring or rotating motor leads. Confirm it is safe for the machine to run and no start command is active before clearing a fault.",
      steps: [
        "Record the fault number AND the Port number shown on the HIM (Port 0 = main drive; Ports 10/11 = Frame 8+ inverter/converter; Ports 4–13 = option modules) and check P951 [Last Fault Code] / P952 [Fault Status A].",
        "Correct the underlying electrical, mechanical, or configuration cause listed in Table 10 (pp. 316–332) before attempting a reset.",
        "Once safe, clear the fault using one of the manual's documented methods (p. 312 / p. 364): press the Stop key on the HIM, select 'Clear Faults' from the HIM Diagnostic menu, cycle drive power, or toggle a configured Clear Faults digital input / Logic Command bit.",
      ],
    },
    cautionNote:
      "Auto Restart / Auto Reset caution: PowerFlex 750-Series drives support configurable Auto Reset (P348 [Auto Rstrt Tries]) on certain resettable faults. Do not enable automatic restart unless safe for personnel and compliant with site and national electrical codes.",
    faqs: [
      {
        question: "What does PowerFlex 755 fault code 12 (HWOverCurrent) mean?",
        answer:
          "In Rockwell publication 750-PM001Q-EN-P (Table 10, p. 316–317), fault 12 (HWOverCurrent) means drive output current exceeded the hardware current limit. The manual lists checking the motor and output wiring for a grounded condition, checking programming and excess load, and performing an Insulation Resistance (IR) test on motor wiring.",
      },
      {
        question: "What does PowerFlex 755 fault code 4 (UnderVoltage) mean?",
        answer:
          "In 750-PM001Q-EN-P (Table 10, p. 316), fault 4 (UnderVoltage) occurs when P11 [DC Bus Volts] falls below P461 [UnderVltg Level]. Its fault response is configurable via P460 [UnderVltg Action].",
      },
      {
        question: "How do I clear a fault on a PowerFlex 755?",
        answer:
          "After correcting the fault cause and confirming the machine is safe, Rockwell 750-PM001Q-EN-P (p. 312 and p. 364) lists pressing Stop on the HIM, selecting 'Clear Faults' in the HIM Diagnostic menu, cycling power, or using a configured Clear Faults input.",
      },
      {
        question: "Why does the PowerFlex 755 show a Port number next to the fault code?",
        answer:
          "PowerFlex 750-Series drives use a slot/port architecture: Port 0 is the main drive (Table 10, p. 316), Ports 10 and 11 are Inverter/Converter/Precharge modules on Frame 8+ drives (pp. 335–345), Port 13 is Embedded EtherNet/IP (p. 352), and Ports 4–8 are installed option modules.",
      },
    ],
    relatedLinks: [
      { href: "/powerflex-525-fault-codes", title: "PowerFlex 525 fault codes", subtitle: "48 verified codes from 520-UM001O-EN-E" },
      { href: "/equipment", title: "OEM equipment guides", subtitle: "PowerFlex, GS10, SINAMICS G120, ACS580" },
      { href: "/start", title: "Ask MIRA with your 755 manual", subtitle: "Free workspace for technicians" },
    ],
  },

  // ── 2. AutomationDirect DuraPulse GS10 ──────────────────────────────────
  {
    slug: "durapulse-gs10",
    path: "/durapulse-gs10-fault-codes",
    aliases: [
      "/equipment/automationdirect-gs10",
      "/gs10-fault-codes",
      "/durapulse-gs10-fault-codes/",
      "/equipment/automationdirect-gs10/",
      "/gs10-fault-codes/",
    ],
    manufacturer: "AutomationDirect",
    exactModel: "DuraPulse GS10",
    series: "DURApulse GS10 AC Micro Drives",
    equipmentCategory: "Variable Frequency Drive (VFD)",
    title: "DuraPulse GS10 Fault Codes: List & Manual Pages",
    metaDescription:
      "24 verified AutomationDirect DuraPulse GS10 fault codes from GS10_UMW (1st Ed. Rev C, pp. 6-17 to 6-38) with ID numbers, trip levels, and reset conditions.",
    eyebrow: "Drive fault codes · AutomationDirect DuraPulse GS10",
    h1: "DuraPulse GS10 fault codes",
    lede: "Verified keypad fault codes from the DURApulse GS10 AC Drive User Manual (GS10_UMW, 1st Ed., Rev C), Chapter 6, pages 6–17 to 6–38.",
    updated: CONTENT_LAST_UPDATED,
    source: {
      title: "DURApulse GS10 AC Drive User Manual",
      publicationNumber: "GS10_UMW",
      revision: "1st Ed., Rev C",
      publishedDate: "AutomationDirect Rev C",
      section: "Chapter 6: Maintenance and Troubleshooting — Fault Codes",
      pages: "pp. 6–17 to 6–38 (PDF pp. 339–360)",
      officialUrl: "https://cdn.automationdirect.com/static/manuals/gs10m/gs10usermanual.pdf",
      verifiedDate: CONTENT_LAST_UPDATED,
      scopeNote:
        "Applies to AutomationDirect DURApulse GS10 AC drives. Keypad displays the mnemonic (e.g. ocA, ovd, Lvn) while fault history parameters record the numeric ID No.",
    },
    faults: [
      {
        code: "ocA (ID 1)",
        name: "Over-current during acceleration",
        faultType: "Manual reset (5 s after clear)",
        pageRef: "pp. 6–17 to 6–18",
        summary: "Output current exceeds 300% of rated current during acceleration; drive closes output gate immediately and motor coasts.",
        oemChecks: ["Increase acceleration time or S-curve, or configure P01.44 (auto-accel/decel) / P06.03 (over-current stall prevention).", "Lock out power and megger-test motor cable and motor insulation for shorts or ground faults."],
      },
      {
        code: "ocd (ID 2)",
        name: "Over-current during deceleration",
        faultType: "Manual reset (5 s after clear)",
        pageRef: "p. 6–18",
        summary: "Output current exceeds 300% of rated current during deceleration.",
        oemChecks: ["Increase deceleration time or S-curve, or adjust P06.03 stall prevention.", "Check whether a mechanical motor brake engages too early and test motor/cable insulation."],
      },
      {
        code: "ocn (ID 3)",
        name: "Over-current at constant speed",
        faultType: "Manual reset (5 s after clear)",
        pageRef: "p. 6–19",
        summary: "Output current exceeds 300% of rated current during steady-state running.",
        oemChecks: ["Check for sudden load increase or mechanical binding.", "Verify motor rated current matches drive capacity and inspect motor cabling."],
      },
      {
        code: "GFF (ID 4)",
        name: "Ground fault",
        faultType: "Manual reset (5 s after clear)",
        pageRef: "p. 6–19",
        summary: "Drive detected abnormal output current to ground.",
        oemChecks: ["Lock out power, disconnect motor leads, and megger-test motor windings and cable insulation to ground."],
      },
      {
        code: "ocS (ID 6)",
        name: "Over-current at stop",
        faultType: "Manual reset",
        pageRef: "p. 6–20",
        summary: "Over-current detected while the drive is stopped (hardware current detection fault or output short).",
        oemChecks: ["Inspect output terminals and contact AutomationDirect Technical Support if hardware fault persists with motor disconnected."],
      },
      {
        code: "ovA (ID 7)",
        name: "Over-voltage during acceleration",
        faultType: "Manual reset (<90% OV level)",
        pageRef: "p. 6–20",
        summary: "DC bus voltage exceeded the over-voltage threshold during acceleration.",
        oemChecks: ["Check incoming AC line voltage for spikes; install an AC line reactor if power-factor capacitors switch on the same bus.", "Enable over-voltage stall prevention (P06.01)."],
      },
      {
        code: "ovd (ID 8)",
        name: "Over-voltage during deceleration",
        faultType: "Manual reset (<90% OV level)",
        pageRef: "p. 6–21",
        summary: "DC bus voltage exceeded threshold during deceleration due to regenerative energy.",
        oemChecks: ["Increase deceleration time (P01.13 / P01.15 / P01.17 / P01.19), enable P06.01 over-voltage stall prevention, or add a braking resistor/unit."],
      },
      {
        code: "ovn (ID 9)",
        name: "Over-voltage at constant speed",
        faultType: "Manual reset (<90% OV level)",
        pageRef: "p. 6–21",
        summary: "DC bus voltage exceeded threshold during constant-speed operation.",
        oemChecks: ["Check incoming line voltage stability and overhauling load regeneration; consider braking resistor or AC reactor."],
      },
      {
        code: "ovS (ID 10)",
        name: "Over-voltage at stop",
        faultType: "Manual reset (<90% OV level)",
        pageRef: "p. 6–22",
        summary: "DC bus voltage exceeded 410 V DC (120 V/230 V series) or 820 V DC (460 V series) while stopped.",
        oemChecks: ["Verify incoming voltage is within rated drive range and check for voltage spikes or ground fault charging the bus."],
      },
      {
        code: "LvA (ID 11)",
        name: "Low-voltage during acceleration",
        faultType: "Manual reset (> P06.00 + 30 V)",
        pageRef: "p. 6–22",
        summary: "DC bus voltage dropped below P06.00 during acceleration.",
        oemChecks: ["Check incoming supply voltage sag during startup and power feeder capacity."],
      },
      {
        code: "Lvd (ID 12)",
        name: "Low-voltage during deceleration",
        faultType: "Manual reset (> P06.00 + 30 V)",
        pageRef: "p. 6–22",
        summary: "DC bus voltage dropped below P06.00 during deceleration.",
        oemChecks: ["Check incoming AC supply stability and input connections."],
      },
      {
        code: "Lvn (ID 13)",
        name: "Low-voltage at constant speed",
        faultType: "Manual reset (> P06.00 + 30 V)",
        pageRef: "p. 6–23",
        summary: "DC bus voltage dropped below P06.00 (180 V DC on 120/230 V series; 360 V DC on 460 V series) at constant speed.",
        oemChecks: ["Verify supply voltage and power system capacity.", "Check for sudden load spikes or missing input phase."],
      },
      {
        code: "LvS (ID 14)",
        name: "Low-voltage at stop",
        faultType: "Manual / Auto reset",
        pageRef: "p. 6–23",
        summary: "DC bus voltage is lower than P06.00 at stop (auto-clears at Lv level + 30 V DC on 120/230 V or + 60 V DC on 460 V after 500 ms).",
        oemChecks: ["Verify supply voltage at drive input terminals."],
      },
      {
        code: "orP (ID 15)",
        name: "Phase loss (input)",
        faultType: "Manual reset",
        pageRef: "p. 6–23",
        summary: "Input phase loss or severe three-phase supply imbalance detected.",
        oemChecks: ["Inspect upstream fuses, disconnect switch, and all three input power phases."],
      },
      {
        code: "oH1 (ID 16)",
        name: "IGBT overheating",
        faultType: "Manual reset (temp < limit - 10 °C)",
        pageRef: "p. 6–24",
        summary: "IGBT temperature exceeded model default of P06.15 + 5 °C; drive stops.",
        oemChecks: ["Check ambient temperature, cabinet ventilation, and cooling fan operation.", "Reduce load or carrier frequency if needed."],
      },
      {
        code: "tH1o (ID 18)",
        name: "IGBT temperature detection failure",
        faultType: "Manual reset",
        pageRef: "p. 6–24",
        summary: "IGBT temperature sensor hardware failure.",
        oemChecks: ["Cycle power after cooling; if persistent, contact AutomationDirect Technical Support."],
      },
      {
        code: "oL (ID 21)",
        name: "Drive overload",
        faultType: "Manual reset",
        pageRef: "p. 6–24",
        summary: "Excessive drive output current sustained beyond Variable Torque (120% 1 min / 150% 3 s) or Constant Torque overload rating.",
        oemChecks: ["Check mechanical load, V/F curve settings, and verify drive capacity matches motor FLA."],
      },
      {
        code: "EoL1 / EoL2 (ID 22 / 23)",
        name: "Electronic thermal relay 1 / 2 protection",
        faultType: "Manual reset (5 s after clear)",
        pageRef: "p. 6–25",
        summary: "Electronic motor overload protection tripped (starts counting above 150% of motor rated current per P06.14 / P06.28).",
        oemChecks: ["Reduce load, increase accel/decel time (P01.12–P01.19), and verify motor rated current/frequency and P06.13 motor cooling selection."],
      },
      {
        code: "oH3 (ID 24_1)",
        name: "Motor overheating (PTC)",
        faultType: "Configurable via P06.29",
        pageRef: "p. 6–26",
        summary: "PTC thermistor input (P03.00–P03.01 = 6) exceeded P06.30 (default 50%).",
        oemChecks: ["Check motor shaft lock, mechanical load, motor cooling fan, and PTC thermistor wiring."],
      },
      {
        code: "uC (ID 28)",
        name: "Low current",
        faultType: "Configurable",
        pageRef: "p. 6–29",
        summary: "Output current remained below low-current detection threshold.",
        oemChecks: ["Check for broken belt, uncoupled load, or dry-running pump."],
      },
      {
        code: "EF (ID 49)",
        name: "External fault",
        faultType: "Manual reset",
        pageRef: "p. 6–31",
        summary: "External fault digital input triggered.",
        oemChecks: ["Inspect the external fault switch, overload relay, or interlock wired to the configured digital input."],
      },
      {
        code: "bb (ID 51)",
        name: "External base block",
        faultType: "Clears when input opens",
        pageRef: "p. 6–31",
        summary: "External base block signal active; drive output is immediately blocked and motor coasts.",
        oemChecks: ["Verify external base-block digital input wiring and controlling PLC/interlock state."],
      },
      {
        code: "CE1–CE4, CE10 (ID 54–58)",
        name: "Modbus communication errors",
        faultType: "Manual reset",
        pageRef: "pp. 6–32 to 6–33",
        summary: "Serial/Modbus command, data address, data value, write, or timeout error with upper master controller.",
        oemChecks: ["Confirm P09.01 and P09.04 communication settings match the master controller and inspect RS-485 wiring."],
      },
      {
        code: "Sto (ID 76) & oPL1–oPL3 (ID 82–84)",
        name: "Safe Torque Off / Output phase loss U, V, W",
        faultType: "Manual reset",
        pageRef: "pp. 6–33, 6–35 to 6–36",
        summary: "Sto: Safe Torque Off safety circuit open. oPL1/oPL2/oPL3: output phase U, V, or W disconnected.",
        oemChecks: ["For Sto, check safety circuit wiring and STO jumpers/channels; for oPL1–3, lock out power and inspect U/V/W motor terminations and contactor."],
      },
    ],
    clearing: {
      heading: "Clearing a DuraPulse GS10 fault",
      pageRef: "GS10_UMW Rev C, pp. 6–17 to 6–38",
      safetyNote:
        "Disconnect power and wait for DC bus capacitors to discharge per Chapter 1 safety instructions before touching power wiring. Confirm the machine is clear and no run command is active before resetting.",
      steps: [
        "Note the keypad mnemonic (for example ocA, ovd, Lvn, oH1) and check the fault record before clearing.",
        "Correct the underlying mechanical, power-supply, wiring, or parameter cause listed in Chapter 6 (pp. 6–17 to 6–38).",
        "Confirm the fault's documented reset condition is satisfied (for example: 5 seconds elapsed after clearing overcurrent, DC bus below 90% of OV level, or IGBT temperature 10 °C below oH1 limit), then issue a manual reset via keypad STOP/RESET, configured digital input, or power cycle (power-off is required for hardware faults such as cd1, Hd0, Hd1, Hd6).",
      ],
    },
    faqs: [
      {
        question: "What is the difference between GS10 faults ocA, ocd, and ocn?",
        answer:
          "In the DURApulse GS10 User Manual (GS10_UMW 1st Ed. Rev C, pp. 6–17 to 6–19), all three trip at 300% of rated output current, but distinguish when the trip happened: ocA (ID 1) is during acceleration, ocd (ID 2) is during deceleration, and ocn (ID 3) is at constant speed.",
      },
      {
        question: "Why won't GS10 fault oH1 or ovS reset immediately?",
        answer:
          "The manual specifies reset conditions before manual reset is accepted: oH1 (p. 6–24) requires IGBT temperature to drop at least 10 °C below the oH1 error level, and ovS (p. 6–22) requires DC bus voltage to fall below 90% of the over-voltage threshold (410 V DC on 120/230 V drives, 820 V DC on 460 V drives).",
      },
      {
        question: "What does GS10 fault Lvn mean?",
        answer:
          "Lvn (ID 13, p. 6–23) is Low-voltage at constant speed: DC bus voltage fell below P06.00 (180 V DC on 120/230 V series; 360 V DC on 460 V series). Reset is accepted once DC bus voltage rises above P06.00 + 30 V.",
      },
      {
        question: "How can MIRA help troubleshoot a DuraPulse GS10?",
        answer:
          "Attach the DURApulse GS10 User Manual to an equipment notebook in MIRA and ask about any fault mnemonic, parameter (like P01.12 or P06.03), or wiring question — MIRA answers from the manual and cites the exact page.",
      },
    ],
    relatedLinks: [
      { href: "/powerflex-525-fault-codes", title: "PowerFlex 525 fault codes", subtitle: "48 verified codes from 520-UM001O-EN-E" },
      { href: "/equipment", title: "OEM equipment guides", subtitle: "PowerFlex, GS10, SINAMICS G120, ACS580" },
      { href: "/start", title: "Ask MIRA with your GS10 manual", subtitle: "Free workspace for technicians" },
    ],
  },

  // ── 3. Siemens SINAMICS G120 / G120C ────────────────────────────────────
  {
    slug: "siemens-sinamics-g120",
    path: "/siemens-sinamics-g120-fault-codes",
    aliases: [
      "/equipment/siemens-sinamics-g120",
      "/sinamics-g120-fault-codes",
      "/siemens-sinamics-g120-fault-codes/",
      "/equipment/siemens-sinamics-g120/",
      "/sinamics-g120-fault-codes/",
    ],
    manufacturer: "Siemens",
    exactModel: "SINAMICS G120 / G120C",
    series: "SINAMICS G120 Family (verified on G120C FW V4.7 SP9)",
    equipmentCategory: "Variable Frequency Drive (VFD)",
    title: "Siemens SINAMICS G120 Fault Codes & Manual Pages",
    metaDescription:
      "24 verified Siemens SINAMICS G120C / G120 fault codes (F07011, F07801, F30001-F30021) from A5E34263257B AF (09/2017) with OEM remedies and exact pages.",
    eyebrow: "Drive fault codes · Siemens SINAMICS G120 / G120C",
    h1: "Siemens SINAMICS G120 / G120C fault codes",
    lede: "Verified fault codes from the Siemens SINAMICS G120C Operating Instructions (A5E34263257B AF, Edition 09/2017, FW V4.7 SP9), Section 8.5, pages 361–367.",
    updated: CONTENT_LAST_UPDATED,
    source: {
      title: "SINAMICS G120C Converter Operating Instructions",
      publicationNumber: "A5E34263257B AF",
      revision: "Edition 09/2017, FW V4.7 SP9",
      publishedDate: "September 2017",
      section: "Section 8.4–8.5: Fault buffer & Table 8-8 The most important alarms and faults",
      pages: "pp. 359–367",
      verifiedDate: CONTENT_LAST_UPDATED,
      scopeNote:
        "Verified directly against SINAMICS G120C Operating Instructions A5E34263257B AF (FW V4.7 SP9). Other SINAMICS G120 Control Units (such as CU240E-2 / CU250S-2) share many F07xxx/F30xxx numbers, but always verify exact wording and firmware edition against your Control Unit's List Manual.",
    },
    secondarySource: {
      title: "SINAMICS G120C List Manual (LH13)",
      publicationNumber: "A5E33840768B AA",
      revision: "04/2014 (FW 4.7)",
      publishedDate: "April 2014",
      section: "Faults and Alarms List",
      pages: "pp. 522–525 (F30001, F30003, F30004, F30011)",
      verifiedDate: CONTENT_LAST_UPDATED,
      scopeNote:
        "Confirms F30011 is 'Power unit: Line phase failure in main circuit' (p. 525) — not heatsink overtemperature, which belongs to F30004 (p. 524).",
    },
    faults: [
      {
        code: "F01000",
        name: "Internal software error",
        faultType: "Fault",
        pageRef: "p. 361",
        summary: "Internal control software fault detected.",
        oemChecks: ["Per Table 8-8 (p. 361): replace the inverter (or verify firmware with Siemens support)."],
      },
      {
        code: "F01018",
        name: "Power-up aborted more than once",
        faultType: "Fault",
        pageRef: "p. 361",
        summary: "Inverter power-up was interrupted repeatedly; inverter boots with factory settings.",
        oemChecks: ["Switch inverter power supply off and on again, then recommission the inverter."],
      },
      {
        code: "F01040",
        name: "Parameters must be saved",
        faultType: "Fault",
        pageRef: "p. 361",
        summary: "Changed parameters require non-volatile backup before power cycle.",
        oemChecks: ["Back up parameters using p0971, then switch inverter power supply off and on again."],
      },
      {
        code: "F01600",
        name: "STOP A initiated",
        faultType: "Safety Fault",
        pageRef: "p. 361",
        summary: "Safety Integrated STOP A triggered.",
        oemChecks: ["Select STO and then deselect STO again; verify safety wiring if fault recurs."],
      },
      {
        code: "F01650",
        name: "Acceptance test required",
        faultType: "Safety Fault",
        pageRef: "p. 362",
        summary: "Safety Integrated configuration changed and requires an acceptance test.",
        oemChecks: ["Carry out the safety acceptance test and create the test certificate, then power cycle the Control Unit."],
      },
      {
        code: "F01662",
        name: "Error, internal communications",
        faultType: "Fault",
        pageRef: "p. 362",
        summary: "Internal communications error detected.",
        oemChecks: ["Check cabinet EMC cable routing and verify no impermissible voltage/current is on digital outputs.", "Power cycle inverter or upgrade firmware if unresolved."],
      },
      {
        code: "F01910",
        name: "Fieldbus SS setpoint timeout",
        faultType: "Fault / Alarm (A01910)",
        pageRef: "p. 362",
        summary: "Generated when p2040 ≠ 0 ms and bus connection is interrupted, master is off, or CRC/parity error occurs.",
        oemChecks: ["Inspect fieldbus connection and master status.", "Check fieldbus monitoring time p2040."],
      },
      {
        code: "F03505",
        name: "Analog input, wire break",
        faultType: "Fault",
        pageRef: "p. 362",
        summary: "Analog input signal dropped below wire-break threshold.",
        oemChecks: ["Check wiring to the signal source for open circuits and verify supplied signal level."],
      },
      {
        code: "F06310",
        name: "Supply voltage (p0210) incorrectly parameterized",
        faultType: "Fault",
        pageRef: "p. 363",
        summary: "Measured DC-link / supply voltage disagrees with parameterized supply voltage p0210.",
        oemChecks: ["Verify actual incoming line voltage and update p0210 if needed."],
      },
      {
        code: "F07011",
        name: "Motor overtemperature",
        faultType: "Fault",
        pageRef: "p. 363",
        summary: "Motor temperature exceeded fault threshold.",
        oemChecks: ["Reduce motor load and check ambient temperature.", "Inspect motor temperature sensor wiring and connection."],
      },
      {
        code: "F07016",
        name: "Motor temperature sensor fault",
        faultType: "Fault",
        pageRef: "p. 363",
        summary: "Motor temperature sensor open, shorted, or misconfigured.",
        oemChecks: ["Check sensor wiring and verify sensor type parameterization in p0601."],
      },
      {
        code: "F07320",
        name: "Automatic restart aborted",
        faultType: "Fault",
        pageRef: "p. 363",
        summary: "Automatic restart attempts exceeded p1211 or monitoring time expired (current attempts shown in r1214).",
        oemChecks: ["Resolve the underlying recurring fault first; review p1211, p1212, p1213, and p0857."],
      },
      {
        code: "F07801",
        name: "Motor overcurrent",
        faultType: "Fault",
        pageRef: "p. 364",
        summary: "Motor current exceeded permissible limit.",
        oemChecks: ["Check current limits (p0640) and V/f current limiting controller (p1340–p1346).", "Increase ramp-up time (p1120) or reduce load; verify star/delta wiring, rating plate data, and motor/cable insulation."],
      },
      {
        code: "F07807",
        name: "Short-circuit detected",
        faultType: "Fault",
        pageRef: "p. 364",
        summary: "Phase-to-phase short circuit detected on motor side.",
        oemChecks: ["Lock out power and check motor-side connections for phase-phase short circuit.", "Verify line input and motor output cables were not interchanged."],
      },
      {
        code: "F07860",
        name: "External fault 1",
        faultType: "Fault",
        pageRef: "p. 364",
        summary: "External fault input triggered.",
        oemChecks: ["Identify and rectify the external fault condition wired to the inverter."],
      },
      {
        code: "F07900",
        name: "Motor blocked",
        faultType: "Fault",
        pageRef: "p. 364",
        summary: "Motor shaft blocked or unable to rotate.",
        oemChecks: ["Lock out and verify the motor/driven load can rotate freely.", "Check torque limits r1538 (positive) and r1539 (negative)."],
      },
      {
        code: "F07901",
        name: "Motor overspeed",
        faultType: "Fault",
        pageRef: "p. 364",
        summary: "Motor speed exceeded maximum allowable speed threshold.",
        oemChecks: ["Activate precontrol of the speed limiting controller (p1401 bit 7 = 1) and check load regeneration."],
      },
      {
        code: "F07902",
        name: "Motor stalled",
        faultType: "Fault",
        pageRef: "p. 364",
        summary: "Motor stalled during operation.",
        oemChecks: ["Verify motor data parameterization and perform motor identification.", "Check current limits (p0640, r0067, r0289) and confirm motor cables are not disconnected."],
      },
      {
        code: "F30001",
        name: "Power unit: Overcurrent",
        faultType: "Fault",
        pageRef: "p. 365 (LH13 p. 522)",
        summary: "Power unit detected an overcurrent condition.",
        oemChecks: ["Increase acceleration ramp, reduce load, and check motor data / star-delta wiring.", "Lock out and inspect power cables for short-circuit or ground fault; replace power unit if hardware failed."],
      },
      {
        code: "F30002",
        name: "DC-link voltage overvoltage",
        faultType: "Fault",
        pageRef: "p. 365",
        summary: "DC-link voltage exceeded overvoltage limit.",
        oemChecks: ["Increase ramp-down time (p1121) and rounding times (p1130, p1136).", "Activate DC-link voltage controller (p1240 / p1280) and check line voltage (p0210) and phases."],
      },
      {
        code: "F30003",
        name: "DC-link voltage undervoltage",
        faultType: "Fault",
        pageRef: "p. 365 (LH13 p. 523)",
        summary: "Power unit detected an undervoltage condition in the DC link.",
        oemChecks: ["Check incoming line supply voltage, all line phases, and supply voltage setting p0210."],
      },
      {
        code: "F30004",
        name: "Inverter overtemperature",
        faultType: "Fault",
        pageRef: "p. 366 (LH13 p. 524)",
        summary: "Power unit heatsink temperature exceeded permissible limit (distinct from F30011).",
        oemChecks: ["Check whether the inverter fan is running and ambient temperature is in permissible range.", "Check motor overload and reduce pulse frequency (p1800) if above rated."],
      },
      {
        code: "F30011",
        name: "Line phase failure",
        faultType: "Fault",
        pageRef: "p. 366 (LH13 p. 525)",
        summary: "Line phase failure in main circuit (DC-link voltage ripple exceeded permissible limit). Do not confuse with F30004 heatsink overtemperature.",
        oemChecks: ["Check inverter input fuses and incoming three-phase line symmetry.", "Check motor feeder cables; see LH13 p. 525 before touching p1810/p1806."],
      },
      {
        code: "F30021",
        name: "Ground fault",
        faultType: "Fault",
        pageRef: "p. 366",
        summary: "Power unit detected a ground fault on the output circuit.",
        oemChecks: ["Lock out power and check power cable connections, motor insulation, current transformer, and brake cable/contacts."],
      },
    ],
    clearing: {
      heading: "Reading the fault buffer and acknowledging a SINAMICS G120C fault",
      pageRef: "A5E34263257B AF, pp. 359–360",
      safetyNote:
        "Disconnect power and wait for DC-link discharge per the Siemens Operating Instructions before opening covers or checking fuses/cables. Acknowledging a fault does not prove the machine is safe to restart.",
      steps: [
        "Inspect the fault buffer before acknowledging: r0945 displays fault codes, r0949 displays additional fault values, and r2131 shows the oldest active fault code (p. 359).",
        "Remove the underlying fault cause per Table 8-8 (pp. 361–367) and the SINAMICS List Manual.",
        "Acknowledge the fault according to its acknowledgement mode (p2127, p. 360): either IMMEDIATE acknowledgement once the cause is cleared (via operator panel, digital input, or fieldbus) or POWER ON reset where required.",
      ],
    },
    faqs: [
      {
        question: "What does Siemens SINAMICS G120C fault F30011 mean?",
        answer:
          "In Siemens SINAMICS G120C Operating Instructions A5E34263257B AF (p. 366) and List Manual A5E33840768B AA (p. 525), F30011 is 'Power unit: Line phase failure in main circuit' caused by excessive DC-link voltage ripple — not heatsink overtemperature. Heatsink overtemperature is F30004 (p. 366 / LH13 p. 524).",
      },
      {
        question: "What is the difference between F07801 and F30001 on a SINAMICS G120C?",
        answer:
          "In A5E34263257B AF, F07801 (p. 364) is Motor overcurrent (checking p0640 limits, p1120 ramp, motor data, and short/ground faults), while F30001 (p. 365) is Power unit: Overcurrent detected at the power stage.",
      },
      {
        question: "Which parameters show the SINAMICS G120C fault history?",
        answer:
          "Section 8.4 (p. 359 of A5E34263257B AF) lists r0945 (Fault code), r0948 (Fault time received in ms), r0949 (Fault value), r2131 (Actual oldest active fault code), and p0952 (Fault cases counter; setting p0952 = 0 clears the fault buffer and history).",
      },
      {
        question: "Do these codes cover every SINAMICS G120 Control Unit?",
        answer:
          "These entries were verified specifically against the G120C FW V4.7 SP9 Operating Instructions (A5E34263257B AF) and G120C List Manual (A5E33840768B AA). Attach your exact Control Unit's Siemens manual in MIRA to verify firmware-specific codes.",
      },
    ],
    relatedLinks: [
      { href: "/blog/siemens-g120c-f30011-line-phase-failure", title: "Deep dive: G120C F30011 vs F30004", subtitle: "Full source-verified correction article" },
      { href: "/parameters/siemens-sinamics-g120", title: "SINAMICS G120 parameter lookup", subtitle: "Clean-room cited parameters — MIRA by FactoryLM" },
      { href: "/equipment", title: "OEM equipment guides", subtitle: "PowerFlex, GS10, SINAMICS G120, ACS580" },
      { href: "/start", title: "Ask MIRA with your Siemens manual", subtitle: "Free workspace for technicians" },
    ],
  },

  // ── 4. ABB ACS580 ───────────────────────────────────────────────────────
  {
    slug: "abb-acs580",
    path: "/abb-acs580-fault-codes",
    aliases: [
      "/equipment/abb-acs580",
      "/acs580-fault-codes",
      "/abb-acs580-fault-codes/",
      "/equipment/abb-acs580/",
      "/acs580-fault-codes/",
    ],
    manufacturer: "ABB",
    exactModel: "ACS580",
    series: "ABB General Purpose Drives — ACS580 Standard Control Program",
    equipmentCategory: "Variable Frequency Drive (VFD)",
    title: "ABB ACS580 Fault Codes: List & Manual Pages",
    metaDescription:
      "26 verified ABB ACS580 hex fault codes (2310, 2330, 3130, 3210, 3220, 4210, 5091, 7121, 7510) from 3AXD50000016097 Rev J (2025-10-01), pp. 538 & 553-565.",
    eyebrow: "Drive fault codes · ABB ACS580",
    h1: "ABB ACS580 fault codes",
    lede: "Verified hexadecimal fault codes from the ABB ACS580 Standard Control Program Firmware Manual (3AXD50000016097 Rev J, 2025-10-01), Chapter 9 Fault tracing.",
    updated: CONTENT_LAST_UPDATED,
    source: {
      title: "ACS580 standard control program Firmware manual",
      publicationNumber: "3AXD50000016097",
      revision: "Rev J (EN)",
      publishedDate: "2025-10-01",
      section: "Chapter 9: Fault tracing — Fault reset & Fault messages",
      pages: "pp. 538, 553–565 (PDF pp. 536, 551–563)",
      officialUrl: "https://search.abb.com/library/Download.aspx?DocumentID=3AXD50000016097&LanguageCode=en&DocumentPartId=1&Action=Launch",
      verifiedDate: CONTENT_LAST_UPDATED,
      scopeNote:
        "Applies to ABB ACS580-01, ACS580-04, and ACS580-07 drives running the standard control program. Codes are hexadecimal; some faults include an auxiliary code providing phase or sub-cause detail.",
    },
    faults: [
      {
        code: "1080",
        name: "Backup/Restore timeout",
        faultType: "Fault",
        pageRef: "p. 553",
        summary: "Control panel or PC tool failed to communicate with drive during backup or restore.",
        oemChecks: ["Request backup or restore again and verify panel/PC tool connection."],
      },
      {
        code: "1081",
        name: "Rating ID fault",
        faultType: "Fault",
        pageRef: "p. 553",
        summary: "Drive software could not read the drive rating ID.",
        oemChecks: ["Reset the fault so the drive rereads rating ID; if it reappears, cycle power; if persistent, contact ABB."],
      },
      {
        code: "2281",
        name: "Calibration",
        faultType: "Fault (aux 0001–0004)",
        pageRef: "p. 553",
        summary: "Output phase current measurement offset or phase U2/W2 gain difference is too great.",
        oemChecks: ["Run Current measurement calibration via parameter 99.13; contact ABB if persistent."],
      },
      {
        code: "2310",
        name: "Overcurrent",
        faultType: "Fault (aux XXXYYYZZ)",
        pageRef: "p. 554",
        summary: "Output current exceeded internal fault limit (may also be caused by earth fault or supply phase loss; no aux code = HW overcurrent, bit 7 = SW overcurrent).",
        oemChecks: ["Check motor load and acceleration times (parameter groups 23, 26, or 28) and motor start-up data (group 99).", "Check motor/cable phasing, delta/star connection, and confirm no power factor capacitors or surge absorbers are on motor cable.", "Lock out and measure insulation resistance of motor and cables for earth faults."],
      },
      {
        code: "2330",
        name: "Earth leakage",
        faultType: "Fault",
        pageRef: "p. 555",
        summary: "Drive detected load unbalance typically caused by an earth fault in the motor or motor cable.",
        oemChecks: ["Verify no power factor correction capacitors or surge absorbers are on the motor cable.", "Lock out and measure motor/cable insulation resistance."],
      },
      {
        code: "2381",
        name: "IGBT overload",
        faultType: "Fault",
        pageRef: "p. 555",
        summary: "Excessive IGBT junction-to-case temperature (can also be activated by a motor cable short circuit).",
        oemChecks: ["Check motor cable, ambient conditions, airflow, cooling fan, heatsink dust, and motor vs drive power."],
      },
      {
        code: "3130",
        name: "Input phase loss",
        faultType: "Programmable (31.21)",
        pageRef: "p. 555",
        summary: "Intermediate circuit DC voltage is oscillating due to a missing input power phase or blown fuse.",
        oemChecks: ["Check input power fuses, loose power cable connections, and supply phase balance.", "If supply phases are verified healthy and trips continue, review parameter 97.48 Udc stabilizer."],
      },
      {
        code: "3181",
        name: "Wiring or earth fault",
        faultType: "Programmable (31.23)",
        pageRef: "p. 555",
        summary: "Incorrect input power and motor cable connection or earth fault.",
        oemChecks: ["Lock out power and verify input power vs motor output cable terminations."],
      },
      {
        code: "3210",
        name: "DC link overvoltage",
        faultType: "Fault",
        pageRef: "p. 556",
        summary: "Excessive intermediate circuit DC voltage.",
        oemChecks: ["Verify parameter 30.30 Overvoltage control is on and supply voltage matches nominal drive rating.", "Check deceleration time, coast-to-stop option, or brake chopper/resistor sizing."],
      },
      {
        code: "3220",
        name: "DC link undervoltage",
        faultType: "Fault",
        pageRef: "p. 556",
        summary: "Intermediate circuit DC voltage is insufficient due to missing supply phase, blown fuse, or rectifier bridge fault.",
        oemChecks: ["Check supply cabling, input fuses, and upstream switchgear."],
      },
      {
        code: "3381",
        name: "Output phase loss",
        faultType: "Programmable (31.19)",
        pageRef: "p. 556",
        summary: "Motor circuit fault due to missing motor connection (not all three phases connected).",
        oemChecks: ["Lock out power and inspect motor cable connections and any motor-side contactor/disconnect."],
      },
      {
        code: "4110",
        name: "Control board temperature",
        faultType: "Fault",
        pageRef: "p. 556",
        summary: "Control unit temperature is too high.",
        oemChecks: ["Check drive cooling and auxiliary cooling fan operation."],
      },
      {
        code: "4210",
        name: "IGBT overtemperature",
        faultType: "Fault",
        pageRef: "p. 556",
        summary: "Estimated drive IGBT temperature is excessive.",
        oemChecks: ["Check ambient conditions, airflow, fan operation, heatsink dust, and motor vs drive rating."],
      },
      {
        code: "4290",
        name: "Cooling",
        faultType: "Fault",
        pageRef: "p. 557",
        summary: "Drive module temperature is excessive.",
        oemChecks: ["Check ambient temperature and ensure load current stays within derated drive capacity (see the Derating section in the Hardware manual for IP21/IP55 frame temperature limits).", "Check drive cooling airflow, fan operation, cabinet interior, and heatsink dust."],
      },
      {
        code: "4310 / 4380",
        name: "Excess temperature / Excess temperature difference",
        faultType: "Fault",
        pageRef: "p. 557",
        summary: "4310: Power unit module temperature excessive. 4380: High temperature difference between IGBTs of different phases.",
        oemChecks: ["Check motor cabling and cooling of drive module(s)."],
      },
      {
        code: "4981",
        name: "External temperature 1",
        faultType: "Editable fault",
        pageRef: "p. 557",
        summary: "Measured temperature 1 (parameter 35.02) exceeded fault limit.",
        oemChecks: ["Inspect parameter 35.02 Measured temperature 1 and check cooling of the monitored motor/equipment."],
      },
      {
        code: "5090 / 5091",
        name: "STO hardware failure / Safe torque off",
        faultType: "Safety Fault (31.22)",
        pageRef: "p. 558",
        summary: "5090: STO hardware diagnostics detected failure. 5091: STO circuit opened during start or run.",
        oemChecks: ["For 5091, check safety circuit connections on connector STO and parameter 95.04 Control board supply (see parameter 31.22, p. 355).", "For 5090, record the auxiliary code and contact ABB."],
      },
      {
        code: "50A0",
        name: "Fan",
        faultType: "Fault",
        pageRef: "p. 559",
        summary: "Main cooling fan stuck or disconnected.",
        oemChecks: ["Check fan operation and connector; replace fan if faulty."],
      },
      {
        code: "5681 / 5682",
        name: "PU communication / Power unit lost",
        faultType: "Fault",
        pageRef: "p. 559",
        summary: "Communication errors or lost connection between drive control unit and power unit.",
        oemChecks: ["Check connection between control unit and power unit and verify parameter 95.04 Control board supply."],
      },
      {
        code: "6200",
        name: "Checksum mismatch",
        faultType: "Fault",
        pageRef: "p. 559",
        summary: "Parameter checksum 96.68 / 96.69 disagrees with approved checksum 96.71 / 96.72.",
        oemChecks: ["Revert unauthorized parameter changes, or approve valid changes via parameter 96.55 bit 12/13."],
      },
      {
        code: "7121",
        name: "Motor stall",
        faultType: "Programmable (31.24)",
        pageRef: "p. 562",
        summary: "Motor is operating in stall region (excessive load or insufficient motor power).",
        oemChecks: ["Check mechanical load, drive ratings, and parameter 31.24 Stall function settings."],
      },
      {
        code: "7122",
        name: "Motor overload",
        faultType: "Fault",
        pageRef: "p. 562",
        summary: "Continuous average motor current is above defined motor nominal current.",
        oemChecks: ["Confirm motor rotation is unobstructed and check motor overload parameters 35.51–35.53 and 35.55–35.56."],
      },
      {
        code: "7181 / 7183",
        name: "Brake resistor / BR excess temperature",
        faultType: "Fault",
        pageRef: "p. 562",
        summary: "7181: Brake resistor broken or disconnected. 7183: Brake resistor temperature exceeded parameter 43.11 limit.",
        oemChecks: ["Let resistor cool down, inspect resistor wiring/condition, and check parameter group 43 Brake chopper settings and braking duty cycle."],
      },
      {
        code: "7310",
        name: "Overspeed",
        faultType: "Fault",
        pageRef: "p. 563",
        summary: "Motor turning faster than highest allowed speed.",
        oemChecks: ["Verify parameters 30.11 Minimum speed and 30.12 Maximum speed, braking torque adequacy, and brake chopper/resistor requirement."],
      },
      {
        code: "7510",
        name: "FBA A communication",
        faultType: "Programmable (50.02)",
        pageRef: "p. 563",
        summary: "Cyclical communication between drive and fieldbus adapter module A (or PLC) was lost.",
        oemChecks: ["Check fieldbus cable connections, PLC communication status, and parameter groups 50–53."],
      },
      {
        code: "80A0 & 9081",
        name: "AI supervision / External fault 1",
        faultType: "Programmable (12.03 / 31.01)",
        pageRef: "p. 564",
        summary: "80A0: Analog input outside configured group 12 limits (aux 0001–0004). 9081: External device 1 fault triggered.",
        oemChecks: ["For 80A0, check analog signal level, wiring, and group 12 limits; for 9081, inspect external device 1 and parameter 31.01."],
      },
    ],
    clearing: {
      heading: "Resetting an ABB ACS580 fault",
      pageRef: "3AXD50000016097 Rev J, p. 538",
      safetyNote:
        "Disconnect power and follow ABB Safety Instructions (3AXD50000037978) plus site lockout/tagout before opening the drive or testing motor insulation. Confirm the machine is safe to start before resetting.",
      steps: [
        "Record the hexadecimal fault code and any auxiliary code from the control panel or event log before resetting.",
        "Correct the underlying cause listed in Chapter 9 Fault messages (pp. 553–565).",
        "Reset the latched fault from the configured reset source (Menu → Primary settings → Advanced functions → Reset faults manually, or parameter 31.11 Fault reset selection: control panel, Drive composer PC tool, digital input, or fieldbus). Resetting logs event 64FF Fault reset.",
        "Where the fault listing requires a control unit reboot (for example 6181 or 64E1), cycle drive power or trigger parameter 96.08 Control board boot.",
      ],
    },
    faqs: [
      {
        question: "What does ABB ACS580 fault 2310 mean?",
        answer:
          "In ABB ACS580 Firmware Manual 3AXD50000016097 Rev J (p. 554), fault 2310 is Overcurrent: output current exceeded the internal fault limit. It can also be triggered by an earth fault or supply phase loss. The manual lists checking motor load, ramp times (groups 23/26/28), motor start-up data (group 99), motor/cable phasing, and measuring insulation resistance.",
      },
      {
        question: "What is the difference between ACS580 fault 3210 and 3220?",
        answer:
          "In 3AXD50000016097 Rev J (p. 556), 3210 is DC link overvoltage (excessive intermediate DC voltage — check parameter 30.30 Overvoltage control, supply voltage, deceleration time, or brake chopper/resistor), while 3220 is DC link undervoltage (insufficient DC voltage — check supply cabling, fuses, and switchgear).",
      },
      {
        question: "How do I reset a latched fault on an ABB ACS580?",
        answer:
          "Per Chapter 9 (p. 538 of 3AXD50000016097 Rev J), after removing the cause, reset the fault from the source configured in parameter 31.11 Fault reset selection (control panel, Drive composer, digital input, or fieldbus). Certain internal faults require a reboot via power cycle or parameter 96.08 Control board boot.",
      },
      {
        question: "What does ACS580 fault 5091 (Safe torque off) mean?",
        answer:
          "Fault 5091 (p. 558) indicates Safe Torque Off is active — safety circuit signal(s) on the STO connector opened during start or run. Check safety circuit wiring, parameter 31.22 STO indication run/stop (p. 355), and parameter 95.04 Control board supply.",
      },
    ],
    relatedLinks: [
      { href: "/powerflex-525-fault-codes", title: "PowerFlex 525 fault codes", subtitle: "48 verified codes from 520-UM001O-EN-E" },
      { href: "/equipment", title: "OEM equipment guides", subtitle: "PowerFlex, GS10, SINAMICS G120, ACS580" },
      { href: "/start", title: "Ask MIRA with your ACS580 manual", subtitle: "Free workspace for technicians" },
    ],
  },
];

export const PUBLISHED_EQUIPMENT_GUIDES = [
  ...EQUIPMENT_GUIDES,
  ...PACK_EQUIPMENT_GUIDES,
  ...FAULT_GUIDES,
];

export const EQUIPMENT_GUIDE_BY_PATH = new Map<string, EquipmentGuide>(
  PUBLISHED_EQUIPMENT_GUIDES.map((g) => [g.path, g]),
);

export const EQUIPMENT_ALIAS_REDIRECTS: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries([
    ["/guides", "/equipment"],
    ["/guides/", "/equipment"],
    ["/equipment/", "/equipment"],
    ["/equipment/powerflex-525", "/powerflex-525-fault-codes"],
    ["/equipment/powerflex-525/", "/powerflex-525-fault-codes"],
    ...PUBLISHED_EQUIPMENT_GUIDES.flatMap((g) => g.aliases.map((alias) => [alias, g.path] as const)),
  ]),
);
