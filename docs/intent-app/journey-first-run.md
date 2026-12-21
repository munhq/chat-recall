# chat-recall App First-Run & Activation Journeys

## Problem Statement
A new user who signs up and lands in the post-login web app faces an empty or noisy workspace with no single obvious path from **account created** → **machine connected** → **history synced** → **first useful answer** → **paid upgrade**. Every step must tell the user one clear next action, confirm live progress, and recover cleanly when something stalls.

## User Context & Variations
- **New cloud user (web-first signup):** Confirmed email, zero connected machines, zero sessions. Needs a single copyable install command and live reassurance while the CLI syncs.
- **New cloud user (CLI-first signup):** Ran `npx chat-recall init`, approved `/device`, lands on `Home` while backfill is actively climbing. Needs live progress and clickable example searches.
- **Existing user adding a second laptop:** Already has hundreds of sessions; visits `?view=connect` from CLI. Must NOT be auto-redirected before copying the token (`baseline` check already protects this; keep the manual button).
- **Self-hosted solo user:** No billing, no `Account` page, `Settings` enabled. Needs `Sync rules` and collector health clearly reachable without looking for `Account`.
- **Returning lapsed/free user:** Trial ended; sees capped history window (`lockedOlder`). Needs plain explanation that nothing was deleted and a calm path to upgrade.

## Screen-by-Screen Flow

### 1. Auth & Email Gate (`AuthPage` → `ConfirmEmailScreen`)
- **Why it exists:** Ensures the workspace has a verified owner before granting the 7-day trial.
- **Next action:** Plain message stating a confirmation link was sent to their inbox (with one-click resend and OTP input fallback).
- **Recovery:** If the link lands in spam or expires, OTP verification completes the gate without restarting signup.

### 2. First-Run Home — State A: Zero Machines / Zero Sessions (`Home`)
- **Replace the current double panel** (`FirstRunChecklist` + `ConnectMachine compact`) with **one single guided setup card** centered on `Home`:
  - **Step 1 — Connect this computer:** Single copyable command (`npx chat-recall init`) with a prominent **`Copy`** button and live `"Copied"` confirmation. One-line trust note: *"Reads existing tool transcripts, masks passwords on your machine, asks before uploading."*
  - **Step 2 — Approve in browser:** Brief indicator waiting for the first device connection (flips to green checkmark automatically when a device registers).
  - **Step 3 — Indexing your history:** Live counter showing sessions arriving (polling every 5s–10s while climbing).
  - **Step 4 — Run your first search:** Disabled/queued until sessions > 0, then lights up with 3 clickable example queries drawn from the user's real project names.
- **What is hidden in State A:** Hide empty `Signals`, `Last 7 days`, `Recommendations`, `Code health`, and `Security` plates so the screen never looks like a wall of broken `—` dashes.

### 3. Machine Connection Hallway (`?view=connect`)
- **Why it exists:** Terminal-initiated handshake for connecting a machine or adding a second laptop.
- **Changes needed:**
  - Headline: `"Connecting your machine…"` → `"Your machine token"` (plain language, never `"Minting"`).
  - Keep the token copyable with one click + clear instruction: `"Paste this into your terminal to start syncing."`
  - **Do NOT force auto-redirect after 1.5s** when data arrives. Show a green success confirmation (`"Synced N new sessions from <device>"`) with a primary **`Open Home →`** button so the user decides when to move on.

### 4. First-Run Home — State B: Sessions Arrived, Zero Searches Yet
- **Why it exists:** Gets the user to the **activation moment** (one real question answered from their past AI work).
- **Layout:** Keep the compact 1-row setup strip pinned gently at the top (`"Ready — try your first search"` with 3 clickable project-specific query buttons).
- Below it, show only the **3 highest-value daily cards**: `Recent chats` (clickable to inspect), `Needs attention` (leaked secrets or top critical finding if any), and `Last 7 days`.
- **Exit condition:** The moment the user runs one search that returns hits, the setup strip dismisses itself automatically (preserving existing `firstRunDone` logic).

### 5. Active Daily Loop & Upgrade Moment
- **Recall loop:** User searches via `⌘K` topbar or asks from inside their editor over MCP → jumps into `Past chats` or `Decisions` → checks `Leaked secrets` if banner/count is non-zero.
- **Upgrade trigger (natural, not nagging):**
  - Trial banner stays **single-line, calm, dismissible** until day 4.
  - On day 4–7 (`trialDaysLeft <= 3`), `Account & Billing` auto-opens the plan picker so upgrading takes one click.
  - On lapsed/free accounts, locked older chats inside `Past chats` show a clear inline note: *"Older history is saved and safe. Upgrade to search beyond N days."*

## Interaction Specifications

| Moment | Change | Timing |
|---|---|---|
| Copy setup command or token | Copies to clipboard; button swaps to `Copied` with screen-reader announcement | Instant; resets after 2000ms |
| Device approved / first sessions arrive | Step 2 and Step 3 tick green with live session count update | Polls every 5s during setup, 10s while climbing, stops when idle |
| First search completes | Dismisses setup checklist smoothly; persists `firstRecallAt` server-side | Instant on return from search |
| Health score hover / click | Tooltip explains score inputs (`critical findings`, `hotspots`); clicking jumps straight to `Findings` | Instant |
| Navigating to `Account` / `Settings` | Keeps left sidebar mounted; updates active nav state in bottom `Workspace` group | Instant |
| Switching tabs inside `Projects` or `Account` | Preserves URL state so browser Back works predictably | Instant |

## Multi-Channel Map

| Handoff | From → To | What persists / passes |
|---|---|---|
| Signup email → Browser | Email inbox → `/app` | Verification link or 6-digit OTP; unlocks 7-day trial |
| Web `Home` → Terminal | Setup Step 1 → Shell | Copied `npx chat-recall init` command |
| Terminal → Browser | CLI OAuth device flow → `/device` or `?view=connect` | Device name (`?device=`) + one-time approval code |
| Terminal → Web `Home` | Background sync daemon → `/app` | Live session count, detected tools, synced projects |
| Trial clock → Email → Web | Day 4/7 notice → `?view=account` | Pre-opened plan picker without locking out existing data |

## Open questions
- Should Step 1 of the cloud setup card also offer a toggle between `Quick install (npx)` and `Docker self-host` for users who signed up curious about self-hosting?
- When a user clicks `Back` from a detail panel or `Account`, should we maintain an in-app previous-view history ref instead of hardcoding `setView('search')`?
