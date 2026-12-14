/**
 * Exercise the installed Stripe SDK without a network transport. Replacing
 * the module alone leaves cached imports pointing to the original client.
 * Each test gets a fresh client and restores the caller's environment.
 */
export function installStripeFixture(
  respond: (url: URL, method: string) => Response,
): () => void {
  const originalFetch = globalThis.fetch;
  const names = [
    "PUBLIC_URL", "MIRA_BILLING_ENV", "STRIPE_SECRET_KEY",
    "NEON_DATABASE_URL", "STRIPE_WEBHOOK_SECRET", "PLG_JWT_SECRET",
  ];
  const original = names.map((name) => [name, process.env[name]] as const);
  process.env.PUBLIC_URL = "http://localhost:3200";
  process.env.MIRA_BILLING_ENV = "local";
  process.env.STRIPE_SECRET_KEY = "sk_test_fixture_" + crypto.randomUUID();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (url.origin !== "https://api.stripe.com") throw new Error("Unexpected outbound test request");
    return respond(url, method);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = originalFetch;
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}
