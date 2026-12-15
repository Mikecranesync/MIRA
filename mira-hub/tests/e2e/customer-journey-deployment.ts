import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertDeployedIdentity, type HealthIdentity, type MandatoryJourneyConfig } from "./customer-journey-guards";

export const JOURNEY_CASES = {
  discovery: "mandatory Web & Hub deployed revisions, strict staging isolation, discovery & self-serve checkout readiness",
  oauth: "genuine Google OAuth authentication reaches staging workspace without redirect_uri_mismatch",
  customer: "complete fresh customer journey: signup, email verification, magic-link single-use, wizard, PDF+photo ingestion, cited troubleshooting, Stripe sandbox lifecycle, logout & saved-work recovery",
} as const;

export const JOURNEY_PROJECTS = ["desktop-web", "mobile-phone"] as const;
export const DEPLOYMENT_START = "staging-deployment-start";
export const DEPLOYMENT_END = "staging-deployment-end";

const repository = "Mikecranesync/MIRA";
const services = ["mira-web", "mira-hub"] as const;
type Service = typeof services[number];

export interface StagingJourneyDeployment {
  approvedSha: string;
  artifact: string;
  receiptSha256: string;
  runId: string;
  runUrl: string;
  builtAt: string;
  deployedAt: string;
  runningImages: Record<Service, string>;
}

export interface JourneyDeploymentObservation {
  receipt: StagingJourneyDeployment;
  runtime: Record<Service, { gitSha: string; builtAt: string; generation: string | null }>;
}

export function loadStagingJourneyDeployment(
  cfg: Pick<MandatoryJourneyConfig, "expectWebGitSha" | "expectHubGitSha">,
  env: NodeJS.ProcessEnv = process.env,
): StagingJourneyDeployment {
  const approvedSha = cfg.expectHubGitSha;
  if (cfg.expectWebGitSha !== approvedSha || !/^[a-f0-9]{40}$/.test(approvedSha)) {
    throw new Error("Staging acceptance needs Web and Hub from the same approved deployment SHA");
  }
  const runId = (env.JOURNEY_STAGING_RUN_ID ?? "").trim();
  const file = (env.JOURNEY_STAGING_RECEIPT ?? "").trim();
  const artifact = "staging-receipt-" + approvedSha;
  const missing = [];
  if (!/^[1-9][0-9]*$/.test(runId)) missing.push("JOURNEY_STAGING_RUN_ID");
  if (!file || path.basename(file) !== "staging-receipt.json" || path.basename(path.dirname(file)) !== artifact) {
    missing.push("JOURNEY_STAGING_RECEIPT");
  }
  if (missing.length) {
    throw new Error("Exact staging deployment receipt is required. Use run-customer-journey.sh.\n  - " + missing.join("\n  - "));
  }
  const input = fs.readFileSync(file);
  const runUrl = "https://github.com/" + repository + "/actions/runs/" + runId;
  const verification = spawnSync("python3", [
    path.resolve(__dirname, "../../../tools/staging_receipt.py"), "verify", "--receipt", "/dev/stdin",
    "--approved-rc-sha", approvedSha, "--environment", "staging", "--require-services", services.join(","),
    "--expect-run-id", runId, "--expect-run-url", runUrl,
  ], { input, encoding: "utf8", timeout: 10_000 });
  if (verification.status !== 0) {
    throw new Error("The canonical staging receipt verifier rejected the requested deployment");
  }
  const parsed = JSON.parse(input.toString("utf8")) as {
    built_at?: unknown;
    deployed_at: string;
    running_images: Record<Service, string>;
  };
  if (typeof parsed.built_at !== "string" || !Number.isFinite(Date.parse(parsed.built_at))) {
    throw new Error("Staging deployment receipt is missing its runtime build timestamp");
  }
  return {
    approvedSha, artifact, runId, runUrl,
    builtAt: parsed.built_at, deployedAt: parsed.deployed_at,
    receiptSha256: createHash("sha256").update(input).digest("hex"),
    runningImages: { "mira-web": parsed.running_images["mira-web"], "mira-hub": parsed.running_images["mira-hub"] },
  };
}

export function observeJourneyDeployment(
  receipt: StagingJourneyDeployment, web: HealthIdentity, hub: HealthIdentity,
): JourneyDeploymentObservation {
  assertDeployedIdentity(web, hub, receipt.approvedSha, receipt.approvedSha);
  if (web.builtAt !== receipt.builtAt || hub.builtAt !== receipt.builtAt) {
    throw new Error("Live Web and Hub build timestamps must match the staging deployment receipt");
  }
  if (typeof hub.deploymentGeneration !== "string" || !hub.deploymentGeneration.trim()) {
    throw new Error("Staging Hub health must report its deployment generation");
  }
  return {
    receipt,
    runtime: {
      "mira-web": { gitSha: receipt.approvedSha, builtAt: receipt.builtAt, generation: null },
      "mira-hub": { gitSha: receipt.approvedSha, builtAt: receipt.builtAt, generation: hub.deploymentGeneration },
    },
  };
}

export function completeJourneyCaseSet(
  cases: ReadonlyArray<{
    profile?: string;
    test: string;
    status: string;
    start: string | null;
    end: string | null;
  }>,
): boolean {
  const required = new Set(JOURNEY_PROJECTS.flatMap((profile) =>
    Object.values(JOURNEY_CASES).map((name) => profile + "\0" + name),
  ));
  const deployment = cases[0]?.start;
  return Boolean(deployment) && cases.every((entry) =>
    entry.status === "passed" &&
    entry.start === deployment && entry.end === deployment &&
    required.delete(entry.profile + "\0" + entry.test),
  ) && required.size === 0;
}
