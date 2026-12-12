#!/usr/bin/env python3
"""Build-once immutable GHCR RC image registry, manifest validator, and compose override renderer.

Pure Python standard library only — runs on bare GitHub runners and VPS hosts
without third-party packages (matching ``tools/staging_receipt.py`` and
``tools/rollback_candidates.py``).

Core invariant:
  Environment-agnostic services are built ONCE at RC cut from ``approved_rc_sha``
  and promoted by immutable ``ghcr.io/<owner>/mira/<service>@sha256:<64hex>``
  digest from Staging to Production.

  Services with environment-specific build-time args (currently ``mira-hub``,
  which bakes ``NEXT_PUBLIC_PIPELINE_API_URL`` differently in Staging vs Prod)
  are explicitly excluded from single-digest sharing until migrated to runtime
  configuration — refusing silent Staging/Prod cross-contamination.

``tests/test_rc_images.py`` enforces exact parity between this catalog and both
``docker-compose.staging-vps.yml`` and ``docker-compose.saas.yml`` on every PR.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path

MANIFEST_SCHEMA = "factorylm.rc-image-manifest/2"
DEFAULT_REGISTRY = "ghcr.io/mikecranesync/mira"
_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
_DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
_RC_TAG_RE = re.compile(r"^v\d+\.\d+\.\d+-rc\.\d+$")
_REGISTRY_RE = re.compile(r"^ghcr\.io/[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$")


@dataclass(frozen=True)
class ServiceBuildSpec:
    service: str
    context: str
    dockerfile: str
    build_arg_keys: tuple[str, ...] = ()
    in_staging: bool = False
    in_prod: bool = False


@dataclass(frozen=True)
class EnvCoupledService:
    service: str
    differing_build_args: tuple[str, ...]
    reason: str


# Canonical build-once environment-agnostic services shared by Staging and/or Production.
# Exact parity with docker-compose.staging-vps.yml & docker-compose.saas.yml is pinned
# by tests/test_rc_images.py.
IMMUTABLE_SERVICES: dict[str, ServiceBuildSpec] = {
    "mira-web": ServiceBuildSpec(
        service="mira-web",
        context="mira-web",
        dockerfile="mira-web/Dockerfile",
        build_arg_keys=("MIRA_GIT_SHA", "MIRA_APP_VERSION", "MIRA_BUILD_TIME"),
        in_staging=True,
        in_prod=True,
    ),
    "mira-pipeline": ServiceBuildSpec(
        service="mira-pipeline",
        context=".",
        dockerfile="mira-pipeline/Dockerfile",
        build_arg_keys=("MIRA_APP_VERSION",),
        in_staging=True,
        in_prod=True,
    ),
    "mira-mcp": ServiceBuildSpec(
        service="mira-mcp",
        context="mira-mcp",
        dockerfile="mira-mcp/Dockerfile",
        build_arg_keys=(),
        in_staging=True,
        in_prod=True,
    ),
    "mira-bot-telegram": ServiceBuildSpec(
        service="mira-bot-telegram",
        context=".",
        dockerfile="mira-bots/telegram/Dockerfile",
        build_arg_keys=("MIRA_APP_VERSION",),
        in_staging=True,
        in_prod=True,
    ),
    "mira-ask": ServiceBuildSpec(
        service="mira-ask",
        context="mira-bots",
        dockerfile="mira-bots/ask_api/Dockerfile",
        build_arg_keys=(),
        in_staging=True,
        in_prod=True,
    ),
    "mira-cmms-sync": ServiceBuildSpec(
        service="mira-cmms-sync",
        context="mira-hub",
        dockerfile="mira-hub/Dockerfile.sync-worker",
        build_arg_keys=(),
        in_staging=True,
        in_prod=True,
    ),
    "mira-relay": ServiceBuildSpec(
        service="mira-relay",
        context="mira-relay",
        dockerfile="mira-relay/Dockerfile",
        build_arg_keys=(),
        in_staging=True,
        in_prod=True,
    ),
    "mira-reranker": ServiceBuildSpec(
        service="mira-reranker",
        context="mira-reranker",
        dockerfile="mira-reranker/Dockerfile",
        build_arg_keys=(),
        in_staging=True,
        in_prod=False,
    ),
    "mira-ingest": ServiceBuildSpec(
        service="mira-ingest",
        context=".",
        dockerfile="mira-core/mira-ingest/Dockerfile",
        build_arg_keys=(),
        in_staging=False,
        in_prod=True,
    ),
    "mira-bot-slack": ServiceBuildSpec(
        service="mira-bot-slack",
        context=".",
        dockerfile="mira-bots/slack/Dockerfile",
        build_arg_keys=("MIRA_APP_VERSION",),
        in_staging=False,
        in_prod=True,
    ),
    "factorylm-foreman": ServiceBuildSpec(
        service="factorylm-foreman",
        context="mira-bots/foreman",
        dockerfile="mira-bots/foreman/Dockerfile",
        build_arg_keys=(),
        in_staging=False,
        in_prod=True,
    ),
    "mira-sparkplug-consumer": ServiceBuildSpec(
        service="mira-sparkplug-consumer",
        context="mira-relay",
        dockerfile="mira-relay/Dockerfile.sparkplug",
        build_arg_keys=(),
        in_staging=False,
        in_prod=True,
    ),
    "mira-synthetic-dogfood-worker": ServiceBuildSpec(
        service="mira-synthetic-dogfood-worker",
        context=".",
        dockerfile="mira-crawler/Dockerfile.synthetic-dogfood",
        build_arg_keys=(),
        in_staging=False,
        in_prod=True,
    ),
    "mira-synthetic-dogfood-beat": ServiceBuildSpec(
        service="mira-synthetic-dogfood-beat",
        context=".",
        dockerfile="mira-crawler/Dockerfile.synthetic-dogfood",
        build_arg_keys=(),
        in_staging=False,
        in_prod=True,
    ),
    "mira-historian-worker": ServiceBuildSpec(
        service="mira-historian-worker",
        context=".",
        dockerfile="mira-crawler/Dockerfile.celery",
        build_arg_keys=(),
        in_staging=False,
        in_prod=True,
    ),
    "mira-historian-beat": ServiceBuildSpec(
        service="mira-historian-beat",
        context=".",
        dockerfile="mira-crawler/Dockerfile.celery",
        build_arg_keys=(),
        in_staging=False,
        in_prod=True,
    ),
}

# Services whose Dockerfile bakes environment-specific values into the bundle and
# therefore MUST NOT share one Staging+Prod digest until converted to runtime config.
ENV_COUPLED_SERVICES: dict[str, EnvCoupledService] = {
    "mira-hub": EnvCoupledService(
        service="mira-hub",
        differing_build_args=("NEXT_PUBLIC_PIPELINE_API_URL",),
        reason=(
            "mira-hub bakes NEXT_PUBLIC_PIPELINE_API_URL at Next.js build time "
            "(http://127.0.0.1:4099 on Staging vs https://app.factorylm.com on Prod); "
            "keep env-specific build until migrated to runtime config"
        ),
    ),
}

# Default RC build set: services deployed in BOTH Staging and Production.
DEFAULT_SHARED_RC_SERVICES: tuple[str, ...] = tuple(
    name for name, spec in IMMUTABLE_SERVICES.items() if spec.in_staging and spec.in_prod
)


def resolve_service_list(raw: str | None) -> list[str]:
    """Validate and normalize a space/comma-separated service list (blank = shared Staging+Prod)."""
    if not raw or not raw.strip():
        return list(DEFAULT_SHARED_RC_SERVICES)
    tokens = [t.strip() for t in re.split(r"[\s,]+", raw.strip()) if t.strip()]
    out: list[str] = []
    seen: set[str] = set()
    for token in tokens:
        if token in ENV_COUPLED_SERVICES:
            info = ENV_COUPLED_SERVICES[token]
            raise ValueError(
                f"Service {token!r} is env-coupled and excluded from build-once GHCR: {info.reason}"
            )
        if token not in IMMUTABLE_SERVICES:
            raise ValueError(
                f"Unknown build-once service {token!r}. Allowed: {', '.join(sorted(IMMUTABLE_SERVICES))}"
            )
        if token not in seen:
            seen.add(token)
            out.append(token)
    if not out:
        raise ValueError("Service list resolved to empty")
    return out


def build_plan(services: list[str], *, registry: str = DEFAULT_REGISTRY) -> list[dict[str, object]]:
    """Return a JSON-serializable GitHub Actions matrix plan for the requested services."""
    if not _REGISTRY_RE.match(registry):
        raise ValueError(f"Invalid GHCR registry prefix: {registry!r}")
    plan: list[dict[str, object]] = []
    for svc in services:
        if svc not in IMMUTABLE_SERVICES:
            raise ValueError(f"Unknown build-once service: {svc!r}")
        spec = IMMUTABLE_SERVICES[svc]
        plan.append(
            {
                "service": spec.service,
                "context": spec.context,
                "dockerfile": spec.dockerfile,
                "build_arg_keys": list(spec.build_arg_keys),
                "image_repo": f"{registry}/{spec.service}",
            }
        )
    return plan


def resolve_rc_identity(approved_rc_sha: str, release_tag: str | None = None) -> str:
    """Return the one-time RC identity used for immutable per-service image tags.

    A SHA-only cut has one canonical identity. An intentional rebuild of the same
    source must use a new RC tag (for example v3.483.0-rc.2), never overwrite the
    SHA identity or an earlier RC identity.
    """
    if not _SHA_RE.fullmatch(approved_rc_sha):
        raise ValueError("approved_rc_sha must be 40 lowercase hex chars")
    if release_tag:
        if not _RC_TAG_RE.fullmatch(release_tag):
            raise ValueError(f"release_tag must be an explicit RC tag: {release_tag!r}")
        return release_tag
    return f"sha-{approved_rc_sha}"


def assemble_manifest(
    *,
    approved_rc_sha: str,
    digests_by_service: dict[str, str],
    registry: str = DEFAULT_REGISTRY,
    release_tag: str | None = None,
    built_at: str | None = None,
) -> dict[str, object]:
    """Assemble and validate an immutable ``factorylm.rc-image-manifest/2`` document."""
    if not _SHA_RE.match(approved_rc_sha):
        raise ValueError(f"approved_rc_sha must be 40 lowercase hex chars, got {approved_rc_sha!r}")
    if not _REGISTRY_RE.match(registry):
        raise ValueError(f"Invalid GHCR registry prefix: {registry!r}")
    rc_identity = resolve_rc_identity(approved_rc_sha, release_tag)
    if not digests_by_service:
        raise ValueError("digests_by_service must not be empty")

    services_obj: dict[str, dict[str, str]] = {}
    for svc in sorted(digests_by_service):
        if svc not in IMMUTABLE_SERVICES:
            raise ValueError(f"Cannot record unknown or env-coupled service {svc!r} in RC manifest")
        digest = digests_by_service[svc].strip()
        if not _DIGEST_RE.match(digest):
            raise ValueError(f"Invalid digest for {svc!r}: {digest!r}")
        spec = IMMUTABLE_SERVICES[svc]
        services_obj[svc] = {
            "ref": f"{registry}/{svc}@{digest}",
            "digest": digest,
            "context": spec.context,
            "dockerfile": spec.dockerfile,
        }

    manifest: dict[str, object] = {
        "schema": MANIFEST_SCHEMA,
        "approved_rc_sha": approved_rc_sha,
        "rc_identity": rc_identity,
        "release_tag": release_tag or None,
        "built_at": built_at or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "registry": registry,
        "services": services_obj,
        "excluded_env_coupled": {
            name: asdict(info) for name, info in sorted(ENV_COUPLED_SERVICES.items())
        },
    }
    verify_manifest(
        manifest,
        expected_sha=approved_rc_sha,
        required_services=list(services_obj),
        expected_registry=registry,
    )
    return manifest


def verify_manifest(
    manifest: dict[str, object],
    *,
    expected_sha: str,
    required_services: list[str] | None = None,
    expected_registry: str = DEFAULT_REGISTRY,
) -> list[str]:
    """Fail-closed validation of an RC image manifest. Returns errors (empty = valid)."""
    errors: list[str] = []
    if not isinstance(manifest, dict):
        return ["manifest must be a JSON object"]

    if manifest.get("schema") != MANIFEST_SCHEMA:
        errors.append(
            f"unsupported schema {manifest.get('schema')!r}; expected {MANIFEST_SCHEMA!r}"
        )

    sha = manifest.get("approved_rc_sha")
    if not isinstance(sha, str) or not _SHA_RE.match(sha):
        errors.append(f"invalid approved_rc_sha: {sha!r}")
    elif sha != expected_sha:
        errors.append(f"manifest approved_rc_sha {sha} != expected {expected_sha}")

    release_tag = manifest.get("release_tag")
    if release_tag is not None and (
        not isinstance(release_tag, str) or not _RC_TAG_RE.fullmatch(release_tag)
    ):
        errors.append(f"invalid release_tag: {release_tag!r}")
    expected_identity = f"sha-{expected_sha}" if release_tag is None else release_tag
    if manifest.get("rc_identity") != expected_identity:
        errors.append(
            f"manifest rc_identity {manifest.get('rc_identity')!r} != expected {expected_identity!r}"
        )

    registry = manifest.get("registry")
    if not isinstance(registry, str) or not _REGISTRY_RE.match(registry):
        errors.append(f"invalid registry: {registry!r}")
    elif registry != expected_registry:
        errors.append(f"manifest registry {registry!r} != expected {expected_registry!r}")

    built_at = manifest.get("built_at")
    if not isinstance(built_at, str) or not built_at:
        errors.append("missing built_at timestamp")
    else:
        try:
            datetime.fromisoformat(built_at.replace("Z", "+00:00"))
        except ValueError:
            errors.append(f"unparseable built_at timestamp: {built_at!r}")

    services = manifest.get("services")
    if not isinstance(services, dict) or not services:
        errors.append("manifest services must be a non-empty object")
        return errors

    for svc, entry in services.items():
        if svc in ENV_COUPLED_SERVICES:
            errors.append(f"env-coupled service {svc!r} must not appear in immutable services map")
            continue
        if svc not in IMMUTABLE_SERVICES:
            errors.append(f"unknown service {svc!r} in manifest")
            continue
        if not isinstance(entry, dict):
            errors.append(f"service {svc!r} entry must be an object")
            continue
        digest = entry.get("digest")
        ref = entry.get("ref")
        if not isinstance(digest, str) or not _DIGEST_RE.match(digest):
            errors.append(f"service {svc!r} has invalid digest: {digest!r}")
            continue
        expected_ref = f"{expected_registry}/{svc}@{digest}"
        if ref != expected_ref:
            errors.append(f"service {svc!r} ref {ref!r} != expected {expected_ref!r}")

    if required_services:
        for req in required_services:
            if req in ENV_COUPLED_SERVICES:
                errors.append(
                    f"required service {req!r} is env-coupled and cannot use immutable digest"
                )
            elif req not in services:
                errors.append(f"required service {req!r} missing from manifest")

    return errors


def render_compose_override(
    manifest: dict[str, object],
    *,
    expected_sha: str,
    services: list[str],
    expected_registry: str = DEFAULT_REGISTRY,
) -> str:
    """Render a deterministic Docker Compose override YAML pinning ``image:`` by exact digest."""
    errors = verify_manifest(
        manifest,
        expected_sha=expected_sha,
        required_services=services,
        expected_registry=expected_registry,
    )
    if errors:
        raise ValueError(
            "Cannot render compose override from invalid manifest:\n- " + "\n- ".join(errors)
        )

    svc_map = manifest["services"]
    assert isinstance(svc_map, dict)
    lines = [
        f"# Auto-generated by tools/release/rc_images.py for approved_rc_sha={expected_sha}",
        "# Immutable GHCR digest pins — Staging and Production pull identical bytes.",
        "services:",
    ]
    for svc in services:
        ref = svc_map[svc]["ref"]
        lines.append(f"  {svc}:")
        lines.append(f'    image: "{ref}"')
    return "\n".join(lines) + "\n"


def _cmd_plan(args: argparse.Namespace) -> int:
    services = resolve_service_list(args.services)
    plan = build_plan(services, registry=args.registry)
    print(json.dumps({"include": plan}, separators=(",", ":")))
    return 0


def _cmd_assemble(args: argparse.Namespace) -> int:
    digests: dict[str, str] = {}
    for entry_path in args.digest_files:
        data = json.loads(Path(entry_path).read_text(encoding="utf-8"))
        svc = data["service"]
        digest = data["digest"]
        if svc in digests:
            raise ValueError(f"Duplicate digest entry for service {svc!r}")
        digests[svc] = digest
    manifest = assemble_manifest(
        approved_rc_sha=args.approved_rc_sha,
        digests_by_service=digests,
        registry=args.registry,
        release_tag=args.release_tag or None,
    )
    out = json.dumps(manifest, indent=2) + "\n"
    if args.output:
        Path(args.output).write_text(out, encoding="utf-8")
    else:
        print(out, end="")
    return 0


def _cmd_verify(args: argparse.Namespace) -> int:
    manifest = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
    req = resolve_service_list(args.services) if args.services else None
    errors = verify_manifest(
        manifest,
        expected_sha=args.approved_rc_sha,
        required_services=req,
        expected_registry=args.registry,
    )
    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1
    svc_count = len(manifest.get("services", {}))
    print(f"OK: verified {MANIFEST_SCHEMA} for {args.approved_rc_sha[:12]} ({svc_count} services)")
    return 0


def _cmd_render_override(args: argparse.Namespace) -> int:
    manifest = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
    services = resolve_service_list(args.services)
    yaml_text = render_compose_override(
        manifest,
        expected_sha=args.approved_rc_sha,
        services=services,
        expected_registry=args.registry,
    )
    if args.output:
        Path(args.output).write_text(yaml_text, encoding="utf-8")
    else:
        print(yaml_text, end="")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Build-once GHCR RC image manifest & compose override tool."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_plan = sub.add_parser("plan", help="Emit JSON matrix plan for build-rc-images.yml.")
    p_plan.add_argument(
        "--services",
        default="",
        help="Space/comma-separated services (blank = shared Staging+Prod).",
    )
    p_plan.add_argument("--registry", default=DEFAULT_REGISTRY)
    p_plan.set_defaults(func=_cmd_plan)

    p_asm = sub.add_parser(
        "assemble", help="Assemble rc-digests-<rc-identity>.json from per-service digests."
    )
    p_asm.add_argument("--approved-rc-sha", required=True)
    p_asm.add_argument("--release-tag", default="")
    p_asm.add_argument("--registry", default=DEFAULT_REGISTRY)
    p_asm.add_argument("--output", default="")
    p_asm.add_argument("digest_files", nargs="+")
    p_asm.set_defaults(func=_cmd_assemble)

    p_ver = sub.add_parser(
        "verify-manifest", help="Fail-closed verification of an RC identity manifest."
    )
    p_ver.add_argument("--manifest", required=True)
    p_ver.add_argument("--approved-rc-sha", required=True)
    p_ver.add_argument("--services", default="")
    p_ver.add_argument("--registry", default=DEFAULT_REGISTRY)
    p_ver.set_defaults(func=_cmd_verify)

    p_ren = sub.add_parser(
        "render-override", help="Render digest-pinned Docker Compose override YAML."
    )
    p_ren.add_argument("--manifest", required=True)
    p_ren.add_argument("--approved-rc-sha", required=True)
    p_ren.add_argument("--services", default="")
    p_ren.add_argument("--registry", default=DEFAULT_REGISTRY)
    p_ren.add_argument("--output", default="")
    p_ren.set_defaults(func=_cmd_render_override)

    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except (ValueError, KeyError, OSError, json.JSONDecodeError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
