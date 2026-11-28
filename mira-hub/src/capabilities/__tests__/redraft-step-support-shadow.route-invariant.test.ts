/**
 * #6047: pins WHERE the record-only step-support check sits in the notebook chat route.
 *
 * The check is record only: it reads a redraft that reached the source-support check and writes
 * codes and counts to one packet field. The behaviour tests (semantic-redraft.route.test.ts, "#6047")
 * show the turn is the same with the flag on and off. They cannot show that no later edit makes a
 * branch depend on the rule's verdict: such a branch changes nothing until the verdict it reads
 * differs from what main's own checks already decided. So the property is pinned in the source, as
 * observability/__tests__/jev-route-invariant.test.ts pins the decision call.
 *
 * What the route may contain. The shape checks read the code with comments blanked (whole comment
 * lines, and a trailing ` // …`). The NAMES this check owns are counted in the RAW file text, comments
 * included (item 8), so a line that merely starts like a comment cannot hide a use of them.
 *
 *  1. One import of `shadowRedraftStepSupport` from "@/capabilities/redraft-step-support-shadow".
 *     The rule module itself ("@/capabilities/redraft-step-support") is not imported by the route.
 *  2. `let redraftSupportText = null as string | null;` once, above the `await runSemanticRedraft({` line.
 *     (Written with `as`, not with a type annotation: an annotated `let` that is only assigned inside a
 *     callback is narrowed to `never` under the entry guard, and the adapter call then goes unchecked.)
 *  3. In the `supported:` callback, and nowhere else: `redraftSupportText = text;` once, then the
 *     enforced check exactly as it stands today:
 *       citationSupportGaps(text, chunks, message, [nb?.displayName, nb?.manufacturer, nb?.model].filter(Boolean).join(" "), contextQuestion).length === 0
 *  4. `redraftSupportText` is otherwise only read: in the entry guard `redraftSupportText !== null`
 *     and as the adapter's `answer: redraftSupportText`.
 *  5. ONE call `shadowRedraftStepSupport(`, after the #6062 block
 *     (`safetyOutcome.semantic_redraft_check_violation = …`) and before the `rec.stage("answer_gate", {`
 *     that follows it. Its result is bound to one variable, called V below; any name will do:
 *       const V = shadowRedraftStepSupport({ … });
 *     or, to keep a throwing adapter away from the turn:
 *       let V: ReturnType<typeof shadowRedraftStepSupport> = null;
 *       try { V = shadowRedraftStepSupport({ … }); } catch { … }
 *     Its one argument is exactly
 *       { answer: redraftSupportText, chunks, question: message, identity: <the identity expression of 3.> }
 *     (any property order, one line or several).
 *  6. V appears on no other line except these forms:
 *       if (V) {                                  if (V !== null) {            (the null guard)
 *       safetyOutcome.semantic_redraft_step_support_shadow = V.record;        (alone, or after `if (V) `)
 *       ...(V?.attrs ?? {}),     ...(V ? V.attrs : {}),     ...V?.attrs,       (span attributes, optional)
 *       setSpanAttrs(V.attrs, finalAnswerGateSpan);                           (alone, or after `if (V) `)
 *  7. The packet field name appears once (the write above); the route never names a verdict
 *     (`would_serve`, `would_stop`).
 *  8. In the RAW file, comments included: `redraftSupportText`, the result variable V, the packet field
 *     name and `shadowRedraftStepSupport(` appear on exactly the code lines accepted above and nowhere
 *     else, and `would_serve` / `would_stop` appear nowhere. So NO COMMENT in the route may spell any
 *     of those names: describe them in words.
 *  9. The compose defaults, read from the repository root: the production file forwards
 *       NOTEBOOK_REDRAFT_STEP_SUPPORT=${NOTEBOOK_REDRAFT_STEP_SUPPORT:-off}
 *     and the staging file `…:-shadow`, each on exactly one line, inside the `mira-hub` service's
 *     `environment:` list.
 *
 * Run: npx vitest run src/capabilities/__tests__/redraft-step-support-shadow.route-invariant.test.ts
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROUTE = join(process.cwd(), "src/app/api/equipment-notebooks/[id]/chat/route.ts");
/** The file exactly as it is on disk, comments included. */
const raw = readFileSync(ROUTE, "utf8");
const rawLines = raw.split("\n");
// Comment-only lines are blanked, not removed, so a line number below is the file's own.
// A trailing ` // …` is cut (whitespace on both sides of the slashes, so "https://…" is left alone).
const lines = rawLines.map((l) => (/^\s*(?:\/\/|\/\*|\*)/.test(l) ? "" : l.replace(/\s+\/\/\s.*$/, "")));
const src = lines.join("\n");

const linesOf = (re: RegExp) => lines.map((l, i) => (re.test(l) ? i + 1 : 0)).filter((n) => n > 0);
/** Line numbers of the RAW file (comments included) that hold `needle` as text. */
const rawLinesWith = (needle: string) => rawLines.map((l, i) => (l.includes(needle) ? i + 1 : 0)).filter((n) => n > 0);
/** How many times `needle` appears in the RAW file (comments included). */
const rawCount = (needle: string) => raw.split(needle).length - 1;
const count = (needle: string) => src.split(needle).length - 1;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const ADAPTER = "shadowRedraftStepSupport";
const FIELD = "semantic_redraft_step_support_shadow";
const TEXT = "redraftSupportText";
const IDENTITY = '[nb?.displayName, nb?.manufacturer, nb?.model].filter(Boolean).join(" ")';
// #6030 passes the model's context question (the same one the prompt and the other validators use).
const ENFORCED = `citationSupportGaps(text, chunks, message, ${IDENTITY}, contextQuestion).length === 0`;
const ENTRY_GUARD = `if (safetyOutcome && ${TEXT} !== null)`;
const DECLARATION = `let ${TEXT} = null as string | null;`;
const FLAG = "NOTEBOOK_REDRAFT_STEP_SUPPORT";

// Anchors that exist in the route today.
const redraftCall = linesOf(/await runSemanticRedraft\(\{/);
const block6062 = linesOf(/safetyOutcome\.semantic_redraft_check_violation = redraftCheck\.violation;/);
const stages = linesOf(/rec\.stage\("answer_gate", \{/);
const adapterCalls = linesOf(new RegExp(`\\b${ADAPTER}\\(`));

/** The `supported:` callback: from its key to the next key of the same object. */
function supportedWindow(): string {
  const start = src.indexOf("supported: (text) =>");
  const end = start < 0 ? -1 : src.indexOf("judge: async (text) =>", start);
  return start < 0 || end < 0 ? "" : src.slice(start, end);
}

/** The variable the adapter's result is bound to, or null when there is no such binding. */
function resultVariable(): string | null {
  const bound =
    src.match(new RegExp(`\\b(?:const|let)\\s+([A-Za-z_$][\\w$]*)\\s*(?::[^=;]+)?=\\s*${ADAPTER}\\(`)) ??
    src.match(new RegExp(`(?:^|[\\s;{(])([A-Za-z_$][\\w$]*)\\s*=\\s*${ADAPTER}\\(`, "m"));
  return bound ? bound[1] : null;
}

/** Every line that names the result variable: [line number, trimmed text]. */
function resultLines(v: string): [number, string][] {
  const word = new RegExp(`(?<![\\w$.])${esc(v)}(?![\\w$])`);
  return lines.map((l, i) => [i + 1, l.trim()] as [number, string]).filter(([, l]) => word.test(l));
}

describe("anchors (these hold in the route today)", () => {
  // MUTATION (red): remove or duplicate the #6062 line `safetyOutcome.semantic_redraft_check_violation = …`, or the
  // `await runSemanticRedraft({` line: every position pinned below is measured from these.
  it("one `await runSemanticRedraft({` line, one #6062 block, and an answer_gate stage after it", () => {
    expect(redraftCall).toHaveLength(1);
    expect(block6062).toHaveLength(1);
    expect(block6062[0]).toBeGreaterThan(redraftCall[0]);
    // The first answer_gate stage after the #6062 block is the one that records this turn's safety_outcome.
    const stage = stages.find((s) => s > block6062[0]) ?? 0;
    expect(stage).toBeGreaterThan(block6062[0]);
    expect(stage - block6062[0]).toBeLessThan(40);
    expect(lines.slice(stage - 1, stage + 30).some((l) => /^\s*safety_outcome: safetyOutcome,$/.test(l))).toBe(true);
  });

  // MUTATION (red): change the enforced check's arguments or its `=== 0`, or make its result depend on anything
  // else (e.g. `&& stepSupportGaps(...).length === 0`, or a second statement in the callback).
  it("the `supported:` callback holds the enforced check byte for byte, once, and nothing but the one capture beside it", () => {
    const window = supportedWindow();
    expect(window).not.toBe("");
    expect(count(ENFORCED)).toBe(1);
    expect(count("citationSupportGaps(")).toBe(1);
    expect(window).toContain(ENFORCED);
    // What is left of the callback once the enforced check and (at most one) capture are taken out: punctuation only.
    const rest = window
      .replace("supported: (text) =>", "")
      .replace(ENFORCED, "")
      .replace(`${TEXT} = text`, "")
      .replace(/\breturn\b/g, "")
      .replace(/[\s{}();,]/g, "");
    expect(rest).toBe("");
  });
});

describe("the record-only step-support check cannot reach the answer", () => {
  // MUTATION (red): import `stepSupportGaps` into the route and call the rule there; or drop the adapter import.
  it("the route imports the adapter once, and never the rule itself", () => {
    expect(linesOf(new RegExp(`^import \\{[^}]*\\b${ADAPTER}\\b[^}]*\\} from "@/capabilities/redraft-step-support-shadow";$`))).toHaveLength(1);
    expect(count('redraft-step-support-shadow"')).toBe(1);
    expect(count('redraft-step-support"')).toBe(0);
    expect(src).not.toMatch(/\bstepSupportGaps\b/);
  });

  // MUTATION (red): call the adapter a second time (e.g. inside the `supported:` callback), or move the call above
  // `runSemanticRedraft(`, or move it below the `rec.stage("answer_gate", …)` that carries `safety_outcome`.
  it("the adapter is called exactly once: after the redraft ran, after the #6062 block, before the answer_gate stage", () => {
    expect(adapterCalls).toHaveLength(1);
    expect(redraftCall).toHaveLength(1);
    expect(block6062).toHaveLength(1);
    const call = adapterCalls[0];
    const stage = stages.find((s) => s > block6062[0]) ?? 0;
    expect(call).toBeGreaterThan(redraftCall[0]);
    expect(call).toBeGreaterThan(block6062[0]);
    expect(call).toBeLessThan(stage);
  });

  // MUTATION (red): hand the adapter anything but this turn's own values (`identity: ""`, `question: Q`, draft 1's
  // `answerText`, another chunk list), or an extra property.
  it("the adapter is handed the captured redraft, this turn's chunks, the technician's message and the notebook identity, nothing else", () => {
    expect(adapterCalls).toHaveLength(1);
    const start = src.indexOf(`${ADAPTER}({`);
    const end = src.indexOf("})", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const args = src.slice(start + ADAPTER.length + 2, end);
    // The identity is the same expression the enforced check uses; it holds commas, so it is taken out first.
    expect(args.split(`identity: ${IDENTITY}`)).toHaveLength(2);
    const rest = args
      .replace(`identity: ${IDENTITY}`, "identity")
      .split(",")
      .map((p) => p.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .sort();
    expect(rest).toEqual([`answer: ${TEXT}`, "chunks", "identity", "question: message"]);
  });

  // MUTATION (red): assign `redraftSupportText` in the `screen:` or `generate:` callback, or a second time anywhere
  // (e.g. `redraftSupportText = redraft.text` after the redraft returned), or declare it below the redraft call.
  it("`redraftSupportText` is declared once above the redraft call and assigned exactly once, inside the `supported:` callback", () => {
    // Declared with `as`, so the variable keeps the type `string | null` under the entry guard (header, item 2).
    const declared = linesOf(new RegExp(`^\\s*${esc(DECLARATION)}$`));
    expect(declared).toHaveLength(1);
    expect(count(`let ${TEXT}`)).toBe(1);
    expect(redraftCall).toHaveLength(1);
    expect(declared[0]).toBeLessThan(redraftCall[0]);
    // Every assignment form: `=`, `+=`, `??=`, `||=`, `&&=`. Two in the file: the declaration's own
    // `= null as string | null` and the one capture.
    const assigned = [...src.matchAll(new RegExp(`\\b${TEXT}\\s*(?:\\?\\?|\\|\\||&&|[-+*/%])?=(?!=)`, "g"))].map((m) => lines[src.slice(0, m.index).split("\n").length - 1].trim());
    expect(assigned).toEqual([DECLARATION, `${TEXT} = text;`]);
    const window = supportedWindow();
    expect(count(`${TEXT} = text;`)).toBe(1);
    expect(window).toContain(`${TEXT} = text;`);
    // The capture comes before the enforced check, so a check that throws is still recorded as reached.
    expect(window.indexOf(`${TEXT} = text;`)).toBeLessThan(window.indexOf(ENFORCED));
  });

  // MUTATION (red): use the captured text for anything else (`answerText = redraftSupportText`, a log line, a frame).
  it("`redraftSupportText` is read only by the entry guard and as the adapter's `answer`", () => {
    const named = lines.map((l) => l.trim()).filter((l) => new RegExp(`\\b${TEXT}\\b`).test(l));
    const allowed = [DECLARATION, `${TEXT} = text;`, `${TEXT} !== null`, `answer: ${TEXT}`];
    expect(named.filter((l) => !allowed.some((a) => l.includes(a)))).toEqual([]);
    // Not vacuous: the declaration, the capture, the guard and the argument are all there.
    for (const a of allowed) expect(count(a)).toBe(1);
    expect(count(TEXT)).toBe(allowed.length);
    expect(count(ENTRY_GUARD)).toBe(1);
  });

  // MUTATION (red): add any line that names the result, e.g. `if (V?.record.verdict === "would_stop") …`,
  // `const blocked = V.record.reasons.length > 0;`, `return V`, or pass `V` to another function.
  it("the adapter's result is named only where it is bound, null-guarded, attached to the packet, or spread into the span attributes", () => {
    const v = resultVariable();
    expect(v, "the adapter's result is bound to a variable").not.toBeNull();
    const V = esc(v as string);
    const guard = `if \\(${V}(?: !== null| != null)?\\) `;
    const forms: [string, RegExp][] = [
      ["binding", new RegExp(`^(?:${esc(ENTRY_GUARD)} )?(?:(?:const|let) )?${V}(?:: [^=;]+)? = ${ADAPTER}\\(`)],
      ["null declaration", new RegExp(`^let ${V}: [^=;]+ = null;$`)],
      ["null guard", new RegExp(`^${guard}\\{$`)],
      ["attach", new RegExp(`^(?:${guard})?safetyOutcome\\.${FIELD} = ${V}\\.record;$`)],
      ["span spread", new RegExp(`^\\.\\.\\.(?:\\(${V}\\?\\.attrs \\?\\? \\{\\}\\)|\\(${V} \\? ${V}\\.attrs : \\{\\}\\)|${V}\\?\\.attrs),$`)],
      ["span call", new RegExp(`^(?:${guard})?setSpanAttrs\\(${V}\\.attrs, finalAnswerGateSpan\\);$`)],
    ];
    const used = resultLines(v as string);
    const kinds = used.map(([n, l]) => [n, l, forms.find(([, re]) => re.test(l))?.[0] ?? "NOT AN ACCEPTED FORM"] as const);
    expect(kinds.filter(([, , k]) => k === "NOT AN ACCEPTED FORM")).toEqual([]);
    // Bound once, attached once.
    expect(kinds.filter(([, , k]) => k === "binding")).toHaveLength(1);
    expect(kinds.filter(([, , k]) => k === "attach")).toHaveLength(1);
    // The binding line reads nothing of the result itself (its arguments are the route's own values).
    const binding = kinds.find(([, , k]) => k === "binding")?.[1] ?? "";
    expect((binding.match(new RegExp(`(?<![\\w$.])${V}(?![\\w$])`, "g")) ?? []).length).toBe(1);
  });

  // MUTATION (red): the brief's own wording: put the result on a line with a branch, a ternary, `&&`, `||` or
  // a `return` (other than the null guard), e.g. `return V && V.record.verdict === "would_serve";`.
  it("no line that names the result carries `if (`, `?`, `&&`, `||`, `return` or `switch`, the documented null guard aside", () => {
    const v = resultVariable();
    expect(v, "the adapter's result is bound to a variable").not.toBeNull();
    const V = esc(v as string);
    const documented = [
      new RegExp(`if \\(${V}(?: !== null| != null)?\\) ?\\{?`, "g"),
      new RegExp(`\\(${V}\\?\\.attrs \\?\\? \\{\\}\\)`, "g"),
      new RegExp(`\\(${V} \\? ${V}\\.attrs : \\{\\}\\)`, "g"),
      new RegExp(`${V}\\?\\.attrs`, "g"),
    ];
    const offending = resultLines(v as string).filter(([, l]) => {
      // The route's own entry guard and identity expression (which carry `&&` and `?.`) are not the result's.
      let rest = l.replace(ENTRY_GUARD, "").replace(IDENTITY, "");
      for (const d of documented) rest = rest.replace(d, "");
      return /if \(|\?|&&|\|\||\breturn\b|\bswitch\b/.test(rest);
    });
    expect(offending).toEqual([]);
    expect(resultLines(v as string).length).toBeGreaterThanOrEqual(2);
  });

  // MUTATION (red): read the record back off the packet (`safetyOutcome.semantic_redraft_step_support_shadow?.verdict`),
  // or compare a verdict by name anywhere in the route.
  it("the packet field is written once and never read; the route names no verdict", () => {
    expect(count(FIELD)).toBe(1);
    expect(linesOf(new RegExp(`safetyOutcome\\.${FIELD} = [A-Za-z_$][\\w$]*\\.record;$`))).toHaveLength(1);
    expect(src).not.toMatch(/would_serve|would_stop/);
    // The attach sits between the call and the stage that records safety_outcome.
    expect(adapterCalls).toHaveLength(1);
    const attach = linesOf(new RegExp(`safetyOutcome\\.${FIELD} = `))[0];
    const stage = stages.find((s) => s > block6062[0]) ?? 0;
    expect(attach).toBeGreaterThanOrEqual(adapterCalls[0]);
    expect(attach).toBeLessThan(stage);
  });
});

describe("the names this check owns, read in the RAW file (comments included)", () => {
  // Every shape check above reads the code with comments blanked. A line that only STARTS like a comment
  // (`/* #6047 */ if (V?.record.verdict === "error") …`, a line that begins with `*`) or a use after a
  // ` // ` inside a string is blanked or cut too, and was invisible to all of them. So: no line that spells
  // one of these names may be a line the blanking touched. What the shape checks read is then all there is.
  /** The raw lines that hold `needle` and that the comment blanking changed (blanked whole, or cut). */
  const touched = (needle: string) => rawLinesWith(needle).filter((n) => rawLines[n - 1] !== lines[n - 1]).map((n) => `${n}: ${rawLines[n - 1].trim()}`);

  // MUTATION (red): add, after the attach line, a use of the result that starts like a comment:
  //   /* #6047 */ if (stepSupportShadow?.record.verdict === "error") answerText = SAFETY_STOP;
  //   /* #6047 */ if (stepSupportShadow?.record.reasons.includes("value")) answerText = SAFETY_STOP;
  // or one on a line that begins with `*`, or one after "see // docs" inside a string.
  it("the result variable is spelled on no comment line and after no ` // `: every use is a line the shape checks read", () => {
    const v = resultVariable();
    expect(v, "the adapter's result is bound to a variable").not.toBeNull();
    expect(touched(v as string)).toEqual([]);
    // Not vacuous: the raw lines that spell it are the lines the shape checks classified (bound, guarded, attached, spread).
    const word = new RegExp(`(?<![\\w$])${esc(v as string)}(?![\\w$])`);
    const rawNamed = rawLines.map((l, i) => (word.test(l) ? i + 1 : 0)).filter((n) => n > 0);
    expect(rawNamed).toEqual(resultLines(v as string).map(([n]) => n));
    expect(rawNamed.length).toBeGreaterThanOrEqual(2);
  });

  // MUTATION (red): `/* #6047 */ answerText = redraftSupportText;`, or the same after a ` // ` inside a string.
  it("`redraftSupportText` is spelled exactly four times in the raw file: the declaration, the capture, the guard, the argument", () => {
    expect(touched(TEXT)).toEqual([]);
    expect(rawCount(TEXT)).toBe(4);
    expect(rawCount(TEXT)).toBe(count(TEXT));
  });

  // MUTATION (red): a second adapter call, or a read of the packet field, on a line that starts like a comment:
  //   /* #6047 */ const again = shadowRedraftStepSupport({ … });
  //   /* #6047 */ if (safetyOutcome.semantic_redraft_step_support_shadow?.reasons.length) answerText = SAFETY_STOP;
  it("the adapter is called once and the packet field is spelled once in the raw file", () => {
    expect(touched(ADAPTER)).toEqual([]);
    expect(rawCount(`${ADAPTER}(`)).toBe(1);
    expect(touched(FIELD)).toEqual([]);
    expect(rawCount(FIELD)).toBe(1);
  });

  // MUTATION (red): name a verdict anywhere in the file, a comment included:
  //   /* #6047 */ if (stepSupportShadow?.record.verdict === "would_stop") answerText = SAFETY_STOP;
  it("the raw file names no verdict (`would_serve`, `would_stop`), comments included", () => {
    expect(rawLines.map((l, i) => (/would_serve|would_stop/.test(l) ? `${i + 1}: ${l.trim()}` : "")).filter(Boolean)).toEqual([]);
  });

  it("control: the blanking does touch comment lines of this route (the check above is not vacuous)", () => {
    const changed = rawLines.filter((l, i) => l !== lines[i]).length;
    expect(changed).toBeGreaterThan(100);
    // A line that starts like a comment and carries code IS blanked: that is the hole the raw checks close.
    expect(/^\s*(?:\/\/|\/\*|\*)/.test('          /* #6047 */ if (x?.record.verdict === "error") y = z;')).toBe(true);
  });
});

describe("the compose defaults: production forwards `off`, staging forwards `shadow` (#6047 C7)", () => {
  // Why here: this file runs in the gated Hub Unit Tests job (ci.yml `mira-hub-unit`: a whole-repo
  // `actions/checkout`, then `bun run test` with working-directory mira-hub), so `..` is the repo root.
  // Known gap, which no test can close: that job runs the suite only when its paths filter (`hub`)
  // matches, and the filter does not list the two compose files. A pull request that changes ONLY a
  // compose file therefore does not run this pin; any pull request that also touches mira-hub does.
  const REPO_ROOT = join(process.cwd(), "..");

  type Entry = { n: number; line: string; section: string; service: string; top: string };
  /** Every non-comment line of a compose file that spells `needle` (the flag), with the keys it sits under. */
  function flagEntries(file: string, needle: string = FLAG): Entry[] {
    const ls = readFileSync(join(REPO_ROOT, file), "utf8").split("\n");
    const indent = (l: string) => l.length - l.trimStart().length;
    const live = (l: string) => l.trim() !== "" && !l.trimStart().startsWith("#");
    /** The nearest live line above `from` that is indented by at most `max` spaces. */
    const above = (from: number, max: number) => {
      for (let i = from - 1; i >= 0; i--) if (live(ls[i]) && indent(ls[i]) <= max) return ls[i];
      return "";
    };
    return ls
      .map((line, i) => ({ line, i }))
      .filter(({ line }) => live(line) && line.includes(needle))
      .map(({ line, i }) => ({ n: i + 1, line, section: above(i, 4), service: above(i, 2), top: above(i, 0) }));
  }
  const forwarded = (fallback: string) => `      - ${FLAG}=\${${FLAG}:-${fallback}}`;

  // MUTATION (red): change the production fallback to `shadow` (`…:-shadow}`), hard-code `=shadow`, add a
  // second line for the flag (the later one wins), or move the line under another service.
  it("docker-compose.saas.yml (production): one line, `${…:-off}`, in the mira-hub service's environment list", () => {
    const entries = flagEntries("docker-compose.saas.yml");
    expect(entries.map((e) => e.line)).toEqual([forwarded("off")]);
    expect(entries[0]).toMatchObject({ section: "    environment:", service: "  mira-hub:", top: "services:" });
  });

  // MUTATION (red): change the staging fallback to `off` (the rule is then recorded nowhere), or move the line.
  it("docker-compose.staging-vps.yml (staging): one line, `${…:-shadow}`, in the mira-hub service's environment list", () => {
    const entries = flagEntries("docker-compose.staging-vps.yml");
    expect(entries.map((e) => e.line)).toEqual([forwarded("shadow")]);
    expect(entries[0]).toMatchObject({ section: "    environment:", service: "  mira-hub:", top: "services:" });
  });

  it("control: the two pinned lines are these, and the walk up the keys can tell one service from another", () => {
    expect(forwarded("off")).toBe("      - NOTEBOOK_REDRAFT_STEP_SUPPORT=${NOTEBOOK_REDRAFT_STEP_SUPPORT:-off}");
    expect(forwarded("shadow")).toBe("      - NOTEBOOK_REDRAFT_STEP_SUPPORT=${NOTEBOOK_REDRAFT_STEP_SUPPORT:-shadow}");
    // A line of another service's environment list is reported under THAT service, not under mira-hub.
    const web = flagEntries("docker-compose.saas.yml", "- PLG_DAILY_FREE_QUERIES=");
    expect(web).toHaveLength(1);
    expect(web[0]).toMatchObject({ section: "    environment:", service: "  mira-web:", top: "services:" });
    // And a neighbour in the hub's own list is reported under mira-hub.
    const hub = flagEntries("docker-compose.saas.yml", "- NOTEBOOK_SEMANTIC_CHECK=");
    expect(hub).toHaveLength(1);
    expect(hub[0]).toMatchObject({ section: "    environment:", service: "  mira-hub:", top: "services:" });
  });
});
