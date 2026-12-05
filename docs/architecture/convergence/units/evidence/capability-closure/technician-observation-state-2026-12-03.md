# Technician observation state: registry disposition, 2026-12-03

**Decision: blocked closure.** This reconciles the registry; it does not promote,
disable or qualify the running feature. The expired December 1 review is resolved
by an explicit decision under the existing blocked-state rules, without extending
its date or acknowledging a failing rule.

## Ownership and source identity

Stage 1 Codex Coordinator `e2dntth4@charlie` assigned the orphaned registry slice
to BRAVO Codex thread `01a2342b-2ef0-76c0-b719-bd65837bc3c7`; Mike activated that
single local-only work order. The exclusive claim was accepted before edits and
confirmed by the coordinator in the [durable replacement handoff](https://github.com/Mikecranesync/MIRA/issues/5088#issuecomment-7369484488).
Runtime/promotion ownership still needs Mike's decision. This record author does
not acquire ownership of implementation, deployment or feature enablement.

Base: `1335daa91d5f682acd193e187606ead88997037f`.
Registry before reconciliation: blob `ad36ec3a5b37cf92ae53ca6c94acacc052894f40`.
The separate #6306 evaluation patch and other Stage 1 candidates are unchanged.

## Historical proof and its limits

The official [#5088 staging report, November 7](https://github.com/Mikecranesync/MIRA/issues/5088#issuecomment-6703162052)
records commit `d90b6d225ccea7bc7266d62d9333bea1ae7c6872`, migration 113 applied
to staging, staging flag 1, successful deploy `42344933776`, and a public-route
trace on a disposable tenant. It reports observation creation, idempotent replay,
readback and one later answer carrying the observation's `observedState` frame.
Its cleanup counts were zero. Production was explicitly excluded.

That report contradicts the old registry prose saying staging had not been
enabled. It does not establish today's deployment generation, independently
authenticated second-technician readback, every Mission 001 acceptance case,
physical-device acceptance or current production schema. Its metered turn is
historical; this reconciliation ran no new turn.

## Current read-only observations

Observed December 3 using only the named non-secret Doppler flag and public
health endpoints. No environment or runtime was changed.

| Observation | Result | What it proves |
| --- | --- | --- |
| `factorylm/dev`, `MIRA_OBSERVATION_STATE` | Named key not found | Key absent in that Doppler config; not an inspected container value. |
| `factorylm/stg`, same key | `1` | Deploy-time configuration is on; not proof a current container or flow enforces it. |
| `factorylm/prd`, same key | Named key not found | Key absent in that Doppler config; not proof of production schema or all runtime overrides. |
| Staging `/api/health/` | status ok, `646fc3da7b3c0a7c403813f54bc4daa5d2b61c92`, version 3.466.0, built 2026-11-29T16:28:33Z | Public health identifies a later deployment; it does not exercise observations. |
| Production `/api/health/` | status ok, `daea12d5989015747a47b14595e8433c33e982d5`, version 3.465.4, built 2026-11-29T14:37:16Z | Contextual deployment identity only; no production feature acceptance. |

The flag reads used `doppler secrets get MIRA_OBSERVATION_STATE --project
factorylm --config <dev|stg|prd> --plain`. Other secrets were not requested.
Health reads were GETs to `app-staging.factorylm.com` and `app.factorylm.com`.
Configuration observations are not substituted for runtime or database evidence.

## Seven closure questions

1. **Outcome:** a confirmed report can become durable asset-scoped state used by
   a later technician or answer; current customer acceptance remains unproven.
2. **Consumers:** the existing notebook chat route and `MachineObservations.tsx`
   consume the observation capability. No consumer was added here.
3. **Named CI:** `notebook-event-outbox-pg` runs
   `observations.integration.test.ts` against disposable Postgres and is in
   `ci-gate.needs`. Its workflow rejects skipped or zero-test observation runs.
   This reconciliation did not rerun the Hub or database suite.
4. **Environment:** the dated configuration and health facts above supersede
   the old never-enabled account; actual runtime/schema/flow proof remains open.
5. **Blocker:** [#5088](https://github.com/Mikecranesync/MIRA/issues/5088) needs
   named runtime ownership, same-release observation acceptance, a second
   authorized technician and physical-device evidence. Historical proof covers
   only its stated cases and generation.
6. **Rollback:** the flag's existing off contract is 404 on observation routes
   and no observed-state prompt section. Any flag change and redeploy need owner
   authorization through existing workflows; this task did not test rollback.
7. **Registry:** state is `blocked`, staging configuration is recorded as 1,
   and the expired date is replaced by this substantive decision. Under
   `check_disabled_has_a_decision`, blocked records require a reason rather than
   a recurring date. No validator, workflow, suppression or other capability is
   changed. Re-review is triggered by the missing owner and evidence arriving.

## Local gate proof

Run the existing capability and provenance suites and the registry CLI. Preserve
both positive and negative controls: the corrected blocked disposition must pass;
restoring the original expired record, breaking its evidence path or claiming
`staging_enabled` on this limited evidence must fail. The last control ensures
this dated prose cannot silently become enabled-state acceptance evidence.

Observed local results on December 3:

- Existing `tests/test_capability_closure.py` and
  `tests/test_evidence_provenance.py`: **74 passed**, zero skipped.
- Corrected registry: **21 capabilities, all records complete, 0 acknowledged**.
- Original expired record: exit 1, `review_expired`.
- Missing evidence path: exit 1, `evidence_missing`.
- Unsupported `staging_enabled` claim: exit 1, `provenance_missing`.
- Other capability records, registry metadata, validators and runtime source
  remain unchanged. No new gate rule or suppression was added.

The local handoff packet contains exact outputs, source hashes and the diff. A clean registry
validator proves repository consistency, not feature qualification or Stage 1 GO.
