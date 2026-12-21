# chat-recall Web App — Clarity, Onboarding & A11y Handoff

Ties together strategy, UX/IA/wireframes, resilience/accessibility/mobile/localization, and activation measurement for `/data/build/desk-work/chat-recall-app-ux/packages/server/client`.

## Contents

| Artifact | Path | What it holds |
|---|---|---|
| App context | [context-app.md](./context-app.md) | Core user goals, activation moment, view priority (strategist) |
| Activation strategy | [strategy-activation.md](./strategy-activation.md) | Activation levers & hypotheses (strategist) |
| Decision log | [decisions.md](./decisions.md) | Decisions & ethical check (strategist) |
| UX audit | [audit-app-ux.md](./audit-app-ux.md) | Ranked UX defects across the 15 views (ux-architect) |
| IA & navigation | [ia-app-nav.md](./ia-app-nav.md) | Grouped nav, primary vs secondary vs admin views (ux-architect) |
| First-run journey | [journey-first-run.md](./journey-first-run.md) | Signup -> connect -> first sync -> first search -> paid (ux-architect) |
| App wireframes | [wireframe-app.md](./wireframe-app.md) | Layout anatomy for key screens (ux-architect) |
| A11y & resilience | [audit-app-a11y-resilience.md](./audit-app-a11y-resilience.md) | WCAG 2.2 AA, live regions, keyboard map, empty/error states, mobile, plain-language copy (seo-auditor) |
| Activation metrics | [measurement-activation.md](./measurement-activation.md) | First-party GSM activation metrics, counter-metrics, funnel (seo-auditor) |

## How the Pieces Fit

| Component / File | Primary Changes | Owner |
|---|---|---|
| `components/TrialBanner.tsx` | Fix contradiction: active trial copy (`lines 133-145`) must match lapsed copy (`searches pause`, `nothing deleted`, `export stays available`). | `copywriter` + `site-builder` |
| `components/FirstRunChecklist.tsx` + `services/first-run.ts` | Gate `"Try a first search"` buttons behind `sessions > 0`; add inline `Copy` button + live region per open command; standardize Row 3 command to `npx chat-recall init`; replace `"Close it with"` / `"first recall found"` jargon; add `✓`/`○` markers alongside chip text. | `copywriter` + `site-builder` |
| `components/Sidebar.tsx` | Convert clickable `<div onClick>` project/tree/recent rows to `<button type="button">` (keep chevron as sibling `<button>`); change tool pills `aria-current` -> `aria-pressed`; gate `Recent` by `filters.project` (or navigate on click); group nav per `ia-app-nav.md`; show mobile plan + sync status block inside drawer (`<= 768px`); replace `"orphan"` with `"missing folder"`. | `site-builder` + `copywriter` |
| `components/TopBar.tsx` | Convert `.cr-topbar-brand` `<div>` -> `<button type="button">`; add `aria-label` + `enterKeyHint="search"` on global search input; await actual refresh promise instead of fixed `900ms` timeout; replace `"raw-archived"` / `"Collector is walking"` jargon; add live region for refresh complete. | `site-builder` + `copywriter` |
| `App.tsx` | Add `.cr-skip` skip-to-content link targeting `#cr-main-content`; move `<Sidebar>` (`<aside>`) outside `<main>` as a sibling in `.app-row`. | `site-builder` |
| `components/ConnectTokenPage.tsx` | Wrap `navigator.clipboard.writeText` in `try/catch` with auto-select fallback; add `Retry` button on `state === 'error'`; add polite `aria-live` status region; make auto-redirect cancelable or manual-click. | `site-builder` |
| `components/ErrorBoundary.tsx` | Add `role="alert"`, plain-language heading, `Reload page`, `Go to Overview`, and collapsible technical details with `Copy details`. | `site-builder` + `copywriter` |
| `components/DemoBar.tsx` | Only set `copied = true` when `writeText` resolves; add `.cr-sr-only` polite live region. | `site-builder` |
| `Dashboard.tsx` / `ProjectsDashboard.tsx` / `MemoryExplorer.tsx` / `SecurityExplorer.tsx` | Replace bare `"Loading…"` with skeleton + `10s` timeout recovery; split empty DB state (`run npx chat-recall init`) from filtered zero-results state (`Clear filter`). | `site-builder` + `copywriter` |

## Prioritized Implementation Checklist

### P0 — Critical Bugs, Trust & Keyboard Access
1. **Fix `TrialBanner.tsx` contradiction** so active trials never promise post-trial search access when the server pauses searches.
2. **Gate `FirstRunChecklist` search examples behind `sessions > 0`** and add inline `Copy` buttons (stops new users from clicking example queries against an empty DB).
3. **Convert `Sidebar.tsx` project/tree/recent rows to `<button>`** (fixes WCAG 2.1.1 keyboard trap blocking all project selection).
4. **Harden `ConnectTokenPage.tsx`** (`try/catch` clipboard, `Retry` on error, cancelable redirect, `aria-live` status).

### P1 — Clarity, Mobile & Screen Reader Parity
5. **Group navigation** per `ia-app-nav.md` and stop rendering dead `Recent` rows on views without `projectFilter`.
6. **Add `.cr-skip` link and move `<Sidebar>` outside `<main>`** in `App.tsx`.
7. **Surface `PlanChip` + `SyncStatusChip` inside `#cr-sidebar-drawer` on `<= 768px`**, and add `enterKeyHint="search"` + `aria-label` on search input.
8. **Convert `TopBar.tsx` brand `<div>` to `<button>`** and fix `Sidebar` tool pills (`aria-current` -> `aria-pressed`).
9. **Add `aria-live` polite status regions** across Copy, Token, Refresh, and `role="alert"` on `ErrorBoundary`.
10. **Replace jargon** (`"Close it with"`, `"first recall found"`, `"orphan"`, `"raw-archived"`, `"Collector is walking"`, `"Something went wrong"`).

### P2 — Polish & Loading/Empty States
11. **Split empty DB vs filtered empty states** in `ProjectsDashboard.tsx` and explorers; add skeleton + `10s` retry timeout on `Dashboard`, `MemoryExplorer`, and `SecurityExplorer`.
12. **Fix `DemoBar.tsx` clipboard catch** and `TopBar.tsx` refresh promise resolution.
13. **Verification gates:** run `vitest` (client unit tests including `first-run.test.ts`, `sync-label.test.ts`, `stacked-schedule.test.ts`), `tsc --noEmit`, `vite build`, and keyboard + `390px` mobile Playwright check.

## Left to the Builder

- Visual styling of the grouped sidebar section headings and skeleton loaders using existing `--cr-*` tokens.
- Whether `ConnectTokenPage` uses a cancelable 5s countdown or strictly manual `"Open your dashboard →"` button.

## Open Questions

- Should `?view=sessions` (`Live sessions`) stay as its own sidebar entry or become a tab inside `Conversations`? (`audit-app-a11y-resilience.md` / `ia-app-nav.md`)
