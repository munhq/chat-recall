## Measurement Framework (GSM Map — Post-Login App)

All events flow through the existing first-party cockpit tracker (`/b/t.js`) and server API events (`POST /api/demo/event`, OAuth device flow, billing webhooks). Zero remote analytics scripts or session-replay SaaS.

Every activation or revenue metric is paired with a counter-metric floor so onboarding nudges cannot turn into dark patterns or noisy popups.

### 1. Signup -> Connected Machine
- **Goal:** New accounts connect their first workstation without getting lost between browser and terminal.
- **Signal:** User views `/app` or `/?view=connect`, copies `npx chat-recall init` (or device token), completes OAuth device approval, and sends first heartbeat.
- **Metric:** `signup_to_device_connected_24h` = `(new accounts with >= 1 active device within 24h) / (new accounts with verified email)`. Source: server DB + `/b/t.js`. Frequency: weekly cohort. Target: `+20%` relative over 2-week baseline.
- **Paired Counter-Metric:** `connect_page_retry_or_error_rate` — token mint errors or clipboard failures on `ConnectTokenPage` must stay **`<= 2.0%`**.

### 2. Connected Machine -> First Synced Session
- **Goal:** Connected devices actually index and upload redacted sessions from at least one AI tool.
- **Signal:** `sessions > 0` and `tools.length >= 1` within 24 hours of device connection.
- **Metric:** `device_to_first_sync_24h` = `(connected accounts with >= 1 synced session within 24h) / (connected accounts)`. Source: server sync state. Frequency: weekly cohort. Target: `>= 85%`.
- **Paired Counter-Metric:** `sync_support_or_health_bounce` — accounts clicking `SyncChip` (`?view=health`) with zero sessions after 1 hour must stay **`<= 10%`**.

### 3. First Useful Search / Activation Moment
- **Goal:** New users experience the core value (`firstRecallAt`) instead of bouncing from an empty or confusing dashboard.
- **Signal:** First search (via web UI `[data-testid="search-input"]` or MCP `recall_search`) that returns `>= 1` result.
- **Metric:** `sync_to_first_useful_search_7d` = `(synced accounts with firstRecallAt !== null within 7 days) / (synced accounts)`. Source: server `firstRecallAt` + `/b/t.js`. Frequency: weekly cohort. Target: `+25%` relative over baseline.
- **Paired Counter-Metric:** `empty_search_rate` = `(first searches returning 0 results) / (total first searches)` must stay **`<= 15%`** (guards against showing example queries before `sessions > 0`).

### 4. Navigation Clarity & Reduced Confusion
- **Goal:** Users find the right view on the first try without pogo-sticking across 15 flat routes.
- **Signal:** Fewer rapid back-and-forth view switches (< 5s dwell) and fewer dead clicks on non-functional sidebar filters.
- **Metric:** `dead_click_rate_app` and `rapid_nav_bounce_rate` = `(sessions switching views >= 3 times within 15s without action) / (total sessions)`. Source: `/b/t.js`. Frequency: weekly. Target: `-30%` relative after grouped navigation + hiding inactive `Recent` filters.
- **Paired Counter-Metric:** `feature_discovery_breadth` — median distinct views visited in first 7 days for active accounts must not drop below baseline minus 1 (ensures grouping does not hide genuinely useful views like `Security` or `Decisions`).

### 5. Trial -> Paid Conversion & Trust
- **Goal:** Activated users convert to Solo or Team with zero surprise over dormancy or data handling.
- **Signal:** Trial account upgrades to paid plan via `PlanPicker` / Stripe checkout during or after the 7-day trial.
- **Metric:** `activated_trial_to_paid_rate` = `(paid accounts) / (trial accounts that achieved firstRecallAt)`. Source: Stripe + server DB. Frequency: monthly cohort. Target: establish baseline, optimize upward only with clean counter-metric.
- **Paired Counter-Metric:** `dormancy_surprise_complaints` — tickets/refunds citing surprise at trial-end search pause must stay **`0`** (verifies `TrialBanner` contradiction fix).

## Funnel Analysis (Post-Login)

| Step | Observable Event | Segment By |
|---|---|---|
| 1. Account Verified | Email confirmed / trial started (`ent.status === 'trialing'`) | First-touch `cr_src`, solo vs team intent |
| 2. Setup Viewed | `FirstRunChecklist` or `ConnectTokenPage` rendered | Device class (desktop vs mobile) |
| 3. Device Connected | `devices.length >= 1` | Self-hosted vs hosted cloud |
| 4. Data Synced | `sessions > 0` | AI tool count (1 vs 2+) |
| 5. First Useful Search | `firstRecallAt !== null` (results >= 1) | Web UI search vs MCP tool call |
| 6. Return Usage (D7) | Search or session read on day 4–10 | Plan (Trial / Solo / Team) |
| 7. Paid Conversion | Stripe subscription active | Monthly vs annual, Solo vs Team |

## A/B Test Plan (Post-Login Onboarding)

Run via server-assigned cohort flag only (strict CSP, zero third-party SDKs). If weekly new verified signups `< 300`, ship the improvements sequentially and compare 14-day pre/post cohorts instead of running underpowered splits.

### Test 1: Checklist with Copy Buttons & Gated Search Examples
- **Hypothesis:** Adding inline `Copy` buttons to `FirstRunChecklist` and gating `"Try a first search"` until `sessions > 0` will increase `sync_to_first_useful_search_7d` and cut `empty_search_rate` because users stop clicking example queries against an empty database.
- **Variants:** A (current `FirstRunChecklist`) vs B (Copy buttons + `sessions > 0` gate + plain-language copy).
- **GSM Chain:** `First Useful Search / Activation Moment`.
- **Sample Size:** Baseline `sync_to_first_useful_search_7d` = 50%, MDE 10% relative (`50% -> 55%`) -> **`~1,560` synced accounts per variant**. (Under lower volume, ship B directly and monitor `empty_search_rate` pre/post.)
- **Duration:** Minimum 14 days (2 full weekly cycles).

## Learning Plan

| Checkpoint | Timing | Chains Read | Trigger / Action |
|---|---|---|---|
| Pre-redesign baseline | 14 days before shipping | All 5 chains | Record baseline conversion between steps 1–7, `empty_search_rate`, and `dead_click_rate_app`. |
| Launch sanity | Day 3 after deploy | `Signup -> Connected`, `Navigation Clarity` | Roll back if `connect_page_retry_or_error_rate > 5%` or uncaught errors spike. |
| First cohort read | Day 14 after deploy | All 5 chains | Compare step-to-step funnel drops, `empty_search_rate`, and D7 return rate. |
| Strategy reopen check | Day 30 after deploy | `First Useful Search`, `Trial -> Paid` | If `device_to_first_sync_24h` improves while `sync_to_first_useful_search_7d` stays flat, investigate search relevance/UI rather than onboarding. |
