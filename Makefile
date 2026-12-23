.DEFAULT_GOAL := help

PYTHON ?= python3
PYTEST ?= pytest
RUFF ?= ruff

RUFF_PATHS := \
	mira-bots/shared/ \
	mira-bots/telegram/ \
	mira-bots/slack/ \
	mira-core/mira-ingest/ \
	mira-mcp/ \
	factorylm_ai/ \
	tests/factorylm_ai/ \
	tests/test_repo_index.py

.PHONY: help lint test-fast test-ontology typecheck check-bloat build \
	demo-preflight observe observe-down observe-logs

help: ## Show available standardized developer & agent targets
	@echo "MIRA Standardized Task Targets"
	@echo "=============================="
	@echo "  make help           Show this help message"
	@echo "  make lint           Run ruff check + format check on guarded Python modules & tests"
	@echo "  make test-fast      Run fast offline structural/manifest/index/architecture pytest suite"
	@echo "  make test-ontology  Run ADR-0032 deterministic offline ontology & SHACL validator"
	@echo "  make typecheck      Run TypeScript typecheck across installed JS/TS workspaces"
	@echo "  make check-bloat    Run manifest & anti-bloat guards + root directory/file-size summary"
	@echo "  make build          Build JS/TS workspaces (factorylm-ui-lab, mira-hub, mira-mobile)"
	@echo ""
	@echo "Runtime & Observability Targets"
	@echo "==============================="
	@echo "  make demo-preflight Run Doppler-backed demo preflight checks"
	@echo "  make observe        Start local observability stack (Flower, RedisInsight, Prometheus, Grafana)"
	@echo "  make observe-down   Stop local observability stack"
	@echo "  make observe-logs   Follow logs for Flower, Grafana, and Prometheus"

lint: ## Run Python lint and format checks (ruff)
	@command -v $(RUFF) >/dev/null 2>&1 || { \
		echo "ERROR: '$(RUFF)' not found. Install with: pip install 'ruff==0.9.*'"; \
		exit 1; \
	}
	$(RUFF) check $(RUFF_PATHS)
	$(RUFF) format --check --exclude '*.md' $(RUFF_PATHS)

test-fast: ## Run fast offline structural, manifest, index, architecture, and closure tests
	$(PYTEST) -v \
		tests/test_modules_manifest.py \
		tests/test_repo_index.py \
		tests/test_architecture.py \
		tests/test_capability_closure.py

test-ontology: ## Run ADR-0032 offline ontology & SHACL conformance validator
	$(PYTHON) tools/validate_ontology.py

typecheck: ## Run TypeScript typechecks across installed JS/TS workspaces
	@set -e; ran=0; \
	if [ -x mira-hub/node_modules/.bin/tsc ]; then \
		echo ">>> typecheck: mira-hub"; \
		(cd mira-hub && ./node_modules/.bin/tsc --noEmit); \
		ran=$$((ran + 1)); \
	else \
		echo "[skip] mira-hub: node_modules not installed (run: cd mira-hub && npm ci)"; \
	fi; \
	if [ -x mira-web/node_modules/.bin/tsc ]; then \
		echo ">>> typecheck: mira-web"; \
		(cd mira-web && ./node_modules/.bin/tsc --noEmit); \
		ran=$$((ran + 1)); \
	elif command -v bun >/dev/null 2>&1 && [ -d mira-web/node_modules ]; then \
		echo ">>> typecheck: mira-web (bun x tsc)"; \
		(cd mira-web && bun x tsc --noEmit); \
		ran=$$((ran + 1)); \
	else \
		echo "[skip] mira-web: node_modules not installed (run: cd mira-web && bun install)"; \
	fi; \
	if [ -x mira-mobile/node_modules/.bin/tsc ]; then \
		echo ">>> typecheck: mira-mobile"; \
		(cd mira-mobile && ./node_modules/.bin/tsc --noEmit); \
		ran=$$((ran + 1)); \
	else \
		echo "[skip] mira-mobile: node_modules not installed (run: cd mira-mobile && npm ci)"; \
	fi; \
	if command -v bun >/dev/null 2>&1 && [ -d apps/factorylm-ui-lab/node_modules ]; then \
		echo ">>> typecheck: apps/factorylm-ui-lab"; \
		(cd apps/factorylm-ui-lab && bun x tsc --noEmit); \
		ran=$$((ran + 1)); \
	else \
		echo "[skip] apps/factorylm-ui-lab: node_modules not installed (run: cd apps/factorylm-ui-lab && bun install --frozen-lockfile)"; \
	fi; \
	if [ "$$ran" -eq 0 ]; then \
		echo "INFO: No JS/TS workspace dependencies installed locally; install one of the workspaces above to run tsc."; \
	fi

check-bloat: ## Run module manifest + anti-bloat guards and print repo-root hygiene summary
	@if [ -f tests/test_repo_bloat_guards.py ]; then \
		$(PYTEST) -v tests/test_modules_manifest.py tests/test_repo_bloat_guards.py; \
	else \
		$(PYTEST) -v tests/test_modules_manifest.py; \
	fi
	@$(PYTHON) -c "from pathlib import Path; \
		root = Path('.'); \
		dirs = sorted(p.name for p in root.iterdir() if p.is_dir() and not p.name.startswith('.')); \
		files = sorted((p.stat().st_size, p.name) for p in root.iterdir() if p.is_file()); \
		print(f'Repo root summary: {len(dirs)} non-hidden dirs, {len(files)} root files'); \
		print('Largest root files:'); \
		[print(f'  {sz:>10,d} B  {name}') for sz, name in sorted(files, reverse=True)[:10]]"

build: ## Build JS/TS workspaces using repo-defined build scripts
	@set -e; built=0; \
	if command -v bun >/dev/null 2>&1 && [ -d apps/factorylm-ui-lab/node_modules ]; then \
		echo ">>> build: apps/factorylm-ui-lab (bun run build)"; \
		(cd apps/factorylm-ui-lab && bun run build); \
		built=$$((built + 1)); \
	else \
		echo "[skip] apps/factorylm-ui-lab: bun + node_modules required (run: cd apps/factorylm-ui-lab && bun install --frozen-lockfile)"; \
	fi; \
	if [ -d mira-hub/node_modules ]; then \
		echo ">>> build: mira-hub (npm run build -> next build)"; \
		(cd mira-hub && npm run build); \
		built=$$((built + 1)); \
	else \
		echo "[skip] mira-hub: node_modules not installed (run: cd mira-hub && npm ci)"; \
	fi; \
	if [ -d mira-mobile/node_modules ]; then \
		echo ">>> build: mira-mobile (npm run build -> tsc --noEmit && vite build)"; \
		(cd mira-mobile && npm run build); \
		built=$$((built + 1)); \
	else \
		echo "[skip] mira-mobile: node_modules not installed (run: cd mira-mobile && npm ci)"; \
	fi; \
	echo "[note] mira-web runs directly on Bun (bun run src/server.ts) and has no separate build step."; \
	if [ "$$built" -eq 0 ]; then \
		echo "INFO: No JS/TS workspace dependencies installed locally; install deps in a workspace above to run its build."; \
	fi

demo-preflight:
	doppler run --project factorylm --config prd -- bash scripts/demo-preflight.sh

observe:
	doppler run --project factorylm --config prd -- \
	  docker compose -f docker-compose.yml -f docker-compose.observability.yml \
	  up -d --no-deps flower redisinsight prometheus grafana
	@echo ""
	@echo "Observability stack running:"
	@echo "   Flower (Celery)  -> http://localhost:5555  (admin / mira2026)"
	@echo "   RedisInsight     -> http://localhost:5540"
	@echo "   Prometheus       -> http://localhost:9090"
	@echo "   Grafana          -> http://localhost:3001  (admin / mira2026)"
	@echo ""

observe-down:
	docker compose -f docker-compose.yml -f docker-compose.observability.yml \
	  down flower redisinsight prometheus grafana

observe-logs:
	docker compose -f docker-compose.yml -f docker-compose.observability.yml \
	  logs -f flower grafana prometheus
