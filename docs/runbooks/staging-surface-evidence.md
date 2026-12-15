# Verify the staging Web, phone and tablet surfaces

The [staging environment spec](../specs/staging-environment-spec.md) requires independent evidence for the deployed revision. This workflow covers signed-out Chromium and the native **unit** suite. A passing artifact has `authorizes: false`. It cannot authorize a promotion, a paid journey or a physical-device claim.

## What runs

1. Pull requests touching the workflow, verifier or application surfaces run offline negative controls and browser discovery. Listing cases earns no execution credit.
2. After a successful **Deploy to Staging VPS** run, the staging job resolves the current deployment receipt through the Actions API. It checks repository, branch, workflow, run, attempt, archive digest, build time, deployment age and image identities. The approved product commit can differ from the workflow commit. For a manual repeat use the main-branch workflow and the current successful deployment run ID.
3. The verifier checks both live identities before and after execution. The candidate checkout must match the approved full SHA and be reachable from main. The workflow records its own verifier revision separately.
4. Before running candidate tests, the verifier compares the browser spec and configuration byte for byte with the trusted workflow revision. It repeats that comparison before accepting results. An older candidate can have identical test names and lack the staging routing guard. Stop on a mismatch and review both sources. The tests run on the candidate. Every tracked mobile test file and each discovered Vitest name must pass, including the correct multiplicity of parameterized cases. Each of six named browser cases must pass exactly once on each of desktop, phone and tablet. Both staging origins are mandatory.
5. The verifier checks two Web aliases, `/api/health/` and `/fault-sheet/`. An alias must either return 200 directly or direct the client to its canonical staging path with a final 200. An unexpected destination is never requested.

## Use the result

Inspect the **workflow conclusion and attempt** before opening the matching `staging-vv-surface-receipt-<full SHA>` artifact. Require a successful job and an affirmative verdict for this same deployment. Missing evidence, a new deployment, an unsuccessful run, or an expired receipt invalidates the result. On a failed run the artifact can contain a partial diagnostic record. Missing data is a failure. Never select an older green run to cover a newer build.

- On an identity mismatch, compare both endpoints with the deployment receipt and check for a concurrent rollout. Resolve the rollout before rerunning.
- If an alias leaves staging, give the routing owner the path, status and destination class. Keep the release on hold. Never follow a production destination with staging credentials.
- For a skipped or replaced case, inspect the failing job and compare the test inventory to the tracked spec. A deliberate coverage change needs a reviewed contract update. Avoid reducing the required matrix to make a run pass.
- For rollback of **this verification change**, revert the isolated review changes via the normal process. Keep the release hold until equivalent evidence is available. No application rollback is part of this workflow.

## Local contract checks

Run from the repository root with repository Python test dependencies and frozen Hub dependencies installed.

```sh
python3 -m unittest discover -s .github/scripts -p 'test_staging_surface.py' -v
python3 -m pytest tests/test_vv_acceptance_workflows.py tests/test_staging_receipt.py tests/test_acceptance_receipt.py -q
actionlint .github/workflows/staging-vv-acceptance.yml
```

The report records hashes of the reports, discovery inventory, spec, browser configuration and verifier. These hashes provide traceability. The workflow depends on a trusted runner and approved code. It does not sign the artifact. This check excludes authenticated writes, cross-tenant access, sandbox billing, retrieval, load, accessibility and native-device acceptance. Each needs its own evidence.
