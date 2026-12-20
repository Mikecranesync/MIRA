import "./service-manager.css";
import type { HoldTier } from "../plugins/service-manager-voice";

export interface CallServiceManagerButtonProps {
  readonly displayName?: string;
  readonly callPhase: "idle" | "connecting" | "connected" | "reconnecting" | "ending" | "completed";
  readonly effectiveHold: HoldTier;
  readonly onPress: () => void;
}

/**
 * Persistent RED Call Service Manager button (Spec §2.1 & Mike's escalation signal).
 * - Visible across Home, Work Orders, Assets, and Chat views — never buried in Settings.
 * - Minimum 56x56dp touch target for gloved one-handed operation.
 * - Active-call pulse indicator + TalkBack accessibility labels.
 */
export function CallServiceManagerButton({
  displayName = "Service Manager",
  callPhase,
  effectiveHold,
  onPress,
}: CallServiceManagerButtonProps) {
  const isActive = callPhase === "connecting" || callPhase === "connected" || callPhase === "reconnecting";
  const isHold = effectiveHold === "HAZARD_TERMINAL";

  const label = isHold
    ? "Safety Hold — Open Escalation"
    : callPhase === "connected"
      ? `Active Call: ${displayName}`
      : callPhase === "connecting"
        ? `Connecting ${displayName}…`
        : callPhase === "reconnecting"
          ? `Reconnecting ${displayName}…`
          : `Call ${displayName}`;

  const className = [
    "osm-call-btn",
    isHold ? "osm-call-btn--hold" : isActive ? "osm-call-btn--active" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className="osm-fab-wrap">
      <button
        type="button"
        className={className}
        data-testid="osm-call-service-manager-btn"
        aria-label={label}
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
    </div>
  );
}
