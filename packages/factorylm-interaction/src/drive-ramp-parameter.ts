/** The named drive setting, independent of how the technician asks to view it. */
export function driveRampParameter(question: string): { name: string; index: string | undefined } | null {
  const matches = [...question.matchAll(/\b(accel(?:eration)?|decel(?:eration)?)\s+time(?:\s+([0-9]+)\b)?\b/gi)];
  if (matches.length !== 1) return null;
  const [, ramp, index] = matches[0];
  const name = ramp.toLowerCase().startsWith("decel") ? "deceleration time" : "acceleration time";
  return { name, index };
}
