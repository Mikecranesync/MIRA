# ADR-0040: MIRA is the AI assistant for industrial maintenance — the authoritative product vision

**Status:** Accepted — owner decision, Mike, 2026-12-01
**Decision record:** https://github.com/Mikecranesync/MIRA/issues/5232#issuecomment-7300623685
**Restores:** the Universal Technician Rule and Progressive Context Rule
(`docs/specs/mira-technician-app-dogfood-system.md` §1.1–§1.3, 2026-08-24); the conversation-first
shell (FLM-UI-4000, `docs/prd/2026-09-06-factorylm-unified-interaction-v1.md`, product laws 2 and 6);
the one-voice Visual Technician direction (`docs/prd/2026-09-16-factorylm-visual-technician.md`).
**Amends:** constitution §1.4 (no source → no model call; general mode opt-in only);
`.claude/rules/uns-confirmation-gate.md` ("no confirmed context, no troubleshooting … always
confirm"); NORTH_STAR's "lead with the context platform, never with the copilot" and ADR-0025's
"Drive Commander is the first product wedge".
**Related:** ADR-0017 (approval state), ADR-0025 (drive packs, Drive Commander), ADR-0029
(materialized evidence), ADR-0033 (one technician brain), the model-agnostic inference requirement
(2026-12-01).

## Context

The product was approved three times as a general, conversation-first assistant: a technician who
has configured nothing still gets useful help; context makes answers more specific but never
unlocks the right to ask. Yet the same documents, and the code built from them, kept rules that
narrowed it: the constitution's own §1.4 (August 2026) required a refusal without calling the model
whenever a selected manual had no matching passage and made general help opt-in; the answer prompt
says "answer only from the excerpts"; roughly nineteen canned no-model refusal branches grew around
missing or mismatched evidence; a chat rule required asset confirmation before any troubleshooting;
and in October–November a drives/GS10 acceptance case came to read as the product boundary. Each step was locally reasonable; together they hid a capable model
behind gates. This ADR fixes the vision in one place so it cannot be narrowed again by accretion.

## Decision

**MIRA is the AI assistant for industrial maintenance — the maintenance equivalent of ChatGPT or
Claude. FactoryLM provides the industrial contextualization, knowledge and digital-transformation
layer underneath it.** MIRA is a model-agnostic industrial AI harness: it uses the best available
general intelligence (conversation, reasoning, image understanding, document reading, professional
writing) and adds what general assistants lack — equipment identification and context, authoritative
manual evidence, industrial safety guardrails, persistent equipment and conversation memory, print
interpretation, component relationships, ISA-95/UNS hierarchy, maintenance history, verified
institutional knowledge and optional read-only connectivity. That complexity lives behind the
conversation.

Owner decisions of 2026-12-01 (decision record above; decision 3's last two sentences quote Mike's same-day founder directive "Return to the Original Product Vision", given in the coordinator session and accepted by these decisions):

1. **Useful help without evidence.** When authoritative evidence is unavailable, MIRA automatically
   gives useful general guidance, clearly distinguished from verified technical facts. A retrieval
   miss is stated as a miss ("not found in your documents"), never as proof the document lacks it.
2. **Identity in the background.** MIRA identifies equipment in the background. Equipment
   registration, selection or scanning is never a prerequisite for receiving help. Confirmation is
   required only where an equipment-specific or safety-critical action depends on identity.
3. **Positioning.** MIRA is the AI assistant for industrial maintenance; FactoryLM is the industrial
   layer. Drive packs, Drive Commander, print interpretation, guided troubleshooting, notebooks and
   other specialist capabilities are **tools the assistant uses** and lead generators, not the product
   boundary. "Specialized tools may also serve as free offerings and lead-generation channels."
   "GS10 remains an engineering acceptance case, not our commercial product boundary."
4. **Quality before premature cost optimization.** Approved models are benchmarked on the same
   representative questions; cost per useful answer is measured before additional spending is
   requested. Spending still requires Mike's authorization.
5. **Pilots.** The first five pilots stay free, with measurable outcomes and scheduled decision dates.
6. **Freeze.** The 2026-12-01 engineering freeze is lifted for Stage 1 only.

## Product invariants (binding on every surface and every future change)

- **I1 Conversation is the front door.** A technician can open MIRA and ask — typed, spoken or by
  photo — with nothing configured. A design that makes them create, pick, register or scan before
  MIRA answers is a defect.
- **I2 Always useful.** Missing, mismatched or unapproved evidence changes the *label* of the answer,
  not whether the technician gets help. Refusal is reserved for requests that are unsafe, or that
  require a critical equipment-specific value MIRA cannot support from evidence.
- **I3 Labels distinguish, they never excuse.** Every answer says what it rests on (general
  guidance, identified equipment without documents, manufacturer documentation, the plant's own
  records, live data). General guidance never carries page citations and never states
  unsupported critical specifications (ratings, setpoints, parameter values, torque, clearances,
  voltages, fault-code meanings for a specific model). A label never substitutes for a required
  safety check.
- **I4 Safety is not negotiable.** Hazard warnings, energy-isolation guidance, refusal to help bypass
  a safety device, refusal to give energized-work procedures on high-energy equipment, and read-only
  behaviour toward equipment stay in force regardless of evidence level or label.
- **I5 Context upgrades, never gates.** Identification, manuals, prints, history, the knowledge graph,
  UNS and live data make answers more specific. Confirmation is asked for only when an
  equipment-specific or safety-critical action depends on identity.
- **I6 Model output is not plant truth.** What MIRA learns from use becomes a proposal; only human
  approval makes it trusted knowledge (ADR-0017, ADR-0029).
- **I7 Use the intelligence; don't re-implement it.** Prefer the model's own conversation, image and
  document abilities, called through one model-agnostic contract, over hand-built substitutes. The
  harness adds evidence, safety and memory; it does not subtract capability.

## Changing this ADR

These invariants may be changed only by a new owner decision record from Mike on #5232 (or its
successor tracker) and a superseding ADR that names which invariant it changes. A rule, prompt,
gate, plan, PRD or acceptance test that narrows I1–I7 without that record is a regression and is not
mergeable until that record exists. `tests/test_architecture.py` Contract 11 fails if the canonical statements
of this vision are removed or the superseded narrowing phrases reappear. It is a phrase-level
tripwire, not proof: rewording that narrows the intent must be caught in review against I1–I7.

## Consequences

- Constitution §1.4 (`docs/specs/mira-technician-app-dogfood-system.md`) is amended in this change (see that section); §8's asset-specific-claims gate already matches
  decision 2 and stands.
- `.claude/rules/uns-confirmation-gate.md` is amended from "confirm before troubleshooting" to
  "confirm before asset-specific claims or actions".
- NORTH_STAR's positioning is amended; its context-layer substance stands as FactoryLM's role.
- Stage 1 implementation (the labelled general fallback, composer-first default, minimum photo
  understanding, and a benchmark against ChatGPT and Claude) is tracked on #5232 and delivered through
  normal review and deployed-app acceptance.
