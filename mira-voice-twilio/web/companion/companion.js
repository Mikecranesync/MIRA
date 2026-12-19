/* MIRA Voice Mobile Companion client logic.
 * - Signed HttpOnly cookie pairing ONLY (zero ?t= URL tokens).
 * - Monotonic snapshot merge guard (job_revision + safety_version).
 * - 15 s performance.now() SSE watchdog + < 15 s tab-return [inert] resync.
 * - D7 Manual citation card + strict dual view separation (§8.1.1 vs §8.1.2).
 * - Owner controls: edit, confirm (E12), share-shift (E13a), approve-management (E13b), revoke.
 * - MIRA NEVER authorizes equipment restart.
 */
(() => {
  "use strict";

  const WATCHDOG_TIMEOUT_MS = 15000;
  const RESYNC_TIMEOUT_MS = 12000; // strictly < 15 s tab-return resync budget

  const state = {
    jobId: null,
    role: null,
    lastJobRevision: -1,
    lastSafetyVersion: -1,
    lastSafetyTier: 0,
    lastEventPerfMs: 0,
    eventSource: null,
    watchdogTimer: null,
    revoked: false,
  };

  const els = {
    body: document.body,
    topbarMeta: document.getElementById("topbar-meta"),
    connPill: document.getElementById("conn-pill"),
    pairSection: document.getElementById("pair-section"),
    pairForm: document.getElementById("pair-form"),
    pairInput: document.getElementById("pair-code-input"),
    pairError: document.getElementById("pair-error"),
    revokedBanner: document.getElementById("revoked-banner"),
    sheetContainer: document.getElementById("sheet-container"),
    safetyBanner: document.getElementById("safety-banner"),
    safetyTierLabel: document.getElementById("safety-tier-label"),
    safetyVersionLabel: document.getElementById("safety-version-label"),
    safetyStatusPill: document.getElementById("safety-status-pill"),
    equipmentUnit: document.getElementById("equipment-unit"),
    equipmentIdentity: document.getElementById("equipment-identity"),
    ownerControls: document.getElementById("owner-controls"),
    releaseStateMeta: document.getElementById("release-state-meta"),
    editObsInput: document.getElementById("edit-obs-input"),
    btnEditSave: document.getElementById("btn-edit-save"),
    btnConfirmContent: document.getElementById("btn-confirm-content"),
    btnShareShift: document.getElementById("btn-share-shift"),
    btnApproveManagement: document.getElementById("btn-approve-management"),
    btnRevokeShift: document.getElementById("btn-revoke-shift"),
    btnRevokeManagement: document.getElementById("btn-revoke-management"),
    ownerActionStatus: document.getElementById("owner-action-status"),
    techView: document.getElementById("tech-passdown-view"),
    techObsList: document.getElementById("tech-obs-list"),
    techWithdrawalNote: document.getElementById("tech-withdrawal-note"),
    mgmtView: document.getElementById("management-summary-view"),
    mgmtFindingsList: document.getElementById("mgmt-findings-list"),
    citationsList: document.getElementById("d7-citations-list"),
  };

  function setConnState(label, dataState) {
    if (!els.connPill) return;
    els.connPill.textContent = label;
    els.connPill.setAttribute("data-state", dataState);
  }

  function setOwnerStatus(msg) {
    if (!els.ownerActionStatus) return;
    els.ownerActionStatus.textContent = msg;
    els.ownerActionStatus.classList.remove("hidden");
  }

  function safetyStateToken(tier, hazardActive) {
    if (hazardActive || tier >= 2) return "fault";
    if (tier >= 1) return "warn";
    return "ok";
  }

  function applySafetyHeader(header) {
    if (!header) return;
    const incomingVer = Number(header.safety_version ?? 0);
    const incomingTier = Number(header.safety_tier ?? 0);
    const incomingRev = Number(header.job_revision ?? 0);

    // Monotonic safety guard: never downgrade safety_version or safety_tier.
    if (incomingVer < state.lastSafetyVersion) {
      return;
    }
    state.lastSafetyVersion = Math.max(state.lastSafetyVersion, incomingVer);
    state.lastSafetyTier = Math.max(state.lastSafetyTier, incomingTier);

    const hazardActive = Boolean(header.hazard_active);
    const token = safetyStateToken(state.lastSafetyTier, hazardActive);
    els.safetyBanner.setAttribute("data-state", token);
    els.safetyTierLabel.textContent = header.safety_tier_name || `TIER_${state.lastSafetyTier}`;
    els.safetyVersionLabel.textContent = `v${state.lastSafetyVersion} · rev ${Math.max(
      state.lastJobRevision,
      incomingRev
    )}`;

    // MIRA NEVER authorizes equipment restart.
    if (hazardActive || state.lastSafetyTier >= 2) {
      els.safetyStatusPill.textContent = "HOLD — Do Not Restart";
      els.safetyStatusPill.setAttribute("data-state", "fault");
    } else if (state.lastSafetyTier === 1) {
      els.safetyStatusPill.textContent = "WARN — Verify Isolation";
      els.safetyStatusPill.setAttribute("data-state", "warn");
    } else {
      els.safetyStatusPill.textContent = "No Restart Authority — Follow Site LOTO";
      els.safetyStatusPill.setAttribute("data-state", "warn");
    }
  }

  function renderCitations(citations) {
    els.citationsList.textContent = "";
    if (!Array.isArray(citations) || citations.length === 0) {
      const empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent = "No verified OEM manual citations attached yet.";
      els.citationsList.appendChild(empty);
      return;
    }
    for (const c of citations) {
      const card = document.createElement("article");
      card.className = "citation-card";

      const title = document.createElement("strong");
      title.textContent = `${c.vendor} ${c.model} — Fault ${c.fault_code}`;
      card.appendChild(title);

      const meta = document.createElement("div");
      meta.className = "muted mono";
      meta.textContent = `Manual ${c.manual_number} (Rev ${c.manual_revision}) · p. ${c.printed_page}`;
      card.appendChild(meta);

      const summary = document.createElement("p");
      summary.textContent = c.summary || "";
      card.appendChild(summary);

      if (c.official_pdf_url) {
        const link = document.createElement("a");
        link.className = "citation-link";
        link.href = c.official_pdf_url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = "Open Official OEM PDF";
        card.appendChild(link);
      }
      els.citationsList.appendChild(card);
    }
  }

  /**
   * Monotonic snapshot merge guard:
   * Rejects stale snapshots where job_revision < lastJobRevision,
   * while always upgrading safety_header monotonically.
   */
  function mergeSnapshot(snapshot) {
    if (!snapshot || state.revoked) return false;

    const header = snapshot.safety_header || {};
    const incomingRev = Number(header.job_revision ?? snapshot.pinned_rev ?? 0);
    const incomingSafetyVer = Number(header.safety_version ?? 0);

    if (incomingSafetyVer > state.lastSafetyVersion) {
      applySafetyHeader(header);
    }
    if (incomingRev < state.lastJobRevision) {
      return false;
    }

    state.lastJobRevision = incomingRev;
    applySafetyHeader(header);

    const eq = snapshot.equipment || {};
    els.equipmentUnit.textContent = `Unit: ${eq.physical_unit || "UNCONFIRMED"}`;
    const parts = [eq.confirmed_vendor, eq.confirmed_model, eq.confirmed_code].filter(Boolean);
    els.equipmentIdentity.textContent = parts.length ? parts.join(" · ") : "UNCONFIRMED";

    // Owner controls visibility & release status
    if (snapshot.role === "owner" && els.ownerControls) {
      els.ownerControls.classList.remove("hidden");
      const rs = snapshot.release_state || {};
      if (els.releaseStateMeta) {
        els.releaseStateMeta.textContent =
          `Content: ${rs.content_confirmation_state || "unconfirmed_draft"} (rev ${rs.confirmed_content_rev ?? "-"}) · ` +
          `Shift: ${rs.shift_share_state || "not_shared"} (rev ${rs.shift_shared_rev ?? "-"}) · ` +
          `Mgmt: ${rs.management_approval_state || "not_approved"} (rev ${rs.approved_management_rev ?? "-"})`;
      }
    } else if (els.ownerControls) {
      els.ownerControls.classList.add("hidden");
    }

    // Strict dual view separation (§8.1.1 Technician Passdown vs §8.1.2 Management Summary).
    if (snapshot.view === "management_summary") {
      els.techView.classList.add("hidden");
      els.mgmtView.classList.remove("hidden");
      els.techObsList.textContent = "";
      els.techWithdrawalNote.classList.add("hidden");
      els.techWithdrawalNote.textContent = "";

      els.mgmtFindingsList.textContent = "";
      const findings = Array.isArray(snapshot.verified_findings) ? snapshot.verified_findings : [];
      for (const item of findings) {
        const li = document.createElement("li");
        li.className = "obs-item";
        li.textContent = `[rev ${item.rev}] ${item.text}`;
        els.mgmtFindingsList.appendChild(li);
      }
    } else {
      els.mgmtView.classList.add("hidden");
      els.techView.classList.remove("hidden");
      els.mgmtFindingsList.textContent = "";

      els.techObsList.textContent = "";
      const obs = Array.isArray(snapshot.observations) ? snapshot.observations : [];
      for (const item of obs) {
        const li = document.createElement("li");
        li.className = "obs-item";
        li.textContent = `[${item.scope} · rev ${item.rev}] ${item.text}`;
        els.techObsList.appendChild(li);
      }

      if (snapshot.retired_equipment_note) {
        els.techWithdrawalNote.textContent = snapshot.retired_equipment_note;
        els.techWithdrawalNote.classList.remove("hidden");
      } else {
        els.techWithdrawalNote.textContent = "";
        els.techWithdrawalNote.classList.add("hidden");
      }
    }

    renderCitations(snapshot.citations || []);
    els.sheetContainer.classList.remove("hidden");
    els.topbarMeta.textContent = `Job ${snapshot.job_id} · ${snapshot.role} · pinned rev ${snapshot.pinned_rev}`;
    return true;
  }

  function handleSessionRevoked() {
    state.revoked = true;
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
    if (state.watchdogTimer) {
      clearInterval(state.watchdogTimer);
      state.watchdogTimer = null;
    }
    els.sheetContainer.inert = true;
    els.sheetContainer.classList.add("hidden");
    els.techObsList.textContent = "";
    els.mgmtFindingsList.textContent = "";
    els.revokedBanner.classList.remove("hidden");
    setConnState("Revoked", "fault");
  }

  async function resyncSnapshot() {
    if (!state.jobId || state.revoked) return;
    els.sheetContainer.inert = true;
    setConnState("Resyncing", "warn");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RESYNC_TIMEOUT_MS);
    try {
      const resp = await fetch(`/api/field/sheets/${encodeURIComponent(state.jobId)}/snapshot`, {
        method: "GET",
        credentials: "same-origin",
        signal: controller.signal,
      });
      if (resp.status === 403 || resp.status === 401) {
        handleSessionRevoked();
        return;
      }
      if (resp.ok) {
        const data = await resp.json();
        mergeSnapshot(data);
        state.lastEventPerfMs = performance.now();
        els.sheetContainer.inert = false;
        setConnState("Live", "ok");
      }
    } catch (_err) {
      setConnState("Stale", "warn");
    } finally {
      clearTimeout(timer);
    }
  }

  async function postOwnerAction(pathSuffix, bodyObj) {
    if (!state.jobId || state.revoked) return null;
    const resp = await fetch(
      `/api/field/sheets/${encodeURIComponent(state.jobId)}/${pathSuffix}`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyObj),
      }
    );
    const data = await resp.json().catch(() => ({ detail: `http_${resp.status}` }));
    if (!resp.ok) {
      setOwnerStatus(`Error (${resp.status}): ${data.detail || data.message || "action failed"}`);
      return { ok: false, status: resp.status, data };
    }
    setOwnerStatus(`OK (${pathSuffix}): rev ${data.job_revision ?? state.lastJobRevision}`);
    await resyncSnapshot();
    return { ok: true, status: resp.status, data };
  }

  function startWatchdog() {
    if (state.watchdogTimer) clearInterval(state.watchdogTimer);
    state.lastEventPerfMs = performance.now();
    state.watchdogTimer = setInterval(() => {
      if (state.revoked || !state.jobId) return;
      if (performance.now() - state.lastEventPerfMs > WATCHDOG_TIMEOUT_MS) {
        setConnState("Watchdog Resync", "warn");
        resyncSnapshot();
        connectStream();
      }
    }, 2000);
  }

  function connectStream() {
    if (!state.jobId || state.revoked) return;
    if (state.eventSource) {
      state.eventSource.close();
    }
    const es = new EventSource(`/api/field/sheets/${encodeURIComponent(state.jobId)}/stream`);
    state.eventSource = es;

    const onFrame = (ev) => {
      state.lastEventPerfMs = performance.now();
      setConnState("Live", "ok");
      try {
        const parsed = JSON.parse(ev.data);
        applySafetyHeader(parsed);
        if (ev.type === "snapshot" && parsed.data) {
          mergeSnapshot(parsed.data);
          els.sheetContainer.inert = false;
        } else if (ev.type === "session_revoked") {
          handleSessionRevoked();
        } else if (
          ev.type === "safety_hold_updated" ||
          ev.type === "equipment_confirmed" ||
          ev.type === "observation_recorded" ||
          ev.type === "citation_verified" ||
          ev.type === "content_confirmed" ||
          ev.type === "release_state_changed"
        ) {
          resyncSnapshot();
        }
      } catch (_err) {
        // ignore malformed frame
      }
    };

    for (const evtName of [
      "snapshot",
      "safety_hold_updated",
      "equipment_confirmed",
      "observation_recorded",
      "citation_verified",
      "content_confirmed",
      "release_state_changed",
      "heartbeat",
      "session_revoked",
    ]) {
      es.addEventListener(evtName, onFrame);
    }

    es.onerror = () => {
      if (!state.revoked) {
        setConnState("Reconnecting", "warn");
      }
    };
  }

  // < 15 s tab-return [inert] resync
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.jobId && !state.revoked) {
      resyncSnapshot();
    }
  });

  if (els.btnEditSave) {
    els.btnEditSave.addEventListener("click", async () => {
      const text = (els.editObsInput.value || "").trim();
      if (!text) return;
      const res = await postOwnerAction("edit", {
        expected_rev: Math.max(0, state.lastJobRevision),
        text,
      });
      if (res && res.ok) {
        els.editObsInput.value = "";
      }
    });
  }

  if (els.btnConfirmContent) {
    els.btnConfirmContent.addEventListener("click", async () => {
      await postOwnerAction("confirm", {
        expected_rev: Math.max(0, state.lastJobRevision),
      });
    });
  }

  if (els.btnShareShift) {
    els.btnShareShift.addEventListener("click", async () => {
      await postOwnerAction("share-shift", {
        expected_rev: Math.max(0, state.lastJobRevision),
      });
    });
  }

  if (els.btnApproveManagement) {
    els.btnApproveManagement.addEventListener("click", async () => {
      await postOwnerAction("approve-management-report", {
        expected_rev: Math.max(0, state.lastJobRevision),
      });
    });
  }

  if (els.btnRevokeShift) {
    els.btnRevokeShift.addEventListener("click", async () => {
      await postOwnerAction("revoke", { audience: "shift" });
    });
  }

  if (els.btnRevokeManagement) {
    els.btnRevokeManagement.addEventListener("click", async () => {
      await postOwnerAction("revoke", { audience: "management" });
    });
  }

  if (els.pairForm) {
    els.pairForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      els.pairError.classList.add("hidden");
      const code = (els.pairInput.value || "").trim();
      const joinMode = els.body.getAttribute("data-join-mode") || "owner";
      const purpose = joinMode === "reader" ? "reader_claim" : "owner_pair";

      const resp = await fetch("/api/field/pair", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, purpose }),
      });

      if (!resp.ok) {
        const err = await resp.json().catch(() => ({ detail: "Pairing failed" }));
        els.pairError.textContent =
          resp.status === 429
            ? "Too many attempts. Please wait 15 minutes before retrying."
            : err.detail || "Invalid pairing code.";
        els.pairError.classList.remove("hidden");
        return;
      }

      const data = await resp.json();
      state.jobId = data.job_id;
      state.role = data.role;
      els.pairSection.classList.add("hidden");
      startWatchdog();
      await resyncSnapshot();
      connectStream();
    });
  }

  // Expose pure helpers for deterministic testing if needed.
  window.MiraCompanion = {
    WATCHDOG_TIMEOUT_MS,
    RESYNC_TIMEOUT_MS,
    mergeSnapshot,
    resyncSnapshot,
    handleSessionRevoked,
    postOwnerAction,
    state,
  };
})();
