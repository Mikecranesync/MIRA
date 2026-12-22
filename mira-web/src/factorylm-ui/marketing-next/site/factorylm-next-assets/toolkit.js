/* FactoryLM Free Industrial Maintenance Toolkit & Portal Interactions (vanilla JS, CSP-safe) */
(function () {
  'use strict';

  /* ---- Privacy-safe repeat-visit & attribution context (localStorage only, no cookies) ---- */
  var visitMeta = { visit_count: 1, returning_tech: false, first_utm_source: null };
  try {
    var today = new Date().toISOString().slice(0, 10);
    var prevCount = parseInt(localStorage.getItem('flm_visit_count') || '0', 10) || 0;
    var lastDay = localStorage.getItem('flm_last_visit_day') || '';
    var nextCount = lastDay === today && prevCount > 0 ? prevCount : prevCount + 1;
    localStorage.setItem('flm_visit_count', String(nextCount));
    localStorage.setItem('flm_last_visit_day', today);
    var paramsInit = new URLSearchParams(window.location.search || '');
    var urlSource = (paramsInit.get('utm_source') || '').trim();
    var savedSource = localStorage.getItem('flm_first_utm_source') || '';
    if (urlSource && !savedSource) {
      localStorage.setItem('flm_first_utm_source', urlSource.slice(0, 64));
      savedSource = urlSource.slice(0, 64);
    }
    visitMeta = { visit_count: nextCount, returning_tech: nextCount > 1, first_utm_source: savedSource || null };
  } catch (e) {}

  function track(eventName, props) {
    try {
      if (window.posthog && typeof window.posthog.capture === 'function') {
        var payload = Object.assign({
          page: window.location.pathname,
          returning_tech: visitMeta.returning_tech,
          visit_count: visitMeta.visit_count,
          first_utm_source: visitMeta.first_utm_source,
        }, props || {});
        window.posthog.capture(eventName, payload);
      }
    } catch (e) {}
  }

  track('toolkit_page_viewed', { referrer_host: document.referrer ? (new URL(document.referrer).hostname || null) : null });

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function round(n, digits) {
    var f = Math.pow(10, digits == null ? 2 : digits);
    return Math.round(n * f) / f;
  }

  /* ---- Print buttons (auto-sync Machine Passport before printing so stale data can never print) ---- */
  document.querySelectorAll('[data-print-page]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      track('toolkit_print_clicked', { page: window.location.pathname });
      var mpContainer = btn.closest('[data-machine-passport]');
      if (mpContainer && typeof mpContainer._syncPassportBeforePrint === 'function') {
        mpContainer._syncPassportBeforePrint(function () { window.print(); });
        return;
      }
      window.print();
    });
  });

  /* ---- Homepage Problem-Solving Portal Launcher ---- */
  var portalForm = document.querySelector('[data-portal-launcher]');
  if (portalForm) {
    var portalInput = portalForm.querySelector('[data-portal-input]');
    var portalOut = document.querySelector('[data-portal-preview]');
    var cachedIndex = null;

    function loadFaultIndex() {
      if (cachedIndex) return Promise.resolve(cachedIndex);
      return fetch('/api/toolkit/fault-index')
        .then(function (r) { return r.ok ? r.json() : { items: [] }; })
        .then(function (d) { cachedIndex = d.items || []; return cachedIndex; })
        .catch(function () { return []; });
    }

    function runPortalQuery(raw) {
      var q = (raw || '').trim();
      if (!q || !portalOut) return;
      track('portal_query_submitted', { length: q.length });
      portalOut.classList.remove('is-hidden');
      portalOut.innerHTML = '<p class="fine">Checking verified OEM fault catalog &amp; free tools…</p>';
      var ql = q.toLowerCase();

      // Quick route hints for calculator / flowchart / swap intent
      var primaryTool = null;
      var toolLinks = [];
      if (/fla|amp|ohm|4-20|4–20|ma|slip|hydraulic|pneumatic|scfm|psi|calc/i.test(ql)) {
        primaryTool = primaryTool || { href: '/toolkit/calculators', label: 'Open Engineering Calculators', desc: 'Compute 3-Phase Motor FLA, Ohm’s Law, Sync Speed/Slip, 4–20 mA (NAMUR NE43), Hydraulic & Pneumatic formulas offline.' };
        toolLinks.push('<a class="btn btn-ghost btn-sm" href="/toolkit/calculators">Open Engineering Calculators</a>');
      }
      if (/swap|replace|crosswalk|equivalent|rosetta/i.test(ql)) {
        primaryTool = primaryTool || { href: '/swap', label: 'Open Drive Swap Cross-Reference', desc: 'Compare verified OEM fault and parameter equivalents across 20 industrial drive models (45 swap guides).' };
        toolLinks.push('<a class="btn btn-ghost btn-sm" href="/swap">Open Drive Swap Cross-Reference</a>');
      }
      if (/flowchart|won\'t start|stopped|troubleshoot|step by step|diagnose/i.test(ql)) {
        primaryTool = primaryTool || { href: '/toolkit/flowchart', label: 'Open Universal Flowchart', desc: 'Walk through the safety-first 7-stage half-split troubleshooting workflow (interactive + 1-page printable).' };
        toolLinks.push('<a class="btn btn-ghost btn-sm" href="/toolkit/flowchart">Open Universal Flowchart</a>');
      }
      if (/nameplate|insulation|tefc|service factor/i.test(ql)) {
        primaryTool = primaryTool || { href: '/toolkit/nameplate-reader', label: 'Open Nameplate Decoder', desc: 'Decode NEMA/IEC poles, slip %, service-factor amps, insulation class thermal limits, and VFD checks.' };
        toolLinks.push('<a class="btn btn-ghost btn-sm" href="/toolkit/nameplate-reader">Open Nameplate Decoder</a>');
      }

      loadFaultIndex().then(function (items) {
        var tokens = ql.split(/\s+/).filter(Boolean);
        var matches = items.filter(function (it) {
          var hay = (it.code + ' ' + it.name + ' ' + it.manufacturer + ' ' + it.exactModel + ' ' + it.summary).toLowerCase();
          return tokens.every(function (t) { return hay.indexOf(t) !== -1; });
        }).slice(0, 4);

        var signupEl = document.querySelector('a[href*="/signup/"]');
        var signupBase = signupEl ? signupEl.getAttribute('href') : 'https://app.factorylm.com/signup/';
        var html = '';
        if (matches.length) {
          html += '<p class="eyebrow" style="margin-bottom:8px">Instant Verified OEM Matches (' + matches.length + ' shown)</p>';
          html += '<ul style="list-style:none;padding:0;margin:0 0 10px;display:grid;gap:8px">';
          matches.forEach(function (m) {
            html += '<li style="padding:10px 12px;border-radius:8px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.1)">' +
              '<strong><code>' + esc(m.code) + '</code> — ' + esc(m.name) + '</strong> (' + esc(m.manufacturer) + ' ' + esc(m.exactModel) + ')<br>' +
              '<span class="fine">' + esc(m.pubNumber) + ' · ' + esc(m.pageRef) + ' · <a href="' + esc(m.guidePath) + '">Open cited guide</a></span></li>';
          });
          html += '</ul>';
          html += '<p class="fine" style="margin-bottom:10px"><strong>Safety reminder (qualified personnel only):</strong> Verify against the exact OEM manual and follow site OSHA 1910.147 LOTO &amp; zero-energy checks before touching equipment.</p>';
          html += '<div class="tk-actions">' +
            '<a class="btn btn-primary btn-sm" href="/toolkit/fault-lookup?q=' + encodeURIComponent(q) + '">Search all verified fault codes</a>' +
            '<a class="btn btn-ghost btn-sm" href="' + esc(signupBase) + '" data-cta="portal_open_mira">Ask MIRA (Free workspace)</a>' +
            toolLinks.join('') +
            '</div>';
        } else if (primaryTool) {
          html += '<p class="eyebrow" style="margin-bottom:6px">Direct Free Tool Match (Zero Login)</p>';
          html += '<p class="fine" style="margin-bottom:10px">' + esc(primaryTool.desc) + '</p>';
          html += '<div class="tk-actions">' +
            '<a class="btn btn-primary btn-sm" href="' + esc(primaryTool.href) + '">' + esc(primaryTool.label) + '</a>' +
            '<a class="btn btn-ghost btn-sm" href="/toolkit">All 10 Free Tools</a>' +
            '<a class="btn btn-ghost btn-sm" href="' + esc(signupBase) + '" data-cta="portal_open_mira">Ask MIRA (Free)</a>' +
            '</div>';
        } else {
          html += '<p class="fine" style="margin-bottom:10px">No exact fault-code row matched "' + esc(q) + '" in the public quick index. Try a shorter code, open the free Universal Flowchart, or attach your OEM manual in a free MIRA workspace.</p>';
          html += '<div class="tk-actions">' +
            '<a class="btn btn-primary btn-sm" href="/toolkit/fault-lookup?q=' + encodeURIComponent(q) + '">Search Fault-Code Directory</a>' +
            '<a class="btn btn-ghost btn-sm" href="/toolkit/flowchart">Open Universal Flowchart</a>' +
            '<a class="btn btn-ghost btn-sm" href="' + esc(signupBase) + '" data-cta="portal_open_mira">Ask MIRA (Free workspace)</a>' +
            '</div>';
        }
        portalOut.innerHTML = html;
      });
    }

    portalForm.addEventListener('submit', function (e) {
      e.preventDefault();
      if (portalInput) runPortalQuery(portalInput.value);
    });
    portalForm.querySelectorAll('[data-portal-prompt]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var prompt = btn.getAttribute('data-portal-prompt') || '';
        if (portalInput) portalInput.value = prompt;
        runPortalQuery(prompt);
      });
    });
  }

  /* ---- Universal Flowchart Interactive Stepper ---- */
  var flowRoot = document.querySelector('[data-flowchart-root]');
  if (flowRoot) {
    var panels = Array.prototype.slice.call(flowRoot.querySelectorAll('[data-flow-step]'));
    var dots = Array.prototype.slice.call(flowRoot.querySelectorAll('[data-flow-jump]'));
    var visited = { 'stage-1-safety': true };

    function showFlowStep(id) {
      panels.forEach(function (p) {
        p.classList.toggle('is-hidden', p.getAttribute('data-flow-step') !== id);
      });
      visited[id] = true;
      dots.forEach(function (d) {
        var did = d.getAttribute('data-flow-jump');
        d.classList.toggle('is-current', did === id);
        d.classList.toggle('is-done', did !== id && Boolean(visited[did]));
      });
      track('flowchart_step_viewed', { step: id });
    }

    flowRoot.addEventListener('click', function (e) {
      var nextBtn = e.target.closest('[data-flow-next]');
      if (nextBtn) {
        showFlowStep(nextBtn.getAttribute('data-flow-next'));
        return;
      }
      var jumpBtn = e.target.closest('[data-flow-jump]');
      if (jumpBtn) {
        showFlowStep(jumpBtn.getAttribute('data-flow-jump'));
      }
    });
  }

  /* ---- Universal Fault-Code Lookup (live /api/toolkit/fault-index) ---- */
  var faultRoot = document.querySelector('[data-fault-lookup-root]');
  if (faultRoot) {
    var fInput = faultRoot.querySelector('[data-fault-query]');
    var fStatus = faultRoot.querySelector('[data-fault-status]');
    var fBody = faultRoot.querySelector('[data-fault-tbody]');
    var fPills = Array.prototype.slice.call(faultRoot.querySelectorAll('[data-fault-mfg]'));
    var fTierPills = Array.prototype.slice.call(faultRoot.querySelectorAll('[data-fault-tier]'));
    var activeMfg = 'all';
    var activeTier = 'all';
    var allItems = null;
    var loadPromise = null;

    function renderFaultRows() {
      if (!allItems || !fBody) return;
      var q = (fInput ? fInput.value : '').trim().toLowerCase();
      var tokens = q ? q.split(/\s+/) : [];
      var filtered = allItems.filter(function (it) {
        if (activeTier !== 'all' && it.verificationTier !== activeTier) return false;
        if (activeMfg !== 'all' && it.manufacturer.toLowerCase() !== activeMfg) return false;
        if (!tokens.length) return true;
        var hay = (it.code + ' ' + it.name + ' ' + it.manufacturer + ' ' + it.exactModel + ' ' + it.pubNumber + ' ' + it.summary).toLowerCase();
        return tokens.every(function (t) { return hay.indexOf(t) !== -1; });
      });
      var shown = filtered.slice(0, 60);
      fBody.innerHTML = shown.length
        ? shown.map(function (f) {
            var badge = f.verificationTier === 'primary_pdf'
              ? '<span class="tk-badge tk-badge--ok">Primary PDF</span>'
              : '<span class="tk-badge tk-badge--muted">OEM Pack</span>';
            return '<tr><td><code><strong>' + esc(f.code) + '</strong></code></td>' +
              '<td>' + esc(f.name) + '</td>' +
              '<td>' + esc(f.manufacturer) + ' ' + esc(f.exactModel) + '</td>' +
              '<td>' + esc(f.pubNumber) + ' · ' + esc(f.pageRef) + '<br>' + badge + '</td>' +
              '<td><a href="' + esc(f.guidePath) + '">Open guide</a></td></tr>';
          }).join('')
        : '<tr><td colspan="5">No verified fault code matched that filter. Try a shorter code or attach your OEM manual in a free MIRA workspace.</td></tr>';
      if (fStatus) {
        fStatus.textContent = 'Showing ' + shown.length + ' of ' + filtered.length + ' matching verified OEM fault codes (' + allItems.length + ' indexed).';
      }
    }

    function ensureLoaded() {
      if (allItems) { renderFaultRows(); return; }
      if (!loadPromise) {
        loadPromise = fetch('/api/toolkit/fault-index')
          .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
          .then(function (d) {
            allItems = d.items || [];
            return allItems;
          })
          .catch(function (err) {
            loadPromise = null;
            throw err;
          });
      }
      loadPromise
        .then(function () { renderFaultRows(); })
        .catch(function () {
          if (fStatus) fStatus.textContent = 'Could not load the live fault index (check network connection). The 25 preloaded codes above and /equipment pages remain available.';
        });
    }

    if (fInput) {
      var initialQ = new URLSearchParams(window.location.search).get('q');
      if (initialQ) { fInput.value = initialQ; ensureLoaded(); }
      fInput.addEventListener('input', function () {
        ensureLoaded();
        if (fInput.value.trim().length >= 2) track('fault_lookup_searched', { mfg: activeMfg });
      });
    }
    fPills.forEach(function (pill) {
      pill.addEventListener('click', function () {
        activeMfg = pill.getAttribute('data-fault-mfg') || 'all';
        fPills.forEach(function (p) {
          var on = p === pill;
          p.classList.toggle('is-active', on);
          p.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        ensureLoaded();
      });
    });
    fTierPills.forEach(function (pill) {
      pill.addEventListener('click', function () {
        activeTier = pill.getAttribute('data-fault-tier') || 'all';
        fTierPills.forEach(function (p) {
          var on = p === pill;
          p.classList.toggle('is-active', on);
          p.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        ensureLoaded();
      });
    });
  }

  /* ---- 6 Engineering Calculators ---- */
  function num(card, name) {
    var el = card.querySelector('[name="' + name + '"]');
    if (!el || el.value === '') return null;
    var n = Number(el.value);
    return Number.isFinite(n) ? n : null;
  }

  function metricsHtml(pairs, formula, extra) {
    var cells = pairs.map(function (p) {
      return '<div class="tk-metric"><span>' + esc(p[0]) + '</span><strong>' + esc(p[1]) + '</strong></div>';
    }).join('');
    return '<div class="tk-result-grid">' + cells + '</div>' +
      (extra ? '<p style="margin:10px 0 0;font-size:14px">' + esc(extra) + '</p>' : '') +
      '<p class="tk-formula">Formula: ' + esc(formula) + '</p>';
  }

  document.querySelectorAll('[data-calc]').forEach(function (card) {
    var kind = card.getAttribute('data-calc');
    var out = card.querySelector('[data-calc-out]');
    var runBtn = card.querySelector('[data-calc-run]');
    var clearBtn = card.querySelector('[data-calc-clear]');

    function markStale() {
      if (!out || out.getAttribute('data-calc-computed') !== 'true') return;
      out.className = 'tk-result tk-result--stale';
      out.setAttribute('data-calc-stale', 'true');
      out.innerHTML = '<strong>Inputs changed — previous result cleared.</strong> Press <strong>Calculate</strong> to compute the updated value.';
    }

    function compute() {
      if (!out) return;
      out.className = 'tk-result';
      out.setAttribute('data-calc-computed', 'true');
      out.removeAttribute('data-calc-stale');
      if (kind === 'ohms') {
        var V = num(card, 'voltage'), I = num(card, 'current'), R = num(card, 'resistance'), P = num(card, 'power');
        var pos = function (x) { return x !== null && x > 0; };
        var cnt = [pos(V), pos(I), pos(R), pos(P)].filter(Boolean).length;
        if (cnt !== 2) { out.classList.add('tk-result--warn'); out.textContent = 'Enter exactly two positive values (leave the other two blank).'; return; }
        var formula = '';
        if (pos(V) && pos(I)) { R = V / I; P = V * I; formula = 'R = V/I, P = V×I'; }
        else if (pos(V) && pos(R)) { I = V / R; P = (V * V) / R; formula = 'I = V/R, P = V²/R'; }
        else if (pos(V) && pos(P)) { I = P / V; R = (V * V) / P; formula = 'I = P/V, R = V²/P'; }
        else if (pos(I) && pos(R)) { V = I * R; P = I * I * R; formula = 'V = I×R, P = I²×R'; }
        else if (pos(I) && pos(P)) { V = P / I; R = P / (I * I); formula = 'V = P/I, R = P/I²'; }
        else { I = Math.sqrt(P / R); V = Math.sqrt(P * R); formula = 'I = √(P/R), V = √(P×R)'; }
        out.innerHTML = metricsHtml([['Voltage', round(V, 3) + ' V'], ['Current', round(I, 3) + ' A'], ['Resistance', round(R, 3) + ' Ω'], ['Power', round(P, 3) + ' W']], formula);
      } else if (kind === 'motor3ph') {
        var hp = num(card, 'hp'), v = num(card, 'voltage'), eff = num(card, 'eff'), pf = num(card, 'pf');
        if (!(hp > 0 && v > 0 && eff >= 1 && eff <= 100 && pf >= 0.01 && pf <= 1)) {
          out.classList.add('tk-result--warn'); out.textContent = 'Check inputs: HP & V > 0, Efficiency 1–100%, PF 0.01–1.00.'; return;
        }
        var shaftW = hp * 746, inW = shaftW / (eff / 100);
        var fla = inW / (Math.sqrt(3) * v * pf);
        var kva = (Math.sqrt(3) * v * fla) / 1000;
        out.innerHTML = metricsHtml([['Est. FLA', round(fla, 2) + ' A'], ['Shaft kW', round(shaftW / 1000, 2) + ' kW'], ['Input kW', round(inW / 1000, 2) + ' kW'], ['Apparent', round(kva, 2) + ' kVA']], 'I = (HP × 746) / (√3 × V × η × PF)', 'Always confirm final wire/overload sizing against the motor nameplate and NEC Table 430.250.');
      } else if (kind === 'sync') {
        var hz = num(card, 'hz'), poles = num(card, 'poles'), rpm = num(card, 'rpm');
        if (!(hz > 0 && poles >= 2 && poles % 2 === 0)) { out.classList.add('tk-result--warn'); out.textContent = 'Enter positive Hz and even poles.'; return; }
        var ns = (120 * hz) / poles;
        var pairs = [['Sync Speed (Ns)', round(ns, 1) + ' RPM']];
        if (rpm !== null) {
          if (rpm < 0 || rpm > ns) { out.classList.add('tk-result--warn'); out.textContent = 'Actual RPM must be between 0 and ' + round(ns, 1) + ' RPM.'; return; }
          pairs.push(['Slip RPM', round(ns - rpm, 1) + ' RPM']);
          pairs.push(['Slip %', round(((ns - rpm) / ns) * 100, 2) + '%']);
        }
        out.innerHTML = metricsHtml(pairs, 'Ns = (120 × f) / P, Slip % = ((Ns − Nr) / Ns) × 100');
      } else if (kind === 'loop420') {
        var mode = card.querySelector('[name="mode"]').value;
        var val = num(card, 'val'), lrv = num(card, 'lrv'), urv = num(card, 'urv');
        if (val === null || lrv === null || urv === null || urv === lrv) { out.classList.add('tk-result--warn'); out.textContent = 'Enter valid numbers with URV ≠ LRV.'; return; }
        var ma, pct, eng;
        if (mode === 'ma_to_eng') { ma = val; pct = ((ma - 4) / 16) * 100; eng = lrv + (pct / 100) * (urv - lrv); }
        else { eng = val; pct = ((eng - lrv) / (urv - lrv)) * 100; ma = 4 + (pct / 100) * 16; }
        var msg = '4.0–20.0 mA — Normal live-zero operating span.';
        if (ma <= 3.6) { out.classList.add('tk-result--danger'); msg = 'FAULT LOW (≤ 3.6 mA): NAMUR NE43 low-side failure indication (not a single definitive cause; may indicate downscale transmitter fault, open loop, or lost loop supply — verify against applicable device documentation).'; }
        else if (ma < 4.0) { out.classList.add('tk-result--warn'); msg = 'Under-range (3.6–4.0 mA): below live zero (3.8 mA is NAMUR NE43 lower measuring limit; verify against device documentation).'; }
        else if (ma >= 21.0) { out.classList.add('tk-result--danger'); msg = 'FAULT HIGH (≥ 21.0 mA): NAMUR NE43 high-side failure indication (not a single definitive cause; may indicate upscale transmitter fault, shorted loop, or over-range fault — verify against applicable device documentation).'; }
        else if (ma > 20.0) { out.classList.add('tk-result--warn'); msg = 'Over-range (20.0–21.0 mA): above full scale (20.5 mA is NAMUR NE43 upper measuring limit; verify against device documentation).'; }
        out.innerHTML = metricsHtml([['Loop Current', round(ma, 3) + ' mA'], ['% of Span', round(pct, 2) + '%'], ['Eng. Value', round(eng, 3)]], '% = ((mA − 4) / 16) × 100', msg);
      } else if (kind === 'hydraulic') {
        var b = num(card, 'bore'), r = num(card, 'rod'), psi = num(card, 'psi'), gpm = num(card, 'gpm');
        if (!(b > 0 && r !== null && r >= 0 && r < b && psi > 0 && gpm > 0)) { out.classList.add('tk-result--warn'); out.textContent = 'Check bore > rod >= 0, PSI > 0, GPM > 0.'; return; }
        var ab = Math.PI * Math.pow(b / 2, 2), ar = ab - Math.PI * Math.pow(r / 2, 2);
        out.innerHTML = metricsHtml([
          ['Extend Force', round(psi * ab, 1).toLocaleString('en-US') + ' lbf'],
          ['Retract Force', round(psi * ar, 1).toLocaleString('en-US') + ' lbf'],
          ['Extend Speed', round((gpm * 231) / ab, 1) + ' in/min'],
          ['Retract Speed', round((gpm * 231) / ar, 1) + ' in/min'],
        ], 'A = π(D/2)², F = P×A, v = (GPM × 231) / A');
      } else if (kind === 'pneumatic') {
        var pb = num(card, 'bore'), pr = num(card, 'rod'), st = num(card, 'stroke'), ppsi = num(card, 'psi'), cpm = num(card, 'cpm');
        if (!(pb > 0 && pr !== null && pr >= 0 && pr < pb && st > 0 && ppsi > 0 && cpm > 0)) { out.classList.add('tk-result--warn'); out.textContent = 'Check bore > rod >= 0 and all positive inputs.'; return; }
        var pab = Math.PI * Math.pow(pb / 2, 2), par = pab - Math.PI * Math.pow(pr / 2, 2);
        var cr = (ppsi + 14.7) / 14.7;
        var scfm = (((pab + par) * st * cpm) / 1728) * cr;
        out.innerHTML = metricsHtml([
          ['Extend Force', round(ppsi * pab, 1).toLocaleString('en-US') + ' lbf'],
          ['Retract Force', round(ppsi * par, 1).toLocaleString('en-US') + ' lbf'],
          ['Comp. Ratio', round(cr, 2) + '×'],
          ['Air Demand', round(scfm, 2) + ' SCFM'],
        ], 'CR = (PSIG + 14.7) / 14.7, SCFM = ((A_b + A_r) × Stroke × CPM / 1728) × CR');
      }
      track('toolkit_calculator_used', { calculator: kind });
    }

    card.querySelectorAll('input, select').forEach(function (el) {
      el.addEventListener('input', markStale);
      el.addEventListener('change', markStale);
    });
    if (runBtn) runBtn.addEventListener('click', compute);
    if (clearBtn) clearBtn.addEventListener('click', function () {
      card.querySelectorAll('input').forEach(function (inp) { inp.value = ''; });
      if (out) {
        out.className = 'tk-result';
        out.removeAttribute('data-calc-computed');
        out.removeAttribute('data-calc-stale');
        out.textContent = 'Cleared. Enter any two positive values.';
      }
    });
  });

  /* ---- 4-Discipline Reference Tabs ---- */
  document.querySelectorAll('[data-tab-group]').forEach(function (group) {
    var btns = Array.prototype.slice.call(group.querySelectorAll('[data-tab-btn]'));
    var panels = Array.prototype.slice.call(group.querySelectorAll('[data-tab-panel]'));
    btns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        var target = btn.getAttribute('data-tab-btn');
        btns.forEach(function (b) {
          var on = b === btn;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        panels.forEach(function (p) {
          p.classList.toggle('is-hidden', target !== 'all' && p.getAttribute('data-tab-panel') !== target);
        });
      });
    });
  });

  /* ---- Motor Nameplate Decoder ---- */
  var npCard = document.querySelector('[data-nameplate-decoder]');
  if (npCard) {
    var npBtn = npCard.querySelector('[data-np-run]');
    var npOut = npCard.querySelector('[data-np-out]');
    var INS_T = { A: 105, B: 130, F: 155, H: 180 };
    var ENC_M = {
      TEFC: 'Totally Enclosed Fan Cooled — external fan over frame fins; standard for dusty/general industrial floors (high-pressure washdown requires an IP66/IP69K washdown-duty motor).',
      ODP: 'Open Drip Proof — ventilated frame for clean, dry indoor spaces only.',
      TENV: 'Totally Enclosed Non-Ventilated — natural convection cooling (no shaft fan, so cooling does not drop with shaft speed like TEFC/ODP).',
      XP: 'Explosion Proof — hazardous location enclosure; requires explicit UL/CSA inverter-duty approval for any VFD.',
    };
    var DES_M = {
      A: 'NEMA Design A — normal starting torque, higher locked-rotor current.',
      B: 'NEMA Design B — standard industrial motor (<5% slip) for pumps, fans, conveyors.',
      C: 'NEMA Design C — high starting torque for loaded conveyors and crushers.',
      D: 'NEMA Design D — very high starting torque, high slip (5–13%) for hoists and presses.',
    };

    function markNpStale() {
      if (!npOut || npOut.getAttribute('data-calc-computed') !== 'true') return;
      npOut.className = 'tk-result tk-result--stale';
      npOut.setAttribute('data-calc-stale', 'true');
      npOut.innerHTML = '<strong>Nameplate inputs changed — previous decode cleared.</strong> Press <strong>Decode Nameplate</strong> to update.';
    }

    function runNameplate() {
      npOut.setAttribute('data-calc-computed', 'true');
      npOut.removeAttribute('data-calc-stale');
      var v = num(npCard, 'voltage'), hp = num(npCard, 'hp'), fla = num(npCard, 'fla'), rpm = num(npCard, 'rpm'), hz = num(npCard, 'hz'), sf = num(npCard, 'sf');
      var ins = npCard.querySelector('[name="ins"]').value;
      var enc = npCard.querySelector('[name="enc"]').value;
      var des = npCard.querySelector('[name="des"]').value;
      if (!(v > 0 && hp > 0 && fla > 0 && rpm > 0 && hz > 0 && sf >= 1 && sf <= 1.5)) {
        npOut.className = 'tk-result tk-result--warn';
        npOut.textContent = 'Enter positive Voltage, HP, FLA, RPM, Hz, and Service Factor (1.00–1.50).';
        return;
      }
      var maxSync = (120 * hz) / 2;
      if (rpm > maxSync) {
        npOut.className = 'tk-result tk-result--warn';
        npOut.textContent = 'Base RPM (' + rpm + ') exceeds 2-pole synchronous speed (' + maxSync + ' RPM at ' + hz + ' Hz). Check frequency or RPM.';
        return;
      }
      var poles = 4, sync = (120 * hz) / 4, best = Infinity;
      [2, 4, 6, 8, 10, 12].forEach(function (p) {
        var s = (120 * hz) / p;
        if (s >= rpm && (s - rpm) < best) { best = s - rpm; poles = p; sync = s; }
      });
      var slip = round(((sync - rpm) / sync) * 100, 2);
      var sfAmps = round(fla * sf, 2);
      var olPct = sf >= 1.15 ? 125 : 115;
      var olAmps = round(fla * (olPct / 100), 2);
      var insNote = (ins === 'F' || ins === 'H')
        ? 'Class ' + ins + ' (' + INS_T[ins] + '°C hot-spot) is common on inverter-duty motors — still confirm explicit NEMA MG 1 Part 31 rating on nameplate.'
        : 'Class ' + ins + ' (' + INS_T[ins] + '°C) is generally NOT rated for VFD PWM dv/dt spikes without OEM verification or an output dV/dt filter.';
      var coolNote = enc === 'XP'
        ? 'HAZARDOUS LOCATION STOP — verify explicit UL/CSA inverter-duty rating & thermal interlocks before connecting to any VFD.'
        : (enc === 'TENV'
          ? 'TENV has no shaft fan — still confirm OEM continuous-duty turndown torque rating.'
          : 'Verify minimum continuous cooling speed for TEFC/ODP motors below 30 Hz under constant-torque load.');
      npOut.className = 'tk-result' + (enc === 'XP' ? ' tk-result--danger' : '');
      npOut.innerHTML = metricsHtml([
        ['Inferred Poles', poles + ' Poles'],
        ['Sync Speed', round(sync, 1) + ' RPM'],
        ['Full-Load Slip', slip + '%'],
        ['Service-Factor Amps', sfAmps + ' A'],
        ['NEC 430.32 Max Trip', olAmps + ' A (' + olPct + '%)'],
        ['Max Winding Temp', INS_T[ins] + ' °C (Class ' + ins + ')'],
      ], 'Ns = (120 × f) / P, SF Amps = FLA × SF') +
        '<ul class="oem-checks" style="margin-top:10px">' +
        '<li><strong>Overload Setting Rule:</strong> Set VFD / adjustable overload relay FLA to <strong>100% nameplate FLA (' + fla + ' A)</strong> — never dial the ' + olPct + '% max trip number into an adjustable relay.</li>' +
        '<li><strong>Enclosure:</strong> ' + esc(ENC_M[enc]) + '</li>' +
        '<li><strong>Torque Design:</strong> ' + esc(DES_M[des]) + '</li>' +
        '<li><strong>Insulation / VFD:</strong> ' + esc(insNote) + ' ' + esc(coolNote) + '</li></ul>';
      track('toolkit_nameplate_decoded', { enclosure: enc, insulation: ins });
    }
    npCard.querySelectorAll('input, select').forEach(function (el) {
      el.addEventListener('input', markNpStale);
      el.addEventListener('change', markNpStale);
    });
    if (npBtn) npBtn.addEventListener('click', runNameplate);
  }

  /* ---- Templates Copy Plain-Text ---- */
  document.querySelectorAll('[data-template-card]').forEach(function (card) {
    var copyBtn = card.querySelector('[data-tpl-copy]');
    var statusEl = card.querySelector('[data-tpl-copy-status]');
    if (!copyBtn) return;
    copyBtn.addEventListener('click', function () {
      var title = card.querySelector('h2') ? card.querySelector('h2').textContent : 'Maintenance Worksheet';
      var lines = ['=== ' + title + ' ==='];
      card.querySelectorAll('[data-tpl-field]').forEach(function (ta) {
        var lbl = ta.getAttribute('data-tpl-field');
        var val = (ta.value || '').trim() || '(not entered)';
        lines.push(lbl + ': ' + val);
      });
      lines.push('--- Verification Checklist ---');
      card.querySelectorAll('[data-tpl-check]').forEach(function (cb) {
        lines.push('[' + (cb.checked ? 'x' : ' ') + '] ' + cb.getAttribute('data-tpl-check'));
      });
      var text = lines.join('\n');
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          if (statusEl) statusEl.textContent = 'Copied plain-text summary to clipboard.';
        }).catch(function () {
          if (statusEl) statusEl.textContent = 'Copy blocked by browser — select text or click Print / Save PDF.';
        });
      } else if (statusEl) {
        statusEl.textContent = 'Clipboard unavailable — use Print / Save PDF.';
      }
      track('toolkit_template_copied', { template: card.getAttribute('data-template-card') });
    });
  });

  /* ---- Machine Passport Live QR Builder ---- */
  var mpRoot = document.querySelector('[data-machine-passport]');
  if (mpRoot) {
    var mpBtn = mpRoot.querySelector('[data-mp-update]');
    var qrImg = mpRoot.querySelector('[data-mp-qr-img]');
    var mpStale = mpRoot.querySelector('[data-mp-stale]');
    function updatePassport(onReady) {
      ['tag', 'name', 'location', 'model', 'electrical', 'manual', 'spares'].forEach(function (field) {
        var inp = mpRoot.querySelector('[name="' + field + '"]');
        var out = mpRoot.querySelector('[data-mp-out="' + field + '"]');
        if (inp && out) out.textContent = inp.value.trim() || '—';
      });
      var urlInp = mpRoot.querySelector('[name="qrUrl"]');
      var nextSrc = null;
      if (urlInp && qrImg) {
        var raw = (urlInp.value || '').trim();
        var safeUrl = /^https?:\/\//i.test(raw) ? raw : 'https://factorylm.com/toolkit/fault-lookup';
        nextSrc = '/api/toolkit/qr?text=' + encodeURIComponent(safeUrl);
      }
      if (mpStale) mpStale.classList.add('is-hidden');
      track('toolkit_machine_passport_updated', {});
      if (nextSrc && qrImg && qrImg.getAttribute('src') !== nextSrc) {
        if (typeof onReady === 'function') {
          var done = false;
          var finish = function () { if (!done) { done = true; onReady(); } };
          qrImg.addEventListener('load', finish, { once: true });
          qrImg.addEventListener('error', finish, { once: true });
          setTimeout(finish, 900);
        }
        qrImg.src = nextSrc;
      } else if (typeof onReady === 'function') {
        onReady();
      }
    }
    mpRoot._syncPassportBeforePrint = function (cb) {
      if (mpStale && !mpStale.classList.contains('is-hidden')) {
        updatePassport(cb);
      } else {
        cb();
      }
    };
    mpRoot.querySelectorAll('input').forEach(function (inp) {
      inp.addEventListener('input', function () {
        if (mpStale) mpStale.classList.remove('is-hidden');
      });
    });
    if (mpBtn) mpBtn.addEventListener('click', function () { updatePassport(); });
  }

  /* ---- Permission-Based Segmented Email Subscription ---- */
  document.querySelectorAll('[data-toolkit-subscribe]').forEach(function (form) {
    var statusEl = form.querySelector('[data-subscribe-status]');
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var emailEl = form.querySelector('[name="email"]');
      var segEl = form.querySelector('[name="segment"]');
      var conEl = form.querySelector('[name="consent"]');
      var params = new URLSearchParams(window.location.search);
      var cachedUtms = {};
      try { cachedUtms = JSON.parse(sessionStorage.getItem('flm-utms-v1') || '{}') || {}; } catch (err) {}
      var payload = {
        email: emailEl ? emailEl.value.trim() : '',
        segment: segEl ? segEl.value : '',
        consent: Boolean(conEl && conEl.checked),
        source_tool: form.getAttribute('data-source-tool') || 'toolkit',
        utm_source: params.get('utm_source') || cachedUtms.utm_source || visitMeta.first_utm_source || null,
        utm_medium: params.get('utm_medium') || cachedUtms.utm_medium || null,
        utm_campaign: params.get('utm_campaign') || cachedUtms.utm_campaign || null,
        utm_content: params.get('utm_content') || cachedUtms.utm_content || null,
        utm_term: params.get('utm_term') || cachedUtms.utm_term || null,
      };
      if (statusEl) statusEl.textContent = 'Saving preference…';
      fetch('/api/toolkit/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
        .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, data: d }; }); })
        .then(function (res) {
          if (!statusEl) return;
          if (!res.ok) {
            statusEl.textContent = (res.data && res.data.errors ? res.data.errors.join(' ') : 'Please check your email, equipment focus, and consent box.');
            return;
          }
          statusEl.textContent = res.data.message || 'Subscribed. Every brief includes a one-click unsubscribe link.';
          form.reset();
        })
        .catch(function () {
          if (statusEl) statusEl.textContent = 'Could not reach subscription endpoint right now. All free tools remain available without signing up.';
        });
    });
  });
})();
