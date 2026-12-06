/**
 * Self-serve Option A pricing page (Free Solo Technician + $97/mo Plant / Team Founder rate).
 *
 * Served by the canonical marketing-next adapter on GET /pricing ONLY when
 * PLG_CHECKOUT_ENABLED=1 (or "true"). When PLG_CHECKOUT_ENABLED is off (default),
 * /pricing keeps its prior redirect-to-demo behavior so production stays untouched
 * until Mike tests checkout end-to-end on staging and flips the flag.
 *
 * Uses the shared factorylm-next-assets design tokens and stylesheets — no ad-hoc
 * landing chrome, no unproven CMMS/connector claims.
 */

export interface OptionAPricingOptions {
  /** Optional `?checkout=` query param value (`cancelled`, `error`, etc.). */
  readonly checkoutStatus?: string | null;
}

function statusBanner(status: string | null | undefined): string {
  if (status === "cancelled") {
    return `<div class="plg-notice" role="status" data-checkout-status="cancelled"><strong>Checkout cancelled.</strong> No charge was made. You can start free as an individual technician or return to Plant / Team checkout anytime.</div>`;
  }
  if (status === "error") {
    return `<div class="plg-notice plg-notice--warn" role="alert" data-checkout-status="error"><strong>Checkout couldn&rsquo;t start right now.</strong> Stripe checkout may not be configured on this environment yet. Try again in a moment or email <a href="mailto:mike@factorylm.com?subject=FactoryLM%20Plant%20Team%20Checkout">mike@factorylm.com</a>.</div>`;
  }
  return "";
}

export function renderOptionAPricingHtml(options: OptionAPricingOptions = {}): string {
  const banner = statusBanner(options.checkoutStatus);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="index, follow">
<title>Pricing · Free for Techs, $97/mo Plant Team · FactoryLM</title>
<meta name="description" content="MIRA is free forever for individual maintenance technicians. Upgrade your crew to the $97/mo Plant / Team founder plan with self-serve Stripe billing.">
<link rel="icon" href="/factorylm-next-assets/favicon.svg" type="image/svg+xml">
<meta name="theme-color" content="#0B1220">
<link rel="stylesheet" href="/factorylm-next-assets/assets/mira-workspace-tokens.css">
<link rel="stylesheet" href="/factorylm-next-assets/styles.css">
<link rel="stylesheet" href="/factorylm-next-assets/next.css?v=8d920f251c4a">
<link rel="canonical" href="https://factorylm.com/pricing">
<meta property="og:type" content="website">
<meta property="og:title" content="Pricing · Free for Techs, $97/mo Plant Team · FactoryLM">
<meta property="og:description" content="MIRA is free forever for individual maintenance technicians. Upgrade your crew to the $97/mo Plant / Team founder plan with self-serve Stripe billing.">
<meta property="og:url" content="https://factorylm.com/pricing">
<meta property="og:image" content="https://factorylm.com/factorylm-next-assets/assets/og-image.jpg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="A maintenance technician with a tablet beside a conveyor drive on a factory floor (AI-generated illustration)">
<meta property="og:site_name" content="FactoryLM">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Pricing · Free for Techs, $97/mo Plant Team · FactoryLM">
<meta name="twitter:description" content="MIRA is free forever for individual maintenance technicians. Upgrade your crew to the $97/mo Plant / Team founder plan with self-serve Stripe billing.">
<meta name="twitter:image" content="https://factorylm.com/factorylm-next-assets/assets/og-image.jpg">
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Organization","@id":"https://factorylm.com/#organization","name":"FactoryLM","legalName":"Michael J. Harper, doing business as FactoryLM","url":"https://factorylm.com/","logo":"https://factorylm.com/factorylm-next-assets/favicon.svg","email":"mike@factorylm.com","founder":{"@type":"Person","name":"Mike Harper","jobTitle":"Founder & CEO"},"sameAs":["https://www.linkedin.com/company/factorylm"]},{"@type":"WebSite","@id":"https://factorylm.com/#website","name":"FactoryLM","url":"https://factorylm.com/","publisher":{"@id":"https://factorylm.com/#organization"}},{"@type":"SoftwareApplication","@id":"https://factorylm.com/mira#software","name":"MIRA","alternateName":"Maintenance Intelligence Resource Agent","applicationCategory":"BusinessApplication","operatingSystem":"Web","url":"https://factorylm.com/mira","publisher":{"@id":"https://factorylm.com/#organization"},"offers":[{"@type":"Offer","name":"Solo Technician","price":"0","priceCurrency":"USD","url":"https://factorylm.com/free-technicians"},{"@type":"Offer","name":"Plant / Team (Founder Rate)","price":"97","priceCurrency":"USD","url":"https://factorylm.com/pricing"}]}]}</script>
<style>
.plg-notice{max-width:52rem;margin:0 auto 24px;padding:14px 18px;border:1px solid var(--border-hi,rgba(255,255,255,.16));border-inline-start:4px solid var(--accent,#FF6B1A);border-radius:10px;background:var(--surface,#131A2B);color:var(--text,#F8FAFC);font-size:15px;line-height:1.5}
.plg-notice--warn{border-inline-start-color:#f0a000}
.plg-notice a{color:inherit;text-decoration:underline}
.plg-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:24px;max-width:60rem;margin:0 auto}
@media (max-width:780px){.plg-grid{grid-template-columns:1fr}}
.plg-card{display:flex;flex-direction:column;gap:18px;padding:30px 28px;border:1px solid var(--border,rgba(255,255,255,.12));border-radius:16px;background:var(--surface,#131A2B)}
.plg-card--featured{border-color:var(--accent,#FF6B1A);box-shadow:0 0 0 1px var(--accent,#FF6B1A)}
.plg-badge{display:inline-flex;align-self:flex-start;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;background:rgba(255,107,26,.14);color:#FF8C4A}
.plg-badge--muted{background:rgba(148,163,184,.14);color:var(--muted,#94A3B8)}
.plg-price{display:flex;align-items:baseline;gap:8px;font-variant-numeric:tabular-nums}
.plg-price__amount{font-size:44px;font-weight:700;line-height:1;letter-spacing:-.03em}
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
    <a href="https://factorylm.com/security">Security</a>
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
    <p class="eyebrow">Simple, transparent pricing</p>
    <h1>Free for technicians.<br>$97/mo for your plant team.</h1>
    <p class="lede">Start on the floor with your own OEM manuals at $0 — no trial clock, no credit card. Upgrade when your crew wants a shared workspace and cross-shift passdown.</p>
  </div>
</section>
<section class="section tight">
  <div class="wrap">
    ${banner}
    <div class="plg-grid">
      <article class="plg-card" data-plan="solo-technician">
        <span class="plg-badge plg-badge--muted">Individual technician</span>
        <div>
          <h2 style="margin:0 0 8px">Solo Technician</h2>
          <div class="plg-price">
            <span class="plg-price__amount">$0</span>
            <span class="plg-price__unit">forever · no credit card</span>
          </div>
        </div>
        <p class="muted" style="margin:0">One personal MIRA workspace for one technician. Keep your own manuals, fault lookups, and shift notes in one place.</p>
        <ul class="plg-list">
          <li>Answers grounded in your uploaded OEM manuals &amp; readable PDF electrical prints</li>
          <li>Clickable source-page citations that open straight to the exact page</li>
          <li>Deterministic Shift Passdown &amp; saved fix history on your equipment</li>
          <li>Daylight Floor &amp; Control-Room Dark workspace modes</li>
        </ul>
        <div class="plg-actions">
          <a class="btn btn-ghost btn-block" href="https://app.factorylm.com/signup/" data-cta="start_free">Start free</a>
          <p class="fine" style="margin:0;text-align:center">Verified work email required. <a href="/free-technicians">Read the free-access terms</a>.</p>
        </div>
      </article>

      <article class="plg-card plg-card--featured" data-plan="plant-team">
        <span class="plg-badge">Founder rate · self-serve</span>
        <div>
          <h2 style="margin:0 0 8px">Plant / Team</h2>
          <div class="plg-price">
            <span class="plg-price__amount">$97</span>
            <span class="plg-price__unit">/month per plant</span>
          </div>
        </div>
        <p class="muted" style="margin:0">Shared MIRA workspace for your maintenance crew across shifts. Instant activation via Stripe — cancel anytime.</p>
        <ul class="plg-list">
          <li>Everything in Solo Technician, shared across your crew</li>
          <li>Team invitations &amp; shared OEM manual and print library</li>
          <li>Asset-level Shift Passdown visible to Shift 2 &amp; Shift 3</li>
          <li>Direct Stripe Checkout &amp; self-serve Billing Portal (no sales call required)</li>
        </ul>
        <div class="plg-actions">
          <a class="btn btn-primary btn-block" href="/api/checkout/session" data-cta="checkout_plant_founder">Subscribe — $97/mo</a>
          <p class="fine" style="margin:0;text-align:center">Hosted securely by Stripe. Instant Hub access after checkout.</p>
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
      <p class="safety">Check answers against the cited document. Disconnect power per the equipment manual and lock out per site procedure.</p>
    </div>
    <div><h4>Product</h4><a href="/mira">MIRA</a><a href="/equipment">Equipment guides</a><a href="/pricing">Pricing</a><a href="/#how-it-works">How it works</a><a href="https://app.factorylm.com/signup/">Start free</a><a href="/blog">Blog</a><a href="/blog/fault-codes">Fault code library</a></div>
    <div><h4>Company</h4><a href="/about">About</a><a href="/demo">Request a demo</a><a href="https://factorylm.com/status">Status</a></div>
    <div><h4>Trust</h4><a href="https://factorylm.com/security">Security</a><a href="https://factorylm.com/trust">Trust center</a><a href="/limitations">Limitations &amp; safety</a></div>
    <div><h4>Legal</h4><a href="https://factorylm.com/privacy">Privacy</a><a href="https://factorylm.com/terms">Terms</a></div>
  </div>
  <div class="wrap foot-bottom"><span>© 2026 FactoryLM · Florida, USA</span><span>Free for technicians · $97/mo Plant Team.</span></div>
</footer>
<script src="/factorylm-next-assets/site.js?v=2abeac5339a8" defer></script>
</body>
</html>
`;
}
