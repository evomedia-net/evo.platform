# EvoPlatform — Install & Setup

Complete path from a bare machine to a running platform with an app on it.
Works on Windows, macOS, and Linux.

> **Just want to run the platform on your own server?** Read
> **[Self-hosting EvoPlatform](guides/01-self-hosting-evoplatform.md)**
> instead — same steps, written for someone who has not used EvoPlatform
> before, and it carries through to production, backups, and troubleshooting.
>
> This page is the **developer** path: it continues past installation into
> scaffolding an app with `evo new` (section 5), flipping an app into platform
> mode (section 6), and the SDK (section 7).

## Contents

1. [Prerequisites](#1-prerequisites)
2. [Get the code](#2-get-the-code)
3. [Run the platform service](#3-run-the-platform-service)
4. [First login & admin basics](#4-first-login--admin-basics)
5. [Create an app with `evo new`](#5-create-an-app-with-evo-new)
6. [Flip an app into platform mode](#6-flip-an-app-into-platform-mode)
7. [Integrate an existing Node app (SDK)](#7-integrate-an-existing-node-app-sdk)
8. [Configuration reference](#8-configuration-reference)
9. [Production notes](#9-production-notes)
10. [Troubleshooting](#10-troubleshooting)

---

## 1. Prerequisites

| Tool | Version | Notes |
|---|---|---|
| Node.js | ≥ 24 | everything is Node/TypeScript |
| npm | ships with Node | |
| Docker + Compose | any recent | Postgres + dev SMTP run in containers |
| git | any recent | |

No global installs needed beyond these; every package uses local `node_modules`.

## 2. Get the code

```bash
git clone <your-remote>/EvoPlatform.git
cd EvoPlatform
```

Monorepo layout:

```
platform/            The platform service (NestJS + Prisma + Postgres)
packages/sdk-node/   Node SDK apps use to talk to the platform
templates/next/      Next.js app starter (offline-first, multi-tenant)
cli/                 `evo new` scaffolding tool
docs/                Architecture, template contract, this guide
```

## 3. Run the platform service

```bash
cd platform
cp .env.example .env
```

Edit `.env` and set at minimum:

- `SECRET_KEY` — long random string (encrypts stored SMTP passwords, signs
  password-reset tokens). **Production refuses to start** on the dev default
  or on anything shorter than 32 characters. Generate with
  `openssl rand -base64 48`, set it once before first use, and back it up:
  changing it later makes already-stored secrets undecryptable.
  Generate one: `openssl rand -base64 32` or
  `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`

Then:

```bash
docker compose up -d          # Postgres on :5433 + Mailpit (dev SMTP) on :1025/:8025
npm install
npx prisma migrate deploy     # apply committed migrations
npx prisma generate
npm run seed                  # fictional demo data — PRINTS CREDENTIALS ONCE, save them
npm run start:dev             # http://localhost:8200
```

The seed creates a **platform admin** (`admin@example.com`), a demo tenant `acme`
with a user, and a demo app — passwords and the app secret are printed once.
Set `SEED_ADMIN_PASSWORD` / `SEED_OWNER_PASSWORD` in `.env` first if you want
fixed values.

### Password policy (NIST/OWASP Standard)

Any password you set — seed passwords, `BOOTSTRAP_ADMIN_PASSWORD`, and every
user password created through the API or admin console — must meet the
platform policy:

- **At least 12 characters.** Longer is stronger; a phrase of a few words works
  well, and spaces are allowed.
- **No composition requirements.** No forced uppercase, digits, or symbols.
- **No common passwords**, and no runs of more than 4 characters in a row
  (`abcde`, `12345`, `qwerty`). Padding a blocked word to reach the length
  floor doesn't help — `Password123!` and `p@ssw0rd!!` are both rejected.
- **72 bytes maximum**, which is bcrypt's limit; longer input is rejected
  rather than silently truncated.

This follows NIST SP 800-63B and OWASP ASVS, which call for length and
screening against known-bad passwords instead of composition rules — those
push people toward predictable padding while rejecting strong passphrases.
Passwords are **never** re-validated at login, so tightening the policy cannot
lock out an existing account.

Bootstrap refuses to run with a weak `BOOTSTRAP_ADMIN_PASSWORD` and logs
`admin bootstrap refused: BOOTSTRAP_ADMIN_PASSWORD does not meet the password
policy`.

#### Where a user meets the policy

Three screens in the Next.js template set a password, and all three state the
rule rather than waiting for a rejection: **signup**, the **reset-password**
form reached from an emailed link, and **Account → Change password**
(`/settings/account`). Each renders `PASSWORD_RULES_TEXT` under the field and
puts `PASSWORD_MIN_LENGTH` on the input, so the browser stops a short password
before the round trip and the text says why.

The account form is standalone-mode only. In platform mode the platform owns
the password, the form is not rendered, and the action refuses on the server
even if it is called directly — a local password hash alongside a
platform-managed account would mean two passwords for one login, only one of
which is ever checked.

The server is the enforcement point in every case: the field's `minLength` is a
courtesy, and `validatePassword()` runs on every set and change path regardless
of what the browser allowed through.

On first boot the service generates an RSA signing keypair into `./keys/`
(gitignored). Delete the folder to rotate keys in dev. In production, replace a
key as described under [Replacing the signing key](#replacing-the-signing-key).

**Verify:**

```bash
curl http://localhost:8200/.well-known/jwks.json           # public signing keys
curl -X POST http://localhost:8200/auth/login \
  -H "content-type: application/json" \
  -d '{"email":"admin@example.com","password":"<seed password>"}'
```

Dev email: every message the platform sends lands in the Mailpit inbox at
**http://localhost:8025** — no real SMTP needed. Full endpoint table:
[platform/README.md](../platform/README.md).

## 4. First login & admin basics

The easiest way to administer the platform is the **built-in admin console at
`http://localhost:8200/`** — sign in with the platform-admin account and manage
tenants, users, apps, audit, and SMTP from the browser.

Everything below is the same thing via the REST API (useful for scripting).
All admin endpoints need a platform-admin bearer token:

```bash
TOKEN=$(curl -s -X POST http://localhost:8200/auth/login \
  -H "content-type: application/json" \
  -d '{"email":"admin@example.com","password":"<seed password>"}' | jq -r .accessToken)
AUTH="Authorization: Bearer $TOKEN"
```

**Create a tenant** (a customer workspace):

```bash
curl -X POST http://localhost:8200/admin/tenants -H "$AUTH" \
  -H "content-type: application/json" \
  -d '{"slug":"globex","name":"Globex Corp"}'
```

**Create a user in it:**

```bash
curl -X POST http://localhost:8200/admin/users -H "$AUTH" \
  -H "content-type: application/json" \
  -d '{"tenantId":"<tenant id>","email":"owner@globex.example","password":"<pw>","name":"Owner"}'
```

**Register an app** (returns the client secret **once** — store it):

```bash
curl -X POST http://localhost:8200/admin/apps -H "$AUTH" \
  -H "content-type: application/json" \
  -d '{"name":"my-app","callbackUrls":["http://localhost:4180"]}'
```

**Give the app roles, and assign one to the user:**

```bash
curl -X POST http://localhost:8200/admin/apps/<app id>/roles -H "$AUTH" \
  -H "content-type: application/json" -d '{"name":"admin"}'
curl -X PUT http://localhost:8200/admin/users/<user id>/roles -H "$AUTH" \
  -H "content-type: application/json" -d '{"roleIds":["<role id>"]}'
```

Lifecycle: `POST /admin/tenants/:id/suspend|activate|restore`,
`DELETE /admin/tenants/:id` (soft delete). Audit trail: `GET /admin/audit`.

## 5. Create an app with `evo new`

Build the SDK and CLI once:

```bash
cd packages/sdk-node && npm install && npm run build
cd ../../cli         && npm install && npm run build
```

Scaffold (pick ports that don't collide with other local apps):

```bash
node dist/cli.js new my-app --dir ~/apps --port 4300 --db-port 5450
```

This copies `templates/next`, renames every identity (package, UI titles,
session-cookie name, IndexedDB prefix, Docker names, ports), vendors the SDK
as a tarball in `vendor/`, and generates `.env` with a fresh `AUTH_SECRET`.
Then:

```bash
cd ~/apps/my-app
docker compose up -d                              # this app's own Postgres
npm install
npx prisma migrate deploy && npx prisma generate
npm run db:seed                                   # optional fictional demo data
npm run dev                                       # http://localhost:4300
```

The app is **standalone**: sign up on `/signup` to create a workspace, or log
in as the seeded `demo@example.com`. It works fully offline — writes queue in
an outbox and sync when the connection returns.

## 6. Flip an app into platform mode

1. Register the app in the platform admin (step 4) — note client id + secret.
2. Create its roles (`admin`, `member`) and make sure your tenant slug and
   users exist in the platform.
3. Add to the app's `.env`:

```env
PLATFORM_URL=http://localhost:8200
EVO_CLIENT_ID=app_...
EVO_CLIENT_SECRET=...
PLATFORM_DEFAULT_WORKSPACE=<tenant slug used when the login form leaves workspace blank>
NEXT_PUBLIC_PLATFORM_MODE=1
```

4. Restart the app.

Login (password **and** passkey), email, and audit events now flow through the
platform. Local `Tenant`/`User`/`Membership` rows are JIT-provisioned from
verified token claims on first login — existing local data is joined by tenant
slug, never migrated. Remove `PLATFORM_URL` and the app is standalone again;
no code changes in either direction.

Passkeys: users add them under **Settings → Account** (password re-entry opens
a 15-minute management window), then use "Sign in with a passkey" on the login
page. Ceremonies run on the app's own origin; the platform derives the
WebAuthn RP from it (loopback works in dev; set `WEBAUTHN_BASE_DOMAINS` for
production domains).

## 7. Integrate an existing Node app (SDK)

```bash
npm install <path or registry ref for @evoplatform/sdk-node>
```

```ts
import { EvoPlatform } from "@evoplatform/sdk-node";

const platform = new EvoPlatform({
  platformUrl: process.env.PLATFORM_URL!,
  clientId: process.env.EVO_CLIENT_ID,
  clientSecret: process.env.EVO_CLIENT_SECRET, // server-side only
});

const claims = await platform.verifyToken(bearerToken); // local JWKS verify
await platform.sendEmail({ to, subject, text });
await platform.pushEvent({ action: "thing.created", tenantId });
```

Full surface (auth proxy, passkeys, middleware, errors):
[packages/sdk-node/README.md](../packages/sdk-node/README.md). The recipe for
wiring a full login flow is exactly what `templates/next` implements — copy
`src/lib/platform.ts` and the `auth.ts` pattern from there.

## 8. Configuration reference

### Platform service (`platform/.env`)

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8200` | HTTP port |
| `DATABASE_URL` | compose Postgres | platform DB |
| `SECRET_KEY` | — (**required in production**) | AES key for stored SMTP passwords + reset-token HMAC. Service refuses to start on the dev default or under 32 chars |
| `KEYS_DIR` | `./keys` | signing keypair location, with any other published public keys in `additional/` |
| `JWT_ISSUER` | `evoplatform` | token issuer claim |
| `ACCESS_TOKEN_TTL_SEC` | `900` | access token lifetime |
| `REFRESH_TOKEN_TTL_DAYS` | `30` | refresh token lifetime (rotating) |
| `SMTP_HOST/PORT/SECURE/USERNAME/PASSWORD/FROM` | Mailpit | env-level email fallback |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | unset | billing (503 until set) |
| `BILLING_GRACE_DAYS` | `7` | PAST_DUE grace before lockout |
| `EMAIL_APP_QUOTA_PER_MIN` / `EMAIL_APP_QUOTA_PER_DAY` | `60` / `1000` | per-app ceiling on `POST /email/send`; a breach answers 429 and is audited as `email.quota_exceeded` |
| `WEBAUTHN_RP_NAME` | `EvoPlatform` | passkey RP display name |
| `WEBAUTHN_BASE_DOMAINS` | empty | allowed passkey domains (loopback always OK) |
| `WEBAUTHN_USER_VERIFICATION` | `required` | passkeys must prove the person (PIN or biometric); `preferred` accepts possession alone for authenticators that cannot verify |

SMTP resolution order per send: tenant config (`PUT /admin/smtp` with
`tenantId`) → platform default (`PUT /admin/smtp` without) → env fallback.

A mail server that is given a username must offer TLS, either from the start
(`secure`, port 465) or by STARTTLS. If it offers neither, the send fails
rather than handing over the password unencrypted. A relay with no username,
such as Mailpit, needs no TLS.

### Generated app (`.env`)

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | the app's own Postgres |
| `AUTH_SECRET` | Auth.js session encryption (generated by `evo new`) |
| `AUTH_URL` | the app's public URL |
| `SMTP_*`, `EMAIL_FROM` | standalone-mode email (optional; no-op when unset) |
| `PLATFORM_URL`, `EVO_CLIENT_ID`, `EVO_CLIENT_SECRET`, `PLATFORM_DEFAULT_WORKSPACE`, `NEXT_PUBLIC_PLATFORM_MODE` | platform mode (section 6) |

## 9. Production notes

- **Platform**: build the image from `platform/Dockerfile`; run
  `npx prisma migrate deploy` on release; mount a persistent volume at
  `KEYS_DIR` (losing the keypair invalidates every outstanding token) and
  back up the Postgres volume.
- **Signing key**: it can be replaced without signing anyone out. See
  [Replacing the signing key](#replacing-the-signing-key).
- **Stopping**: the platform ends on `SIGTERM` or `SIGINT` by itself: it stops
  taking requests, disconnects from the database and exits with code 0, so a
  `docker stop` or a deploy does not wait out its timeout and kill it. The two
  production compose files also set `init: true`, which passes a stop on
  during the seconds at start, before the app is up. If you start the
  image some other way and put a process in front of `node`, make sure it
  passes the signal on.
- **Secrets**: set real `SECRET_KEY`, seed passwords, and Stripe keys via your
  deploy environment — never commit them. `.env` files are gitignored.
- **Stripe**: point a dashboard webhook at `POST /billing/webhook` with events
  `customer.subscription.*`, `invoice.paid`, `invoice.payment_failed`,
  `checkout.session.completed` and `checkout.session.async_payment_succeeded`
  (one-time purchases), and set
  `STRIPE_WEBHOOK_SECRET`. Register what each app sells on the console's Apps
  page — any number of tiers and billing periods per app; the amount and
  cadence are read from Stripe, never typed.
- **Passkey types**: a new passkey is offered ML-DSA-44 (post-quantum) first,
  then P-384, RSA and P-256. Ed25519 is not offered. P-256 stays because the
  passkeys built into Apple and Google devices use it. Passkeys registered
  earlier keep working, whatever their type. Node marks its ML-DSA support
  experimental; on a Node without it, the platform starts the list at P-384.
- **Passkeys**: set `WEBAUTHN_BASE_DOMAINS=yourdomain.com` so one passkey works
  on the apex and every tenant subdomain. HTTPS is required outside loopback.
  Note that `rpId` is the base domain, so passkeys do **not** carry across two
  different base domains — see `docs/RENAMING.md`. Ceremonies require user
  verification by default, so a stolen security key with no PIN is not a
  session; set `WEBAUTHN_USER_VERIFICATION=preferred` only if your
  authenticators cannot verify users.
- **Branding**: `BRAND_COMPANY` names the company in the footer of every
  platform email (default `Evomedia.net LLC`), and `BRAND_PLATFORM_NAME` is
  what the platform calls itself in mail about its own accounts. Products are
  named individually by **Display name** on each app in the console — that one
  field drives email subjects, sender names and the recovery pages.
- **Email**: point `SMTP_*` (or the platform-default config) at a real relay;
  Mailpit is dev-only. What the messages *say* is editable in the console under
  **Email copy** — platform-wide, with the product name as a variable, so one
  wording serves every app. A template left incomplete falls back to the
  built-in copy rather than failing to send, so recovery mail never depends on
  the editor.
- **TLS/routing**: put the platform and apps behind your reverse proxy; the
  service itself speaks plain HTTP.
- **One container**: the recovery-mail limiter and the per-app email quota are
  in-process counters. Run a single platform container, or put a shared rate
  limiter in front of it, before scaling horizontally.

### Replacing the signing key

One key signs (`private.pem` and `public.pem`). Every public key in
`KEYS_DIR/additional/` is published at `/.well-known/jwks.json` and accepted as
well, so nobody is signed out while the key changes:

1. Make the new keypair somewhere else, and copy only its **public** key to
   `additional/next.pem`. Restart the platform.
2. Wait at least 10 minutes, so every app has fetched the new key.
3. Copy the current `public.pem` to `additional/previous.pem`, put the new pair
   in place as `private.pem` and `public.pem`, and restart.
4. When the last token signed by the old key has expired, delete
   `additional/previous.pem` and `additional/next.pem`, and restart. Access tokens last 15 minutes,
   email verification links 24 hours, and signup links as long as you gave them.

```bash
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out private.pem
openssl pkey -in private.pem -pubout -out public.pem
```

A key can be RSA (2048 bits or more) or EC P-384 (`-algorithm EC -pkeyopt
ec_paramgen_curve:P-384`), and the platform signs with RS256 or ES384 to match.
It refuses to start on any other type. **Publish a P-384 key only after every
app has an SDK that understands it:** version 0.6.0 of the Python SDK stops
verifying any token when it meets a key that is not RSA, and the Node SDK
0.6.0 verifies RSA-signed tokens only.

## 10. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `prisma migrate dev` says it's "interactive" and refuses | Use `npx prisma migrate deploy` for applying; write new migration SQL by hand or run `migrate dev` in a real terminal |
| `EPERM ... query_engine-windows.dll.node` during `prisma generate` (Windows) | The running app has the engine loaded — stop the dev server, regenerate, restart |
| Turbopack: `Module not found: @evoplatform/sdk-node` with a `file:` dependency | Turbopack can't resolve `file:` symlinks outside the project root. Use a packed tarball (`npm pack` → `file:./vendor/*.tgz`) — `evo new` does this automatically |
| Login loops / `JWTSessionError: no matching decryption secret` in dev | Two Auth.js apps on localhost are sharing a session cookie (cookies ignore ports). Generated apps get a unique cookie name; if you hand-copied the template, change `evoapp.session-token` in `src/auth.ts` + `src/proxy.ts` |
| `POST /billing/*` returns 503 | Billing is unconfigured — set `STRIPE_SECRET_KEY` (+ webhook secret for `/billing/webhook`) |
| `POST /email/send` returns 503 | No SMTP anywhere in the chain — start Mailpit (`docker compose up -d mail`) or configure `/admin/smtp` |
| Passkey ceremony rejected with 403 "Unrecognized origin" | The page's origin isn't loopback and doesn't match `WEBAUTHN_BASE_DOMAINS` |
| `POST /email/send` fails with a STARTTLS error | The mail server was given a username but offers no TLS. Turn TLS on at the server, or use port 465 with `secure` |
| App can't verify tokens after platform key rotation | Apps refetch JWKS on unknown key ids automatically; if you deleted `keys/` AND restarted mid-session, users just log in again |
