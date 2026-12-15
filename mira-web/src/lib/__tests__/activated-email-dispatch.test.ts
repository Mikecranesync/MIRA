import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { sendActivatedEmail } from "../mailer.js";

const previousFetch = globalThis.fetch;
const previousKey = process.env.RESEND_API_KEY;
const sendWelcome = (check: () => Promise<boolean>) => sendActivatedEmail(
  "welcome@example.invalid", "Fixture", "Test", "fixture-token", null, false, check,
);

function useTransport(response: () => Promise<Response>) {
  const dispatch = mock(response);
  globalThis.fetch = Object.assign(dispatch, { preconnect: previousFetch.preconnect });
  return dispatch;
}

beforeEach(() => {
  process.env.RESEND_API_KEY = "fixture-only";
});

afterEach(() => {
  globalThis.fetch = previousFetch;
  if (previousKey === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = previousKey;
});

test("a welcome send checks eligibility before its provider attempt", async () => {
  const calls: string[] = [];
  useTransport(async () => { calls.push("dispatch"); return new Response(null, { status: 202 }); });
  await expect(sendWelcome(async () => { calls.push("check"); return true; })).resolves.toBe(true);
  expect(calls).toEqual(["check", "dispatch"]);
});

test("a rejected eligibility check skips dispatch and an unavailable check can be retried", async () => {
  const dispatch = useTransport(async () => new Response(null, { status: 202 }));
  await expect(sendWelcome(async () => false)).resolves.toBeNull();
  await expect(sendWelcome(async () => { throw new Error("billing fixture unavailable"); }))
    .rejects.toThrow("Email delivery eligibility could not be verified");
  expect(dispatch).not.toHaveBeenCalled();
});

test("a welcome is withheld when entitlement changes during provider backoff", async () => {
  let current = true;
  const check = mock(async () => current);
  const dispatch = useTransport(async () => {
    current = false;
    return new Response(null, { status: 429, headers: { "Retry-After": "0" } });
  });
  await expect(sendWelcome(check)).resolves.toBeNull();
  expect(check).toHaveBeenCalledTimes(2);
  expect(dispatch).toHaveBeenCalledTimes(1);
});
