# Workflow capture template

- Date, application, outcome, environment and owner
- Working PR, reviewed revision, related specification and evidence links
- Existing skill checked, preferred tool and missing capabilities
- Account and resource match checks using masked values
- Permission scope, recurring costs, consent and stop conditions

| Step | Tool and operation or visible label | Prior state | Expected | Observed and verified by | Recovery |
|---|---|---|---|---|---|
| Example | Console → settings → save | Disabled | Enabled | Reload showed enabled | Restore previous setting if authorized |

## Replay checks

- Fresh account — list prerequisites and the smallest authorized change.
- Existing configuration — identify the matching resource and skip duplicates.
- Ambiguous result — read back before retrying. Stop if ownership is unclear.
- Drift — if a control moves, verify the current vendor instructions and update the path and date.
- Completion — record the user-visible test, failures, cost and next owner. Flag unknowns.

Keep one reusable procedure per task and a separate dated record per run. Update the skill when new evidence changes a step or uncovers a failure mode. Keep the tracker concise by linking the record.
