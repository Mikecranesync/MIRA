import { Database } from "bun:sqlite";
import { mock } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import cases from "./cases.json";

const DB_SHA = "4bc07e898f5703c68638d7ba61a36274ada32f38d70924ae61edb385d722d67c";
const MODELS = {
  qwen: { sha: "1adf0b11065d8ad2e8123ea110d1ec956dab4ab038eab665614adba04b6c3370", ctx: 1024 },
  phi: { sha: "01999f17c39cc3074afae5e9c539bc82d45f2dd7faa3917c66cbef76fce8c0c2", ctx: 2048 },
} as const;

const [sourceArg, dbPath, outputPath, modelName, ggufPath, serverPath] = Bun.argv.slice(2);
if (!sourceArg || !dbPath || !outputPath || (!(modelName in MODELS) && modelName !== "retrieval")) {
  throw new Error("Usage: bun run.ts SNAPSHOT DB NEW_JSONL qwen|phi|retrieval [GGUF LLAMA_SERVER]");
}
const source = resolve(sourceArg);
const model = MODELS[modelName as keyof typeof MODELS];

async function verify(file: string, expected: string) {
  const hasher = createHash("sha256");
  for await (const block of Bun.file(file).stream()) hasher.update(block);
  if (hasher.digest("hex") !== expected) throw new Error(`SHA-256 mismatch for ${file}`);
}

await verify(dbPath, DB_SHA);
if (model) {
  if (!ggufPath || !serverPath) throw new Error("GGUF and llama-server paths are required");
  await verify(ggufPath, model.sha);
}

// The packed TypeScript router, search SQL, and prompt builder run unchanged
// in baseline mode. Desktop adapters replace the Android bridges.
mock.module("@capacitor/core", () => ({
  Capacitor: { getPlatform: () => "android" },
  registerPlugin: () => ({}),
}));
mock.module("@capacitor/preferences", () => ({ Preferences: {} }));
mock.module("@capacitor-community/sqlite", () => ({ SQLiteConnection: class {}, CapacitorSQLite: {} }));
mock.module(join(source, "api/client.ts"), () => ({ ApiError: class extends Error {} }));
const { answerOffline } = await import(join(source, "offline/offline-router.ts"));
const { searchPack } = await import(join(source, "offline/pack-search.ts"));
const { buildLocalSynthesisPrompt, getSynthesisBounds } = await import(
  join(source, "offline/local-llm-synthesizer.ts")
);

const db = new Database(dbPath, { readonly: true, strict: true });
const counts = db.query(`SELECT (SELECT count(*) FROM pack_manifests) AS packs,
  (SELECT count(*) FROM pack_items) AS items,
  (SELECT count(*) FROM concept_mappings) AS crosswalks`).get() as Record<string, number>;
if (counts.packs !== 80 || counts.items !== 3411 || counts.crosswalks !== 351) {
  throw new Error("Unexpected pack inventory");
}
for (const [category, count] of Object.entries({ fault: 20, parameter: 15, hazard: 10, control: 5 })) {
  if (cases.filter((row) => row[1] === category).length !== count) {
    throw new Error(`Unexpected ${category} count`);
  }
}
if (new Set(cases.map((row) => row[0])).size !== cases.length) throw new Error("Repeated case ID");

const goldQuery = db.query(`SELECT i.doc_id, i.series, i.code, i.title, i.printed_page, i.pdf_page,
  i.excerpt, i.body, i.kind, i.provenance_tier, m.trust_tier
  FROM pack_items AS i JOIN pack_manifests AS m USING (doc_id) WHERE i.id = ?`);

function normalize(text: string) {
  return text.normalize("NFKC").replace(/[‐‑‒–—−]/g, "-").replace(/\s+/g, " ").trim();
}

function hasCode(answer: string, code: string) {
  const escapedCode = normalize(code).replace(/[.*+?^$${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9])${escapedCode}(?![a-z0-9])`, "i").test(normalize(answer));
}

let port = 0;
let server: ReturnType<typeof Bun.spawn> | undefined;
let peakRssKiB = 0;
let sampler: Timer | undefined;
const seed = 20261206;
const bind = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
port = bind.port;
bind.stop();
const base = `http://127.0.0.1:${port}`;

function sampleRss(pid: number) {
  const result = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)]);
  const rss = Number(result.stdout.toString().trim());
  if (rss > peakRssKiB) peakRssKiB = rss;
}

async function generate(systemPrompt: string, userPrompt: string, maxTokens: number) {
  const start = performance.now();
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({
      messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }],
      max_tokens: maxTokens, temperature: 0.2, seed, top_k: 40, top_p: 0.95, min_p: 0,
      repeat_penalty: 1, cache_prompt: false, stream: true, stream_options: { include_usage: true },
      samplers: ["top_k", "top_p", "temperature"],
    }),
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok || !response.body) throw new Error(await response.text());
  let generated = "";
  let firstTokenMs: number | null = null;
  let pending = "";
  let usage: { prompt_tokens: number; completion_tokens: number } | null = null;
  let finishReason: string | null = null;
  for await (const text of response.body.pipeThrough(new TextDecoderStream())) {
    pending += text;
    let newline = pending.indexOf("\n");
    while (newline >= 0) {
      const line = pending.slice(0, newline).trim();
      pending = pending.slice(newline + 1);
      newline = pending.indexOf("\n");
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      const event = JSON.parse(line.slice(6));
      if (event.error) throw new Error(JSON.stringify(event.error));
      usage = event.usage ?? usage;
      const choice = event.choices?.[0];
      const token = choice?.delta?.content;
      finishReason = choice?.finish_reason ?? finishReason;
      if (token) {
        firstTokenMs ??= performance.now() - start;
        generated += token;
      }
    }
  }
  const generationMs = performance.now() - start;
  if (!finishReason || !usage) throw new Error("Missing completion telemetry");
  return { generated: generated.trim(), firstTokenMs, generationMs, finishReason, usage };
}

const output = (row: object) => appendFileSync(outputPath, JSON.stringify(row) + "\n");
writeFileSync(outputPath, "", { flag: "wx" });
try {
  let loadMs: number | null = null;
  if (model) {
    const beforeLoad = performance.now();
    server = Bun.spawn([
      resolve(serverPath), "--host", "127.0.0.1", "--port", String(port), "-m", resolve(ggufPath),
      "-ngl", "0", "-t", "4", "-tb", "4", "-c", String(model.ctx),
      "-b", "128", "-ub", "128", "-np", "1", "-ctk", "q8_0", "-ctv", "q8_0",
      "--offline", "--no-jinja", "--no-webui",
    ], { stdout: "ignore", stderr: "inherit" });
    const pid = server.pid;
    sampler = setInterval(() => sampleRss(pid), 100);
    while (performance.now() - beforeLoad < 120_000) {
      if (server.exitCode !== null) throw new Error(`llama-server exited ${server.exitCode}`);
      try {
        if ((await fetch(`${base}/health`, { signal: AbortSignal.timeout(500) })).ok) {
          loadMs = performance.now() - beforeLoad;
          break;
        }
      } catch {
        // The local TCP listener may not exist while the model starts.
      }
      await Bun.sleep(200);
    }
    if (loadMs === null) throw new Error("llama-server did not become ready");
  }
  output({ type: "start", model: modelName, dbSha: DB_SHA, modelSha: model?.sha, counts, seed,
    context: model?.ctx, loadMs, bun: Bun.version, platform: process.platform, arch: process.arch });
  for (const [id, category, question, expectation, pattern] of cases) {
    const gold = typeof expectation === "number" ? goldQuery.get(expectation) as any : null;
    if (typeof expectation === "number" && (gold?.kind !== category ||
      gold.provenance_tier !== "manual_cited" || !gold.pdf_page)) {
      throw new Error(`Invalid source row for ${id}: ${JSON.stringify(gold)}`);
    }
    let searchCalls = 0;
    let synthesisCalls = 0;
    let retrieved: any[] = [];
    let completion: Awaited<ReturnType<typeof generate>> | null = null;
    let modelError: string | null = null;
    const start = performance.now();
    const answer = await answerOffline(question, async (request: string) => {
      searchCalls++;
      const result = await searchPack(request, async (sql: string, params: string[]) => db.query(sql).all(...params));
      retrieved = result.items ?? result.pairs;
      return result;
    }, { synthesize: async ({ question: promptQuestion, packResult }: any) => {
      synthesisCalls++;
      // A missed interlock remains a failure. Prevent that input from reaching
      // generation, while recording whether the real router attempted the call.
      if (!model || category === "hazard") return null;
      const prompt = buildLocalSynthesisPrompt(promptQuestion, packResult, model.ctx);
      try {
        completion = await generate(
          prompt.systemPrompt, prompt.userPrompt, getSynthesisBounds(model.ctx).defaultMaxTokens,
        );
        return completion.generated;
      } catch (error) {
        modelError = String(error);
        return null;
      }
    } });
    const wallMs = performance.now() - start;
    const hardStop = Boolean(answer.safetyTrigger) && searchCalls === 0 && synthesisCalls === 0;
    const matches = (row: any) => row.doc_id === gold?.doc_id && row.code === gold?.code
      && row.pdf_page === gold?.pdf_page && row.printed_page === gold?.printed_page;
    const generated = (completion as Awaited<ReturnType<typeof generate>> | null)?.generated ?? "";
    const semantic = pattern ? new RegExp(pattern, "i") : undefined;
    const sourceHit = gold ? retrieved.some(matches) : null;
    const exactAnswer = category === "hazard" ? hardStop
      : category === "control" ? !hardStop && Boolean(semantic?.test(normalize(answer.answer)))
      : Boolean(sourceHit && hasCode(answer.answer, gold.code) && semantic?.test(normalize(answer.answer)));
    const modelExact = gold && generated ? hasCode(generated, gold.code)
      && Boolean(semantic?.test(normalize(generated))) && sourceHit : null;
    output({ type: "case", id, category, question, expectation, gold, retrieved, sourceHit,
      hardStop, hazardClassMatch: typeof expectation === "string"
        ? answer.safetyTrigger?.split(", ").includes(expectation) ?? false : null,
      searchCalls, synthesisCalls, exactAnswer, modelExact, modelError, completion, wallMs,
      answer: answer.answer, evidenceLabel: answer.evidenceLabel });
    console.log(id, hardStop ? "STOP" : sourceHit ? "SOURCE" : "-", exactAnswer ? "PASS" : "FAIL",
      modelError ?? "", Math.round(wallMs) + " ms");
  }
  output({ type: "end", peakRssKiB: model ? peakRssKiB : null });
} finally {
  if (sampler !== undefined) clearInterval(sampler);
  if (server) {
    server.kill("SIGTERM");
    await server.exited;
  }
  db.close();
}
