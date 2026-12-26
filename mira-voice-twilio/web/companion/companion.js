/* MIRA Voice Mobile Companion client logic.
 * - Signed HttpOnly cookie pairing ONLY (zero ?t= URL tokens).
 * - Auto-resumes an active cookie session on reload/pull-to-refresh.
 * - Monotonic snapshot merge guard (job_revision + safety_version).
 * - 15 s performance.now() SSE watchdog + < 15 s tab-return [inert] resync.
 * - D7 Verified OEM Manual Citation card + strict dual view separation.
 * - Owner controls: edit, confirm, share-shift, approve-management,
 *   generate shift/management reader codes, and independent audience revocation.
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
    lastReaderCode: "",
    lastMgmtReaderCode: "",
    eventSource: null,
    watchdogTimer: null,
    revoked: false,
  };

  const els = {
    body: document.body,
    topbarMeta: document.getElementById("topbar-meta"),
    connPill: document.getElementById("conn-pill"),
    pairSection: document.getElementById("pair-section"),
    pairHeading: document.getElementById("pair-heading"),
    pairHint: document.getElementById("pair-hint"),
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
    pillContentState: document.getElementById("pill-content-state"),
    pillShiftState: document.getElementById("pill-shift-state"),
    pillMgmtState: document.getElementById("pill-mgmt-state"),
    releaseStateMeta: document.getElementById("release-state-meta"),
    editObsInput: document.getElementById("edit-obs-input"),
    btnEditSave: document.getElementById("btn-edit-save"),
    btnConfirmContent: document.getElementById("btn-confirm-content"),
    btnShareShift: document.getElementById("btn-share-shift"),
    btnApproveManagement: document.getElementById("btn-approve-management"),
    btnRevokeShift: document.getElementById("btn-revoke-shift"),
    btnRevokeManagement: document.getElementById("btn-revoke-management"),
    btnReaderClaimCode: document.getElementById("btn-reader-claim-code"),
    readerCodePanel: document.getElementById("reader-code-panel"),
    readerCodeValue: document.getElementById("reader-code-value"),
    readerCodeMeta: document.getElementById("reader-code-meta"),
    btnCopyReaderCode: document.getElementById("btn-copy-reader-code"),
    btnMgmtReaderCode: document.getElementById("btn-management-reader-code"),
    mgmtReaderCodePanel: document.getElementById("management-reader-code-panel"),
    mgmtReaderCodeValue: document.getElementById("management-reader-code-value"),
    mgmtReaderCodeMeta: document.getElementById("management-reader-code-meta"),
    btnCopyMgmtReaderCode: document.getElementById("btn-copy-management-reader-code"),
    ownerMgmtPreview: document.getElementById("owner-management-preview"),
    ownerMgmtPreviewBadge: document.getElementById("owner-mgmt-preview-badge"),
    ownerMgmtPreviewEmpty: document.getElementById("owner-mgmt-preview-empty"),
    ownerMgmtPreviewList: document.getElementById("owner-mgmt-preview-list"),
    ownerActionStatus: document.getElementById("owner-action-status"),
    techView: document.getElementById("tech-passdown-view"),
    techObsList: document.getElementById("tech-obs-list"),
    techWithdrawalNote: document.getElementById("tech-withdrawal-note"),
    mgmtView: document.getElementById("management-summary-view"),
    mgmtFindingsList: document.getElementById("mgmt-findings-list"),
    citationsList: document.getElementById("d7-citations-list"),
  };

  function configureJoinCopy() {
    const joinMode = els.body.getAttribute("data-join-mode") || "owner";
    if (joinMode === "reader") {
      if (els.pairHeading) els.pairHeading.textContent = "Open Shared Field Sheet";
      if (els.pairHint) {
        els.pairHint.textContent = "Enter the 6-digit code shared by the technician.";
      }
    }
  }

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

  function humanSafetyLabel(rawName, tier, hazardActive) {
    const normalized = String(rawName || "").toUpperCase();
    if (normalized === "HAZARD_TERMINAL" || tier >= 3) {
      return "Emergency Safety Hold";
    }
    if (normalized === "HAZARD_ISOLATION_REQUIRED" || hazardActive || tier >= 2) {
      return "Safety Hold — Isolation Required";
    }
    if (tier === 1 || normalized.includes("CAUTION") || normalized.includes("WARN")) {
      return "Safety Caution";
    }
    return "Standard Safety Check";
  }

  function humanScopeLabel(scope) {
    const s = String(scope || "").toLowerCase();
    if (s === "component" || s === "equipment") return "Equipment Check";
    if (s === "incident") return "Call Note";
    return "Field Note";
  }

  function humanRoleLabel(role, view) {
    if (role === "owner") return "Your Field Sheet";
    if (view === "management_summary" || role === "management_reader") {
      return "Management Report (Read-Only)";
    }
    return "Next Shift Passdown (Read-Only)";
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
    els.safetyTierLabel.textContent = humanSafetyLabel(
      header.safety_tier_name,
      state.lastSafetyTier,
      hazardActive
    );
    els.safetyVersionLabel.textContent = `Rev ${Math.max(state.lastJobRevision, incomingRev)}`;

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

  function buildMetaCell(labelText, valueText) {
    const cell = document.createElement("div");
    cell.className = "citation-meta-cell";

    const label = document.createElement("span");
    label.className = "citation-meta-label";
    label.textContent = labelText;

    const value = document.createElement("span");
    value.className = "citation-meta-value";
    value.textContent = valueText || "—";

    cell.appendChild(label);
    cell.appendChild(value);
    return cell;
  }

  function formatOfficialPdfUrl(rawUrl, printedPage) {
    if (!rawUrl || typeof rawUrl !== "string") return "";
    const trimmed = rawUrl.trim();
    if (!trimmed) return "";
    if (trimmed.includes("#page=")) return trimmed;
    const pageNum = Number(printedPage);
    if (Number.isInteger(pageNum) && pageNum > 0) {
      return `${trimmed}#page=${pageNum}`;
    }
    return trimmed;
  }

  function renderCitations(citations) {
    els.citationsList.textContent = "";
    if (!Array.isArray(citations) || citations.length === 0) {
      const empty = document.createElement("p");
      empty.className = "citation-empty";
      empty.textContent =
        "No verified manual citation yet. MIRA only displays citations backed by an official OEM publication ID, revision, and page number.";
      els.citationsList.appendChild(empty);
      return;
    }

    for (const c of citations) {
      const card = document.createElement("article");
      card.className = "citation-card";

      const top = document.createElement("div");
      top.className = "citation-top";

      const title = document.createElement("strong");
      title.className = "citation-title";
      const vendorModel = [c.vendor, c.model].filter(Boolean).join(" ") || "Verified OEM Manual";
      title.textContent = vendorModel;
      top.appendChild(title);

      if (c.fault_code) {
        const faultBadge = document.createElement("span");
        faultBadge.className = "pill mono";
        faultBadge.setAttribute("data-state", "warn");
        faultBadge.textContent = `Fault ${c.fault_code}`;
        top.appendChild(faultBadge);
      }
      card.appendChild(top);

      const metaGrid = document.createElement("div");
      metaGrid.className = "citation-meta-grid";
      metaGrid.appendChild(buildMetaCell("Publication", c.manual_number));
      metaGrid.appendChild(buildMetaCell("Revision", c.manual_revision));
      metaGrid.appendChild(
        buildMetaCell("Page", c.printed_page ? `p. ${c.printed_page}` : "—")
      );
      card.appendChild(metaGrid);

      if (c.summary) {
        const summary = document.createElement("p");
        summary.className = "citation-summary";
        summary.textContent = c.summary;
        card.appendChild(summary);
      }

      const pdfUrl = formatOfficialPdfUrl(c.official_pdf_url, c.printed_page);
      if (pdfUrl) {
        const link = document.createElement("a");
        link.className = "citation-link";
        link.href = pdfUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        const pageSuffix = c.printed_page ? ` (Page ${c.printed_page})` : "";
        link.textContent = `Open Official OEM PDF${pageSuffix}`;
        card.appendChild(link);
      }

      els.citationsList.appendChild(card);
    }
  }

  function updateOwnerGuidance(rs) {
    const contentConfirmed = rs.content_confirmation_state === "confirmed";
    const shiftShared = rs.shift_share_state === "shared";
    const mgmtApproved = rs.management_approval_state === "approved";

    if (els.pillContentState) {
      els.pillContentState.textContent = contentConfirmed ? "1. Notes Confirmed" : "1. Draft Notes";
      els.pillContentState.setAttribute("data-state", contentConfirmed ? "ok" : "warn");
    }
    if (els.pillShiftState) {
      els.pillShiftState.textContent = shiftShared ? "2. Shift: Shared" : "2. Shift: Private";
      els.pillShiftState.setAttribute("data-state", shiftShared ? "ok" : "off");
    }
    if (els.pillMgmtState) {
      els.pillMgmtState.textContent = mgmtApproved ? "3. Mgmt: Approved" : "3. Mgmt: Private";
      els.pillMgmtState.setAttribute("data-state", mgmtApproved ? "ok" : "off");
    }

    // Highlight the single clearest next action in each step
    if (els.btnConfirmContent) {
      els.btnConfirmContent.classList.toggle("primary", !contentConfirmed);
      els.btnConfirmContent.classList.toggle("confirmed-btn", contentConfirmed);
      els.btnConfirmContent.textContent = contentConfirmed
        ? "Passdown Confirmed"
        : "Confirm Passdown";
    }
    if (els.btnShareShift) {
      els.btnShareShift.classList.toggle("primary", contentConfirmed && !shiftShared);
      els.btnShareShift.classList.toggle("confirmed-btn", shiftShared);
    }
    if (els.btnReaderClaimCode) {
      els.btnReaderClaimCode.classList.toggle("primary", shiftShared);
    }
    if (els.btnApproveManagement) {
      els.btnApproveManagement.classList.toggle("primary", contentConfirmed && !mgmtApproved);
      els.btnApproveManagement.classList.toggle("confirmed-btn", mgmtApproved);
    }
    if (els.btnMgmtReaderCode) {
      els.btnMgmtReaderCode.classList.toggle("primary", mgmtApproved);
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
    const parts = [eq.confirmed_vendor, eq.confirmed_model, eq.confirmed_code].filter(Boolean);
    els.equipmentIdentity.textContent = parts.length ? parts.join(" · ") : "Not identified yet";
    const unitRaw = String(eq.physical_unit || "").trim();
    els.equipmentUnit.textContent =
      unitRaw && unitRaw.toUpperCase() !== "UNCONFIRMED"
        ? `Location / Unit: ${unitRaw}`
        : "Location / Unit: Not named yet";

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
      updateOwnerGuidance(rs);
      renderOwnerManagementPreview(snapshot.management_preview);
    } else if (els.ownerControls) {
      els.ownerControls.classList.add("hidden");
    }

    // Strict dual view separation (Technician Passdown vs Management Summary).
    if (snapshot.view === "management_summary") {
      els.techView.classList.add("hidden");
      els.mgmtView.classList.remove("hidden");
      els.techObsList.textContent = "";
      els.techWithdrawalNote.classList.add("hidden");
      els.techWithdrawalNote.textContent = "";

      els.mgmtFindingsList.textContent = "";
      const findings = Array.isArray(snapshot.verified_findings) ? snapshot.verified_findings : [];
      if (findings.length === 0) {
        const emptyLi = document.createElement("li");
        emptyLi.className = "obs-empty";
        emptyLi.textContent = "No verified findings recorded at the approved management revision.";
        els.mgmtFindingsList.appendChild(emptyLi);
      } else {
        for (const item of findings) {
          const li = document.createElement("li");
          li.className = "obs-item";

          const tag = document.createElement("span");
          tag.className = "obs-item-tag";
          tag.textContent = "Verified Finding";

          const txt = document.createElement("span");
          txt.className = "obs-item-text";
          txt.textContent = item.text;

          li.appendChild(tag);
          li.appendChild(txt);
          els.mgmtFindingsList.appendChild(li);
        }
      }
    } else {
      els.mgmtView.classList.add("hidden");
      els.techView.classList.remove("hidden");
      els.mgmtFindingsList.textContent = "";

      els.techObsList.textContent = "";
      const obs = Array.isArray(snapshot.observations) ? snapshot.observations : [];
      if (obs.length === 0) {
        const emptyLi = document.createElement("li");
        emptyLi.className = "obs-empty";
        emptyLi.textContent = "No field observations recorded yet.";
        els.techObsList.appendChild(emptyLi);
      } else {
        for (const item of obs) {
          const li = document.createElement("li");
          li.className = "obs-item";

          const tag = document.createElement("span");
          tag.className = "obs-item-tag";
          tag.textContent = humanScopeLabel(item.scope);

          const txt = document.createElement("span");
          txt.className = "obs-item-text";
          txt.textContent = item.text;

          li.appendChild(tag);
          li.appendChild(txt);
          els.techObsList.appendChild(li);
        }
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
    els.topbarMeta.textContent = humanRoleLabel(snapshot.role, snapshot.view);
    return true;
  }

  function renderOwnerManagementPreview(preview) {
    if (!els.ownerMgmtPreview) return;
    const isApproved = Boolean(preview && preview.approved);
    if (!isApproved) {
      if (els.ownerMgmtPreviewBadge) {
        els.ownerMgmtPreviewBadge.textContent = "Not Approved";
        els.ownerMgmtPreviewBadge.setAttribute("data-state", "off");
      }
      if (els.ownerMgmtPreviewEmpty) {
        els.ownerMgmtPreviewEmpty.textContent = "Not yet approved for management.";
        els.ownerMgmtPreviewEmpty.classList.remove("hidden");
      }
      if (els.ownerMgmtPreviewList) {
        els.ownerMgmtPreviewList.textContent = "";
        els.ownerMgmtPreviewList.classList.add("hidden");
      }
      if (els.mgmtReaderCodePanel) {
        els.mgmtReaderCodePanel.classList.add("hidden");
      }
      return;
    }

    if (els.ownerMgmtPreviewBadge) {
      els.ownerMgmtPreviewBadge.textContent = `Approved · rev ${preview.approved_rev}`;
      els.ownerMgmtPreviewBadge.setAttribute("data-state", "ok");
    }
    const findings = Array.isArray(preview.verified_findings) ? preview.verified_findings : [];
    if (els.ownerMgmtPreviewList) {
      els.ownerMgmtPreviewList.textContent = "";
      if (findings.length === 0) {
        els.ownerMgmtPreviewList.classList.add("hidden");
        if (els.ownerMgmtPreviewEmpty) {
          els.ownerMgmtPreviewEmpty.textContent =
            "Approved for management (no verified findings recorded at this revision).";
          els.ownerMgmtPreviewEmpty.classList.remove("hidden");
        }
      } else {
        if (els.ownerMgmtPreviewEmpty) {
          els.ownerMgmtPreviewEmpty.classList.add("hidden");
        }
        for (const item of findings) {
          const li = document.createElement("li");
          li.className = "obs-item";
          li.textContent = item.text;
          els.ownerMgmtPreviewList.appendChild(li);
        }
        els.ownerMgmtPreviewList.classList.remove("hidden");
      }
    }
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
    setConnState("Stale — Resyncing", "warn");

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
      } else {
        setConnState("Stale — Resyncing", "warn");
      }
    } catch (_err) {
      setConnState("Stale — Resyncing", "warn");
    } finally {
      clearTimeout(timer);
    }
  }

  function humanActionMessage(pathSuffix) {
    if (pathSuffix === "edit") return "Field note saved.";
    if (pathSuffix === "confirm") {
      return "Passdown confirmed. You can now share with the next shift or approve a management summary.";
    }
    if (pathSuffix === "share-shift") {
      return "Shared with next shift. Tap 'Get Shift Code' to hand off a 6-digit code.";
    }
    if (pathSuffix === "approve-management-report") {
      return "Management summary approved. Tap 'Get Management Code' to share.";
    }
    if (pathSuffix === "revoke") return "Access revoked.";
    return "Updated.";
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
      setOwnerStatus(data.message || data.detail || "Action could not be completed.");
      return { ok: false, status: resp.status, data };
    }
    setOwnerStatus(humanActionMessage(pathSuffix));
    await resyncSnapshot();
    return { ok: true, status: resp.status, data };
  }

  async function generateReaderClaimCode() {
    if (!state.jobId || state.revoked) return null;
    const resp = await fetch(
      `/api/field/sheets/${encodeURIComponent(state.jobId)}/reader-claim-code`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "shift_reader" }),
      }
    );
    const data = await resp.json().catch(() => ({ detail: `http_${resp.status}` }));
    if (!resp.ok) {
      setOwnerStatus(
        data.message || data.detail || "Confirm and share with next shift before generating a code."
      );
      return { ok: false, status: resp.status, data };
    }

    const code = String(data.code || "");
    state.lastReaderCode = code;
    if (els.readerCodeValue) {
      els.readerCodeValue.textContent = code || "------";
    }
    if (els.readerCodeMeta) {
      els.readerCodeMeta.textContent = "Single-use 6-digit code · valid for 15 minutes";
    }
    if (els.readerCodePanel) {
      els.readerCodePanel.classList.remove("hidden");
    }
    if (els.btnCopyReaderCode) {
      els.btnCopyReaderCode.textContent = "Copy Code";
    }
    setOwnerStatus("Shift code ready. Share this 6-digit code with the incoming technician.");
    return { ok: true, status: resp.status, data };
  }

  async function generateManagementReaderCode() {
    if (!state.jobId || state.revoked) return null;
    const resp = await fetch(
      `/api/field/sheets/${encodeURIComponent(state.jobId)}/management-reader-code`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
      }
    );
    const data = await resp.json().catch(() => ({ detail: `http_${resp.status}` }));
    if (!resp.ok) {
      setOwnerStatus(
        data.message || data.detail || "Approve the Management Summary first before generating a code."
      );
      return { ok: false, status: resp.status, data };
    }

    const code = String(data.code || "");
    state.lastMgmtReaderCode = code;
    if (els.mgmtReaderCodeValue) {
      els.mgmtReaderCodeValue.textContent = code || "------";
    }
    if (els.mgmtReaderCodeMeta) {
      els.mgmtReaderCodeMeta.textContent = "Single-use 6-digit code · valid for 15 minutes";
    }
    if (els.mgmtReaderCodePanel) {
      els.mgmtReaderCodePanel.classList.remove("hidden");
    }
    if (els.btnCopyMgmtReaderCode) {
      els.btnCopyMgmtReaderCode.textContent = "Copy Code";
    }
    setOwnerStatus("Management code ready. Shares verified findings only.");
    return { ok: true, status: resp.status, data };
  }

  async function copyCodeToClipboard(code, buttonEl) {
    if (!code || code === "------") return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(code);
      } else {
        const tmp = document.createElement("textarea");
        tmp.value = code;
        tmp.setAttribute("readonly", "");
        tmp.style.position = "absolute";
        tmp.style.left = "-9999px";
        document.body.appendChild(tmp);
        tmp.select();
        document.execCommand("copy");
        document.body.removeChild(tmp);
      }
      if (buttonEl) {
        buttonEl.textContent = "Copied!";
        setTimeout(() => {
          buttonEl.textContent = "Copy Code";
        }, 2000);
      }
    } catch (_err) {
      setOwnerStatus("Copy failed — read the 6-digit code directly from the panel.");
    }
  }

  async function copyReaderCode() {
    const code = state.lastReaderCode || (els.readerCodeValue && els.readerCodeValue.textContent) || "";
    await copyCodeToClipboard(code, els.btnCopyReaderCode);
  }

  async function copyManagementReaderCode() {
    const code =
      state.lastMgmtReaderCode ||
      (els.mgmtReaderCodeValue && els.mgmtReaderCodeValue.textContent) ||
      "";
    await copyCodeToClipboard(code, els.btnCopyMgmtReaderCode);
  }

  function startWatchdog() {
    if (state.watchdogTimer) clearInterval(state.watchdogTimer);
    state.lastEventPerfMs = performance.now();
    state.watchdogTimer = setInterval(() => {
      if (state.revoked || !state.jobId) return;
      if (performance.now() - state.lastEventPerfMs > WATCHDOG_TIMEOUT_MS) {
        setConnState("Stale — Resyncing", "warn");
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
        setConnState("Stale — Resyncing", "warn");
      }
    };
  }

  async function tryResumeExistingSession() {
    const joinMode = els.body.getAttribute("data-join-mode") || "owner";
    try {
      const resp = await fetch(`/api/field/session?mode=${encodeURIComponent(joinMode)}`, {
        method: "GET",
        credentials: "same-origin",
      });
      if (!resp.ok) return;
      const data = await resp.json();
      if (data && data.authenticated && data.job_id) {
        state.jobId = data.job_id;
        state.role = data.role;
        els.pairSection.classList.add("hidden");
        startWatchdog();
        await resyncSnapshot();
        connectStream();
      }
    } catch (_err) {
      // stay on join screen
    }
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

  if (els.btnReaderClaimCode) {
    els.btnReaderClaimCode.addEventListener("click", async () => {
      await generateReaderClaimCode();
    });
  }

  if (els.btnCopyReaderCode) {
    els.btnCopyReaderCode.addEventListener("click", async () => {
      await copyReaderCode();
    });
  }

  if (els.btnMgmtReaderCode) {
    els.btnMgmtReaderCode.addEventListener("click", async () => {
      await generateManagementReaderCode();
    });
  }

  if (els.btnCopyMgmtReaderCode) {
    els.btnCopyMgmtReaderCode.addEventListener("click", async () => {
      await copyManagementReaderCode();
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
            : err.detail || "Invalid or expired code. Ask MIRA for a fresh code.";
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

  configureJoinCopy();
  tryResumeExistingSession();

  // Expose pure helpers for deterministic testing if needed.
  window.MiraCompanion = {
    WATCHDOG_TIMEOUT_MS,
    RESYNC_TIMEOUT_MS,
    mergeSnapshot,
    resyncSnapshot,
    handleSessionRevoked,
    postOwnerAction,
    generateReaderClaimCode,
    generateManagementReaderCode,
    state,
  };
})();
