FROM python:3.12.13-slim

# Pull Debian security updates at build time (catches fixable HIGH/CRITICAL CVEs).
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY mira-mcp/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY mira-mcp/server.py .
COPY mira-mcp/atlas_client.py .
COPY mira-mcp/tenant_resolver.py .
COPY mira-mcp/exports.py .
COPY mira-mcp/kg_client.py .
COPY mira-mcp/mcp_profile.py .
COPY mira-mcp/sentry_mcp_tracing.py .
COPY mira-mcp/oem_pack_store.py .
COPY mira-mcp/schematic_intelligence.py .
COPY mira-mcp/cmms/ ./cmms/
COPY mira-mcp/context/ ./context/
COPY packages/mira-safety-guard/python/mira_safety_guard/ ./mira_safety_guard/

RUN addgroup --system --gid 1001 mira && \
    adduser --system --uid 1001 --ingroup mira mira

USER mira

CMD ["python", "server.py"]
