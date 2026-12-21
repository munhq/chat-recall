# chat-recall web app: activation and clarity strategy

## Context

Users report that the authenticated `chat-recall` web app is *"super hard for someone to figure things out."* The app exposes 15 `ViewMode` values across an ungrouped 8-item rail, a top bar with icon-only utility buttons, a footer status chip, and three deep-link-only screens (`team`, `memory`, `connect`) [App.tsx:59; Sidebar.tsx:41-66; TopBar.tsx].

## Gap

Five structural causes make the app hard to learn and slow to activate:

1. **Zero-session onboarding duplicates setup and omits Copy controls.** On cloud accounts with `sessions === 0`, `CommandCenter.tsx:157-170` renders both `FirstRunChecklist` (a 4-row table containing `npx chat-recall init` and `chat-recall sync` as raw `<code>` with no copy button) and `ConnectMachine` immediately beneath it. The user sees two setup blocks at once and no clear "Step 1 of 3" flow.
2. **First-run example searches contradict the search engine.** `firstRunSearchExamples()` (`services/first-run.ts:88-96`) offers three full English questions (`"What did we decide in <project>?"`, `"Which session changed <project>?"`, `"Did I paste a key in <project>?"`). `TopBar.tsx:107` configures the search input as keyword/FTS syntax (`use "exact phrase" or +keyword`). Clicking a suggested example searches literal stop-words and punctuation instead of matching real decisions or secret findings.
3. **Eight ungrouped rail items mix daily retrieval with live agent ops and audits.** `Sidebar.tsx:41-66` places `Overview`, `Decisions`, `Conversations`, `Sessions`, `Projects`, `Tasks`, `Skills & tools`, and `Security` in a single flat list with zero section headers. Users cannot tell the difference between `Conversations` (saved transcripts + notes) and `Sessions` (live running agent sessions + mail), nor where `Team` went (hidden from the rail despite being a paid tier).
4. **Dead `Recent` project rows break mental models of navigation.** `VIEW_FILTERS` (`Sidebar.tsx:114-126`) correctly hides `Source` and `Projects` filters on views that ignore them (`home`, `tasks`, `security`, `sessions`), yet the `Recent` projects list (`Sidebar.tsx:222-238`) renders unconditionally across every view. Clicking a recent project on `Overview` or `Security` sets `projectFilter` with no visible change on the active screen.
5. **Post-activation `Overview` dumps 7 panels of equal visual weight.** Once the first session arrives, `CommandCenter.tsx:194-289` renders `FirstRunChecklist`, `Signals`, `Last 7 days`, `Recommendations`, `Code health`, `What's synced`, `Sync rules` (self-host), and `Security` simultaneously — with no orienting line explaining which panel requires action now vs which is passive history.

## View classification (all 15 `ViewMode` values)

Every view belongs to exactly one tier so progressive disclosure matches user intent rather than database tables:

| Tier | ViewMode | Proposed label | Role & placement |
|---|---|---|---|
| **Primary (daily loop)** | `home` | Overview | Action-first home: onboarding until activated, then summary of what needs attention + recent work. |
| **Primary (daily loop)** | `search` | History | Primary retrieval: past transcripts + saved notes/plans/diaries (replaces ambiguous `Conversations`). |
| **Primary (daily loop)** | `projects` | Projects | Per-repo workspace: sessions, code findings, hotspots, health score. |
| **Primary (daily loop)** | `tasks` | Tasks | Work board with session receipts; show assignee filter when team features are enabled. |
| **Secondary (inspect & maintain)** | `decisions` | Decisions | Cross-project decision register + optional knowledge-graph view. |
| **Secondary (inspect & maintain)** | `security` | Security | Leaked credentials, live-vs-dead status, rule dismissals. |
| **Secondary (inspect & maintain)** | `toolkit` | Skills & tools | Cross-tool / cross-machine skill and MCP config coverage. |
| **Secondary (live ops)** | `sessions` | Live sessions | Rename from `Sessions` so users stop confusing it with saved history (`search`). |
| **Team (when entitled)** | `team` | Team | Return to rail under `Workspace` group for team-entitled accounts (member activity, invites, sharing). |
| **Utility / chrome** | `account` | Account & billing | Profile, 2FA, plan/trial, machines, sync rules, export/delete (via `UserMenu` + `PlanChip`). |
| **Utility / chrome** | `health` | System health | Collector/sync diagnostics (via `SyncChip` in rail footer). |
| **Utility / chrome** | `settings` | Settings | Self-hosted collector configuration (gear icon in `TopBar`). |
| **Operator only** | `admin` | Admin | Server operator console (`isOperator === true` only). |
| **Headless / legacy** | `connect` | Connect a machine | Browser handoff for CLI device token minting (`/?view=connect`). |
| **Headless / legacy** | `memory` | *(redirect)* | Legacy bookmark alias that redirects to `search` [App.tsx:157]. |

## Activation moment & funnel stages

1. **Email confirmed -> Workspace exists (`ConfirmEmailScreen` / `SubscribeScreen`):** one clear action (`Confirm code` -> `Create workspace`), stating what happens next (`connect your machine`).
2. **Machine connected (`sessions === 0`):** single focused setup card on `Overview` with copyable `npx chat-recall init`, OAuth consent reassurance, and live polling indicator showing `"Waiting for first session..."` — hiding empty metrics, `Signals`, and duplicate setup plates until real data exists.
3. **First data landed (`sessions > 0`, `firstRecallAt === null`):** compact 1-row next-step banner at top of `Overview` offering three **working** one-click actions matched to the user's real data (keyword search in `History`, open `Security` if `leaked > 0`, open `Projects` if `criticals > 0`).
4. **Activated (`firstRecallAt !== null`):** setup plate leaves permanently. `Overview` surfaces only actionable items first (`Sync alerts`, `Live leaked secrets`, `Critical findings`, `Recommendations`), then passive activity (`Last 7 days`, `What's synced`, `Code health`).
5. **Paid / Team conversion:** `PlanChip` shows honest status (`Trial · 7d`) with a calm path to `Account -> Billing`; when a user connects a second tool or wants to assign a task, contextual inline links explain Team seat sharing (`$15/user/mo` annual) without blocking popups.

## Conversion & clarity hypotheses (falsifiable tests)

### H1 — Single zero-state onboarding card raises machine-connection completion
- **Risk:** Showing both `FirstRunChecklist` (without copy buttons) and `ConnectMachine` at `sessions === 0` splits attention and makes setup look complex.
- **Change:** Collapse `sessions === 0` into one numbered 3-step view (`1. Run npx chat-recall init [Copy]` -> `2. Approve in browser` -> `3. Sessions appear here automatically`), hiding the empty `Signals` table and duplicate `FirstRunChecklist` table.
- **Wrong if:** The share of new workspaces reaching `devices.length > 0` and `sessions > 0` within 24 hours does not improve over baseline.

### H2 — Working first-search examples cut time-to-first-recall
- **Risk:** Sentence-form example queries in `firstRunSearchExamples()` return noisy or zero hits under FTS search.
- **Change:** Replace sentence questions with high-hit actions: top project keyword search, `"Open Security"` (when findings exist), or `"Browse latest session"` (always works when `sessions > 0`).
- **Wrong if:** Users clicking a first-run prompt still abandon `History` without opening a session or memory item.

### H3 — Grouped navigation + renaming `Sessions` to `Live sessions` cuts mis-navigation
- **Risk:** Flat 8-item rail with ambiguous labels (`Conversations` vs `Sessions`) causes users to bounce between views looking for past transcripts.
- **Change:** Group the rail into **Work** (`Overview`, `History`, `Projects`, `Tasks`), **Insights & safety** (`Decisions`, `Security`, `Skills & tools`), and **Live & team** (`Live sessions`, `Team` when entitled); scope `Recent` projects strictly to views where `filters.project` is active (or make clicking a recent project navigate to `projects`).
- **Wrong if:** Navigation back-and-forth between `History` and `Live sessions` stays unchanged, or users still report confusion finding past chats vs running sessions.

### H4 — Action-first `Overview` lowers perceived clutter for activated users
- **Risk:** Seven equal-weight plates make `Overview` feel like a dense database dump.
- **Change:** Add a concise 1-line status header (`"X sessions indexed across Y tools · Z things need attention"`) and order plates by urgency (Alerts/Secrets -> Recommendations -> Code health -> Last 7 days -> Coverage).
- **Wrong if:** Activated users bypass `Overview` immediately at the same rate or spend longer reaching `Security`/`Projects`/`History`.

### H5 — Returning `Team` to the rail when entitled increases team feature usage
- **Risk:** Hiding `Team` from the rail makes seat management, sharing, and member activity invisible to paying Team leads.
- **Change:** Show `Team` in the rail under `Live & team` whenever `enabledViews.has('team')` is true (keeping it hidden on Solo/Free so non-team accounts never see a 402 door).
- **Wrong if:** Team-entitled accounts click `Team` less than once per week or confuse it with `Tasks`.

## Constraints & open questions

Inherited from `context-app.md`. Open questions:
- Should clicking a `Recent` project row while on `Overview`, `Security`, or `Live sessions` switch the active view to `Projects` (instead of hiding the `Recent` section)?
- Should `Account -> Billing` remain the only place to manage Team seats, or should `Team` link directly to seat controls?
- What baseline analytics events exist server-side for `ConfirmEmailScreen` -> `device_minted` -> `first_session_synced` -> `first_recall_at`?
