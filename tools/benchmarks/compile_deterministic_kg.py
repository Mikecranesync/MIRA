#!/usr/bin/env python3
"""Clean-room 0-CU offline compiler for FactoryLM's deterministic Knowledge Graph (Arm E).

Compiles verified industrial relational structure from:
  1. ``--oem-db`` (required): Clean-room external OEM SQLite pack DB
     (e.g. ``mira_offline_packs_v2_external.db``) -> ``equipment``, ``manual``,
     family-scoped ``fault_code`` (``{doc_id}:{code}``), parameter/spec ``component``
     nodes, causal/resolution/control edges (``exhibited_fault``, ``has_component``,
     ``caused_by``, ``resolved_by``, ``controls``, ``references_drawing``), and
     bidirectional Rosetta Stone ``similar_to`` edges from ``concept_mappings``.
  2. ``--cv101-dir`` (optional): Electrical topology YAML model
     (e.g. ``plc/conv_simple_electrical/model``) -> ``CV-101`` ``equipment`` and
     ``electrical_component`` graph with strict evidence gating
     (``evidence: verified`` -> ``'verified'``; ``field_verify`` -> ``'proposed'``).
  3. ``--procedure-json`` (optional, gracefully skipped if absent): Diagnostic
     procedure JSON (e.g. ``smcflex_ch9.procedure.json``) -> symptom ``fault_code``,
     cause ``component``, and ``resolution`` graph with structured ``safety_prerequisites``
     (``S1``-``S3``).

Guarantees:
  - 0.00 CU, $0.00 spend, 100% deterministic (identical inputs -> identical SHA-256).
  - Exact 14 canonical ``ENTITY_TYPES`` and 19 canonical ``RELATIONSHIP_TYPES``.
  - Exact deterministic UUIDv5 entity/relationship IDs.
  - Atomic write + strict self-verification: 0 prose keys, 0 host paths,
    0 invalid entity/relationship types, 0 foreign-key errors,
    ``PRAGMA integrity_check == 'ok'``.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sqlite3
import sys
from collections import Counter
from pathlib import Path
from typing import Any

BENCH_DIR = Path(__file__).resolve().parent
REPO_ROOT = BENCH_DIR.parents[1]
MIRA_MCP_DIR = REPO_ROOT / "mira-mcp"
SAFETY_GUARD_DIR = REPO_ROOT / "packages" / "mira-safety-guard" / "python"
for _p in (MIRA_MCP_DIR, SAFETY_GUARD_DIR):
    _ps = str(_p)
    if _p.is_dir() and _ps not in sys.path:
        sys.path.insert(0, _ps)

import kg_sqlite_store as kgs  # noqa: E402

SCHEMA_VERSION = "mira-deterministic-kg/v1"
_SLUG_RE = re.compile(r"[^a-z0-9]+")
_PARAM_COND_CODE_RE = re.compile(r"^([A-Za-z0-9._-]+)")
_VALID_ENTITY_STATES = frozenset({"proposed", "verified", "rejected", "needs_review", "deprecated"})
_VALID_REL_STATES = frozenset({"proposed", "verified", "rejected", "needs_review"})
# Exact eligible provenance / trust tiers matching tools/sync_oem_packs_to_neon.py:41-49
ELIGIBLE_PROVENANCE_TIERS: frozenset[str] = frozenset(
    {
        "verified",
        "colab_verified",
        "approved",
        "human_approved",
        "manual_cited",
        "candidate_manual_cited",
    }
)
# Tenant-scoped, revoked, or Tier-4 quarantined markers that MUST NEVER enter the compiled KG
DENY_PACK_MARKERS: tuple[str, ...] = (
    "demag_other",
    "neon_shop_kb",
    "kb_chunks",
    "shop_kb",
    "tenant_",
    "private_upload",
    "customer_kb",
    "quarantined",
    "tier4",
)


def _is_denied_oem_record(*fields: Any) -> bool:
    for raw in fields:
        low = str(raw or "").strip().lower()
        if low and any(marker in low for marker in DENY_PACK_MARKERS):
            return True
    return False


def _is_eligible_tier(tier: Any) -> bool:
    return str(tier or "").strip().lower() in ELIGIBLE_PROVENANCE_TIERS


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _sha256_dir_yamls(directory: Path) -> str:
    h = hashlib.sha256()
    for p in sorted(directory.glob("*.yaml")):
        h.update(p.name.encode("utf-8"))
        h.update(b"\0")
        h.update(p.read_bytes())
        h.update(b"\0")
    return h.hexdigest()


def _slugify(text: str, *, max_len: int = 72) -> str:
    slug = _SLUG_RE.sub("_", (text or "").strip().lower()).strip("_")
    return slug[:max_len] or "item"


def _humanize(tag: str) -> str:
    cleaned = " ".join(str(tag or "").replace("_", " ").split()).strip()
    if not cleaned:
        return ""
    return cleaned[0].upper() + cleaned[1:]


def _clean_text(text: str, *, max_len: int = 160) -> str:
    s = " ".join(str(text or "").split()).strip()
    if not s or kgs.HOST_PATH_RE.search(s):
        return ""
    return s[:max_len]


def _canonical_json(obj: dict[str, Any]) -> str:
    san = kgs.sanitize_clean_room_dict(obj)
    return json.dumps(san, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _format_equipment_name(manufacturer: str, series: str, doc_id: str) -> str:
    mfg = _clean_text(manufacturer, max_len=60)
    ser = _clean_text(series, max_len=110)
    if ser and mfg:
        if ser.lower().startswith(mfg.lower()):
            return ser
        return f"{mfg} {ser}"[:160]
    return ser or mfg or _clean_text(doc_id, max_len=120)


def _infer_mfg_from_model(model: str) -> str:
    low = (model or "").lower()
    if "allen-bradley" in low or "micro820" in low or "rockwell" in low:
        return "Rockwell Automation"
    if "automationdirect" in low or "gs10" in low or "durapulse" in low:
        return "AutomationDirect"
    if "schneider" in low or "tesys" in low:
        return "Schneider Electric"
    if "mean well" in low:
        return "Mean Well"
    return ""


class GraphBuilder:
    """Deterministic in-memory KG accumulator enforcing MIRA canonical allowlists."""

    def __init__(self, *, tenant_id: str = kgs.DEFAULT_TENANT_ID) -> None:
        self.tenant_id = tenant_id
        self.entities: dict[str, dict[str, Any]] = {}
        self.relationships: dict[str, dict[str, Any]] = {}

    def add_entity(
        self,
        *,
        entity_type: str,
        entity_id: str,
        name: str,
        manufacturer: str = "",
        series: str = "",
        source_doc_id: str = "",
        source_page: str = "",
        approval_state: str = "verified",
        properties: dict[str, Any] | None = None,
    ) -> str:
        if entity_type not in kgs.ENTITY_TYPES_SET:
            raise ValueError(f"Invalid canonical entity_type: {entity_type!r}")
        if approval_state not in _VALID_ENTITY_STATES:
            raise ValueError(f"Invalid entity approval_state: {approval_state!r}")

        clean_eid = _clean_text(entity_id, max_len=180)
        if not clean_eid:
            raise ValueError(f"Entity ID cannot be empty or contain host path: {entity_id!r}")
        clean_name = _clean_text(name, max_len=180) or clean_eid
        clean_mfg = _clean_text(manufacturer, max_len=80)
        clean_ser = _clean_text(series, max_len=120)
        clean_doc = _clean_text(source_doc_id, max_len=120)
        clean_page = _clean_text(source_page, max_len=48)
        clean_props = kgs.sanitize_clean_room_dict(properties or {})

        uid = kgs.deterministic_entity_uuid(entity_type, clean_eid, self.tenant_id)
        existing = self.entities.get(uid)
        if existing is None:
            self.entities[uid] = {
                "id": uid,
                "tenant_id": self.tenant_id,
                "entity_type": entity_type,
                "entity_id": clean_eid,
                "name": clean_name,
                "manufacturer": clean_mfg,
                "series": clean_ser,
                "source_doc_id": clean_doc,
                "source_page": clean_page,
                "approval_state": approval_state,
                "properties": clean_props,
            }
        else:
            # Never downgrade a verified entity to proposed
            if existing["approval_state"] != "verified" and approval_state == "verified":
                existing["approval_state"] = "verified"
            if not existing["manufacturer"] and clean_mfg:
                existing["manufacturer"] = clean_mfg
            if not existing["series"] and clean_ser:
                existing["series"] = clean_ser
            if not existing["source_doc_id"] and clean_doc:
                existing["source_doc_id"] = clean_doc
            if not existing["source_page"] and clean_page:
                existing["source_page"] = clean_page
            # Merge additional clean properties without clobbering existing keys
            for k, v in clean_props.items():
                if k not in existing["properties"]:
                    existing["properties"][k] = v
        return uid

    def add_relationship(
        self,
        *,
        source_id: str,
        target_id: str,
        relationship_type: str,
        confidence: float = 1.0,
        source_doc_id: str = "",
        source_page: str = "",
        approval_state: str = "verified",
        properties: dict[str, Any] | None = None,
    ) -> str | None:
        if relationship_type not in kgs.RELATIONSHIP_TYPES_SET:
            raise ValueError(f"Invalid canonical relationship_type: {relationship_type!r}")
        if approval_state not in _VALID_REL_STATES:
            raise ValueError(f"Invalid relationship approval_state: {approval_state!r}")
        if not source_id or not target_id or source_id == target_id:
            return None
        if source_id not in self.entities or target_id not in self.entities:
            return None

        clean_doc = _clean_text(source_doc_id, max_len=120)
        clean_page = _clean_text(source_page, max_len=48)
        clean_props = kgs.sanitize_clean_room_dict(properties or {})
        conf = max(0.0, min(1.0, float(confidence)))

        rid = kgs.deterministic_relationship_uuid(
            source_id, target_id, relationship_type, self.tenant_id
        )
        existing = self.relationships.get(rid)
        if existing is None:
            self.relationships[rid] = {
                "id": rid,
                "tenant_id": self.tenant_id,
                "source_id": source_id,
                "target_id": target_id,
                "relationship_type": relationship_type,
                "confidence": conf,
                "source_doc_id": clean_doc,
                "source_page": clean_page,
                "approval_state": approval_state,
                "properties": clean_props,
            }
        else:
            # Never downgrade a verified relationship to proposed
            if existing["approval_state"] != "verified" and approval_state == "verified":
                existing["approval_state"] = "verified"
            if conf > existing["confidence"]:
                existing["confidence"] = conf
            if not existing["source_doc_id"] and clean_doc:
                existing["source_doc_id"] = clean_doc
            if not existing["source_page"] and clean_page:
                existing["source_page"] = clean_page
            for k, v in clean_props.items():
                if k not in existing["properties"]:
                    existing["properties"][k] = v
        return rid


def _open_readonly(path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def _extract_param_code_from_cond(cond_key: str) -> str:
    raw = str(cond_key or "").strip()
    if "=" in raw:
        raw = raw.split("=", 1)[0].strip()
    elif ":" in raw:
        raw = raw.split(":", 1)[0].strip()
    m = _PARAM_COND_CODE_RE.match(raw)
    return m.group(1).strip() if m else ""


def _code_aliases(code: str) -> list[str]:
    raw = (code or "").strip()
    if not raw:
        return []
    out = [raw.upper()]
    for tok in re.split(r"[\s,/]+", raw):
        t = tok.strip().upper()
        if t and t not in out:
            out.append(t)
    return out


def ingest_oem_db(builder: GraphBuilder, oem_db_path: Path) -> dict[str, str]:
    """Compile clean-room OEM packs + Rosetta Stone concept mappings into the KG.

    Returns a mapping ``doc_id -> equipment_uuid`` for downstream linking.
    """
    conn = _open_readonly(oem_db_path)
    try:
        doc_to_equip: dict[str, str] = {}
        doc_to_manual: dict[str, str] = {}
        doc_meta: dict[str, dict[str, str]] = {}
        rejected_docs: set[str] = set()

        manifest_cols = {str(r["name"]) for r in conn.execute("PRAGMA table_info(pack_manifests)")}
        sf_manifest_expr = "source_file" if "source_file" in manifest_cols else "'' AS source_file"

        # 1. Equipment & Manual nodes from eligible, non-quarantined pack_manifests
        for row in conn.execute(
            f"SELECT doc_id, manufacturer, series, pdf_sha256, trust_tier, {sf_manifest_expr} "
            "FROM pack_manifests ORDER BY doc_id ASC"
        ):
            doc_id = str(row["doc_id"]).strip()
            mfg = str(row["manufacturer"] or "").strip()
            series = str(row["series"] or "").strip()
            pdf_sha = str(row["pdf_sha256"] or "").strip()
            trust_tier = str(row["trust_tier"] or "").strip()
            source_file = str(row["source_file"] or "").strip()

            if _is_denied_oem_record(doc_id, trust_tier, source_file) or not _is_eligible_tier(
                trust_tier
            ):
                rejected_docs.add(doc_id)
                continue

            doc_meta[doc_id] = {"manufacturer": mfg, "series": series}

            equip_props: dict[str, Any] = {
                "doc_id": doc_id,
                "trust_tier": trust_tier,
            }
            if pdf_sha:
                equip_props["pdf_sha256"] = pdf_sha

            eq_uid = builder.add_entity(
                entity_type="equipment",
                entity_id=doc_id,
                name=_format_equipment_name(mfg, series, doc_id),
                manufacturer=mfg,
                series=series,
                source_doc_id=doc_id,
                approval_state="verified",
                properties=equip_props,
            )
            man_uid = builder.add_entity(
                entity_type="manual",
                entity_id=f"manual:{doc_id}",
                name=f"{series or doc_id} OEM Manual",
                manufacturer=mfg,
                series=series,
                source_doc_id=doc_id,
                approval_state="verified",
                properties=equip_props,
            )
            builder.add_relationship(
                source_id=eq_uid,
                target_id=man_uid,
                relationship_type="references_drawing",
                confidence=1.0,
                source_doc_id=doc_id,
                approval_state="verified",
                properties={"doc_id": doc_id},
            )
            doc_to_equip[doc_id] = eq_uid
            doc_to_manual[doc_id] = man_uid

        # Detect whether pack_items has structured_facts column
        item_cols = {str(r["name"]) for r in conn.execute("PRAGMA table_info(pack_items)")}
        has_sf = "structured_facts" in item_cols
        sf_expr = "structured_facts" if has_sf else "'{}' AS structured_facts"

        # 2. First pass: emit fault_code and parameter/spec component nodes + direct cause/resolution edges
        item_id_to_uid: dict[int, str] = {}
        doc_code_to_uid: dict[tuple[str, str], str] = {}
        doc_code_to_kind: dict[tuple[str, str], str] = {}
        deferred_crossrefs: list[dict[str, Any]] = []

        rows = conn.execute(
            f"""
            SELECT id, doc_id, manufacturer, series, kind, code, title,
                   pdf_page, printed_page, provenance_tier, concepts, {sf_expr}
            FROM pack_items
            WHERE kind IN ('fault', 'parameter', 'spec')
            ORDER BY doc_id ASC, kind ASC, code ASC, id ASC
            """
        ).fetchall()

        for row in rows:
            item_id = int(row["id"])
            doc_id = str(row["doc_id"]).strip()
            prov = str(row["provenance_tier"] or "").strip()
            eq_uid = doc_to_equip.get(doc_id)
            if (
                eq_uid is None
                or doc_id in rejected_docs
                or _is_denied_oem_record(doc_id, prov)
                or not _is_eligible_tier(prov)
            ):
                continue

            kind = str(row["kind"]).strip().lower()
            code = str(row["code"] or "").strip()
            title = str(row["title"] or "").strip()
            pdf_page = str(row["pdf_page"] or "").strip()
            printed_page = str(row["printed_page"] or "").strip()
            source_page = printed_page or pdf_page
            meta = doc_meta.get(doc_id, {})
            mfg = str(row["manufacturer"] or meta.get("manufacturer") or "").strip()
            series = str(row["series"] or meta.get("series") or "").strip()
            sf = kgs.sanitize_clean_room_dict(row["structured_facts"])

            props: dict[str, Any] = dict(sf)
            props["item_kind"] = kind
            if code:
                props["code"] = code
            if title:
                props["title"] = title[:160]
            if pdf_page:
                props["pdf_page"] = pdf_page
            if printed_page:
                props["printed_page"] = printed_page
            if prov:
                props["provenance_tier"] = prov
            concepts = str(row["concepts"] or "").strip()
            if concepts:
                props["concepts"] = concepts

            if kind == "fault":
                eid = f"{doc_id}:{code}" if code else f"{doc_id}:fault:{item_id}"
                label_prefix = f"{series or doc_id} {code}".strip()
                node_name = f"{label_prefix} — {title}" if title else label_prefix
                uid = builder.add_entity(
                    entity_type="fault_code",
                    entity_id=eid,
                    name=node_name,
                    manufacturer=mfg,
                    series=series,
                    source_doc_id=doc_id,
                    source_page=source_page,
                    approval_state="verified",
                    properties=props,
                )
                builder.add_relationship(
                    source_id=eq_uid,
                    target_id=uid,
                    relationship_type="exhibited_fault",
                    confidence=1.0,
                    source_doc_id=doc_id,
                    source_page=source_page,
                    approval_state="verified",
                    properties={"code": code} if code else {},
                )

                # Causal nodes from trigger_tags / cause_tags
                for tag_field in ("trigger_tags", "cause_tags"):
                    tags = sf.get(tag_field)
                    if isinstance(tags, str):
                        tags = [tags]
                    if isinstance(tags, list):
                        for raw_tag in tags:
                            tag = _clean_text(str(raw_tag), max_len=100)
                            if not tag:
                                continue
                            slug = _slugify(tag)
                            c_uid = builder.add_entity(
                                entity_type="component",
                                entity_id=f"cause:{slug}",
                                name=_humanize(tag),
                                source_doc_id=doc_id,
                                source_page=source_page,
                                approval_state="verified",
                                properties={"role": "fault_trigger", "tag": slug},
                            )
                            builder.add_relationship(
                                source_id=uid,
                                target_id=c_uid,
                                relationship_type="caused_by",
                                confidence=0.9,
                                source_doc_id=doc_id,
                                source_page=source_page,
                                approval_state="verified",
                                properties={"via": tag_field},
                            )

                # Causal nodes from affected_component
                aff = sf.get("affected_component")
                aff_list = [aff] if isinstance(aff, str) else (aff if isinstance(aff, list) else [])
                for raw_aff in aff_list:
                    aff_clean = _clean_text(str(raw_aff), max_len=100)
                    if not aff_clean:
                        continue
                    slug = _slugify(aff_clean)
                    sub_uid = builder.add_entity(
                        entity_type="component",
                        entity_id=f"subsystem:{slug}",
                        name=_humanize(aff_clean),
                        source_doc_id=doc_id,
                        source_page=source_page,
                        approval_state="verified",
                        properties={"role": "affected_component", "subsystem": slug},
                    )
                    builder.add_relationship(
                        source_id=uid,
                        target_id=sub_uid,
                        relationship_type="caused_by",
                        confidence=0.9,
                        source_doc_id=doc_id,
                        source_page=source_page,
                        approval_state="verified",
                        properties={"via": "affected_component"},
                    )

                # Resolution nodes from check_targets
                checks = sf.get("check_targets")
                chk_list = (
                    [checks]
                    if isinstance(checks, str)
                    else (checks if isinstance(checks, list) else [])
                )
                for raw_chk in chk_list:
                    chk_clean = _clean_text(str(raw_chk), max_len=100)
                    if not chk_clean:
                        continue
                    slug = _slugify(chk_clean)
                    res_uid = builder.add_entity(
                        entity_type="resolution",
                        entity_id=f"check:{slug}",
                        name=f"Check {_humanize(chk_clean)}",
                        source_doc_id=doc_id,
                        source_page=source_page,
                        approval_state="verified",
                        properties={"action_kind": "check_target", "target": slug},
                    )
                    builder.add_relationship(
                        source_id=uid,
                        target_id=res_uid,
                        relationship_type="resolved_by",
                        confidence=0.9,
                        source_doc_id=doc_id,
                        source_page=source_page,
                        approval_state="verified",
                        properties={"via": "check_targets"},
                    )

                # Resolution nodes from reset_condition / reset_method / reaction / acknowledge
                for field_name, label in (
                    ("reset_condition", "Reset condition"),
                    ("reset_method", "Reset method"),
                    ("reaction", "Drive reaction"),
                    ("acknowledge", "Fault acknowledge"),
                ):
                    raw_val = sf.get(field_name)
                    if not isinstance(raw_val, str):
                        continue
                    val = _clean_text(raw_val, max_len=120)
                    if not val or val.upper() == "NONE":
                        continue
                    slug = _slugify(val)
                    res_uid = builder.add_entity(
                        entity_type="resolution",
                        entity_id=f"{field_name}:{slug}",
                        name=f"{label}: {val}",
                        source_doc_id=doc_id,
                        source_page=source_page,
                        approval_state="verified",
                        properties={"action_kind": field_name, "value": val},
                    )
                    builder.add_relationship(
                        source_id=uid,
                        target_id=res_uid,
                        relationship_type="resolved_by",
                        confidence=0.95,
                        source_doc_id=doc_id,
                        source_page=source_page,
                        approval_state="verified",
                        properties={"via": field_name},
                    )
            else:
                # parameter or spec -> component node
                eid = f"{doc_id}:{code}" if code else f"{doc_id}:{kind}:{item_id}"
                label_prefix = f"{series or doc_id} {code}".strip()
                node_name = f"{label_prefix} — {title}" if title else label_prefix
                uid = builder.add_entity(
                    entity_type="component",
                    entity_id=eid,
                    name=node_name,
                    manufacturer=mfg,
                    series=series,
                    source_doc_id=doc_id,
                    source_page=source_page,
                    approval_state="verified",
                    properties=props,
                )
                builder.add_relationship(
                    source_id=eq_uid,
                    target_id=uid,
                    relationship_type="has_component",
                    confidence=1.0,
                    source_doc_id=doc_id,
                    source_page=source_page,
                    approval_state="verified",
                    properties={"item_kind": kind, **({"code": code} if code else {})},
                )

            item_id_to_uid[item_id] = uid
            for alias in _code_aliases(code):
                key = (doc_id, alias)
                if key not in doc_code_to_uid:
                    doc_code_to_uid[key] = uid
                    doc_code_to_kind[key] = kind

            rel_codes = sf.get("related_codes")
            param_conds = sf.get("param_conditions")
            if rel_codes or param_conds:
                deferred_crossrefs.append(
                    {
                        "uid": uid,
                        "doc_id": doc_id,
                        "kind": kind,
                        "source_page": source_page,
                        "related_codes": rel_codes if isinstance(rel_codes, list) else [],
                        "param_conditions": param_conds if isinstance(param_conds, dict) else {},
                    }
                )

        # 3. Second pass: intra-manual cross-references (related_codes & param_conditions)
        for ref in deferred_crossrefs:
            src_uid = ref["uid"]
            doc_id = ref["doc_id"]
            kind = ref["kind"]
            source_page = ref["source_page"]

            for raw_code in ref["related_codes"]:
                rc = str(raw_code or "").strip().upper()
                if not rc:
                    continue
                tgt_uid = doc_code_to_uid.get((doc_id, rc))
                if not tgt_uid or tgt_uid == src_uid:
                    continue
                tgt_kind = doc_code_to_kind.get((doc_id, rc), "")
                if kind == "fault":
                    builder.add_relationship(
                        source_id=src_uid,
                        target_id=tgt_uid,
                        relationship_type="caused_by",
                        confidence=0.85,
                        source_doc_id=doc_id,
                        source_page=source_page,
                        approval_state="verified",
                        properties={"via": "related_codes", "related_code": rc},
                    )
                    if tgt_kind in ("parameter", "spec"):
                        builder.add_relationship(
                            source_id=tgt_uid,
                            target_id=src_uid,
                            relationship_type="controls",
                            confidence=0.85,
                            source_doc_id=doc_id,
                            source_page=source_page,
                            approval_state="verified",
                            properties={"via": "fault_related_param", "related_code": rc},
                        )
                else:
                    builder.add_relationship(
                        source_id=src_uid,
                        target_id=tgt_uid,
                        relationship_type="controls",
                        confidence=0.85,
                        source_doc_id=doc_id,
                        source_page=source_page,
                        approval_state="verified",
                        properties={"via": "related_codes", "related_code": rc},
                    )

            for cond_k, cond_v in sorted(ref["param_conditions"].items()):
                ctrl_code = _extract_param_code_from_cond(str(cond_k)).upper()
                if not ctrl_code:
                    continue
                ctrl_uid = doc_code_to_uid.get((doc_id, ctrl_code))
                if not ctrl_uid or ctrl_uid == src_uid:
                    continue
                cond_props = {
                    "via": "param_conditions",
                    "condition": _clean_text(str(cond_k), max_len=64),
                    "effect": _clean_text(str(cond_v), max_len=120),
                }
                builder.add_relationship(
                    source_id=ctrl_uid,
                    target_id=src_uid,
                    relationship_type="controls",
                    confidence=0.9,
                    source_doc_id=doc_id,
                    source_page=source_page,
                    approval_state="verified",
                    properties=cond_props,
                )
                if kind == "fault":
                    builder.add_relationship(
                        source_id=src_uid,
                        target_id=ctrl_uid,
                        relationship_type="caused_by",
                        confidence=0.88,
                        source_doc_id=doc_id,
                        source_page=source_page,
                        approval_state="verified",
                        properties=cond_props,
                    )

        # 4. Third pass: bidirectional Rosetta Stone `similar_to` edges from concept_mappings
        cm_tables = {
            str(r[0]) for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        if "concept_mappings" in cm_tables and "canonical_concepts" in cm_tables:
            concept_groups: dict[str, dict[str, list[dict[str, Any]]]] = {}
            concept_labels: dict[str, str] = {}
            cm_rows = conn.execute(
                """
                SELECT m.id, m.concept_id, c.label, m.doc_id, m.item_id, m.code,
                       m.page_ref, m.provenance_tier
                FROM concept_mappings AS m
                JOIN canonical_concepts AS c ON c.concept_id = m.concept_id
                ORDER BY m.concept_id ASC, m.doc_id ASC, m.id ASC
                """
            ).fetchall()
            for r in cm_rows:
                cid = str(r["concept_id"]).strip()
                doc_id = str(r["doc_id"]).strip()
                cm_prov = str(r["provenance_tier"] or "").strip()
                if doc_id in rejected_docs or _is_denied_oem_record(doc_id, cm_prov):
                    continue
                if cm_prov and not _is_eligible_tier(cm_prov):
                    continue
                item_id = int(r["item_id"])
                code = str(r["code"] or "").strip()
                page_ref = str(r["page_ref"] or "").strip()
                uid = item_id_to_uid.get(item_id)
                if uid is None:
                    for alias in _code_aliases(code):
                        uid = doc_code_to_uid.get((doc_id, alias))
                        if uid is not None:
                            break
                if uid is None:
                    continue
                concept_labels[cid] = str(r["label"] or cid).strip()
                concept_groups.setdefault(cid, {}).setdefault(doc_id, []).append(
                    {
                        "uid": uid,
                        "doc_id": doc_id,
                        "code": code,
                        "page_ref": page_ref,
                        "item_id": item_id,
                    }
                )

            for cid in sorted(concept_groups):
                label = concept_labels.get(cid, cid)
                by_doc = concept_groups[cid]
                reps: list[dict[str, Any]] = []
                for doc_id in sorted(by_doc):
                    entries = by_doc[doc_id]
                    # Dedupe by uid preserving best page-cited entry
                    dedup: dict[str, dict[str, Any]] = {}
                    for e in entries:
                        prev = dedup.get(e["uid"])
                        if prev is None or (not prev["page_ref"] and e["page_ref"]):
                            dedup[e["uid"]] = e
                    ranked = sorted(
                        dedup.values(),
                        key=lambda x: (
                            0 if x["page_ref"] else 1,
                            len(x["code"]),
                            x["item_id"],
                        ),
                    )
                    rep = ranked[0]
                    reps.append(rep)
                    # Connect intra-family variants bidirectionally to canonical doc representative
                    for variant in ranked[1:]:
                        for src, tgt in ((variant, rep), (rep, variant)):
                            builder.add_relationship(
                                source_id=src["uid"],
                                target_id=tgt["uid"],
                                relationship_type="similar_to",
                                confidence=0.85,
                                source_doc_id=src["doc_id"],
                                source_page=src["page_ref"],
                                approval_state="verified",
                                properties={
                                    "concept_id": cid,
                                    "concept_label": label,
                                    "source_code": src["code"],
                                    "target_code": tgt["code"],
                                    "intra_family_variant": True,
                                },
                            )

                # Connect cross-doc canonical representatives bidirectionally
                for i in range(len(reps)):
                    a = reps[i]
                    for j in range(i + 1, len(reps)):
                        b = reps[j]
                        if a["doc_id"] == b["doc_id"]:
                            continue
                        for src, tgt in ((a, b), (b, a)):
                            builder.add_relationship(
                                source_id=src["uid"],
                                target_id=tgt["uid"],
                                relationship_type="similar_to",
                                confidence=0.92,
                                source_doc_id=src["doc_id"],
                                source_page=src["page_ref"],
                                approval_state="verified",
                                properties={
                                    "concept_id": cid,
                                    "concept_label": label,
                                    "source_code": src["code"],
                                    "target_code": tgt["code"],
                                    "target_doc_id": tgt["doc_id"],
                                    "target_page": tgt["page_ref"],
                                },
                            )

        return doc_to_equip
    finally:
        conn.close()


def _map_evidence_state(raw: Any) -> str:
    return "verified" if str(raw or "").strip().lower() == "verified" else "proposed"


def _extract_device_tag(endpoint: str, known_tags: set[str]) -> str | None:
    raw = str(endpoint or "").strip()
    if not raw:
        return None
    if raw in known_tags:
        return raw
    prefix = raw.split(".", 1)[0].strip()
    if prefix in known_tags:
        return prefix
    return None


def ingest_cv101_dir(
    builder: GraphBuilder,
    cv101_dir: Path,
    *,
    doc_to_equip: dict[str, str] | None = None,
) -> None:
    """Compile CV-101 electrical topology YAML files with strict verified/proposed gating."""
    import yaml  # Lazy import so OEM-only runs stay pure stdlib

    doc_id = "cv101_electrical_model"
    cv_uid = builder.add_entity(
        entity_type="equipment",
        entity_id="CV-101",
        name="CV-101 Garage Conveyor (Conv_Simple)",
        source_doc_id=doc_id,
        source_page="devices.yaml",
        approval_state="verified",
        properties={"project": "Conv_Simple", "asset": "CV-101"},
    )

    tag_to_uid: dict[str, str] = {}
    tag_to_state: dict[str, str] = {}

    # 1. devices.yaml
    devices_path = cv101_dir / "devices.yaml"
    if devices_path.is_file():
        data = yaml.safe_load(devices_path.read_text(encoding="utf-8")) or {}
        for dev in data.get("devices") or []:
            tag = str(dev.get("tag") or "").strip()
            if not tag:
                continue
            dev_type = str(dev.get("type") or "").strip()
            model = _clean_text(str(dev.get("model") or dev.get("short_label") or ""), max_len=120)
            role = _clean_text(str(dev.get("role") or ""), max_len=160)
            evidence = str(dev.get("evidence") or "field_verify").strip().lower()
            state = _map_evidence_state(evidence)
            mfg = _infer_mfg_from_model(model)

            d_uid = builder.add_entity(
                entity_type="electrical_component",
                entity_id=f"CV-101:{tag}",
                name=f"CV-101 {tag} ({dev_type})" if dev_type else f"CV-101 {tag}",
                manufacturer=mfg,
                series=model,
                source_doc_id=doc_id,
                source_page="devices.yaml",
                approval_state=state,
                properties={
                    "asset": "CV-101",
                    "tag": tag,
                    "device_type": dev_type,
                    "model": model,
                    "role": role,
                    "evidence": evidence,
                },
            )
            tag_to_uid[tag] = d_uid
            tag_to_state[tag] = state
            builder.add_relationship(
                source_id=cv_uid,
                target_id=d_uid,
                relationship_type="has_component",
                confidence=1.0 if state == "verified" else 0.5,
                source_doc_id=doc_id,
                source_page="devices.yaml",
                approval_state=state,
                properties={"tag": tag, "evidence": evidence},
            )

    # Link CV-101:VFD1 (GS10) to OEM GS10 pack inheriting VFD1's approval_state from devices.yaml
    if doc_to_equip and "VFD1" in tag_to_uid:
        vfd_state = tag_to_state.get("VFD1", "proposed")
        for gs10_doc in ("AUTOMATIONDIRECT-GS10-FULL", "durapulse_gs10"):
            oem_uid = doc_to_equip.get(gs10_doc)
            if oem_uid is not None:
                builder.add_relationship(
                    source_id=tag_to_uid["VFD1"],
                    target_id=oem_uid,
                    relationship_type="similar_to",
                    confidence=0.95 if vfd_state == "verified" else 0.5,
                    source_doc_id=doc_id,
                    source_page="devices.yaml",
                    approval_state=vfd_state,
                    properties={"matched_oem_doc_id": gs10_doc, "evidence": vfd_state},
                )
                break

    # 2. e002_oneline.yaml (power topology — field_verify segments MUST remain 'proposed')
    e002_path = cv101_dir / "e002_oneline.yaml"
    if e002_path.is_file():
        data = yaml.safe_load(e002_path.read_text(encoding="utf-8")) or {}
        sheet = str(data.get("sheet") or "E-002")
        for node in data.get("nodes") or []:
            nid = str(node.get("id") or "").strip()
            if not nid or nid in tag_to_uid:
                continue
            evidence = str(node.get("evidence") or "field_verify").strip().lower()
            state = _map_evidence_state(evidence)
            n_uid = builder.add_entity(
                entity_type="electrical_component",
                entity_id=f"CV-101:{nid}",
                name=f"CV-101 {node.get('label') or nid}",
                source_doc_id=doc_id,
                source_page=sheet,
                approval_state=state,
                properties={
                    "asset": "CV-101",
                    "tag": nid,
                    "kind": str(node.get("kind") or ""),
                    "evidence": evidence,
                },
            )
            tag_to_uid[nid] = n_uid

        for seg in data.get("segments") or []:
            src_tag = str(seg.get("from") or "").strip()
            dst_tag = str(seg.get("to") or "").strip()
            src_uid = tag_to_uid.get(src_tag)
            dst_uid = tag_to_uid.get(dst_tag)
            if not src_uid or not dst_uid:
                continue
            evidence = str(seg.get("evidence") or "field_verify").strip().lower()
            state = _map_evidence_state(evidence)
            rel_type = "protects" if src_tag == "CB1" else "feeds"
            builder.add_relationship(
                source_id=src_uid,
                target_id=dst_uid,
                relationship_type=rel_type,
                confidence=1.0 if state == "verified" else 0.5,
                source_doc_id=doc_id,
                source_page=sheet,
                approval_state=state,
                properties={
                    "label": _clean_text(str(seg.get("label") or ""), max_len=120),
                    "conductors": str(seg.get("conductors") or ""),
                    "n_conductors": seg.get("n_conductors"),
                    "evidence": evidence,
                },
            )

    # 3. e007_rs485.yaml (verified Modbus RTU link PLC1 -> VFD1; field_verify SH stays 'proposed')
    e007_path = cv101_dir / "e007_rs485.yaml"
    if e007_path.is_file():
        data = yaml.safe_load(e007_path.read_text(encoding="utf-8")) or {}
        sheet = str(data.get("sheet") or "E-007")
        cmd_words = data.get("command_words") or {}
        serial_cfg = data.get("serial_config") or {}
        verified_wires: list[str] = []

        for link in data.get("links") or []:
            w_label = str(link.get("wire_label") or "").strip()
            src_tag = str(link.get("src_device") or "").strip()
            dst_tag = str(link.get("dst_device") or "").strip()
            evidence = str(link.get("evidence") or "field_verify").strip().lower()
            state = _map_evidence_state(evidence)
            if state == "verified" and src_tag == "PLC1" and dst_tag == "VFD1":
                verified_wires.append(w_label)
            elif state == "proposed" and w_label and src_tag in tag_to_uid:
                sh_uid = builder.add_entity(
                    entity_type="electrical_component",
                    entity_id=f"CV-101:{w_label}",
                    name=f"CV-101 {w_label} ({link.get('signal') or 'conductor'})",
                    source_doc_id=doc_id,
                    source_page=sheet,
                    approval_state="proposed",
                    properties={
                        "wire_label": w_label,
                        "signal": str(link.get("signal") or ""),
                        "evidence": evidence,
                    },
                )
                builder.add_relationship(
                    source_id=tag_to_uid[src_tag],
                    target_id=sh_uid,
                    relationship_type="electrically_connected",
                    confidence=0.5,
                    source_doc_id=doc_id,
                    source_page=sheet,
                    approval_state="proposed",
                    properties={"wire_label": w_label, "evidence": evidence},
                )

        if verified_wires and "PLC1" in tag_to_uid and "VFD1" in tag_to_uid:
            rs485_props = {
                "protocol": "Modbus RTU",
                "channel": str(serial_cfg.get("channel") or "2"),
                "baud": str(serial_cfg.get("baud") or "9600"),
                "format": str(serial_cfg.get("format") or "8N1"),
                "node": str(serial_cfg.get("node") or "1"),
                "command_register": str(cmd_words.get("register") or "0x2000"),
                "fwd_run": cmd_words.get("fwd_run", 18),
                "rev_run": cmd_words.get("rev_run", 34),
                "stop": cmd_words.get("stop", 1),
                "freq_register": str(cmd_words.get("freq_register") or "0x2001"),
                "wires": verified_wires,
                "evidence": "verified",
            }
            builder.add_relationship(
                source_id=tag_to_uid["PLC1"],
                target_id=tag_to_uid["VFD1"],
                relationship_type="controls",
                confidence=1.0,
                source_doc_id=doc_id,
                source_page=sheet,
                approval_state="verified",
                properties=rs485_props,
            )
            builder.add_relationship(
                source_id=tag_to_uid["PLC1"],
                target_id=tag_to_uid["VFD1"],
                relationship_type="electrically_connected",
                confidence=1.0,
                source_doc_id=doc_id,
                source_page=sheet,
                approval_state="verified",
                properties={
                    "wires": verified_wires,
                    "cable": "Belden 3105A",
                    "evidence": "verified",
                },
            )

    # 4. terminals.yaml (verified PLC1 logical I/O mappings; aggregate multi-terminal edges cleanly)
    terms_path = cv101_dir / "terminals.yaml"
    if terms_path.is_file() and "PLC1" in tag_to_uid:
        data = yaml.safe_load(terms_path.read_text(encoding="utf-8")) or {}
        plc_data = data.get("PLC1") or {}
        plc_uid = tag_to_uid["PLC1"]

        grouped_terminals: dict[tuple[str, str, str], list[dict[str, str]]] = {}

        input_tag_map = {
            "I-00": ("SS1", "controls"),
            "I-01": ("SS1", "controls"),
            "I-02": ("S0", "protects"),
            "I-03": ("S0", "protects"),
            "I-04": ("S2", "controls"),
            "I-05": ("B1", "controls"),
        }
        for row in plc_data.get("inputs") or []:
            tid = str(row.get("id") or "").strip()
            if tid not in input_tag_map:
                continue
            dev_tag, rel_type = input_tag_map[tid]
            if dev_tag not in tag_to_uid:
                continue
            state = _map_evidence_state(row.get("status"))
            grouped_terminals.setdefault((tag_to_uid[dev_tag], plc_uid, rel_type), []).append(
                {
                    "terminal": tid,
                    "opc": str(row.get("opc") or ""),
                    "function": _clean_text(str(row.get("function") or ""), max_len=120),
                    "evidence": str(row.get("status") or ""),
                    "approval_state": state,
                }
            )

        output_tag_map = {
            "O-00": ("PL1", "controls"),
            "O-01": ("PL2", "controls"),
            "O-02": ("Q1", "controls"),
            "O-03": ("S2", "controls"),
        }
        for row in plc_data.get("outputs") or []:
            tid = str(row.get("id") or "").strip()
            if tid not in output_tag_map:
                continue
            dev_tag, rel_type = output_tag_map[tid]
            if dev_tag not in tag_to_uid:
                continue
            state = _map_evidence_state(row.get("status"))
            grouped_terminals.setdefault((plc_uid, tag_to_uid[dev_tag], rel_type), []).append(
                {
                    "terminal": tid,
                    "opc": str(row.get("opc") or ""),
                    "function": _clean_text(str(row.get("function") or ""), max_len=120),
                    "evidence": str(row.get("status") or ""),
                    "approval_state": state,
                }
            )

        for (src_uid, dst_uid, rel_type), entries in sorted(grouped_terminals.items()):
            verified_entries = [e for e in entries if e["approval_state"] == "verified"]
            if verified_entries:
                edge_state = "verified"
                chosen = sorted(verified_entries, key=lambda e: e["terminal"])
            else:
                edge_state = "proposed"
                chosen = sorted(entries, key=lambda e: e["terminal"])
            terminal_ids = [e["terminal"] for e in chosen]
            clean_terminals = [
                {
                    "terminal": e["terminal"],
                    "opc": e["opc"],
                    "function": e["function"],
                    "evidence": e["evidence"],
                }
                for e in chosen
            ]
            props: dict[str, Any] = {
                "terminal": ",".join(terminal_ids),
                "terminal_ids": terminal_ids,
                "terminals": clean_terminals,
                "evidence": edge_state,
            }
            if len(chosen) == 1:
                props["opc"] = chosen[0]["opc"]
                props["function"] = chosen[0]["function"]
            builder.add_relationship(
                source_id=src_uid,
                target_id=dst_uid,
                relationship_type=rel_type,
                confidence=1.0 if edge_state == "verified" else 0.5,
                source_doc_id=doc_id,
                source_page="terminals.yaml",
                approval_state=edge_state,
                properties=props,
            )

    # 5. wires.yaml (all field_verify conductors stay strictly 'proposed')
    wires_path = cv101_dir / "wires.yaml"
    if wires_path.is_file():
        data = yaml.safe_load(wires_path.read_text(encoding="utf-8")) or {}
        known_tags = set(tag_to_uid)
        for wire in data.get("wires") or []:
            src_tag = _extract_device_tag(str(wire.get("from") or ""), known_tags)
            dst_tag = _extract_device_tag(str(wire.get("to") or ""), known_tags)
            if not src_tag or not dst_tag or src_tag == dst_tag:
                continue
            state = _map_evidence_state(wire.get("status"))
            wtype = str(wire.get("type") or "").strip().lower()
            rel_type = (
                "feeds"
                if wtype in ("power_line", "motor_lead", "power_24vdc", "control_24vdc")
                else "electrically_connected"
            )
            builder.add_relationship(
                source_id=tag_to_uid[src_tag],
                target_id=tag_to_uid[dst_tag],
                relationship_type=rel_type,
                confidence=1.0 if state == "verified" else 0.5,
                source_doc_id=doc_id,
                source_page=str(wire.get("sheet") or "wires.yaml"),
                approval_state=state,
                properties={
                    "proposed_number": str(wire.get("proposed_number") or ""),
                    "signal": _clean_text(str(wire.get("signal") or ""), max_len=100),
                    "wire_type": wtype,
                    "evidence": str(wire.get("status") or "field_verify"),
                },
            )


def _compact_safety_prereqs(raw_prereqs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Build concise, non-verbatim clean-room safety prerequisite summaries (S1-S3)."""
    out: list[dict[str, Any]] = []
    for item in raw_prereqs:
        sid = str(item.get("id") or "").strip()
        if not sid:
            continue
        page = item.get("page")
        kind = str(item.get("kind") or "hazard").strip()
        low = str(item.get("text") or "").lower()
        # Distill strictly factual safety requirement tags (zero verbatim manual sentences)
        requirements: list[str] = []
        if "disconnect main power" in low or "disconnect" in low and "main power" in low:
            requirements.append("disconnect_main_power")
        if "hazardous voltage" in low or "shock hazard" in low:
            requirements.append("hazardous_voltage_when_off")
        if "nfpa 70e" in low or "qualified personnel" in low:
            requirements.append("nfpa_70e_qualified_personnel_only")
        if "megger" in low or "insulation resistance" in low:
            requirements.append("disconnect_motor_before_ir_megger_test_scr_damage")
        if "power module check" in low:
            requirements.append("mark_wires_and_record_parameters_before_power_module_check")
        out.append(
            {
                "id": sid,
                "page": f"p.{page}" if page is not None else "",
                "kind": kind,
                "requirements": requirements or [kind],
            }
        )
    return out


def ingest_procedure_json(builder: GraphBuilder, procedure_path: Path) -> None:
    """Compile diagnostic procedure JSON (e.g. SMC Flex Ch.9) with safety_prerequisites S1-S3."""
    data = json.loads(procedure_path.read_text(encoding="utf-8"))
    source = data.get("source") or {}
    applies = data.get("applies_to") or {}
    mfg = str(source.get("manufacturer") or "").strip()
    product = str(source.get("product") or "").strip()
    publication = str(source.get("publication") or procedure_path.stem).strip()
    chapter = str(source.get("chapter") or "").strip()
    product_family = str(applies.get("product_family") or _slugify(product or publication)).strip()
    procedure_id = str(data.get("procedure_id") or product_family).strip()

    safety_prereqs = _compact_safety_prereqs(data.get("safety_prerequisites") or [])
    prereq_by_id = {p["id"]: p for p in safety_prereqs}

    eq_uid = builder.add_entity(
        entity_type="equipment",
        entity_id=product_family,
        name=_format_equipment_name(mfg, product, product_family),
        manufacturer=mfg,
        series=product,
        source_doc_id=publication,
        approval_state="verified",
        properties={
            "procedure_id": procedure_id,
            "publication": publication,
            "safety_prerequisites": safety_prereqs,
        },
    )
    man_uid = builder.add_entity(
        entity_type="manual",
        entity_id=f"manual:{publication}",
        name=f"{product or product_family} ({publication}) {chapter}".strip(),
        manufacturer=mfg,
        series=product,
        source_doc_id=publication,
        approval_state="verified",
        properties={
            "publication": publication,
            "chapter": chapter,
            "revision_date": str(source.get("revision_date") or ""),
        },
    )
    builder.add_relationship(
        source_id=eq_uid,
        target_id=man_uid,
        relationship_type="references_drawing",
        confidence=1.0,
        source_doc_id=publication,
        approval_state="verified",
        properties={"procedure_id": procedure_id},
    )

    nodes = data.get("nodes") or {}
    symptom_fault_uids: dict[str, str] = {}
    measurement_uids: list[tuple[str, dict[str, Any]]] = []

    for node_id in sorted(nodes):
        node = nodes[node_id]
        ntype = str(node.get("type") or "").strip()
        page_num = node.get("page")
        source_page = f"p.{page_num}" if page_num is not None else ""

        if ntype == "symptom_table":
            table_name = _clean_text(str(node.get("table") or node_id), max_len=120)
            rows = node.get("rows") or {}
            for row_key in sorted(rows):
                row = rows[row_key]
                display = _clean_text(str(row.get("display") or row_key), max_len=100)
                f_eid = f"{product_family}:{node_id}:{row_key}"
                f_name = f"{product or product_family} {table_name} — {display}"
                f_uid = builder.add_entity(
                    entity_type="fault_code",
                    entity_id=f_eid,
                    name=f_name,
                    manufacturer=mfg,
                    series=product,
                    source_doc_id=publication,
                    source_page=source_page,
                    approval_state="verified",
                    properties={
                        "procedure_id": procedure_id,
                        "table": table_name,
                        "display": display,
                        "safety_prerequisites": safety_prereqs,
                    },
                )
                symptom_fault_uids[f"{node_id}:{row_key}"] = f_uid
                builder.add_relationship(
                    source_id=eq_uid,
                    target_id=f_uid,
                    relationship_type="exhibited_fault",
                    confidence=1.0,
                    source_doc_id=publication,
                    source_page=source_page,
                    approval_state="verified",
                    properties={"table": table_name, "display": display},
                )

                for raw_cause in row.get("causes") or []:
                    cause = _clean_text(str(raw_cause), max_len=140)
                    if not cause:
                        continue
                    c_uid = builder.add_entity(
                        entity_type="component",
                        entity_id=f"{product_family}:cause:{_slugify(cause)}",
                        name=cause,
                        manufacturer=mfg,
                        series=product,
                        source_doc_id=publication,
                        source_page=source_page,
                        approval_state="verified",
                        properties={"role": "diagnostic_cause", "procedure_id": procedure_id},
                    )
                    builder.add_relationship(
                        source_id=f_uid,
                        target_id=c_uid,
                        relationship_type="caused_by",
                        confidence=0.95,
                        source_doc_id=publication,
                        source_page=source_page,
                        approval_state="verified",
                        properties={"table": table_name},
                    )

                for raw_sol in row.get("solutions") or []:
                    sol = _clean_text(str(raw_sol), max_len=140)
                    if not sol:
                        continue
                    r_uid = builder.add_entity(
                        entity_type="resolution",
                        entity_id=f"{product_family}:res:{_slugify(sol)}",
                        name=sol,
                        manufacturer=mfg,
                        series=product,
                        source_doc_id=publication,
                        source_page=source_page,
                        approval_state="verified",
                        properties={
                            "action_kind": "diagnostic_solution",
                            "procedure_id": procedure_id,
                            "safety_prerequisites": safety_prereqs,
                        },
                    )
                    builder.add_relationship(
                        source_id=f_uid,
                        target_id=r_uid,
                        relationship_type="resolved_by",
                        confidence=0.95,
                        source_doc_id=publication,
                        source_page=source_page,
                        approval_state="verified",
                        properties={"table": table_name},
                    )

        elif ntype == "measurement":
            title = _clean_text(str(node.get("title") or node_id), max_len=120)
            req_ids = [str(s) for s in (node.get("requires_safety") or [])]
            req_prereqs = [prereq_by_id[s] for s in req_ids if s in prereq_by_id]
            pass_if = node.get("pass_if") or {}
            pass_criterion = (
                f"{pass_if.get('op', '')} {pass_if.get('value', '')} {node.get('unit', '')}".strip()
            )
            m_uid = builder.add_entity(
                entity_type="resolution",
                entity_id=f"{product_family}:{node_id}",
                name=f"{product or product_family} {title}",
                manufacturer=mfg,
                series=product,
                source_doc_id=publication,
                source_page=source_page,
                approval_state="verified",
                properties={
                    "action_kind": "measurement_test",
                    "procedure_id": procedure_id,
                    "quantity": str(node.get("quantity") or ""),
                    "unit": str(node.get("unit") or ""),
                    "terminals": list(node.get("per") or []),
                    "pass_criterion": pass_criterion,
                    "requires_safety": req_ids,
                    "safety_prerequisites": req_prereqs or safety_prereqs,
                },
            )
            measurement_uids.append((m_uid, {"source_page": source_page, "title": title}))

    for m_uid, meta in measurement_uids:
        for sym_key, f_uid in sorted(symptom_fault_uids.items()):
            if sym_key.endswith((":starting", ":stopped_0a")):
                builder.add_relationship(
                    source_id=f_uid,
                    target_id=m_uid,
                    relationship_type="resolved_by",
                    confidence=0.9,
                    source_doc_id=publication,
                    source_page=meta["source_page"],
                    approval_state="verified",
                    properties={"via": "measurement_test"},
                )


def _check_json_clean(raw: str) -> tuple[bool, bool]:
    """Return (has_forbidden_prose_key, has_host_path) for a JSON blob."""
    has_host = bool(kgs.HOST_PATH_RE.search(raw or ""))
    has_prose = False
    if not raw or not raw.strip():
        return False, has_host
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return False, has_host

    def _walk(obj: Any) -> None:
        nonlocal has_prose, has_host
        if isinstance(obj, dict):
            for k, v in obj.items():
                ks = str(k)
                if kgs.HOST_PATH_RE.search(ks):
                    has_host = True
                elif kgs.is_forbidden_clean_room_key(ks):
                    has_prose = True
                _walk(v)
        elif isinstance(obj, list):
            for item in obj:
                _walk(item)
        elif isinstance(obj, str):
            if kgs.HOST_PATH_RE.search(obj):
                has_host = True

    _walk(parsed)
    return has_prose, has_host


def verify_kg_db(db_path: Path) -> dict[str, Any]:
    """Run strict clean-room, schema, and integrity self-verification on a compiled KG SQLite DB."""
    conn = _open_readonly(db_path)
    try:
        integrity = [str(r[0]) for r in conn.execute("PRAGMA integrity_check").fetchall()]
        if integrity != ["ok"]:
            raise RuntimeError(f"SQLite PRAGMA integrity_check failed: {integrity}")

        fk_errors = conn.execute("PRAGMA foreign_key_check").fetchall()
        if fk_errors:
            raise RuntimeError(f"SQLite foreign_key_check failed with {len(fk_errors)} errors")

        invalid_etypes = [
            str(r[0])
            for r in conn.execute("SELECT DISTINCT entity_type FROM kg_entities").fetchall()
            if str(r[0]) not in kgs.ENTITY_TYPES_SET
        ]
        if invalid_etypes:
            raise RuntimeError(f"Invalid entity_type values in KG DB: {invalid_etypes}")

        invalid_rtypes = [
            str(r[0])
            for r in conn.execute(
                "SELECT DISTINCT relationship_type FROM kg_relationships"
            ).fetchall()
            if str(r[0]) not in kgs.RELATIONSHIP_TYPES_SET
        ]
        if invalid_rtypes:
            raise RuntimeError(f"Invalid relationship_type values in KG DB: {invalid_rtypes}")

        self_loops = conn.execute(
            "SELECT COUNT(*) FROM kg_relationships WHERE source_id = target_id"
        ).fetchone()[0]
        if self_loops:
            raise RuntimeError(f"Found {self_loops} self-loop relationships in KG DB")

        prose_violations = 0
        host_path_violations = 0

        for r in conn.execute("SELECT * FROM kg_entities"):
            for col in (
                "entity_id",
                "name",
                "manufacturer",
                "series",
                "source_doc_id",
                "source_page",
            ):
                if kgs.HOST_PATH_RE.search(str(r[col] or "")):
                    host_path_violations += 1
            p_hit, h_hit = _check_json_clean(str(r["properties"] or "{}"))
            prose_violations += int(p_hit)
            host_path_violations += int(h_hit)

        for r in conn.execute("SELECT * FROM kg_relationships"):
            for col in ("source_doc_id", "source_page"):
                if kgs.HOST_PATH_RE.search(str(r[col] or "")):
                    host_path_violations += 1
            p_hit, h_hit = _check_json_clean(str(r["properties"] or "{}"))
            prose_violations += int(p_hit)
            host_path_violations += int(h_hit)

        for r in conn.execute("SELECT key, value FROM kg_metadata"):
            if kgs.HOST_PATH_RE.search(str(r["key"] or "")) or kgs.HOST_PATH_RE.search(
                str(r["value"] or "")
            ):
                host_path_violations += 1

        if prose_violations > 0:
            raise RuntimeError(
                f"Clean-room audit FAILED: {prose_violations} forbidden prose keys detected"
            )
        if host_path_violations > 0:
            raise RuntimeError(
                f"Clean-room audit FAILED: {host_path_violations} host filesystem paths detected"
            )

        entity_counts = dict(
            conn.execute(
                "SELECT entity_type, COUNT(*) FROM kg_entities GROUP BY entity_type ORDER BY entity_type"
            ).fetchall()
        )
        entity_states = dict(
            conn.execute(
                "SELECT approval_state, COUNT(*) FROM kg_entities GROUP BY approval_state ORDER BY approval_state"
            ).fetchall()
        )
        rel_counts = dict(
            conn.execute(
                "SELECT relationship_type, COUNT(*) FROM kg_relationships "
                "GROUP BY relationship_type ORDER BY relationship_type"
            ).fetchall()
        )
        rel_states = dict(
            conn.execute(
                "SELECT approval_state, COUNT(*) FROM kg_relationships "
                "GROUP BY approval_state ORDER BY approval_state"
            ).fetchall()
        )
        return {
            "integrity_check": "ok",
            "foreign_key_errors": 0,
            "invalid_entity_types": 0,
            "invalid_relationship_types": 0,
            "self_loops": 0,
            "prose_violations": 0,
            "host_path_violations": 0,
            "total_entities": sum(entity_counts.values()),
            "entities_by_type": entity_counts,
            "entities_by_approval_state": entity_states,
            "total_relationships": sum(rel_counts.values()),
            "relationships_by_type": rel_counts,
            "relationships_by_approval_state": rel_states,
        }
    finally:
        conn.close()


def _create_schema(conn: sqlite3.Connection) -> None:
    etypes_sql = ", ".join(f"'{t}'" for t in kgs.ENTITY_TYPES)
    rtypes_sql = ", ".join(f"'{t}'" for t in kgs.RELATIONSHIP_TYPES)
    conn.executescript(
        f"""
        PRAGMA journal_mode = DELETE;
        PRAGMA page_size = 4096;
        PRAGMA foreign_keys = ON;

        CREATE TABLE kg_metadata (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE kg_entities (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            entity_type TEXT NOT NULL CHECK (entity_type IN ({etypes_sql})),
            entity_id TEXT NOT NULL,
            name TEXT NOT NULL,
            manufacturer TEXT NOT NULL DEFAULT '',
            series TEXT NOT NULL DEFAULT '',
            source_doc_id TEXT NOT NULL DEFAULT '',
            source_page TEXT NOT NULL DEFAULT '',
            approval_state TEXT NOT NULL DEFAULT 'proposed'
                CHECK (approval_state IN ('proposed', 'verified', 'rejected', 'needs_review', 'deprecated')),
            properties TEXT NOT NULL DEFAULT '{{}}',
            UNIQUE(tenant_id, entity_type, entity_id)
        );

        CREATE VIRTUAL TABLE kg_entities_fts USING fts5(
            entity_id,
            name,
            entity_type,
            manufacturer,
            series,
            source_doc_id,
            properties,
            content='kg_entities',
            content_rowid='rowid',
            tokenize='unicode61'
        );

        CREATE TRIGGER kg_entities_ai AFTER INSERT ON kg_entities BEGIN
            INSERT INTO kg_entities_fts(
                rowid, entity_id, name, entity_type, manufacturer, series, source_doc_id, properties
            ) VALUES (
                new.rowid, new.entity_id, new.name, new.entity_type,
                new.manufacturer, new.series, new.source_doc_id, new.properties
            );
        END;

        CREATE TABLE kg_relationships (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            source_id TEXT NOT NULL REFERENCES kg_entities(id) ON DELETE CASCADE,
            target_id TEXT NOT NULL REFERENCES kg_entities(id) ON DELETE CASCADE,
            relationship_type TEXT NOT NULL CHECK (relationship_type IN ({rtypes_sql})),
            confidence REAL NOT NULL DEFAULT 1.0,
            source_doc_id TEXT NOT NULL DEFAULT '',
            source_page TEXT NOT NULL DEFAULT '',
            approval_state TEXT NOT NULL DEFAULT 'proposed'
                CHECK (approval_state IN ('proposed', 'verified', 'rejected', 'needs_review')),
            properties TEXT NOT NULL DEFAULT '{{}}',
            CHECK (source_id != target_id),
            UNIQUE(tenant_id, source_id, target_id, relationship_type)
        );

        CREATE INDEX idx_kg_ent_approval_type ON kg_entities(approval_state, entity_type);
        CREATE INDEX idx_kg_ent_entity_id_low ON kg_entities(lower(entity_id));
        CREATE INDEX idx_kg_ent_name_low ON kg_entities(lower(name));
        CREATE INDEX idx_kg_ent_mfg_low ON kg_entities(lower(manufacturer));
        CREATE INDEX idx_kg_rel_source_type ON kg_relationships(source_id, relationship_type, approval_state);
        CREATE INDEX idx_kg_rel_target_type ON kg_relationships(target_id, relationship_type, approval_state);
        CREATE INDEX idx_kg_rel_approval_type ON kg_relationships(approval_state, relationship_type);
        """
    )


def compile_deterministic_kg(
    *,
    oem_db_path: Path,
    output_path: Path,
    cv101_dir: Path | None = None,
    procedure_json_path: Path | None = None,
    tenant_id: str = kgs.DEFAULT_TENANT_ID,
) -> dict[str, Any]:
    """Compile the deterministic KG SQLite DB atomically and self-verify all invariants."""
    if not oem_db_path.is_file():
        raise FileNotFoundError(f"OEM DB not found: {oem_db_path}")

    builder = GraphBuilder(tenant_id=tenant_id)
    doc_to_equip = ingest_oem_db(builder, oem_db_path)

    cv101_sha = ""
    if cv101_dir is not None and cv101_dir.is_dir():
        ingest_cv101_dir(builder, cv101_dir, doc_to_equip=doc_to_equip)
        cv101_sha = _sha256_dir_yamls(cv101_dir)

    proc_sha = ""
    if procedure_json_path is not None and procedure_json_path.is_file():
        ingest_procedure_json(builder, procedure_json_path)
        proc_sha = _sha256_file(procedure_json_path)

    output_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = output_path.with_name(f".{output_path.name}.tmp.{os.getpid()}")
    if tmp_path.exists():
        tmp_path.unlink()

    try:
        conn = sqlite3.connect(str(tmp_path))
        try:
            _create_schema(conn)
            sorted_entities = sorted(
                builder.entities.values(),
                key=lambda e: (e["entity_type"], e["entity_id"], e["id"]),
            )
            conn.executemany(
                """
                INSERT INTO kg_entities (
                    id, tenant_id, entity_type, entity_id, name,
                    manufacturer, series, source_doc_id, source_page,
                    approval_state, properties
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                [
                    (
                        e["id"],
                        e["tenant_id"],
                        e["entity_type"],
                        e["entity_id"],
                        e["name"],
                        e["manufacturer"],
                        e["series"],
                        e["source_doc_id"],
                        e["source_page"],
                        e["approval_state"],
                        _canonical_json(e["properties"]),
                    )
                    for e in sorted_entities
                ],
            )

            sorted_rels = sorted(
                builder.relationships.values(),
                key=lambda r: (r["relationship_type"], r["source_id"], r["target_id"], r["id"]),
            )
            conn.executemany(
                """
                INSERT INTO kg_relationships (
                    id, tenant_id, source_id, target_id, relationship_type,
                    confidence, source_doc_id, source_page, approval_state, properties
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                [
                    (
                        r["id"],
                        r["tenant_id"],
                        r["source_id"],
                        r["target_id"],
                        r["relationship_type"],
                        r["confidence"],
                        r["source_doc_id"],
                        r["source_page"],
                        r["approval_state"],
                        _canonical_json(r["properties"]),
                    )
                    for r in sorted_rels
                ],
            )

            ent_state_counts = Counter(e["approval_state"] for e in sorted_entities)
            rel_state_counts = Counter(r["approval_state"] for r in sorted_rels)
            meta_rows = [
                ("schema_version", SCHEMA_VERSION),
                ("oem_db_basename", oem_db_path.name),
                ("oem_db_sha256", _sha256_file(oem_db_path)),
                ("cv101_inputs_sha256", cv101_sha),
                ("procedure_json_sha256", proc_sha),
                ("entity_count", str(len(sorted_entities))),
                ("verified_entity_count", str(ent_state_counts.get("verified", 0))),
                ("proposed_entity_count", str(ent_state_counts.get("proposed", 0))),
                ("relationship_count", str(len(sorted_rels))),
                ("verified_relationship_count", str(rel_state_counts.get("verified", 0))),
                ("proposed_relationship_count", str(rel_state_counts.get("proposed", 0))),
                ("canonical_entity_types", json.dumps(list(kgs.ENTITY_TYPES))),
                ("canonical_relationship_types", json.dumps(list(kgs.RELATIONSHIP_TYPES))),
            ]
            conn.executemany("INSERT INTO kg_metadata (key, value) VALUES (?, ?)", meta_rows)
            conn.execute("INSERT INTO kg_entities_fts(kg_entities_fts) VALUES('optimize')")
            conn.commit()
        finally:
            conn.close()

        audit = verify_kg_db(tmp_path)
        os.replace(tmp_path, output_path)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink()
        raise

    return {
        "status": "ok",
        "schema_version": SCHEMA_VERSION,
        "output_path": str(output_path),
        "sha256": _sha256_file(output_path),
        "size_bytes": output_path.stat().st_size,
        "audit": audit,
    }


def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument(
        "--oem-db",
        type=Path,
        required=True,
        help="Path to clean-room external OEM SQLite DB (e.g. mira_offline_packs_v2_external.db).",
    )
    p.add_argument(
        "--output",
        type=Path,
        required=True,
        help="Output path for compiled deterministic KG SQLite DB.",
    )
    p.add_argument(
        "--cv101-dir",
        type=Path,
        default=None,
        help="Optional path to CV-101 electrical topology YAML dir (plc/conv_simple_electrical/model).",
    )
    p.add_argument(
        "--procedure-json",
        type=Path,
        default=None,
        help="Optional diagnostic procedure JSON (gracefully skipped if file does not exist).",
    )
    return p


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    summary = compile_deterministic_kg(
        oem_db_path=args.oem_db,
        output_path=args.output,
        cv101_dir=args.cv101_dir,
        procedure_json_path=args.procedure_json,
    )
    sys.stdout.write(json.dumps(summary, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
