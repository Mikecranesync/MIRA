export interface HubStripeModeAttestation {
  mode: "test" | "live" | "unknown" | "unconfigured";
  environment: "staging" | "production" | "local" | "unknown";
  consistent: boolean;
  reason?: string;
}

/** Billing must have a known origin, the right key, and the pinned deployment scope. */
export function stripePortalModeAttestation(
  key = process.env.STRIPE_SECRET_KEY,
  origin = process.env.NEXTAUTH_URL,
  scope = process.env.MIRA_BILLING_ENV,
): HubStripeModeAttestation {
  let environment: HubStripeModeAttestation["environment"] = "unknown";
  try {
    const url = new URL(origin ?? "");
    if (!url.username && !url.password) {
      if (url.origin === "https://app.factorylm.com") environment = "production";
      else if (url.origin === "https://app-staging.factorylm.com" || url.origin === "https://stg.factorylm.com") environment = "staging";
      else if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
               ["http:", "https:"].includes(url.protocol)) environment = "local";
    }
  } catch {
    // Never infer production from a missing or malformed origin.
  }
  const trimmed = (key ?? "").trim();
  const mode: HubStripeModeAttestation["mode"] = !trimmed ? "unconfigured"
    : /^(sk|rk)_test_.+/.test(trimmed) ? "test"
    : /^(sk|rk)_live_.+/.test(trimmed) ? "live"
    : "unknown";
  const scopeMatches = scope === environment || (environment === "local" && !scope);
  const consistent = scopeMatches &&
    (environment === "production" ? mode === "live" :
      (environment === "staging" || environment === "local") && mode === "test");
  if (!consistent) {
    return { mode, environment, consistent, reason: "Stripe configuration does not match the deployment" };
  }
  return { mode, environment, consistent };
}
