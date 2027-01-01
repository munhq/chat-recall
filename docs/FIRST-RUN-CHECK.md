# Check the first-run checklist on a live server

The first-run plate lives on Overview (`?view=home`). Two questions about it need
a live server, not a unit test:

1. Do the pods of the live server run the cloud image of a given landing?
2. Does a new account see the four items of the plate open?

Both are commands with an exit code. Run them from the repository root.

## The operator door

Every admin route answers an operator, and a server has one of two shapes:

| Shape | Who is the operator | Header |
|---|---|---|
| Self-host (`AUTH_PROVIDER=none`) | the holder of `ADMIN_KEY` | `x-admin-key: <key>` |
| Hosted (`AUTH_PROVIDER=better-auth`) | a signed-in user whose email is in `ADMIN_EMAILS` | `authorization: Bearer <session token>` |
| Hosted, tenant bootstrap routes | the holder of `ADMIN_KEY` | `x-admin-key: <key>` |

The tenant bootstrap routes (`/api/tenants`, `/api/tenants/:slug/tokens`,
`DELETE /api/tenants/:slug`) also read `x-admin-key`, whatever the provider,
because a seeding job holds the key and no browser session. The operator
surfaces that act on accounts (`/api/admin/accounts`, `/api/admin/metrics`) keep
the session on a user provider: an env var is not a person.

The two scripts below take either shape, from `ADMIN_KEY`, from `OPERATOR_TOKEN`
(a live session token of an operator), or from `OPERATOR_EMAIL` and
`OPERATOR_PASSWORD`. They send the session token on every admin call.

A hosted server with the Turnstile keys asks for a browser check on the password
sign-in. There, a script with no `ADMIN_KEY` and no `OPERATOR_TOKEN` starts the
device sign-in of the CLI: it prints a link, the operator approves it in a
browser, and the script goes on.

## 1. Is the live build the landing?

The cloud image has the revision of its landing in the variable `BUILD_STAMP`. The
server answers that stamp on `/health` as `build`, but only to a request that
proves it is the operator (the public answer has `status` and `timestamp` only).

```bash
ADMIN_KEY=… node scripts/verify-deploy.mjs --landing 1152
OPERATOR_EMAIL=… OPERATOR_PASSWORD=… node scripts/verify-deploy.mjs --landing 1152 --wait 180
```

The script reads the landing record of desk (`desk runs landing <seq> --json`):
its revision, the digest of its cloud image and the state of the promotion. Then
it reads `/health` and compares `build` with the revision. Add `--wait 180` to
keep asking while a roll runs; the job `cloud` of desk promotes the image and
the cluster polls for it.

Exit code 0 means the live pods run the cloud image of that landing.

desk makes the same check after each landing that builds the cloud image, and it
needs no operator. The run `verify cloud` reads the pods of the Deployments that
`images[].verify` of `.desk/config.json` names. It passes when each pod is ready
and runs the digest that the landing pushed. `desk runs landing <seq> --wait`
prints the result.

## 2. Does a new account see the plate?

The sign-up form sends a 6-digit code by email, so a check cannot walk it. The
operator route `POST /api/admin/accounts` makes an account that is already
verified, with a workspace and a live plan, and sends no mail. With
`session: true` it also answers a session of that account. The script then opens Overview and reads the plate.

```bash
ADMIN_KEY=… node scripts/first-run-live.mjs
OPERATOR_EMAIL=… OPERATOR_PASSWORD=… node scripts/first-run-live.mjs --shot first-run-live.png
```

The script:

1. creates the account (address `check-<time>@example.com` unless `--email`),
2. gives the session cookie of the answer to the browser,
3. opens `/app?view=home` and waits for `#first-run-checklist`,
4. asserts the title and that the four items are `open`,
5. writes a screenshot (`--shot`, default `first-run-live.png`).

The app lives under `/app` on the hosted server: the root of that host is the
marketing page and has no sign-in form, so a script that opens the root waits
for a plate that is not there. On a self-host box the root is the app, and
`/app` serves the same page.

A new workspace has no device, no session and no first search, so all four items
must be open. Exit code 0 means the plate rendered and the screenshot exists.

The account stays for a person to look at. Pass `--delete` to remove it: the
script deletes the workspace first (`DELETE /api/tenants/<slug>`), then the
account (`DELETE /api/admin/accounts/<email>`), because the account deletion
refuses while a membership stands. Both routes answer an operator session on the
hosted service and the admin key on a self-host box.

## The e2e check

`e2e/first-run.spec.ts` runs the same derivation against a fake corpus and the
built client, with no server and no mail. It is the check for a change of the
plate. The two scripts above are for the hosted server.
