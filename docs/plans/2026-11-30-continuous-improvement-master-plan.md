# FactoryLM / MIRA Continuous Improvement Master Plan v1.0

> **Status: AUTHORITATIVE** — Mike decided on 2026-11-30 that this is the plan of record ([decision record](https://github.com/Mikecranesync/MIRA/issues/5232#issuecomment-7294140244), decision 2). It takes effect when this document merges. It supersedes the [June 2026 master architecture plan](2026-06-01-mira-master-architecture-plan.md); the still-open items carried over from that plan are listed in the [Phase 1 document §9](2026-11-30-continuous-improvement-phase1.md#9-carried-forward-from-the-june-2026-plan). Owner: Mike Harper. Recorded 2026-11-30 from the founder's consolidated
> planning document (ten planning interviews); the text below is unchanged except for one redaction
> noted in §10.
>
> **How this fits the existing plans.** This master plan sets direction. It does not replace
> [DELIVERY.md](../../DELIVERY.md), the [product convergence crosswalk](2026-11-27-product-convergence.md),
> [qualification and receipts](2026-11-29-qualification-receipts.md), the
> [orchestrator charter](../ORCHESTRATOR.md) or live ownership in
> [#5232](https://github.com/Mikecranesync/MIRA/issues/5232). It adds no work queue, no new gate, no
> relaxed gate and no merge, deploy, spend or migration authority. The Phase 1 crosswalk, inventory,
> backlog and missions are in
> [2026-11-30-continuous-improvement-phase1.md](2026-11-30-continuous-improvement-phase1.md);
> the baseline is in [docs/eval/2026-11-30-gs10-journey-baseline.md](../eval/2026-11-30-gs10-journey-baseline.md).
>
> **Coordination (decided 2026-11-30, [decision record](https://github.com/Mikecranesync/MIRA/issues/5232#issuecomment-7294140244), decision 3).** Where §7 says "ChatGPT coordinates
> and prioritizes," read it as strategic direction, planning and prioritization. Operational sequencing and dispatch
> stay with the orchestrator under the [orchestrator charter](../ORCHESTRATOR.md). GitHub remains the shared source of
> truth. No new orchestration system is built.

---


## Direction and authority
Consolidated from ten founder planning interviews, November 30, 2026. Planning complete; implementation and current repository capability verification pending. Repository: Mikecranesync/MIRA. First milestone: prove one complete maintenance job through the continuous improvement loop. Prioritize pilot blockers; prepare business evaluation methods in parallel. Reuse existing architecture. Bounded agent autonomy does not authorize merges, deployments, migrations, destructive operations or changes to protected controls.

## 1. North Star
A technician photographs a nameplate or uploads a print and receives trustworthy, actionable, cited assistance while progressively digitizing industrial knowledge. Within 90 days aim for dependable basic workflows, fewer recurring failures, adaptive troubleshooting, reusable knowledge and credible commercial evidence. This is a planning horizon, not a delivery guarantee.

## 2. Technician outcomes
Identify exact manufacturer/model/serial where evidence permits; automatically find correct OEM manual; save equipment identity; answer directly with citations that open the exact page; remember equipment and conversation; capture verified digital records; clarify uncertainty instead of guessing. Troubleshooting adapts to complexity, uses OEM evidence, starts with simple likely causes, adapts to measurements, remembers completed checks, explains why, identifies safety stop points, verifies repairs, records outcomes, uses prior fault history, identifies replacement parts and cross-references prints and manuals. Industrial integrations remain read-only.

## 3. Knowledge flywheel
Audit existing Neon database, manual ingestion and knowledge graph. Capture identity, manuals/prints, location/hierarchy, PLC tags/I/O/Modbus registers, component relationships/connections, fault history/observations, measurements/test results, confirmed repairs/root causes, replacement parts and configuration/parameters. Hybrid approval: automatically capture observations; appropriately verify before authoritative promotion. Reuse eligible manuals without unnecessary reprocessing; validate model/revision applicability, provenance, page references and graph relationships; support corrections and withdrawal; isolate customer-specific data and enforce access rights. Measure verified reusable knowledge, not raw node or row counts.

## 4. Human feedback
Founder spends 15 minutes daily. Support in-chat thumbs up/down, mobile review, side-by-side comparisons and voice annotations. Choose existing interface with best mobile usability and least development. Mixed queue: critical failures, uncertain responses, random samples and excellent examples. Preserve original question, answer, context, sources, trace, build and human judgment. AI proposes categories and links existing issues; human judgment remains authoritative. Initially use authorized internal tests and founder MIRA interactions only; customer interaction data requires separate authorization.

## 5. Evaluation loop
Analyze -> Measure -> Improve -> independently Validate -> Protect with regression coverage. Separate discovery, development, held-out qualification and field acceptance datasets. Calibrate AI judges against expert labels; prefer deterministic checks where possible. Freeze qualification datasets and prevent tuning against them. Define denominators, eligibility, abstentions, sample coverage, severity and scoring before claiming performance. Report unknowns and skipped cases. Preserve evidence by revision/environment.

## 6. Initial proposed scorecard
Exact equipment identification, correct manual selection, technical answer accuracy, correct accessible citations, conversation continuity, verified equipment record accuracy, eligible manual reuse and correct graph relationships: each >=95%. Useful troubleshooting >=90%. Unsupported safety-critical claims and customer data leakage: zero observed in qualification. These thresholds are proposed pending representative datasets and precise scoring; do not relax existing gates. Critical-number agreement with expert labels >=95% and zero unsupported safety-critical numbers. Safety-critical identity and relationships require stricter treatment than ordinary errors.

All eight pilot-blocking categories selected: unsafe advice; confidently wrong equipment/manual guidance; fabricated technical information/citations; privacy leakage; fundamental memory failure; inability to guide basic troubleshooting; failure to preserve verified equipment information; failure to reuse manual knowledge. Risk-based philosophy: zero tolerance for critical safety/integrity failures, reliable core workflows, continuous improvement elsewhere. Average scores cannot override mandatory gates. One successful journey does not establish broad pilot readiness.

## 7. Agent operating rules
Search existing code/issues/PRs first; reuse existing architecture/evaluation infrastructure; require independent review; verify actual deployed application; prevent overlapping assignments; report measurable outcomes rather than code volume; add regression tests for confirmed failures. Reproducing failures before fixes is recommended wherever practical. Founder owns domain judgment and major product/release decisions; ChatGPT coordinates and prioritizes; Claude/Codex investigate, implement and independently review (roles interchangeable, reviewer must be independent). GitHub is canonical assignment/evidence record. Respect current SDLC and existing ownership. DONE = IMPLEMENTED -> TESTED -> REVIEWED -> DEPLOYED -> FIELD-VERIFIED; intended technician outcome independently demonstrated on actual deployed app.

## 8. Integration and reporting
Inventory MIRA Hub, Neon, graph, existing eval runners, GitHub Actions/Projects, Mission Control and Claude skills before new development. Starting issue references (refresh current status): https://github.com/Mikecranesync/MIRA/issues/4101 (human readiness), /issues/1876 (scorecards), /issues/4340 (release gates), /issues/5232 (customer readiness), /issues/6106 (continuity defect). Candidate reusable skill responsibilities: error discovery, eval builder, calibration, improvement, eval-to-GTM; extend existing skills rather than creating duplicates.

Triggers: daily deployed-app checks; relevant PR regressions; end-to-end after every staging deployment; human-confirmed failure investigation/regression; weekly comprehensive evaluation. Daily report: review queue, failures, verified improvements, blockers, assignments, decisions. Weekly: scorecard, failure trends, readiness, knowledge quality, engineering effectiveness and commercial evidence. Immediate critical safety/security/privacy/integrity alerts via existing channels. No schedules activated by this plan alone.

## 9. Commercial evidence
Primary pilot customer: industrial maintenance departments; technicians are users, management likely buyer. Benchmark comparable tasks against Google, ChatGPT, traditional manual searches and competing industrial AI products. Measure time finding technical information, troubleshooting time, downtime, technician trust, voluntary repeat use, dependence on senior technicians, verified digital records, manual data entry, willingness to pay and factory onboarding time. Use timed comparisons, verified outcomes, surveys, actual maintenance event records and customer commitments as appropriate. Internal tests cannot prove realized customer savings/adoption/willingness to pay. Prepare marketing, sales, SEO, government proposal, support and operations evaluation methods in parallel without distracting engineering from pilot blockers. Commercial claims require evidence and appropriate permission.

## 10. Implementation sequence
Proposed windows, accelerate when evidence permits: days 1–7 inventory/baseline; days 4–14 human feedback loop; days 7–30 first complete journey; days 15–60 continuous improvement and qualification; days 30–90 pilot execution only if qualified; days 1–90 GTM evidence preparation. No calendar deadline overrides qualification.

First journey recommendation: GS10 VFD, subject to audit. Historical reference: [redacted in this public copy — the value is an expected answer in the private pilot answer key; see the CHARLIE pilot ledger]; verify original source and model scope independently. Prior critical-number development replay reported 24/37 agreement (64.9%), optional setting 73%; not independent qualification and must refresh current state.

Acceptance checklist:
- Photograph nameplate and identify exact manufacturer/model.
- Retrieve correct OEM manual and answer technical question accurately.
- Open exact supporting page.
- Guide adaptive troubleshooting and preserve previous checks/context after reopening.
- Verify diagnosis/repair in safe authorized test scenario.
- Preserve verified equipment information and demonstrate manual reuse and correct graph relationships.
- Capture expert feedback; establish regression coverage for discovered failures.
- Independently verify full journey on actual deployed application with revision-bound receipts.

## 11. Phase 1 mission and stop conditions
Read-only application investigation plus documentation PR preparation. Refresh repository, active owners, worktrees, staging and launch-board status. Inventory capabilities and map requirements to existing code, issues, PRs, evidence and gaps. Establish reproducible baseline using authorized internal data; trace actual ingestion/retrieval/persistence and graph relationships. Identify simplest review interface and existing scheduling/coordination mechanisms. Produce prioritized backlog and bounded non-overlapping missions. Store this plan in existing canonical docs and reference it from existing agent instructions through reviewed documentation changes. Provide exact revisions, commands/results, links, screenshots/traces, database observations where authorized; distinguish verified/reported/inferred/unknown. Stop when documentation PR and actionable backlog ready for independent review or material blocker requires decision. No application changes, merge, deployment, migration or destructive operations during Phase 1.

## 12. Outstanding verification
Current repository and deployed functionality, Neon schema and graph integrity, manual reuse, agent coordination and independent qualification evidence remain unverified in this planning exercise. GS10 choice, numerical targets and roadmap are recommendations subject to evidence. No implementation, publication, agent assignment or release has occurred under this plan yet.
