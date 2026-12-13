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

  function propagateUtms() {
    var utms = readUtms();
    var keys = Object.keys(utms);
    if (!keys.length) return;
    document.querySelectorAll('a[href]').forEach(function (link) {
      var href = link.getAttribute('href');
      if (!href || href.indexOf('mailto:') === 0 || href.indexOf('tel:') === 0 || href.indexOf('#') === 0) return;
      var resolved;
      try { resolved = new URL(href, window.location.origin); } catch (e) { return; }
      if (!isAttributionTarget(resolved)) return;
      var changed = false;
      keys.forEach(function (key) {
        if (!resolved.searchParams.has(key)) {
          resolved.searchParams.set(key, utms[key]);
          changed = true;
        }
      });
      if (!changed) return;
      if (href.indexOf('/') === 0 && resolved.origin === window.location.origin) {
        link.setAttribute('href', resolved.pathname + resolved.search + resolved.hash);
      } else {
        link.setAttribute('href', resolved.toString());
      }
    });
  }

  propagateUtms();

})();
