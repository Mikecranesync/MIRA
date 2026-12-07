#!/usr/bin/env python3
"""Append source-checked entries to an offline pack database."""

import argparse
import hashlib
import json
import re
import shutil
import sqlite3
import subprocess
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory


def sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def cited_rows(manual: dict, path: Path) -> list[tuple]:
    if sha256(path) != manual["pdfSha256"]:
        raise ValueError(f"Manual checksum changed: {path.name}")
    pages: dict[int, list[str]] = {}
    codes: set[tuple[str, str]] = set()
    rows = []
    entries = [("fault", entry) for entry in manual.get("faults", [])]
    entries += [("parameter", entry) for entry in manual.get("parameters", [])]
    entries += [("guide", entry) for entry in manual.get("guides", [])]
    for kind, entry in entries:
        page, code, title = entry["pdfPage"], entry["code"], entry["title"]
        if (type(page) is not int or page < 1 or not isinstance(title, str) or not title
                or not isinstance(code, str) or not re.fullmatch(r"[A-Za-z0-9]+(?:[ .-][A-Za-z0-9]+)*", code)
                or (kind, code.casefold()) in codes):
            raise ValueError(f"Invalid or duplicate {kind} in {path.name}: {entry}")
        if page not in pages:
            data = subprocess.run(
                ["pdftotext", "-f", str(page), "-l", str(page), "-layout", str(path), "-"],
                capture_output=True, text=True, check=True,
            ).stdout
            pages[page] = [" ".join(line.split()) for line in data.splitlines()]
        code_pattern = rf"(?<!\w){re.escape(code)}(?!\w)"
        title_pattern = re.escape(title)
        pattern = re.compile(rf"{code_pattern}.*?{title_pattern}|{title_pattern}.*?{code_pattern}\)?")
        match = next(filter(None, map(pattern.search, pages[page])), None)
        if not match or len(match[0]) > 160:
            raise ValueError(f"No exact {kind} and title on {path.name} PDF page {page}: {code}")
        codes.add((kind, code.casefold()))
        # A parameter table can put example values between the identifier and label.
        excerpt = title if kind == "parameter" else match[0]
        rows.append((manual["docId"], manual["manufacturer"], manual["series"], kind, code,
                     title, title, str(page), excerpt))
    if not rows:
        raise ValueError(f"Empty pack: {manual['docId']}")
    return rows


def import_packs(base: Path, inputs: Path, manifest: Path, output: Path) -> None:
    config = json.loads(manifest.read_text())
    if sha256(base) != config["baseDbSha256"] or base.resolve() == output.resolve():
        raise ValueError("Use the pinned base database and a separate output path")
    if output.exists():
        raise FileExistsError(output)
    manuals = config["manuals"]
    if not manuals:
        raise ValueError("The manifest must include at least one manual")
    with TemporaryDirectory(dir=output.parent) as temp:
        candidate = Path(temp) / output.name
        shutil.copyfile(base, candidate)
        with closing(sqlite3.connect(candidate)) as db, db:
            for item in manuals:
                filename = item["pdf"]
                if Path(filename).name != filename:
                    raise ValueError(f"Expected a manual filename: {filename}")
                if db.execute(
                    "SELECT 1 FROM pack_manifests WHERE doc_id = ? OR pdf_sha256 = ?",
                    (item["docId"], item["pdfSha256"]),
                ).fetchone():
                    raise ValueError(f"Duplicate document or source hash: {item['docId']}")
                rows = cited_rows(item, inputs / filename)
                db.execute(
                    """INSERT INTO pack_manifests
                       (doc_id, manufacturer, series, pdf_sha256, trust_tier, source_file)
                       VALUES (?, ?, ?, ?, 'candidate_manual_cited', ?)""",
                    (item["docId"], item["manufacturer"], item["series"],
                     item["pdfSha256"], item["sourceUrl"]),
                )
                db.executemany(
                    """INSERT INTO pack_items
                       (doc_id, manufacturer, series, kind, code, title, body, pdf_page,
                        excerpt, provenance_tier)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual_cited')""",
                    rows,
                )
            if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                raise ValueError("SQLite integrity check failed")
            missing = db.execute(
                "SELECT id FROM pack_items EXCEPT SELECT rowid FROM pack_items_fts LIMIT 1"
            ).fetchone()
            if missing:
                raise ValueError(f"Missing full-text index row: {missing[0]}")
        candidate.replace(output)
    print(f"{sha256(output)}  {output}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True, type=Path)
    parser.add_argument("--manuals", required=True, type=Path)
    parser.add_argument("--manifest", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    import_packs(args.base, args.manuals, args.manifest, args.output)
