"""Path scopes on .agents/rules/*.md (consolidated from .claude/rules/*.md).

Agents load a rulebook with a `paths:` frontmatter list only when a matching
file is touched. These tests pin two things: the 5 safety/cross-module
rulebooks stay always-on (no `paths:`), and each of the 3 scoped rulebooks
selects the real files its text governs — so a stale glob fails here.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
RULES = REPO / ".agents" / "rules"

ALWAYS_ON = [
    "01-safety-and-security.md",
    "02-uns-and-tenant-law.md",
    "03-session-and-tdd-protocol.md",
    "04-evidence-and-engineering.md",
    "05-unified-ui-cutover.md",
]

# rule -> (files it must select, files it must not select)
SCOPED = {
    "06-frontend-and-ui-style.md": (
        [
            "packages/factorylm-ui/src/PhotoViewer.tsx",
            "packages/factorylm-ui/src/Overlay.tsx",
            "mira-mobile/src/unified/UnifiedProjectRoot.tsx",
            "packages/factorylm-theme/src/tokens.css",
            "docs/design/factorylm-tokens.css",
            "docs/design/factorylm-style.md",
        ],
        ["mira-bots/shared/engine.py", "mira-relay/tag_ingest.py"],
    ),
    "07-backend-python-and-codegraph.md": (
        [
            "mira-bots/shared/engine.py",
            "mira-hub/src/lib/db.ts",
            "tools/codegraph-preflight.sh",
        ],
        ["docs/environments.md", "docs/design/factorylm-style.md"],
    ),
    "08-data-migrations-and-ingest.md": (
        [
            "mira-hub/db/migrations/066_migration_ledger_content_sha.sql",
            "mira-crawler/ingest/store.py",
            "tools/seeds/backfill_verified_corpus.sql",
            "tools/seeds/oem-model-number-backfill-4141.sql",
            "mira-relay/ingest_contract.py",
            "simlab/publishers.py",
        ],
        ["mira-bots/shared/engine.py", "mira-hub/src/lib/db.ts"],
    ),
}


def _paths(rule: str) -> list[str]:
    text = (RULES / rule).read_text(encoding="utf-8")
    if not text.startswith("---\n"):
        return []
    front = text[4 : text.index("\n---", 4)]
    globs, in_paths = [], False
    for line in front.splitlines():
        if line.startswith("paths:"):
            in_paths = True
        elif in_paths and line.startswith("  - "):
            globs.append(line[4:].strip().strip('"'))
        else:
            in_paths = False
    return globs


def _matches(glob: str, path: str) -> bool:
    rx = (
        re.escape(glob).replace(r"\*\*/", "(?:.*/)?").replace(r"\*\*", ".*").replace(r"\*", "[^/]*")
    )
    return re.fullmatch(rx, path) is not None


def test_every_rule_file_is_classified() -> None:
    on_disk = sorted(p.name for p in RULES.glob("*.md"))
    classified = sorted([*ALWAYS_ON, *SCOPED])
    assert on_disk == classified, f"unclassified or missing rulebooks: {on_disk} != {classified}"


@pytest.mark.parametrize("rule", ALWAYS_ON)
def test_safety_and_cross_module_rules_stay_always_on(rule: str) -> None:
    assert (RULES / rule).exists(), rule
    assert _paths(rule) == [], f"{rule} must load every session; do not add paths:"


@pytest.mark.parametrize("rule", sorted(SCOPED))
def test_scoped_rule_selects_its_own_files(rule: str) -> None:
    globs = _paths(rule)
    assert globs, f"{rule} lost its paths: scope"
    must, must_not = SCOPED[rule]
    for f in must:
        assert (REPO / f).exists(), f"representative file moved: {f}"
        assert any(_matches(g, f) for g in globs), f"{rule} no longer loads for {f}"
    for f in must_not:
        assert not any(_matches(g, f) for g in globs), f"{rule} unexpectedly loads for {f}"
