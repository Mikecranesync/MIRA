export interface StripeModeAttestation {
  mode: "test" | "live" | "unknown" | "unconfigured";
  environment: "staging" | "production" | "local" | "unknown";
  consistent: boolean;
  reason?: string;
}

export function stripeWebEnvironment(origin: string | undefined): StripeModeAttestation["environment"] {
  try {
    const url = new URL(origin ?? "");
    if (!url.username && !url.password) {
      if (url.origin === "https://factorylm.com") return "production";
      if (url.origin === "https://staging.factorylm.com") return "staging";
      if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
          ["http:", "https:"].includes(url.protocol)) return "local";
    }
  } catch {
    // Never infer production from a missing or malformed origin.
  }
  return "unknown";
}

/** Billing must have a known origin, the right key, and the pinned deployment scope. */
export function stripeModeAttestation(
  key = process.env.STRIPE_SECRET_KEY,
  origin = process.env.PUBLIC_URL,
  scope = process.env.MIRA_BILLING_ENV,
): StripeModeAttestation {
  const environment = stripeWebEnvironment(origin);
  const trimmed = (key ?? "").trim();
  const mode: StripeModeAttestation["mode"] = !trimmed ? "unconfigured"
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
