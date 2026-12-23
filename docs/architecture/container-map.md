# MIRA Container Map

**Source of truth:** `## Container Map`
<!-- BEGIN GENERATED container-map — tools/gen_container_map.py; regenerate: `python3 tools/gen_container_map.py --write`; verify: `--check`. Do not hand-edit. -->

**Dev** — `docker-compose.yml` include set + `docker-compose.override.yml` (env-var ports shown at their defaults):

| Container | Port(s) | Network(s) |
|-----------|---------|------------|
| mira-core | 3000→8080 | core-net, bot-net |
| mira-mcpo | 8000 | core-net |
| mira-ingest | 127.0.0.1:8002→8001 | core-net |
| mira-tika | 127.0.0.1:9998 | core-net |
| mira-pipeline | 127.0.0.1:9099 | core-net |
| mira-bridge | 1880 | core-net |
| mira-bot-telegram | — | bot-net, core-net |
| mira-bot-slack *(profile: slack-dev)* | — | bot-net, core-net |
| mira-bot-teams *(profile: dormant)* | 8030 | bot-net, core-net |
| mira-bot-whatsapp *(profile: dormant)* | 8010 | bot-net, core-net |
| mira-bot-reddit *(profile: dormant)* | — | bot-net, core-net |
| mira-telegram-test-runner *(profile: test)* | — | core-net |
| mira-mcp | 127.0.0.1:8009→8000, 127.0.0.1:8010→8002, 127.0.0.1:8001 | core-net |
| atlas-db | 5433→5432 | cmms-net |
| atlas-minio | 9000, 9001 | cmms-net |
| atlas-api | 8088→8080 | cmms-net, core-net |
| atlas-frontend | 3100→3000 | cmms-net |
| mira-web | 3200→3000 | core-net, cmms-net |
| mira-redis | — | core-net |
| mira-celery-worker | — | core-net |
| mira-task-bridge | 8003 | core-net |
| mira-relay | 127.0.0.1:8765 | core-net |

**Prod (VPS)** — `docker-compose.saas.yml` (env-var ports shown at their defaults; container names differ from dev; Atlas CMMS runs as a separate compose project reached via external `cmms-ext`):

| Container | Port(s) | Network(s) |
|-----------|---------|------------|
| mira-redis-saas | — | mira-net |
| mira-ingest-saas | 127.0.0.1:8002→8001 | mira-net |
| mira-mcp-saas | 127.0.0.1:8009→8000, 127.0.0.1:8001 | mira-net |
| mira-web | 127.0.0.1:3200→3000 | mira-net, cmms-ext |
| mira-pipeline-saas | 127.0.0.1:9099 | mira-net |
| mira-bot-telegram | — | mira-net |
| mira-bot-slack | — | mira-net |
| factorylm-foreman | — | mira-net |
| mira-ask-saas | 100.68.120.99:8011 | mira-net |
| mira-tika-saas | 127.0.0.1:9998 | mira-net |
| mira-relay | 127.0.0.1:8765 | mira-net |
| mira-sparkplug-consumer *(profile: sparkplug)* | — | mira-net, mosquitto-ext |
| nango-db | — | mira-net |
| nango-server | 127.0.0.1:3003, 127.0.0.1:3009 | mira-net |
| mira-hub | 127.0.0.1:3101→3000 | mira-net, cmms-ext |
| mira-synthetic-dogfood-worker | — | mira-net |
| mira-synthetic-dogfood-beat | — | mira-net |
| mira-historian-worker | — | mira-net |
| mira-historian-beat | — | mira-net |
| mira-cmms-sync | — | mira-net, cmms-ext |
| mira-ollama | — | mira-net |

Profile-gated rows start only with `docker compose --profile <name> up`. Staging: `docker-compose.staging-vps.yml` (`stg-*` names) — see `docs/environments.md`.

<!-- END GENERATED container-map -->

## Container Map

(generated placeholder — populated by `python3 tools/gen_container_map.py --write`)

---

## Network topology

| Network name | Type | Who uses it |
|---|---|---|
| `core-net` | external (bridged) | Most DEV containers |
| `bot-net` | external | Bot containers (DEV) |
| `cmms-net` | external (`name: cmms-net`) | Atlas CMMS containers (DEV) |
| `mira-net` | internal (in saas.yml) | All PROD containers |
| `cmms-ext` | external (`name: factorylm-cmms_default`) | mira-web, mira-hub, mira-cmms-sync sharing Atlas stack (PROD) |

---

## Operational Notes & Failure Modes

| Failure mode | Where to look |
|---|---|
| `mira-hub` container removed (not crashed) | Self-healer can only `docker restart` (can't recreate); use `gh workflow run deploy-vps.yml` |
| `mira-ask-saas` unreachable | Bound to Tailscale IP `100.68.120.99:8011` — only accessible when Tailscale is up |
| `atlas-frontend` won't build | Build context is `/Users/bravonode/` — must be built on Bravo node |
| `mira-bot-slack` on staging | Never run prod Slack tokens in staging against the production workspace. See `docs/environments.md` |
| `mira-celery-worker` can't reach Ollama | `OLLAMA_BASE_URL` targets Bravo LAN (`192.168.1.11:11434`, not VPS) |
| `mira-cmms-sync` accidentally enabled | `CMMS_SYNC_ENABLED=false` by default; flipping to `true` globally syncs wrong tenant data |
| `mira-ops` include missing | `docker-compose.yml` includes `mira-ops/docker-compose.yml` which does not exist on disk (warned by `gen_container_map.py`) |
