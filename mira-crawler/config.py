"""mira-crawler configuration — all settings from env vars with safe defaults."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path


@dataclass
class CrawlerConfig:
    """All crawler settings, loaded from environment variables."""

    # NeonDB
    neon_database_url: str = field(default_factory=lambda: os.getenv("NEON_DATABASE_URL", ""))
    mira_tenant_id: str = field(default_factory=lambda: os.getenv("MIRA_TENANT_ID", ""))
    # The shared OEM pool that retrieval actually reads
    # (mira-bots/shared/neon_recall.py binds it as :shared_tid on every stream).
    # Deliberately NOT mira_tenant_id: MIRA_TENANT_ID was repointed to the garage
    # bench tenant during the CV-101 work, and OEM crawls must not follow it.
    oem_tenant_id: str = field(
        default_factory=lambda: os.getenv(
            "MIRA_SHARED_TENANT_ID", "78917b56-f85f-43bb-9a08-1bb98a6cd6c3"
        )
    )

    # Ollama embedding
    ollama_base_url: str = field(
        default_factory=lambda: os.getenv("OLLAMA_BASE_URL", "http://localhost:11434")
    )
    embed_model: str = field(
        default_factory=lambda: os.getenv("EMBED_MODEL", "nomic-embed-text:latest")
    )
    embed_batch_size: int = 32

    # Crawling
    rate_limit_sec: float = field(
        default_factory=lambda: float(os.getenv("CRAWL_RATE_LIMIT_SEC", "3"))
    )
    user_agent: str = field(
        default_factory=lambda: os.getenv(
            "CRAWLER_USER_AGENT", "MiraCrawler/1.0 Industrial Maintenance KB"
        )
    )
    robots_cache_ttl_hours: int = 24

    # Paths
    incoming_dir: Path = field(
        default_factory=lambda: Path(os.getenv("INCOMING_WATCH_DIR", "/data/incoming"))
    )
    cache_dir: Path = field(
        default_factory=lambda: Path(os.getenv("CRAWLER_CACHE_DIR", "/app/cache"))
    )
    sources_file: Path = field(default_factory=lambda: Path(__file__).parent / "sources.yaml")
    dedup_db_path: Path = field(
        default_factory=lambda: Path(os.getenv("DEDUP_DB_PATH", "/data/crawler_dedup.db"))
    )

    # Chunking
    chunk_min_chars: int = 200
    chunk_max_chars: int = 2000

    # #6119: keep a copy of each curated OEM manual (Hub migration 119). Off until
    # that table exists where this crawler writes; off = exactly the pre-#6119 path.
    oem_source_copy: bool = field(
        default_factory=lambda: (
            os.getenv("MIRA_OEM_SOURCE_COPY", "false").lower() in ("true", "1", "yes")
        )
    )

    # Converter
    use_docling: bool = field(
        default_factory=lambda: os.getenv("USE_DOCLING", "false").lower() in ("true", "1", "yes")
    )

    # Scheduler
    schedule_enabled: bool = field(
        default_factory=lambda: (
            os.getenv("CRAWL_SCHEDULE_ENABLED", "true").lower() in ("true", "1", "yes")
        )
    )
