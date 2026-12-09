/**
 * Permanent (301) slug moves for /blog/:slug. Old slugs must not keep
 * serving the retired title or body; the destination is the current page.
 *
 * Values starting with "/" resolve as root-relative paths (e.g., verified OEM
 * guides at "/powerflex-525-f012"); bare slugs resolve under "/blog/<dest>".
 */
export const BLOG_PERMANENT_REDIRECTS: Record<string, string> = {
  "siemens-f30011-heatsink-overtemp": "siemens-g120c-f30011-line-phase-failure",
  // Phase 2 consolidation: retire thin un-cited VFD stubs in favor of
  // verified OEM-cited guides (#6351 + #6382).
  "powerflex-f012-overcurrent": "/powerflex-525-f012",
  "powerflex-f013-ground-fault": "/powerflex-525-fault-codes",
  "powerflex-f002-auxiliary-input": "/powerflex-525-fault-codes",
  "powerflex-f033-auto-manual": "/powerflex-525-fault-codes",
  "powerflex-f041-heatsink-overtemp": "/powerflex-525-fault-codes",
  "powerflex-f064-software-overcurrent": "/powerflex-525-fault-codes",
  "powerflex-f070-power-loss": "/powerflex-525-fault-codes",
  "siemens-f07011-motor-overtemp": "/siemens-sinamics-g120-fault-codes",
  "siemens-f01001-overcurrent": "/siemens-sinamics-g120-fault-codes",
  "siemens-f07900-motor-locked-rotor": "/siemens-sinamics-g120-fault-codes",
  "abb-acs880-fault-2310-overcurrent": "/abb-acs580-2310",
  "abb-acs880-fault-3220-earth-fault": "/abb-acs580-fault-codes",
  "abb-acs880-fault-7121-ai-supervision": "/abb-acs580-fault-codes",
};

/** Absolute path to redirect to, or null if the slug is current. */
export function blogRedirectPath(slug: string): string | null {
  const dest = BLOG_PERMANENT_REDIRECTS[slug];
  if (!dest) return null;
  return dest.startsWith("/") ? dest : `/blog/${dest}`;
}
