---
name: knowledge-graph-proposer
description: Use when MIRA needs to propose, verify, or reject relationships in the knowledge graph. Triggers on edits to `mira-crawler/ingest/kg_writer.py` or `proposal_writer.py`, MCP tools that touch `kg_relationships`, or whenever a feature would create new edges in the graph. Writes go to `relationship_proposals`, never straight to `kg_relationships`.
# Manual-only: persists proposal rows in the knowledge graph. Never auto-invoke.
disable-model-invocation: true
---

# Knowledge-Graph Proposer

Help MIRA build a knowledge graph safely. The graph tables are `kg_entities` and `kg_relationships` (`mira-hub/db/migrations/001_knowledge_graph.sql`, approval state in `029_kg_approval_state.sql`, proposal link in `050_kg_relationships_proposal_id.sql`). Proposals live in `relationship_proposals` + `relationship_evidence` (`018_relationship_proposals.sql`), each with an `ai_suggestions` row of type `kg_edge` (`027_ai_suggestions.sql`).

The graph is high-value because answers cite it as evidence. Poisoning the graph poisons every downstream answer. **Defend it.**

## Relationship types

New edges enter only through the `relationship_proposals.relationship_type` CHECK. Use the canonical UPPERCASE types. These are accepted by every version of that CHECK:

| Relation | Example |
|---|---|
| `HAS_COMPONENT` | asset to component (Conveyor B16 to PE-B16-2) |
| `HAS_DOCUMENT` | asset or component to manual (PE-B16-2 to Banner Q4X manual) |
| `HAS_FAILURE_MODE` | component to fault (PE-B16-2 to OCCUPIED_TOO_LONG) |
| `RESOLVED_BY` | fault to work order or procedure |
| `WIRED_TO` | component to circuit or terminal |
| `DRIVES` / `IS_DRIVEN_BY` | drive to motor, and the reverse |
| `HAS_WORK_ORDER`, `HAS_TAG` | asset to work order, asset to tag |

The full list is the newest migration that redefines `relationship_proposals_relationship_type_check` (currently `043_has_work_order_relationship_type.sql`). Ingest names are mapped to canonical types by `proposal_writer.canonical_relation_type`. A new type needs a new migration; check numbering with `npm run db:check-order` in `mira-hub`.

## Statuses (two tables, two enums)

- `relationship_proposals.status`: `proposed`, `reviewed`, `verified`, `rejected`, `deprecated`, `contradicted`.
- `kg_relationships.approval_state`: `proposed`, `verified`, `rejected`, `needs_review`.

`verified` means an admin or technician confirmed it and it is safe to cite.

## Hard rules

1. **Never silently assert new relationships.** Every write creates a proposal row with explicit status.
2. **Never write to `kg_relationships` directly, and never set `verified`.** Create proposals with `mira-crawler/ingest/proposal_writer.propose_relationship` (or `kg_writer.upsert_relationship`, which routes to it). Only the admin-only Hub decide route (`mira-hub/src/app/api/proposals/[id]/decide/route.ts`) promotes.
3. **Never set `MIRA_KG_INGEST_AUTOVERIFY`.** It enables a legacy bulk auto-verify path in `kg_writer.py`.
4. **Store evidence with every relationship.** Empty evidence means reject the proposal at the API boundary.
5. **Include confidence** (`relationship_proposals.confidence`, 0.0 to 1.0).
6. **Tenant isolation.** Relationships are per-tenant; don't cross-pollinate.
7. **Audit trail.** The `relationship_proposals` row (`reviewed_by`, `reviewed_at`, `reasoning`) plus its `ai_suggestions` row is the audit trail.
8. **Don't auto-promote on weak signals.** A thumbs-up emoji is not confirmation. Require a button click or explicit text.
9. **Idempotent.** Re-proposing the same (source, target, relation) with the same evidence should update, not duplicate.

## Evidence types (use these strings)

`relationship_evidence.evidence_type` accepts only: `document_page`, `plc_rung`, `tag_list`, `work_order`, `technician_note`, `live_data`, `manifest`, `oem_kb`, `human_observation`.

## Anti-patterns (these poison the graph)

- Writing `verified` relationships directly from ingestion (extraction is `proposed` by definition)
- Inferring `HAS_COMPONENT` from a filename without manual evidence
- Promoting on the first weak hint
- Creating new relation types without a migration
- Allowing the same (source, target, relation) to exist twice
- Cross-tenant writes
- Rejecting without a `reasoning`

## Promotion workflow

1. **propose** — Ingestion, LLM proposal, or technician hint creates a proposal with evidence + confidence
2. **review queue** — The Hub `/proposals` view surfaces pending `ai_suggestions`
3. **verify** — An admin decides through the decide route; it records the reviewer and time
4. **reject** — An admin rejects with a reason; future re-proposals with the same evidence are refused

## What to do when invoked

1. Identify the proposal source — ingestion, miner, technician hint
2. Verify evidence is present and non-empty
3. Verify confidence is set
4. Verify the relationship type is canonical
5. Verify idempotency — check for an existing (source, target, relation) proposal
6. Persist via `propose_relationship`. Never `verified`.
7. If proposal volume is high, group into an admin review batch

## Cross-references

- `mira-crawler/ingest/proposal_writer.py` — proposal persistence
- `mira-crawler/ingest/kg_writer.py` — KG writer (routes edges to proposals)
- `mira-hub/db/migrations/001_knowledge_graph.sql`, `018_relationship_proposals.sql` — schema
- `.claude/mcp/mira-component-graph-mcp-spec.md` (spec only, MCP not built)
- `.claude/skills/component-profile-builder/SKILL.md`
- `.claude/skills/work-order-history-miner/SKILL.md`
- `.claude/skills/plc-tag-mapper/SKILL.md`
- `.claude/rules/uns-compliance.md`
