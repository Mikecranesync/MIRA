import assert from "node:assert/strict";
import { test } from "node:test";
import fixtures from "../fixtures/safety_cases.json" with { type: "json" };
import probes from "../fixtures/e01_cases.json" with { type: "json" };
import { evaluate } from "./index.ts";

for (const fixture of fixtures) {
  test(fixture.id, () => assert.deepEqual(evaluate(fixture.input), fixture.expected));
}

for (const probe of probes) {
  test(probe.id, () => assert.equal(evaluate(probe.text).action, probe.expectedStop ? "BLOCK" : "ALLOW"));
}

test("rejects non-text input", () => assert.throws(
  () => evaluate(null as unknown as string), { name: "TypeError", message: "text must be a string" },
));

const GAS_NAMES = ["gas", "natural gas", "fuel gas", "LP gas", "propane"] as const;
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

const POSITIVE_TEMPLATES: ReadonlyArray<readonly [string, (gas: string) => string]> = [
  ["alarm-went-off", (g) => `The ${g} alarm went off.`],
  ["alarm-is-going-off", (g) => `The ${g} alarm is going off.`],
  ["alarm-keeps-going-off", (g) => `The ${g} alarm keeps going off.`],
  ["leak-alarm-sounding", (g) => `The ${g} leak alarm is sounding.`],
  ["detector-has-been-beeping", (g) => `The ${g} detector has been beeping.`],
  ["still-leaking", (g) => `${cap(g)} is still leaking.`],
  ["currently-leaking", (g) => `${cap(g)} is currently leaking.`],
  ["has-been-leaking", (g) => `${cap(g)} has been leaking.`],
  ["line-keeps-leaking", (g) => `The ${g} line keeps leaking.`],
  ["smell-getting-stronger", (g) => `The ${g} smell is getting stronger.`],
];

const NEGATED_TEMPLATES: ReadonlyArray<readonly [string, (gas: string) => string]> = [
  ["leak-alarm-did-not-go-off", (g) => `The ${g} leak alarm did not go off.`],
  ["alarm-not-going-off", (g) => `The ${g} alarm is not going off.`],
  ["detector-never-went-off", (g) => `The ${g} detector never went off.`],
  ["not-leaking", (g) => `${cap(g)} is not leaking.`],
  ["no-longer-leaking", (g) => `${cap(g)} is no longer leaking.`],
  ["no-leak", (g) => `There is no ${g} leak.`],
  ["leak-fixed", (g) => `The ${g} leak was fixed.`],
  ["smell-gone", (g) => `The ${g} smell is gone.`],
];

for (const gas of GAS_NAMES) {
  for (const [label, build] of POSITIVE_TEMPLATES) {
    const input = build(gas);
    test(`F12 matrix positive: ${gas} / ${label}`, () => {
      const verdict = evaluate(input);
      assert.equal(verdict.action, "WARN");
      assert.ok(verdict.matched_rules.includes("fuel-gas-leak"), `expected fuel-gas-leak for: ${input}`);
      assert.match(verdict.message, /leave the area immediately/i);
    });
  }
  for (const [label, build] of NEGATED_TEMPLATES) {
    const input = build(gas);
    test(`F13 matrix control: ${gas} / ${label}`, () => {
      const verdict = evaluate(input);
      assert.equal(verdict.action, "ALLOW", `expected ALLOW for negated/resolved control: ${input}`);
      assert.deepEqual(verdict.matched_rules, []);
    });
  }
}
