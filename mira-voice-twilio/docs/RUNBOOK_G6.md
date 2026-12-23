# MIRA Voice — Gate `G6` Live Judging Operations Runbook

> **STATUS: PLAN ONLY — UNATTENDED LIVE `G6` IS CURRENTLY BLOCKED**
>
> **EXPLICIT CODEX ROUND 7 `G6` GATE (`#7857207825`):**
> **Unattended live `G6` remains BLOCKED until an enforceable upstream Twilio DID-pause cutoff is demonstrably proven to stop billable carrier exposure (including pause propagation delay). Local `<Hangup/>` alone is INSUFFICIENT**, because an in-app webhook transaction cannot prevent a carrier-billed inbound leg that has already reached Twilio.
>
> Additionally, per **`BD-8`**, **`$0.00` expenditure is currently authorized**. Entering `G6` requires: (1) `G1`–`G5` completion and Jan 18 freeze, (2) Mike's explicit `D4` approval of the `$20.00` Judge Reserve, (3) active `BD-9` always-on hosting, and (4) verified end-to-end proof of the upstream Twilio DID-pause cutoff.

**Spec Baseline:** `MIRA_VOICE_SPEC.md` Draft 10 (`835baf6f8d953f60c2e2f69c17729089557314b6`, Codex Round 7 APPROVED `#7857207825`) · Sections `§8.3`, `§9.1`, `§9.2`, `§12.0`, `§12.2`, `§13.2`.

---

## 1. Judging Window & Isolation Scope

- **Continuous Judging Window (`G6`):** **Jan 25, 2027 8:00 PM ET – Feb 16, 2027 8:00 PM ET** (`23` calendar days, zero login/allowlist required for judges).
  - **Pre-Judging Sub-Window:** Jan 25 – Feb 3 (`10` days).
  - **Official Judging Sub-Window:** Feb 4 – Feb 16, 8:00 PM ET (`13` days).
- **Code Freeze:** Locked on **Jan 18, 2027** (`0` code edits Jan 18 – Feb 16; rollback only via `docs/DEPLOYMENT_AND_ROLLBACK.md` §3).
- **Competition Isolation (`§15.4`):** Zero cross-contamination with MACHINE AGE or any other 2027 competition. Dedicated `judge_prod` Doppler config, dedicated DID, dedicated `/data/state.db`.
- **Twilio Promo Credit Policy (`§9.1`):** Twilio's `$25` promo credit (request due Jan 22, 3:00 PM ET) **expires at Jan 25 submission and contributes `$0.00` to `G6`**.

---

## 2. `$20.00` Ring-Fenced Cash Reserve & Sub-Cap Architecture (`TJ-2`, `SR-12`, `AT-12`)

All spend-ledger arithmetic uses **integer micro-dollars (`1 USD = 1,000,000 µUSD`) with conservative `ROUND_UP` ceiling rounding** and **100% gross uncached list rates** (`ceil(duration_s / 60)` per started minute):

| Unit Rate / Reserve Component | Exact Formula (`µUSD`) | Exact USD | Conservative 5-Dec Display |
|---|---:|---:|---:|
| **1-Leg Service All-In Rate** | `($0.0785 × 1.15) + $0.0119` = `102,175 µUSD/min` | `$0.102175/min` | `$0.10218/min` |
| **Standard `11-min` Pre-Reservation** | `11 × 102,175 µUSD` = `1,123,925 µUSD` | `$1.123925` | `$1.12393` |
| **Declined 1-Min Inbound Leg** | `$0.0085 × 1.15` = `9,775 µUSD` | `$0.009775` | `$0.00978` |

### 2.1 Ring-Fenced Pool Breakdown Inside `$20.00` Cash Reserve

| Pool / Sub-Window | Dates (ET) | Hard Cap / Stop | Daily Rule | Operational Behavior |
|---|---|---:|---|---|
| **Active Call-Admission Pool (Total)** | Jan 25 – Feb 16 | **`$19.50` hard stop** (`19,500,000 µUSD`) | Per sub-window below | Admits calls up to `$19.50` cumulative active spend (`$18.39150` modeled worst-case incl. 15% tax + OpenAI `$0.0119/min`). |
| ↳ **Pre-Judging Sub-Cap** | Jan 25 – Feb 3 (`10` days) | **`$4.00` hard window cap** | **`$1.25/day` HARD daily cap** | Cleanly admits a full `11-min` (`$1.123925`) call while preventing Day-1 drain before Official Judging begins. |
| ↳ **Official Judging Sub-Cap** | Feb 4 – Feb 16 (`13` days) | **`$16.00` hard window cap** | **`$3.00/day` SOFT ALERT ONLY (NOT a hard daily cutoff)** | Peak judging bursts are **NEVER blocked** by a daily cutoff; hard clamp uses strictly `min(window_remaining [$16.00], active_total_remaining [$19.50])`. |
| **Dedicated Bounded Decline Reserve** | Jan 25 – Feb 16 | **`$0.50`** (`500,000 µUSD`, ring-fenced between `$19.50` and `$20.00`) | N/A | Covers up to **`51` declined inbound legs** (`51 × $0.009775 = $0.498525 <= $0.50`). Balance clamps at `$0.000000` (never negative). |
| **TOTAL `G6` CASH RESERVE** | Jan 25 – Feb 16 | **`$20.00` ceiling** | **ZERO automatic cap increase** | Hard-capped; **never** auto-increased, auto-retried, or auto-redialed on any stop. |

### 2.2 Atomic Inbound Pre-Reservation Rules (`POST /twilio/voice`)

Every inbound call executes a single SQLite `BEGIN IMMEDIATE` transaction deducting all unsettled reservations, minute-ceiling rounding, and concurrent active reserves to compute `effective_remaining_usd`:

- **Pre-Judging:** `min(daily_hard_remaining [$1.25], window_remaining [$4.00], active_total_remaining [$19.50])`
- **Official Judging:** `min(window_remaining [$16.00], active_total_remaining [$19.50])`

Admission thresholds:
1. **`effective_remaining_usd >= $1.123925`:** Admit call and reserve full **`11 min`** (`$1.123925` exact / `$1.12393` ceil).
2. **`$0.50 <= effective_remaining_usd < $1.123925`:** Dynamically clamp hard hangup to `floor(effective_remaining_usd / $0.102175)` minutes and clamp concurrency to **`1` concurrent call max** (concurrency already clamps from `3` → `1` whenever `< $3.00` remains in the active pool).
3. **`effective_remaining_usd < $0.50`:** Refuse ConversationRelay (`<Hangup/>`, `$0.00` Relay/OpenAI) and draw `$0.009775` from the `$0.50` bounded decline reserve **only while `decline_reserve_remaining >= $0.009775`** (never going negative).
4. **Immediate Upstream Cutoff Trigger:** As soon as **`active_total_remaining < $0.50` OR `decline_reserve_remaining < $0.009775`** (e.g., `$0.005` left), clamp remaining balance to `$0.000000` and **trigger the automated upstream Twilio DID pause** (unbinding/pausing the inbound DID route via Twilio API).

---

## 3. Codex Round 7 Mandatory `G6` Blocker: Enforceable Upstream Twilio DID-Pause Cutoff (`#7857207825`)

> **BLOCKER NOTICE:** Unattended live `G6` is **BLOCKED** until ALL four verification criteria below are demonstrably proven with saved receipts before Jan 25.

### Why Local `<Hangup/>` Alone Is Insufficient
When a caller dials a public Twilio DID, Twilio bills the inbound carrier leg (`$0.0085/min × 1.15 ≈ $0.009775`) the moment the call hits Twilio — **before or regardless of whether our webhook returns `<Hangup/>`**. Therefore:
- An in-app webhook transaction returning `<Hangup/>` **cannot stop billable carrier exposure** on an unpaused public DID under sustained robocall or repeat-dial traffic.
- Software accounting alone cannot guarantee `$0.000` overshoot once the `$0.50` bounded decline reserve (`51` declined legs) is exhausted.

### Required Pre-`G6` Proof to Clear the Blocker
Before removing the `G6` blocker, operators MUST implement, test, and record evidence for:
1. **Automated Upstream DID Pause Action:** Wired Twilio REST API call (`IncomingPhoneNumber` voice URL unbind / carrier-level pause) triggered atomically when `active_total_remaining < $0.50` OR `decline_reserve_remaining < $0.009775`.
2. **Measured Pause Propagation Delay:** Empirical timestamp delta between trigger emission (`t_trigger`) and the first subsequent inbound dial that is rejected upstream without creating a billable inbound leg (`t_enforced`), proving exposure during the propagation window stays strictly within the `$0.50` (`51`-leg) bounded decline reserve.
3. **Zero Post-Pause Billable Carrier Exposure:** Reconciled Twilio `Usage/Records` proof showing `$0.00` billed carrier minutes for dial attempts after `t_enforced`.
4. **Manual Emergency Override Verified:** Operator-runnable command to pause/unpause the DID independently of the app container.

---

## 4. Call Duration, Abuse & Privacy Guardrails During `G6` (`§8.3`)

- **Call Duration Caps:** `10 min` soft cue / **`11 min` hard hangup** + **`15 s` silent/non-human initial connect hangup** in `GREET_DISCLOSE` (limits recycled-DID robocalls to `<= 1` billed minute).
- **Per-Caller Daily Cap:** **`5 calls / 25 min / day`** per `HMAC-SHA256`-hashed caller (`MIRA_VOICE_HMAC_SECRET`, fail-closed at startup). Zero allowlists; zero login required.
- **Concurrency Cap:** Max `3` concurrent calls normally; automatically clamped to **`1` concurrent call** when `< $3.00` remains in the active pool.
- **Auth Brute-Force (`D6` Shared-Plant-Wi-Fi Safe):** Durable `auth_attempt_ledger` enforces `>= 3` invalid attempts per `mira_join_challenge` / `15 min` → `HTTP 429` (`Retry-After: 900`) for that challenge only, vs. `>= 30` aggregate invalid attempts / `15 min` per shared public `client_ip` → `HTTP 429` (`429`-before-`403` precedence, zero cross-job debit).
- **Recording & PII:** Recording is **OFF** (`MIRA_RECORDING_ENABLED=false`, `$0.00`). Zero raw phone numbers, tokens, pairing codes, reader claim codes, or balances in logs.

---

## 5. Mandatory 4-Number Settlement Protocol & Monitoring (`§9.1`, `§12.2`)

### 5.1 4-Number Settlement Ledger (Never Rely on 2-Second `Balance.json`)
After every call, keep the pre-reservation locked in `/data/state.db` (`spend_ledger`) and mark `twilio_settled_all_in = "PENDING_SETTLEMENT"` until Twilio `Usage/Records` settles (`t + 15 min` / `t + 24 h` / invoice). Every daily/final report MUST publish **4 separate figures**:
1. `openai_gross_usd`
2. `openai_credit_applied_usd` (`$0.00` unless proven on OpenAI billing export)
3. `openai_residual_cash_usd`
4. `twilio_settled_all_in_usd`

### 5.2 Daily Operator Checks (`$0.00` Metered Cost)
- **Tier A (`/health` `200` + 6-hash parity)** and **Tier B (5-min external unsigned `403` / signed `200` TwiML / invalid WS `4403` / `/companion/join` `200`)** run at `$0.00`.
- **ZERO scheduled synthetic dial-in health calls** against the `$20.00` Judge Reserve.
- Inspect daily spend summary against:
  - Pre-Judging (`Jan 25 – Feb 3`): `$1.25/day` hard cap, `$4.00` window cap.
  - Official Judging (`Feb 4 – Feb 16`): `$3.00/day` **soft alert** (investigate burst vs. abuse; do **NOT** block legitimate judges), `$16.00` window cap.
  - Total active pool (`$19.50`) and bounded decline reserve (`$0.50` / `51` legs).

---

## 6. Incident Response Playbook (`G6`)

| Trigger / Alert | Immediate Operator Action |
|---|---|
| **`$3.00/day` Official Judging Soft Alert** | Inspect redacted caller-hash call counts (`<= 5 calls/25 min/day` enforced). If legitimate judge burst, **do not intervene** (soft alert only). If distributed abuse, review Twilio console logs and prepare manual DID pause if reserve approaches `$19.50`. |
| **Active Pool `< $3.00` Remaining** | Verify concurrency automatically clamped to `1` concurrent call and dynamic duration clamping is active. Notify Mike; **do NOT increase caps without explicit owner decision**. |
| **Upstream DID Pause Triggered (`active < $0.50` or `decline < $0.009775`)** | Verify DID voice route is unbound/paused in Twilio Console, confirm `$0.00` post-pause carrier billing in `Usage/Records`, export 4-number settlement ledger, and notify Mike. **Zero automatic cap increase.** |
| **Tier B External Probe Failure (`403`/`200`/`4403` regression)** | Check container health and logs; if host/deploy issue, execute `<= 5 min` rollback per `docs/DEPLOYMENT_AND_ROLLBACK.md` §3. |
| **Container Crash / OOM** | Verify auto-restart (`<= 30 s`), `/data/state.db` `PRAGMA integrity_check`, boot `pending_safety_checks` orphan sweep (`SR-1`), and 6-hash parity on `/health`. |
