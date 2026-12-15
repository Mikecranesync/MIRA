/**
 * Structured, safety-conscious, zero-invention data for the FactoryLM Free
 * Industrial Maintenance Toolkit (10 core resources).
 *
 * - OEM fault codes & manuals are derived strictly from existing verified
 *   catalogs (equipment-guides-data.ts, parameter-catalog.ts, swap-catalog.ts).
 * - Universal flowchart, pocket reference, discipline checklists, and shop-floor
 *   templates follow standard OSHA 1910.147 / NFPA 70E / engineering discipline
 *   without inventing proprietary OEM specifications.
 */
import {
  EQUIPMENT_CATALOG_CARDS,
  PACK_EQUIPMENT_GUIDES,
  PUBLISHED_EQUIPMENT_GUIDES,
} from "./equipment-guides-data.js";
import { faultAnchorId } from "./content-system.js";
import {
  auditPublishedFaultCatalog,
  classifyFaultEntry,
  isGuideQuarantined,
  type FaultVerificationTier,
} from "./fault-verification.js";
import { PACK_PARAMETER_GUIDES } from "./parameter-catalog.js";
import { SWAP_CATALOG } from "./swap-catalog.js";

export const TOOLKIT_UPDATED = "2026-12-14";

export interface ToolkitCatalogItem {
  readonly number: number;
  readonly slug: string;
  readonly path: string;
  readonly title: string;
  readonly category: "Diagnostics" | "OEM Reference" | "Calculators" | "Templates & Assets";
  readonly badges: readonly string[];
  readonly summary: string;
  readonly keywords: string;
}

export const TOOLKIT_ITEMS: readonly ToolkitCatalogItem[] = [
  {
    number: 1,
    slug: "flowchart",
    path: "/toolkit/flowchart",
    title: "Universal Industrial Troubleshooting Flowchart",
    category: "Diagnostics",
    badges: ["Interactive", "Printable 1-Page", "LOTO-First"],
    summary: "7-stage half-split root-cause decision workflow covering Electrical, Mechanical, Hydraulic, and Pneumatic faults with mandatory energy-isolation checks.",
    keywords: "flowchart universal troubleshooting half split loto root cause diagnostic tree",
  },
  {
    number: 2,
    slug: "pocket-reference",
    path: "/toolkit/pocket-reference",
    title: "Industrial Maintenance Pocket Reference Guide",
    category: "OEM Reference",
    badges: ["Printable 1-Page", "Mobile Quick-Card"],
    summary: "Core electrical formulas, 3-phase motor tables, 4–20 mA scaling table, NEMA insulation classes, and OSHA 1910.147 LOTO steps in one shop-floor sheet.",
    keywords: "pocket reference cheat sheet ohms law 4-20ma sync speed loto nfpa 70e",
  },
  {
    number: 3,
    slug: "fault-lookup",
    path: "/toolkit/fault-lookup",
    title: "Universal Fault-Code Lookup",
    category: "OEM Reference",
    badges: ["Interactive Search", "OEM-Cited"],
    summary: "Instant search across 700+ verified OEM fault codes (parameters & unverified legacy imports excluded) across 11 manufacturers with manual publication numbers and page citations.",
    keywords: "fault code lookup vfd powerflex sinamics g120 acs580 ga500 gs10 f004 f30001",
  },
  {
    number: 4,
    slug: "manuals",
    path: "/toolkit/manuals",
    title: "OEM Manual Finder",
    category: "OEM Reference",
    badges: ["Verified Publications", "Zero Mirrors"],
    summary: "Search verified OEM publication numbers, revisions, direct official manufacturer links, and matching cited fault and parameter guides.",
    keywords: "oem manual finder publication pdf rockwell siemens abb yaskawa automationdirect",
  },
  {
    number: 5,
    slug: "calculators",
    path: "/toolkit/calculators",
    title: "Industrial Engineering Calculator Library",
    category: "Calculators",
    badges: ["6 Calculators", "Works Offline"],
    summary: "Ohm's Law, 3-Phase Motor FLA & kW, Synchronous Speed & Slip, 4–20 mA Loop Scaler (with NAMUR NE43 fault detection), Hydraulic Cylinder, and Pneumatic SCFM.",
    keywords: "calculator ohms law motor fla 3 phase slip 4-20ma hydraulic cylinder pneumatic scfm",
  },
  {
    number: 6,
    slug: "references",
    path: "/toolkit/references",
    title: "Electrical, Mechanical, Hydraulic & Pneumatic References",
    category: "Diagnostics",
    badges: ["4 Disciplines", "Printable"],
    summary: "Structured symptom-to-verification diagnostic tables across electrical controls, rotating mechanical equipment, hydraulic power units, and compressed air systems.",
    keywords: "electrical mechanical hydraulic pneumatic troubleshooting reference vibration bearing pressure",
  },
  {
    number: 7,
    slug: "nameplate-reader",
    path: "/toolkit/nameplate-reader",
    title: "Motor Nameplate Reader & Decoder",
    category: "Calculators",
    badges: ["Interactive Decoder", "NEMA / IEC"],
    summary: "Decode motor voltage, FLA, RPM, inferred poles, slip %, service-factor amps, NEMA insulation thermal class, enclosure rating, and VFD inverter-duty checks.",
    keywords: "motor nameplate reader decoder nema iec fla service factor insulation class tefc",
  },
  {
    number: 8,
    slug: "cross-reference",
    path: "/toolkit/cross-reference",
    title: "Industrial Component Cross-Reference",
    category: "OEM Reference",
    badges: ["Rosetta Stone Live", "45 Swap Pairs"],
    summary: "Translate VFD fault codes and parameters across 20 drive models (45 verified A→B swap guides + 1,893 parameters) plus a pre-swap safety verification checklist.",
    keywords: "cross reference swap rosetta stone parameter drive replacement powerflex sinamics gs10",
  },
  {
    number: 9,
    slug: "templates",
    path: "/toolkit/templates",
    title: "Maintenance Templates & Worksheets",
    category: "Templates & Assets",
    badges: ["4 Printable Forms", "Copy-Ready"],
    summary: "Print-ready 2 AM Shift Passdown Sheet, 5-Why Root-Cause Analysis Worksheet, PM Inspection Checklist, and LOTO Pre-Work Readiness Planning Sheet.",
    keywords: "templates worksheets shift passdown 5 why rca pm checklist loto planning",
  },
  {
    number: 10,
    slug: "machine-passport",
    path: "/toolkit/machine-passport",
    title: "Machine Passport (Free QR Asset Card)",
    category: "Templates & Assets",
    badges: ["Live QR Generator", "Printable Card"],
    summary: "Generate a printable, QR-coded Machine Passport card with asset identity, voltage/FLA, OEM manual reference, and critical spares for inside any panel door.",
    keywords: "machine passport qr code asset tag cabinet card equipment notebook",
  },
];

export interface FlowchartStep {
  readonly id: string;
  readonly stage: number;
  readonly stageCode: string;
  readonly navLabel: string;
  readonly title: string;
  readonly safetyGate: string;
  readonly question: string;
  readonly checks: readonly string[];
  readonly yesLabel: string;
  readonly yesNext: string;
  readonly noLabel: string;
  readonly noNext: string;
}

export const UNIVERSAL_FLOWCHART_STEPS: readonly FlowchartStep[] = [
  {
    id: "stage-1-safety",
    stage: 1,
    stageCode: "1",
    navLabel: "Stage 1: Safety",
    title: "Safety Perimeter & Hazard Assessment",
    safetyGate: "OSHA 1910.147 (LOTO) & NFPA 70E: Never open energized 480V panels, bypass safety interlocks, or break pressurized hydraulic/steam lines without authorized procedures and PPE.",
    question: "Is the area clear of immediate hazards (arc flash, stored pressure, unexpected motion, thermal/chemical release) and is the machine in a known safe state?",
    checks: [
      "Verify E-stop status, guard interlocks, and nearby personnel clearance.",
      "Identify ALL energy sources: electrical (including capacitor/DC bus bleed time), pneumatic, hydraulic, gravity/suspended loads, and thermal.",
      "Do NOT cycle power or press Reset before recording the exact fault display.",
    ],
    yesLabel: "Area safe — proceed to capture evidence",
    yesNext: "stage-2-evidence",
    noLabel: "Hazard present — STOP & isolate first",
    noNext: "stop-isolate",
  },
  {
    id: "stage-2-evidence",
    stage: 2,
    stageCode: "2",
    navLabel: "Stage 2: Evidence",
    title: "Capture Fault Evidence Before Clearing",
    safetyGate: "Observe through viewing windows or HMI first; do not touch live terminals.",
    question: "Did you capture the exact fault code/HMI alarm, indicator LEDs, machine state at failure, and what changed since the last normal run?",
    checks: [
      "Photograph the exact VFD/PLC fault code, HMI alarm timestamp, and cabinet selector switches.",
      "Note operating phase: at startup, during acceleration, steady-state load, deceleration, or idle.",
      "Ask the operator: any jams, product changeover, recent maintenance, power sag, or unusual noise/odor?",
    ],
    yesLabel: "Evidence captured — check primary utilities",
    yesNext: "stage-3-utilities",
    noLabel: "Need to look up an OEM fault code first",
    noNext: "link-fault-lookup",
  },
  {
    id: "stage-3-utilities",
    stage: 3,
    stageCode: "3",
    navLabel: "Stage 3: Utilities",
    title: "Verify Primary Energy & Permissives",
    safetyGate: "Qualified electrical personnel with rated CAT III/IV meter & PPE only for live voltage checks.",
    question: "Are incoming utilities (3-phase line power, 24 VDC control power, plant air PSI, hydraulic fluid level/pressure) and safety permissives (E-stops, light curtains, guard doors) healthy?",
    checks: [
      "Check main disconnect, branch breakers/fuses, 24 VDC power supply status LED, and phase-monitor relay.",
      "Verify compressed air FRL gauge pressure and hydraulic reservoir level/temperature/pump pressure.",
      "Confirm safety relay RUN/OK LED and PLC RUN mode (not FAULT or PROGRAM).",
    ],
    yesLabel: "Utilities & permissives healthy — split control vs. power",
    yesNext: "stage-4-split",
    noLabel: "Utility or permissive missing — restore upstream supply",
    noNext: "branch-utilities",
  },
  {
    id: "stage-4-split",
    stage: 4,
    stageCode: "4",
    navLabel: "Stage 4: Half-Split",
    title: "Half-Split: Control Command vs. Power / Actuator",
    safetyGate: "Confirm machine cannot cause injury if command signal or output changes state.",
    question: "Is the controller (PLC / VFD / Relay) actually outputting the run/actuate command to the field device?",
    checks: [
      "Inspect PLC output LED / HMI status / VFD Run command & speed reference (Hz or 4–20 mA).",
      "For pneumatic/hydraulic valves: check solenoid coil indicator LED only. DANGER — Do NOT operate manual valve overrides: manual overrides bypass PLC logic and safety interlocks and can cause unexpected high-force motion or crushing. A clear motion zone is NOT sufficient protection; any manual actuation requires formal site-authorized written procedures, physical guarding/blocking, and qualified safety authorization.",
      "If NO command is issued → fault is UPSTREAM (inputs, sensors, interlocks, logic, comms).",
      "If command IS issued but machine fails to move/trips → fault is DOWNSTREAM (wiring, drive/starter, actuator, mechanical load).",
    ],
    yesLabel: "Command IS present → isolate downstream power / load",
    yesNext: "stage-5-downstream",
    noLabel: "Command NOT present → isolate upstream inputs / logic",
    noNext: "stage-5-upstream",
  },
  {
    id: "stage-5-upstream",
    stage: 5,
    stageCode: "5A",
    navLabel: "5A: Upstream",
    title: "Upstream Isolation (Inputs, Sensors, Comms & Interlocks)",
    safetyGate: "Lock out before disconnecting/replacing sensors in hazardous motion zones.",
    question: "Have you traced which missing input, faulted sensor, open interlock, or fieldbus/network drop is blocking the permissive?",
    checks: [
      "Check sensor power (24 VDC), target alignment, dirty photoeye lenses, or damaged cable glands.",
      "Verify 4–20 mA analog signals with a clamp-on mA meter first (NAMUR NE43 failure indication bands: ≤ 3.6 mA low-side fault indication / ≥ 21.0 mA high-side fault indication — verify actual cause and upscale/downscale burnout behavior against the applicable device documentation).",
      "Inspect Ethernet/IP, PROFINET, or Modbus link LEDs and compare against the electrical schematic sheet.",
    ],
    yesLabel: "Upstream root cause identified → verify & repair under LOTO",
    yesNext: "stage-6-verify",
    noLabel: "Still ambiguous → open discipline checklists & escalation",
    noNext: "branch-discipline-help",
  },
  {
    id: "stage-5-downstream",
    stage: 5,
    stageCode: "5B",
    navLabel: "5B: Downstream",
    title: "Downstream Isolation (Electrical, Mechanical, Hydraulic, Pneumatic)",
    safetyGate: "Apply full OSHA 1910.147 LOTO and verify zero energy (on 480V VFDs, DC bus sits at ~650–680 VDC and bleed resistors can fail open — wait OEM bleed time and verify 0 VDC DC+ to DC− and to ground with a CAT III/IV ≥1000V meter using Live-Dead-Live) before touching wiring, couplings, belts, or cylinders.",
    question: "After isolating power/pressure under LOTO, did you separate the mechanical load from the prime mover/actuator to pinpoint electrical vs. mechanical vs. fluid-power failure?",
    checks: [
      "Electrical: Check motor winding phase-to-phase balance & insulation resistance (megohmmeter) ONLY after disconnecting from VFD.",
      "Mechanical: Check for belt jam, seized bearings, failed coupling, gearbox binding, or misalignment.",
      "Hydraulic/Pneumatic: Check clogged filters, stuck spool valve, leaking cylinder seals, or relief valve setting.",
    ],
    yesLabel: "Root cause isolated — verify against OEM manual before repair",
    yesNext: "stage-6-verify",
    noLabel: "Still ambiguous → open 4-discipline checklists & escalation",
    noNext: "branch-discipline-help",
  },
  {
    id: "stage-6-verify",
    stage: 6,
    stageCode: "6",
    navLabel: "Stage 6: Restore",
    title: "OEM Verification, Safe Restoration & Shift Passdown",
    safetyGate: "Reinstall all guards, clear tools and personnel, follow site LOTO removal sequence, and verify normal amps/pressure/temperature under load.",
    question: "Have you confirmed the fix against the exact OEM manual, verified normal running parameters under load, and documented the fix for the next shift?",
    checks: [
      "Verify parameter values, torque specs, or replacement part ratings directly in the OEM manual.",
      "Restore energy in controlled sequence; observe motor current (compare to nameplate FLA), pressure, temperature, and cycle timing.",
      "Record machine ID, fault code, verified root cause, parts used, and follow-up PM item in a Shift Passdown note or MIRA Equipment Notebook.",
    ],
    yesLabel: "Equipment restored & documented",
    yesNext: "complete-restored",
    noLabel: "Fault recurs — escalate & capture full passdown",
    noNext: "complete-escalate",
  },
];

export interface DisciplineRow {
  readonly symptom: string;
  readonly probableCauses: string;
  readonly safeCheck: string;
  readonly safetyNote: string;
}

export interface DisciplineReference {
  readonly id: "electrical" | "mechanical" | "hydraulic" | "pneumatic";
  readonly title: string;
  readonly intro: string;
  readonly rows: readonly DisciplineRow[];
}

export const DISCIPLINE_REFERENCES: readonly DisciplineReference[] = [
  {
    id: "electrical",
    title: "Electrical & Controls",
    intro: "General diagnostic checks for 3-phase power, VFD drives, 24 VDC control circuits, and field instrumentation. Always verify specific ratings in the OEM manual.",
    rows: [
      {
        symptom: "VFD trips on Overcurrent during acceleration",
        probableCauses: "Mechanical binding/jam, acceleration ramp too short for inertia, incorrect motor FLA/voltage params, shorted motor cable or stator winding.",
        safeCheck: "Inspect load for mechanical bind under LOTO; verify nameplate parameters in drive; megger motor/cable ONLY with VFD output leads disconnected.",
        safetyNote: "480V VFD DC bus sits at ~650–680 VDC and bleed resistors can fail open. Wait full OEM discharge time and verify 0 VDC (DC+ to DC− and to ground) with a CAT III/IV ≥1000V meter (Live-Dead-Live) before touching terminals.",
      },
      {
        symptom: "VFD trips on DC Bus Overvoltage during stop",
        probableCauses: "Deceleration ramp too fast for high-inertia load (regeneration), high incoming line voltage, open/missing dynamic braking resistor.",
        safeCheck: "Check line-to-line voltage balance; after full LOTO and 0 VDC verification across the DC bus, inspect braking resistor continuity; verify decel time and bus regulator settings in OEM manual.",
        safetyNote: "Braking resistors run hot and connect to ~650–680 VDC bus voltage — wait full OEM bleed time and verify 0 VDC before touching.",
      },
      {
        symptom: "24 VDC control circuit dead or intermittently rebooting PLC",
        probableCauses: "Overloaded 24 VDC supply, shorted field sensor cable, loose neutral/DC common terminal, tripped supplementary protector.",
        safeCheck: "Check PSU status LED; isolate field branch circuits one at a time; inspect 24 VDC supply output voltage and ripple.",
        safetyNote: "Verify 120/240 VAC primary feed isolation before tightening power-supply terminals.",
      },
      {
        symptom: "4–20 mA analog reading stuck at zero or faulted",
        probableCauses: "NAMUR NE43 low-side failure indication (≤ 3.6 mA — e.g., open loop, lost 24 VDC supply, or downscale-configured transmitter fault), blown loop fuse, reversed polarity, or NAMUR NE43 high-side failure indication (≥ 21.0 mA — verify actual cause and burnout direction against device documentation).",
        safeCheck: "Prefer a clamp-on mA process meter without breaking the loop; if measuring in series or across a 250 Ω shunt (1–5 V), coordinate with operations first because opening the loop drops signal to 0 mA.",
        safetyNote: "Opening an active 4–20 mA loop drops the process signal to 0 mA and can trip interlocks or valves — coordinate with operations first.",
      },
    ],
  },
  {
    id: "mechanical",
    title: "Mechanical & Rotating Equipment",
    intro: "General checks for motors, gearboxes, belts, chains, bearings, and conveyors.",
    rows: [
      {
        symptom: "Rising bearing temperature, whining, or grinding noise",
        probableCauses: "Lubrication starvation or over-greasing, shaft misalignment, excessive belt tension, electrical fluting (VFD shaft current), fatigue spalling.",
        safeCheck: "Use non-contact IR thermometer and stethoscope safely outside guards; under LOTO inspect coupling alignment, belt tension, and grease condition.",
        safetyNote: "Never reach past rotating shaft guards or inspect belts while energized.",
      },
      {
        symptom: "Conveyor belt tracking off-center or slipping",
        probableCauses: "Material buildup on snub/tail pulleys, misaligned rollers, uneven tensioning, worn lagging, overloaded discharge.",
        safeCheck: "Under LOTO inspect pulley faces for buildup, verify frame squareness, and adjust take-up bolts incrementally.",
        safetyNote: "Lock out conveyor drive before clearing jams or cleaning rollers.",
      },
      {
        symptom: "Excessive vibration on motor-pump or fan assembly",
        probableCauses: "Imbalance (buildup on impeller/blades), soft foot, coupling wear, bent shaft, structural looseness.",
        safeCheck: "Check baseplate mounting bolts and shims under LOTO; inspect coupling elastomer and fan/impeller cleanliness.",
        safetyNote: "Ensure driven fan or pump cannot freewheel/windmill under process flow during LOTO.",
      },
    ],
  },
  {
    id: "hydraulic",
    title: "Hydraulic Systems",
    intro: "General checks for hydraulic power units (HPUs), directional valves, pumps, and cylinders.",
    rows: [
      {
        symptom: "Slow actuator speed or loss of clamping/lifting force",
        probableCauses: "Relief valve bypassing/misadjusted, internal cylinder piston seal bypass, worn pump, clogged suction/pressure filter, low fluid level.",
        safeCheck: "Check reservoir level/temp and filter differential indicator; verify system pressure gauge vs. OEM schematic; use a non-contact IR thermometer (never bare hands) to check for a hot cylinder barrel indicating internal bypass.",
        safetyNote: "HIGH-PRESSURE INJECTION HAZARD: Never check hydraulic leaks or component temperature with bare hands. Bleed accumulators and verify 0 PSI before cracking fittings.",
      },
      {
        symptom: "Loud pump whine / rattling (cavitation or aeration)",
        probableCauses: "Restricted suction strainer, air leak on pump inlet line, cold/high-viscosity oil, low reservoir level.",
        safeCheck: "Check tank level and sight glass for foaming; inspect suction line clamps/valves; verify oil temperature against OEM viscosity spec.",
        safetyNote: "Isolate pump motor and bleed pressure before servicing suction strainers.",
      },
      {
        symptom: "Hydraulic fluid overheating",
        probableCauses: "Continuous relief-valve dumping, fouled heat exchanger / cooling fan failure, excessive internal leakage, wrong fluid viscosity.",
        safeCheck: "Inspect cooler airflow/water flow and temperature drop across cooler using a non-contact IR thermometer; check if relief valve drain line is abnormally hot during idle.",
        safetyNote: "Burn & injection hazard — hydraulic components can exceed 160°F (70°C); use non-contact IR tools only.",
      },
    ],
  },
  {
    id: "pneumatic",
    title: "Pneumatic & Compressed Air Systems",
    intro: "General checks for FRL units, solenoid valves, actuators, and plant air distribution.",
    rows: [
      {
        symptom: "Sluggish cylinder stroke or stalling under load",
        probableCauses: "Low supply pressure, plugged FRL filter element, misadjusted flow-control needle valve, leaking piston seal, exhaust muffler clogged.",
        safeCheck: "Check FRL gauge DURING actuation (static pressure can look normal while dynamic pressure collapses); check exhaust port for continuous blow-by.",
        safetyNote: "Bleed trapped air via lockout dump valve and block suspended loads mechanically before disconnecting airlines.",
      },
      {
        symptom: "Solenoid valve will not shift",
        probableCauses: "No coil voltage (24 VDC / 120 VAC), burned-out coil, pilot air pressure below minimum valve spec, gummy condensate/debris in spool.",
        safeCheck: "Check coil indicator LED and rated voltage while energized (qualified personnel); ONLY AFTER full LOTO and verifying 0 V, disconnect coil leads to measure coil resistance (Ω); verify minimum pilot pressure and drain FRL bowl.",
        safetyNote: "NEVER measure resistance (Ω) on an energized solenoid coil. DANGER — Do NOT operate manual valve overrides: they bypass PLC logic and safety interlocks; standing clear of pinch points is NOT sufficient protection without formal site-authorized written procedures, physical guarding/blocking, and qualified authorization.",
      },
      {
        symptom: "Water or oil contamination in air lines",
        probableCauses: "Failed compressor refrigerated/desiccant dryer, stuck auto-drain on receiver or FRL, oversized coalescing filter overdue for change.",
        safeCheck: "Check air dryer dew-point readout and receiver drain trap; inspect FRL bowl and downstream exhaust ports.",
        safetyNote: "Depressurize FRL bowl before disassembly and wear eye protection.",
      },
    ],
  },
];

export interface MaintenanceTemplate {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly safetyNote?: string;
  readonly fields: readonly { readonly label: string; readonly placeholder: string }[];
  readonly checklistItems: readonly string[];
}

export const MAINTENANCE_TEMPLATES: readonly MaintenanceTemplate[] = [
  {
    id: "shift-passdown",
    title: "2 AM Shift Passdown Sheet",
    subtitle: "Prevent the next shift from repeating 45 minutes of diagnostics. Capture exact fault codes, verified readings, and safe handoff state.",
    fields: [
      { label: "Date / Shift / Technician", placeholder: "e.g. 2026-12-14 · Night Shift · J. Rivera" },
      { label: "Asset Tag / Line / Equipment", placeholder: "e.g. CV-101 · Line 3 Discharge Conveyor · PowerFlex 525" },
      { label: "Observed Fault Code & Symptom", placeholder: "e.g. F004 UnderVoltage at 02:14 during loaded start" },
      { label: "OEM Manual & Page Checked", placeholder: "e.g. 520-UM001O-EN-E, p. 161" },
      { label: "Verified Readings & Checks Completed", placeholder: "e.g. L1-L2 478V, L2-L3 479V, L1-L3 442V — loose L3 lug on upstream disconnect" },
      { label: "Current Machine & LOTO State", placeholder: "e.g. Locked out at MCC-3B awaiting disconnect lug replacement" },
    ],
    checklistItems: [
      "Exact fault code / HMI alarm recorded before any reset",
      "All measurements recorded with units (V, A, Ω, PSI, °F/°C)",
      "Temporary workarounds clearly flagged (never left undocumented)",
      "LOTO lock / tag ownership communicated face-to-face at shift change",
    ],
  },
  {
    id: "rca-5why",
    title: "5-Why Root-Cause Analysis (RCA) Worksheet",
    subtitle: "Move past symptom resets to eliminate repeat downtime.",
    fields: [
      { label: "Problem Statement (Asset, Failure Mode, Downtime)", placeholder: "What failed, when, and what was the operational impact?" },
      { label: "Why 1 (Direct physical cause)", placeholder: "e.g. Motor overload relay tripped at 14.8 A (FLA = 11.0 A)" },
      { label: "Why 2", placeholder: "e.g. Tail pulley bearing seized and dragged conveyor belt" },
      { label: "Why 3", placeholder: "e.g. Washdown water entered bearing housing" },
      { label: "Why 4", placeholder: "e.g. Grease purge PM interval was missed after line schedule change" },
      { label: "Why 5 (Systemic root cause) & Corrective Action + Owner + Due Date", placeholder: "Update PM route, install sealed washdown housing, assign owner & verify in 30 days" },
    ],
    checklistItems: [
      "Each 'Why' is backed by physical evidence, not speculation",
      "Corrective action addresses the systemic cause, not just parts swap",
      "PM schedule or equipment notebook updated so the fix sticks",
    ],
  },
  {
    id: "pm-checklist",
    title: "Preventive Maintenance (PM) Inspection Checklist",
    subtitle: "Standardized multi-discipline baseline PM sheet adaptable to conveyors, pumps, fans, and drive cabinets.",
    fields: [
      { label: "Asset Tag / Equipment Name", placeholder: "e.g. PUMP-04 / Coolant Transfer Pump" },
      { label: "PM Interval & Work Order #", placeholder: "e.g. Monthly · WO-2026-4812" },
      { label: "Baseline Readings (Amps / Temp / Pressure / Vibration)", placeholder: "Record actual values against nameplate & prior baseline" },
      { label: "Follow-Up Deficiencies Found", placeholder: "List parts needed, priority, and whether corrective WO was opened" },
    ],
    checklistItems: [
      "Safety guards, E-stops, and disconnect handles intact and unobstructed",
      "Electrical cabinet clean, filter mats clear, cooling fans running, no discoloration/odor",
      "Motor current balanced across all 3 phases and within nameplate FLA",
      "Bearings, belts, chains, and couplings inspected for wear, tension, and lubrication",
      "Pneumatic FRL drained; hydraulic fluid level, temperature, and filter indicator in normal band",
      "Machine Passport QR label legible and OEM manual revision confirmed",
    ],
  },
  {
    id: "loto-readiness",
    title: "LOTO Pre-Work Planning & Verification Checklist",
    subtitle: "Supplementary pre-job energy-isolation planning aid for maintenance technicians.",
    safetyNote: "CRITICAL BOUNDARY: This generic planning sheet does NOT replace your plant's machine-specific OSHA 1910.147 energy-control procedure or NFPA 70E electrical safety program. Always follow your authorized site procedure.",
    fields: [
      { label: "Machine / Asset & Authorized Site LOTO Procedure ID", placeholder: "e.g. Press #4 · Site LOTO Doc #ECP-014" },
      { label: "All Energy Sources Identified (Electrical, Air, Hydraulic, Gravity, Thermal)", placeholder: "List every disconnect, isolation valve, bleed point, and mechanical block" },
      { label: "Stored Energy Verification (Capacitor Bleed / 0 PSI / Blocks)", placeholder: "e.g. VFD DC bus waited OEM bleed time + Live-Dead-Live verified 0 V" },
    ],
    checklistItems: [
      "Affected operators notified before shutdown",
      "Machine-specific site LOTO procedure reviewed at the equipment",
      "Personal lock and identification tag applied to EVERY energy-isolating device",
      "Stored energy dissipated/restrained (DC bus bleed, air/hydraulic bleed, gravity blocks)",
      "Zero-energy state verified (Try-Start test, then return Start/operating controls to OFF/Neutral + Live-Dead-Live voltage check by qualified person)",
    ],
  },
];

export interface FaultSearchEntry {
  readonly code: string;
  readonly name: string;
  readonly manufacturer: string;
  readonly exactModel: string;
  readonly faultType: string;
  readonly pageRef: string;
  readonly pubNumber: string;
  readonly guidePath: string;
  readonly verificationTier: FaultVerificationTier;
  readonly summary: string;
}

export interface ManualFinderEntry {
  readonly manufacturer: string;
  readonly exactModel: string;
  readonly series: string;
  readonly category: string;
  readonly documentTitle: string;
  readonly publicationNumber: string;
  readonly revision: string;
  readonly pages: string;
  readonly officialUrl: string | null;
  readonly faultGuidePath: string | null;
  readonly parameterGuidePath: string | null;
  readonly swapModelSlug: string | null;
  readonly faultCount: number;
  readonly paramCount: number;
}

function normalizeManufacturer(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === "allen-bradley" || lower === "rockwell automation" || lower === "rockwell") {
    return "Rockwell Automation / Allen-Bradley";
  }
  return raw.trim();
}

let _cachedFaultIndex: readonly FaultSearchEntry[] | null = null;

/**
 * Builds the verified OEM fault-code index strictly from already-validated
 * guides in equipment-guides-data.ts (zero invented codes).
 */
export function getVerifiedFaultSearchIndex(): readonly FaultSearchEntry[] {
  if (_cachedFaultIndex) return _cachedFaultIndex;
  const rows: FaultSearchEntry[] = [];
  const seen = new Set<string>();

  // Index focused fault guides FIRST so verified, single-fault pages with
  // direct OEM PDF page links take priority over generic multi-fault tables.
  const ordered = [
    ...PUBLISHED_EQUIPMENT_GUIDES.filter((g) => g.kind === "fault"),
    ...PUBLISHED_EQUIPMENT_GUIDES.filter((g) => g.kind !== "fault"),
  ];

  for (const guide of ordered) {
    const mfg = normalizeManufacturer(guide.manufacturer);
    for (const f of guide.faults) {
      const cls = classifyFaultEntry(guide, f);
      if (!cls.verificationTier) continue;
      const key = `${mfg}|${guide.exactModel}|${f.code}`.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const deepLinkPath =
        guide.kind === "fault" ? guide.path : `${guide.path}#${faultAnchorId(f.code)}`;
      rows.push({
        code: f.code,
        name: f.name,
        manufacturer: mfg,
        exactModel: guide.exactModel,
        faultType: f.faultType,
        pageRef: f.pageRef,
        pubNumber: guide.source.publicationNumber,
        guidePath: deepLinkPath,
        verificationTier: cls.verificationTier,
        summary: f.summary.length > 180 ? f.summary.slice(0, 177) + "..." : f.summary,
      });
    }
  }

  _cachedFaultIndex = Object.freeze(rows);
  return _cachedFaultIndex;
}

let _cachedManualCatalog: readonly ManualFinderEntry[] | null = null;

/**
 * Builds the verified OEM Manual Finder directory strictly from verified
 * equipment, parameter, and swap catalogs (zero unverified URLs).
 */
export function getVerifiedManualFinderCatalog(): readonly ManualFinderEntry[] {
  if (_cachedManualCatalog) return _cachedManualCatalog;
  const paramByModel = new Map<string, (typeof PACK_PARAMETER_GUIDES)[number]>();
  for (const pg of PACK_PARAMETER_GUIDES) {
    paramByModel.set(`${normalizeManufacturer(pg.manufacturer)}|${pg.exactModel}`.toLowerCase(), pg);
  }
  const swapByModel = new Map<string, string>();
  for (const sm of SWAP_CATALOG.models) {
    swapByModel.set(`${normalizeManufacturer(sm.manufacturer)}|${sm.exactModel}`.toLowerCase(), sm.slug);
  }

  const entries: ManualFinderEntry[] = [];
  const seen = new Set<string>();

  // Include canonical PowerFlex 525 (static page) first
  const pf525Mfg = normalizeManufacturer("Allen-Bradley");
  entries.push({
    manufacturer: pf525Mfg,
    exactModel: "PowerFlex 525",
    series: "PowerFlex 520-Series",
    category: "AC Variable Frequency Drive",
    documentTitle: "PowerFlex 520-Series Adjustable Frequency AC Drive User Manual",
    publicationNumber: "520-UM001O-EN-E",
    revision: "September 2025",
    pages: "pp. 159–163",
    officialUrl: "https://literature.rockwellautomation.com/idc/groups/literature/documents/um/520-um001_-en-e.pdf",
    faultGuidePath: "/powerflex-525-fault-codes",
    parameterGuidePath: paramByModel.get(`${pf525Mfg}|powerflex 525`.toLowerCase())?.path ?? null,
    swapModelSlug: swapByModel.get(`${pf525Mfg}|powerflex 525`.toLowerCase()) ?? null,
    faultCount: 48,
    paramCount: paramByModel.get(`${pf525Mfg}|powerflex 525`.toLowerCase())?.parameters.length ?? 0,
  });
  seen.add("520-um001o-en-e|powerflex 525");

  // Verified Bulletin 193 E3 & E3 Plus official Rockwell manual (193-UM002I-EN-P)
  entries.push({
    manufacturer: pf525Mfg,
    exactModel: "Bulletin 193 E3 / E3 Plus",
    series: "Bulletin 193/592 E3 & E3 Plus",
    category: "Solid-State Overload Relay",
    documentTitle: "E3 & E3 Plus Solid-State Overload Relay User Manual",
    publicationNumber: "193-UM002I-EN-P",
    revision: "December 2011",
    pages: "p. 186 (Table 8)",
    officialUrl: "https://literature.rockwellautomation.com/idc/groups/literature/documents/um/193-um002_-en-p.pdf",
    faultGuidePath: "/bulletin-193-e3-plus-f004",
    parameterGuidePath: null,
    swapModelSlug: null,
    faultCount: 1,
    paramCount: 0,
  });
  seen.add("193-um002i-en-p|bulletin 193 e3 / e3 plus");

  const VERIFIED_MANUAL_URL_BY_PUB: Record<string, string> = {
    "193-um015": "https://literature.rockwellautomation.com/idc/groups/literature/documents/um/193-um015_-en-p.pdf",
  };

  for (const guide of PUBLISHED_EQUIPMENT_GUIDES) {
    if (guide.kind === "fault") continue;
    if (isGuideQuarantined(guide.slug)) continue;
    const key = `${guide.source.publicationNumber}|${guide.exactModel}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const mfg = normalizeManufacturer(guide.manufacturer);
    const modelKey = `${mfg}|${guide.exactModel}`.toLowerCase();
    const pg = paramByModel.get(modelKey);
    const verifiedFaultCount = guide.faults.filter((f) => Boolean(classifyFaultEntry(guide, f).verificationTier)).length;
    const resolvedUrl =
      (guide.source.officialUrl?.startsWith("https://") ? guide.source.officialUrl : null) ??
      VERIFIED_MANUAL_URL_BY_PUB[guide.source.publicationNumber.toLowerCase()] ??
      null;
    entries.push({
      manufacturer: mfg,
      exactModel: guide.exactModel,
      series: guide.series,
      category: guide.equipmentCategory,
      documentTitle: guide.source.title,
      publicationNumber: guide.source.publicationNumber,
      revision: guide.source.revision,
      pages: guide.source.pages,
      officialUrl: resolvedUrl,
      faultGuidePath: guide.path,
      parameterGuidePath: pg?.path ?? null,
      swapModelSlug: swapByModel.get(modelKey) ?? null,
      faultCount: verifiedFaultCount,
      paramCount: pg?.parameters.length ?? 0,
    });
  }

  for (const pg of PACK_PARAMETER_GUIDES) {
    const key = `${pg.pubNumber}|${pg.exactModel}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const mfg = normalizeManufacturer(pg.manufacturer);
    const modelKey = `${mfg}|${pg.exactModel}`.toLowerCase();
    entries.push({
      manufacturer: mfg,
      exactModel: pg.exactModel,
      series: pg.series,
      category: pg.equipmentCategory,
      documentTitle: pg.manualTitle,
      publicationNumber: pg.pubNumber,
      revision: pg.revision,
      pages: pg.pages,
      officialUrl: pg.officialUrl?.startsWith("https://") ? pg.officialUrl : null,
      faultGuidePath: pg.faultGuidePath,
      parameterGuidePath: pg.path,
      swapModelSlug: swapByModel.get(modelKey) ?? null,
      faultCount: 0,
      paramCount: pg.parameters.length,
    });
  }

  _cachedManualCatalog = Object.freeze(entries);
  return _cachedManualCatalog;
}

export function getToolkitCatalogStats() {
  const audit = auditPublishedFaultCatalog(PUBLISHED_EQUIPMENT_GUIDES);
  const verifiedFaults = getVerifiedFaultSearchIndex();
  return {
    equipmentGuideCount: EQUIPMENT_CATALOG_CARDS.length,
    packGuideCount: PACK_EQUIPMENT_GUIDES.filter((g) => !isGuideQuarantined(g.slug)).length,
    faultCodeCount: verifiedFaults.length,
    primaryPdfFaultCount: verifiedFaults.filter((f) => f.verificationTier === "primary_pdf").length,
    quarantinedFaultCount: audit.quarantinedGuideRows + audit.quarantinedRowDefects,
    excludedNonFaultCount: audit.excludedNonFault,
    parameterGuideCount: PACK_PARAMETER_GUIDES.length,
    parameterCount: PACK_PARAMETER_GUIDES.reduce((acc, g) => acc + g.parameters.length, 0),
    swapPairCount: SWAP_CATALOG.indexedPairs.length,
    swapModelCount: SWAP_CATALOG.models.length,
    manualCount: getVerifiedManualFinderCatalog().length,
  };
}
