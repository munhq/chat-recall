# The design audit

The design audit renders the dashboard screens in a browser and fails the build
when a screen breaks a rule of the design system. It reads the built client, so
it measures the pixels a person sees, not the source of a component.

## What it checks

For each screen, in light and in dark, on a desktop and on a phone, the audit
reports a failure when:

1. The screen does not render, or renders an error state.
2. The document is wider than the viewport, so a part of the page needs a
   horizontal scroll.
3. An interactive control is covered by another element at its centre point, so
   a person cannot click it.
4. A label is below the contrast floor of the theme, or below the minimum font
   size.
5. A corner radius or a shadow is off the scale of the design system.

The rules live in `scripts/design-audit-lib.mjs`. The audit exits with code 1
when it finds one failure, so it can be a check.

## Run it

Two steps: build the client, then run the audit.

```sh
cd packages/server/client && npm run build
npm run audit:design
```

The audit serves `packages/server/client/dist` from an ephemeral port of
127.0.0.1. It needs a browser for Playwright: run `npx playwright install
chromium` one time.

The images go to `OUT` (default `audit-images/` in the working directory). One
image for each screen, one for each theme, and a contact sheet for each theme:
`screens-light.jpg` and `screens-dark.jpg`. The curated set that ships with the
docs is in `docs/media/design/`.

## The data behind the screens

The audit does not use a server and it does not use a token. `scripts/design-audit-fixtures.mjs`
holds a demo corpus — three example projects, six sessions, one team, a fleet of
two machines, and a set of findings. `installRoutes` answers every request
under `/api/` from that corpus. A route with no fixture returns a JSON 404 and
the audit prints `no fixture for <path>`, so a new request names itself instead
of failing with a parse error.

The corpus is a fixture, not a sample of real data. Do not put a path, a name or
a secret of a real machine in it.

## Settings

| Variable | Meaning |
|---|---|
| `DIST` | The folder with the built client (default `packages/server/client/dist`) |
| `OUT` | The folder for the images (default `audit-images`) |
| `THEMES` | `light,dark` (default: both) |
| `DEVICES` | `desktop,mobile` (default: both) |
| `ONLY` | A comma-separated list of screen slugs |
| `DEBUG_TEXT` | Print the text of a screen that fails, to see what it rendered |
| `QUALITY` | The JPEG quality of the images (default 78) |

The screens are the entries of `SCREENS` in `scripts/design-audit.mjs`. An entry
names the view, a wait marker that proves the screen rendered, and optionally a
control to click and the marker of the screen behind it. Add `desktopOnly: true`
to an entry whose control is only in the desktop layout.

## Where it runs

The job `design-audit` in `.github/workflows/ci.yml` runs the audit on a pull
request and on a push to main. It installs the browser, builds the client, runs
the audit and uploads the images of the run. The desk runners do not hold a
browser, so the check is not part of `.desk/config.json`.

To look at the result before a push, run the two commands above and open
`audit-images/screens-light.jpg`.
