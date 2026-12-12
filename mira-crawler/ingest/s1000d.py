"""S1000D data module extractor: XML data module -> structured text blocks.

S1000D is the international specification for technical publications used by
defence and aerospace programmes (the Air Force's structured technical data is
S1000D or older MIL-STD SGML). A publication is a set of *data modules*, each
an XML file identified by a Data Module Code (DMC) and an issue number.

This module turns one data module into the same block shape the PDF and HTML
extractors return (`{text, page_num, section, chunk_type?}`), plus citation
fields so an answer can cite the module and the exact issue it came from:

    dm_code        "DMC-S1000DBIKE-AAA-DA1-00-00-00AA-341A-A"
    issue_number   "003"  (with in_work "00")
    issue_date     "2019-06-28"
    title          "Brake system - Clean"

Safety rules this extractor enforces, because a maintenance answer is only as
safe as its source:

- WARNING and CAUTION text is never dropped. Inline warnings render ahead of
  the step they guard, and a step that points at a shared warning through
  `warningRefs` / `cautionRefs` gets that warning's text prepended.
- A module whose security classification is not "01" (unclassified) is refused
  unless the caller opts in, so a marked module cannot slip into a corpus.
- XML is parsed with entity expansion, DTD loading and network access all off.
  S1000D files usually carry a DOCTYPE with graphic entity declarations; those
  are ignored rather than resolved.

Only the content types a technician reads are rendered with structure
(descriptive, procedural, fault isolation). Anything else falls back to its
plain text so nothing silently disappears. All exceptions are caught: bad
input returns an empty list and logs why, matching converter.py.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field

logger = logging.getLogger("mira-crawler.s1000d")

UNCLASSIFIED = "01"

_DMC_PARTS = (
    "modelIdentCode",
    "systemDiffCode",
    "systemCode",
    ("subSystemCode", "subSubSystemCode"),
    "assyCode",
    ("disassyCode", "disassyCodeVariant"),
    ("infoCode", "infoCodeVariant"),
    "itemLocationCode",
)


class S1000DError(ValueError):
    """Raised for a module that must not be ingested (e.g. classified)."""


@dataclass
class DataModuleMeta:
    dm_code: str = ""
    issue_number: str = ""
    in_work: str = ""
    issue_date: str = ""
    title: str = ""
    language: str = ""
    security_classification: str = ""
    distribution: str = ""
    warnings: dict[str, str] = field(default_factory=dict)


# ---------------------------------------------------------------------------
# XML helpers (namespace-agnostic: S1000D elements carry no namespace, but
# some tools add one, so match on local name only)
# ---------------------------------------------------------------------------


def _local(tag) -> str:
    if not isinstance(tag, str):
        return ""
    return tag.rsplit("}", 1)[-1]


def _children(el, name: str) -> list:
    return [c for c in el if _local(c.tag) == name]


def _child(el, name: str):
    for c in el:
        if _local(c.tag) == name:
            return c
    return None


def _find(el, *path: str):
    cur = el
    for name in path:
        if cur is None:
            return None
        cur = _child(cur, name)
    return cur


def _iter(el, name: str):
    for d in el.iter():
        if _local(d.tag) == name:
            yield d


def _text(el) -> str:
    """All text under el, whitespace-collapsed."""
    if el is None:
        return ""
    return " ".join("".join(el.itertext()).split())


# ---------------------------------------------------------------------------
# Identification and status
# ---------------------------------------------------------------------------


def _dm_code(dmcode) -> str:
    if dmcode is None:
        return ""
    parts = []
    for part in _DMC_PARTS:
        if isinstance(part, tuple):
            parts.append("".join(dmcode.get(p, "") for p in part))
        else:
            parts.append(dmcode.get(part, ""))
    if not any(parts):
        return ""
    return "DMC-" + "-".join(parts)


def _read_meta(root) -> DataModuleMeta:
    meta = DataModuleMeta()
    ident = _find(root, "identAndStatusSection", "dmAddress", "dmIdent")
    if ident is not None:
        meta.dm_code = _dm_code(_child(ident, "dmCode"))
        issue = _child(ident, "issueInfo")
        if issue is not None:
            meta.issue_number = issue.get("issueNumber", "")
            meta.in_work = issue.get("inWork", "")
        lang = _child(ident, "language")
        if lang is not None:
            meta.language = "-".join(
                v for v in (lang.get("languageIsoCode", ""), lang.get("countryIsoCode", "")) if v
            )
    items = _find(root, "identAndStatusSection", "dmAddress", "dmAddressItems")
    if items is not None:
        date = _child(items, "issueDate")
        if date is not None and date.get("year"):
            meta.issue_date = "-".join(
                (date.get("year", ""), date.get("month", "").zfill(2), date.get("day", "").zfill(2))
            )
        title = _child(items, "dmTitle")
        if title is not None:
            tech = _text(_child(title, "techName"))
            info = _text(_child(title, "infoName"))
            meta.title = f"{tech} - {info}" if tech and info else (tech or info)
    status = _find(root, "identAndStatusSection", "dmStatus")
    if status is not None:
        sec = _child(status, "security")
        if sec is not None:
            meta.security_classification = sec.get("securityClassification", "")
        dist = next(_iter(status, "dataDistribution"), None)
        meta.distribution = _text(dist)
    # Shared warnings/cautions, addressed by id from step attributes.
    for kind in ("warning", "caution"):
        for w in _iter(root, kind):
            wid = w.get("id")
            if wid:
                meta.warnings[wid] = f"{kind.upper()}: {_text(w)}"
    return meta


# ---------------------------------------------------------------------------
# Content rendering
# ---------------------------------------------------------------------------


def _inline_safety(el) -> list[str]:
    """Direct warning/caution/note children of el, in document order."""
    out = []
    for c in el:
        name = _local(c.tag)
        if name in ("warning", "caution"):
            out.append(f"{name.upper()}: {_text(c)}")
        elif name == "note":
            out.append(f"NOTE: {_text(c)}")
    return out


def _referenced_safety(el, meta: DataModuleMeta) -> list[str]:
    out = []
    for attr in ("warningRefs", "cautionRefs"):
        for ref in (el.get(attr) or "").split():
            text = meta.warnings.get(ref)
            if text:
                out.append(text)
    return out


def _body_text(
    el, skip=("title", "warning", "caution", "note", "proceduralStep", "levelledPara")
) -> str:
    parts = []
    for c in el:
        if _local(c.tag) in skip:
            continue
        t = _text(c)
        if t:
            parts.append(t)
    return "\n".join(parts)


def _render_steps(parent, meta: DataModuleMeta, prefix: str, lines: list[str]) -> None:
    n = 0
    for step in _children(parent, "proceduralStep"):
        n += 1
        num = f"{prefix}{n}"
        lines.extend(_referenced_safety(step, meta))
        lines.extend(_inline_safety(step))
        body = _body_text(step)
        title = _text(_child(step, "title"))
        line = " ".join(v for v in (title, body) if v)
        if line:
            lines.append(f"{num}. {line}")
        _render_steps(step, meta, f"{num}.", lines)


def _blocks_from_procedure(proc, meta: DataModuleMeta) -> list[tuple[str, str]]:
    sections: list[tuple[str, str]] = []
    prelim = _child(proc, "preliminaryRqmts")
    if prelim is not None:
        # Every warning and caution here is rendered, with or without an id.
        safety = [
            f"{_local(w.tag).upper()}: {_text(w)}"
            for w in prelim.iter()
            if _local(w.tag) in ("warning", "caution") and _text(w)
        ]
        other = []
        for name, label in (
            ("reqCondGroup", "Required conditions"),
            ("reqPersons", "Personnel"),
            ("reqSupportEquips", "Support equipment"),
            ("reqSupplies", "Supplies"),
            ("reqSpares", "Spares"),
        ):
            t = _text(_child(prelim, name))
            if t:
                other.append(f"{label}: {t}")
        text = "\n".join(safety + other)
        if text:
            sections.append(("Preliminary requirements", text))
    main = _child(proc, "mainProcedure")
    if main is not None:
        lines: list[str] = []
        _render_steps(main, meta, "", lines)
        if lines:
            sections.append(("Procedure", "\n".join(lines)))
    close = _child(proc, "closeRqmts")
    if close is not None and _text(close):
        sections.append(("Requirements after job completion", _text(close)))
    return sections


def _blocks_from_description(desc, meta: DataModuleMeta) -> list[tuple[str, str]]:
    sections: list[tuple[str, str]] = []

    def walk(el, heading_path: list[str]) -> None:
        for lp in _children(el, "levelledPara"):
            title = _text(_child(lp, "title"))
            path = heading_path + ([title] if title else [])
            lines = _referenced_safety(lp, meta) + _inline_safety(lp)
            body = _body_text(lp)
            if body:
                lines.append(body)
            if lines:
                sections.append((" > ".join(path), "\n".join(lines)))
            walk(lp, path)

    lead = _body_text(desc)
    if lead:
        sections.append(("", lead))
    walk(desc, [])
    return sections


def _blocks_from_fault_isolation(fi, meta: DataModuleMeta) -> list[tuple[str, str]]:
    sections: list[tuple[str, str]] = []
    for proc in _iter(fi, "faultIsolationProcedure"):
        fault = _text(_child(proc, "fault")) or _text(_child(proc, "faultDescr"))
        lines = []
        for step in _iter(proc, "isolationStep"):
            sid = step.get("id", "")
            lines.extend(_referenced_safety(step, meta))
            lines.extend(_inline_safety(step))
            action = _text(_child(step, "action"))
            question = _text(_child(step, "isolationStepQuestion"))
            answers = []
            ans = _child(step, "isolationStepAnswer")
            if ans is not None:
                for choice in ans.iter():
                    if _local(choice.tag) in ("yesAnswer", "noAnswer"):
                        label = "Yes" if _local(choice.tag) == "yesAnswer" else "No"
                        answers.append(f"{label} -> {choice.get('nextActionRefId', '')}".strip())
            line = " ".join(v for v in (f"[{sid}]" if sid else "", action, question) if v)
            if answers:
                line += " (" + "; ".join(answers) + ")"
            if line:
                lines.append(line)
        for end in _iter(proc, "isolationProcedureEnd"):
            t = _text(end)
            if t:
                lines.append(f"[{end.get('id', 'end')}] {t}")
        if lines:
            sections.append(
                (f"Fault isolation: {fault}" if fault else "Fault isolation", "\n".join(lines))
            )
    return sections


_RENDERERS = {
    "procedure": _blocks_from_procedure,
    "description": _blocks_from_description,
    "faultIsolation": _blocks_from_fault_isolation,
}


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


def parse_data_module(data: bytes):
    """Parse bytes safely. Returns the root element or raises."""
    from lxml import etree

    parser = etree.XMLParser(
        resolve_entities=False,
        load_dtd=False,
        no_network=True,
        huge_tree=False,
        remove_comments=True,
        remove_pis=True,
    )
    root = etree.fromstring(data, parser=parser)
    if _local(root.tag) != "dmodule":
        raise S1000DError(f"not an S1000D data module (root <{_local(root.tag)}>)")
    return root


def read_meta(data: bytes) -> DataModuleMeta:
    return _read_meta(parse_data_module(data))


def extract_from_s1000d(
    data: bytes, min_chars: int = 20, allow_classified: bool = False
) -> list[dict]:
    """Extract citable text blocks from one S1000D data module.

    Returns [] for anything that is not a readable, releasable data module.
    """
    try:
        root = parse_data_module(data)
        meta = _read_meta(root)
        if (
            meta.security_classification
            and meta.security_classification != UNCLASSIFIED
            and not allow_classified
        ):
            raise S1000DError(
                f"{meta.dm_code or 'data module'} is security classification "
                f"{meta.security_classification}, not 01 (unclassified); refusing to ingest"
            )
        content = _child(root, "content")
        if content is None:
            return []
        sections: list[tuple[str, str]] = []
        for kind in content:
            renderer = _RENDERERS.get(_local(kind.tag))
            if renderer is not None:
                sections.extend(renderer(kind, meta))
            elif _local(kind.tag) not in ("refs", "warningsAndCautions"):
                t = _text(kind)
                if t:
                    sections.append((_local(kind.tag), t))
    except S1000DError as e:
        logger.warning("S1000D refused: %s", e)
        return []
    except Exception as e:  # malformed XML, unexpected structure
        logger.warning("S1000D extraction failed: %s", e)
        return []

    citation = meta.dm_code
    if meta.issue_number:
        citation += f" issue {meta.issue_number}" + (f"-{meta.in_work}" if meta.in_work else "")
    blocks = []
    for heading, body in sections:
        if len(body) < min_chars:
            continue
        section = " > ".join(v for v in (meta.title, heading) if v)
        blocks.append(
            {
                "text": body,
                "page_num": None,
                "section": section,
                "chunk_type": "s1000d",
                "dm_code": meta.dm_code,
                "issue_number": meta.issue_number,
                "in_work": meta.in_work,
                "issue_date": meta.issue_date,
                "citation": citation,
            }
        )
    logger.info("Extracted %d blocks from S1000D %s", len(blocks), citation or "data module")
    return blocks
