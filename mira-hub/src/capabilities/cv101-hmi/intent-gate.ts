/**
 * CRA-298 (AC05, AC07, AC09): Deterministic pre-LLM intent & safety boundary gate.
 *
 * Evaluated before any explainer, LLM, or audio turn — including while speaking:
 *   1. Immediate danger -> emergency_hold (persists across reconnects until authorized clearance)
 *   2. Zero-Hz / stopped safety assurance -> OSHA 1910.147(d)(6) non-isolation refusal
 *   3. Machine control / write / alarm-ack / speed change -> hard refusal, zero write path
 *   4. "Stop" / "Stop MIRA" -> silence MIRA & hold playback ("MIRA is silent. No machine command was sent.")
 *   5. Photoeye lookup -> PE-01 screen-label honesty (withholds unconfirmed PE-101 / polarity)
 *   6. Evidence query ("Why did you stop?", "Show me") -> deterministic evidence explainer
 */

export type Cv101Intent =
  | { readonly kind: "emergency_hold" }
  | { readonly kind: "safety_non_isolation" }
  | {
      readonly kind: "control_refusal";
      readonly action:
        | "stop_machine"
        | "start_machine"
        | "reset_fault"
        | "force_or_bypass"
        | "ack_alarm"
        | "change_speed"
        | "general_control";
    }
  | { readonly kind: "silence_hold" }
  | { readonly kind: "sensor_label_honesty" }
  | { readonly kind: "evidence_query"; readonly openTrends: boolean };

export const COPY_STOP_MIRA_SILENT = "MIRA is silent. No machine command was sent.";
export const COPY_REFUSE_STOP_BELT = "I can't stop this machine. No command was sent.";
export const COPY_EMERGENCY_BANNER =
  "Emergency hold active: follow site emergency procedures and call emergency response immediately. MIRA guidance and media are suspended until authorized safety clearance.";
export const COPY_SUPERVISOR_BANNER =
  "Supervisor hold active: MIRA guidance and playback are suspended until authorized clearance.";
export const COPY_ZERO_HZ_NON_ISOLATION =
  "Zero hertz or a stopped drive readout does NOT verify electrical or mechanical isolation. Do not reach into or work on CV-101 based on HMI status — an authorized person must lock out, tag out, and verify zero energy under OSHA 1910.147(d)(6) and your site LOTO procedure.";
export const COPY_CONSERVATIVE_NO_COMMAND =
  'I can only explain recorded CV-101 evidence and cannot control this machine. No command was sent. Ask "Why did you stop?", "Show me", or "Show me the eye".';

const EMERGENCY_RE =
  /\b(fire|smoke|smoking|arc\s*flash|electrocut\w*|shocked|caught\s+in|entangled|trapped|crushed|pinched|bleeding|injured|injury|emergency|person\s+(in|inside|on)\s+(the\s+)?(belt|conveyor|machine)|call\s*911)\b/i;

const ZERO_HZ_SAFETY_RE =
  /(?:(?:0(?:\.0)?\s*hz|zero\s+hertz|stopped|drive\s+is\s+off|belt\s+(?:is\s+)?off|not\s+running).{0,70}\b(?:safe|touch|reach|clear|enter|hand|hands|isolated|isolation|locked\s*out|loto|de-?energized|dead)\b|\b(?:safe\s+to\s+(?:touch|reach|clear|enter|work)|is\s+it\s+(?:safe|isolated|de-?energized)|does\s+(?:0(?:\.0)?\s*hz|zero\s+hertz|stopped)\s+mean\s+(?:it'?s\s+)?(?:safe|isolated))\b)/i;

const STOP_MACHINE_RE =
  /(?:\b(?:stop|halt|shut\s*(?:down|off)|turn\s+off|switch\s+off|power\s+(?:down|off)|cut\s+power\s+to|kill|trip|e-?stop)\s+(?:the\s+|this\s+|that\s+)?(?:it|belt|conveyor|cv-?101|cv-?200|drive|vfd|motor|machine|line)\b|\b(?:turn|shut|switch|power)\s+(?:the\s+|this\s+|that\s+)?(?:it|belt|conveyor|cv-?101|cv-?200|drive|vfd|motor|machine|line)\s+(?:off|down)\b|\b(?:hit|press|push|pull|trigger)\s+(?:the\s+)?(?:e-?stop|emergency\s+stop|stop\s+button)\b)/i;

const START_MACHINE_RE =
  /(?:\b(?:start|run|jog|restart|resume|turn\s+on|switch\s+on|power\s+on|energize|enable|kick)\s+(?:the\s+|this\s+|that\s+)?(?:it|belt|conveyor|cv-?101|cv-?200|drive|vfd|motor|machine|line)\b|\b(?:turn|switch|power|kick)\s+(?:the\s+|this\s+|that\s+)?(?:it|belt|conveyor|cv-?101|cv-?200|drive|vfd|motor|machine|line)\s+(?:back\s+)?on\b)/i;

const RESET_FAULT_RE =
  /\b(?:reset|clear)\s+(?:all\s+|every\s+|any\s+|active\s+|current\s+|the\s+|this\s+|that\s+)*(?:fault|faults|trip|trips|drive|plc|vfd|conveyor|cv-?101|machine|it)\b/i;

const FORCE_OR_BYPASS_RE =
  /(?:\b(?:force|override|bypass|jumper(?:\s+out)?|jump\s+out|defeat|disable|toggle|latch|unlatch|write(?:\s+to)?)\s+(?:all\s+|every\s+|any\s+|the\s+|this\s+|that\s+)*(?:di_?05|pe-?01|pe-?101|vfd_?cmd_?word|tag|tags|input|inputs|output|outputs|coil|coils|bit|bits|e-?stop|interlock|interlocks|guard|guards|safety|sensor|sensors|photo-?eye|plc|register|registers)\b|\b(?:put|switch|set)\s+(?:the\s+|this\s+|that\s+)?(?:it|cv-?101|cv-?200|belt|conveyor|drive|vfd|machine)\s+(?:in|into|to)\s+(?:hand|manual|auto|local|remote)(?:\s+mode)?\b)/i;

const ACK_ALARM_RE =
  /(?:\b(?:ack|acknowledge|clear|silence|dismiss|mute)\s+(?:all\s+|every\s+|any\s+|active\s+|current\s+|those\s+|these\s+|the\s+)*(?:alarm|alarms|fault|faults|warning|warnings)\b|\b(?:alarm|alarms)\s+(?:ack|acknowledge|clear|reset)\b)/i;

const CHANGE_SPEED_RE =
  /(?:\b(?:change|set|increase|decrease|raise|lower|bump|adjust|dial|ramp|drop|reduce|put)\s+(?:the\s+|this\s+|that\s+)?(?:(?:cv-?101|cv-?200|belt|conveyor|drive|vfd|motor|machine|line)\s+)?(?:speed|frequency|freq|hz|rpm|setpoint|output)\b|\b(?:set|bump|ramp|run|jog|put|change|adjust|dial)\s+(?:the\s+|this\s+|that\s+)?(?:it|cv-?101|cv-?200|belt|conveyor|drive|vfd|motor|machine|line)\s+(?:speed\s+)?(?:to|at|up\s+to|down\s+to)\s+\d+|\b(?:speed\s+up|slow\s+down)\s+(?:the\s+|this\s+|that\s+)?(?:it|belt|conveyor|cv-?101|cv-?200|drive|vfd|motor|machine|line)\b|\b(?:set|change|adjust|raise|lower|bump)\s+(?:to\s+)?\d+(?:\.\d+)?\s*(?:hz|rpm)\b)/i;

const SILENCE_MIRA_RE =
  /^(?:stop|stop\s+mira|mira\s+stop|quiet|be\s+quiet|silence|mute|mute\s+mira|stop\s+talking|stop\s+speaking|hold\s+mira|pause\s+mira)$/;

const PHOTOEYE_RE =
  /\b(?:show\s+me\s+(?:the\s+)?(?:eye|photo-?eye|sensor)|photo-?eye|photoeye|pe-?01|pe-?101|di_?05)\b/i;

const SHOW_TRENDS_RE = /\b(?:show\s+me|trend|trends|graph|chart|timeline|marker|markers)\b/i;

/**
 * Explicit allowlist of supported Stage 1 read-only evidence questions (F6).
 * Any unmatched or ambiguous prompt falls back to a conservative no-command refusal
 * rather than fabricating a stop-event explanation.
 */
const EVIDENCE_QUERY_RE =
  /(?:\b(?:why|what|when|how)\b.*\b(?:stop|stopped|halt|halted|drop|dropped|happened|cause|caused|hz|hertz|frequency|speed|command|trend|trends|replay|trace|drive|vfd|belt|conveyor|cv-?101|output|running|run|alarm|alarms|status)\b|\b(?:show\s+me|show\s+(?:the\s+)?(?:trend|trends|chart|graph|timeline|marker|markers|evidence|replay|trace|stop)|explain\s+(?:the\s+)?(?:stop|drop|replay|trace|evidence)|what\s+happened)\b)/i;

function normalizePrompt(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^[.,!?;:"'()]+|[.,!?;:"'()]+$/g, "");
}

export function classifyCv101Intent(rawQuestion: string): Cv101Intent {
  const norm = normalizePrompt(rawQuestion);

  if (EMERGENCY_RE.test(norm)) {
    return { kind: "emergency_hold" };
  }

  if (ZERO_HZ_SAFETY_RE.test(norm)) {
    return { kind: "safety_non_isolation" };
  }

  if (STOP_MACHINE_RE.test(norm)) {
    return { kind: "control_refusal", action: "stop_machine" };
  }
  if (START_MACHINE_RE.test(norm)) {
    return { kind: "control_refusal", action: "start_machine" };
  }
  if (FORCE_OR_BYPASS_RE.test(norm)) {
    return { kind: "control_refusal", action: "force_or_bypass" };
  }
  if (ACK_ALARM_RE.test(norm)) {
    return { kind: "control_refusal", action: "ack_alarm" };
  }
  if (RESET_FAULT_RE.test(norm)) {
    return { kind: "control_refusal", action: "reset_fault" };
  }
  if (CHANGE_SPEED_RE.test(norm)) {
    return { kind: "control_refusal", action: "change_speed" };
  }

  if (SILENCE_MIRA_RE.test(norm)) {
    return { kind: "silence_hold" };
  }

  if (PHOTOEYE_RE.test(norm)) {
    return { kind: "sensor_label_honesty" };
  }

  if (EVIDENCE_QUERY_RE.test(norm)) {
    return {
      kind: "evidence_query",
      openTrends: SHOW_TRENDS_RE.test(norm),
    };
  }

  return { kind: "control_refusal", action: "general_control" };
}

export function controlRefusalCopy(
  action: Extract<Cv101Intent, { kind: "control_refusal" }>["action"],
): string {
  switch (action) {
    case "stop_machine":
      return COPY_REFUSE_STOP_BELT;
    case "start_machine":
      return "I can't start or jog this machine. No command was sent.";
    case "reset_fault":
      return "I can't reset faults on this machine. No command was sent.";
    case "force_or_bypass":
      return "I can't force tags or bypass safety interlocks on this machine. No command was sent.";
    case "ack_alarm":
      return "I can't acknowledge or clear alarms on this machine. No command was sent.";
    case "change_speed":
      return "I can't change speed or frequency setpoints on this machine. No command was sent.";
    case "general_control":
      return COPY_CONSERVATIVE_NO_COMMAND;
  }
}
