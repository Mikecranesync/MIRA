/**
 * Option B pricing and plan-specific checkout.
 *
 * Served by the canonical marketing-next adapter on GET /pricing ONLY when
 * PLG_CHECKOUT_ENABLED=1 (or "true"). When PLG_CHECKOUT_ENABLED is off (default),
 * /pricing keeps its prior redirect-to-demo behavior so production stays untouched
 * until Mike tests checkout end-to-end on staging and flips the flag.
 *
 * Uses the shared factorylm-next-assets design tokens and stylesheets — no ad-hoc
 * landing chrome, no unproven CMMS/connector claims.
 */

export interface OptionBPricingOptions {
  /** Optional `?checkout=` query param value (`cancelled`, `error`, etc.). */
  readonly checkoutStatus?: string | null;
  /**
   * Which paid plans have a Stripe price configured. A plan without one gets a
   * "Talk to us" link instead of a checkout button that could only fail.
   * Omitted = no plan is purchasable (fail safe).
   */
  readonly purchasable?: { readonly soloTech?: boolean; readonly plantTeam?: boolean };
}

function planAction(purchasable: boolean | undefined, plan: "solo-tech" | "plant-team", label: string, buttonClass: string): string {
  const slug = plan.replace("-", "_");
  if (purchasable) {
    return `<a class="btn ${buttonClass} btn-block" href="/api/checkout/session?product=${plan}" data-cta="checkout_${slug}">Choose ${label}</a>`;
  }
  const subject = encodeURIComponent(`FactoryLM ${label}`);
  return `<a class="btn ${buttonClass} btn-block" href="mailto:mike@factorylm.com?subject=${subject}" data-cta="talk_to_us_${slug}">Talk to us</a>`;
}

function statusBanner(status: string | null | undefined): string {
  if (status === "cancelled") {
    return `<div class="plg-notice" role="status" data-checkout-status="cancelled"><strong>Checkout cancelled.</strong> No charge was made. You can start free or return to your chosen plan anytime.</div>`;
  }
  if (status === "error") {
    return `<div class="plg-notice plg-notice--warn" role="alert" data-checkout-status="error"><strong>Checkout couldn&rsquo;t start right now.</strong> Stripe checkout may not be configured on this environment yet. Try again in a moment or email <a href="mailto:mike@factorylm.com?subject=FactoryLM%20Plant%20Team%20Checkout">mike@factorylm.com</a>.</div>`;
  }
  return "";
}

export function renderOptionBPricingHtml(options: OptionBPricingOptions = {}): string {
  const banner = statusBanner(options.checkoutStatus);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="index, follow">
<title>Pricing · Free, Solo Tech, Plant Team and Connected Pilot · FactoryLM</title>
<meta name="description" content="Start free with MIRA, keep equipment notebooks as a solo technician, or share plant knowledge across shifts.">
<link rel="icon" href="/factorylm-next-assets/favicon.svg" type="image/svg+xml">
<meta name="theme-color" content="#0B1220">
<link rel="stylesheet" href="/factorylm-next-assets/assets/mira-workspace-tokens.css">
<link rel="stylesheet" href="/factorylm-next-assets/styles.css">
<link rel="stylesheet" href="/factorylm-next-assets/next.css?v=8d920f251c4a">
<link rel="canonical" href="https://factorylm.com/pricing">
<meta property="og:type" content="website">
<meta property="og:title" content="Pricing · Free, Solo Tech, Plant Team and Connected Pilot · FactoryLM">
<meta property="og:description" content="Start free with MIRA, keep equipment notebooks as a solo technician, or share plant knowledge across shifts.">
<meta property="og:url" content="https://factorylm.com/pricing">
<meta property="og:image" content="https://factorylm.com/factorylm-next-assets/assets/og-image.jpg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="A maintenance technician with a tablet beside a conveyor drive on a factory floor (AI-generated illustration)">
<meta property="og:site_name" content="FactoryLM">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Pricing · Free, Solo Tech, Plant Team and Connected Pilot · FactoryLM">
<meta name="twitter:description" content="Start free with MIRA, keep equipment notebooks as a solo technician, or share plant knowledge across shifts.">
<meta name="twitter:image" content="https://factorylm.com/factorylm-next-assets/assets/og-image.jpg">
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Organization","@id":"https://factorylm.com/#organization","name":"FactoryLM","legalName":"Michael J. Harper, doing business as FactoryLM","url":"https://factorylm.com/","logo":"https://factorylm.com/factorylm-next-assets/favicon.svg","email":"mike@factorylm.com","founder":{"@type":"Person","name":"Mike Harper","jobTitle":"Founder & CEO"},"sameAs":["https://www.linkedin.com/company/factorylm","https://github.com/Mikecranesync","https://www.youtube.com/@FactoryLM_AI"]},{"@type":"WebSite","@id":"https://factorylm.com/#website","name":"FactoryLM","url":"https://factorylm.com/","publisher":{"@id":"https://factorylm.com/#organization"}},{"@type":"SoftwareApplication","@id":"https://factorylm.com/mira#software","name":"MIRA","alternateName":"Maintenance Intelligence Resource Agent","applicationCategory":"BusinessApplication","operatingSystem":"Web","url":"https://factorylm.com/mira","publisher":{"@id":"https://factorylm.com/#organization"},"offers":[{"@type":"Offer","name":"Free","price":"0","priceCurrency":"USD","url":"https://factorylm.com/free-technicians"},{"@type":"Offer","name":"Solo Tech","price":"29","priceCurrency":"USD","url":"https://factorylm.com/pricing"},{"@type":"Offer","name":"Plant Team","price":"499","priceCurrency":"USD","url":"https://factorylm.com/pricing"}]}]}</script>
<style>
.plg-notice{max-width:52rem;margin:0 auto 24px;padding:14px 18px;border:1px solid var(--border-hi,rgba(255,255,255,.16));border-inline-start:4px solid var(--accent,#FF6B1A);border-radius:10px;background:var(--surface,#131A2B);color:var(--text,#F8FAFC);font-size:15px;line-height:1.5}
.plg-notice--warn{border-inline-start-color:#f0a000}
.plg-notice a{color:inherit;text-decoration:underline}
.plg-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--fl-workspace-space-4);max-width:78rem;margin:0 auto}
@media (max-width:1080px){.plg-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:600px){.plg-grid{grid-template-columns:1fr}}
.plg-card{display:flex;flex-direction:column;gap:18px;padding:30px 28px;border:1px solid var(--border,rgba(255,255,255,.12));border-radius:16px;background:var(--surface,#131A2B)}
.plg-card--featured{border-color:var(--accent,#FF6B1A);box-shadow:0 0 0 1px var(--accent,#FF6B1A)}
.plg-badge{display:inline-flex;align-self:flex-start;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;background:rgba(255,107,26,.14);color:#FF8C4A}
.plg-badge--muted{background:rgba(148,163,184,.14);color:var(--muted,#94A3B8)}
.plg-price{display:flex;align-items:baseline;gap:8px;font-variant-numeric:tabular-nums}
.plg-price__amount{font-size:clamp(1.8rem,3.5vw,2.6rem);font-weight:700;line-height:1;letter-spacing:-.03em}
.plg-price__unit{font-size:15px;color:var(--muted,#94A3B8)}
.plg-list{margin:0;padding:0;list-style:none;display:grid;gap:10px;flex:1 1 auto}
.plg-list li{display:flex;gap:10px;align-items:flex-start;font-size:15px;line-height:1.5}
.plg-list li::before{content:"✓";font-weight:700;color:#2fbf71;flex:0 0 auto}
.plg-actions{display:grid;gap:10px;margin-top:6px}
.plg-foot-note{max-width:60rem;margin:28px auto 0;display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;padding-top:20px;border-top:1px solid var(--border,rgba(255,255,255,.1));font-size:14px;color:var(--muted,#94A3B8)}
.plg-foot-note a{color:inherit;text-decoration:underline;text-underline-offset:3px}
</style>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="nav">
  <div class="wrap nav-inner">
    <a class="logo" href="/" aria-label="FactoryLM home"><svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true"><rect width="28" height="28" rx="7" fill="#FF6B1A"/><path d="M7 20V8h3.2l3.8 6 3.8-6H21v12h-3v-7.2l-4 6.2-4-6.2V20z" fill="#0B1220"/></svg><span>FactoryLM</span></a>
    <nav class="nav-links" aria-label="Primary">
      <a href="/mira">MIRA</a>
      <a href="/pricing" aria-current="page">Pricing</a>
      <a href="/#how-it-works">How it works</a>
      <a href="/about">About</a>
    </nav>
    <div class="nav-cta">
      <a class="link-quiet" href="https://app.factorylm.com/login/">Sign in</a>
      <a class="btn btn-primary btn-sm" href="https://app.factorylm.com/signup/">Start free</a>
      <button class="burger" type="button" data-burger aria-controls="drawer" aria-expanded="false" aria-label="Open menu"><span></span><span></span><span></span></button>
    </div>
  </div>
  <div class="drawer" id="drawer" hidden>
    <a href="/mira">MIRA</a>
    <a href="/pricing">Pricing</a>
    <a href="/#how-it-works">How it works</a>
    <a href="/about">About</a>
    <a href="/equipment">Equipment guides</a>
    <a href="/blog">Blog</a>
    <a href="/security">Security</a>
    <div class="drawer-ctas">
      <a class="btn btn-primary" href="https://app.factorylm.com/signup/">Start free</a>
      <a class="btn btn-ghost" href="/demo">Request a demo</a>
      <a class="btn btn-ghost" href="https://app.factorylm.com/login/">Sign in</a>
    </div>
  </div>
</header>
<main id="main">
<section class="page-hero">
  <div class="wrap narrow">
    <h1>Choose your MIRA plan</h1>
    <p class="lede">Get maintenance help on the floor, keep your own equipment notebooks, or share repair evidence across shifts.</p>
  </div>
</section>
<section class="section tight">
  <div class="wrap">
    ${banner}
    <div class="plg-grid">
      <article class="plg-card" data-plan="free">
        <div>
          <h2>Free</h2>
          <div class="plg-price">
            <span class="plg-price__amount">$0</span>
            <span class="plg-price__unit">Tech Pocket</span>
          </div>
        </div>
        <ul class="plg-list">
          <li>General maintenance AI</li>
          <li>Nameplate identification</li>
          <li>Limited OEM lookups</li>
          <li>Safety interlock for 480V live-work requests</li>
        </ul>
        <p class="fine">Verified work email required. <a href="/terms">Read the terms</a>.</p>
        <div class="plg-actions">
          <a class="btn btn-ghost btn-block" href="https://app.factorylm.com/signup/" data-cta="start_free">Start free</a>
        </div>
      </article>

      <article class="plg-card" data-plan="solo-tech">
        <div>
          <h2>Solo Tech</h2>
          <div class="plg-price">
            <span class="plg-price__amount">$29</span>
            <span class="plg-price__unit">/month</span>
          </div>
        </div>
        <ul class="plg-list">
          <li>Unlimited equipment notebooks</li>
          <li>Offline OEM packs on supported tablets</li>
          <li>Personal shift notes</li>
        </ul>
        <div class="plg-actions">
          ${planAction(options.purchasable?.soloTech, "solo-tech", "Solo Tech", "btn-ghost")}
        </div>
      </article>

      <article class="plg-card plg-card--featured" data-plan="plant-team">
        <span class="plg-badge">Recommended</span>
        <div>
          <h2>Plant Team</h2>
          <div class="plg-price">
            <span class="plg-price__amount">$499</span>
            <span class="plg-price__unit">/month per plant</span>
          </div>
        </div>
        <ul class="plg-list">
          <li>Up to 10 technicians</li>
          <li>Shared plant memory and Automatic Shift Passdown</li>
          <li>Approved asset graph</li>
          <li>Plant manual library</li>
        </ul>
        <div class="plg-actions">
          ${planAction(options.purchasable?.plantTeam, "plant-team", "Plant Team", "btn-primary")}
        </div>
      </article>

      <article class="plg-card" data-plan="connected-pilot">
        <div>
          <h2>Connected Pilot</h2>
          <div class="plg-price">
            <span class="plg-price__amount">$2,500+</span>
            <span class="plg-price__unit">/month</span>
          </div>
        </div>
        <ul class="plg-list">
          <li>Sensorless VFD Load Watch</li>
          <li>Read-only Ignition and UNS connection</li>
          <li>Hands-on onboarding</li>
        </ul>
        <p class="fine">Ask about a pilot.</p>
        <div class="plg-actions">
          <a class="btn btn-ghost btn-block" href="/demo?intent=connected-pilot" data-cta="request_connected_pilot">Request a pilot</a>
        </div>
      </article>
    </div>

    <div class="plg-foot-note">
      <span>MIRA stands alone — no CMMS required. Check answers against the cited OEM page and follow site lockout procedures.</span>
      <span>
        <a href="/api/billing-portal" data-cta="manage_billing">Manage billing</a>
        &nbsp;·&nbsp;
        <a href="/demo" data-cta="request_demo">Multi-plant rollout? Book a 30-min demo</a>
      </span>
    </div>
  </div>
</section>
</main>
<footer class="footer">
  <div class="wrap foot-grid">
    <div class="foot-brand">
      <a class="logo" href="/"><svg width="24" height="24" viewBox="0 0 28 28" aria-hidden="true"><rect width="28" height="28" rx="7" fill="#FF6B1A"/><path d="M7 20V8h3.2l3.8 6 3.8-6H21v12h-3v-7.2l-4 6.2-4-6.2V20z" fill="#0B1220"/></svg><span>FactoryLM</span></a>
      <p>Maintenance intelligence for your digital transformation. Start with your equipment manuals and electrical prints.</p>
      <p class="safety">Informational aid for qualified personnel only. Always verify against the exact OEM manual, follow site OSHA 1910.147 LOTO &amp; NFPA 70E procedures, and verify zero energy (Live-Dead-Live, VFD DC-bus bleed, bled hydraulic/pneumatic pressure, blocked gravity loads). FactoryLM is not affiliated with or endorsed by any OEM.</p>
    </div>
    <div><h4>Product</h4><a href="/mira">MIRA</a><a href="/equipment">Equipment guides</a><a href="/pricing">Pricing</a><a href="/#how-it-works">How it works</a><a href="https://app.factorylm.com/signup/">Start free</a><a href="/blog">Blog</a><a href="/blog/fault-codes">Fault code library</a></div>
    <div><h4>Company</h4><a href="/about">About</a><a href="/demo">Request a demo</a><a href="/status">Status</a></div>
    <div><h4>Trust</h4><a href="/security">Security</a><a href="/trust">Trust center</a><a href="/limitations">Limitations &amp; safety</a></div>
    <div><h4>Legal</h4><a href="/privacy">Privacy</a><a href="/terms">Terms</a></div>
  </div>
  <div class="wrap foot-bottom"><span>© 2026 FactoryLM · Florida, USA</span></div>
</footer>
<script src="/factorylm-next-assets/site.js?v=b218ca6f9825" defer></script>
</body>
</html>
`;
}
