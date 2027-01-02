evo-app-next
============

EvoPlatform's Next.js starter. Multi-tenant, offline-first, standalone by default,
platform mode with one env flag. Extracted from a production app (ProvenSheet) — every
pattern here has shipped.

Quickstart (standalone — no platform needed)
--------------------------------------------
    cp .env.example .env          # set AUTH_SECRET
    docker compose up -d          # Postgres on :5446
    npm install
    npx prisma migrate deploy && npx prisma generate
    npm run db:seed               # demo@example.com (fictional data only)
    npm run dev                   # http://localhost:4180

Sign up creates a workspace (Tenant + OWNER Membership); everything is tenant-scoped.

Platform mode
-------------

Uncomment the PLATFORM_* block in .env. Login (password + passkeys) is then delegated
to the EvoPlatform service; local Tenant/User/Membership rows are JIT-provisioned from
verified JWT claims; email routes through the platform. Remove the flag and the app is
standalone again — same build.

Identity in platform mode is platformUserId, not the email address. The platform
scopes accounts per workspace (@@unique([tenantId, email])), so one address is a
different person, with a different password, in each workspace. Local rows are keyed on
the access token's sub; email stays unique only among standalone accounts, via a
partial index. The session is bound to the workspace that was actually authenticated
against — never resolved from the user's other memberships.

A workspace is platformTenantId, not its slug. The platform frees a slug when its
workspace is purged, and a later signup may choose it, so a slug match alone says nothing
about whose data a local row holds. A sign-in is matched to the local Tenant on the
access token's tenant_id. The slug is used only to create the row on a workspace's
first sign-in, or to stamp the id on a row made before the column existed when you
have listed that slug in PLATFORM_ADOPT_SLUGS.

If the slug is already bound to a different platform workspace, the sign-in is refused
and the server logs one line starting [platform] sign-in refused, naming the slug, the
local tenant and both ids. Nothing is adopted or renamed for you, because the old row's
data is yours to decide on. To let the new workspace in, delete the old local Tenant
row and its data, or give it another slug; the next sign-in then creates a fresh row.

A local workspace with no platform id is adopted only when you list its slug. Such a
row comes from before the column existed, or from a standalone app moving to platform
mode. Platform signup lets anyone choose a slug, so adopting on a slug match alone gave
the row, and everything stored under it, to whoever registered that slug first. Set
PLATFORM_ADOPT_SLUGS to the slugs you know are the same workspace on both sides,
comma-separated (PLATFORM_ADOPT_SLUGS=acme,northwind). The next sign-in under a listed
slug stamps the row with the platform id, and from then on only that platform workspace
matches it; the slug can come off the list afterwards. A sign-in under an unlisted slug
is refused and logs [platform] sign-in refused, naming the slug, the local tenant and
the setting. To find the rows this applies to:
SELECT slug, name FROM "Tenant" WHERE "platformTenantId" IS NULL;

An open session follows the platform, not only the sign-in. The local rows record
what the platform said when the member signed in. So that a member deactivated on the
platform, or a workspace suspended there, does not keep a working session until the
cookie expires, the app asks the platform whether the member would still be admitted
(GET /members/standing, with the app's client credentials) and drops the session's
workspace scope on a "not active" answer. The same answer carries the member's current
role, which is applied to the local membership as at sign-in (OWNER is left alone).

The answer is remembered per member for five minutes in the server process
(STANDING_TTL_MS in src/lib/platform.ts), which is the longest an ended membership
stays usable. Only an explicit "not active" ends a session. If the platform is
unreachable, slow, or too old to have the route, the session carries on and the server
logs a line starting [platform] member standing. "Not active" is everything a fresh
sign-in would be refused for.

When a trial or a grace period ends, the platform still admits the workspace's admins,
billing-only. The app then shows them the billing card in place of every page, and
every API route answers 403 billing-only unless it calls
requireApiSession({ allowBillingOnly: true }), which only the routes for paying do. The
platform is asked again every ten seconds in that state, so the app opens as soon as the
payment lands. Changes made offline wait in the browser until then.

In standalone mode a changed or reset password ends the account's other sessions within a
minute (User.sessionVersion).

Offline-first sync (the flagship)
---------------------------------

- Reads come from a per-tenant Dexie (IndexedDB) replica — instant, works offline.
- Writes hit Dexie plus an append-only outbox; UI never waits on the network.
- The sync client drains the outbox to /api/sync and pulls changes by rowVersion
  cursor (one global Postgres sequence, trigger-assigned; see the init migration).
- Conflicts: server-receive-order last-write-wins. Deletes are tombstones. Stale clients
  past the GC horizon get resyncRequired and re-pull from scratch. If you add a job that
  purges tombstones, record the highest purged rowVersion in SyncGcHorizon.
- Each change in a batch is saved on its own. One the database refuses is dropped from the
  queue and the sync button says so; the others are stored.
- A project that is edited on one device after another deleted it comes back on both, with
  its tasks.
- Multi-tab safe (Web Locks), mid-flight edits never clobbered (outbox coalescing).
- Every sync request names the workspace its browser database belongs to, and the
  server answers 409 workspace-mismatch unless that is the signed-in workspace. A page
  left open on one workspace reloads itself once the browser signs in to another, and
  its queued changes wait for the next sign-in to their own workspace.

Replace the example domain
--------------------------

Project + Task exist to show the pattern (client-generated ids, tenant scoping,
tombstones, rowVersion). To adapt: rename the models (keep the last four columns + the
trigger), update src/lib/sync/protocol.ts / server.ts / client.ts /
offline/tenantDb.ts field maps, and copy src/lib/data/projects.ts for your writes.

Layout
------
    prisma/                schema + hand-written init migration (sync trigger lives here)
    src/auth.ts            Auth.js v5, dual-mode credentials + passkey provider
    src/proxy.ts           optimistic cookie redirects (enforcement is in the DAL)
    src/lib/auth/          password hashing, DAL, reset tokens, cross-screen handoff
    src/lib/platform.ts    EvoPlatform SDK + JIT provisioning (platform mode)
    src/lib/sync/          wire protocol, server apply/pull, client drain loop
    src/lib/offline/       per-tenant Dexie db + outbox
    src/lib/data/          local-first write layer (the pattern to copy)
    src/lib/audit.ts       app audit trail (+ platform push in platform mode)
    src/lib/email/         mailer: platform → local SMTP → logged no-op
    src/app/api/sync/      the sync endpoint (advisory lock + GC horizon)
    src/app/api/platform/  passkey proxies (sudo-mode management)
    src/app/(auth)/        login, signup, and the three recovery screens
    src/lib/product.ts     PRODUCT_NAME — rename your app here

Tests
-----

npm test — outbox semantics (fake-indexeddb), password hashing and policy, the
recovery actions (both modes), and proxy route protection. The sync server logic is
exercised end-to-end by the app; add DB-backed tests as your domain grows.

Account recovery
----------------

Three screens, all reachable signed-out (they are in the proxy's PUBLIC_PATHS — a
recovery page behind the sign-in redirect is one nobody can reach):

| Route | Standalone | Platform mode |
| --- | --- | --- |
| /forgot-password | mails a local one-hour token | delegates to the platform, which mails its own link |
| /reset-password | completes the reset, then signs in | explains the link belongs to the platform's page |
| /forgot-workspace | says there is only one workspace | asks the platform to email the list |

Three things here are deliberate and worth keeping if you edit them:

- The answer never depends on whether the account exists. Same copy, same code
  path — otherwise the form becomes a way to enumerate your users.
- The workspace slug is sent with the platform lookup. Without it the platform
  searches platform-level accounts only, so tenant users silently get no mail.
- A failed auto-sign-in after a reset renders as a form message. The password is
  already changed at that point; a 500 there sends people back to reset it again.

Email and workspace carry across all the auth screens via sessionStorage
(src/lib/auth/useAuthHandoff.ts) so nobody retypes an address they just entered.
Passwords are never stored there.

Not included (yet)
------------------

Invites (in platform mode the platform provides them), tombstone GC script, tenant
settings admin UI (model exists).
