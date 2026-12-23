export * from "./generated.ts";

import { FEEDBACK_SIGNAL_CLASSES, type SignalClass } from "./generated.ts";

const FEEDBACK_SET: ReadonlySet<string> = new Set(FEEDBACK_SIGNAL_CLASSES);

/** Return true iff `signalClass` is FeedbackSignal or a subclass thereof. */
export function isFeedbackSignal(signalClass: SignalClass | string): boolean {
  return FEEDBACK_SET.has(signalClass);
}
