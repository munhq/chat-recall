# chat-recall Post-Login App Wireframe Anatomy

Matches the app's drawing-system direction from `DESIGN.md` (whiteprint light / cyanotype dark, zero border radius, line-weight separation via `1.5px` / `1px` / hairline rules, no shadows, no decorative bars on box edges). Every screen prioritizes **one clear job, plainspoken labels, and progressive disclosure**.

---

## 1. Persistent App Shell (Desktop ≥1000px & Mobile <1000px)

```
┌──────────────────────────────────────────────────────────────────────────┐
│ [≡] [■ chat-recall]    [ 🔍 Search past chats…        ⌘K ]  [Solo] [☀] [◉]│
├──────────────────┬───────────────────────────────────────────────────────┤
│ RECALL           │  [ Single priority alert banner — max 1 at a time ]   │
│  ● Home          │                                                       │
│    Past chats    │  Main content pane (scrolls independently)            │
│    Decisions     │  - Persistent sidebar stays mounted on Account,       │
│                  │    Settings, and Admin so users never lose context    │
│ WORK             │                                                       │
│    Projects      │                                                       │
│    Tasks         │                                                       │
│    Active runs   │                                                       │
│                  │                                                       │
│ PROTECT & SETUP  │                                                       │
│    Leaked keys   │                                                       │
│    Skills & tools│                                                       │
│ ──────────────── │                                                       │
│ [Contextual]     │                                                       │
│  Source pills    │  (Only on Past chats, Projects, Decisions, Skills)    │
│  Project tree    │                                                       │
│ ──────────────── │                                                       │
│ ● Synced 2m ago  │  (SyncChip — full text tooltip, opens System health)  │
│   Account        │  (or Settings on self-host; + Admin for operators)    │
└──────────────────┴───────────────────────────────────────────────────────┘
```

- **Banner cap:** Never stack 4 warning strips. Priority order: `1. Confirm email` → `2. No active device / stale sync` → `3. Leaked critical secret` → `4. Trial reminder`. Lower-priority items wait in the sidebar or `Home` card.
- **Mobile (`<1000px`):** Top bar keeps `[≡ Menu]`, logo, search trigger/input, and avatar. Slide-over drawer contains the **full** 3 groups + `Plan` badge + `Sync status` chip + `Account`/`Settings`.

---

## 2. `Home` — State A: First-Run Empty (Zero Sessions Synced)

One focused centered plate (`max-width: 680px`). Zero empty metrics, zero duplicate `ConnectMachine` panel.

```
┌─ Set up chat-recall ─────────────────────────────────────────────────────┐
│ Connect your computer to search past AI conversations.                   │
│                                                                          │
│ [1] Connect this computer                                      (Waiting) │
│     ┌───────────────────────────────────────────────┬────────┐           │
│     │ $ npx chat-recall init                        │  Copy  │           │
│     └───────────────────────────────────────────────┴────────┘           │
│     Passwords are masked on your computer before anything uploads.       │
│     You approve access in the browser before syncing starts.             │
│                                                                          │
│ [2] Approve in your browser                                    (Pending) │
│     Follow the link printed in your terminal to link this machine.       │
│                                                                          │
│ [3] Wait for your first sessions                               (Pending) │
│     Existing history appears here automatically once approved.           │
│                                                                          │
│ [4] Run your first search                                       (Locked) │
│     Unlocks as soon as your first session arrives.                       │
└──────────────────────────────────────────────────────────────────────────┘
  Need to self-host on your own server instead? View setup steps →
```

---

## 3. `Home` — State B: Active Workspace (Sessions Synced)

1. **Optional top strip (only until `firstRecallAt` is set):**
   - `"Ready — try a first search"` + 3 clickable query buttons built from the user's real project names (e.g., `"auth bug in api"`, `"recent changes in web"`, `"why did we switch to..."`). Dismisses automatically after first search returns results.
2. **Header:** Single visible `<h1>` (`Home` or `Welcome back`) — **never** a second hidden `<h1>`.
3. **Top Summary Strip (single compact 4-column schedule, clickable doors):**
   - `Sessions` (→ Past chats) · `Projects` (→ Projects) · `Findings` (→ Projects → Findings) · `Leaked secrets` (→ Leaked secrets; red only when > 0).
4. **Two-Column Workspace (1.3fr / 1fr desktop, stacked mobile):**
   - **Left column:**
     - `Recent chats` (top 5 sessions with friendly project name, tool dot, relative time → clicks straight into transcript).
     - `Code health` (top 5 repos using friendly name `org/repo`, score with inline `?` explanation tooltip, critical count chip → opens repo workspace).
   - **Right column:**
     - `Needs attention` (top leaked secret summary OR top 2 recommendations with one-click action; calm empty state `"Nothing urgent right now"` when clean).
     - `Last 7 days` compact spark/bar summary.
   - *(Moved out of `Home` clutter)*: `Sync rules` lives in `Account → Data & privacy` (or `Settings` on self-host); `What's synced` lives in `System health` (`SyncChip`).

---

## 4. `Past chats` (`?view=search`, split master-detail)

- Top segmented control: **`Sessions`** | **`Instruction files & notes`** (replaces ambiguous `"Notes & memory"`).
- **Left list pane:** Search result snippets or chronological session list, friendly project names, tool dot, relative age, clear pagination/window banner if free plan caps older history (`"Older history is saved. Upgrade to search further back."`).
- **Right viewer pane:** Full conversation transcript with clear tabs (`Transcript`, `Summary`, `Files changed`, `Secrets`) and explicit `Rotate & manage →` action linking straight to `Leaked secrets` scoped to that session.

---

## 5. `Projects` (`?view=projects`)

- Header: **`All projects`** + subtitle `"Pick a repository to focus these views on one codebase."`
- Tabs (unique words, no `"Overview"` collision): **`All repos`** | **`Findings`** | **`Code map`** | **`Activity`**
- `All repos` schedule: Friendly repo name (`org/repo`, raw `git:` ID in tooltip) · Health score (with tooltip explaining inputs) · Sessions · Last active.
- Emphasis banner appears cleanly when arriving from a `Home` metric click (`"Sorted by critical findings — Clear"`).

---

## 6. `Leaked secrets` (`?view=security`)

- Top plainspoken header: **`Leaked secrets`** + 1-line summary (`"Credentials found in your synced transcripts. Rotate live keys first."`).
- Lenses (renamed from internal terms): **`Action needed`** | **`By rule`** | **`By project`** | **`By chat`** | **`Custom rules`**.
- Each finding row: Key type icon + plain impact description + masked preview (`****7eK0`) + `LIVE` / `Unverified` / `Dead` badge + blast radius count (chats where it appeared) + primary `Dismiss / Mark rotated` action.
- Raw detector/rule prefixes (`@secretlint/secretlint-rule-...`, `trufflehog`) stay inside the expandable technical details row so the first scan stays readable.
- Noise-tier findings remain collapsed by default behind a calm toggle.

---

## 7. `Account & Billing` (`?view=account`, keeps sidebar mounted)

- Top segmented control: **`Account`** | **`Usage`** (when `insightsAllowed`).
- Left anchor rail (desktop) or stacked jump strip (mobile): `Profile` · `Plan & Billing` · `Machines` · `Login & alerts` · `Data & privacy`.
- **Plan & Billing:** Current plan chip + trial countdown + calm explanation (`"Nothing is deleted when a trial ends; export stays open"`). Plan picker opens automatically at `trialDaysLeft <= 3`.
- **Machines:** `Connect another machine` command with Copy button + list of active devices with `Revoke`.
- **Login & alerts:** Two-factor auth (2FA) + leaked-secret webhook alerts.
- **Data & privacy:** Additive sync exclusion rules + export/delete controls.

---

## 8. `Connect machine` (`?view=connect`, chrome-free hallway)

- Centered single column (`max-width: 600px`).
- Working state: `"Connecting your machine…"`
- Ready state: **`Your machine token`** for `<device-id>` + monospace token block + primary **`Copy`** button + live waiting status (`"Paste this into your terminal to start syncing."`).
- Synced state: Green status box (`"Synced N new sessions from <device-id>."`) + primary **`Open Home →`** button (user decides when to leave; no jarring 1.5s forced redirect).
