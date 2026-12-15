import fs from "node:fs";
import path from "node:path";
import type { FullResult, Reporter, TestCase, TestResult } from "@playwright/test/reporter";
import { completeJourneyCaseSet, DEPLOYMENT_END, DEPLOYMENT_START } from "./customer-journey-deployment";

type ReceiptCase = {
  profile?: string;
  test: string;
  status: string;
  durationMs: number;
  start: string | null;
  end: string | null;
  failure?: { file: string; line: number };
  prerequisites?: string[];
};

/** Record only verified deployment identities and static case outcomes. */
export default class CustomerJourneyReporter implements Reporter {
  private readonly cases: ReceiptCase[] = [];

  constructor(private readonly options: { outputFile?: string }) {}

  onTestEnd(test: TestCase, result: TestResult): void {
    const failure = result.error?.location;
    const prerequisites = [...(result.error?.message ?? "").matchAll(/^\s*- ((?:JOURNEY_|EXPECT_)[A-Z0-9_]+)\b/gm)]
      .map((match) => match[1]);
    const entry = {
      profile: test.parent.project()?.name,
      test: test.title,
      status: result.status,
      durationMs: result.duration,
      start: result.annotations.find(({ type }) => type === DEPLOYMENT_START)?.description ?? null,
      end: result.annotations.find(({ type }) => type === DEPLOYMENT_END)?.description ?? null,
      ...(failure ? { failure: { file: path.basename(failure.file), line: failure.line } } : {}),
      ...(prerequisites.length ? { prerequisites } : {}),
    };
    this.cases.push(entry);
    process.stdout.write(entry.status + " | " + entry.profile + " | " + entry.test + "\n");
  }

  async onEnd(result: FullResult): Promise<{ status: FullResult["status"] }> {
    const complete = completeJourneyCaseSet(this.cases);
    const status = result.status === "passed" && (!complete || !this.options.outputFile) ? "failed" : result.status;
    const receipt = {
      schema: "factorylm.customer-journey-receipt/1",
      status,
      elapsedMs: result.duration,
      complete,
      cases: this.cases.map(({ start, end, ...entry }) => ({
        ...entry,
        deploymentStart: start === null ? null : JSON.parse(start),
        deploymentEnd: end === null ? null : JSON.parse(end),
      })),
    };
    if (this.options.outputFile) {
      fs.writeFileSync(this.options.outputFile, JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600 });
    }
    if (!complete) process.stderr.write("Staging journey lacks the exact complete, passing case set on one verified deployment.\n");
    return { status };
  }
}
