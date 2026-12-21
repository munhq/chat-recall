# chat-recall Web App Copy Deck

Exact visitor- and user-facing strings for the post-login web app under `/data/build/desk-work/chat-recall-app-ux/packages/server/client`. Every label follows plainspoken rules: literal over clever, zero internal database jargon, exact parity with server behavior, and consistent naming between `chatrecall.dev` and the app.

## Voice & Terminology Alignment

| Internal / Legacy Term | Use Instead | Reason |
|---|---|---|
| `Conversations` (`search`) | `History` | Distinguishes saved transcripts + notes from live running agents |
| `Sessions` (`sessions`) | `Live sessions` | Users could not tell `Conversations` apart from `Sessions` |
| `Overview` (`home`) | `Home` (or `Overview` with clear subtitle) | Consistent with marketing site; keep `data-testid="nav-home"` unchanged |
| `Minting your device token…` | `Connecting your machine…` | Plain action language; users do not know what "minting" means |
| `Close it with` | `Next step` | Removes internal checklist phrasing |
| `first recall found` | `first search returned results` | Removes product-internal jargon |
| `orphan` (Sidebar project) | `missing folder` | Plain filesystem state |
| `raw-archived` | `saved transcript` | Removes storage-layer jargon |
| `Collector is walking` | `Scanning local folders…` | Plain progress state |
| `Dormant` (plan state) | `Paused` | Accurate without sounding broken or deleted |
| `Something went wrong` | `This view could not load` | Specific, paired with recovery actions |

## 1. Navigation & Chrome (`Sidebar.tsx`, `TopBar.tsx`, `App.tsx`)

### Grouped Left Rail (`Sidebar.tsx`)

- **Group 1 — `Work`**
  - `Home` (`home`, `data-testid="nav-home"`)
  - `History` (`search`, `data-testid="nav-search"`) — tooltip: `Search past chats, plans, and notes`
  - `Projects` (`projects`, `data-testid="nav-projects"`) — tooltip: `Per-repo sessions, code findings, and health`
  - `Tasks` (`tasks`, `data-testid="nav-tasks"`) — tooltip: `Tasks linked to the session that did the work`
- **Group 2 — `Insights & safety`**
  - `Decisions` (`decisions`, `data-testid="nav-decisions"`) — tooltip: `Decisions recorded across your projects`
  - `Security` (`security`, `data-testid="nav-security"`) — tooltip: `Leaked credentials and live-vs-dead status`
  - `Skills & tools` (`toolkit`, `data-testid="nav-toolkit"`) — tooltip: `Add-ons and MCP setup across your machines`
- **Group 3 — `Live & team`**
  - `Live sessions` (`sessions`, `data-testid="nav-sessions"`) — tooltip: `Running agent sessions right now`
  - `Team` (`team`, `data-testid="nav-team"`) — shown whenever `enabledViews.has('team')` is true; tooltip: `Members, shared projects, and invites`
- **Pinned Footer Utility Row**
  - `SyncChip` (`health`, `data-testid="sync-chip"`): accessible label `System health — {status}`
  - Mobile drawer (`<= 768px`): render `PlanChip` (`{plan label}`) and `SyncChip` (`{sync status}`) visibly inside `#cr-sidebar-drawer`

### `Recent` Projects Section (`Sidebar.tsx`)

- Render ONLY on views where `VIEW_FILTERS[view]?.project` is true — OR clicking a row navigates to `Projects` with that project selected (never mutate `projectFilter` silently).
- Missing-folder badge: `missing folder` (replaces `orphan`).

### Top Bar (`TopBar.tsx`) & Skip Link (`App.tsx`)

- **Skip link:** `Skip to main content` (`#cr-main-content`)
- **Brand button `aria-label`:** `Go to Home`
- **Global search input:**
  - `aria-label`: `Search past chats and notes`
  - `placeholder`: `Search chats, decisions, or "exact phrase"`
  - `enterKeyHint`: `search`
- **Refresh button `aria-label`:** `Refresh data`
  - Live region (`role="status"`, `aria-live="polite"`): `Data refreshed` / `Could not refresh. Check your connection and try again.`
- **Utility icons:**
  - Gear icon `aria-label`: `Settings` (self-host only)
  - Shield icon `aria-label`: `Admin console` (operator only)

## 2. Trial & Free-Plan Banner (`TrialBanner.tsx`)

Fixes the critical contradiction between active trial (`lines 133-145`) and lapsed trial (`lines 101-107`). Both states now tell the exact truth: when the trial ends, searches pause, nothing is deleted, and export stays available.

| State | Copy | Primary CTA |
|---|---|---|
| **Email unconfirmed (`status === 'none'`)** | **Confirm your email** — your trial starts and syncing begins once you click the link we sent. Nothing is counting down yet. | *(none)* |
| **Trial ends today (`days <= 0`)** | **Your trial ends today.** When it ends, syncing and search pause. Nothing is deleted, and export stays available. | `Subscribe` |
| **Trial active (`days > 0`)** | **{days} day{s} left** on your trial. When it ends, syncing and search pause. Nothing is deleted, and export stays available. | `Subscribe` |
| **Trial lapsed (`onFree`)** | **Account paused** — your trial ended, so syncing and search are paused. Nothing was deleted and export still works. Subscribe and run `chat-recall sync --full` to catch up. | `Upgrade` |

## 3. Zero-Session Setup & First-Run Checklist (`CommandCenter.tsx`, `FirstRunChecklist.tsx`, `services/first-run.ts`)

### Single Zero-Session Setup Card (`sessions === 0`)

Replace the stacked `FirstRunChecklist` + `ConnectMachine` duplicate with ONE numbered 3-step setup card (hide empty `Signals` and empty `—` metric panels until `sessions > 0`):

- **Heading:** `Connect your first machine`
- **Subhead:** `Run this command on your computer to index past AI chats. Credentials are masked locally before anything is uploaded.`
- **Step 1:** `Run the setup command` → copyable `npx chat-recall init` + `Copy` button (live region: `Copied setup command to clipboard`)
- **Step 2:** `Approve the sign-in in your browser` → `The CLI waits for your approval before reading or uploading transcripts. You can exclude any folder first.`
- **Step 3:** `Wait for your first sessions` → live status pill: `Waiting for first session…` (switches to `{sessions} sessions indexed` once synced)
- **Quiet link under Step 2:** `What leaves my machine?` (links to `/security/` or inline note explaining local redaction + EU Postgres storage)

### Checklist Copy (`FirstRunChecklist.tsx` & `services/first-run.ts`, when `sessions > 0` and `firstRecallAt === null`)

- **Plate title:** `Finish setting up`
- **Caption:** `This checklist disappears once your first search returns results.`
- **Column headers:** `Status` · `Step` · `Now` · `Next step`
- **Chip labels (include icon `✓` / `○` for colour-independent clarity):** `Done` (`✓ Done`) / `Open` (`○ Open`)
- **Row 1 (`machine`):** `Machine connected` · `{devices}` / `No device yet` · `npx chat-recall init` (with inline `Copy` button)
- **Row 2 (`sessions`):** `Sessions synced` · `{sessions} synced` / `No sessions yet` · `chat-recall sync` (with inline `Copy` button)
- **Row 3 (`tools`):** `AI tools connected` · `{tools}` / `No AI tool yet` · `npx chat-recall init` (with inline `Copy` button)
- **Row 4 (`search`):** `First search` · `first search returned results` / `No search yet` · `Run a search below`
- **Example actions (`firstRunSearchExamples`, shown ONLY when `sessions > 0`):**
  - Replace full English sentence questions (which mismatch FTS keyword search) with high-hit actions:
    1. Top project keyword search: `{project}` (searches indexed text for the active project name)
    2. Security check (when leaked findings exist): `Open Security findings`
    3. Direct browse fallback (always works): `Browse latest session`

### Activated `Home` Status Line (`CommandCenter.tsx`, `sessions > 0`)

- **1-line header:** `{sessions} sessions indexed across {tools.length} tool{s} · {attentionCount} thing{s} need attention`
- **Zero-attention variant:** `{sessions} sessions indexed across {tools.length} tool{s} · Nothing urgent right now`
- **Section order:** `Needs attention` (sync alerts, live leaked secrets, critical findings) → `Recommendations` → `Code health` (with legend tooltip explaining score range) → `Last 7 days` → `What's synced`.

## 4. Machine Connection Flow (`ConnectTokenPage.tsx`)

| State | Heading | Body | Primary / Secondary Action |
|---|---|---|---|
| **Working** | `Connecting your machine…` | `Setting up your workspace and creating a one-time device token.` | *(none)* |
| **Error** | `Could not connect this machine` | `{error message}` + `If this is a self-hosted server without sign-in, run chat-recall login {origin} in your terminal instead.` | `Retry` · `Open Home` |
| **Done (waiting for sync)** | `Paste this token in your terminal` | `For {deviceId}. Shown once. Copy it and paste it back into your terminal — sync starts automatically.` | `Copy` (live region: `Copied token to clipboard`; fallback: `Could not copy automatically. Text selected — press Ctrl+C or Cmd+C.`) · `Open Home →` |
| **Done (first data arrived)** | `Connected — {synced} session{s} synced` | `Your machine is syncing in the background.` | `Open Home →` (stop jarring 1.5s auto-redirect, or show cancelable `Going to Home in 5s… [Stay here]`) |

## 5. Error, Empty & Loading States

### `ErrorBoundary.tsx` (`role="alert"`)

- **Heading:** `This view could not load`
- **Body:** `Your synced data is safe. Reload the page or return to Home. If this keeps happening, copy the details below and send them to contact@chatrecall.dev.`
- **Buttons:** `Reload page` (primary) · `Go to Home` (secondary)
- **Collapsible section:** `Technical details` → `<pre>` + `Copy details` button

### `DemoBar.tsx` Clipboard Fallback

- Only show `Copied` when `navigator.clipboard.writeText` resolves.
- Live region (`role="status"`, `aria-live="polite"`): `Copied to clipboard` / `Could not copy. Select the text and press Ctrl+C.`

### Explorer Empty & Loading States (`ProjectsDashboard`, `MemoryExplorer`, `SecurityExplorer`, `Dashboard`)

- **Loading (> 10s recovery):**
  - Default: skeleton rows (`aria-busy="true"`) + `Loading…`
  - After 10s: `Taking longer than expected. Check your connection and try again.` + `Retry` button
- **Empty DB (no sessions synced yet):**
  - `No sessions synced yet` — `Run npx chat-recall init on your computer to index past AI chats. Credentials are masked before upload.` + `Copy command`
- **Filtered zero results (sessions exist, filter/query matched nothing):**
  - `No matches for "{query}"` — `Try a shorter keyword, check spelling, or clear active filters.` + `Clear filters`
- **Security empty (clean state, sessions > 0):**
  - `No leaked credentials found` — `Scanned {sessions} sessions against published key formats. Internal token formats need a custom rule.`
