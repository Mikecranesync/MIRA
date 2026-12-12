/** Add the MIRA advisory boundary to the existing Terms of Service. */
export function withAdvisoryTerms(terms: string): string {
  const nextSection = "<h2>6. Termination</h2>";
  const advisory = `<h3 id="mira-advisory-only">MIRA is advisory only</h3>
        <p>Connected Pilot integrations receive approved data through read-only connections. MIRA cannot write to PLC tags, change drive settings, or start or stop equipment.</p>
        <p>A qualified, licensed technician must check equipment-specific guidance against the original manufacturer document and the conditions at the site before anyone acts. Your employer remains responsible for its energy-control and electrical-safety procedures.</p>
        <p>MIRA cannot authorize energized high-voltage work. FactoryLM makes no warranty about the safety of such work. Follow applicable <a href="https://www.osha.gov/laws-regs/regulations/standardnumber/1910/1910.147">OSHA 1910.147</a> requirements, <a href="https://www.nfpa.org/codes-and-standards/7-0-codes-and-standards/70E">NFPA 70E</a> practices, and your site's procedures.</p>
        `;
  return terms.replace(nextSection, advisory + nextSection);
}
