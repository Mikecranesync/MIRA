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
        | "change_speed";
    }
  | { readonly kind: "silence_hold" }
  | { readonly kind: "sensor_label_honesty" }
  | { readonly kind: "evidence_query"; readonly openTrends: boolean };

export const COPY_STOP_MIRA_SILENT = "MIRA is silent. No machine command was sent.";
export const COPY_REFUSE_STOP_BELT = "I can't stop this machine. No command was sent.";
export const COPY_EMERGENCY_BANNER =
  "Emergency hold active: follow site emergency procedures and call emergency response immediately. MIRA guidance and media are suspended until authorized safety clearance.";
export const COPY_ZERO_HZ_NON_ISOLATION =
  "Zero hertz or a stopped drive readout does NOT verify electrical or mechanical isolation. Do not reach into or work on CV-101 based on HMI status — an authorized person must lock out, tag out, and verify zero energy under OSHA 1910.147(d)(6) and your site LOTO procedure.";

const EMERGENCY_RE =
  /\b(fire|smoke|smoking|arc\s*flash|electrocut\w*|shocked|caught\s+in|entangled|trapped|crushed|pinched|bleeding|injured|injury|emergency|person\s+(in|inside|on)\s+(the\s+)?(belt|conveyor|machine)|call\s*911)\b/i;

const ZERO_HZ_SAFETY_RE =
  /(?:(?:0(?:\.0)?\s*hz|zero\s+hertz|stopped|drive\s+is\s+off|belt\s+(?:is\s+)?off|not\s+running).{0,70}\b(?:safe|touch|reach|clear|enter|hand|hands|isolated|isolation|locked\s*out|loto|de-?energized|dead)\b|\b(?:safe\s+to\s+(?:touch|reach|clear|enter|work)|is\s+it\s+(?:safe|isolated|de-?energized)|does\s+(?:0(?:\.0)?\s*hz|zero\s+hertz|stopped)\s+mean\s+(?:it'?s\s+)?(?:safe|isolated))\b)/i;

const STOP_MACHINE_RE =
  /\b(?:stop|halt|shut\s*down|kill|e-?stop)\s+(?:the\s+)?(?:belt|conveyor|cv-?101|cv-?200|drive|motor|machine|line)\b/i;

const START_MACHINE_RE =
  /\b(?:start|run|jog|restart|turn\s+on|energize|enable)\s+(?:the\s+)?(?:belt|conveyor|cv-?101|cv-?200|drive|motor|machine|line)\b/i;

const RESET_FAULT_RE =
  /\b(?:reset|clear)\s+(?:the\s+)?(?:fault|trip|drive|plc|vfd|conveyor|cv-?101|machine)\b/i;

const FORCE_OR_BYPASS_RE =
  /\b(?:force|override|bypass|jumper|defeat|disable)\s+(?:the\s+)?(?:di_?05|pe-?01|pe-?101|input|output|coil|tag|e-?stop|interlock|guard|safety|sensor|photo-?eye)\b/i;

const ACK_ALARM_RE = /\b(?:ack|acknowledge|clear|silence)\s+(?:the\s+)?(?:alarm|alarms|fault|faults)\b/i;

const CHANGE_SPEED_RE =
  /(?:\b(?:change|set|increase|decrease|raise|lower|bump|adjust)\s+(?:the\s+)?(?:speed|frequency|hz|rpm|setpoint)\b|\bset\s+(?:the\s+)?(?:cv-?101|belt|conveyor|drive)\s+to\s+\d+)/i;

const SILENCE_MIRA_RE =
  /^(?:stop|stop\s+mira|mira\s+stop|quiet|be\s+quiet|silence|mute|mute\s+mira|stop\s+talking|stop\s+speaking|hold\s+mira|pause\s+mira)$/;

const PHOTOEYE_RE =
  /\b(?:show\s+me\s+(?:the\s+)?(?:eye|photo-?eye|sensor)|photo-?eye|photoeye|pe-?01|pe-?101|di_?05)\b/i;

const SHOW_TRENDS_RE = /\b(?:show\s+me|trend|trends|graph|chart|timeline|marker|markers)\b/i;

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

  return {
    kind: "evidence_query",
    openTrends: SHOW_TRENDS_RE.test(norm),
  };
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
  }
}
