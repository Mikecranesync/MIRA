FROM python:3.12.13-slim

# Pull Debian security updates at build time (catches fixable HIGH/CRITICAL CVEs).
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY server.py .
COPY atlas_client.py .
COPY tenant_resolver.py .
COPY exports.py .
COPY kg_client.py .
COPY oem_pack_store.py .
COPY schematic_intelligence.py .
COPY cmms/ ./cmms/
COPY context/ ./context/

RUN addgroup --system --gid 1001 mira && \
    adduser --system --uid 1001 --ingroup mira mira

USER mira

CMD ["python", "server.py"]
