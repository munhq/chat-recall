# chat-recall Post-Login App Information Architecture

## Site Map / Navigation Structure

Restructure the 15 flat/hidden `ViewMode` entries into **3 clear sidebar groups + 1 bottom workspace group**, keeping every deep link (`?view=...`) working for backwards compatibility.

```
chat-recall App (/app)
├── [Group 1: Recall — daily loop]
│   ├── Home (?view=home)                 ← Single starting point: setup guide OR "Needs attention" + recent chats
│   ├── Past chats (?view=search)         ← Facets: Sessions | Notes & files (replaces confusing "Memory")
│   └── Decisions (?view=decisions)       ← What was decided & whether it's still true (+ entity graph toggle)
├── [Group 2: Work — per project]
│   ├── Projects (?view=projects)         ← All repos, ranked findings, code map, activity
│   ├── Tasks (?view=tasks)               ← Personal or team task board with session receipts
│   └── Active sessions (?view=sessions)  ← Live running agents & cross-session mail (clearly separated from Past chats)
├── [Group 3: Protect & Setup]
│   ├── Leaked secrets (?view=security)   ← Credentials found in transcripts, live vs dead, rotation workflow
│   └── Skills & tools (?view=toolkit)    ← Synced skills & MCP config across tools and machines
├── [Footer pinned — persistent across ALL views]
│   ├── Sync status chip (?view=health)   ← Always visible; opens System health & collector logs
│   └── Account & Billing (?view=account) ← Tabs/sections: Profile · Login & alerts (2FA/webhooks) · Plan & Billing · Machines · Data & privacy · Usage
│       └── Self-host only: Settings (?view=settings) ← Local collector config & project sharing
├── [Hidden / contextual routes — deep-links preserved]
│   ├── Team (?view=team)                 ← Linked from Account → Team when plan includes seats
│   ├── Admin (?view=admin)               ← Shown only when isOperator === true (in bottom Workspace group)
│   └── Connect machine (?view=connect)   ← Chrome-free CLI token hallway (no sidebar)
```

**Why this structure fixes "super hard to figure things out":**
- Cuts the undifferentiated 8-item rail into **3 scannable groups of 2–3 items** (matching Miller's law and the daily workflow).
- Keeps **one consistent shell** across `Home`, `Account`, `Settings`, and `Admin` — the sidebar never vanishes when you click your avatar or plan chip.
- Gives `Account` / `Settings` / `Team` / `Sync status` one predictable home at the bottom of the rail instead of scattering them across 4 unrelated corners.

## Navigation Specification

### Top Bar (Lean, 3 zones only)
1. **Left:** Mobile menu button (`<1000px`) + Logo & `chat-recall` (returns to `Home`).
2. **Center:** Global search bar with plain placeholder (`Search past chats, plans, and notes…`, `⌘K` badge). Move query-syntax tips (`"exact phrase"`, `+required`) into a subtle help tooltip or search results bar instead of crowding the input placeholder.
3. **Right (max 3–4 items):** Compact `Plan` chip (desktop only; opens `Account & Billing`) · Theme toggle · User menu avatar (`Account`, `Usage`, `Connect a machine`, `Sign out`). Remove duplicate `Settings`/`Admin` icons from the topbar once placed in the sidebar's bottom `Workspace` group.

### Left Sidebar (Persistent)
- Top: **3 labeled groups** (`Recall`, `Work`, `Protect & Setup`) with plainspoken labels and icons.
- Middle (contextual): `Source` tool filter pills and `Projects` tree — shown **only** when the active view uses them (`VIEW_FILTERS`). Hide `Recent` projects on views that ignore project filtering, or label that section `Jump to project` so clicking visibly opens the project workspace.
- Bottom (pinned): `Sync status` live chip (opens `System health`) + `Workspace` links (`Account & Billing` on cloud, `Settings` on self-host, `Admin` for operators).

### Mobile (`<1000px`)
- Slide-over drawer carries the exact same 3 groups + `Plan` badge + `Sync status` chip + `Workspace` links so mobile users never lose access to plan status or collector health.

## Labeling Guide (Eliminate Collisions & Jargon)

| Current label | Problem | Recommended label |
|---|---|---|
| `Overview` (used in 3 places) | Sidebar Home, Projects tab, and ProjectWorkspace lens all share one name | `Home` (sidebar) · `All repos` (Projects tab) · `Summary` (single project) |
| `Conversations` + `Sessions` | Users treat these as synonyms | `Past chats` (searchable archive) · `Active sessions` (live running agents) |
| `Security` (used in 2 places) | Leaked-secret scanner vs Account 2FA/webhook settings | `Leaked secrets` (sidebar scanner) · `Login & alerts` (Account 2FA + webhooks) |
| `Do next` (Projects tab) | Ambiguous verb phrase | `Findings` (with short subtitle: ranked code fixes) |
| `Close it with` (`FirstRunChecklist`) | Internal drafting tone | `Next step` (or `Run this`) |
| `Minting your device token…` (`ConnectTokenPage`) | Crypto/engineering jargon | `Connecting your machine…` |
| `notes` vs `Instruction files` (`MemoryExplorer`) | Same `claude_md` source called two names | `Instruction files` everywhere (`CLAUDE.md`, `GEMINI.md`, `AGENTS.md`) |
| `git:github.com/org/repo` | Raw resolver prefix in tables | Friendly repo name (`org/repo`), full ID in tooltip |

## Taxonomy of Secondary Data (Account & Settings)
Keep `Account` sections cleanly ordered by user question:
1. **Profile** — Who am I signed in as?
2. **Plan & Billing** — What plan am I on, trial days left, and invoices? (Show `Usage` as an adjacent tab only if entitled.)
3. **Machines** — Connect a new machine + list/revoke active devices.
4. **Login & alerts** — 2FA + leaked-secret notification webhook.
5. **Data & privacy** — Sync exclusion rules (additive with CLI) + Export / Delete data.

## Open questions
- Should `Home` keep `What's synced` visible for all users, or collapse it inside `System health` (`SyncChip`) once a user has synced more than 10 sessions?
- Should `?view=team` become a visible sidebar item under `Work` when a tenant is on a `Team` or `Enterprise` plan?
