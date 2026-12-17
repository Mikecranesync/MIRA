---
name: capture-app-workflow
description: Document a real app setup or troubleshooting session as a reusable agent procedure. Use for browser, MCP, API or CLI handoffs, especially Twilio phone setup, and for reviewing or improving previously recorded workflows.
---

# Capture an app workflow

Turn observed work into instructions another agent can follow. This skill documents and reviews. It grants no authority to configure a service, spend money, publish, or contact anyone.

1. Identify the user outcome, account role, environment, source PR and destination for evidence. Search existing skills by task and update the best match. Keep a dated run record separate from reusable instructions.
2. Inventory the available connector operations before choosing a tool. Prefer a supported MCP operation or official API/CLI when it covers the task and can verify the result. Use a browser for missing controls, interactive consent or account verification. Honor explicit tool choices. Mark untried alternatives as proposed.
3. For each material change, capture the prior state, exact operation or visible control labels, expected response, observed result and independent read-back. Use stable labels and paths. Omit coordinates, tab IDs and temporary selectors. If switching tools, match the account, project, region and resource first.
4. Record failure symptoms, successful recovery paths and stop conditions. Preserve previous settings privately for rollback. After timeout or ambiguous success, read the resource before retrying. Never repeat purchases or sends to collect proof.
5. Redact before saving. Exclude credentials, verification codes, full phone numbers, internal account IDs, signed URLs, cookies, personal data and raw traces. Use role names, masked references and secret-store key names. Use secure login handoff. Never put passwords or codes in chat.
6. Keep approvals specific to that run. Record which operations require current authorization, recurring fees, legal acceptance or human input. Never infer future permission from a prior run.
7. Use [the capture template](references/template.md). For Twilio consult [the observed console procedure](references/twilio.md). Link the sanitized run record and next action from the working PR if authorized. Leave other agents' branches intact.
8. Test the instructions against a clean start, an already-configured account and a failed change. Have a second agent replay read-only steps when available. Mark any untested path explicitly. Separate configured, live and independently verified outcomes. Measure success from the end user's perspective.
