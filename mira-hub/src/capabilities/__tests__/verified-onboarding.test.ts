import { afterEach, expect, test, vi } from "vitest";
import { requestAuthLink } from "../auth-link";
import { ONBOARDING_VERSION } from "../onboarding-policy";
import { redeemVerifiedOnboarding } from "../verified-onboarding";

const { query, save } = vi.hoisted(() => ({ query: vi.fn(), save: vi.fn() }));
vi.mock("@/lib/db", () => ({ default: { connect: async () => ({ query, release() {} }) } }));
vi.mock("@/lib/users", () => ({
  ensureSchema: async () => {}, readSessionSnapshot: async () => ({ id: "synthetic" }),
  createMagicToken: save, findUserByEmail: async () => null,
}));
vi.mock("../verified-identity", () => ({ claimVerifiedEmail: vi.fn() }));
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.resetAllMocks(); });

test("email link → new technician only after commit, never on replay, rollback or existing account", async () => {
  vi.stubEnv("FACTORYLM_FUNNEL_ENV", "production");
  vi.stubEnv("NEXTAUTH_URL", "https://app.factorylm.com/api/auth");
  vi.stubEnv("MIRA_FREE_TECHNICIANS", "true");
  vi.stubEnv("MIRA_VERIFIED_SIGNUP_MEASUREMENT", "1");
  vi.stubEnv("PLG_POSTHOG_KEY", "synthetic");
  vi.stubEnv("RESEND_API_KEY", "synthetic");
  const events: string[] = [];
  const email = "qa@example.invalid";
  let committed = false;
  let used = false;
  let fail = true;
  let existing = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/capture/")) {
      expect(committed).toBe(true);
      events.push(String(init.body));
    } else expect(url).toBe("https://api.resend.com/emails");
    return Response.json({ id: "fake" });
  }));
  save.mockResolvedValue("fake-token");
  const res = await requestAuthLink(new Request("https://app.factorylm.com/api/public/onboarding/", {
    method: "POST", headers: { referer: "https://app.factorylm.com/signup/?utm_content=%2Fparameters%2Fpowerflex-525&utm_source=google&utm_medium=web&utm_term=private" },
    body: JSON.stringify({ email, accepted: true, intent: "technician", agreementVersion: ONBOARDING_VERSION }),
  }), true);
  expect(res.ok).toBe(true);
  expect(save).toHaveBeenCalledOnce();
  query.mockImplementation(async (sql: string) => {
    if (sql.startsWith("SELECT email,onboarding")) return { rows: used ? [] : [{email, ...save.mock.calls[0][1]}] };
    if (sql.startsWith("SELECT u.id")) return { rows: existing ? [{id:"existing", plan:"technician_free", status:"approved", signup_offer:"technician_free"}] : [] };
    if (sql === "COMMIT") {
      if (fail) throw Error("commit failed");
      committed = used = true;
    }
    return { rows: [{ id: "test-id" }] };
  });
  const redeem = () => redeemVerifiedOnboarding("fake-token", ONBOARDING_VERSION);
  await expect(redeem()).rejects.toThrow("commit failed");
  expect(events).toHaveLength(0);
  fail = false;
  expect((await redeem()).created).toBe(true);
  await expect(redeem()).rejects.toThrow();
  used = false;
  existing = true;
  expect((await redeem()).created).toBe(false);
  expect(events).toHaveLength(1);
  expect(JSON.parse(events[0])).toMatchObject({ event:"verified_signup", properties:{
    guide_path:"/parameters/powerflex-525", equipment:"powerflex-525", utm_source:"google",
  }});
  expect(events[0]).not.toMatch(/@|private|fake-token|pilot_application/);
});
