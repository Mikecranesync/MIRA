"use client";

import { useEffect, useState } from "react";
import { API_BASE } from "@/lib/config";
import Link from "next/link";
import { ChevronLeft } from "lucide-react";

type Me = {
  name: string;
  email: string;
  role: string;
  status: string;
  plan?: string | null;
  tenantId: string;
};

const STATUS_LABEL: Record<string, string> = {
  admin: "Admin",
  approved: "Approved",
  trial: "Trial",
  pending: "Pending",
  expired: "Expired",
};

const PLAN_LABEL: Record<string, string> = {
  technician_free: "Free Tech Pocket ($0/mo)",
  solo_tech: "Solo Tech ($29/mo)",
  plant_team: "Plant Team ($499/mo)",
  enterprise: "Enterprise",
};

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between py-3 border-b" style={{ borderColor: "var(--border)" }}>
      <span className="text-sm" style={{ color: "var(--foreground-muted)" }}>{label}</span>
      <span className="text-sm font-medium" style={{ color: "var(--foreground)" }}>{value}</span>
    </div>
  );
}

export default function OrganizationSettingsPage() {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [portalBusy, setPortalBusy] = useState(false);
  const [portalError, setPortalError] = useState<string | null>(null);

  useEffect(() => {
    fetch(`${API_BASE}/api/me/`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: Me | null) => setMe(d))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  async function openBillingPortal() {
    setPortalBusy(true);
    setPortalError(null);
    try {
      const res = await fetch(`${API_BASE}/api/billing/portal/`, {
        method: "POST",
        headers: { Accept: "application/json" },
      });
      const body = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
      if (!res.ok || !body.url) {
        setPortalError(body.error ?? "No active Stripe subscription found for this account.");
        return;
      }
      window.location.assign(body.url);
    } catch {
      setPortalError("Could not reach billing portal. Please try again.");
    } finally {
      setPortalBusy(false);
    }
  }

  const planDisplay = me
    ? `${me.plan ? (PLAN_LABEL[me.plan] ?? me.plan) : "Standard"} · ${STATUS_LABEL[me.status] ?? me.status}`
    : "—";

  return (
    <div className="min-h-full" style={{ backgroundColor: "var(--background)" }}>
      <div className="sticky top-0 z-20 border-b" style={{ backgroundColor: "var(--surface-0)", borderColor: "var(--border)" }}>
        <div className="px-4 md:px-6 py-3">
          <Link href="/settings" className="inline-flex items-center gap-1 text-xs mb-1" style={{ color: "var(--foreground-muted)" }}>
            <ChevronLeft className="w-3.5 h-3.5" /> Settings
          </Link>
          <h1 className="text-base font-semibold" style={{ color: "var(--foreground)" }}>Organization</h1>
        </div>
      </div>

      <div className="px-4 md:px-6 py-4 max-w-2xl mx-auto">
        {loading ? (
          <p className="text-sm" style={{ color: "var(--foreground-subtle)" }}>Loading…</p>
        ) : (
          <div className="card p-4">
            <Row label="Workspace ID" value={me?.tenantId ?? "—"} />
            <Row label="Plan / status" value={planDisplay} />
            <Row label="Primary contact" value={me?.email ?? "—"} />
            <div className="pt-4 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={openBillingPortal}
                disabled={portalBusy}
                data-cta="settings-billing-portal"
                className="px-3.5 py-2 rounded-lg text-sm font-medium text-white bg-blue-600 hover:bg-blue-500 disabled:opacity-60 transition-colors"
              >
                {portalBusy ? "Opening billing portal…" : "Manage subscription & billing"}
              </button>
              <Link
                href="/upgrade"
                className="text-sm font-medium text-blue-400 hover:text-blue-300"
              >
                Compare plans →
              </Link>
            </div>
            {portalError && (
              <p className="pt-2 text-xs text-amber-400" role="alert">
                {portalError}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
