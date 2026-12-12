# iOS TestFlight Setup & Release Runbook

The iOS TestFlight workflow lives at `.github/workflows/mobile-ios-testflight.yml`.
It runs **only on manual `workflow_dispatch`** (never on PRs) on GitHub's `macos-latest` runner, so CHARLIE does not need Xcode installed and routine PRs pay zero macOS runner minutes.

## One-time Apple Developer Setup (4 GitHub Secrets)

1. In **App Store Connect** → **Users and Access** → **Integrations** → **App Store Connect API**:
   - Click **+** to generate a Team key with **App Manager** (or **Developer** + **Admin**) access.
   - Download the `.p8` file once (Apple only lets you download it once).
   - Note the **Key ID** and **Issuer ID** shown on that page.
2. In **Apple Developer** → **Membership details**, copy your 10-character **Team ID**.
3. Ensure an App record exists in App Store Connect for bundle ID **`com.factorylm.mira`** (App Name: **FactoryLM**).
4. Add these 4 repository secrets in GitHub (`Mikecranesync/MIRA` → Settings → Secrets and variables → Actions):

| Secret name | Value |
|---|---|
| `ASC_KEY_ID` | App Store Connect API Key ID (e.g. `ABC123DEF4`) |
| `ASC_ISSUER_ID` | App Store Connect Issuer UUID |
| `ASC_KEY_P8` | Full contents of `AuthKey_<KEY_ID>.p8` (raw PEM or base64) |
| `APPLE_TEAM_ID` | 10-character Apple Developer Team ID |

No `.p12` certificates or `.mobileprovision` files need to be exported manually — Xcode cloud-signs automatically using `-allowProvisioningUpdates` with the App Store Connect API key.

## How to Run

1. **Dry-run compile check (no Apple secrets required):**
   ```bash
   gh workflow run mobile-ios-testflight.yml --ref main \
     -f flavor=production -f upload_testflight=no -f marketing_version=1.0.0
   ```
2. **Real TestFlight upload (production backend `https://app.factorylm.com`):**
   ```bash
   gh workflow run mobile-ios-testflight.yml --ref main \
     -f flavor=production -f upload_testflight=yes -f marketing_version=1.0.0
   ```
3. Once uploaded, open **App Store Connect → TestFlight** (processing takes ~5–10 minutes), then add external pilot technicians or share the public TestFlight link.
