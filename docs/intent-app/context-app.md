# chat-recall web app UX clarity

## Users

Three user states arrive inside the authenticated web app (`/app`, served from `/data/build/desk-work/chat-recall-app-ux/packages/server/client`) [App.tsx]:

- **Brand-new signup (0 synced sessions, 0 devices):** just completed email OTP verification (`ConfirmEmailScreen`) and workspace creation (`SubscribeScreen`) [AccountPage.tsx]. Needs one unmistakable step to connect a machine and see proof that transcripts arrived. Does not yet know what `Decisions`, `Sessions`, `Skills & tools`, or `Hotspot files` mean.
- **Activated solo developer (1+ machines, 1–500+ sessions):** uses the app intermittently to find a past decision, recover a session after compaction, check whether a pasted API key is live, or review ranked code findings. Primary daily interaction still happens over MCP inside the coding assistant; the web app is the audit, browse, and management console.
- **Team lead / operator (2–10 seats or self-hosted admin):** checks member activity, assigns tasks with session receipts, manages shared project access, rotates revoked device tokens, and evaluates whether to upgrade from trial to Solo/Team or add seats.

## Product

The authenticated SPA exposes **15 `ViewMode` values** split across four unrelated chrome locations [App.tsx:59; Sidebar.tsx; TopBar.tsx]:

| Surface | Views | Gating |
|---|---|---|
| **Left rail (`Sidebar.tsx`)** | `home` (Overview), `decisions` (Decisions), `search` (Conversations), `sessions` (Sessions), `projects` (Projects), `tasks` (Tasks), `toolkit` (Skills & tools), `security` (Security) | Capability + tenant feature flags |
| **Top bar (`TopBar.tsx`)** | `account` (via `PlanChip` / `UserMenu`), `settings` (gear icon), `admin` (shield icon) | `settings` self-host only; `admin` operator only |
| **Rail footer (`SyncChip`)** | `health` (System health) | Always enabled, unlabeled as a nav item |
| **Deep-link / legacy / headless** | `memory` (redirects to `search`), `team` (removed from rail), `connect` (installer token minting) | `?view=` URL param |

Deployment modes share one shell: **hosted EU cloud** (billing/trial/Stripe enabled, `settings` off, `AccountPage` owns sync rules and devices) and **self-hosted** (single-user free with no billing, `settings` on, `SyncRules` rendered on `Overview`) [App.tsx:207-269; CommandCenter.tsx:271-275].

## Constraints

- **No site/marketing rewrite here:** scope is the post-login React client under `/data/build/desk-work/chat-recall-app-ux/packages/server/client`.
- **Shared token contract:** colours (`--cr-brand-500`, `--cr-ink-*`, `--cr-fg-*`, `--cr-err/ok/warn/info-500`, `--cr-tool-*`), zero border radius, and typography (`Archivo`, `Hanken Grotesk`, `Martian Mono`, `JetBrains Mono`) ship in both dark and light themes [src/index.css; DESIGN.md].
- **Server-enforced capabilities and entitlements:** the UI must never expose a door that 402s or 403s (`admin`, `team`, `toolkit`, `tasks`, `insights`) [App.tsx:215-269].
- **Canonical deep links:** existing `?view=` and `?session=` URLs and `data-testid` attributes (`nav-<id>`, `sync-chip`, `plan-chip`, `search-input`, `open-mobile-menu`, `first-run-checklist`) are wired to e2e tests and must keep working or redirect cleanly [App.tsx:144; Sidebar.tsx:157; FirstRunChecklist.tsx:33].
- **Honest evidence ceiling:** no fabricated activity, placeholder charts, or invented session counts; empty states must tell the user what exists and the exact next command.
- **Accessibility & mobile:** WCAG 2.2 AA contrast (4.5:1 body text in both themes), 44px touch targets on coarse pointers, keyboard navigation, and usable 390px layout (where `PlanChip` and `SyncStatusChip` are currently hidden to avoid overflowing the avatar) [TopBar.tsx:128-131].

## Ethical stance

- **No dark-pattern onboarding or upgrade pressure:** never open a full-screen pricing wall on day one while a trial is active; never describe a dormant account as "broken" or "deleted" [AccountPage.tsx:287-292; AccountPage.tsx:321-326].
- **No silent data surprises:** clearly state what leaves the machine (credentials redacted locally; ordinary conversation text uploaded) during machine connection before asking the user to run `npx chat-recall init` [ConnectTokenPage.tsx].
- **No dead controls:** never render a clickable filter, project row, or nav item that produces no visible effect on the current view [Sidebar.tsx:114-126; Sidebar.tsx:222-238].
- **No jargon wall:** replace internal database/system labels (`Dormant`, `raw-archived`, `hotspot`, `orphan`, `kg_triples`) with plain descriptions or contextual one-line explanations on first encounter.

## Success

A new user signing into `chat-recall` for the first time can, without reading external documentation:

1. Tell within five seconds what step they are on (`Connect a machine` -> `Wait for sessions` -> `Run first search` -> `Explore`).
2. Understand what each navigation group is for without guessing the difference between `Conversations` and `Sessions` or wondering where `Team` and `System health` went.
3. Run a working first search from the suggested examples and see a real result (not a mismatched keyword query).
4. Manage devices, sync rules, team access, and billing from predictable locations with zero duplicate panels.

## Open questions

- Should `Team` (`?view=team`) return as a visible sidebar item for multi-seat/team-entitled accounts, or live exclusively as a tab inside `Account` / `Tasks`?
- Should `firstRunSearchExamples()` switch to short keyword queries that work reliably with Postgres FTS, or route clicked questions to an answer/RAG endpoint?
- Should the 5-row `Signals` table on `Overview` remain a flat schedule, or collapse into a compact 1-line summary when `sessions === 0`?
- Are new `data-testid` names allowed if `Sidebar` splits `NAV_ITEMS` into labeled groups, while keeping every existing `nav-<id>` unchanged?
