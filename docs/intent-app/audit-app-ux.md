# chat-recall Post-Login App UX & Heuristic Evaluation

## Anti-Pattern Verdict
Significant Issues — no deceptive dark patterns, but severe cognitive overload, duplicate setup panels, competing labels, and fragmented navigation make a first-time user struggle to understand what the product is, what to do first, and where settings or history live.

## Priority Issues

### Critical (blocks core task completion or onboarding clarity)

**First-run screen renders two competing setup flows on top of each other**
- **What happens:** On cloud accounts with zero synced sessions, `CommandCenter.tsx` (lines 167–178) renders `<FirstRunChecklist />` (a 4-row technical schedule with raw CLI commands) immediately above a second heading (`Connect your first machine`) and `<ConnectMachine compact />`.
- **Why it matters:** A brand-new user is told twice to connect their machine in two different visual formats before seeing a single clear step-by-step path, making setup look fragmented and overwhelming.
- **Breaks:** aesthetic and minimalist design, consistency and standards, and help and documentation.
- **Change:** Merge first-run onboarding into one single guided step-by-step plate (1. Run install command with one-click Copy, 2. Approve in browser, 3. Run your first search) and hide all empty dashboard panels until at least one session arrives.

**Primary navigation flattens 8 unrelated destinations while hiding 5 more across 4 different places**
- **What happens:** `Sidebar.tsx` (lines 43–67) renders `Overview`, `Decisions`, `Conversations`, `Sessions`, `Projects`, `Tasks`, `Skills & tools`, and `Security` as a flat ungrouped list. Meanwhile, `Settings` and `Admin` sit as icon buttons in `TopBar.tsx`, `Account` and `Usage` sit in the topbar avatar/plan menu, `System health` sits in the sidebar footer `SyncChip`, and `Team` is reachable only via `?view=team` deep link.
- **Why it matters:** Users cannot tell which views are for daily recall, which are for team/project management, which are for leaked secrets versus account 2FA, or where to manage their workspace.
- **Breaks:** recognition rather than recall, aesthetic and minimalist design, and consistency and standards.
- **Change:** Group the sidebar into clear task-based sections (`Recall`, `Work`, `Guard & Setup`) with a visible bottom `Workspace` link group (`Account & Billing`, `Settings` / `Team`), and keep `TopBar` focused on search, sync state, and user menu.

### Major (significant friction, high cognitive load)

**Same word names three different things across the app**
- **What happens:** `Overview` is used for the home rail item (`CommandCenter`), the default tab inside `ProjectsDashboard` (`ProjectsDashboard.tsx:135`), and the project lens inside `ProjectWorkspace`. `Security` is used both for the leaked-secret scanner (`SecurityExplorer.tsx`) and for the 2FA/webhook section inside `AccountPage.tsx` (line 110). `Conversations` and `Sessions` sit adjacent in the sidebar even though users treat them as synonyms.
- **Why it matters:** Users hesitate at every click and open the wrong screen when looking for past chats, project health, leaked keys, or 2FA settings.
- **Breaks:** match between system and real world, and consistency and standards.
- **Change:** Give every surface one unique, plainspoken label (e.g., `Home` for the daily starting screen, `Past chats` for transcripts, `Active sessions` for live agent runs, `Leaked secrets` for the scanner, and `Login & alerts` for 2FA/webhooks inside Account).

**Overview dumps up to 6 simultaneous plates with no single next action**
- **What happens:** Once sessions arrive, `CommandCenter.tsx` renders a 5-row `Signals` schedule, `Last 7 days`, `Recommendations`, `Code health`, `What's synced`, `Sync rules` (self-host), and `Security` all at once, plus up to 4 stacked top banners (`DemoBar`, `TrialBanner`, `SecuritySummaryBanner`, `confirmEmailNotice`, `indexHealth` banner in `App.tsx:1089–1167`).
- **Why it matters:** New users cannot identify which single number or panel matters today, and the stacked warning strips push real content far down the viewport.
- **Breaks:** aesthetic and minimalist design, and visibility of system status.
- **Change:** Consolidate banners to at most one priority alert strip above the fold, lead `Home` with a clean `Needs attention` summary + `Recent chats` + `Search prompt`, and collapse secondary telemetry (`What's synced`, `Sync rules`) under progressive disclosure or `Settings`.

**Sidebar disappears completely when opening Account or Settings**
- **What happens:** In `App.tsx` (lines 1175–1215), `view === 'settings'`, `view === 'account'`, and `view === 'admin'` render in a bare `<main className="app-row">` without `<Sidebar />`. Users can exit only via a `Back` button that hardcodes `onClose={() => setView('search')}` rather than returning to where they came from.
- **Why it matters:** Opening billing or sync rules abruptly changes the entire chrome and breaks back-navigation expectations, making users feel dropped into a separate app.
- **Breaks:** user control and freedom, consistency and standards, and visibility of system status.
- **Change:** Keep the persistent left rail visible across `Account`, `Settings`, and `Admin` (or provide a clear breadcrumb and return to the previous view instead of hardcoding `search`).

**First-run checklist uses table jargon and lacks a copy button**
- **What happens:** `FirstRunChecklist.tsx` renders a 4-column `<Schedule>` with headers `Step`, `Now`, `Close it with`, status chips reading raw `done` / `warn`, and a caption saying "This plate leaves after the first search finds something." Users must manually select and copy `<code>` commands with no Copy button.
- **Why it matters:** The onboarding copy sounds like internal drawing specs rather than plain guidance, and missing one-click copy adds friction right at the activation step.
- **Breaks:** match between system and real world, and flexibility and efficiency of use.
- **Change:** Replace table jargon with plain numbered steps ("1. Connect a computer", "2. Wait for history to sync", "3. Try a search"), plain status ticks, and an inline Copy button with live copied feedback on every command.

**Internal engineering jargon leaks into top-level UI controls**
- **What happens:** `ConnectTokenPage.tsx` headlines `"Minting your device token…"`; `MemoryExplorer.tsx` mixes `"Instruction files"` (tab) with `"notes"` (placeholder helper) and `"CLAUDE.md"`; `SecurityExplorer.tsx` exposes raw rule prefixes (`@secretlint/secretlint-rule-`) and detector jargon (`trufflehog`); `TopBar.tsx` search placeholder asks for `"exact phrase" or +keyword` syntax; `ProjectsDashboard` and `CommandCenter` display raw `git:github.com/...` IDs and unexplained `score` integers.
- **Why it matters:** Non-expert users and team leads evaluating the dashboard encounter jargon they cannot act on without reading developer docs.
- **Breaks:** match between system and real world, and help and documentation.
- **Change:** Lead every label, status, and empty state with plain human language and friendly repository names, tucking raw syntax, rule IDs, and detector names into hover tooltips or secondary detail columns.

### Minor (degraded experience, recoverable)

**Connect token page auto-redirects 1.5 seconds after first sync without letting the user verify**
- **What happens:** `ConnectTokenPage.tsx` (line 80) calls `window.location.replace('/')` 1500ms after `s.sessions > baseline`.
- **Why it matters:** A user copying output or confirming which machine just synced is whisked away mid-read with no control over when to proceed.
- **Breaks:** user control and freedom, and visibility of system status.
- **Change:** Show a clear success banner with the synced session count and keep the primary `Open dashboard →` button ready so the user chooses when to leave (or offer an explicit cancelable countdown).

**Projects health score lacks scale or rationale**
- **What happens:** `CommandCenter.tsx` (line 266) and `ProjectsDashboard.tsx` (line 206) show numeric scores (`0–100`) colored green/amber/red with zero legend explaining what lowers a score or how to improve it.
- **Why it matters:** Users see a red `38` next to a repo name and cannot tell whether it means leaked secrets, bugs, missing tests, or stale transcripts.
- **Breaks:** visibility of system status, and help and documentation.
- **Change:** Add a concise tooltip or inline sublabel explaining the score's inputs (e.g., open critical findings and hotspot files) and link straight to the top finding for that repo.

**TopBar crowds 8 right-side elements and silently drops plan/sync status on mobile**
- **What happens:** `TopBar.tsx` packs Plan chip, Sync chip, Refresh, Theme, Admin, Settings, and UserMenu onto the right side; below the mobile breakpoint, Plan and Sync chips disappear completely (`cr-topbar-plan` / `cr-topbar-sync`) without appearing inside the mobile drawer header.
- **Why it matters:** Mobile users lose visibility into their plan state and whether sync is healthy unless they hunt through Account or the drawer footer.
- **Breaks:** consistency and standards, and visibility of system status.
- **Change:** Move `Plan` badge into the UserMenu / drawer footer on small screens and keep `TopBar` actions lean (search, theme, user menu on mobile; plus compact plan chip on desktop).

**Inconsistent back behavior and missing sidebar filter legend**
- **What happens:** `Sidebar.tsx` renders `Source` pills and `Projects` tree only on `search`, `projects`, `decisions`, and `toolkit` (`VIEW_FILTERS`, lines 113–118), with `Recent` projects always visible even on views that ignore project selection (`home`, `tasks`, `security`).
- **Why it matters:** Clicking a `Recent` project row on a screen that doesn't filter by it silently changes selection or switches context unexpectedly.
- **Breaks:** consistency and standards, and error prevention.
- **Change:** Either hide `Recent` projects on views where `VIEW_FILTERS` disables project filtering, or visibly label them as quick links that jump into that project's workspace.

### Cosmetic (polish, not blocking)

**Sidebar footer sync chip truncates long status messages without tooltip**
- **What happens:** `SyncChip` in `Sidebar.tsx` (line 97) truncates status text with `textOverflow: 'ellipsis'` and sets a generic `title="Open system health"`.
- **Why it matters:** When sync fails or reports a specific warning, the user cannot read the full status string without clicking away.
- **Breaks:** visibility of system status.
- **Change:** Include the full untruncated status text inside the chip's accessible label/tooltip.

## Positive Findings
- `VIEW_FILTERS` thoughtfully avoids rendering dead tool/project filter controls on views that ignore them.
- `FirstRunChecklist` cleanly hides itself once the first real search succeeds instead of showing four permanent checkmarks.
- `ConnectTokenPage` correctly compares `s.sessions > baseline` so existing users adding a second machine are not bounced before copying their token.
- `SecurityExplorer` collapses noise-tier findings by default so real leaked keys aren't buried under false positives.
- `AccountPage` provides a scroll-linked section rail (`Profile`, `Security`, `Billing`, `Machines`, `Data`) that keeps Ctrl+F working across the page.
- `Dashboard.tsx` intentionally avoids fabricated dollar savings for non-Anthropic cache reads and shows exact token counts.
