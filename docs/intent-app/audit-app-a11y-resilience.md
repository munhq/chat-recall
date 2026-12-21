## Accessibility Audit — Per WCAG 2.2 Principle

Measured against `/data/build/desk-work/chat-recall-app-ux/packages/server/client/src/`.

### Perceivable

- **High — `TrialBanner.tsx` contradicts itself between active trial and expired trial states.** Active trial copy (`TrialBanner.tsx:133-145`) states *"Everything already synced stays fully searchable"*, while the expired trial state (`TrialBanner.tsx:101-107`) states *"Recall is off — your trial has ended, so searches are refused and new sessions stop arriving."* Criterion: 3.3.4 / honest state disclosure.
  - **Change:** Update lines 133–145 to match server behavior: `"When your trial ends, searches pause and new sessions stop syncing. Nothing is deleted, and export stays available."`
  - **Test:** Inspect active-trial and lapsed-trial renders in Storybook or unit test; both state that searches pause and export remains available.

- **High — Mobile (`<= 768px`) hides `PlanChip` and `SyncStatusChip` completely.** `index.css:1133-1134` sets `.cr-topbar-plan, .cr-topbar-sync { display: none !important; }` with no replacement inside the drawer or Overview header. Criterion: 1.4.10 Reflow (equivalent info across viewports).
  - **Change:** Render a compact plan + sync status row at the top of the mobile sidebar drawer (`#cr-sidebar-drawer`) beneath the primary nav when `max-width: 768px`.
  - **Test:** At `390×844`, open the menu drawer; plan state (`Trial · Xd` / `Solo` / `Team` / `Free`) and sync status dot + label are visible.

- **Medium — Color/text-only state chips in `FirstRunChecklist.tsx`.** `Chip` renders bare `"done"` / `"open"` words (`FirstRunChecklist.tsx:48`). Adding a check icon or `✓` prefix for `"done"` and `○` for `"open"` makes completion scannable without relying on hue. Criterion: 1.4.1 Use of Color.
  - **Change:** Render `✓ Done` for completed steps and `○ Pending` for open steps.
  - **Test:** Greyscale screenshot of `#first-run-checklist` distinguishes completed vs open steps immediately.

- **Keep — High-contrast brand and ink tokens.** `--cr-fg-1`/`--cr-ink-0` tokens and `prefers-reduced-motion: reduce` blocks (`index.css:714`, `1082`) are present.
- **Keep — Coarse-pointer touch targets.** `@media (pointer: coarse)` (`index.css:1330-1331`) raises `.cr-sidebar-row`, buttons, and links; `TreeRow` chevron uses a `44×44` hit target (`Sidebar.tsx:388-391`).

### Operable

- **Critical — Sidebar project tree rows and `Recent` rows are non-focusable `<div onClick>` elements.** `SidebarRowItem` (`Sidebar.tsx:419-424`), `ProjectRow` (`Sidebar.tsx:314-319`), and `TreeRow` folder rows (`Sidebar.tsx:368-373`) render `<div onClick>` with no `role="button"`, `tabIndex={0}`, or `onKeyDown` (`Enter`/`Space`). Keyboard-only and screen-reader users cannot select any project or workspace filter. Criterion: 2.1.1 Keyboard & 4.1.2 Name, Role, Value.
  - **Change:** Convert `SidebarRowItem`, `ProjectRow`, and `TreeRow` label trigger to native `<button type="button">` (keeping the folder chevron `<button>` as a sibling, not nested inside another interactive element).
  - **Test:** Tab from Overview through `Projects` tree using keyboard alone; `Enter` selects a project and updates `aria-current="true"`.

- **High — TopBar brand home link is a `<div onClick>`.** `TopBar.tsx:86-97` wraps the logo and `"Chat Recall"` in a clickable `<div>` with no `role`, `tabIndex`, or keyboard handler. Criterion: 2.1.1 Keyboard.
  - **Change:** Change `.cr-topbar-brand` to `<button type="button">` with `aria-label="Chat Recall — back to Overview"`.
  - **Test:** Focus reaches the brand button on Tab; pressing `Enter` navigates to `home`.

- **High — Missing skip-to-content link and `<aside>` placed inside `<main>`.** `App.tsx:1185, 1190, 1222, 1227` places `<Sidebar>` (`<aside>`) inside `<main className="app-row">`, and there is no skip link before `<TopBar>` to jump past the header + sidebar. Criterion: 2.4.1 Bypass Blocks & 1.3.1 Info and Relationships.
  - **Change:** Add `<a className="cr-skip" href="#cr-main-content">Skip to main content</a>` as the first focusable element in `App.tsx`, move `<Sidebar>` outside `<main>` as a sibling in `<div className="app-row">`, and assign `id="cr-main-content"` to `<main>`.
  - **Test:** Press Tab once after load; skip link appears visibly at top-left, pressing Enter focuses `#cr-main-content`. VoiceOver/NVDA landmarks list `<aside>` outside `<main>`.

- **Medium — `Recent` project shortcuts appear on views that ignore `projectFilter`.** `Sidebar.tsx:225-240` renders `Recent` unconditionally even when `VIEW_FILTERS[view]?.project` is falsy (`home`, `tasks`, `security`, `health`), creating dead clicks that silently do nothing. Criterion: 2.4.6 / predictable controls.
  - **Change:** Gate `Recent` behind `filters.project` (or wire clicking a `Recent` row to navigate to `projects` / `search` with that project selected).
  - **Test:** On `Overview`, either `Recent` is hidden or clicking a project switches to that project's view.

- **Keep — Mobile drawer trigger ARIA.** `TopBar.tsx:73-83` declares `aria-label`, `aria-expanded={mobileSidebarOpen}`, and `aria-controls="cr-sidebar-drawer"`.
- **Keep — Visually hidden `<h1>` per view.** `App.tsx:1062, 1186, 1223, 1230` ensures every route has a programmatic `<h1>` (verify no view renders a second visible `<h1>`).

### Understandable

- **Medium — Global search input lacks a programmatic label.** `TopBar.tsx:112-123` provides `placeholder` and hover `title`, both insufficient for screen readers and mobile users. Criterion: 3.3.2 Labels or Instructions.
  - **Change:** Add `aria-label="Search conversations, decisions, and code findings"` on the search `<Input>`.
  - **Test:** VoiceOver/NVDA announces the full label when focusing `[data-testid="search-input"]`.

- **Medium — Tool filter pills use `aria-current="true"` instead of `aria-pressed={active}`.** `Sidebar.tsx:189` marks filter toggles as current page/step (`aria-current`) rather than pressed toggle buttons (`aria-pressed`). Criterion: 4.1.2.
  - **Change:** Replace `aria-current={active ? 'true' : undefined}` with `aria-pressed={active}` on `.cr-tool-pill`.
  - **Test:** Screen reader announces `"Claude Code, toggle button, pressed"` when active.

- **Medium — Theme toggle lacks `aria-pressed` state.** `TopBar.tsx:154-160` swaps icon and label without exposing toggle state; also add `aria-pressed={theme === 'light'}` if keeping a static label, or keep descriptive `aria-label` (`Switch to light theme` / `Switch to dark theme`).

### Robust

- **High — Only 2 of ~45 components expose `aria-live` status regions.** Across `src/components/`, only `LicenceDelivery.tsx` and `PlanPicker.tsx` use `aria-live`. Copy actions, token minting, search refreshes, and error boundaries provide no polite/assertive announcements. Criterion: 4.1.3 Status Messages.
  - **Change:** Implement the live regions defined in the table below.
  - **Test:** Trigger Copy in `ConnectTokenPage`, `DemoBar`, and `FirstRunChecklist`, and trigger `ErrorBoundary`; screen reader speaks each message without losing focus.

## Screen Reader Flow Documentation

| Event / Component | Live Region | Politeness | Exact Announced String |
|---|---|---|---|
| `ConnectTokenPage.tsx` token minted | `<div role="status" aria-live="polite">` | `polite` | `"Device token ready for <deviceId>. Copy and paste it into your terminal."` |
| `ConnectTokenPage.tsx` copy success | same region | `polite` | `"Device token copied to clipboard"` |
| `ConnectTokenPage.tsx` copy failure | same region | `polite` | `"Copy failed. Select the token and press Ctrl+C."` |
| `ConnectTokenPage.tsx` first sync arrived | same region | `polite` | `"First data arrived: <n> sessions synced."` |
| `DemoBar.tsx` copy success / failure | `<span class="cr-sr-only" role="status" aria-live="polite">` | `polite` | `"Install command copied to clipboard"` / `"Copy failed. Select the command and press Ctrl+C."` |
| `FirstRunChecklist.tsx` copy button | `<span class="cr-sr-only" role="status" aria-live="polite">` | `polite` | `"Command copied to clipboard"` |
| `ErrorBoundary.tsx` crash fallback | wrapper `role="alert"` | `assertive` | `"Something went wrong while rendering this view."` + recovery actions |
| `TopBar.tsx` refresh complete | `<span class="cr-sr-only" role="status" aria-live="polite">` | `polite` | `"Data refreshed"` |

## Keyboard Navigation Map

| Element | Tab Stop | Keys | Focus Behavior |
|---|---|---|---|
| Skip link (`.cr-skip`) | 1st stop | `Enter` | Moves focus to `#cr-main-content` |
| Brand button (`.cr-topbar-brand`) | After mobile menu | `Enter` / `Space` | Switches view to `home` |
| Search input (`[data-testid="search-input"]`) | After brand | `Cmd/Ctrl+K` global shortcut, `Enter` | Submits search |
| Sidebar nav (`<nav aria-label="Primary">`) | Sequential buttons | `Enter` / `Space` | Navigates to view, closes mobile drawer on `<= 768px` |
| Sidebar project rows | Sequential `<button>`s | `Enter` / `Space` | Filters current view by project |
| Sidebar folder chevron | Sibling `<button>` before folder name | `Enter` / `Space` | Toggles `aria-expanded`, does not navigate |

## State Inventory (Fortify)

| Screen / Component | Missing / Broken State | What the User Sees | What They Can Do | Recovery / Timing | Severity |
|---|---|---|---|---|---|
| `ConnectTokenPage.tsx` | Clipboard blocked (insecure HTTP / self-hosted) | Unhandled promise rejection; button never recovers or misleads | Manually select token and press `Ctrl+C` | Wrap `clipboard.writeText` in `try/catch`; auto-select `<pre>` text; show `"Copy failed — press Ctrl+C"` | Critical |
| `ConnectTokenPage.tsx` | Token mint error (`state === 'error'`) | Error string + self-host hint, **no retry button** | Reload whole browser tab | Add `Retry` button re-invoking the mint flow without page reload | Major |
| `ConnectTokenPage.tsx` | First sync arrives (`synced > 0`) | Hard `window.location.replace('/')` after `1500ms` | No way to pause or copy token again | Keep `"Open dashboard →"` primary CTA and cancelable 5s countdown or let user click directly | Major |
| `FirstRunChecklist.tsx` | Empty DB (`sessions === 0`) | Shows `"Try a first search"` example queries (`"What did we decide in this project?"`) that return 0 results | User clicks example -> sees empty results -> thinks app is broken | Gate example query buttons behind `sessions > 0`; while `sessions === 0`, show Copy button for `npx chat-recall init` / `chat-recall sync` | Critical |
| `FirstRunChecklist.tsx` | Missing Copy buttons | Commands `npx chat-recall init` and `chat-recall sync` are plain `<code>` text | Manually drag-select text | Add inline `Copy` button per open command row; standardize Row 3 command to `npx chat-recall init` | Major |
| `FirstRunChecklist.tsx` | `onSearch` prop absent | Buttons render `disabled` with no explanation | Stuck | Hide example buttons if `onSearch` is undefined, or show helper text | Minor |
| `ErrorBoundary.tsx` | Uncaught render error | Raw JS `error.message` + single `Try Again` button | Retry same broken state | Show plain-language message, `Reload page`, `Go to Overview`, and collapsible technical details with `Copy details` | Major |
| `DemoBar.tsx` | Clipboard failure | Shows `"Copied"` even if `clipboard.writeText` rejected (`DemoBar.tsx:31-37`) | User pastes stale clipboard | Only set `copied = true` when `writeText` succeeds; otherwise show `"Press Ctrl+C"` | Minor |
| `TopBar.tsx` | Refresh button clicked | Fixed `900ms` spin (`TopBar.tsx:41`) disconnected from actual fetch | Unclear if data actually updated | Clear `refreshing` when `onRefresh` promise settles (with 300ms minimum spin) | Minor |
| `Dashboard.tsx` / `MemoryExplorer.tsx` / `SecurityExplorer.tsx` | Bare `"Loading…"` text | Unstructured text flash with no skeleton or timeout recovery | Wait indefinitely if API hangs | Replace with layout-matched skeleton + timeout message after `10s` with `Retry` button | Major |
| `ProjectsDashboard.tsx` | Empty repositories (`No matching repositories found.`) | Same generic string for zero synced repos vs active search filter returning 0 | Unclear whether to sync or clear filter | Split: zero repos -> `"No projects synced yet — run npx chat-recall init"`; active filter -> `"No projects match '<query>'"` + `Clear filter` button | Major |

## Platform Adaptation Specs (Transpose — Mobile `<= 768px`)

- **Top bar priority (`390px`):** Keep `[Menu]` `[Search]` `[Refresh]` `[UserMenu]`. Move `PlanChip` and `SyncStatusChip` into the top of `#cr-sidebar-drawer` (do not drop them silently).
- **Connect token flow on phones:** Keep `<pre>` horizontally scrollable (`overscrollBehaviorX: 'contain'`, already present) and add an inline reminder: `"Run chat-recall init on your computer, then paste this token there."`
- **Search bar:** `index.css:1122` hides `.cr-topbar-search-btn` on mobile — ensure `input` has `enterKeyHint="search"` so the mobile keyboard displays a Search key.

## Plain-Language & Localization Audit (Localize)

Replace internal or ambiguous labels inside the app UI:

| Current Label | Location | Problem | Plain-Language Replacement |
|---|---|---|---|
| `"Close it with"` | `FirstRunChecklist.tsx:42` | Idiomatic/awkward | `"Next step"` |
| `"first recall found"` | `services/first-run.ts:74` | Internal term (`recall`) | `"first search returned results"` |
| `"orphan"` | `Sidebar.tsx:327` | Hover-only explanation | `"missing folder"` (keep `title` explaining folder moved/deleted) |
| `"raw-archived"` | `TopBar.tsx:222` | Jargon | `"archived transcripts"` |
| `"Collector is walking N sessions"` | `TopBar.tsx:221` | Engineer-speak (`walking`) | `"Syncing N sessions — X checked"` |
| `"Something went wrong"` | `ErrorBoundary.tsx:21` | Generic error anti-pattern | `"This view could not load"` + recovery buttons |
| `Sidebar` nav names | `Sidebar.tsx:44-67` | Unclear separation of `Conversations` vs `Sessions` vs `Memory` | Group with subtle section labels (coordinated with `ia-app-nav.md`): **Daily** (`Overview`, `Conversations`, `Live sessions`, `Projects`), **Insights** (`Decisions`, `Tasks`, `Skills & tools`, `Security`) |

## Open Questions

- Should `ConnectTokenPage.tsx` cancel its auto-redirect to `/` entirely and require clicking `"Open your dashboard →"`, or keep a cancelable 5-second countdown?
- Should `Live sessions` (`?view=sessions`) be renamed or folded into `Conversations` as a tab to eliminate the biggest confusion point? (Align with `ia-app-nav.md`.)
