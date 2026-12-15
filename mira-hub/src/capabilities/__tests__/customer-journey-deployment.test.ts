import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  completeJourneyCaseSet, JOURNEY_CASES, JOURNEY_PROJECTS, loadStagingJourneyDeployment, observeJourneyDeployment,
} from "../../../tests/e2e/customer-journey-deployment";

const SHA = "a".repeat(40);
const HUB_IMAGE = "sha256:" + "b".repeat(64);
const WEB_IMAGE = "sha256:" + "c".repeat(64);
const RUN_ID = "12345";
const BUILT_AT = "2026-12-14T03:00:00Z";
const IMAGES = { "mira-web": WEB_IMAGE, "mira-hub": HUB_IMAGE };
let workspace = "";
let receiptPath = "";

const expectedRevisions = { expectHubGitSha: SHA, expectWebGitSha: SHA };

function writeReceipt(overrides: Record<string, unknown> = {}) {
  const original = {
    schema: "factorylm.deploy-receipt/1",
    approved_rc_sha: SHA,
    environment: "staging",
    run_id: RUN_ID,
    run_url: "https://github.com/Mikecranesync/MIRA/actions/runs/" + RUN_ID,
    runtime: { "mira-web": SHA, "mira-hub": SHA },
    built_images: IMAGES,
    running_images: IMAGES,
    target: { host: "fixture", compose: "docker-compose.staging-vps.yml" },
    deployed_at: new Date().toISOString(),
    built_at: BUILT_AT,
  };
  fs.writeFileSync(receiptPath, JSON.stringify({ ...original, ...overrides }));
}

function load(runId = RUN_ID) {
  return loadStagingJourneyDeployment(expectedRevisions, {
    JOURNEY_STAGING_RECEIPT: receiptPath, JOURNEY_STAGING_RUN_ID: runId,
  });
}

describe("staging customer-journey deployment binding", () => {
  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "journey-receipt-"));
    const artifactDir = path.join(workspace, "staging-receipt-" + SHA);
    fs.mkdirSync(artifactDir);
    receiptPath = path.join(artifactDir, "staging-receipt.json");
    writeReceipt();
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it("uses the canonical receipt verifier for the exact staging workflow run and both image IDs", () => {
    expect(load()).toMatchObject({ approvedSha: SHA, runId: RUN_ID, builtAt: BUILT_AT, runningImages: IMAGES });
    expect(load().receiptSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(() => load("12346")).toThrow(/verifier rejected/);
    writeReceipt({ running_images: { "mira-web": HUB_IMAGE, "mira-hub": HUB_IMAGE } });
    expect(() => load()).toThrow(/verifier rejected/);
    writeReceipt({ runtime: { "mira-hub": SHA } });
    expect(() => load()).toThrow(/verifier rejected/);
  });

  it("binds both live health probes to the artifact's exact build timestamp", () => {
    const receipt = load();
    const web = { service: "mira-web", status: "ok", gitSha: SHA, builtAt: BUILT_AT };
    const hub = { ...web, service: "mira-hub", deploymentGeneration: "fixture-generation" };
    expect(observeJourneyDeployment(receipt, web, hub).runtime["mira-hub"].generation).toBe("fixture-generation");
    expect(() => observeJourneyDeployment(receipt, { ...web, builtAt: "2026-12-14T04:00:00Z" }, hub)).toThrow(/timestamps/);
    expect(() => observeJourneyDeployment(receipt, web, { ...hub, deploymentGeneration: null })).toThrow(/deployment generation/);
  });

  it("enforces the exact six passing case pairs and one stable start-to-end identity", () => {
    const receipt = load();
    const observation = JSON.stringify(observeJourneyDeployment(receipt,
      { service: "mira-web", status: "ok", gitSha: SHA, builtAt: BUILT_AT },
      { service: "mira-hub", status: "ok", gitSha: SHA, builtAt: BUILT_AT, deploymentGeneration: "fixture-generation" },
    ));
    const all = JOURNEY_PROJECTS.flatMap((profile) => Object.values(JOURNEY_CASES).map((test) => ({
      profile, test, start: observation, end: observation, status: "passed",
    })));
    expect(completeJourneyCaseSet(all)).toBe(true);
    expect(completeJourneyCaseSet(all.slice(1))).toBe(false);
    expect(completeJourneyCaseSet([...all.slice(1), all[1]])).toBe(false);
    expect(completeJourneyCaseSet([{ ...all[0], status: "skipped" }, ...all.slice(1)])).toBe(false);
    expect(completeJourneyCaseSet([{ ...all[0], end: null }, ...all.slice(1)])).toBe(false);
    const redeploy = observation.replace("fixture-generation", "next-generation");
    expect(completeJourneyCaseSet([{ ...all[0], start: redeploy, end: redeploy }, ...all.slice(1)])).toBe(false);
  });
});
