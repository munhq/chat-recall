# Design of the Chat Recall app

This document holds the rules of the interface. The values are in
`src/index.css`, between `TOKENS:START` and `TOKENS:END`. The site
(chatrecall.dev) reads the same block, so the app and the site share one look.

## Purpose of a page

1. Each page answers one question. The heading names the page, and the lead says what it holds.
2. A fact has one place. A second page links to it.
3. Each number opens the list that it counts.
4. Each view and each selection has its own URL.
5. An empty page says why it is empty and gives the next step.
6. A loading page keeps its layout.

| Page | The question it answers |
|---|---|
| Home | What needs attention, and what happened? |
| History | What did we say, plan and note before? |
| Projects | What happened in this repository, and what is wrong in its code? |
| Tasks | What is open, and which session did the work? |
| Tokens | What did each account, model, tool and computer use? |
| Decisions | What did we decide? |
| Security | Which passwords and keys are in the conversations? |
| Skills & tools | What can each AI tool use, on each computer? |
| Live sessions | Which agent sessions run now? |
| Team | Who is in the team, and what do they share? |
| Computers | Which computers sync, and what is wrong with them? |
| Settings | What syncs, what is stored, and who gets an alert? |
| Account | Who am I, which plan do I have, and how do I take my data out? |

## Colour

- `--cr-ink-0` is the page. `--cr-ink-1` is a panel. `--cr-ink-2` is a track or a hover. `--cr-ink-3` is a selected state.
- `--cr-brand-500` marks an action or a selection. `--cr-brand-surf` is its quiet fill.
- The interface has one accent, the brand. Amber (`--cr-warn-*`) and red (`--cr-err-*`) ask for attention.
- A good state is the normal state, so `--cr-ok-*` is grey. A word always goes with the colour.
- `--cr-cat-1` to `--cr-cat-6` are the parts of a chart, in this order: shades of the brand, then greys. `--cr-cat-0` is "everything else".
- Text has a contrast of 4.5:1 or more, in light and in dark.

## Type

Figtree is the face of the interface. JetBrains Mono is for code, commands and ids.

| Use | Size and weight |
|---|---|
| Page heading | 22 px, 750 |
| Panel heading | 15.5 px, 700 |
| Row heading | 14 px, 650 |
| Text | 13.5 px, 400; 12 px is the smallest |

## Shape and space

- A panel has a fill and a radius of 16 px. Panels have no border and no shadow.
- A shadow is for a part that floats: a menu, a dialog, the selected segment of a switch.
- The radii are 7, 10, 12 and 16 px, and the pill.
- The content is at most 1240 px wide.

## Phone

- Below 760 px, a page has one column. A list and its detail are two steps with a way back.
- The bottom bar holds the main pages. "More" holds the rest.
- A target is 44 px high or more. A wide table scrolls inside its panel.

## Words

- A label names the thing in plain words. A label that needs an explanation is the wrong label.
- Numbers are exact, and the unit is beside them.
- An error says what failed and what to do.
- Load the skill `plainspoken` before you write text.

## Accessibility

- Every control works with the keyboard and shows its focus.
- A selected item carries `aria-current` or `aria-pressed`.
- An error uses `role="alert"`.
- Motion stops for `prefers-reduced-motion`.

## Shared parts

| Part | File |
|---|---|
| Page, panel, tabs, switch, field, button, icon | `src/components/primitives.tsx` |
| Charts | `src/components/charts.tsx` |
| Counts, copy buttons, work rows | `src/components/WorkParts.tsx` |
| Pages in front of the app | `src/components/Hallway.tsx` |

Use a shared part before you write a new one.
