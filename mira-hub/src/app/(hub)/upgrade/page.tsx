"use client";

// Tier names, prices, and checkout URLs MUST match the canonical Option B
// pricing surface in `mira-web/src/factorylm-ui/pricing-plg.ts` (`/pricing`):
//   - Free Tech Pocket: $0/mo (personal 1-seat workspace)
//   - Solo Tech:        $29/mo (personal 1-seat workspace, full exports & manuals)
//   - Plant Team:       $499/mo per plant (multi-seat crew + CMMS & shared history)
//   - Connected Pilot:  $2,500+ (guided line rollout & read-only edge integration)

import { useEffect, useState, useSyncExternalStore } from "react";
import { Factory, Wrench, Users, FlaskConical, Check, LogOut } from "lucide-react";
import { signOut } from "next-auth/react";
import { API_BASE } from "@/lib/config";

const PROD_MARKETING_ORIGIN = "https://factorylm.com";
const STAGING_MARKETING_ORIGIN = "https://staging.factorylm.com";
const BILLING_PORTAL_PATH = `${API_BASE}/api/billing/portal/`;
type BillingAction = "checkout" | "portal" | "unavailable";

const subscribeNoop = () => () => {};

// A staging response must never contain a clickable production checkout,
// even during server rendering or when hydration fails.
function getServerMarketingOrigin(): null {
  return null;
}

function getClientMarketingOrigin(): string | null {
  switch (window.location.origin) {
    case "https://app-staging.factorylm.com":
    case "https://stg.factorylm.com":
      return STAGING_MARKETING_ORIGIN;
    case "https://app.factorylm.com":
      return PROD_MARKETING_ORIGIN;
    default:
      return null;
  }
}

async function readBillingAction(signal?: AbortSignal): Promise<BillingAction> {
  try {
    const response = await fetch(`${BILLING_PORTAL_PATH}?view=status`, {
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal,
    });
    if (!response.ok) return "unavailable";
    const billing = await response.json() as { status?: unknown; plan?: unknown } | null;
    if (!billing || (billing.plan !== null && typeof billing.plan !== "string")) return "unavailable";

    const plan = billing.plan?.trim().toLowerCase();
    const isPaid = plan === "solo_tech" || plan === "solo-tech" || plan === "plant_team" || plan === "plant-team";
    if (billing.status === "approved" && isPaid) return "portal";

    const isFree = plan === "technician_free" || plan === "free";
    if (billing.status === "expired" ||
        (billing.status === "approved" && isFree) ||
        (billing.status === "trial" && (!plan || isFree))) return "checkout";
    return "unavailable";
  } catch {
    return "unavailable";
  }
}

const PLANS = [
  {
    id: "solo-tech",
    tier: "1. Individual",
    name: "Solo Tech",
    price: "$29",
    period: "/mo",
    description: "One technician seat with unlimited equipment manuals, electrical prints, cited answers, and shift passdown exports.",
    highlight: "Most popular for techs",
    color: "#2563EB",
    cta: "Start Solo Tech",
    path: "/api/checkout/session?product=solo-tech",
    icon: Wrench,
    features: [
      "1 technician seat (personal workspace)",
      "Unlimited OEM manuals & electrical prints",
      "Page-cited troubleshooting answers",
      "Shift passdown & job history exports",
      "Read-only — zero PLC writes",
      "Cancel anytime via billing portal",
    ],
  },
  {
    id: "plant-team",
    tier: "2. Whole Plant",
    name: "Plant Team",
    price: "$499",
    period: "/mo per plant",
    description: "Shared plant workspace for your maintenance crew: shared machine notebooks, team invites, and optional CMMS sync.",
    highlight: "Best for maintenance teams",
    color: "#0891B2",
    cta: "Start Plant Team",
    path: "/api/checkout/session?product=plant-team",
    icon: Users,
    features: [
      "Up to 10 technicians & crew invitations",
      "Shared equipment notebooks & shift memory",
      "MIRA stands alone — no CMMS required (optional CMMS sync available)",
      "Page-cited OEM answers with safety checks",
      "Read-only plant architecture",
      "Cancel anytime via billing portal",
    ],
  },
  {
    id: "connected-pilot",
    tier: "3. Guided Rollout",
    name: "Connected Pilot",
    price: "$2,500+",
    period: "/month",
    description: "Hands-on rollout on a production line: manual indexing, read-only edge context, and crew onboarding.",
    highlight: null,
    color: "#7C3AED",
    cta: "Request a pilot",
    path: "/demo?intent=connected-pilot",
    icon: FlaskConical,
    features: [
      "Guided 30-day line onboarding",
      "OEM manual & print library indexing",
      "Read-only edge / PLC context integration",
      "Crew rollout & validation report",
      "Dedicated engineering support",
      "Clear path to Plant Team production",
    ],
  },
];

export default function UpgradePage() {
  const origin = useSyncExternalStore(
    subscribeNoop,
    getClientMarketingOrigin,
    getServerMarketingOrigin,
  );
  const [billingAction, setBillingAction] = useState<BillingAction | "loading">("loading");
  const [pendingAction, setPendingAction] = useState<"plan" | "portal" | null>(null);
  const [portalError, setPortalError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void readBillingAction(controller.signal).then((action) => {
      if (!controller.signal.aborted) setBillingAction(action);
    });
    return () => controller.abort();
  }, []);

  async function openBillingPortal() {
    setPendingAction("portal");
    setPortalError(null);
    try {
      const res = await fetch(BILLING_PORTAL_PATH, {
        method: "POST",
        credentials: "same-origin",
        redirect: "error",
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
      setPendingAction(null);
    }
  }

  async function selectPaidPlan(checkoutPath: string) {
    setPendingAction("plan");
    setPortalError(null);
    // The account can become paid in another tab while this page stays open.
    const action = await readBillingAction();
    setBillingAction(action);
    try {
      if (action === "portal") {
        await openBillingPortal();
      } else if (action === "checkout" && origin) {
        window.location.assign(new URL(checkoutPath, origin).href);
      }
    } finally {
      setPendingAction(null);
    }
  }

  return (
    <div
      className="min-h-screen flex flex-col items-center justify-center px-4 py-12"
      style={{ background: "linear-gradient(135deg, #0F172A 0%, #1E293B 50%, #0F172A 100%)" }}
    >
      <div className="w-full max-w-6xl">
        <div className="text-center mb-10">
          <div
            className="w-16 h-16 rounded-2xl flex items-center justify-center mx-auto mb-6"
            style={{ background: "linear-gradient(135deg, #2563EB, #0891B2)", boxShadow: "0 0 32px rgba(37,99,235,0.4)" }}
          >
            <Factory className="w-8 h-8 text-white" />
          </div>
          <h1 className="text-3xl font-bold text-white mb-3">Upgrade your MIRA workspace</h1>
          <p className="text-slate-400 text-base max-w-xl mx-auto">
            Choose the plan that fits your shift — from a single-seat Solo Tech workspace to a full Plant Team rollout.
          </p>
        </div>

        <div className="grid md:grid-cols-3 gap-6 mb-8">
          {PLANS.map(plan => {
            const Icon = plan.icon;
            const actionClass = "w-full h-11 rounded-lg font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-60 flex items-center justify-center";
            const actionStyle = { background: `linear-gradient(135deg, ${plan.color}, ${plan.color === "#2563EB" ? "#0891B2" : "#2563EB"})` };
            const actionId = `hub-upgrade-${plan.id}`;
            return (
              <div
                key={plan.id}
                className="rounded-2xl border p-6 flex flex-col"
                style={{
                  background: "rgba(26,29,35,0.95)",
                  borderColor: plan.highlight ? "#2563EB" : "rgba(148,163,184,0.15)",
                  boxShadow: plan.highlight ? "0 0 32px rgba(37,99,235,0.2)" : "none",
                }}
              >
                {plan.highlight && (
                  <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold mb-4 self-start"
                    style={{ backgroundColor: "rgba(37,99,235,0.15)", color: "#60A5FA" }}>
                    {plan.highlight}
                  </div>
                )}

                <div className="flex items-center gap-2 mb-2">
                  <Icon className="w-5 h-5" style={{ color: plan.color }} />
                  <span className="text-slate-400 text-xs uppercase tracking-wider">{plan.tier}</span>
                </div>

                <div className="flex items-baseline gap-1 mb-2">
                  <span className="text-4xl font-bold text-white">{plan.price}</span>
                  <span className="text-slate-400 text-sm">{plan.period}</span>
                </div>
                <p className="text-slate-400 text-sm mb-5">{plan.description}</p>

                <ul className="space-y-2.5 mb-6 flex-1">
                  {plan.features.map(f => (
                    <li key={f} className="flex items-start gap-2">
                      <Check className="w-4 h-4 flex-shrink-0 mt-0.5" style={{ color: plan.color }} />
                      <span className="text-sm text-slate-300">{f}</span>
                    </li>
                  ))}
                </ul>

                {plan.id === "connected-pilot" ? (
                  <a
                    href={origin ? `${origin}${plan.path}` : undefined}
                    aria-disabled={!origin}
                    className={actionClass}
                    style={actionStyle}
                    data-cta={actionId}
                  >
                    {plan.cta} →
                  </a>
                ) : (
                  <button
                    type="button"
                    onClick={() => selectPaidPlan(plan.path)}
                    disabled={!origin || pendingAction !== null || billingAction === "loading" || billingAction === "unavailable"}
                    className={actionClass}
                    style={actionStyle}
                    data-cta={actionId}
                  >
                    {billingAction === "portal" ? `${plan.name} in billing portal` : plan.cta} →
                  </button>
                )}
              </div>
            );
          })}
        </div>

        <div className="text-center">
          {billingAction === "loading" && (
            <p role="status" className="text-slate-400 text-sm mb-3">Checking your billing status…</p>
          )}
          {billingAction === "unavailable" && (
            <p role="status" className="text-amber-400 text-sm mb-3">Billing status could not be verified. Refresh the page to try again.</p>
          )}
          <p className="text-slate-500 text-sm mb-3">
            Already subscribed?{" "}
            <button
              type="button"
              onClick={openBillingPortal}
              disabled={pendingAction !== null}
              data-cta="hub-billing-portal"
              className="text-blue-400 hover:text-blue-300 font-medium underline disabled:opacity-60"
            >
              {pendingAction === "portal" ? "Opening billing portal…" : "Manage subscription & billing"}
            </button>
            {" · "}
            <a href={origin ? `${origin}/pricing` : undefined} aria-disabled={!origin} className="text-blue-400 hover:text-blue-300">See full pricing</a>
            {" · "}
            <a href="mailto:mike@factorylm.com" className="text-blue-400 hover:text-blue-300">Contact us</a>
          </p>
          {portalError && (
            <p className="text-amber-400 text-xs mb-3" role="alert">
              {portalError}
            </p>
          )}
          <button
            onClick={() => signOut({ callbackUrl: "/login" })}
            className="inline-flex items-center gap-1.5 text-sm text-slate-500 hover:text-slate-300 transition-colors"
          >
            <LogOut className="w-4 h-4" /> Sign out
          </button>
        </div>
      </div>
    </div>
  );
}
