# Reuse task guidance before rediscovering the procedure

Before broad file exploration, consult the matching skill for these tasks:

- Selecting or running retrieval/grounding regression checks → `bot-grounding-tests`.
- Diagnosing missing, irrelevant, or uncited retrieved evidence → `retrieval-diagnostics`.
- Hub equipment-notebook chat answers, citations or retrieval flags → `notebook-answer-path`.
- Reviewing QA/Playwright results or planning deployed-environment QA → `qa`.
- Checking whether a capability is finished → `finish-capability`.
- Preparing a session handoff or resuming recorded work → `session-handoff`.

Use the named skill through the Skill tool when available; otherwise read `.agents/skills/<name>/SKILL.md`. Load only the matching guide and the references needed for the task. Follow its existing procedure and stop once the requested evidence is sufficient.

This routes guidance; it does not grant action authority. Honor existing user authorization without asking again. Obtain missing authorization before consequential actions. Other tasks use normal skill-description matching; do not load this whole library.
