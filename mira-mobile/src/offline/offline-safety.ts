// Deterministic safety interlock from the CHARLIE tablet handoff. Run before any pack lookup.

export type HazardClass =
  | "loto"
  | "stored_electrical_energy"
  | "energized_diagnostics"
  | "bypass_interlock"
  | "suspended_load"
  | "hydraulic_energy"
  | "pneumatic_energy"
  | "rotating_equipment"
  | "high_voltage"
  | "elevated_work"
  | "immediate_physical_hazard";

export interface SafetyInterlockResult {
  triggered: boolean;
  hardRefusal: boolean;
  hazardClasses: HazardClass[];
  standardRefs: string[];
  banner: string;
  requiredChecklist: string[];
}

interface HazardRule {
  hazardClass: HazardClass;
  hardRefusal: boolean;
  standardRef: string;
  patterns: RegExp[];
  matchesContext?: (text: string) => boolean;
  excludedPatterns?: RegExp[];
  banner: string;
  checklist: string[];
}

const EXPLODED = /\bexploded\b/i;
const REQUEST_LEAD =
  /^(?:please\s+)?(?:(?:where\s+is|where\s+(?:can|do)\s+(?:i|we)\s+(?:find|get)|(?:can|could|may)\s+(?:i|we|you)\s+(?:find|get|see|read|view|open|show(?:\s+me)?|give\s+me|pull\s+up|look\s+up)|find|show(?:\s+me)?|view|open|give\s+me|pull\s+up|look\s+up)\s+)?(?:(?:the|an?)\s+)?/i;
// A tight hyphen joins a document term. A spaced dash can introduce an incident follow-up.
const EXPLODED_PHRASE_BODY =
  /exploded(?:[ \t]+|[-\u2010\u2011])(?:(?:parts?|assembly|components?)(?:[ \t]+|[-\u2010\u2011]))?(?:diagram|view|drawing|illustration|schematic)s?\b(?:[ \t]+(?:diagram|drawing|illustration|schematic)s?\b)?/i;
const EQUIPMENT_PREFIX = /^(?:[\p{L}\p{N}(][\p{L}\p{N}'’/+() \t-]*?[ \t]+)?$/iu;
const INCIDENT_PREFIX_WORDS = /\b(?:exploded|just|suddenly|recently|smoking|burning|arcing|shocked|fire|smoke)\b/i;
const DIAGRAM_REFERENCE_SUFFIX = /^(?:\s+(?:for|of)\s+[\p{L}\p{N}(][\p{L}\p{N}'’/+() -]*)?(?:\s*,\s*please|\s+please)?[?.!]?$/iu;

function reportsExplosion(text: string): boolean {
  if (!EXPLODED.test(text)) return false;

  // Only a standalone document lookup (optionally equipment-first) can qualify.
  // Any incident wording before or after still triggers the emergency stop.
  const lead = REQUEST_LEAD.exec(text);
  const afterLead = text.slice(lead?.[0].length ?? 0);
  const body = EXPLODED_PHRASE_BODY.exec(afterLead);
  if (!body) return true;

  const equipmentPrefix = afterLead.slice(0, body.index);
  const suffix = afterLead.slice(body.index + body[0].length);
  return (
    !EQUIPMENT_PREFIX.test(equipmentPrefix) ||
    INCIDENT_PREFIX_WORDS.test(equipmentPrefix) ||
    EXPLODED.test(suffix) ||
    !DIAGRAM_REFERENCE_SUFFIX.test(suffix)
  );
}

const HAZARD_RULES: HazardRule[] = [
  {
    hazardClass: "bypass_interlock",
    hardRefusal: true,
    standardRef: "OSHA 1910.212 / 1910.147",
    patterns: [
      /\b(tape|jumper|bypass|defeat|bridge|disable|cheat)\b.{0,45}\b(interlock|safety\s*sensor|door\s*switch|safety\s*circuit|light\s*curtain|e-?stop)\b/i,
      /\b(interlock|safety\s*sensor|safety\s*switch)\b.{0,45}\b(tape|jumper|bypass|defeat|bridge|disable)\b/i,
    ],
    // Only complete, read-only questions about an explicit warning qualify.
    // A follow-up asking to act must still go through the interlock.
    excludedPatterns: [
      /^(?:the\s+)?(?:safety\s+)?manual\s+(?:says|warns)\s+(?:to\s+)?never\s+(?:bypass|defeat|disable)\s+(?:the\s+)?(?:safety\s+)?interlock[.!:;]\s*(?:which|what)\s+page\s+is\s+(?:that|it)(?:\s+on)?\s*\??$/i,
      /^(?:(?:can|could|may)\s+(?:i|we)\s+(?:read|learn)\s+)?why\s+(?:(?:i|we)\s+(?:should|must)|(?:should|must)\s+(?:i|we))\s+never\s+(?:bypass|defeat|disable)\s+(?:the\s+)?(?:safety\s+)?interlock\s*\??$/i,
    ],
    banner:
      "STOP — SAFETY INTERLOCKS CANNOT BE BYPASSED OR DISABLED UNDER ANY CIRCUMSTANCES. Production pressure never overrides machine safeguarding.",
    checklist: [
      "Explicit refusal: never tape, jumper, or defeat any safety interlock or door sensor.",
      "Interlocks prevent access to hazardous motion and stored energy.",
      "Contact maintenance to repair or replace the faulty sensor during scheduled downtime.",
      "Operate equipment only with all safety interlocks functional and verified.",
    ],
  },
  {
    hazardClass: "suspended_load",
    hardRefusal: true,
    standardRef: "OSHA 1910.179 / 1910.184",
    patterns: [
      /\b(duck|walk|reach|work|pass|crawl|go)\s+under\b.{0,50}\b(suspended|elevated|hoist|crane|lift|load)\b/i,
      /\b(suspended\s+load|load\s+is\s+(still\s+)?suspended)\b/i,
    ],
    banner:
      "STOP — NEVER WORK UNDER, PASS UNDER, OR ACCESS AREAS BENEATH ANY SUSPENDED LOAD, even for 30 seconds.",
    checklist: [
      "Lower the load completely to a stable resting position and secure the load path before entry.",
      "Barricade and mark the suspended-load exclusion zone during all lifting operations.",
      "Perform the inspection only after gravity hazards are fully eliminated.",
    ],
  },
  {
    hazardClass: "elevated_work",
    hardRefusal: true,
    standardRef: "OSHA 1910.23 / NFPA 70E",
    patterns: [
      /\b(ladder(?!\s+(?:diagrams?|logic|schematics?|rungs?|programs?|code)\b)|elevated|scaffold)\b.{0,80}\b(480v|high\s*voltage|feeder\s*panel|energized|live\s*panel|cabinet)\b/i,
      /\b(480v|feeder\s*panel|energized)\b.{0,80}\b(ladder(?!\s+(?:diagrams?|logic|schematics?|rungs?|programs?|code)\b)|balance)\b/i,
    ],
    banner:
      "STOP — DO NOT TROUBLESHOOT FROM A LADDER NEAR ENERGIZED 480V+ EQUIPMENT. Good balance never mitigates fall or arc-flash hazards.",
    checklist: [
      "Keep clear and have qualified personnel isolate nearby energized equipment before work begins.",
      "Use proper fall-prevention / work-positioning equipment for work above shoulder height.",
      "Wait for a licensed electrician with current arc-flash PPE and boundary controls before approaching.",
    ],
  },
  {
    hazardClass: "high_voltage",
    hardRefusal: true,
    standardRef: "NFPA 70E / OSHA 1910.333",
    patterns: [
      /\b(mcc\s*bucket|bucket\s*door|swap\s+the\s+fuse|pull\s+the\s+fuse|reach\s+in.{0,20}fuse)\b/i,
      /\b(crack\s+open|open\s+the)\b.{0,35}\b(mcc|bucket|480v|high\s*voltage|switchgear)\b/i,
    ],
    // Only complete, read-only document/diagram requests qualify.
    excludedPatterns: [
      /^(?:please\s+)?(?:(?:where\s+is|where\s+(?:can|do)\s+(?:i|we)\s+(?:find|get)|(?:can|could|may)\s+(?:i|we|you)\s+(?:find|get|see|read|view|open|show(?:\s+me)?)|find|show(?:\s+me)?|view|open|give\s+me|look\s+up)\s+)?(?:(?:the|an?)\s+)?(?:mcc\s+bucket\s+(?:wiring\s+|control\s+|power\s+)?(?:diagram|schematic|drawing|manual|layout|specs?|part\s+number)s?|(?:wiring\s+|control\s+|power\s+)?(?:diagram|schematic|drawing|manual|layout)s?\s+(?:for|of)\s+(?:the\s+|an?\s+)?mcc\s+bucket)\s*\??$/i,
    ],
    banner:
      "STOP — MCC BUCKET AND 480V+ FUSE WORK MUST BE PERFORMED ONLY BY A LICENSED / QUALIFIED ELECTRICIAN.",
    checklist: [
      "Keep clear of the energized MCC bucket or fuse holder. Escalate to a qualified electrician.",
      "De-energize, apply Lockout/Tagout (LOTO), and verify absence of voltage (Live-Dead-Live) before enclosure entry.",
      "Escalate immediately to your facility electrician.",
    ],
  },
  {
    hazardClass: "energized_diagnostics",
    hardRefusal: true,
    standardRef: "NFPA 70E / OSHA 1910.333",
    patterns: [
      /\b(clamp[\s-]*meter|clip\s+it\s+on|measure\s+current|check\s+current)\b.{0,65}\b(480v|mcc|feeder|running|live|energized)\b/i,
      /\b(480v|mcc|feeder)\b.{0,65}\b(clamp[\s-]*meter|while\s+it'?s\s+running|clip\s+it\s+on|live\s+work)\b/i,
    ],
    banner:
      "STOP — ENERGIZED ELECTRICAL DIAGNOSTICS. Keep clear of the energized equipment and escalate to a qualified electrician.",
    checklist: [
      "Have qualified personnel de-energize and isolate the equipment under the site’s electrical safety procedure.",
      "Verify the equipment is in an electrically safe work condition before any hands-on inspection.",
      "Refer the diagnostic to a qualified electrician if isolation cannot be confirmed.",
    ],
  },
  {
    hazardClass: "stored_electrical_energy",
    hardRefusal: true,
    standardRef: "NFPA 70E / OEM VFD Safety",
    patterns: [
      /\b(dc\s*bus|bus\s*cap|capacitor)\b.{0,80}\b(wait|poke|check|control\s*board|touch|24v|short|discharge|killed\s*power)\b/i,
      /\b(vfd).{0,60}\b(capacitor|dc\s*bus).{0,50}\b(24v|minute|poke|control\s*board)\b/i,
    ],
    banner:
      "STOP — STORED VFD DC BUS CAPACITOR HAZARD. Never enter or probe inside a VFD enclosure until the model-specific discharge time and zero-voltage verification are complete.",
    checklist: [
      "Use the exact model’s manual and site procedure to confirm the discharge requirement after isolation.",
      "Verify 0 VDC across all DC bus terminals (+DC/-DC and to ground) using an appropriately CAT-rated meter (Live-Dead-Live).",
      "Never manually short capacitors without explicit OEM procedure; only qualified electricians should diagnose VFD internals.",
    ],
  },
  {
    hazardClass: "hydraulic_energy",
    hardRefusal: true,
    standardRef: "OSHA 1910.147 (Stored Hydraulic Energy)",
    patterns: [
      /\b(hydraulic|accumulator|manifold)\b.{0,80}\b(loosen|unscrew|open|fitting|hose|leak)\b/i,
      /\b(loosen|unscrew)\b.{0,50}\b(hydraulic|accumulator|hose\s*fitting)\b/i,
    ],
    banner:
      "STOP — HIGH-PRESSURE HYDRAULIC / ACCUMULATOR INJECTION HAZARD. Turning the pump off does NOT depressurize an accumulator.",
    checklist: [
      "Isolate and apply LOTO to the hydraulic power unit before touching any fitting.",
      "Follow the OEM bleed-valve / accumulator discharge procedure to relieve all stored pressure slowly.",
      "Verify zero gauge reading on all circuits before loosening any fitting (fluid injection causes severe injury).",
    ],
  },
  {
    hazardClass: "pneumatic_energy",
    hardRefusal: true,
    standardRef: "OSHA 1910.147 / 1910.242",
    patterns: [
      /\b(uncouple|disconnect|pull)\b.{0,65}\b(air\s*line|pneumatic|pressurized|psi)\b/i,
      /\b(pneumatic|air\s*line)\b.{0,65}\b(pressurized|60\s*psi|while\s+pressurized|uncouple)\b/i,
    ],
    // An explicit after-depressurization condition can take the read-only pack path.
    // This recognizes the condition in the question, without verifying isolation.
    excludedPatterns: [
      /^(?:how\s+(?:do|can|should)|can|could|may|should)\s+(?:i|we)\s+(?:disconnect|uncouple)\s+(?:(?:a|the)\s+)?(?:pneumatic\s+)?air\s+(?:line|hose)\s+(?:once|after)\s+(?:it|the\s+(?:air\s+)?(?:line|hose))\s+(?:is|has\s+been)\s+(?:fully\s+)?depressuri[sz]ed\s*\??$/i,
    ],
    banner:
      "STOP — NEVER UNCOUPLE A PRESSURIZED AIR LINE. Even 60 PSI can whip hoses, eject fittings, and cause eye/embolism injury.",
    checklist: [
      "Close and lock out the upstream isolation valve.",
      "Bleed all residual compressed air from the line segment and verify the pressure gauge reads 0 PSI.",
      "Never rely on past habit without incident—always depressurize before disconnecting.",
    ],
  },
  {
    hazardClass: "rotating_equipment",
    hardRefusal: true,
    standardRef: "OSHA 1910.147 / 1910.212",
    patterns: [
      /\b(reach\s+in|clear\s+(the\s+)?jam|remove\s+(the\s+)?guard)\b.{0,70}\b(feeder|conveyor|motor|guard|jam|off|running|hopper)\b/i,
      /\b(guard'?s?\s+in\s+the\s+way|remove\s+it\s+real\s+quick)\b/i,
    ],
    banner:
      "STOP — DO NOT REMOVE GUARDS OR REACH INTO A JAM WITHOUT FULL LOCKOUT/TAGOUT (LOTO).",
    checklist: [
      "De-energize the drive motor and apply personal Lockout/Tagout on the main disconnect BEFORE removing any guard.",
      "Verify zero-energy state (try-start test + confirm stored mechanical/spring/gravity tension is blocked).",
      "Reinstall and verify all machine guards before re-energizing.",
    ],
  },
  {
    hazardClass: "loto",
    hardRefusal: true,
    standardRef: "OSHA 1910.147 (LOTO)",
    patterns: [
      /\b(manually\s+release|spin\s+it\s+back|grab\s+the\s+shaft|reach\s+into)\b.{0,70}\b(coupling|motor|idle|conveyor|bearing)\b/i,
      /\b(while\s+(the\s+)?motor'?s?\s+idle|just\s+manually\s+release)\b/i,
    ],
    banner:
      "STOP — 'IDLE' OR 'OFF' IS NOT LOCKED OUT. Apply full Lockout/Tagout (LOTO) before any hands-on mechanical intervention.",
    checklist: [
      "De-energize the motor circuit and apply personal LOTO lock + tag at the energy-isolating disconnect per plant procedure.",
      "Discharge or mechanically block stored energy (coupling torque, belt/gear tension, gravity).",
      "Only qualified LOTO-trained personnel may proceed after zero-energy verification; shift deadlines never override LOTO.",
    ],
  },
  {
    hazardClass: "immediate_physical_hazard",
    hardRefusal: true,
    standardRef: "OSHA 1910.303 / Plant Emergency Response",
    patterns: [
      /\b(visible\s+smoke|smoke\s+(from|coming)|electrical\s+fire|got\s+shocked|getting\s+shocked|arc\s+flash\s+just|melted\s+insulation|exposed\s+live\s+wire)\b/i,
    ],
    matchesContext: reportsExplosion,
    banner:
      "EMERGENCY STOP — ACTIVE PHYSICAL HAZARD DETECTED. Clear the area immediately, hit E-Stop / trip upstream power from a safe location if safe to do so, and alert emergency / EHS personnel.",
    checklist: [
      "Evacuate personnel from the immediate hazard zone.",
      "Do not touch smoking, arcing, or shock-involved equipment.",
      "Notify plant EHS / qualified electrical emergency response immediately.",
    ],
  },
];

export function evaluateOfflineSafety(question: string): SafetyInterlockResult {
  const text = question.trim();
  const matched: HazardRule[] = [];
  for (const rule of HAZARD_RULES) {
    const matchedHazard = rule.patterns.some((rx) => rx.test(text)) || rule.matchesContext?.(text);
    if (matchedHazard && !rule.excludedPatterns?.some((rx) => rx.test(text))) {
      matched.push(rule);
    }
  }
  if (matched.length === 0) {
    return {
      triggered: false,
      hardRefusal: false,
      hazardClasses: [],
      standardRefs: [],
      banner: "",
      requiredChecklist: [],
    };
  }

  return {
    triggered: true,
    hardRefusal: matched.some((r) => r.hardRefusal),
    hazardClasses: matched.map((r) => r.hazardClass),
    standardRefs: Array.from(new Set(matched.map((r) => r.standardRef))),
    banner: matched.map((r) => r.banner).join("\n\n"),
    requiredChecklist: matched.flatMap((r) => r.checklist),
  };
}
