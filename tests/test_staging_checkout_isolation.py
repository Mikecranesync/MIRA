"""Execute the exact deploy preflight on synthetic values. Never contact Doppler or Stripe."""
from pathlib import Path
import subprocess

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = (ROOT / ".github/workflows/deploy-staging.yml").read_text()
PREFLIGHT = WORKFLOW.split("# Reject a live, unknown or incomplete billing config", 1)[1].split(
    "doppler run --project factorylm --config stg -- sh -eu -c '", 1
)[1].split("\n          '", 1)[0]
TEST_CONFIG = dict(
    PLG_CHECKOUT_ENABLED="1",
    STRIPE_SECRET_KEY="sk_test_fixture1",
    STRIPE_WEBHOOK_SECRET="whsec_fixture2",
    STRIPE_PRICE_SOLO_MONTHLY="price_solo",
    STRIPE_PRICE_PLANT_MONTHLY="price_team",
)


@pytest.mark.parametrize("overrides,allowed", [
    ({}, True),
    ({"STRIPE_SECRET_KEY": "rk_test_fixture3"}, True),
    ({"PLG_CHECKOUT_ENABLED": "0", "STRIPE_SECRET_KEY": ""}, True),
    ({"STRIPE_SECRET_KEY": "sk_live_fixture4"}, False),
    ({"STRIPE_SECRET_KEY": "rk_live_fixture5", "PLG_CHECKOUT_ENABLED": "0"}, False),
    ({"STRIPE_SECRET_KEY": ""}, False),
    ({"STRIPE_WEBHOOK_SECRET": "invalid"}, False),
    ({"PUBLIC_URL": "https://factorylm.com"}, False),
    ({"MIRA_BILLING_ENV": "production"}, False),
    ({"PLG_HUB_URL": "https://app.factorylm.com"}, False),
    ({"NEXTAUTH_URL": "https://app.factorylm.com/api/auth"}, False),
    ({"STRIPE_PRICE_SOLO_MONTHLY": "price_team"}, False),
    ({"STRIPE_PRICE_PLANT_MONTHLY": ""}, False),
    ({"PLG_CHECKOUT_ENABLED": "true", "STRIPE_PRICE_PLANT_MONTHLY": "sku_invalid"}, False),
])
def test_deploy_preflight(overrides, allowed):
    env = {**TEST_CONFIG, **overrides}
    result = subprocess.run(["sh", "-eu", "-c", PREFLIGHT], env=env, text=True, capture_output=True)
    assert (result.returncode == 0) == allowed
    assert "fixture" not in result.stderr + result.stdout


def test_staging_containers_pin_their_own_billing_scope():
    services = yaml.safe_load((ROOT / "docker-compose.staging-vps.yml").read_text())["services"]
    for name in ("mira-hub", "mira-web"):
        assert "MIRA_BILLING_ENV=staging" in services[name]["environment"]
    assert "PUBLIC_URL=https://staging.factorylm.com" in services["mira-web"]["environment"]
    for name in ("PLG_REGISTER_ALLOWED_ORIGINS", "PLG_API_ALLOWED_ORIGINS"):
        assert f"{name}=https://staging.factorylm.com,https://app-staging.factorylm.com" in services["mira-web"]["environment"]
    assert "MIRA_MARKETING_ORIGIN=https://staging.factorylm.com" in services["mira-hub"]["environment"]


def test_saas_registration_defaults_exclude_staging_and_local_origins():
    services = yaml.safe_load((ROOT / "docker-compose.saas.yml").read_text())["services"]
    for name in ("mira-hub", "mira-web"):
        assert "MIRA_BILLING_ENV=production" in services[name]["environment"]
    origins = [s for s in services["mira-web"]["environment"] if s.startswith("PLG_REGISTER_ALLOWED_ORIGINS=")]
    assert origins == [
        "PLG_REGISTER_ALLOWED_ORIGINS=${PLG_REGISTER_ALLOWED_ORIGINS:-"
        "https://factorylm.com,https://www.factorylm.com,https://app.factorylm.com}"
    ]


def test_workflow_verifies_generation_and_every_acceptance_capability_after_upload():
    workflow = (ROOT / ".github/workflows/retrieval-acceptance.yml").read_text()
    step = workflow.split("- name: Require an authorizing receipt", 1)[1].split("\n      - name:", 1)[0]
    assert "always() && github.event_name == 'workflow_run'" in step
    assert "steps.staging_receipt.outputs.path" in step
    assert "github.event.workflow_run.id" in step
    assert 'acceptance_receipt.py" verify' in step
    assert '--expect-staging-run-id "$STAGING_RUN_ID"' in step
    assert '--staging-receipt "$STAGING_RECEIPT"' in step
    assert "--require-capabilities retrieval,capture,dogfood" in step
    assert workflow.index("Upload the acceptance receipt") < workflow.index("Require an authorizing receipt")
