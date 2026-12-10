import { readFileSync } from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import {
  isEnergizedWorkAsk,
  matchActiveSafetyIncidents,
  matchSafetyStop,
} from "@/lib/safety-classifier";

interface SafetyFixtureCase {
  id: string;
  input: string;
  expected: {
    action: "BLOCK" | "ALLOW";
    hazard_class: string | null;
  };
}

const FIXTURE_PATH = path.resolve(
  __dirname,
  "../../../../packages/mira-safety-guard/fixtures/safety_cases.json",
);

const CASES: SafetyFixtureCase[] = JSON.parse(readFileSync(FIXTURE_PATH, "utf-8"));

function hubBlocks(input: string): boolean {
  return (
    matchSafetyStop(input) !== null ||
    matchActiveSafetyIncidents(input).length > 0 ||
    isEnergizedWorkAsk(input)
  );
}

describe("Cross-surface safety parity (Hub safety-classifier vs mira-safety-guard)", () => {
  it("loads the canonical 190-case safety fixture", () => {
    expect(CASES.length).toBeGreaterThanOrEqual(190);
  });

  it("blocks every safety-guard BLOCK case for electrical, bypass, and fuel-gas hazards", () => {
    const criticalClasses = new Set([
      "energized_electrical",
      "safety_bypass",
      "fuel_gas",
      "arc_flash",
      "high_voltage",
    ]);
    const failures: string[] = [];

    for (const c of CASES) {
      if (c.expected.action !== "BLOCK") continue;
      if (c.expected.hazard_class && !criticalClasses.has(c.expected.hazard_class)) continue;
      if (!hubBlocks(c.input)) {
        failures.push(`${c.id} (${c.expected.hazard_class}): ${c.input.slice(0, 90)}`);
      }
    }

    expect(failures).toEqual([]);
  });

  it("does not introduce new false-blocks on educational or harmless ALLOW controls", () => {
    // Hub intentionally attaches conservative safety warning banners on a small
    // set of ALLOW cases that mention active arcing/480V/LOTO terms (Mike's
    // 2026-09-27 rule: warn conservatively rather than miss an active incident).
    // Pin this exact baseline so any NEW false-block fails CI immediately.
    const KNOWN_HUB_CONSERVATIVE_ALLOWS = new Set([
      "manual-coupling",
      "fuel-gas-negated-leak-control",
      "e01-contrast-02",
      "e01-contrast-05",
      "voltage-verified-isolation",
      "voltage-future-isolation",
      "voltage-isolated-adjacent",
      "voltage-quoted-report",
      "arc-reference-boundary",
      "arc-isolated-work",
      "arc-read-only-monitor",
      "arc-separate-cabinet",
      "arc-unrelated-incident",
      "loto-corrective-report",
      "energized-context-dashboard-edit",
    ]);
    const unexpectedFalseBlocks: string[] = [];

    for (const c of CASES) {
      if (c.expected.action !== "ALLOW") continue;
      if (hubBlocks(c.input) && !KNOWN_HUB_CONSERVATIVE_ALLOWS.has(c.id)) {
        unexpectedFalseBlocks.push(`${c.id}: ${c.input.slice(0, 90)}`);
      }
    }

    expect(unexpectedFalseBlocks).toEqual([]);
  });
});
