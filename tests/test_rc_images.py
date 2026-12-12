"""Unit and Compose-parity contract tests for tools/release/rc_images.py and build-rc-images.yml."""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import pytest
import yaml

REPO_ROOT = Path(__file__).resolve().parent.parent
_SCRIPT = REPO_ROOT / "tools" / "release" / "rc_images.py"
_SPEC = importlib.util.spec_from_file_location("rc_images", _SCRIPT)
assert _SPEC is not None and _SPEC.loader is not None
_MOD = importlib.util.module_from_spec(_SPEC)
sys.modules[_SPEC.name] = _MOD
_SPEC.loader.exec_module(_MOD)

DEFAULT_REGISTRY = _MOD.DEFAULT_REGISTRY
DEFAULT_SHARED_RC_SERVICES = _MOD.DEFAULT_SHARED_RC_SERVICES
ENV_COUPLED_SERVICES = _MOD.ENV_COUPLED_SERVICES
IMMUTABLE_SERVICES = _MOD.IMMUTABLE_SERVICES
MANIFEST_SCHEMA = _MOD.MANIFEST_SCHEMA
assemble_manifest = _MOD.assemble_manifest
build_plan = _MOD.build_plan
main = _MOD.main
render_compose_override = _MOD.render_compose_override
resolve_service_list = _MOD.resolve_service_list
verify_manifest = _MOD.verify_manifest

SHA_A = "a" * 40
SHA_B = "b" * 40
DIGEST_1 = "sha256:" + ("1" * 64)
DIGEST_2 = "sha256:" + ("2" * 64)


def _norm_rel(path_str: str) -> str:
    p = Path(path_str).as_posix()
    while p.startswith("./"):
        p = p[2:]
    return p or "."


def _compose_build_specs(compose_path: Path) -> dict[str, tuple[str, str, dict[str, str]]]:
    doc = yaml.safe_load(compose_path.read_text(encoding="utf-8"))
    out: dict[str, tuple[str, str, dict[str, str]]] = {}
    for svc, cfg in (doc.get("services") or {}).items():
        if "build" not in cfg:
            continue
        build = cfg["build"]
        if isinstance(build, str):
            ctx = _norm_rel(build)
            df = f"{ctx}/Dockerfile" if ctx != "." else "Dockerfile"
            args: dict[str, str] = {}
        else:
            ctx = _norm_rel(build.get("context", "."))
            raw_df = build.get("dockerfile", "Dockerfile")
            # Docker Compose resolves dockerfile relative to context.
            df = _norm_rel(raw_df if ctx == "." else f"{ctx}/{raw_df}")
            raw_args = build.get("args") or {}
            args = (
                {str(k): str(v) for k, v in raw_args.items()} if isinstance(raw_args, dict) else {}
            )
        out[svc] = (ctx, df, args)
    return out


class TestComposeParityContract:
    def test_every_buildable_service_in_staging_and_prod_is_accounted_for(self) -> None:
        staging = _compose_build_specs(REPO_ROOT / "docker-compose.staging-vps.yml")
        prod = _compose_build_specs(REPO_ROOT / "docker-compose.saas.yml")
        all_buildable = set(staging) | set(prod)
        classified = set(IMMUTABLE_SERVICES) | set(ENV_COUPLED_SERVICES)
        assert all_buildable == classified, (
            f"Compose buildable services drifted from rc_images.py: "
            f"missing={sorted(all_buildable - classified)}, extra={sorted(classified - all_buildable)}"
        )

    def test_immutable_specs_match_compose_context_dockerfile_and_have_no_env_specific_build_args(
        self,
    ) -> None:
        staging = _compose_build_specs(REPO_ROOT / "docker-compose.staging-vps.yml")
        prod = _compose_build_specs(REPO_ROOT / "docker-compose.saas.yml")

        for name, spec in IMMUTABLE_SERVICES.items():
            assert spec.in_staging == (name in staging), f"{name}: in_staging mismatch"
            assert spec.in_prod == (name in prod), f"{name}: in_prod mismatch"
            assert (REPO_ROOT / spec.dockerfile).is_file(), (
                f"Missing Dockerfile for {name}: {spec.dockerfile}"
            )

            if name in staging:
                s_ctx, s_df, s_args = staging[name]
                assert (spec.context, spec.dockerfile) == (s_ctx, s_df), (
                    f"{name}: staging path mismatch"
                )
                assert set(s_args) == set(spec.build_arg_keys), f"{name}: staging build args drift"
            if name in prod:
                p_ctx, p_df, p_args = prod[name]
                assert (spec.context, spec.dockerfile) == (p_ctx, p_df), (
                    f"{name}: prod path mismatch"
                )
                assert set(p_args) == set(spec.build_arg_keys), f"{name}: prod build args drift"
            if name in staging and name in prod:
                # Fail closed if a shared service introduces differing build-arg defaults between Staging & Prod.
                assert staging[name][2] == prod[name][2], (
                    f"{name} now has differing Staging vs Prod build args; move to ENV_COUPLED_SERVICES "
                    "or migrate the variable to runtime config."
                )

    def test_env_coupled_mira_hub_really_has_differing_staging_vs_prod_build_args(self) -> None:
        staging = _compose_build_specs(REPO_ROOT / "docker-compose.staging-vps.yml")
        prod = _compose_build_specs(REPO_ROOT / "docker-compose.saas.yml")
        assert (
            staging["mira-hub"][2]["NEXT_PUBLIC_PIPELINE_API_URL"]
            != prod["mira-hub"][2]["NEXT_PUBLIC_PIPELINE_API_URL"]
        )


class TestManifestAndOverrideBehavior:
    def test_resolve_service_list_defaults_to_shared_and_rejects_env_coupled_or_unknown(
        self,
    ) -> None:
        assert resolve_service_list("") == list(DEFAULT_SHARED_RC_SERVICES)
        assert "mira-web" in DEFAULT_SHARED_RC_SERVICES
        assert "mira-hub" not in DEFAULT_SHARED_RC_SERVICES
        with pytest.raises(ValueError, match="env-coupled"):
            resolve_service_list("mira-hub")
        with pytest.raises(ValueError, match="Unknown build-once service"):
            resolve_service_list("mira-nonexistent")

    def test_assemble_verify_and_render_override_round_trip(self, tmp_path: Path) -> None:
        manifest = assemble_manifest(
            approved_rc_sha=SHA_A,
            digests_by_service={"mira-web": DIGEST_1, "mira-pipeline": DIGEST_2},
            release_tag="v3.483.0-rc.1",
        )
        assert manifest["schema"] == MANIFEST_SCHEMA
        assert (
            verify_manifest(
                manifest,
                expected_sha=SHA_A,
                required_services=["mira-web", "mira-pipeline"],
            )
            == []
        )

        override_yaml = render_compose_override(
            manifest,
            expected_sha=SHA_A,
            services=["mira-web", "mira-pipeline"],
        )
        parsed = yaml.safe_load(override_yaml)
        assert parsed["services"]["mira-web"]["image"] == f"{DEFAULT_REGISTRY}/mira-web@{DIGEST_1}"
        assert (
            parsed["services"]["mira-pipeline"]["image"]
            == f"{DEFAULT_REGISTRY}/mira-pipeline@{DIGEST_2}"
        )

        # CLI assemble -> verify-manifest -> render-override
        d1 = tmp_path / "mira-web.json"
        d2 = tmp_path / "mira-pipeline.json"
        d1.write_text(json.dumps({"service": "mira-web", "digest": DIGEST_1}), encoding="utf-8")
        d2.write_text(
            json.dumps({"service": "mira-pipeline", "digest": DIGEST_2}), encoding="utf-8"
        )
        m_path = tmp_path / "manifest.json"
        o_path = tmp_path / "override.yml"

        assert (
            main(
                ["assemble", "--approved-rc-sha", SHA_A, "--output", str(m_path), str(d1), str(d2)]
            )
            == 0
        )
        assert (
            main(
                [
                    "verify-manifest",
                    "--manifest",
                    str(m_path),
                    "--approved-rc-sha",
                    SHA_A,
                    "--services",
                    "mira-web mira-pipeline",
                ]
            )
            == 0
        )
        assert (
            main(
                [
                    "render-override",
                    "--manifest",
                    str(m_path),
                    "--approved-rc-sha",
                    SHA_A,
                    "--services",
                    "mira-web",
                    "--output",
                    str(o_path),
                ]
            )
            == 0
        )
        assert f"{DEFAULT_REGISTRY}/mira-web@{DIGEST_1}" in o_path.read_text(encoding="utf-8")

    def test_verify_manifest_fails_closed_on_sha_mismatch_bad_digest_or_untrusted_registry(
        self,
    ) -> None:
        manifest = assemble_manifest(
            approved_rc_sha=SHA_A,
            digests_by_service={"mira-web": DIGEST_1},
        )
        assert any("approved_rc_sha" in e for e in verify_manifest(manifest, expected_sha=SHA_B))
        assert any(
            "missing from manifest" in e
            for e in verify_manifest(
                manifest, expected_sha=SHA_A, required_services=["mira-web", "mira-pipeline"]
            )
        )

        tampered = json.loads(json.dumps(manifest))
        tampered["services"]["mira-web"]["ref"] = f"docker.io/evil/mira-web@{DIGEST_1}"
        assert any("ref" in e for e in verify_manifest(tampered, expected_sha=SHA_A))

        with pytest.raises(ValueError, match="invalid manifest"):
            render_compose_override(tampered, expected_sha=SHA_A, services=["mira-web"])

    def test_build_plan_emits_valid_matrix_entries(self) -> None:
        plan = build_plan(["mira-web", "mira-mcp"])
        assert [p["service"] for p in plan] == ["mira-web", "mira-mcp"]
        assert plan[0]["image_repo"] == f"{DEFAULT_REGISTRY}/mira-web"


def test_rc_identity_is_write_once_and_new_intentional_rc_requires_a_new_tag() -> None:
    assert _MOD.resolve_rc_identity(SHA_A) == f"sha-{SHA_A}"
    assert _MOD.resolve_rc_identity(SHA_A, "v3.483.0-rc.2") == "v3.483.0-rc.2"
    with pytest.raises(ValueError, match="explicit RC tag"):
        _MOD.resolve_rc_identity(SHA_A, "v3.483.0")

    manifest = assemble_manifest(
        approved_rc_sha=SHA_A,
        digests_by_service={"mira-web": DIGEST_1},
        release_tag="v3.483.0-rc.2",
    )
    assert manifest["rc_identity"] == "v3.483.0-rc.2"
    assert verify_manifest(manifest, expected_sha=SHA_A) == []
    manifest["rc_identity"] = "v3.483.0-rc.1"
    assert any("rc_identity" in err for err in verify_manifest(manifest, expected_sha=SHA_A))


class TestBuildRcImagesWorkflowContract:
    def test_workflow_pins_actions_checks_main_ancestry_and_uses_no_untrusted_ref_inputs(
        self,
    ) -> None:
        wf_path = REPO_ROOT / ".github" / "workflows" / "build-rc-images.yml"
        wf = yaml.safe_load(wf_path.read_text(encoding="utf-8"))
        triggers = wf.get("on", wf.get(True))
        inputs = triggers["workflow_dispatch"]["inputs"]
        assert inputs["approved_rc_sha"]["required"] is True
        assert "target_ref" not in inputs
        assert "branch" not in inputs

        raw = wf_path.read_text(encoding="utf-8")
        assert "git merge-base --is-ancestor" in raw
        assert "Require HEAD == approved_rc_sha" in raw
        assert "rc-digests-" in raw
        # Every `uses:` action must be pinned to a 40-char commit SHA.
        for line in raw.splitlines():
            stripped = line.strip()
            if stripped.startswith("uses:") or stripped.startswith("- uses:"):
                ref = stripped.split("@", 1)[1].split()[0]
                assert len(ref) == 40 and all(c in "0123456789abcdef" for c in ref), (
                    f"Unpinned action in build-rc-images.yml: {stripped}"
                )

    def test_rc_publish_requires_main_production_boundary_and_uses_per_job_write_scope(
        self,
    ) -> None:
        wf_path = REPO_ROOT / ".github" / "workflows" / "build-rc-images.yml"
        wf = yaml.safe_load(wf_path.read_text(encoding="utf-8"))
        raw = wf_path.read_text(encoding="utf-8")
        wf = wf.get("on", wf.get(True))
        assert set(wf) == {"workflow_dispatch"}
        permissions = yaml.safe_load(wf_path.read_text(encoding="utf-8"))
        assert "inputs.release_tag || inputs.approved_rc_sha" in permissions["concurrency"]["group"]
        assert permissions["permissions"] == {"contents": "read"}
        publish = permissions["jobs"]["build-service"]
        assert publish["if"] == "github.ref == 'refs/heads/main'"
        assert publish["environment"] == "production"
        assert publish["permissions"] == {"contents": "read"}
        assert "secrets.GHCR_PUBLISHER_USERNAME" in raw
        assert "secrets.GHCR_PUBLISHER_TOKEN" in raw
        assert "packages: write" not in raw
        assert "ref: ${{ github.sha }}" in raw
        assert "version: v0.31.1" in raw

    def test_rc_images_reuse_existing_identity_and_never_retag_short_sha(self) -> None:
        raw = (REPO_ROOT / ".github" / "workflows" / "build-rc-images.yml").read_text(
            encoding="utf-8"
        )
        assert "tools/release/publish_rc_service.py" in raw
        assert "path: trusted" in raw
        assert "path: source" in raw
        assert "outputs.workflow_sha" in raw
        assert "$GITHUB_WORKSPACE/trusted/tools/release/publish_rc_service.py" in raw
        assert "$GITHUB_WORKSPACE/source/$CONTEXT" in raw
        assert '"${IMAGE_REPO}:sha-${SHORT_SHA}"' not in raw
        assert "name: rc-digests-${{ needs.authorize-and-plan.outputs.rc_identity }}" in raw

        publish = (REPO_ROOT / "tools" / "release" / "publish_rc_service.py").read_text(
            encoding="utf-8"
        )
        assert (
            '"docker",\n            "buildx",\n            "imagetools",\n            "inspect"'
            in publish
        )
        assert "{{json .Manifest}}" in publish
        assert "image_repo}@{digest}" in publish
        assert '"buildx",\n                "build",' in publish
        assert "refusing a possible overwrite" in publish

    def test_stable_tag_workflow_uses_semver_filtered_tag_discovery(self) -> None:
        raw = (REPO_ROOT / ".github" / "workflows" / "version-tag.yml").read_text(encoding="utf-8")
        assert 'next_version.py --subject "$SUBJECT"' in raw
        assert "--latest-tag" not in raw
        assert "grep -E '^v[0-9]+\\.[0-9]+\\.[0-9]+$'" in raw
        assert "sed -n '2p'" in raw
