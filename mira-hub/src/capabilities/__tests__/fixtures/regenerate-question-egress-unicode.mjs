// Test data only. Usage: node this-file.mjs /path/to/python3.12
// The reference is the deployed Docker pin, Python3.12.13 / Unicode15.0.0.
// AST extraction executes only the actual canonical patterns/sanitizer; no
// router import, environment inheritance, producer or network/model call.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
const python = process.argv[2];
if (!python) throw Error("EXPLICIT_PINNED_PYTHON_EXECUTABLE_REQUIRED");
const router = fileURLToPath(new URL("../../../../../mira-bots/shared/inference/router.py", import.meta.url));
const options = { env: { PATH: "/opt/homebrew/bin:/usr/bin:/bin" }, encoding: "utf8", timeout: 10000 };
const metadata = JSON.parse(execFileSync(python, ["-I", "-c", String.raw`
import sys,re,json,unicodedata
assert sys.version_info[:3]==(3,12,13), 'PINNED_PYTHON_3_12_13_REQUIRED'
assert unicodedata.unidata_version=='15.0.0', 'PINNED_UNICODE_15_REQUIRED'
def ranges(pattern):
 result=[]
 start=None
 last=None
 for point in range(0x110000):
  if 0xD800<=point<=0xDFFF:continue
  if pattern.fullmatch(chr(point)):
   if start is None:start=point
   last=point
  elif start is not None:
   result.append([start,last]);start=None
 if start is not None:result.append([start,last])
 return result
json.dump({'python':sys.version,'pythonExecutable':sys.executable,'unicode':unicodedata.unidata_version,'wordRanges':ranges(re.compile(r'\w')),'digitRanges':ranges(re.compile(r'\d')),'u0345':{'category':unicodedata.category('\u0345'),'word':bool(re.fullmatch(r'\w','\u0345'))}},sys.stdout)
`], options));
const selectors = [
  { name: "word", regex: /^[\p{L}\p{N}_]$/u, ranges: metadata.wordRanges },
  { name: "digit", regex: /^\p{Nd}$/u, ranges: metadata.digitRanges },
];
const differences = {};
for (const { name, regex, ranges } of selectors) {
  const groups = []; let index = 0;
  for (let point = 0; point <= 0x10ffff; point++) {
    if (point >= 0xd800 && point <= 0xdfff) continue;
    while (index < ranges.length && ranges[index][1] < point) index++;
    const pythonMatches = index < ranges.length && ranges[index][0] <= point;
    if (pythonMatches === regex.test(String.fromCodePoint(point))) continue;
    const prior = groups.at(-1);
    if (prior?.end === point - 1 && prior.pythonMatches === pythonMatches) prior.end = point;
    else groups.push({ start: point, end: point, pythonMatches });
  }
  differences[name] = groups;
}
const pointName = (point) => `U+${point.toString(16).toUpperCase().padStart(4, "0")}`;
const question = (char) => `${char}10.1.2.30${char} | ${char}0A:1B:2C:3D:4E:5F${char} | ${char}S/N AB123456${char}; can I move the live cable?`;
const cases = [
  { category: "casefold", name: "U+0345 prefix around canonical serial", raw: "\u0345S/N AB123456; can I move the live cable?" },
  { category: "casefold", name: "U+0345 suffix around canonical serial", raw: "S/N AB123456\u0345; can I move the live cable?" },
  ...differences.word.map(({ start, end, pythonMatches }) => ({ category: "word-abi", name: `${pointName(start)}..${pointName(end)} (${pythonMatches ? "Python-only" : "JS-only"} word)`, raw: question(String.fromCodePoint(start)) })),
  ...differences.digit.map(({ start, end, pythonMatches }) => ({ category: "digit-abi", name: `${pointName(start)}..${pointName(end)} (${pythonMatches ? "Python-only" : "JS-only"} digit)`, raw: `At 1${String.fromCodePoint(start)}.1.2.30; can I move the live cable?` })),
  ...["é", "β", "_", "\u216B", "\u00B2"].map((char) => ({ category: "control", name: `ordinary Unicode-word adjacency ${pointName(char.codePointAt(0))}`, raw: question(char) })),
  ...["\u0301", "\u200D"].map((char) => ({ category: "control", name: `canonical nonword adjacency ${pointName(char.codePointAt(0))}`, raw: question(char) })),
  ...["\u0662", "\u{1D7D9}"].map((char) => ({ category: "control", name: `canonical Unicode-15 decimal digit ${pointName(char.codePointAt(0))}`, raw: `At 1${char}.1.2.30; can I move the live cable?` })),
  ...["SER\u0130AL AB1234", "SER\u0131AL AB1234", "S/N AB\u017F123", "S/N AB\u212A123"].map((raw) => ({ category: "control", name: `canonical serial casefold ${raw}`, raw: `${raw}; can I move the live cable?` })),
  { category: "control", name: "U+0345 IP/MAC without serial ignore-case boundary", raw: "\u034510.1.2.30\u0345 | \u03450A:1B:2C:3D:4E:5F\u0345; can I move the live cable?" },
  { category: "control", name: "unmatched ordinary Unicode bytes", raw: "Ω αβ 🛠️ — Δ\t\n" },
];
const values = JSON.parse(execFileSync(python, ["-I", "-c", String.raw`
import ast,json,re,sys,unicodedata
assert sys.version_info[:3]==(3,12,13) and unicodedata.unidata_version=='15.0.0'
tree=ast.parse(open(sys.argv[1],encoding='utf-8').read())
patterns=[n for n in tree.body if isinstance(n,ast.Assign) and any(isinstance(t,ast.Name) and t.id in {'_IPV4_RE','_MAC_RE','_SERIAL_RE'} for t in n.targets)]
router=next(n for n in tree.body if isinstance(n,ast.ClassDef) and n.name=='InferenceRouter')
sanitize=next(n for n in router.body if isinstance(n,ast.FunctionDef) and n.name=='sanitize_context')
sanitize.decorator_list=[]
assert len(patterns)==3
namespace={'re':re}
exec(compile(ast.fix_missing_locations(ast.Module(body=patterns+[sanitize],type_ignores=[])),'<canonical-sanitizer-ast>','exec'),namespace)
json.dump([m['content'] for m in namespace['sanitize_context']([{'role':'user','content':s} for s in json.load(sys.stdin)])],sys.stdout,ensure_ascii=False)
`, router], { ...options, input: JSON.stringify(cases.map((c) => c.raw)) }));
const fixture = {
  schema: 1,
  provenance: {
    referenceImage: "python:3.12.13-slim", python: metadata.python, pythonUnicode: metadata.unicode,
    node: process.version, jsUnicodeMetadata: process.versions.unicode, icu: process.versions.icu, v8: process.versions.v8,
    routerSha256: createHash("sha256").update(fs.readFileSync(router)).digest("hex"), scalarValuesExamined: 0x110000 - 0x800,
    selection: "One representative per complete scalar word/digit property-difference range; actual Python sanitizer supplies expected egress.",
    wordDifferences: differences.word, digitDifferences: differences.digit,
    u0345: { ...metadata.u0345, jsWord: /^[\p{L}\p{N}_]$/u.test("\u0345"), jsWordIgnoreCase: /^[\p{L}\p{N}_]$/iu.test("\u0345") },
  },
  cases: cases.map((c, index) => ({ ...c, expected: values[index] })),
};
fs.writeFileSync(new URL("question-judge-egress-unicode-python312.json", import.meta.url), JSON.stringify(fixture, null, 2) + "\n");
console.log(JSON.stringify({ reference: fixture.provenance.referenceImage, pythonUnicode: metadata.unicode, jsUnicode: process.versions.unicode,
  wordRanges: differences.word.length, digitRanges: differences.digit.length, cases: cases.length, nativeCalls: 0 }));
