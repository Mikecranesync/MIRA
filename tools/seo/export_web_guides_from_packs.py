#!/usr/bin/env python3
"""Export OEM fault-code reference entries from an offline pack SQLite snapshot.

Usage: python3 tools/seo/export_web_guides_from_packs.py PATH_TO_DB --dry-run
Omit --dry-run to emit JSON to stdout, or pass --format ts for a typed module.
The TypeScript module imports content-system.js from its eventual directory.

The reviewed source manifest binds each permissible fault code and PDF page to
an exact OEM PDF SHA-256. The exporter reads only structured SQLite columns.
It never reads pack titles, prose, excerpts, procedures, or local source paths.
"""

from __future__ import annotations

import argparse
import json
import re
import sqlite3
import sys
from collections import defaultdict
from contextlib import closing
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from urllib.parse import urlsplit

SOURCES = Path(__file__).with_name("verified_pack_guide_sources.json")
SLUG = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
CODE = re.compile(r"[A-Za-z0-9][A-Za-z0-9 /_.()-]{0,28}")
PAGE = re.compile(r"[1-9][0-9]{0,4}")
SHA256 = re.compile(r"[0-9a-f]{64}")


@dataclass(frozen=True)
class Manual:
    manufacturer: str
    model: str
    series: str
    category: str
    slug: str
    title: str
    publication: str
    revision: str
    published: str
    section: str
    url: str
    pdf_sha256: str
    verified: str
    verified_codes_by_pdf_page: dict[str, list[str]]

    def verified_pages(self) -> dict[str, int]:
        """Resolve only unambiguous code-page pairs from the reviewed manifest."""
        if not all(
            isinstance(value, str) and value.strip()
            for value in (
                self.manufacturer,
                self.model,
                self.series,
                self.category,
                self.title,
                self.publication,
                self.revision,
                self.published,
                self.section,
            )
        ) or not SLUG.fullmatch(self.slug):
            raise ValueError(f"Incomplete identity for {self.slug}")
        if not SHA256.fullmatch(self.pdf_sha256) or self.pdf_sha256 == "0" * 64:
            raise ValueError(f"Missing PDF checksum for {self.slug}")
        if date.fromisoformat(self.verified).isoformat() != self.verified:
            raise ValueError(f"Verification date must be YYYY-MM-DD for {self.slug}")
        url = urlsplit(self.url)
        if url.scheme != "https" or not url.hostname or url.username or url.fragment:
            raise ValueError(f"Provide the HTTPS OEM PDF URL without a fragment for {self.slug}")
        pages: dict[str, int] = {}
        seen: set[str] = set()
        for page, codes in self.verified_codes_by_pdf_page.items():
            if not PAGE.fullmatch(page) or not isinstance(codes, list) or not codes:
                raise ValueError(f"Invalid PDF page and code tuple for {self.slug}")
            for code in codes:
                if not CODE.fullmatch(code) or code.casefold() in seen:
                    raise ValueError(f"Invalid or ambiguous code in {self.slug}")
                seen.add(code.casefold())
                pages[code] = int(page)
        if not pages:
            raise ValueError(f"No verified code-page pairs for {self.slug}")
        return pages


def build_guide(manual: Manual, code: str, page: int) -> dict:
    code_slug = re.sub(r"[^a-z0-9]+", "-", code.lower()).strip("-")
    slug = f"{manual.slug}-fault-{code_slug}"
    heading = f"{manual.model} {code}"
    title = f"{heading} | FactoryLM"
    description = (
        f"Locate {heading} in the cited OEM publication. Open the exact PDF page "
        "and verify the drive model and display code."
    )
    if len(title) > 60 or not 120 <= len(description) <= 160:
        raise ValueError(f"Title or description length out of bounds for {slug}")
    reference = f"PDF page {page}"
    manual_url = f"{manual.url}#page={page}"
    return {
        "kind": "fault",
        "slug": slug,
        "path": f"/equipment/{slug}",
        "aliases": [],
        "manufacturer": manual.manufacturer,
        "exactModel": manual.model,
        "series": manual.model,
        "equipmentCategory": manual.category,
        "title": title,
        "metaDescription": description,
        "eyebrow": "OEM fault code reference",
        "h1": f"{heading} manual reference",
        "lede": f"Find the entry for {code} in publication {manual.publication}, {reference}.",
        "updated": manual.verified,
        "source": {
            "title": manual.title,
            "publicationNumber": manual.publication,
            "revision": manual.revision,
            "publishedDate": manual.published,
            "section": manual.section,
            "pages": reference,
            "officialUrl": manual_url,
            "verifiedDate": manual.verified,
            "scopeNote": f"Match the nameplate to {manual.model} and check the manual edition.",
        },
        "faults": [
            {
                "code": code,
                "name": f"Display code {code}",
                "faultType": "Display code",
                "pageRef": reference,
                "pdf_page": page,
                "manualUrl": manual_url,
                "summary": f"The cited entry is on {reference} of {manual.publication}.",
                "oemChecks": [f"Find {code} in the linked OEM entry on {reference}."],
            }
        ],
        "clearing": {
            "heading": "Before a reset",
            "safetyNote": "Follow site safety procedures and consult qualified personnel.",
            "steps": ["Record the full displayed code and nameplate model for the technician."],
        },
        "faqs": [
            {
                "question": f"Where is {code} listed for the {manual.model}?",
                "answer": f"See {reference} of {manual.publication} ({manual.revision}).",
            },
            {
                "question": "Which model does this reference cover?",
                "answer": f"It covers the {manual.manufacturer} {manual.model}.",
            },
            {
                "question": "Is the page number the PDF page or a printed label?",
                "answer": f"The link opens PDF page {page}.",
            },
        ],
        "relatedLinks": [
            {
                "href": "/equipment",
                "title": "Equipment guides",
                "subtitle": "OEM manuals and fault-code references",
            }
        ],
    }


def export_guides(database: Path, sources: Path = SOURCES) -> list[dict]:
    database = database.resolve(strict=True)
    if not database.is_file():
        raise ValueError("Expected an offline SQLite database file")
    if any(Path(f"{database}{suffix}").exists() for suffix in ("-wal", "-journal")):
        raise ValueError("Use a sealed SQLite snapshot without a WAL or rollback journal")

    manuals = {doc_id: Manual(**entry) for doc_id, entry in json.loads(sources.read_text()).items()}
    verified = {doc_id: manual.verified_pages() for doc_id, manual in manuals.items()}
    candidates: dict[tuple[str, str], set[tuple[str, int]]] = defaultdict(set)
    with closing(sqlite3.connect(f"{database.as_uri()}?mode=ro&immutable=1", uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA trusted_schema=OFF")
        for row in db.execute("""
            SELECT m.doc_id, m.manufacturer, m.series, m.pdf_sha256,
                   i.manufacturer, i.series, i.code, i.pdf_page
            FROM pack_manifests AS m
            JOIN pack_items AS i ON i.doc_id = m.doc_id
            WHERE i.kind = 'fault' AND i.provenance_tier = 'manual_cited'
        """):
            doc_id, pack_vendor, series, digest, item_vendor, item_series, code, raw_page = row
            manual = manuals.get(doc_id)
            if not manual or (pack_vendor, series, digest) != (
                manual.manufacturer,
                manual.series,
                manual.pdf_sha256,
            ):
                continue
            if item_vendor != pack_vendor or item_series not in (series, f"{pack_vendor} {series}"):
                continue
            if (
                not isinstance(code, str)
                or not CODE.fullmatch(code)
                or not PAGE.fullmatch(str(raw_page))
            ):
                continue
            candidates[doc_id, code.casefold()].add((code, int(raw_page)))

    guides = []
    for (doc_id, _), entries in sorted(candidates.items()):
        if len(entries) != 1:
            continue
        [(code, page)] = entries
        if page == verified[doc_id].get(code):
            guides.append(build_guide(manuals[doc_id], code, page))
    paths = {guide["path"] for guide in guides}
    if len(paths) != len(guides):
        raise ValueError("Verified fault codes produce duplicate guide paths")
    if not guides:
        raise ValueError("No pack rows matched the reviewed OEM code-page pairs")
    return guides


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path, help="Sealed mira_offline_packs.db snapshot")
    parser.add_argument("--sources", type=Path, default=SOURCES, help="Reviewed source manifest")
    parser.add_argument("--format", choices=("json", "ts"), default="json")
    parser.add_argument(
        "--dry-run", action="store_true", help="Verify and count without emitting guides"
    )
    args = parser.parse_args(argv)
    try:
        guides = export_guides(args.database, args.sources)
    except (OSError, sqlite3.Error, TypeError, ValueError) as error:
        parser.exit(1, f"Export failed: {error}\n")
    if args.dry_run:
        models = {guide["exactModel"] for guide in guides}
        model_label = "model" if len(models) == 1 else "models"
        print(
            f"Verified {len(guides)} guide entries across {len(models)} {model_label}. No files written."
        )
        return 0
    payload = json.dumps(guides, indent=2)
    if args.format == "ts":
        print('import type { EquipmentGuide, FaultEntry } from "./content-system.js";')
        print("type PackFaultGuide = Omit<EquipmentGuide, 'faults'> & {")
        print("  readonly faults: readonly (FaultEntry & { readonly pdf_page: number })[];")
        print("};\n")
        print(f"export const PACK_FAULT_GUIDES = {payload} satisfies readonly PackFaultGuide[];")
    else:
        print(payload)
    return 0


if __name__ == "__main__":
    sys.exit(main())
