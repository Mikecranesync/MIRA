"""Lint the repo's agent skills so Claude Code and Codex both load them safely.

Claude Code loads ``.claude/skills/<name>/SKILL.md``; Codex loads
``.agents/skills/<name>/SKILL.md``, which here is a symlink to the same folder.
A loose ``.claude/skills/*.md`` file loads in neither tool, a header that is
not strict YAML is skipped by Codex, and a skill that merges, deploys, spends
money or writes data must never be picked by a model on its own.

Usage: ``python tools/skills_lint.py [repo_root]``. Exits 1 with one line per
problem, 0 when clean. Stdlib + PyYAML only.
"""

from __future__ import annotations

import os
import re
import sys
from pathlib import Path

import yaml

# Folders under .claude/skills that are skill *collections*, not skills.
COLLECTIONS = frozenset({"marketing"})

# Skills that act: merge, push, deploy, post, email, spend money, write data,
# touch customer data, talk to a plant. A model must never pick these on its
# own, so each needs `disable-model-invocation: true`, and, when Codex can see
# it, `agents/openai.yaml` with `allow_implicit_invocation: false`.
OPERATIONAL = frozenset(
    {
        "autonomous-run",
        "component-profile-builder",
        "conversation-forensic",
        "defect-workflow",
        "design-ship-routine",
        "fieldbus-discovery",
        "ignition-webdev",
        "kb-benchmark",
        "knowledge-ingest",
        "knowledge-graph-proposer",
        "managing-the-knowledge-graph",
        "manual-ingestion-extractor",
        "merge-pr",
        "mobile-device-acceptance",
        "plc-ccw-deploy",
        "plc-tag-mapper",
        "pr-review",
        "print-eval-email-loop",
        "product-orchestrator",
        "promo-director",
        "qr-onboarding",
        "ship",
        "ship-pr",
        "smart-commit",
        "stripe",
        "telegram-bot-tuning",
        "web-review",
        "work-order-history-miner",
    }
)

# Guidance skills that load automatically in both tools but contain steps that
# act. Each must not be manual-only, must allow implicit invocation for Codex,
# and must state in its body that those steps ask first.
GUIDED = frozenset(
    {
        "bot-grounding-tests",
        "finish-capability",
        "qa",
        "retrieval-diagnostics",
        "session-handoff",
    }
)
GUIDED_MARKER = "actions ask first"

NAME_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
TAG_RE = re.compile(r"<[A-Za-z/][^>]*>")
MAX_DESCRIPTION = 1024


class _UniqueKeyLoader(yaml.SafeLoader):
    """SafeLoader that rejects duplicate mapping keys, as typed loaders do."""


def _construct_unique_mapping(loader, node, deep=False):
    keys = set()
    for key_node, _ in node.value:
        key = loader.construct_object(key_node, deep=deep)
        if key in keys:
            raise yaml.constructor.ConstructorError(
                None, None, f"duplicate key {key!r}", key_node.start_mark
            )
        keys.add(key)
    return loader.construct_mapping(node, deep=deep)


_UniqueKeyLoader.add_constructor(
    yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _construct_unique_mapping
)


def _load(text: str):
    # Instantiate the restricted loader directly; retain SafeLoader constructors
    # and strict duplicate-key handling without the generic yaml.load entrypoint.
    loader = _UniqueKeyLoader(text)
    try:
        return loader.get_single_data()
    finally:
        loader.dispose()


def _frontmatter(text: str) -> dict | None:
    # The header sits between two standalone `---` lines; a `---` inside a value
    # or trailing text on a delimiter line must not count as a delimiter.
    lines = text.splitlines()
    if not lines or lines[0].rstrip() != "---":
        return None
    try:
        end = next(i for i in range(1, len(lines)) if lines[i].rstrip() == "---")
    except StopIteration:
        return None
    try:
        data = _load("\n".join(lines[1:end]))
    except yaml.YAMLError:
        return None
    return data if isinstance(data, dict) else None


def _codex_policy(skill_dir: Path) -> tuple[bool | None, str | None]:
    """Return (allow_implicit_invocation, problem) from agents/openai.yaml.

    (None, None) when the file is absent. Codex discards metadata it cannot
    deserialize and falls back to implicit invocation, so anything malformed is
    a problem, not a silent default.
    """
    cfg = skill_dir / "agents" / "openai.yaml"
    if not cfg.is_file():
        return None, None
    try:
        data = _load(cfg.read_text(encoding="utf-8"))
    except yaml.YAMLError as exc:
        return None, f"invalid YAML ({str(exc).splitlines()[0]})"
    policy = data.get("policy") if isinstance(data, dict) else None
    if not isinstance(policy, dict):
        return None, "needs a `policy:` mapping"
    value = policy.get("allow_implicit_invocation")
    if not isinstance(value, bool):
        return None, "policy.allow_implicit_invocation must be true or false"
    return value, None


def lint(root: Path) -> list[str]:
    problems: list[str] = []
    claude = root / ".claude" / "skills"
    agents = root / ".agents" / "skills"

    for path in sorted(claude.glob("*.md")):
        problems.append(f"{path.relative_to(root)}: loose skill file; move it to <name>/SKILL.md")

    skills: dict[str, dict] = {}
    for d in sorted(p for p in claude.iterdir() if p.is_dir()):
        if d.name in COLLECTIONS:
            continue
        rel = d.relative_to(root)
        if not NAME_RE.match(d.name):
            problems.append(f"{rel}: folder name must be lowercase-hyphen")
        skill_md = d / "SKILL.md"
        if not skill_md.is_file():
            problems.append(f"{rel}: missing SKILL.md")
            continue
        fm = _frontmatter(skill_md.read_text(encoding="utf-8"))
        if fm is None:
            problems.append(f"{rel}/SKILL.md: frontmatter is missing or not strict YAML")
            continue
        skills[d.name] = fm
        if fm.get("name") != d.name:
            problems.append(f"{rel}/SKILL.md: name {fm.get('name')!r} must equal the folder name")
        desc = fm.get("description")
        if not isinstance(desc, str) or not desc.strip():
            problems.append(f"{rel}/SKILL.md: description is missing")
        else:
            if len(desc) > MAX_DESCRIPTION:
                problems.append(
                    f"{rel}/SKILL.md: description is {len(desc)} chars (max {MAX_DESCRIPTION})"
                )
            if TAG_RE.search(desc):
                problems.append(f"{rel}/SKILL.md: description contains an XML-like tag")

    # Claude discovers root skill folders; every nested collection member must
    # have one root alias, so both clients see the same canonical skill.
    for collection in sorted(COLLECTIONS):
        for member in sorted((claude / collection).glob("*/SKILL.md")):
            alias = claude / member.parent.name
            expected = f"{collection}/{member.parent.name}"
            if not alias.is_symlink() or os.readlink(alias) != expected:
                problems.append(
                    f"{alias.relative_to(root)}: collection skill needs alias to {expected}"
                )

    linked: set[str] = set()
    if agents.is_dir():
        for entry in sorted(agents.iterdir()):
            rel = entry.relative_to(root)
            if not entry.is_symlink():
                problems.append(f"{rel}: must be a symlink to ../../.claude/skills/{entry.name}")
                continue
            target = os.readlink(entry)
            if target != f"../../.claude/skills/{entry.name}":
                problems.append(
                    f"{rel}: points to {target!r}, expected ../../.claude/skills/{entry.name}"
                )
            if not (entry / "SKILL.md").is_file():
                problems.append(f"{rel}: broken link")
            linked.add(entry.name)

    for name in sorted(skills):
        _, err = _codex_policy(claude / name)
        if err:
            problems.append(f".claude/skills/{name}/agents/openai.yaml: {err}")

    for name in sorted(OPERATIONAL):
        fm = skills.get(name)
        if fm is None:
            continue
        rel = f".claude/skills/{name}/SKILL.md"
        if fm.get("disable-model-invocation") is not True:
            problems.append(f"{rel}: operational skill needs `disable-model-invocation: true`")
        if name in linked and _codex_policy(claude / name)[0] is not False:
            problems.append(
                f".claude/skills/{name}/agents/openai.yaml: Codex-visible operational skill needs "
                "policy.allow_implicit_invocation: false"
            )
    for name in sorted(GUIDED):
        fm = skills.get(name)
        if fm is None:
            continue
        rel = f".claude/skills/{name}/SKILL.md"
        if fm.get("disable-model-invocation") is True:
            problems.append(f"{rel}: guidance skill must load automatically")
        if _codex_policy(claude / name)[0] is False:
            problems.append(
                f".claude/skills/{name}/agents/openai.yaml: guidance skill must allow implicit invocation"
            )
        if GUIDED_MARKER not in (claude / name / "SKILL.md").read_text(encoding="utf-8").lower():
            problems.append(f"{rel}: guidance skill must say its consequential {GUIDED_MARKER}")
    for name in sorted(set(skills) - linked):
        problems.append(f".agents/skills/{name}: missing; link it to ../../.claude/skills/{name}")
    return problems


def main(argv: list[str]) -> int:
    root = Path(argv[1]) if len(argv) > 1 else Path(__file__).resolve().parent.parent
    problems = lint(root)
    for p in problems:
        print(p)
    if problems:
        print(f"skills_lint: {len(problems)} problem(s)")
        return 1
    print("skills_lint: clean")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
