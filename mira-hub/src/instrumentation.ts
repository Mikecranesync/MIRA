/**
 * Next.js instrumentation hook (App Router). Runs once per runtime instance
 * before the app starts serving. See
 * docs/architecture/observability/2026-09-22-turn-flight-recorder.md §6-7.
 *
 * OTel's Node SDK only makes sense in the Node runtime — the edge runtime
 * has no `process`/net stack for it to instrument — so the Node-only
 * bootstrap is a dynamic import gated on `NEXT_RUNTIME`.
 */
let authSecretFingerprintLogged = false;

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { shutdownTelemetry } = await import("./instrumentation.node");
    // Flush any queued spans before the container is killed on redeploy.
    process.once("SIGTERM", () => {
      void shutdownTelemetry();
    });

    // Emit an irreversible SHA-256 prefix of the active NextAuth signing secret
    // once per Node runtime instance so secret mismatches across containers or
    // environments are diagnosable at boot without exposing raw secret bytes.
    if (!authSecretFingerprintLogged) {
      authSecretFingerprintLogged = true;
      try {
        const { logAuthSecretFingerprint } = await import("./lib/auth-secret-fingerprint");
        logAuthSecretFingerprint();
      } catch {
        // Diagnostic startup logging must never prevent container boot.
      }
    }

    // The stale-turn reconciler (093). `endRoot` closes every exit path the
    // request reaches; a container that is SIGKILLed or redeployed mid-turn
    // reaches none of them, so those start records can only be closed from
    // outside the request. This is that outside. Flag-gated and OFF by default
    // — it is the sole writer of `abandoned`, and it earns each environment.
    const { turnReconcilerEnabled, turnReconcilerIntervalMs, turnReconcilerStaleMs } =
      await import("./capabilities/observability/config");
    if (turnReconcilerEnabled()) {
      const { startTurnReconciler } = await import("./capabilities/observability/turn-lifecycle");
      const stop = startTurnReconciler({
        intervalMs: turnReconcilerIntervalMs(),
        staleAfterMs: turnReconcilerStaleMs(),
      });
      process.once("SIGTERM", stop);
      console.log(
        JSON.stringify({
          service: "mira-hub",
          component: "turn-reconciler",
          event: "reconciler.started",
          interval_ms: turnReconcilerIntervalMs(),
          stale_after_ms: turnReconcilerStaleMs(),
        }),
      );
    }
  }
}
