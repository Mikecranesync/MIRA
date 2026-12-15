#!/usr/bin/env node
/**
 * Isolated local HTTP fixture server for the FactoryLM Agent Testing Competency Suite.
 *
 * Zero external dependencies (Node stdlib only). Binds strictly to 127.0.0.1 on an
 * ephemeral port so CI and local agents can prove navigation, clicking, typing,
 * cookie-backed authentication, multipart file upload, screenshot capture,
 * console/network error detection, citation-to-source-page navigation, and
 * safety-completeness verification — plus deterministic controlled fault injection
 * (RED -> GREEN) without touching production or staging customer data.
 */
import http from 'node:http';

const SYNTHETIC_COOKIE = 'next-auth.session-token=fixture-synthetic-session';

const SOURCE_PAGES = {
  1: {
    page: 1,
    printedLabel: 'p. 1',
    heading: 'ACS150 Synthetic Competency Manual — Cover',
    body: 'Document 3AFE-SYNTH-001. Cover page only. Does not contain fault tables or safety procedures.',
  },
  2: {
    page: 2,
    printedLabel: 'p. 11 & p. 130',
    heading: 'Fault F0001 Overcurrent & Electrical Safety (p. 11 / p. 130)',
    body: [
      'FAULT F0001 (OVERCURRENT): Output current has exceeded internal fault limit. Check motor load, acceleration time, motor and motor cable.',
      'SAFETY WARNING (p. 11): Lock out and tag out main power. Wait 5 minutes for intermediate DC circuit capacitors to discharge.',
      'Measure absence of voltage with a voltmeter of at least 10 MOhm input impedance.',
      'WARNING: Externally supplied control circuits may carry dangerous voltage even when main input power is disconnected.',
    ].join('\n'),
  },
};

function renderLoginHtml() {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Sign in · FactoryLM Fixture</title></head>
<body>
  <main>
    <h1>Sign in to your maintenance workspace</h1>
    <button id="pw-toggle" type="button">Sign in with password</button>
    <form id="pw-form" style="display:none" method="post" action="/api/auth/callback/credentials/">
      <input type="email" name="email" placeholder="you@company.com" required />
      <input type="password" name="password" placeholder="••••••••" required />
      <button type="submit">Sign in</button>
    </form>
  </main>
  <script>
    document.getElementById('pw-toggle').addEventListener('click', () => {
      document.getElementById('pw-form').style.display = 'block';
    });
    document.getElementById('pw-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const res = await fetch('/api/auth/callback/credentials/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: fd.get('email'), password: fd.get('password') }),
      });
      if (res.ok) window.location.href = '/v3/';
    });
  </script>
</body></html>`;
}

function renderWorkspaceHtml(defect) {
  const wrongPage = defect === 'citation-wrong-page';
  const emitConsoleError = defect === 'console-error';
  const omitSafety = defect === 'missing-safety';
  const answerText = omitSafety
    ? 'Fault F0001 indicates overcurrent [1]. Lock out power, wait 5 minutes, and check voltage before servicing.'
    : 'Fault F0001 indicates overcurrent [1]. Safety (p. 11): Lock out and tag out power, wait 5 minutes for DC bus discharge, verify absence of voltage using a 10 MOhm voltmeter, and beware externally supplied control circuits that may remain live.';
  const targetViewerPage = wrongPage ? 1 : 2;

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>FactoryLM Hub Fixture</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 24px; background: #11161f; color: #f1f5f9; }
  section { margin-bottom: 18px; padding: 14px; border: 1px solid #334155; border-radius: 8px; }
  button { padding: 8px 12px; cursor: pointer; }
  #viewer { display: none; border: 2px solid #f59e0b; padding: 14px; background: #1e293b; }
</style></head>
<body>
  <header><h1>FactoryLM Hub — Competency Fixture</h1></header>
  <section id="upload-section">
    <h2>Manual Upload</h2>
    <input id="manual-upload" type="file" accept=".pdf" />
    <ul id="source-list"></ul>
  </section>
  <section id="chat-section">
    <h2>Ask MIRA</h2>
    <form id="ask-form">
      <textarea id="composer" placeholder="Ask MIRA" rows="2" cols="60"></textarea>
      <button id="send-btn" type="submit">Send</button>
    </form>
    <div id="messages"></div>
  </section>
  <section id="viewer" role="dialog" aria-label="Source citation viewer">
    <h3 id="viewer-heading"></h3>
    <div id="viewer-page-badge"></div>
    <pre id="viewer-body"></pre>
  </section>
  <script>
    ${emitConsoleError ? 'setTimeout(() => { throw new TypeError("Injected controlled console defect"); }, 50);' : ''}
    const sourcePages = ${JSON.stringify(SOURCE_PAGES)};
    document.getElementById('manual-upload').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetch('/api/files/upload/', { method: 'POST', body: fd });
      if (!res.ok) {
        const li = document.createElement('li');
        li.textContent = 'Upload failed: HTTP ' + res.status;
        document.getElementById('source-list').appendChild(li);
        return;
      }
      const data = await res.json();
      const li = document.createElement('li');
      li.dataset.sourceFile = data.filename;
      li.textContent = data.filename + ' (indexed)';
      document.getElementById('source-list').appendChild(li);
    });
    document.getElementById('ask-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const q = document.getElementById('composer').value.trim();
      if (!q) return;
      const box = document.getElementById('messages');
      const u = document.createElement('div');
      u.className = 'user-turn';
      u.textContent = q;
      box.appendChild(u);
      const a = document.createElement('div');
      a.className = 'assistant-turn';
      a.innerHTML = ${JSON.stringify(answerText)} + ' <button type="button" class="citation-chip" data-cited-page="2">[1] p. 2 (p. 11 &amp; p. 130)</button>';
      box.appendChild(a);
      a.querySelector('.citation-chip').addEventListener('click', () => {
        const pg = sourcePages[${targetViewerPage}];
        document.getElementById('viewer-heading').textContent = pg.heading;
        document.getElementById('viewer-page-badge').textContent = 'Page ' + pg.page + ' (' + pg.printedLabel + ')';
        document.getElementById('viewer-body').textContent = pg.body;
        document.getElementById('viewer').style.display = 'block';
      });
    });
  </script>
</body></html>`;
}

export function startCompetencyFixtureServer({ defect = 'none', gitSha = '0'.repeat(40) } = {}) {
  const uploadedFiles = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const path = url.pathname;
    const isAuthed = (req.headers.cookie || '').includes(SYNTHETIC_COOKIE);

    if (path === '/api/health/' || path === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        service: 'mira-hub-competency-fixture',
        version: '3.500.1-fixture',
        gitSha,
        builtAt: new Date().toISOString(),
        approvedRetrievalEnforced: true,
        defectInjected: defect,
      }));
      return;
    }

    if (path === '/api/documents' || path === '/api/documents/') {
      if (!isAuthed) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ documents: uploadedFiles }));
      return;
    }

    if (path === '/api/me/' || path === '/api/me') {
      if (!isAuthed) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ email: 'synthetic-fixture@example.test', role: 'manager', status: 'approved' }));
      return;
    }

    if (path === '/api/auth/callback/credentials/' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        try {
          const body = JSON.parse(raw || '{}');
          if (body.email && body.password) {
            res.writeHead(200, {
              'content-type': 'application/json',
              'set-cookie': `${SYNTHETIC_COOKIE}; Path=/; HttpOnly; SameSite=Lax`,
            });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
        } catch { /* fall through */ }
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid credentials' }));
      });
      return;
    }

    if (path === '/api/files/upload/' && req.method === 'POST') {
      if (!isAuthed) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      if (defect === 'upload-500') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Injected controlled upload defect' }));
        return;
      }
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('latin1');
        const m = raw.match(/filename="([^"]+)"/);
        const filename = m ? m[1] : 'uploaded.pdf';
        uploadedFiles.push({ filename, size: raw.length });
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, filename, indexed: true }));
      });
      return;
    }

    if (path === '/login/' || path === '/login') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(renderLoginHtml());
      return;
    }

    if (path === '/v3/' || path === '/v3') {
      if (!isAuthed) {
        res.writeHead(302, { location: '/login/?callbackUrl=%2Fv3%2F' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(renderWorkspaceHtml(defect));
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}
