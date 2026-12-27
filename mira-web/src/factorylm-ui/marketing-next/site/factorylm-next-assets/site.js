/* FactoryLM marketing interactions — vanilla JS, no dependencies */
(function () {
  'use strict';

  /* ---- preview bar dismiss (session only) ---- */
  var bar = document.querySelector('[data-preview-bar]');
  if (bar) {
    try { if (sessionStorage.getItem('flm-preview-bar') === 'hidden') bar.classList.add('is-hidden'); } catch (e) {}
    var close = bar.querySelector('button');
    if (close) close.addEventListener('click', function () {
      bar.classList.add('is-hidden');
      try { sessionStorage.setItem('flm-preview-bar', 'hidden'); } catch (e) {}
    });
  }

  /* ---- mobile drawer ---- */
  var burger = document.querySelector('[data-burger]');
  var drawer = document.getElementById('drawer');
  function setDrawer(open) {
    if (!burger || !drawer) return;
    burger.setAttribute('aria-expanded', open ? 'true' : 'false');
    burger.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
    drawer.classList.toggle('is-open', open);
    drawer.hidden = !open;
  }
  if (burger && drawer) {
    burger.addEventListener('click', function (e) {
      e.stopPropagation();
      setDrawer(burger.getAttribute('aria-expanded') !== 'true');
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && burger.getAttribute('aria-expanded') === 'true') { setDrawer(false); burger.focus(); }
    });
    document.addEventListener('click', function (e) {
      if (burger.getAttribute('aria-expanded') === 'true' && !drawer.contains(e.target) && !burger.contains(e.target)) setDrawer(false);
    });
    drawer.addEventListener('click', function (e) { if (e.target.closest('a')) setDrawer(false); });
    window.addEventListener('resize', function () { if (window.innerWidth > 900) setDrawer(false); });
  }

  /* ---- demo pre-qualifier chips ---- */
  var summary = document.getElementById('demo-summary');
  var groups = document.querySelectorAll('[data-chip-group]');
  function updateSummary() {
    if (!summary) return;
    var emailLink = document.querySelector('[data-demo-email]');
    var emailBase = 'mailto:mike@factorylm.com?subject=FactoryLM%20demo%20request';
    if (emailLink) emailLink.href = emailBase;
    var picks = {};
    groups.forEach(function (g) {
      var name = g.getAttribute('data-chip-group');
      picks[name] = Array.prototype.map.call(g.querySelectorAll('.chip[aria-pressed="true"]'), function (c) { return c.getAttribute('data-value'); });
    });
    var size = picks.size && picks.size[0];
    var brands = picks.brands || [];
    var focus = picks.focus || [];
    if (!size && !brands.length && !focus.length) {
      summary.innerHTML = 'Add optional context for your demo request.';
      return;
    }
    var parts = [];
    parts.push('Demo request for ' + (size ? '<b>' + size + '</b>' : 'my team'));
    if (brands.length) parts.push('using ' + (brands.length > 1 ? '<b>' + brands.slice(0, -1).join(', ') + '</b> and <b>' + brands[brands.length - 1] + '</b> manuals' : 'a <b>' + brands[0] + '</b> manual'));
    var s = parts.join(' ') + '.';
    if (focus.length) s += ' Focus: <b>' + focus.join(', ') + '</b>.';
    s += ' Bring one real question about your equipment manual or electrical prints.';
    summary.innerHTML = s;
    if (emailLink) emailLink.href = emailBase + '&body=' + encodeURIComponent(summary.textContent + '\n\nEquipment and question:\n');
    var note = document.getElementById('demo-note');
    if (note) note.value = summary.textContent;
  }
  groups.forEach(function (g) {
    var single = g.hasAttribute('data-single');
    g.querySelectorAll('.chip').forEach(function (chip) {
      chip.addEventListener('click', function () {
        var on = chip.getAttribute('aria-pressed') === 'true';
        if (single) g.querySelectorAll('.chip').forEach(function (c) { c.setAttribute('aria-pressed', 'false'); });
        chip.setAttribute('aria-pressed', on ? 'false' : 'true');
        updateSummary();
      });
    });
  });
  updateSummary();

  /* ---- cross-subdomain UTM passthrough (factorylm.com -> app.factorylm.com/signup & /demo) ---- */
  var UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
  var UTM_SAFE = /^[A-Za-z0-9._:/-]{1,64}$/;
  var UTM_STORAGE_KEY = 'flm-utms-v1';
  var HUB_HOSTS = { 'app.factorylm.com': true, 'app-staging.factorylm.com': true };

  function sanitizeUtm(raw) {
    if (typeof raw !== 'string') return '';
    var trimmed = raw.trim();
    return UTM_SAFE.test(trimmed) ? trimmed : '';
  }

  function readUtms() {
    var found = {};
    var hasUrlUtm = false;
    try {
      var params = new URLSearchParams(window.location.search || '');
      UTM_KEYS.forEach(function (key) {
        var val = sanitizeUtm(params.get(key));
        if (val) { found[key] = val; hasUrlUtm = true; }
      });
    } catch (e) {}
    if (hasUrlUtm) {
      try { sessionStorage.setItem(UTM_STORAGE_KEY, JSON.stringify(found)); } catch (e) {}
      return found;
    }
    try {
      var cached = JSON.parse(sessionStorage.getItem(UTM_STORAGE_KEY) || '{}');
      if (cached && typeof cached === 'object') {
        UTM_KEYS.forEach(function (key) {
          var val = sanitizeUtm(cached[key]);
          if (val) found[key] = val;
        });
      }
    } catch (e) {}
    return found;
  }

  function isAttributionTarget(targetUrl) {
    if (targetUrl.protocol !== 'https:' && targetUrl.protocol !== 'http:') {
      return false;
    }
    var host = (targetUrl.hostname || '').toLowerCase();
    var path = targetUrl.pathname || '';
    if (HUB_HOSTS[host] && (path.indexOf('/signup') === 0 || path.indexOf('/login') === 0)) {
      return true;
    }
    if (targetUrl.origin === window.location.origin && (path === '/demo' || path === '/demo/')) {
      return true;
    }
    return false;
  }

  // Keep delivery classification independent of an unavailable analytics script.
  function trafficClass() {
    var params = new URLSearchParams(window.location.search);
    var excluded = params.getAll('synthetic').some(function (v) { return /^(1|true)$/i.test(v); })
      || params.getAll('utm_medium').includes('excluded');
    var internal = params.getAll('flm_internal').includes('1');
    try {
      if (excluded) sessionStorage.setItem('flm_excluded', '1');
      if (sessionStorage.getItem('flm_excluded') === '1') excluded = true;
      if (internal) localStorage.setItem('flm_internal', '1');
      else if (params.get('flm_internal') === '0') localStorage.removeItem('flm_internal');
      if (localStorage.getItem('flm_internal') === '1') internal = true;
    } catch (_) {}
    if (excluded || internal || window.navigator?.webdriver ||
        /bot|crawler|spider|headless/i.test(window.navigator?.userAgent || '')) return 'excluded';
    return window.factorylmMeasurement === true ? 'web' : 'unmeasured';
  }
  window.factorylmTrafficClass = trafficClass;

  function propagateUtms() {
    var traffic = trafficClass();
    var utms = readUtms();
    var source = utms.utm_source;
    if (!source && document.referrer) {
      try {
        var host = new URL(document.referrer).hostname;
        if (/^(www\.)?google\.com$/.test(host)) source = 'google';
        if (host === 'chatgpt.com' || host === 'chat.openai.com') source = 'chatgpt';
      } catch (_) {}
    }
    if (source === 'chatgpt.com') source = 'chatgpt';
    if (!['google', 'chatgpt', 'bing', 'youtube', 'linkedin', 'direct'].includes(source)) source = 'direct';
    window.factorylmSource = source;
    if (source !== 'direct' && !utms.utm_source) {
      utms.utm_source = source;
      try { sessionStorage.setItem(UTM_STORAGE_KEY, JSON.stringify(utms)); } catch (_) {}
    }
    var keys = Object.keys(utms);

    document.querySelectorAll('a[href]').forEach(function (link) {
      var href = link.getAttribute('href');
      if (!href || href.indexOf('mailto:') === 0 || href.indexOf('tel:') === 0 || href.indexOf('#') === 0) return;
      var resolved;
      try { resolved = new URL(href, window.location.origin); } catch (e) { return; }
      if (!isAttributionTarget(resolved)) return;
      var changed = false;
      if (link.getAttribute('data-cta') === 'start_free' || link.getAttribute('data-cta') === 'request_demo') {
        resolved.searchParams.set('utm_source', source);
        resolved.searchParams.set('utm_medium', traffic);
        changed = true;
      } else keys.forEach(function (key) {
        if (!resolved.searchParams.has(key)) {
          resolved.searchParams.set(key, utms[key]);
          changed = true;
        }
      });
      if (traffic === 'excluded') {
        resolved.searchParams.set('utm_medium', 'excluded');
        changed = true;
      }
      if (!changed) return;
      if (href.indexOf('/') === 0 && resolved.origin === window.location.origin) {
        link.setAttribute('href', resolved.pathname + resolved.search + resolved.hash);
      } else {
        link.setAttribute('href', resolved.toString());
      }
    });
  }

  propagateUtms();

  /* ---- instant client-side parameter / model filter (zero inline JS) ---- */
  document.querySelectorAll('[data-filter-scope]').forEach(function (scope) {
    var input = scope.querySelector('[data-filter-input]');
    var items = Array.prototype.slice.call(scope.querySelectorAll('[data-filter-item]'));
    var countEl = scope.querySelector('[data-filter-count]');
    var pills = Array.prototype.slice.call(scope.querySelectorAll('[data-mfg-filter]'));
    var activeMfg = 'all';
    var tracked = false;

    function applyFilter() {
      var maxLength = input && input.maxLength > 0 ? input.maxLength : 160;
      var q = (input ? input.value.slice(0, maxLength) : '').trim().toLowerCase();
      var tokens = q ? q.split(/\s+/) : [];
      var shown = 0;
      items.forEach(function (el) {
        var hay = (el.getAttribute('data-search') || el.textContent || '').toLowerCase();
        var mfg = (el.getAttribute('data-mfg') || '').toLowerCase();
        var mfgOk = activeMfg === 'all' || mfg === activeMfg;
        var textOk = tokens.every(function (t) { return hay.indexOf(t) !== -1; });
        var visible = mfgOk && textOk;
        el.classList.toggle('is-filtered-out', !visible);
        if (visible) shown += 1;
      });
      if (countEl) {
        var unit = scope.getAttribute('data-tool') === 'parameter-index' ? 'models' : 'parameters';
        countEl.textContent = shown + ' of ' + items.length + ' ' + unit;
      }
      if (!tracked && (q.length >= 2 || activeMfg !== 'all')) {
        tracked = true;
        if (window.posthog && typeof window.posthog.capture === 'function') {
          window.posthog.capture('guide_filter_used', {
            tool: 'parameter',
            slug: scope.getAttribute('data-slug') || 'parameters',
          });
        }
      }
    }

    if (input) input.addEventListener('input', applyFilter);
    pills.forEach(function (pill) {
      pill.addEventListener('click', function () {
        activeMfg = (pill.getAttribute('data-mfg-filter') || 'all').toLowerCase();
        pills.forEach(function (p) { p.setAttribute('aria-pressed', p === pill ? 'true' : 'false'); });
        applyFilter();
      });
    });
  });
  /* ---- Rosetta Stone interactive drive swap picker & filter (zero inline JS) ---- */
  var swapRoot = document.querySelector('[data-rosetta-swap]');
  var matrixTag = document.getElementById('rosetta-matrix-data');
  if (swapRoot && matrixTag) {
    try {
      var matrix = JSON.parse(matrixTag.textContent || '{}');
      var modelsBySlug = {};
      (matrix.models || []).forEach(function (m) { modelsBySlug[m.slug] = m; });
      var concepts = matrix.concepts || [];
      var indexedPaths = matrix.indexedPaths || {};
      var fromSel = swapRoot.querySelector('[data-swap-from]');
      var toSel = swapRoot.querySelector('[data-swap-to]');
      var flipBtn = swapRoot.querySelector('[data-swap-flip]');
      var filterInput = swapRoot.querySelector('[data-swap-filter]');
      var countEl = swapRoot.querySelector('[data-swap-count]');
      var tbody = swapRoot.querySelector('[data-swap-tbody]');
      var colSrc = swapRoot.querySelector('[data-swap-col-src]');
      var colTgt = swapRoot.querySelector('[data-swap-col-tgt]');
      var unmappedEl = swapRoot.querySelector('[data-swap-unmapped]');
      var permalinkEl = swapRoot.querySelector('[data-swap-permalink]');

      function renderSwapTable(trackEvent) {
        if (!fromSel || !toSel || !tbody) return;
        var src = modelsBySlug[fromSel.value];
        var tgt = modelsBySlug[toSel.value];
        if (!src || !tgt) return;
        if (colSrc) colSrc.textContent = src.exactModel + ' (Source)';
        if (colTgt) colTgt.textContent = tgt.exactModel + ' (Target)';
        var q = (filterInput ? filterInput.value : '').trim().toLowerCase();
        var tokens = q ? q.split(/\s+/) : [];
        var shared = concepts.filter(function (c) {
          var s = src.mappings[c.conceptId];
          var t = tgt.mappings[c.conceptId];
          return s && s.pageRef && t && t.pageRef;
        });
        var unmapped = concepts.length - shared.length;
        tbody.textContent = '';
        var shown = 0;
        shared.forEach(function (c) {
          var s = src.mappings[c.conceptId];
          var t = tgt.mappings[c.conceptId];
          var hay = (c.label + ' ' + c.kind + ' ' + s.code + ' ' + s.title + ' ' + t.code + ' ' + t.title).toLowerCase();
          if (!tokens.every(function (tok) { return hay.indexOf(tok) !== -1; })) return;
          shown += 1;
          var tr = document.createElement('tr');
          var tdC = document.createElement('td');
          var kindSpan = document.createElement('span');
          kindSpan.className = 'badge-kind';
          kindSpan.textContent = c.kind;
          tdC.appendChild(kindSpan);
          tdC.appendChild(document.createElement('br'));
          var lblStrong = document.createElement('strong');
          lblStrong.textContent = c.label;
          tdC.appendChild(lblStrong);
          var tdS = document.createElement('td');
          var sCode = document.createElement('code');
          var sStrong = document.createElement('strong');
          sStrong.textContent = s.code;
          sCode.appendChild(sStrong);
          tdS.appendChild(sCode);
          tdS.appendChild(document.createTextNode(' · ' + s.title));
          var tdT = document.createElement('td');
          var tCode = document.createElement('code');
          var tStrong = document.createElement('strong');
          tStrong.textContent = t.code;
          tCode.appendChild(tStrong);
          tdT.appendChild(tCode);
          tdT.appendChild(document.createTextNode(' · ' + t.title));
          var tdP = document.createElement('td');
          tdP.style.whiteSpace = 'nowrap';
          tdP.style.fontSize = '13px';
          tdP.textContent = s.pageRef + ' ↔ ' + t.pageRef;
          var tdV = document.createElement('td');
          var vSpan = document.createElement('span');
          vSpan.className = 'badge-verified';
          vSpan.textContent = 'Verified';
          tdV.appendChild(vSpan);
          tr.appendChild(tdC);
          tr.appendChild(tdS);
          tr.appendChild(tdT);
          tr.appendChild(tdP);
          tr.appendChild(tdV);
          tbody.appendChild(tr);
        });
        if (countEl) countEl.textContent = shown + ' of ' + shared.length + ' verified equivalents';
        if (unmappedEl) {
          unmappedEl.textContent = 'Showing ' + shared.length + ' verified equivalents (' + unmapped + ' concepts not yet mapped between ' + src.exactModel + ' and ' + tgt.exactModel + '). Need a parameter not listed? Open both manuals in MIRA (free).';
        }
        if (permalinkEl) {
          var pairKey = src.slug < tgt.slug ? src.slug + '|' + tgt.slug : tgt.slug + '|' + src.slug;
          var href = indexedPaths[pairKey];
          permalinkEl.textContent = '';
          if (href) {
            permalinkEl.appendChild(document.createTextNode('Direct canonical swap page: '));
            var a = document.createElement('a');
            a.href = href;
            a.textContent = src.exactModel + ' → ' + tgt.exactModel + ' Swap Guide';
            permalinkEl.appendChild(a);
          }
        }
        if (trackEvent && window.posthog && typeof window.posthog.capture === 'function') {
          window.posthog.capture('swap_pair_selected', { source_slug: src.slug, target_slug: tgt.slug, match_count: shared.length });
        }
      }

      if (fromSel) fromSel.addEventListener('change', function () { renderSwapTable(true); });
      if (toSel) toSel.addEventListener('change', function () { renderSwapTable(true); });
      if (filterInput) filterInput.addEventListener('input', function () { renderSwapTable(false); });
      if (flipBtn) flipBtn.addEventListener('click', function () {
        if (!fromSel || !toSel) return;
        var tmp = fromSel.value;
        fromSel.value = toSel.value;
        toSel.value = tmp;
        renderSwapTable(true);
      });
    } catch (e) {}
  }

})();

(function () {
  var form = document.getElementById('team-demo');
  if (!form) return;
  var submit = form.querySelector('button');
  var status = form.querySelector('[role=status]');
  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    if (submit.disabled || !form.reportValidity()) return;
    submit.disabled = true;
    status.textContent = 'Saving your request…';
    var data = Object.fromEntries(new FormData(form));
    data.consent = form.elements.consent.checked;
    data.lead_source = 'team_demo';
    var query = new URLSearchParams(location.search);
    data.utm_content = query.get('utm_content');
    data.utm_source = window.factorylmSource;
    data.utm_medium = window.factorylmTrafficClass();
    try {
      var response = await fetch(form.action, {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify(data), signal: AbortSignal.timeout(15000)
      });
      var result = await response.json();
      if (!response.ok || result.success !== true || !result.id) throw new Error();
      status.textContent = result.excluded ? 'Test request saved. No follow-up will be sent.' : 'Request saved. Our team will review it before contacting you. No meeting has been booked.';
      form.reset();
    } catch (_) {
      status.textContent = 'We could not confirm your request. Check your details and try again in a minute, or use the calendar below.';
      submit.disabled = false;
    }
    status.focus();
  });
  form.hidden = false;
})();
