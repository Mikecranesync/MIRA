import fs from "node:fs";
import path from "node:path";
import type { FullResult, Reporter, TestCase, TestResult } from "@playwright/test/reporter";

/** Persist static identifiers and verdicts without provider URLs, payloads, or browser snapshots. */
export default class CustomerJourneyReporter implements Reporter {
  private readonly cases: Array<Record<string, unknown>> = [];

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
      ...(failure ? { failure: { file: path.basename(failure.file), line: failure.line } } : {}),
      ...(prerequisites.length ? { prerequisites } : {}),
    };
    this.cases.push(entry);
    process.stdout.write(`${entry.status} | ${entry.profile} | ${entry.test}\n`);
  }

  onEnd(result: FullResult): void {
    const receipt = { status: result.status, elapsedMs: result.duration, cases: this.cases };
    if (this.options.outputFile) {
      fs.writeFileSync(this.options.outputFile, JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600 });
    }
  }
}
