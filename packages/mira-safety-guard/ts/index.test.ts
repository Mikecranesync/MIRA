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
