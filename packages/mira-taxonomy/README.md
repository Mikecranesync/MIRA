# `mira-taxonomy`

Zero-dependency Python and TypeScript taxonomy package generated deterministically
from `ontology/mira-*.ttl` (ADR-0032 zero-quad-store codegen).

## What Lives Here

- **Canonical Signal Classes (`SignalClass` / `SIGNAL_CLASSES`)** — Finding F3
  promoted from `proposed` to `canonical` in `ontology/mira-controls.ttl`:
  `AlarmSignal`, `CommandSignal`, `FaultSignal`, `FeedbackSignal`,
  `MeasurementSignal`, and `StatusSignal`.
- **Controlled Vocabularies** — All `mira:ControlledVocabulary` subclasses and
  their named individuals (`ApprovalState`, `ClockSource`, `FreshnessState`,
  `FunctionClass`, `ProvenanceTier`, `QualityState`, `QuantityKind`,
  `TrustState`, `ValueType`).
- **Trust -> Approval Crosswalk (`TRUST_TO_APPROVAL_STATE`)** — Lossy-by-record
  mapping from `mira:maps_to_approval_state` (ADR-0032 §7).
- **UNS Node Types (`UnsNodeType` / `UNS_NODE_TYPES`)** — All `rdfs:subClassOf*`
  subclasses of `mira:UnsNode` plus top-level ISA-95 levels.
- **Term Metadata (`ONTOLOGY_MODULE_STATS`, `ONTOLOGY_TERM_META`)** — Per-module
  `canonical` vs. `proposed` counts and declared URI metadata.

## Runtime Dependencies

- **Python (`python/mira_taxonomy`)**: stdlib only (`dataclasses`, `enum.StrEnum`).
  No `rdflib`, no quad store, no network.
- **TypeScript (`ts/src`)**: zero dependencies; pure `as const` tuples, union
  types, and `Readonly<Record<...>>` maps.

## Regenerating & Checking

Do **not** edit `generated.py` or `generated.ts` by hand. Edit `ontology/mira-*.ttl`
and regenerate:

```bash
python3 tools/generate_ontology_enums.py --write
python3 tools/generate_ontology_enums.py --check
```
