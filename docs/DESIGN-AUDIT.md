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

The images go to `OUT` (default `docs/media/design/`). One image for each
screen, one for each theme, and a contact sheet for each theme:
`screens-light.jpg` and `screens-dark.jpg`. The report `audit.json` holds the
name of each image and each sheet, and the number of flags per screen. Read it
to see which screen broke a rule, or run the sweep with `OUT=/tmp/audit` to
keep the committed images while you work.

The report is committed, so it holds the name of a folder and never a path of
the machine that made it. Keep that rule when you add a field to it.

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

## The screens behind a state

The sweep above reads the sidebar. Ten screens sit behind auth, edition or
billing state, and three of them exist only in a build with `VITE_CLOUD=1`, so
the sweep cannot render one of them. `scripts/design-audit-gated.mjs` renders
them against the same corpus and the same rules:

| Slug | What it proves |
|---|---|
| `settings` | The settings dialog mounts with the Sources card |
| `connect` | A device token is on the page |
| `account` | The account page shows its display name |
| `team` | The team page mounts |
| `planpicker` | The price list renders with its seats |
| `licence` | A licence arrives from a checkout session |
| `admin` | The admin console opens from its launcher |
| `auth` | The sign-in page of a cloud build |
| `auth-reset` | The password form behind a token |
| `device-approve` | The device code is on the page |

Each entry names the text that only that screen prints. The audit waits for that
text, so a screen that never mounted is a failure and not a pass. Build both
clients first:

```sh
cd packages/server/client && npm run build && npm run build:cloud
cd ../.. && node scripts/design-audit-gated.mjs
```

It writes `<slug>-<theme>-gated.jpg`, the contact sheets `gated-screens-light.jpg`
and `gated-screens-dark.jpg`, and `audit-gated.json` to `OUT`
(default `docs/media/design`). Set `CHROME` to the browser binary when Playwright
did not install its own.

## Where it runs

The job `design-audit` in `.github/workflows/ci.yml` runs both sweeps on a pull
request and on a push to main. It installs the browser, builds both clients, runs
the sweep of the sidebar and the sweep of the screens behind a state, and uploads
the images of the run.

The desk runners hold a browser, so the sweep of the screens behind a state is
also a check of the desk pipeline: the target `//:design_audit` of `BUCK`, and
the check `design` of `.desk/config.json`. `desk try` runs it on the runners with
the other checks. It builds both clients, so it is the slowest check of the
repository.

To look at the result before a push, run the commands above and open
`audit-images/screens-light.jpg` and `docs/media/design/gated-screens-light.jpg`.
