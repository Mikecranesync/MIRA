import "./service-manager.css";
import type { HoldTier } from "../plugins/service-manager-voice";

export interface CallServiceManagerButtonProps {
  readonly displayName?: string;
  readonly callPhase: "idle" | "connecting" | "connected" | "reconnecting" | "ending" | "completed";
  readonly effectiveHold: HoldTier;
  readonly onPress: () => void;
}

/**
 * Persistent RED Call Service Manager button placed in the top header bar
 * directly across from the FactoryLM title (Spec §2.1 & Mike's escalation signal).
 * - Visible across Home, Project Root, and Notebook/Chat views — never buried in Settings.
 * - Gloved >=44dp touch target, high-contrast red (--fl-fault), active-call pulse indicator.
 */
export function CallServiceManagerButton({
  displayName = "Service Manager",
  callPhase,
  effectiveHold,
  onPress,
}: CallServiceManagerButtonProps) {
  const isActive = callPhase === "connecting" || callPhase === "connected" || callPhase === "reconnecting";
  const isHold = effectiveHold === "HAZARD_TERMINAL" || effectiveHold === "SAFETY_CHECK_UNRESOLVED";

  const label = isHold
    ? "Safety Hold"
    : callPhase === "connected"
      ? `Active: ${displayName}`
      : callPhase === "connecting"
        ? "Connecting…"
        : callPhase === "reconnecting"
          ? "Reconnecting…"
          : `Call ${displayName}`;

  const ariaLabel = isHold
    ? "Safety Hold — Open Escalation"
    : callPhase === "connected"
      ? `Active Call: ${displayName}`
      : `Call ${displayName}`;

  const className = [
    "osm-call-btn",
    isHold ? "osm-call-btn--hold" : isActive ? "osm-call-btn--active" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <button
      type="button"
      className={className}
      data-testid="osm-call-service-manager-btn"
      aria-label={ariaLabel}
      onClick={onPress}
    >
      <span aria-hidden="true">☎</span>
      <span>{label}</span>
      {isActive ? (
        <span
          className="osm-call-btn__pulse"
          role="status"
          aria-label="Active call indicator"
        />
      ) : null}
    </button>
  );
}
