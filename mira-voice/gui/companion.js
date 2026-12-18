/* FactoryLM MIRA Voice Field Companion Client (Spec v1.1 §4 & F4)
 * - Scrubs capability token from URL query string via history.replaceState to prevent shoulder/referrer leaks.
 * - Maintains WHATWG SSE stream with Last-Event-ID recovery and 15-second heartbeat expiry watchdog.
 * - Immediately hides and sets [inert] on active troubleshooting steps upon disconnect, heartbeat expiry, or hazard hold.
 * - Keeps pending idempotent writes visually marked "Pending retry (not saved)" until server commit returns.
 */
(() => {
  const root = document.getElementById("companion-root");
  if (!root) return;

  const jobId = root.dataset.jobId || "";
  const shortCode = root.dataset.shortCode || "";
  let heartbeatExpiresAtMs = Number(root.dataset.heartbeatExpiresAtMs || "0");
  let hazardActive = root.dataset.hazardActive === "true";
  let safetyVersion = Number(root.dataset.safetyVersion || "1");
  let sseConnected = true;

  const url = new URL(window.location.href);
  const queryToken = url.searchParams.get("t") || "";
  if (queryToken) {
    url.searchParams.delete("t");
    window.history.replaceState({}, document.title, url.pathname + (url.search ? url.search : ""));
  }
  const capToken = queryToken || root.dataset.sessionToken || "";

  const staleBanner = document.getElementById("stale-connection-banner");
  const hazardBanner = document.getElementById("hazard-hold-banner");
  const activeStepSection = document.getElementById("active-step-section");
  const liveStatus = document.getElementById("companion-live-status");
  const obsList = document.getElementById("observation-ledger-list");

  function syncSafetyAndConnectionUI() {
    const nowMs = Date.now();
    const stale = !sseConnected || (heartbeatExpiresAtMs > 0 && nowMs >= heartbeatExpiresAtMs);
    if (hazardBanner) {
      hazardBanner.hidden = !hazardActive;
    }
    if (staleBanner) {
      staleBanner.hidden = hazardActive || !stale;
    }
    if (activeStepSection) {
      const suppressActions = hazardActive || stale;
      activeStepSection.hidden = suppressActions;
      if (suppressActions) {
        activeStepSection.setAttribute("inert", "");
      } else {
        activeStepSection.removeAttribute("inert");
      }
    }
  }

  function renderObservations(entries) {
    if (!obsList || !Array.isArray(entries)) return;
    obsList.textContent = "";
    for (const item of entries) {
      const li = document.createElement("li");
      if (item.active === false) {
        li.className = "fl-superseded";
      }
      const badge = item.ui_display_state === "saved" ? "[Saved]" : "[Pending retry — not yet saved]";
      li.textContent = `${badge} ${item.text || ""}${item.supersedes ? ` (supersedes ${item.supersedes})` : ""}`;
      obsList.appendChild(li);
    }
  }

  if (jobId && capToken && typeof window.EventSource === "function") {
    const esUrl = `/api/field/sheets/${encodeURIComponent(jobId)}/events?code=${encodeURIComponent(shortCode)}&t=${encodeURIComponent(capToken)}`;
    const es = new window.EventSource(esUrl);

    es.addEventListener("snapshot", (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (Number(data.safety_version || 0) >= safetyVersion) {
          safetyVersion = Number(data.safety_version || safetyVersion);
          hazardActive = Boolean(data.hazard_active);
          heartbeatExpiresAtMs = Number(data.heartbeat_expires_at_ms || (Date.now() + 15000));
          sseConnected = true;
          if (Array.isArray(data.history) && data.history.length > 0) {
            renderObservations(data.history);
          }
          syncSafetyAndConnectionUI();
        }
      } catch (_err) {
        sseConnected = false;
        syncSafetyAndConnectionUI();
      }
    });

    es.addEventListener("heartbeat", (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (Number(data.safety_version || 0) >= safetyVersion) {
          safetyVersion = Number(data.safety_version || safetyVersion);
          hazardActive = Boolean(data.hazard_active);
          heartbeatExpiresAtMs = Number(data.heartbeat_expires_at_ms || (Date.now() + 15000));
          sseConnected = true;
          syncSafetyAndConnectionUI();
        }
      } catch (_err) {
        /* ignore malformed heartbeat */
      }
    });

    es.onerror = () => {
      sseConnected = false;
      syncSafetyAndConnectionUI();
    };
  }

  window.setInterval(syncSafetyAndConnectionUI, 2000);
  syncSafetyAndConnectionUI();

  const noteForm = document.getElementById("field-note-form");
  if (noteForm) {
    noteForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const input = document.getElementById("field-note-text");
      if (!input || !input.value.trim()) return;
      const idemKey = `note-${Date.now()}`;
      if (liveStatus) {
        liveStatus.textContent = "Pending retry — note staged locally and not yet saved to server.";
      }
      try {
        const resp = await window.fetch(`/api/field/sheets/${encodeURIComponent(jobId)}/observations`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Mira-Capability": capToken,
          },
          body: JSON.stringify({
            short_code: shortCode,
            idempotency_key: idemKey,
            text: input.value.trim(),
          }),
        });
        if (!resp.ok) {
          if (liveStatus) {
            liveStatus.textContent = "Pending retry — server did not confirm save.";
          }
          return;
        }
        const body = await resp.json();
        if (Array.isArray(body.history)) {
          renderObservations(body.history);
        }
        input.value = "";
        if (liveStatus) {
          liveStatus.textContent = "Saved observation to durable job record.";
        }
      } catch (_err) {
        if (liveStatus) {
          liveStatus.textContent = "Pending retry — connection interrupted; write is NOT saved yet.";
        }
      }
    });
  }
})();
