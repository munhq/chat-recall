# App UX decision log

## 2026-12-21 · Collapse zero-session `Overview` into one setup card with copy buttons
- Decided by: strategist default
- Why: Currently `CommandCenter.tsx:157-170` renders both `FirstRunChecklist` (raw `<code>` with no copy button) and `ConnectMachine` stacked together when `sessions === 0`, duplicating instructions.
- Rejected: Keeping both plates on `sessions === 0` or rendering the empty `Signals` table below them.
- Rests on: `CommandCenter.tsx:157-170`, `FirstRunChecklist.tsx:41-55`.

## 2026-12-21 · Group the left rail and rename `Conversations`/`Sessions` to `History`/`Live sessions`
- Decided by: strategist default
- Why: Eight flat items hide hierarchy and place `Conversations` (saved transcripts + notes) next to `Sessions` (live running agent sessions + mail), causing immediate confusion.
- Rejected: Keeping the flat 8-item rail with identical ambiguous labels.
- Rests on: `Sidebar.tsx:41-66`, `App.tsx:59`.

## 2026-12-21 · Show `Team` in the rail when `enabledViews.has('team')`
- Decided by: strategist default
- Why: `enabledViews` already gates `team` on both deployment capability and tenant entitlement (`App.tsx:266`), so showing it only to entitled Team accounts causes zero 402 doors while making seat/member/sharing controls discoverable.
- Rejected: Keeping `Team` accessible only via `?view=team` deep link.
- Rests on: `App.tsx:266`, `Sidebar.tsx:56-59`.

## 2026-12-21 · Fix `Recent` projects appearing on views that ignore `projectFilter`
- Decided by: strategist default
- Why: `VIEW_FILTERS` disables `Projects` on `home`, `tasks`, `security`, and `sessions`, yet `Sidebar.tsx:222-238` renders `Recent` unconditionally — creating dead clicks that silently mutate state without changing the screen.
- Rejected: Leaving `Recent` visible as a silent state mutator on non-filtered views.
- Rests on: `Sidebar.tsx:114-126`, `Sidebar.tsx:222-238`.

## 2026-12-21 · Align first-run search examples with what the search box actually accepts
- Decided by: strategist default
- Why: `firstRunSearchExamples()` generates full English questions (`"What did we decide in <project>?"`), whereas `TopBar.tsx:107` presents FTS keyword syntax (`"exact phrase" or +keyword`). First-run clicks must produce reliable hits.
- Rejected: Shipping sentence-form questions into a keyword-first input without a dedicated answer router.
- Rests on: `services/first-run.ts:88-96`, `TopBar.tsx:107`.

## 2026-12-21 · Do not invent activation baselines, funnel drop-off percentages, or fake demo data
- Decided by: strategist default
- Why: No live telemetry exports exist in this repo; all strategy hypotheses use falsifiable behavioral tests rather than fabricated numbers.
- Rejected: Assigning arbitrary target conversion rates without a measured baseline.
- Rests on: `docs/intent-app/context-app.md`, `docs/intent-app/strategy-activation.md`.
