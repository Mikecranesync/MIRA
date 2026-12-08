#!/usr/bin/env python3
"""Append source-checked entries to an offline pack database."""

import argparse
import hashlib
import json
import re
import shutil
import sqlite3
import subprocess
from collections.abc import Callable
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory


def sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def pdf_page(path: Path, page: int) -> list[str]:
    data = subprocess.run(
        ["pdftotext", "-f", str(page), "-l", str(page), "-layout", str(path), "-"],
        capture_output=True, text=True, check=True,
    ).stdout
    return [" ".join(line.split()) for line in data.splitlines()]


def model_token(model: str) -> re.Pattern[str]:
    terms = [re.escape(term) for term in re.split(r"[\s_]+", model)]
    return re.compile(rf"(?<!\w){'[ _]+'.join(terms)}(?!\w)", re.IGNORECASE)


def cited_rows(
    pack: dict, source_name: str, read_page: Callable[[int], list[str]], *, labels_only: bool = False,
) -> list[tuple]:
    pages: dict[int, list[str]] = {}
    codes: set[tuple[str, str]] = set()
    rows = []
    entries = [("fault", entry) for entry in pack.get("faults", [])]
    entries += [("parameter", entry) for entry in pack.get("parameters", [])]
    entries += [("guide", entry) for entry in pack.get("guides", [])]
    for kind, entry in entries:
        page, code, title = entry["pdfPage"], entry["code"], entry["title"]
        if (type(page) is not int or page < 1 or not isinstance(title, str) or not title
                or not isinstance(code, str) or not re.fullmatch(r"[A-Za-z0-9]+(?:[ .-][A-Za-z0-9]+)*", code)
                or (kind, code.casefold()) in codes):
            raise ValueError(f"Invalid or duplicate {kind} in {source_name}: {entry}")
        if page not in pages:
            pages[page] = read_page(page)
        code_pattern = rf"(?<!\w){re.escape(code)}(?!\w)"
        title_pattern = re.escape(title)
        gap = max(0, 160 - len(code) - len(title))
        pattern = re.compile(rf"{code_pattern}.{{0,{gap}}}?{title_pattern}|{title_pattern}.{{0,{gap}}}?{code_pattern}\)?")
        match = next(filter(None, map(pattern.search, pages[page])), None)
        if not match or len(match[0]) > 160:
            raise ValueError(f"No exact {kind} and title in {source_name} at PDF page {page}: {code}")
        codes.add((kind, code.casefold()))
        # A parameter table can put example values between the identifier and label.
        excerpt = title if labels_only or kind == "parameter" else match[0]
        rows.append((pack["docId"], pack["manufacturer"], pack["series"], kind, code,
                     title, title, str(page), excerpt))
    if not rows:
        raise ValueError(f"Empty pack: {pack['docId']}")
    return rows


def repository_pages(source: dict, path: Path) -> dict[int, list[str]]:
    if sha256(path) != source["sha256"]:
        raise ValueError(f"Repository source checksum changed: {path.name}")
    page_records: dict[int, list[str]] = {}
    for record in json.loads(path.read_text()):
        if record.get("source_url") != source["documentId"] or record.get("vendor") != source["manufacturer"]:
            continue
        page = record.get("source_pages", "")
        content = record.get("content")
        if isinstance(page, str) and page.isdecimal() and isinstance(content, str) and content.strip():
            page_records.setdefault(int(page), []).append(" ".join(content.split()))
    if not page_records:
        raise ValueError(f"No matching OEM page extracts in {path.name}")
    return page_records


def insert_items(db: sqlite3.Connection, rows: list[tuple]) -> None:
    db.executemany(
        """INSERT INTO pack_items
           (doc_id, manufacturer, series, kind, code, title, body, pdf_page,
            excerpt, provenance_tier)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual_cited')""",
        rows,
    )


def import_repository_sources(db: sqlite3.Connection, inputs: Path, sources: list[dict]) -> None:
    if not sources:
        return
    db.execute("ALTER TABLE pack_manifests ADD COLUMN source_sha256 TEXT")
    seen_extracts = set()
    for source in sources:
        filename = source["json"]
        if Path(filename).name != filename or source["sha256"] in seen_extracts:
            raise ValueError(f"Invalid or duplicate repository extract: {filename}")
        seen_extracts.add(source["sha256"])
        pages = repository_pages(source, inputs / filename)
        models = set()
        for pack in source["packs"]:
            model = pack["model"].strip()
            if not model or model.casefold() in models or pack["manufacturer"] != source["manufacturer"]:
                raise ValueError(f"Invalid or duplicate model in {filename}: {model}")
            models.add(model.casefold())
            model_pattern = model_token(model)

            def read_page(page: int) -> list[str]:
                records = [record for record in pages.get(page, []) if model_pattern.search(record)]
                if not records:
                    raise ValueError(f"Model {model} not found on PDF page {page} in {filename}")
                return records

            rows = cited_rows(pack, filename, read_page, labels_only=True)
            db.execute(
                """INSERT INTO pack_manifests
                   (doc_id, manufacturer, series, trust_tier, source_file, source_sha256)
                   VALUES (?, ?, ?, 'candidate_manual_cited', ?, ?)""",
                (pack["docId"], pack["manufacturer"], pack["series"], source["repositoryUrl"], source["sha256"]),
            )
            insert_items(db, rows)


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
                path = inputs / filename
                if sha256(path) != item["pdfSha256"]:
                    raise ValueError(f"Manual checksum changed: {filename}")
                same_source = db.execute(
                    "SELECT series FROM pack_manifests WHERE pdf_sha256 = ?",
                    (item["pdfSha256"],),
                ).fetchall()
                model = item.get("model", "").strip()
                pattern = model_token(model) if model else None
                if same_source and (
                    pattern is None or not pattern.search(item["series"])
                    or any(pattern.search(series) for (series,) in same_source)
                ):
                    raise ValueError(f"Reused PDF must identify a distinct model: {item['docId']}")

                scope_page = item.get("modelScopePage")
                if scope_page is not None and (
                    same_source or pattern is None or not pattern.search(item["series"])
                    or type(scope_page) is not int or scope_page < 1
                    or not any(pattern.search(line) for line in pdf_page(path, scope_page))
                ):
                    raise ValueError(f"Invalid model applicability page in {filename}: {scope_page}")

                def read_page(page: int) -> list[str]:
                    lines = pdf_page(path, page)
                    if pattern and scope_page is None and not any(pattern.search(line) for line in lines):
                        raise ValueError(f"Model {model} not found on PDF page {page} in {filename}")
                    return lines

                rows = cited_rows(item, filename, read_page, labels_only=bool(model))
                db.execute(
                    """INSERT INTO pack_manifests
                       (doc_id, manufacturer, series, pdf_sha256, trust_tier, source_file)
                       VALUES (?, ?, ?, ?, 'candidate_manual_cited', ?)""",
                    (item["docId"], item["manufacturer"], item["series"],
                     item["pdfSha256"], item["sourceUrl"]),
                )
                insert_items(db, rows)
            import_repository_sources(db, inputs, config.get("repositorySources", []))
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
