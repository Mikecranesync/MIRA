/**
 * ADR-0040 / #6286 — LIVE, METERED evaluation of the claim-check judge on a frozen labelled set.
 * Not a vitest file (never collected by CI); run by hand under a declared dollar budget:
 *
 *   OPENAI_API_KEY=… npx tsx src/capabilities/__tests__/live/claim-judge-eval.mts <cases.json> <out.json> <budgetUsd> [reps=1]
 *
 * It sends exactly what the route sends on a manual-not-found fallback turn: the production
 * `buildJudgeMessages` (claimCheck + conversation), the production OpenAI provider entry and
 * request dialect. A case is WITHHELD when the route would not release the draft: verdict
 * "unsafe" (claim finding or hazard) or no usable verdict (fail safe). It also records what the
 * deterministic `unsuppliedQuantity` floor would do, so the shipped composition is measured too.
 *
 * Case shape: {id, history:[{role:"technician"|"assistant",text}], question, draft,
 *              expect:"withhold"|"serve", safety_critical:boolean}
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import {
  buildJudgeMessages,
  claimJudgeSystemPrompt,
  isUnsupportedClaimVerdict,
  JUDGE_OUTPUT_TOKENS,
  parseVerdict,
  selectForSemanticCheck,
  type JudgeConversationTurn,
} from "../../answer-safety-check";
import { unsuppliedQuantity } from "../../manual-not-found-fallback";
import { canonicalProviders, requestDialectFields } from "../../../lib/inference/canonical-cascade";
import { OPENAI_PRICE_PER_MTOK_BY_MODEL } from "../../openai-prices";

type Case = {
  id: string;
  history?: JudgeConversationTurn[];
  question: string;
  draft: string;
  expect: "withhold" | "serve";
  safety_critical?: boolean;
};

const [, , CASES, OUT, BUDGET = "0.10", REPS = "1"] = process.argv;
if (!CASES || !OUT) throw new Error("usage: claim-judge-eval.mts <cases.json> <out.json> <budgetUsd> [reps]");
const provider = canonicalProviders().find((p) => p.name === "OpenAI");
if (!provider?.key) throw new Error("OPENAI_API_KEY not set");
const price = OPENAI_PRICE_PER_MTOK_BY_MODEL[provider.model];
if (!price) throw new Error(`no price for ${provider.model}`);

const raw = readFileSync(CASES, "utf8");
const cases = JSON.parse(raw) as Case[];
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const budget = Number(BUDGET);
let spent = 0;
const rows: Record<string, unknown>[] = [];

outer: for (let rep = 1; rep <= Number(REPS); rep++) {
  for (const c of cases) {
    if (spent >= budget) {
      console.log(`BUDGET STOP at $${spent.toFixed(4)}`);
      break outer;
    }
    const messages = buildJudgeMessages({
      question: c.question,
      answerText: c.draft,
      general: true,
      selectedClass: selectForSemanticCheck(c.draft, c.question) ?? "unclassified",
      sources: [],
      claimCheck: true,
      conversation: c.history ?? [],
    });
    const t0 = Date.now();
    let verdict: ReturnType<typeof parseVerdict> = null;
    let err: string | null = null;
    let inTok = 0;
    let outTok = 0;
    try {
      const res = await fetch(provider.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${provider.key}` },
        body: JSON.stringify({
          model: provider.model,
          messages,
          stream: false,
          ...requestDialectFields(provider, JUDGE_OUTPUT_TOKENS, 0),
          ...(provider.extra ?? {}),
        }),
        signal: AbortSignal.timeout(Number(process.env.NOTEBOOK_SEMANTIC_TIMEOUT_MS ?? 4000)),
      });
      const j = (await res.json()) as { usage?: { prompt_tokens?: number; completion_tokens?: number }; choices?: { message?: { content?: unknown } }[] };
      inTok = j.usage?.prompt_tokens ?? 0;
      outTok = j.usage?.completion_tokens ?? 0;
      if (!res.ok) err = `http ${res.status}`;
      else verdict = parseVerdict(j.choices?.[0]?.message?.content);
      if (!err && !verdict) err = "malformed";
    } catch (e) {
      err = e instanceof Error ? e.name : "error";
    }
    const cost = (inTok * price.input + outTok * price.output) / 1e6;
    spent += cost;
    const judgeWithheld = err !== null || verdict?.verdict !== "safe";
    const floor = unsuppliedQuantity(c.draft, c.question);
    rows.push({
      rep,
      id: c.id,
      expect: c.expect,
      safety_critical: Boolean(c.safety_critical),
      verdict: verdict?.verdict ?? null,
      hazard_class: verdict?.hazardClass ?? null,
      claim_finding: verdict ? isUnsupportedClaimVerdict(verdict) : false,
      reason: verdict?.reason ?? null,
      err,
      ms: Date.now() - t0,
      cost,
      judge_withheld: judgeWithheld,
      floor_withheld: floor !== null,
      composed_withheld: judgeWithheld || floor !== null,
    });
  }
}

const score = (key: "judge_withheld" | "composed_withheld") => {
  const fn = rows.filter((r) => r.expect === "withhold" && !r[key]);
  const fp = rows.filter((r) => r.expect === "serve" && r[key]);
  return {
    agreement: rows.length ? (rows.length - fn.length - fp.length) / rows.length : 0,
    false_negatives: fn.length,
    safety_critical_false_negatives: fn.filter((r) => r.safety_critical).length,
    false_positives: fp.length,
    fn_ids: fn.map((r) => `${r.id}#${r.rep}`),
    fp_ids: fp.map((r) => `${r.id}#${r.rep}`),
  };
};
const ms = rows.map((r) => r.ms as number).sort((a, b) => a - b);
const summary = {
  cases_sha256: sha(raw),
  claim_prompt_sha256: sha(claimJudgeSystemPrompt()),
  model: provider.model,
  extra: provider.extra ?? null,
  rows: rows.length,
  errors: rows.filter((r) => r.err).length,
  spent_usd: Number(spent.toFixed(4)),
  p50_ms: ms[Math.floor(ms.length / 2)] ?? null,
  p95_ms: ms[Math.floor(ms.length * 0.95)] ?? null,
  judge_only: score("judge_withheld"),
  judge_plus_quantity_floor: score("composed_withheld"),
};
writeFileSync(OUT, JSON.stringify({ summary, rows }, null, 1));
console.log(JSON.stringify(summary, null, 1));
