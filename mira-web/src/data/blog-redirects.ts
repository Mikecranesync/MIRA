/** Permanent moves to a corrected article for the same fault and model. */
export const BLOG_PERMANENT_REDIRECTS: Record<string, string> = {
  "siemens-f30011-heatsink-overtemp": "siemens-g120c-f30011-line-phase-failure",
};

/** These old pages lacked a verified replacement covering their advertised models. */
export const RETIRED_FAULT_CODE_SLUGS: ReadonlySet<string> = new Set([
  "powerflex-f012-overcurrent",
  "powerflex-f013-ground-fault",
  "powerflex-f002-auxiliary-input",
  "powerflex-f033-auto-manual",
  "powerflex-f041-heatsink-overtemp",
  "powerflex-f064-software-overcurrent",
  "powerflex-f070-power-loss",
  "siemens-f07011-motor-overtemp",
  "siemens-f01001-overcurrent",
  "siemens-f07900-motor-locked-rotor",
  "abb-acs880-fault-2310-overcurrent",
  "abb-acs880-fault-3220-earth-fault",
  "abb-acs880-fault-7121-ai-supervision",
]);

/** Absolute path to redirect to, or null if the slug is current. */
export function blogRedirectPath(slug: string): string | null {
  return Object.hasOwn(BLOG_PERMANENT_REDIRECTS, slug) ? `/blog/${BLOG_PERMANENT_REDIRECTS[slug]}` : null;
}
