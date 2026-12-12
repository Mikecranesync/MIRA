/**
 * Stranger Walk teardown for a run's out dir (#4460) — the workflow's every-exit-path step.
 * Sweeps the tenant named in tenant.txt; if registration's response was unreadable (no
 * tenant.txt), finds the tenant by the run-unique email in email.txt. Exit 1 if a tenant may
 * exist but could not be swept.
 *
 *   doppler run --project factorylm --config stg -- bun run tests/stranger-walk/teardown.ts <out dir>
 *
 * CV_HELD_READ_WAIT_MS (a positive whole number) shortens or lengthens how long a held attempt's
 * rows are polled for; the read's deadline scales with it. Unset, the default wait applies. A value
 * past about 45 s is cut so the read and its client close always end inside the closeout's 60 s
 * bound (heldReadWaitMs, #6239 r3 F8).
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { attemptEvidenceFor, closeOutDir, heldReadWaitMs } from "./held-attempt";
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
// A CV-101 run whose admitted paid turn never reconciled left its keys here (#6239). The shared
// out-dir closeout holds the out dir's lock, reads and merges the rows into the copy, and sweeps
// only on its yes, all before the lock is released; it refuses while the copy is incomplete or
// another closeout holds the lock. A person who reconciled the turn by hand overrides with
// CV_HELD_RECONCILED=1; the rows found are still copied.
const held = await closeOutDir(out, {
  tenantId: tenant,
  reconciledByHand: process.env.CV_HELD_RECONCILED === "1",
  read: (k) => attemptEvidenceFor(tenant, k, { waitMs: heldReadWaitMs(process.env.CV_HELD_READ_WAIT_MS) }),
  sweep: () => teardownTenant(tenant),
});
if (!held.sweep || !held.swept) { console.log(`teardown REFUSED — ${held.note}`); process.exit(1); }
const td = held.swept;
console.log(`teardown ${td.ok ? "OK" : "FAILED"} — ${td.detail}`);
process.exit(td.ok ? 0 : 1);
