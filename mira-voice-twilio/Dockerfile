# MIRA Voice Standalone Competition Edition — Single-Service Always-On Container
# PLAN ONLY (BD-9): Build locally for G1/G3 verification; DO NOT provision cloud
# hosting without explicit owner authorization.
#
# Hard constraints (Draft 10 / #6594 / BD-1 / BD-9):
#   - Pinned Python 3.12-slim patch tag (never :latest or floating :3.12-slim)
#   - Non-root runtime user (uid/gid 1001)
#   - Single worker (--workers 1) + persistent POSIX volume /data for SQLite WAL
#   - Zero retired third-party LLM provider or LangChain dependencies
#   - Explicit HEALTHCHECK against /health (Tier A liveness only; see docs/DEPLOYMENT_AND_ROLLBACK.md)

FROM python:3.12.13-slim

ARG MIRA_GIT_COMMIT_SHA=unknown

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PYTHONPATH=/app/src \
    MIRA_GIT_COMMIT_SHA=${MIRA_GIT_COMMIT_SHA} \
    MIRA_OFFLINE_ONLY=1 \
    MIRA_VOICE_DB_PATH=/data/state.db \
    MIRA_VOICE_HOST=0.0.0.0 \
    MIRA_VOICE_PORT=8080

WORKDIR /app

# Create non-root user and persistent POSIX /data directory for SQLite WAL
RUN addgroup --system --gid 1001 mira \
    && adduser --system --uid 1001 --ingroup mira --home /home/mira mira \
    && mkdir -p /data /data/snapshots \
    && chown -R mira:mira /app /data

# Install standalone dependencies from pyproject.toml (zero retired LLM/LangChain packages)
COPY pyproject.toml ./
COPY packages/mira-safety-guard/ ./packages/mira-safety-guard/
COPY --chown=mira:mira src/ ./src/
COPY --chown=mira:mira web/ ./web/
COPY --chown=mira:mira fixtures/ ./fixtures/
RUN pip install --no-cache-dir --no-build-isolation --no-deps ./packages/mira-safety-guard \
    && pip install --no-cache-dir .

# Persistent POSIX volume mount for SQLite WAL (state.db, -wal, -shm)
VOLUME ["/data"]

USER mira

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD python -c "import sys, urllib.request; resp = urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=4); sys.exit(0 if resp.status == 200 else 1)"

# Single uvicorn worker required for SQLite WAL write serialization & in-process SSE/WS broker
CMD ["uvicorn", "mira_voice.app:app", "--host", "0.0.0.0", "--port", "8080", "--workers", "1", "--log-level", "info"]
