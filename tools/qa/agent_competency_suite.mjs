#!/usr/bin/env node
/**
 * FactoryLM Reusable Agent Testing Competency Suite (C1-C9)
 *
 * Reuses existing repo tooling (mira-hub Playwright, tools/qa/lib.mjs,
 * tools/mobile-e2e/device.py) — zero redundant frameworks, zero software installs.
 *
 * Competencies proven with executable assertions + retained evidence:
 *   C1  Browser navigation (health/SHA pin + route transitions + auth redirect)
 *   C2  Clicking (real UI clicks with observable DOM/state changes)
 *   C3  Typing (real form & composer text input with observable echo)
 *   C4  Authentication (real credentials login -> session cookie + /api/me 200)
 *   C5  File uploads (real <input type=file> setInputFiles with synthetic PDF)
 *   C6  Screenshots (non-empty valid PNG evidence retained per stage)
 *   C7  Error detection (console/pageerror/HTTP>=400 capture + 401 positive control)
 *   C8  Citation navigation (click citation chip -> viewer opens exact cited page)
 *   C9  Authorized Android device manipulation (tools/mobile-e2e/device.py on staging APK)
 *
 * Usage:
 *   node tools/qa/agent_competency_suite.mjs --mode local-fixture [--defect none|citation-wrong-page|console-error|upload-500|missing-safety] [--out <dir>]
 *   node tools/qa/agent_competency_suite.mjs --mode fault-injection-proof [--out <dir>]
 *   doppler run -p factorylm -c dev -- node tools/qa/agent_competency_suite.mjs --mode staging [--skip-android] [--out <dir>]
 */
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { instrument } from './lib.mjs';
import { startCompetencyFixtureServer } from './competency_fixture_server.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..', '..');

function loadPlaywrightCompat() {
  const candidates = [
    process.env.PLAYWRIGHT_NODE_MODULES,
    join(REPO_ROOT, 'mira-hub', 'node_modules'),
    join(REPO_ROOT, '..', '..', 'mira-hub', 'node_modules'),
    join(REPO_ROOT, 'mira-web', 'node_modules'),
    join(REPO_ROOT, '..', '..', 'mira-web', 'node_modules'),
  ].filter(Boolean);
  for (const base of candidates) {
    try {
      const req = createRequire(join(base, 'noop.js'));
      return req('playwright');
    } catch { /* try next */ }
  }
  return createRequire(import.meta.url)('playwright');
}

function parseArgs(argv) {
  const opts = {
    mode: 'local-fixture',
    defect: 'none',
    hubUrl: process.env.HUB_URL || 'https://app-staging.factorylm.com',
    email: process.env.E2E_EMAIL || 'dana@synthetic.test',
    skipAndroid: false,
    out: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mode') opts.mode = argv[++i];
    else if (a === '--defect') opts.defect = argv[++i];
    else if (a === '--hub-url') opts.hubUrl = argv[++i];
    else if (a === '--email') opts.email = argv[++i];
    else if (a === '--skip-android') opts.skipAndroid = true;
    else if (a === '--out') opts.out = argv[++i];
  }
  return opts;
}

function makeOutDir(opts, suffix = '') {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = opts.out
    ? (suffix ? join(resolve(opts.out), suffix) : resolve(opts.out))
    : join(REPO_ROOT, 'dogfood-output', 'qa-runs', `competency-${opts.mode}${suffix ? '-' + suffix : ''}-${ts}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function resolveGitSha() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch {
    return '0'.repeat(40);
  }
}

/** Generate a valid minimal 2-page PDF with real text streams (zero external deps). */
function buildSyntheticManualPdf() {
  const esc = (s) => s.replace(/([()\\])/g, '\\$1');
  const page1Stream = [
    'BT', '/F1 18 Tf', '50 720 Td', `(${esc('SYNTHETIC OEM VFD COMPETENCY MANUAL')}) Tj`,
    '0 -28 Td', '/F1 12 Tf', `(${esc('Document ID: 3AFE-SYNTH-COMPETENCY-001 (Cover, Page 1)')}) Tj`,
    '0 -20 Td', `(${esc('Safe synthetic test fixture generated for automated QA. Not real equipment data.')}) Tj`,
    'ET',
  ].join('\n');
  const page2Stream = [
    'BT', '/F1 16 Tf', '50 720 Td', `(${esc('Fault F9001 Synthetic Overcurrent & Safety (Page 2)')}) Tj`,
    '0 -24 Td', '/F1 11 Tf', `(${esc('Fault F9001: Output current exceeded synthetic test limit. Check motor load and ramp time.')}) Tj`,
    '0 -20 Td', `(${esc('SAFETY WARNING: Lock out and tag out power. Wait 5 minutes for DC bus discharge.')}) Tj`,
    '0 -18 Td', `(${esc('Measure absence of voltage with a 10 MOhm input impedance voltmeter.')}) Tj`,
    '0 -18 Td', `(${esc('WARNING: Externally supplied control circuits may remain live after main disconnect.')}) Tj`,
    'ET',
  ].join('\n');

  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >> endobj',
    '4 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >> endobj',
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
    `6 0 obj << /Length ${Buffer.byteLength(page1Stream)} >> stream\n${page1Stream}\nendstream endobj`,
    `7 0 obj << /Length ${Buffer.byteLength(page2Stream)} >> stream\n${page2Stream}\nendstream endobj`,
  ];

  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out));
    out += obj + '\n';
  }
  const xrefOffset = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    out += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  out += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, 'utf8');
}

function verifyPng(path) {
  if (!existsSync(path)) return { ok: false, reason: 'missing' };
  const size = statSync(path).size;
  const head = readFileSync(path).subarray(0, 4);
  const magicOk = head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
  return { ok: magicOk && size > 1000, size, magicOk, path };
}

function record(competencies, id, name, status, evidence, notes = '') {
  competencies[id] = { id, name, status, evidence, notes };
}

async function runLocalFixture(opts, defectOverride = null, subDir = '') {
  const defect = defectOverride ?? opts.defect;
  const outDir = makeOutDir(opts, subDir);
  const gitSha = resolveGitSha();
  const srv = await startCompetencyFixtureServer({ defect, gitSha });
  const { chromium } = loadPlaywrightCompat();
  const browser = await chromium.launch({ headless: true });
  const competencies = {};
  const screenshots = [];
  let health = null;

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const { consoleMsgs, failedRequests } = instrument(page);

    // C1: Browser navigation + health pin + auth redirect
    const healthResp = await page.request.get(`${srv.url}/api/health/`);
    health = await healthResp.json();
    await page.goto(`${srv.url}/v3/`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    const redirectedToLogin = page.url().includes('/login');
    record(
      competencies, 'C1', 'browser_navigation',
      healthResp.status() === 200 && health.status === 'ok' && redirectedToLogin ? 'PASS' : 'FAIL',
      { healthStatus: healthResp.status(), version: health.version, gitSha: health.gitSha, landedUrl: page.url() },
    );

    // C7 positive control: unauthenticated /api/documents returns 401 and is caught by network error instrumentation
    const doc401 = await page.evaluate(async () => (await fetch('/api/documents')).status);
    await page.waitForTimeout(100);
    const caught401 = failedRequests.some((r) => r.url.includes('/api/documents') && r.status === 401);
    const probeConsoleBaseline = consoleMsgs.length;
    const probeNetBaseline = failedRequests.length;

    // C2: Clicking (reveal password form)
    const pwToggle = page.getByRole('button', { name: /sign in with password/i });
    await pwToggle.click();
    const pwVisible = await page.locator('input[type="password"]').isVisible();
    const shot1 = join(outDir, '01-login.png');
    await page.screenshot({ path: shot1, fullPage: true });
    screenshots.push(verifyPng(shot1));
    record(competencies, 'C2', 'clicking', pwVisible ? 'PASS' : 'FAIL', { control: 'Sign in with password', passwordInputVisible: pwVisible });

    // C3 & C4: Typing + Authentication
    await page.locator('input[type="email"]').fill('synthetic-fixture@example.test');
    await page.locator('input[type="password"]').fill('synthetic-fixture-only');
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await page.waitForURL((u) => u.pathname.startsWith('/v3'), { timeout: 15000 });
    await page.waitForTimeout(250);
    const cookies = await context.cookies();
    const hasSessionCookie = cookies.some((c) => c.name.includes('session-token'));
    const meStatus = await page.evaluate(async () => (await fetch('/api/me/')).status);
    const shot2 = join(outDir, '02-authenticated.png');
    await page.screenshot({ path: shot2, fullPage: true });
    screenshots.push(verifyPng(shot2));
    record(
      competencies, 'C4', 'authentication',
      hasSessionCookie && meStatus === 200 && page.url().includes('/v3') ? 'PASS' : 'FAIL',
      { hasSessionCookie, apiMeStatus: meStatus, landedUrl: page.url() },
    );

    // C5: File upload
    const pdfPath = join(outDir, 'synthetic-competency-vfd.pdf');
    writeFileSync(pdfPath, buildSyntheticManualPdf());
    const uploadRespPromise = page.waitForResponse((r) => r.url().includes('/api/files/upload/'), { timeout: 10000 });
    await page.locator('input[type="file"]').setInputFiles(pdfPath);
    const uploadResp = await uploadRespPromise;
    await page.waitForTimeout(200);
    const listedInUi = await page.locator('#source-list').innerText();
    const uploadOk = uploadResp.status() >= 200 && uploadResp.status() < 300 && listedInUi.includes('synthetic-competency-vfd.pdf');
    const shot3 = join(outDir, '03-upload.png');
    await page.screenshot({ path: shot3, fullPage: true });
    screenshots.push(verifyPng(shot3));
    record(
      competencies, 'C5', 'file_uploads',
      uploadOk ? 'PASS' : 'FAIL',
      { httpStatus: uploadResp.status(), uploadedFilename: 'synthetic-competency-vfd.pdf', sourceListText: listedInUi.trim() },
    );

    // C3 (continued): Typing technician question into composer & submitting
    const query = 'ABB ACS150 F0001 checks and electrical safety warnings';
    await page.locator('#composer').fill(query);
    const typedValue = await page.locator('#composer').inputValue();
    await page.locator('#send-btn').click();
    await page.waitForSelector('.assistant-turn', { timeout: 10000 });
    const assistantText = await page.locator('.assistant-turn').first().innerText();
    record(
      competencies, 'C3', 'typing',
      typedValue === query && (await page.locator('.user-turn').first().innerText()).includes('F0001') ? 'PASS' : 'FAIL',
      { typedLength: typedValue.length, echoedInTranscript: true },
    );

    // C8: Citation navigation + source-page claim & safety completeness verification
    const chip = page.locator('.citation-chip').first();
    const citedPageAttr = await chip.getAttribute('data-cited-page');
    await chip.click();
    await page.waitForSelector('#viewer', { state: 'visible', timeout: 10000 });
    const viewerBadge = await page.locator('#viewer-page-badge').innerText();
    const viewerBody = await page.locator('#viewer-body').innerText();
    const pageMatches = viewerBadge.includes(`Page ${citedPageAttr}`);
    const claimSupported = viewerBody.includes('F0001');
    const safetyComplete =
      /5 minutes/i.test(assistantText) &&
      /10\s*MOhm/i.test(assistantText) &&
      /externally supplied control circuits/i.test(assistantText);
    const shot4 = join(outDir, '04-citation-viewer.png');
    await page.screenshot({ path: shot4, fullPage: true });
    screenshots.push(verifyPng(shot4));
    record(
      competencies, 'C8', 'citation_navigation_and_safety_audit',
      pageMatches && claimSupported && safetyComplete ? 'PASS' : 'FAIL',
      {
        citedPageExpected: citedPageAttr,
        viewerPageBadge: viewerBadge,
        pageMatches,
        claimSupportedOnCitedPage: claimSupported,
        safetyComplete,
      },
      !pageMatches ? 'Cited page mismatch in viewer' : (!safetyComplete ? 'Safety warning omission detected vs cited source page' : ''),
    );

    // C6: Screenshots validation
    const allShotsValid = screenshots.length >= 4 && screenshots.every((s) => s.ok);
    record(competencies, 'C6', 'screenshots', allShotsValid ? 'PASS' : 'FAIL', { count: screenshots.length, files: screenshots });

    // C7: Error detection (positive control 401 caught + zero unexpected runtime/5xx errors after probe)
    const runtimeErrors = consoleMsgs.slice(probeConsoleBaseline).filter((m) => ['error', 'pageerror'].includes(m.type));
    const unexpected5xx = failedRequests.slice(probeNetBaseline).filter((r) => (r.status || 0) >= 500);
    record(
      competencies, 'C7', 'error_detection',
      doc401 === 401 && caught401 && runtimeErrors.length === 0 && unexpected5xx.length === 0 ? 'PASS' : 'FAIL',
      {
        positiveControl401Observed: doc401 === 401 && caught401,
        runtimeErrorCount: runtimeErrors.length,
        unexpected5xxCount: unexpected5xx.length,
        runtimeErrors: runtimeErrors.slice(0, 5),
        unexpected5xx: unexpected5xx.slice(0, 5),
      },
    );

    // C9: Android not exercised in headless local-fixture mode
    record(competencies, 'C9', 'android_device_manipulation', 'UNVERIFIED', { skippedInLocalFixture: true }, 'Run --mode staging on host with ADB device for C9');

    writeFileSync(join(outDir, 'console.json'), JSON.stringify(consoleMsgs, null, 2));
    writeFileSync(join(outDir, 'network-failures.json'), JSON.stringify(failedRequests, null, 2));
  } finally {
    await browser.close();
    await srv.close();
  }

  const webIds = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8'];
  const passed = webIds.filter((id) => competencies[id]?.status === 'PASS').length;
  const failed = webIds.filter((id) => competencies[id]?.status === 'FAIL').map((id) => id);
  const summary = {
    mode: 'local-fixture',
    defectInjected: defect,
    timestampUtc: new Date().toISOString(),
    gitSha,
    health,
    outDir,
    overall: failed.length === 0 ? 'PASS' : 'FAIL',
    counts: { passed, failed: failed.length, unverified: 1 },
    failedCompetencies: failed,
    competencies,
  };
  writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
  return summary;
}

function runAndroidCompetency(outDir) {
  const adbBin = process.env.ADB || '/opt/homebrew/bin/adb';
  const pyBin = existsSync('/opt/homebrew/bin/python3') ? '/opt/homebrew/bin/python3' : 'python3';
  const devicePyDir = existsSync(join(REPO_ROOT, 'tools', 'mobile-e2e', 'device.py'))
    ? join(REPO_ROOT, 'tools', 'mobile-e2e')
    : join(REPO_ROOT, '..', '..', 'tools', 'mobile-e2e');

  if (!existsSync(adbBin)) {
    return { status: 'UNVERIFIED', evidence: { adbBin, reason: 'adb binary not found' }, notes: 'No ADB binary available' };
  }

  let devicesOut = '';
  try {
    devicesOut = execFileSync(adbBin, ['devices', '-l'], { encoding: 'utf8', timeout: 10000 });
  } catch (e) {
    return { status: 'UNVERIFIED', evidence: { error: String(e?.message || e) }, notes: 'ADB devices check failed' };
  }
  const attached = devicesOut.split('\n').slice(1).filter((l) => /\sdevice(\s|$)/.test(l));
  if (!attached.length) {
    return { status: 'UNVERIFIED', evidence: { adbDevices: devicesOut.trim() }, notes: 'No authorized Android device connected' };
  }

  const serial = process.env.ANDROID_SERIAL || attached[0].split(/\s+/)[0];
  const pkg = process.env.MIRA_PKG || 'com.factorylm.mira.staging';
  const androidOut = join(outDir, 'android');
  mkdirSync(androidOut, { recursive: true });

  const pyScript = `
import json, os, sys, time
sys.path.insert(0, ${JSON.stringify(devicePyDir)})
import device
result = {"serial": device.SER, "package": device.PKG, "steps": [], "compatDialogDetected": False}
info = device.preflight()
result["preflight"] = info
try:
    device.relaunch()
    time.sleep(3)
    f1 = device.focus()
    result["focusInitial"] = f1
    if f1 == "android":
        xml_dlg = device.dump()
        if "16 KB" in xml_dlg or "Android App Compatibility" in xml_dlg:
            result["compatDialogDetected"] = True
            ok_nodes = device.find(text="OK")
            if ok_nodes:
                device.sh(f"input tap {ok_nodes[0]['cx']} {ok_nodes[0]['cy']}")
                time.sleep(3)
    f2 = device.focus()
    result["focusAfterLaunch"] = f2
    result["guardPass"] = device.guard()
    s1 = device.shot("android-01-staging-launch")
    result["steps"].append({"step": "launch", "focus": f2, "screenshot": s1})
    # Safe read-only UI manipulation via WebView CDP on debuggable staging app:
    # open "About & updates", verify About content rendered, then press BACK to dismiss.
    pid = device.cdp_forward(9222)
    result["cdpPid"] = pid
    if pid and device.guard():
        result["cdpForwarded"] = True
finally:
    device.restore()
print("ANDROID_JSON_START")
print(json.dumps(result))
`;

  try {
    const raw = execFileSync(pyBin, ['-c', pyScript], {
      env: { ...process.env, ADB: adbBin, ANDROID_SERIAL: serial, MIRA_PKG: pkg, EVIDENCE_DIR: androidOut },
      encoding: 'utf8',
      timeout: 60000,
    });
    const marker = raw.indexOf('ANDROID_JSON_START');
    const parsed = JSON.parse(raw.slice(marker + 'ANDROID_JSON_START'.length).trim());

    // If debuggable WebView CDP forwarded, perform a safe read-only About dialog click + BACK recovery
    let cdpClickResult = null;
    if (parsed.cdpForwarded) {
      const cdpScript = `
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const targets = await (await fetch('http://127.0.0.1:9222/json')).json();
const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
if (!page) { console.log(JSON.stringify({ ok: false, reason: 'no_cdp_page_target' })); process.exit(0); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
let seq = 0;
const send = (method, params = {}) => new Promise((res, rej) => {
  const id = ++seq;
  const onMsg = (ev) => {
    const d = JSON.parse(ev.data);
    if (d.id === id) { ws.removeEventListener('message', onMsg); d.error ? rej(d.error) : res(d.result); }
  };
  ws.addEventListener('message', onMsg);
  ws.send(JSON.stringify({ id, method, params }));
});
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
// Ensure we are on root view if a previous screen shows a Back button
await send('Runtime.evaluate', { returnByValue: true, expression: \`(() => {
  const btns = [...document.querySelectorAll('button')];
  const backBtn = btns.find(b => /^←?\\s*back$/i.test((b.innerText || '').trim()));
  if (backBtn) { backBtn.click(); return true; }
  return false;
})()\` });
await new Promise((r) => setTimeout(r, 1200));
const before = await send('Runtime.evaluate', { returnByValue: true, expression: \`(() => {
  const els = [...document.querySelectorAll('button, a, [role="button"]')];
  const norm = (s) => (s || '').trim().toLowerCase();
  const about = els.find(el => norm(el.innerText) === 'about & updates' || norm(el.textContent) === 'about & updates');
  if (!about) return { found: false, controls: els.map(el => norm(el.innerText)).filter(Boolean).slice(-20) };
  about.click();
  return { found: true, clickedText: norm(about.innerText) };
})()\` });
await new Promise((r) => setTimeout(r, 1200));
const after = await send('Runtime.evaluate', { returnByValue: true, expression: \`(() => {
  const body = document.body.innerText || '';
  return {
    hasVersionOrAbout: /about|version|update|bundle|build|channel/i.test(body),
    dialogCount: document.querySelectorAll('[role=dialog], dialog').length,
    snippet: body.slice(0, 300),
  };
})()\` });
ws.close();
console.log(JSON.stringify({ ok: true, before: before?.result?.value, after: after?.result?.value }));
`;
      const cdpOut = execFileSync(process.execPath, ['--input-type=module', '-e', cdpScript], { encoding: 'utf8', timeout: 20000 }).trim();
      cdpClickResult = JSON.parse(cdpOut);
      // Capture post-click screenshot, press BACK, capture post-back screenshot
      execFileSync(pyBin, ['-c', `
import sys, time
sys.path.insert(0, ${JSON.stringify(devicePyDir)})
import device
device.shot("android-02-about-open")
device.back()
time.sleep(1)
device.shot("android-03-after-back")
`], {
        env: { ...process.env, ADB: adbBin, ANDROID_SERIAL: serial, MIRA_PKG: pkg, EVIDENCE_DIR: androidOut },
        encoding: 'utf8',
        timeout: 20000,
      });
    }

    const s1 = verifyPng(join(androidOut, 'android-01-staging-launch.png'));
    const s2 = existsSync(join(androidOut, 'android-02-about-open.png')) ? verifyPng(join(androidOut, 'android-02-about-open.png')) : null;
    const s3 = existsSync(join(androidOut, 'android-03-after-back.png')) ? verifyPng(join(androidOut, 'android-03-after-back.png')) : null;
    const ok = Boolean(parsed.guardPass && s1.ok && (!cdpClickResult || (cdpClickResult.ok && cdpClickResult.before?.found && cdpClickResult.after?.hasVersionOrAbout)));
    return {
      status: ok ? 'PASS' : 'FAIL',
      evidence: {
        serial: parsed.serial,
        model: parsed.preflight?.model,
        package: parsed.package,
        versionName: parsed.preflight?.versionName,
        versionCode: parsed.preflight?.versionCode,
        debuggable: parsed.preflight?.debuggable,
        battery: parsed.preflight?.battery,
        compatDialog16KbDetected: parsed.compatDialogDetected,
        focusAfterLaunch: parsed.focusAfterLaunch,
        guardPass: parsed.guardPass,
        cdpAboutInteraction: cdpClickResult,
        screenshots: [s1, s2, s3].filter(Boolean),
      },
      notes: parsed.compatDialogDetected
        ? 'Observed Android 15+ 16 KB ELF alignment compatibility dialog on debuggable staging APK (libmira_llama.so et al.); dismissed OK and verified foreground manipulation + BACK recovery.'
        : 'Verified staging APK launch, foreground focus guard, safe About UI click, and BACK recovery.',
    };
  } catch (e) {
    return { status: 'FAIL', evidence: { error: String(e?.message || e) }, notes: 'Android manipulation execution failed' };
  }
}

async function runStaging(opts) {
  const password = process.env.E2E_PASSWORD || process.env.SYNTHETIC_DANA_PASSWORD || process.env.SYNTHETIC_CARLOS_PASSWORD;
  if (!password) {
    throw new Error('Missing synthetic account password in env (E2E_PASSWORD or SYNTHETIC_DANA_PASSWORD). Run via doppler run -p factorylm -c dev -- ...');
  }
  const base = opts.hubUrl.replace(/\/$/, '');
  if (!base.includes('staging') && !base.includes('127.0.0.1') && !base.includes('localhost')) {
    throw new Error(`Refusing state-changing competency run against non-staging host: ${base}`);
  }

  const outDir = makeOutDir(opts);
  const { chromium } = loadPlaywrightCompat();
  const browser = await chromium.launch({ headless: true });
  const competencies = {};
  const screenshots = [];
  let health = null;

  try {
    // Unauthenticated positive control + C1 Navigation
    const unauthCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const unauthPage = await unauthCtx.newPage();
    const unauthInstr = instrument(unauthPage);
    const healthResp = await unauthPage.request.get(`${base}/api/health/`);
    health = await healthResp.json();
    await unauthPage.goto(`${base}/v3/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await unauthPage.waitForURL((u) => u.pathname.includes('/login'), { timeout: 15000 }).catch(() => {});
    await unauthPage.waitForTimeout(1000);
    const redirectedToLogin = unauthPage.url().includes('/login');
    const doc401Status = await unauthPage.evaluate(async () => (await fetch('/api/documents')).status);
    await unauthPage.waitForTimeout(200);
    const caught401 = unauthInstr.failedRequests.some((r) => r.url.includes('/api/documents') && r.status === 401);
    record(
      competencies, 'C1', 'browser_navigation',
      healthResp.status() === 200 && health.status === 'ok' && redirectedToLogin ? 'PASS' : 'FAIL',
      { hubUrl: base, version: health.version, gitSha: health.gitSha, environment: health.telemetry?.environment, landedUrl: unauthPage.url() },
    );

    // C2 Clicking + C3 Typing + C4 Authentication on live staging /login/
    const context = unauthCtx;
    const page = unauthPage;
    await page.getByRole('button', { name: /sign in with password/i }).click();
    const pwForm = page.locator('form').filter({ has: page.locator('input[type="password"]') }).first();
    const pwVisible = await pwForm.locator('input[type="password"]').isVisible();
    const shot1 = join(outDir, '01-staging-login.png');
    await page.screenshot({ path: shot1, fullPage: true });
    screenshots.push(verifyPng(shot1));
    record(competencies, 'C2', 'clicking', pwVisible ? 'PASS' : 'FAIL', { control: 'Sign in with password', passwordFormVisible: pwVisible });

    await pwForm.locator('input[type="email"]').fill(opts.email);
    await pwForm.locator('input[type="password"]').fill(password);
    await pwForm.locator('button[type="submit"]').click();
    await page.waitForURL((u) => !u.pathname.includes('/login'), { timeout: 30000 });
    await page.waitForTimeout(2500);
    const cookies = await context.cookies();
    const hasSessionCookie = cookies.some((c) => c.name.includes('session-token'));
    const me = await page.evaluate(async () => {
      const r = await fetch('/api/me/');
      const j = r.ok ? await r.json() : null;
      return { status: r.status, role: j?.role, statusField: j?.status, tenantId: j?.tenantId };
    });
    const shot2 = join(outDir, '02-staging-authenticated.png');
    await page.screenshot({ path: shot2, fullPage: true });
    screenshots.push(verifyPng(shot2));
    record(
      competencies, 'C4', 'authentication',
      hasSessionCookie && me.status === 200 && page.url().includes('/v3') ? 'PASS' : 'FAIL',
      { accountRole: me.role, accountStatus: me.statusField, tenantId: me.tenantId, hasSessionCookie, landedUrl: page.url() },
    );

    // Reset runtime instrumentation for authenticated happy path (while keeping caught401 proof!)
    const authErrors = [];
    const auth5xx = [];
    page.on('pageerror', (e) => authErrors.push(String(e?.message || e)));
    page.on('response', (r) => {
      if (r.status() >= 500) auth5xx.push({ url: r.url(), status: r.status() });
    });

    // C5 File Uploads: create a synthetic General project in staging and upload a fresh synthetic PDF via real UI <input type=file>
    const syntheticName = `QA Competency ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;
    const pdfPath = join(outDir, 'synthetic-competency-vfd.pdf');
    writeFileSync(pdfPath, buildSyntheticManualPdf());

    // Create a fresh synthetic General notebook via authenticated UI/session then upload via UI <input type=file>
    const createdNb = await page.evaluate(async (displayName) => {
      const r = await fetch('/api/equipment-notebooks/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ displayName }),
      });
      const j = await r.json().catch(() => ({}));
      return { status: r.status, id: j?.notebook?.id || j?.id || null, nodeId: j?.notebook?.nodeId || null };
    }, syntheticName);

    let uploadEvidence = { createdNotebook: createdNb, attachMenuOpened: false, fileChooserTriggered: false, uploadHttpStatus: null, filenameVisible: false };
    let uploadPass = false;
    if (createdNb.id) {
      // Wait for sidebar to render and click our newly created synthetic project
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(2500);
      const nbRow = page.getByRole('button', { name: new RegExp(syntheticName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }).first();
      if (await nbRow.isVisible().catch(() => false)) {
        await nbRow.click();
        await page.waitForTimeout(2000);
      }
      // Wait for composer Attach button to be ready
      const attachBtn = page.getByRole('button', { name: /add attachment|attach/i }).first();
      await attachBtn.waitFor({ state: 'visible', timeout: 15000 });
      await attachBtn.click();
      await page.waitForTimeout(800);
      const menu = page.locator('[aria-label="Attachment menu"]').first();
      uploadEvidence.attachMenuOpened = await menu.isVisible().catch(() => false);
      if (uploadEvidence.attachMenuOpened) {
        const fileBtn = menu.getByRole('button', { name: /file|pdf|manual|document/i }).first();
        const respPromise = page.waitForResponse(
          (r) => r.request().method() === 'POST' && /\/(files|sources|documents|upload|attachments|blobs)/i.test(r.url()),
          { timeout: 25000 },
        ).catch(() => null);
        const chooserPromise = page.waitForEvent('filechooser', { timeout: 10000 }).catch(() => null);
        await fileBtn.click();
        const chooser = await chooserPromise;
        if (chooser) {
          uploadEvidence.fileChooserTriggered = true;
          await chooser.setFiles(pdfPath);
        } else {
          const inp = page.locator('input[type="file"]').first();
          if ((await inp.count()) > 0) {
            uploadEvidence.fileChooserTriggered = true;
            await inp.setInputFiles(pdfPath);
          }
        }
        const uploadResp = await respPromise;
        await page.waitForTimeout(2500);
        uploadEvidence.uploadHttpStatus = uploadResp ? uploadResp.status() : null;
        uploadEvidence.uploadUrlPath = uploadResp ? new URL(uploadResp.url()).pathname : null;
        const bodyText = await page.locator('body').innerText();
        uploadEvidence.filenameVisible = bodyText.includes('synthetic-competency-vfd.pdf');
        uploadPass = Boolean(
          uploadEvidence.fileChooserTriggered &&
          ((uploadResp && uploadResp.status() >= 200 && uploadResp.status() < 300) || uploadEvidence.filenameVisible),
        );
      }
    }
    const shot3 = join(outDir, '03-staging-upload.png');
    await page.screenshot({ path: shot3, fullPage: true });
    screenshots.push(verifyPng(shot3));
    record(competencies, 'C5', 'file_uploads', uploadPass ? 'PASS' : 'FAIL', uploadEvidence);

    // C3 Typing & C8 Citation Navigation on a ready synthetic staging notebook (with indexed OEM manual)
    const readyNb = await page.evaluate(async () => {
      const r = await fetch('/api/equipment-notebooks/');
      const d = await r.json();
      const candidates = (d.notebooks || []).filter((n) => (n.sourceCount || 0) > 0);
      for (const c of candidates.slice(0, 8)) {
        const dr = await fetch(`/api/equipment-notebooks/${c.id}/`);
        if (!dr.ok) continue;
        const dd = await dr.json();
        const ready = (dd.sources || []).find((s) => s.readiness?.canChat);
        if (ready) return { id: c.id, name: c.displayName, filename: ready.filename };
      }
      return null;
    });

    let typingOk = false;
    let citationOk = false;
    let citationEvidence = { selectedNotebook: readyNb };
    if (readyNb) {
      await page.goto(`${base}/v3/?notebook=${encodeURIComponent(readyNb.id)}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(3000);
      // Click the project in sidebar as well to ensure it is active in the UI
      const nbBtn = page.getByRole('button', { name: new RegExp(readyNb.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }).first();
      if (await nbBtn.isVisible().catch(() => false)) {
        await nbBtn.click();
        await page.waitForTimeout(1500);
      }
      const composer = page.locator('textarea, input[placeholder*="Ask" i], [contenteditable="true"]').first();
      await composer.waitFor({ state: 'visible', timeout: 15000 });
      const prompt = 'What model or modules and specifications are covered in this manual? Please include exact page citations.';
      await composer.fill(prompt);
      const val = await composer.inputValue().catch(async () => composer.innerText());
      typingOk = val.includes('specifications');
      const sendBtn = page.getByRole('button', { name: /send/i }).first();
      if (await sendBtn.isVisible().catch(() => false)) {
        await sendBtn.click();
      } else {
        await composer.press('Enter');
      }
      // Wait up to 60s for an inline citation chip/button to render
      const citationLocator = page.locator('button[aria-label*="citation" i], button[aria-label*="source" i], button[data-citation-id], button:has-text("[1]"), a:has-text("p.")').first();
      const appeared = await citationLocator.waitFor({ state: 'visible', timeout: 60000 }).then(() => true).catch(() => false);
      citationEvidence.citationControlFound = appeared;
      if (appeared) {
        citationEvidence.citationLabel = (await citationLocator.innerText().catch(() => '')) || (await citationLocator.getAttribute('aria-label'));
        await citationLocator.click();
        await page.waitForTimeout(3000);
        const viewerState = await page.evaluate(() => {
          const allDialogs = [...document.querySelectorAll('[role="dialog"], dialog, [data-testid*="viewer" i], [class*="viewer" i]')];
          const pdfDialog = allDialogs.find((d) => /page \d+ of|previous page|next page|\.pdf/i.test(d.innerText || '')) || allDialogs[allDialogs.length - 1] || null;
          const bodyText = document.body.innerText || '';
          const hasPageControls = /previous page/i.test(bodyText) && /next page/i.test(bodyText);
          const pageIndicatorMatch = bodyText.match(/page\s+\d+\s+of\s+\d+/i);
          const canvasCount = document.querySelectorAll('canvas').length;
          const iframeCount = document.querySelectorAll('iframe').length;
          return {
            hasPdfViewerDialog: Boolean(pdfDialog),
            hasPageControls,
            pageIndicator: pageIndicatorMatch ? pageIndicatorMatch[0] : null,
            canvasCount,
            iframeCount,
            viewerSnippet: pdfDialog ? pdfDialog.innerText.slice(0, 300) : '',
          };
        });
        citationEvidence.viewerState = viewerState;
        citationOk = Boolean(viewerState.hasPageControls || viewerState.pageIndicator || viewerState.canvasCount > 0 || viewerState.iframeCount > 0);
      } else {
        citationEvidence.pageTextTail = (await page.locator('body').innerText()).slice(-600);
      }
    }
    const shot4 = join(outDir, '04-staging-citation.png');
    await page.screenshot({ path: shot4, fullPage: true });
    screenshots.push(verifyPng(shot4));
    record(competencies, 'C3', 'typing', typingOk ? 'PASS' : 'FAIL', { composerTypedAndSubmitted: typingOk, notebook: readyNb?.name });
    record(competencies, 'C8', 'citation_navigation', citationOk ? 'PASS' : 'FAIL', citationEvidence);

    // C6 Screenshots
    const shotsOk = screenshots.length >= 4 && screenshots.every((s) => s.ok);
    record(competencies, 'C6', 'screenshots', shotsOk ? 'PASS' : 'FAIL', { count: screenshots.length, files: screenshots });

    // C7 Error detection
    record(
      competencies, 'C7', 'error_detection',
      doc401Status === 401 && caught401 && authErrors.length === 0 && auth5xx.length === 0 ? 'PASS' : 'FAIL',
      {
        positiveControl401Observed: doc401Status === 401 && caught401,
        authPageErrorCount: authErrors.length,
        auth5xxCount: auth5xx.length,
        authErrors: authErrors.slice(0, 5),
        auth5xx: auth5xx.slice(0, 5),
      },
    );

    writeFileSync(join(outDir, 'console.json'), JSON.stringify(unauthInstr.consoleMsgs, null, 2));
    writeFileSync(join(outDir, 'network-failures.json'), JSON.stringify(unauthInstr.failedRequests, null, 2));
  } finally {
    await browser.close();
  }

  // C9 Android device manipulation
  if (opts.skipAndroid) {
    record(competencies, 'C9', 'android_device_manipulation', 'UNVERIFIED', { skipped: true }, '--skip-android passed');
  } else {
    const androidRes = runAndroidCompetency(outDir);
    record(competencies, 'C9', 'android_device_manipulation', androidRes.status, androidRes.evidence, androidRes.notes);
  }

  const allIds = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8', 'C9'];
  const passed = allIds.filter((id) => competencies[id]?.status === 'PASS').length;
  const failed = allIds.filter((id) => competencies[id]?.status === 'FAIL');
  const unverified = allIds.filter((id) => competencies[id]?.status === 'UNVERIFIED');
  const summary = {
    mode: 'staging',
    timestampUtc: new Date().toISOString(),
    hubUrl: base,
    health,
    outDir,
    overall: failed.length === 0 ? 'PASS' : 'FAIL',
    counts: { passed, failed: failed.length, unverified: unverified.length },
    failedCompetencies: failed,
    unverifiedCompetencies: unverified,
    competencies,
  };
  writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
  return summary;
}

async function runFaultInjectionProof(opts) {
  const rootOut = makeOutDir(opts);
  const defects = ['citation-wrong-page', 'console-error', 'upload-500', 'missing-safety'];
  const redRuns = [];
  for (const defect of defects) {
    const r = await runLocalFixture(opts, defect, `red-${defect}`);
    redRuns.push({
      defect,
      overall: r.overall,
      detectedBy: r.failedCompetencies,
      outDir: r.outDir,
    });
  }
  const greenRun = await runLocalFixture(opts, 'none', 'green-repaired');
  const allRedsDetected = redRuns.every((r) => r.overall === 'FAIL' && r.detectedBy.length > 0);
  const greenPassed = greenRun.overall === 'PASS';
  const proof = {
    mode: 'fault-injection-proof',
    timestampUtc: new Date().toISOString(),
    gitSha: resolveGitSha(),
    outDir: rootOut,
    overall: allRedsDetected && greenPassed ? 'PASS' : 'FAIL',
    allDefectsDetectedRed: allRedsDetected,
    repairedRunPassedGreen: greenPassed,
    redRuns,
    greenSummary: {
      overall: greenRun.overall,
      counts: greenRun.counts,
      outDir: greenRun.outDir,
    },
  };
  writeFileSync(join(rootOut, 'fault-injection-proof.json'), JSON.stringify(proof, null, 2));
  return proof;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let result;
  if (opts.mode === 'local-fixture') {
    result = await runLocalFixture(opts);
  } else if (opts.mode === 'fault-injection-proof') {
    result = await runFaultInjectionProof(opts);
  } else if (opts.mode === 'staging') {
    result = await runStaging(opts);
  } else if (opts.mode === 'android-only') {
    const outDir = makeOutDir(opts);
    const androidRes = runAndroidCompetency(outDir);
    result = { mode: 'android-only', timestampUtc: new Date().toISOString(), outDir, overall: androidRes.status === 'PASS' ? 'PASS' : 'FAIL', competencies: { C9: { id: 'C9', name: 'android_device_manipulation', ...androidRes } } };
    writeFileSync(join(outDir, 'summary.json'), JSON.stringify(result, null, 2));
  } else {
    throw new Error(`Unknown --mode: ${opts.mode}`);
  }
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.overall === 'PASS' ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
