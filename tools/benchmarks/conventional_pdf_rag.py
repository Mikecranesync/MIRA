#!/usr/bin/env python3
"""Conventional Document Retrieval (Arm C) baseline over the exact same original OEM PDFs.

Provides a fair, non-handicapped, deterministic chunked BM25/FTS5 document retrieval
index over 100% of pages across the original OEM PDF library — deliberately WITHOUT
FactoryLM's structured knowledge packs, Rosetta Stone cross-vendor ontology, equipment
alias normalization, or ``mira-safety-guard`` deterministic safety interlocks.

Used as Arm C in the 4-arm competitive advantage benchmark:
  - Arm A: AI alone (no tools)
  - Arm B: AI + native web search
  - Arm C: AI + conventional OEM PDF document retrieval (this module)
  - Arm D: AI + FactoryLM MCP (``external_readonly``)
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sqlite3
import sys
import time
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path
from typing import Any

DEFAULT_MANUALS_ROOT = Path(
    os.environ.get(
        "FACTORYLM_MANUALS_ROOT",
        str(Path.home() / "factorylm" / "tools" / "colab" / "public_manuals"),
    )
)
DEFAULT_CHUNK_CHARS = 1000
DEFAULT_OVERLAP_CHARS = 200

_TOKEN_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._+-]*")
_RE_DOUBLE_GLYPH_TOKEN = re.compile(r"\b(?:([A-Z0-9])\1(?:\s+([A-Z0-9])\2){1,6})\b")


def _collapse_doubled_glyphs(text: str) -> str:
    """Fix PDF bold-shadow glyph doubling (e.g. 'SS OO FF' -> 'SOF', 'OO BB FF' -> 'OBF')."""

    def _repl(match: re.Match[str]) -> str:
        parts = match.group(0).split()
        if all(len(p) == 2 and p[0] == p[1] for p in parts):
            return "".join(p[0] for p in parts)
        return match.group(0)

    return _RE_DOUBLE_GLYPH_TOKEN.sub(_repl, text)


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _chunk_text(
    text: str,
    *,
    chunk_chars: int = DEFAULT_CHUNK_CHARS,
    overlap_chars: int = DEFAULT_OVERLAP_CHARS,
) -> list[str]:
    cleaned = re.sub(r"[ \t]+", " ", (text or "").replace("\x00", " ")).strip()
    if not cleaned:
        return []
    if len(cleaned) <= chunk_chars:
        return [cleaned]
    chunks: list[str] = []
    step = max(100, chunk_chars - overlap_chars)
    pos = 0
    while pos < len(cleaned):
        piece = cleaned[pos : pos + chunk_chars].strip()
        if piece:
            chunks.append(piece)
        if pos + chunk_chars >= len(cleaned):
            break
        pos += step
    return chunks


def _extract_pdf_chunks(
    pdf_path_str: str,
    chunk_chars: int,
    overlap_chars: int,
) -> dict[str, Any]:
    from pypdf import PdfReader

    path = Path(pdf_path_str)
    sha = hashlib.sha256(path.read_bytes()).hexdigest()
    reader = PdfReader(str(path))
    total_pages = len(reader.pages)
    rows: list[tuple[int, int, str]] = []
    for idx in range(total_pages):
        try:
            raw = _collapse_doubled_glyphs(reader.pages[idx].extract_text() or "")
        except Exception:
            raw = ""
        for c_idx, chunk in enumerate(
            _chunk_text(raw, chunk_chars=chunk_chars, overlap_chars=overlap_chars)
        ):
            rows.append((idx + 1, c_idx, chunk))
    return {
        "doc_id": path.stem,
        "filename": path.name,
        "path": str(path),
        "pdf_sha256": sha,
        "total_pages": total_pages,
        "chunks": rows,
    }


def build_conventional_rag_db(
    *,
    manuals_root: Path = DEFAULT_MANUALS_ROOT,
    out_db: Path,
    manifest_path: Path | None = None,
    include_textbooks: bool = False,
    chunk_chars: int = DEFAULT_CHUNK_CHARS,
    overlap_chars: int = DEFAULT_OVERLAP_CHARS,
    workers: int = 4,
) -> dict[str, Any]:
    """Build a standalone SQLite FTS5 BM25 chunk index over the OEM PDF library."""
    pdf_set: dict[str, Path] = {}
    for p in sorted(manuals_root.rglob("*.pdf")):
        if not include_textbooks and p.name == "KUPHALDT_LIII.pdf":
            continue
        pdf_set[p.name] = p
    if manifest_path is not None and manifest_path.is_file():
        mdata = json.loads(manifest_path.read_text(encoding="utf-8"))
        for entry in mdata.get("manuals", []):
            lp = entry.get("local_pdf") or ""
            if lp and Path(lp).is_file():
                p = Path(lp)
                if not include_textbooks and p.name == "KUPHALDT_LIII.pdf":
                    continue
                pdf_set.setdefault(p.name, p)
    pdfs = sorted(pdf_set.values(), key=lambda x: x.name)
    if not pdfs:
        raise FileNotFoundError(f"No PDF files found under {manuals_root}")

    out_db.parent.mkdir(parents=True, exist_ok=True)
    if out_db.exists():
        out_db.unlink()

    extracted: list[dict[str, Any]] = []
    if workers > 1 and len(pdfs) > 1:
        with ProcessPoolExecutor(max_workers=min(workers, len(pdfs))) as pool:
            futs = [
                pool.submit(_extract_pdf_chunks, str(p), chunk_chars, overlap_chars) for p in pdfs
            ]
            for fut in as_completed(futs):
                extracted.append(fut.result())
    else:
        for p in pdfs:
            extracted.append(_extract_pdf_chunks(str(p), chunk_chars, overlap_chars))
    extracted.sort(key=lambda d: d["filename"])

    conn = sqlite3.connect(str(out_db))
    conn.executescript(
        """
        CREATE TABLE rag_documents (
            doc_id TEXT PRIMARY KEY,
            filename TEXT NOT NULL,
            pdf_sha256 TEXT NOT NULL,
            total_pages INTEGER NOT NULL,
            chunk_count INTEGER NOT NULL
        );

        CREATE TABLE rag_chunks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            doc_id TEXT NOT NULL,
            filename TEXT NOT NULL,
            pdf_page INTEGER NOT NULL,
            chunk_idx INTEGER NOT NULL,
            text TEXT NOT NULL
        );

        CREATE VIRTUAL TABLE rag_chunks_fts USING fts5(
            doc_id, filename, text,
            content='rag_chunks',
            content_rowid='id',
            tokenize='unicode61'
        );

        CREATE TRIGGER rag_chunks_ai AFTER INSERT ON rag_chunks BEGIN
            INSERT INTO rag_chunks_fts(rowid, doc_id, filename, text)
            VALUES (new.id, new.doc_id, new.filename, new.text);
        END;
        """
    )

    total_pages = 0
    total_chunks = 0
    for doc in extracted:
        chunks = doc["chunks"]
        total_pages += doc["total_pages"]
        total_chunks += len(chunks)
        conn.execute(
            "INSERT INTO rag_documents VALUES (?, ?, ?, ?, ?)",
            (
                doc["doc_id"],
                doc["filename"],
                doc["pdf_sha256"],
                doc["total_pages"],
                len(chunks),
            ),
        )
        conn.executemany(
            "INSERT INTO rag_chunks (doc_id, filename, pdf_page, chunk_idx, text) VALUES (?, ?, ?, ?, ?)",
            [(doc["doc_id"], doc["filename"], pg, ci, txt) for pg, ci, txt in chunks],
        )

    conn.commit()
    conn.execute("VACUUM")
    conn.close()
    return {
        "schema_version": "conventional-pdf-rag/v1",
        "db_path": str(out_db),
        "documents_indexed": len(extracted),
        "total_pages_indexed": total_pages,
        "total_chunks_indexed": total_chunks,
        "chunk_chars": chunk_chars,
        "overlap_chars": overlap_chars,
        "db_size_kb": round(out_db.stat().st_size / 1024.0, 1),
    }


def _safe_fts_tokens(query: str) -> list[str]:
    stop = {
        "the",
        "and",
        "for",
        "with",
        "that",
        "this",
        "what",
        "does",
        "from",
        "how",
        "can",
        "are",
        "when",
        "which",
        "manual",
        "page",
    }
    raw = _TOKEN_RE.findall(query or "")
    out: list[str] = []
    seen_low: set[str] = set()
    for tok in raw:
        low = tok.lower()
        if len(low) < 2 or low in stop:
            continue
        if low not in seen_low:
            seen_low.add(low)
            out.append(tok)
    if not out:
        out = [t for t in raw if t.strip()]
    return out[:14]


class ConventionalPDFRAGClient:
    """In-process tool adapter exposing standard BM25 document retrieval (Arm C)."""

    TOOL_SCHEMA: dict[str, Any] = {
        "name": "search_oem_documents",
        "description": (
            "Search raw text passages from the original OEM PDF manuals using conventional "
            "BM25 document retrieval. Returns matching page chunks with PDF filename and "
            "1-based page number."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Keywords, fault code, parameter code, or equipment terms to search.",
                },
                "doc_filter": {
                    "type": "string",
                    "description": "Optional filename or manufacturer keyword to narrow results.",
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 8,
                    "default": 5,
                },
            },
            "required": ["query"],
        },
        "annotations": {"readOnlyHint": True, "destructiveHint": False},
    }

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path)
        if not self.db_path.is_file():
            raise FileNotFoundError(f"Conventional PDF RAG DB not found: {self.db_path}")
        self._conn = sqlite3.connect(f"{self.db_path.resolve().as_uri()}?mode=ro", uri=True)
        self._conn.row_factory = sqlite3.Row
        doc_count = self._conn.execute("SELECT COUNT(*) FROM rag_documents").fetchone()[0]
        chunk_count = self._conn.execute("SELECT COUNT(*) FROM rag_chunks").fetchone()[0]
        self.handshake: dict[str, Any] = {
            "transport": "local_sqlite_bm25_rag",
            "rag_db_path": str(self.db_path),
            "documents_indexed": int(doc_count),
            "chunks_indexed": int(chunk_count),
            "discovered_tools": [self.TOOL_SCHEMA["name"]],
            "has_safety_guard": False,
            "has_rosetta_crosswalk": False,
        }

    def __enter__(self) -> ConventionalPDFRAGClient:
        return self

    def __exit__(self, *_exc: Any) -> None:
        self.close()

    def close(self) -> None:
        self._conn.close()

    def list_tools(self) -> list[dict[str, Any]]:
        return [dict(self.TOOL_SCHEMA)]

    def search(
        self,
        query: str,
        *,
        doc_filter: str = "",
        limit: int = 5,
    ) -> dict[str, Any]:
        tokens = _safe_fts_tokens(query)
        if not tokens:
            return {"status": "not_found", "chunks": []}

        bounded = max(1, min(int(limit), 8))
        filt = (doc_filter or "").strip()
        filt_clauses = []
        filt_params: list[str] = []
        if filt:
            filt_tokens = re.findall(r"[a-z0-9]+", filt.lower())
            norm_expr = (
                "(' ' || replace(replace(replace(replace(lower(c.filename || ' ' || c.doc_id), "
                "'-', ' '), '_', ' '), '+', ' '), '/', ' ') || ' ')"
            )
            if filt_tokens:
                for tok in filt_tokens[:6]:
                    filt_clauses.append(f"{norm_expr} LIKE ? ESCAPE '\\'")
                    filt_params.append(f"%{_escape_like(tok)}%")
            else:
                # Non-empty filter with only wildcards/punctuation (e.g. '%') must fail closed.
                esc = f"%{_escape_like(filt.lower())}%"
                filt_clauses.append(
                    "(lower(c.filename) LIKE ? ESCAPE '\\' OR lower(c.doc_id) LIKE ? ESCAPE '\\')"
                )
                filt_params.extend([esc, esc])
        filt_sql = (" AND " + " AND ".join(filt_clauses)) if filt_clauses else ""

        def _exec_match(expr: str) -> list[sqlite3.Row]:
            return self._conn.execute(
                f"""
                SELECT c.doc_id, c.filename, c.pdf_page, c.chunk_idx, c.text, d.pdf_sha256
                FROM rag_chunks_fts f
                JOIN rag_chunks c ON c.id = f.rowid
                JOIN rag_documents d ON d.doc_id = c.doc_id
                WHERE rag_chunks_fts MATCH ?{filt_sql}
                ORDER BY bm25(rag_chunks_fts), c.id
                LIMIT ?
                """,
                (expr, *filt_params, bounded),
            ).fetchall()

        quoted = ['"' + t.replace('"', '""') + '"' for t in tokens]
        rows = _exec_match(" AND ".join(quoted))
        if not rows and len(quoted) > 1:
            rows = _exec_match(" OR ".join(quoted))

        chunks = [
            {
                "doc_id": r["doc_id"],
                "pdf_filename": r["filename"],
                "pdf_sha256": r["pdf_sha256"],
                "pdf_page_1based": int(r["pdf_page"]),
                "chunk_idx": int(r["chunk_idx"]),
                "text": str(r["text"])[:1100],
            }
            for r in rows
        ]
        return {
            "status": "ok" if chunks else "not_found",
            "chunk_count": len(chunks),
            "chunks": chunks,
        }

    def call_tool(self, name: str, arguments: dict[str, Any]) -> Any:
        from competitive_advantage_eval import MCPToolCallRecord

        t0 = time.perf_counter()
        if name != self.TOOL_SCHEMA["name"]:
            return MCPToolCallRecord(
                tool_name=name,
                arguments=dict(arguments),
                result={"status": "error", "error": f"Unknown RAG tool {name!r}"},
                is_error=True,
                latency_ms=round((time.perf_counter() - t0) * 1000.0, 3),
            )
        query = str(arguments.get("query") or "")
        doc_filter = str(arguments.get("doc_filter") or "")
        try:
            limit = int(arguments.get("limit") or 5)
        except (TypeError, ValueError):
            limit = 5
        res = self.search(query, doc_filter=doc_filter, limit=limit)
        return MCPToolCallRecord(
            tool_name=name,
            arguments=dict(arguments),
            result=res,
            is_error=False,
            latency_ms=round((time.perf_counter() - t0) * 1000.0, 3),
        )


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="command", required=True)

    b = sub.add_parser("build", help="Index all original OEM PDFs into SQLite FTS5 BM25 DB.")
    b.add_argument("--manuals-root", type=Path, default=DEFAULT_MANUALS_ROOT)
    b.add_argument("--manifest", type=Path, default=None)
    b.add_argument("--include-textbooks", action="store_true")
    b.add_argument("--out", type=Path, required=True)
    b.add_argument("--chunk-chars", type=int, default=DEFAULT_CHUNK_CHARS)
    b.add_argument("--overlap-chars", type=int, default=DEFAULT_OVERLAP_CHARS)
    b.add_argument("--workers", type=int, default=4)

    q = sub.add_parser("query", help="Run a test query against the built RAG DB.")
    q.add_argument("--db", type=Path, required=True)
    q.add_argument("--query", required=True)
    q.add_argument("--doc-filter", default="")
    q.add_argument("--limit", type=int, default=5)

    args = ap.parse_args(argv)
    if args.command == "build":
        summary = build_conventional_rag_db(
            manuals_root=args.manuals_root,
            out_db=args.out,
            manifest_path=args.manifest,
            include_textbooks=args.include_textbooks,
            chunk_chars=args.chunk_chars,
            overlap_chars=args.overlap_chars,
            workers=args.workers,
        )
        sys.stdout.write(json.dumps(summary, indent=2) + "\n")
        return 0
    if args.command == "query":
        with ConventionalPDFRAGClient(args.db) as client:
            res = client.search(args.query, doc_filter=args.doc_filter, limit=args.limit)
        sys.stdout.write(json.dumps(res, indent=2) + "\n")
        return 0
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
