FROM python:3.12-slim

# Customer-hosted / bench read-only multi-PLC edge collector fallback.
# Outbound HTTPS 443 ONLY. Zero inbound ports exposed. Zero write FCs.

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

RUN groupadd --gid 10001 edgecollector \
    && useradd --uid 10001 --gid 10001 --create-home --shell /usr/sbin/nologin edgecollector

COPY plc/read-only-edge-collector/pyproject.toml /app/pyproject.toml
RUN pip install --no-cache-dir httpx PyYAML

# Canonical mira-relay stdlib-only contract + HMAC signing (ONE-PIPELINE law)
COPY mira-relay/ingest_contract.py /app/ingest_contract.py
COPY mira-relay/auth.py /app/auth.py

# Read-only collector + profiles
COPY plc/read-only-edge-collector/collector.py /app/collector.py
COPY plc/read-only-edge-collector/profiles /app/profiles

USER 10001:10001

ENTRYPOINT ["python", "-u", "/app/collector.py"]
CMD ["--config", "/etc/mira/profile.json", "--validate-only"]
