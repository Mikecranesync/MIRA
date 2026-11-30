/**
 * Stranger Walk teardown for a run's out dir (#4460) — the workflow's every-exit-path step.
 * Sweeps the tenant named in tenant.txt; if registration's response was unreadable (no
 * tenant.txt), finds the tenant by the run-unique email in email.txt. Exit 1 if a tenant may
 * exist but could not be swept.
 *
 *   doppler run --project factorylm --config stg -- bun run tests/stranger-walk/teardown.ts <out dir>
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { attemptEvidenceFor, HELD_ATTEMPT_EVIDENCE_FILE, HELD_ATTEMPT_KEYS_FILE, outDirHeldCloseout } from "./held-attempt";
import { teardownTenant, tenantIdForEmail } from "./staging";

const out = process.argv[2] ?? "";
const read = (f: string) => (existsSync(path.join(out, f)) ? readFileSync(path.join(out, f), "utf8").trim() : "");
let tenant = read("tenant.txt");
const email = read("email.txt");
if (!tenant && email) {
  try {
    tenant = (await tenantIdForEmail(email)) ?? "";
  } catch (e) {
    console.log(`teardown FAILED — a tenant may exist for ${email} but the lookup could not run: ${(e as Error).message}`);
    process.exit(1);
  }
}
if (!tenant) {
  console.log(email ? `no tenant exists for ${email}` : "no tenant was created");
  process.exit(0);
}
// A CV-101 run that held a paid turn left its keys here (#6239). Unless its closed accounting rows
// are already archived, copy them before the sweep, and refuse while they cannot be. A person who
// reconciled the turn by hand overrides with CV_HELD_RECONCILED=1; the rows found are still copied.
const json = (f: string): unknown => { try { return JSON.parse(read(f) || "null"); } catch { return null; } };
const held = await outDirHeldCloseout({
  markerPresent: existsSync(path.join(out, HELD_ATTEMPT_KEYS_FILE)),
  keys: json(HELD_ATTEMPT_KEYS_FILE),
  archived: json(HELD_ATTEMPT_EVIDENCE_FILE),
  reconciledByHand: process.env.CV_HELD_RECONCILED === "1",
  read: (k) => attemptEvidenceFor(tenant, k),
});
if (held.archive) writeFileSync(path.join(out, HELD_ATTEMPT_EVIDENCE_FILE), JSON.stringify(held.archive, null, 1));
if (!held.sweep) { console.log(`teardown REFUSED — ${held.note}`); process.exit(1); }
const td = teardownTenant(tenant);
console.log(`teardown ${td.ok ? "OK" : "FAILED"} — ${td.detail}`);
process.exit(td.ok ? 0 : 1);
