# Reuse task guidance before rediscovering the procedure

Before broad file exploration, consult the matching skill for these tasks:

- Selecting or running retrieval/grounding regression checks → `bot-grounding-tests`.
- Diagnosing missing, irrelevant, or uncited retrieved evidence → `retrieval-diagnostics`.
- Reviewing QA/Playwright results or planning deployed-environment QA → `qa`.
- Testing the FactoryLM web customer journey (public entry, auth, wizard, upload isolation, component gate) → `factorylm-customer-journey-qa`.
- Verifying MIRA technician answers against cited OEM manual pages, fault-vs-alarm precision, and safety-page completeness → `technician-manual-citation-safety-qa`.
- Proving autonomous agent testing competencies (C1–C9), staging+Android verification, or controlled fault-injection RED→GREEN checks → `agent-testing-competency-suite`.
- Checking whether a capability is finished → `finish-capability`.
- Preparing a session handoff or resuming recorded work → `session-handoff`.

Use the named skill through the Skill tool when available; otherwise read `.agents/skills/<name>/SKILL.md`. Load only the matching guide and the references needed for the task. Follow its existing procedure and stop once the requested evidence is sufficient.

This routes guidance; it does not grant action authority. Honor existing user authorization without asking again. Obtain missing authorization before consequential actions. Other tasks use normal skill-description matching; do not load this whole library.
