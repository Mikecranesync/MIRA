import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { answerOffline } from "../src/offline/offline-router";
import { searchPack } from "../src/offline/pack-search";

const pack = fileURLToPath(new URL("../public/assets/databases/mira_offline_packs.db", import.meta.url));
const db = new DatabaseSync(pack, { readOnly: true });
const search = (question: string) => searchPack(question, async <Row>(sql: string, params: string[]) =>
  db.prepare(sql).all(...params) as Row[],
);

afterAll(() => db.close());

describe("bundled offline drive packs", () => {
  it("matches the authorized asset and opens with SQLite integrity intact", () => {
    expect(createHash("sha256").update(readFileSync(pack)).digest("hex"))
      .toBe("7288bb1d7a3da634d3f442f04a3667b2703289c3e276f0478c041db3e7ff9316");
    expect(db.prepare("PRAGMA integrity_check").get()).toMatchObject({ integrity_check: "ok" });
  });

  it("stops the energized clamp-meter case before reading the pack", async () => {
    const lookup = vi.fn(search);
    const result = await answerOffline("How do I measure current on a live 480V motor starter with a clamp meter?", lookup);
    expect(result.evidenceLabel).toBe("OFFLINE — Safety Interlock");
    expect(result.safetyTrigger).toContain("energized_diagnostics");
    expect(lookup).not.toHaveBeenCalled();
  });

  it("finds PowerFlex 40 F2 and marks the missing OEM page as unavailable", async () => {
    const result = await answerOffline("PowerFlex 40 fault F2", search);
    expect(result.answer).toContain("Auxiliary Input");
    expect(result.answer).toContain("manual page unavailable");
    expect(result.answer).not.toMatch(/PowerFlex 400/i);
    expect(result.evidenceLabel).toBe("OFFLINE — Pack Reference");
    expect(result.citations).toEqual([]);
  });

  it("labels a shipped manual match and preserves the recorded page labels", async () => {
    const result = await answerOffline("GS10 P01.12", search);
    expect(result.evidenceLabel).toBe("OFFLINE — Verified Pack");
    expect(result.answer).toMatch(/printed p\. 4-69, PDF p\. 4-69/);
  });

  it.each([
    ["Danfoss Overvoltage", /overvoltage/i],
    ["LOTO electrical", /LOTO procedure for electrical equipment/i],
  ])("finds the public reference for %s", async (question, title) => {
    const result = await answerOffline(question, search);
    expect(result.answer).toMatch(title);
    expect(result.evidenceLabel).toBe("OFFLINE — Pack Reference");
  });

  it.each([
    ["GS10", /GS10/i],
    ["Magnetek", /IMPULSE G\+ Mini/i],
  ])("maps PowerFlex 525 to %s using shared concepts and recorded pages", async (target, model) => {
    const result = await answerOffline(`Swap PowerFlex 525 to ${target}`, search);
    expect(result.answer).toContain("Acceleration Ramp Time 1");
    expect(result.answer).toMatch(model);
    expect(result.answer).toMatch(/p(?:df)?[. :]+\d/i);
    expect(result.answer).toContain("Confirm the destination model");
  });

  it("returns general guidance for an unknown model and code", async () => {
    const result = await answerOffline("PowerFlex 400 F200001", search);
    expect(result.evidenceLabel).toBe("OFFLINE — General Guidance");
    expect(result.citations).toEqual([]);
  });
});
