# Changelog

Notable changes to evo.platform, newest first. Each entry links the pull request that made it.

Versions have five parts, `v{major}.{rc}.{beta}.{alpha}.{build}`, and the build number
advances once per release. New changes go under Unreleased in the same pull request,
and the release moves them under its version.

## Unreleased

### Added

- **sdk:** a `visitorIp` option (`visitor_ip` in Python) names the visitor an app is serving, so the platform's sign-in limit and audit log see that person rather than the app's server. The Next.js template sets it. An app that does not set it behaves as before, with one budget for all its visitors
- **auth:** a password reset or an admin-set password also removes the account's passkeys. Both forms have a box to keep them, and the API takes `keepPasskeys`

### Changed

- **auth:** the platform's own API checks the account behind an access token on every request, so deactivation, demotion, suspension and a password or email change take effect at once there. Apps still verify tokens offline
- **auth:** a deactivated account's sessions and unaccepted invites end with it, and restoring the account does not bring them back. An invite also needs its sender to still be an admin when it is accepted
- **auth:** changing an account's email address ends its sessions and any reset or verification link sent to the old address. Verification links sent before this release stop working and can be sent again
- **console:** suspending or deleting the workspace that holds the only usable platform admin is refused, and so is the second of two simultaneous demotions. The bootstrap variables now work when the only admins left cannot sign in
- **billing-only sign-in:** it applies to a workspace login that names no app, once every app has lapsed, and it no longer depends on the order of the workspace and app checks

### Fixed

- **auth:** of several refreshes of one token at the same moment, one succeeds
- **passkeys:** a sign-in answer works once, and the sign-in options look the same for every address
- **invites:** a double click on accept answers "already has an account" instead of a server error
- **tenants:** a new workspace is not given deleted apps
- **users:** erasing a person also blanks their addresses in the audit log. An unknown role or workspace id answers 404

## v0.0.1.0.50 - 2027-01-01

### Added

- **auth:** the signing key can be replaced without signing anyone out. Public keys in `KEYS_DIR/additional/` are published and accepted beside the signing key, so the next key can be known to every app before it signs, and the previous one can stay until its last token expires. The signing key may now be EC P-384 as well as RSA. An existing installation keeps its key and its key id. Steps are in docs/INSTALL.md
- **sdk:** the Node and Python SDKs choose the algorithm from the published key, accept RS256 and ES384, and skip a key type they do not know instead of failing. Update every app before publishing a key that is not RSA
- **passkeys:** a new passkey is offered ML-DSA-44, a post-quantum type, first

### Changed

- **passkeys:** Ed25519 is no longer offered for a new passkey, and P-256 is offered last. Passkeys registered earlier keep working
- **email:** a mail server that is given a username must offer TLS. The platform and the Next.js template now require it. If your server has no TLS, sends fail until it does; a relay with no username is unaffected
- **runtime:** Node 24 in the image, CI and the `engines` floors, which ML-DSA needs

## v0.0.1.0.47 - 2026-12-25

### Fixed

- **template:** **Create your company workspace** on the sign-in page is a full-width button under "No account yet?", set apart from the sign-in controls by a rule. It was a small text link ([#389](https://github.com/evomedia-net/evo.platform/pull/389))

## v0.0.1.0.46 - 2026-12-21

### Fixed

- **console:** hovering Sign out no longer shifts the header left. Its tooltip was centred on the button, ran past the window's right edge and gave the page a horizontal scrollbar while the pointer stayed. The header tooltips now line up with the button's right edge ([#387](https://github.com/evomedia-net/evo.platform/pull/387))
- **template:** the signup form asks for the password twice. It had one password box, so a typo there became the new workspace's admin password and the first sign-in failed with no clue why. A second **Confirm password** box is checked by the signup action, which answers "Passwords don't match" before anything is created, the same way the reset and change-password forms already did ([#386](https://github.com/evomedia-net/evo.platform/pull/386))

## v0.0.1.0.45 - 2026-12-21

### Fixed

- **auth:** a platform admin whose account lives in a workspace can sign in to the console with the Workspace box blank. Password reset already found that account from a blank box, so the reset succeeded and the new password was then refused as "Invalid credentials" until the workspace was typed. Console sign-in now uses the same rule as reset: platform admins only, only when exactly one workspace holds an admin with that email, and never for an app sign-in (which always names its workspace). The password, mailbox and workspace checks are unchanged ([#384](https://github.com/evomedia-net/evo.platform/pull/384))
- **template:** a local workspace with no platform id is no longer handed to the first platform sign-in that uses its slug. Such a row is left by a standalone app moving to platform mode, or predates the id column, and nothing ties it to a platform workspace but the slug. Platform signup lets anyone choose a slug, so registering the slug of an unclaimed row was enough to sign in to it and read everything stored under it. The row is now adopted only when the operator lists its slug in the new `PLATFORM_ADOPT_SLUGS` setting; any other sign-in under that slug is refused with nothing written and one server log line naming the slug, the row and the setting. **Before deploying an app that takes this change**, run `SELECT slug, name FROM "Tenant" WHERE "platformTenantId" IS NULL;` and list the slugs that are real platform workspaces, or their members are refused at their next sign-in ([#383](https://github.com/evomedia-net/evo.platform/pull/383))
- **template:** two ways one workspace's data could reach another on a shared browser, both in the Next.js template. **Unlock cookies:** unlocking Members or Passkeys stores a 15-minute platform token in a cookie that outlived sign-out, and the proxies forwarded it for whoever was signed in. An admin of one workspace unlocks Members and signs out; a person from another workspace signs in at the same browser within 15 minutes and could list the first workspace's members and add an admin to it. The proxies now use an unlock token only when it was minted for the signed-in member of the signed-in workspace, and sign-out deletes both cookies. **Sync:** a page left open on workspace A kept syncing after the browser signed in to workspace B. Its queued changes were written into B, and B's projects and tasks were pulled into the page still showing A. Every sync request now names the workspace its browser database belongs to, the server answers `409 workspace-mismatch` unless that is the signed-in workspace, and the page reloads. `tenantId` is now a required field of the sync request, so an app built on the template must ship its client and server together ([#382](https://github.com/evomedia-net/evo.platform/pull/382))

## v0.0.1.0.43 - 2026-12-17

### Fixed

- **billing:** `stripe_catalogue.py` sets each product's Stripe tax code. A catalogue product may name a `tax_code`. It is validated with every other fault, sent when the product is created, and set on a product that already exists, which a dry run reports first. Stripe accounts have Managed Payments on by default, and with it on Checkout refuses a product with no tax code. The catalogue never sent one, so every product it built could not be sold, and the first sign was a customer's failed checkout ([#376](https://github.com/evomedia-net/evo.platform/pull/376), closes [#375](https://github.com/evomedia-net/evo.platform/issues/375))

## v0.0.1.0.42 - 2026-12-17

### Fixed

- **auth:** a workspace whose trial ended, or whose payment grace closed, can still pay without emailing support. Every app's billing page needs a signed-in session, and the platform refused the sign-in outright, so a customer who did not subscribe during the 3-day trial had no way to subscribe after it. Such a workspace is now *lapsed*, not suspended: its admins sign in **billing-only** (`billing_only: true` in the access token, `user.billingOnly` in the login answer, `billingOnly: true` from `GET /members/standing`), a billing-only session cannot manage members, invites or roles, and the first refresh after the payment lands is a full session. Its other members are refused with a message naming who can fix it. A workspace or app access an operator suspended stays refused for everyone. Both SDKs are released at 0.6.0 with the new field ([#373](https://github.com/evomedia-net/evo.platform/pull/373), closes [#371](https://github.com/evomedia-net/evo.platform/issues/371))

## v0.0.1.0.41 - 2026-12-17

### Changed

- **sdk:** both SDKs are released at 0.5.0. `getMemberStanding` / `get_member_standing` reached their source in [#364](https://github.com/evomedia-net/evo.platform/pull/364) without a version bump, so 0.4.2 named two different APIs: the one published before that change and the one built after it. Every app that consumes the SDK vendors a built artifact rather than resolving it from a registry, so a version that does not change when the surface does is a version an app cannot act on. No behaviour changes with this release; it exists so that an app can state which API it holds ([#368](https://github.com/evomedia-net/evo.platform/pull/368))

### Fixed

- **billing:** **Manage billing** opens the app's own Stripe portal instead of the account default, which on a shared Stripe account was the donations page, with plan switching and address changes switched off. The platform creates each app's portal configuration the first time it is opened and rewrites it from the app's prices on every open, so a customer can switch tier or term, update their details and payment method, see invoices, and cancel at period end. `BILLING_TERMS_URL` and `BILLING_PRIVACY_URL` link terms and privacy pages from it ([#366](https://github.com/evomedia-net/evo.platform/issues/366))

## v0.0.1.0.40 - 2026-12-11

### Added

- **auth:** an app can ask whether a member it holds a session for would still be admitted. An app's own session outlives the platform tokens it was made from, so a member deactivated on the platform, or a workspace suspended there, kept working in the app until its cookie expired. `GET /members/standing`, authenticated by client credentials, answers `{ active, tenantAdmin, roles }` for one member of one workspace, using the same gates as login and refresh; every refusal is the same "not active", and a workspace the calling app is not enabled for is refused before the member is read. The SDKs gain `getMemberStanding` (Node) and `get_member_standing` (Python). The Next.js template asks at most once per member per five minutes, drops the session's workspace on "not active", keeps it when the platform gives no answer, and applies the member's current role ([#364](https://github.com/evomedia-net/evo.platform/pull/364))

### Fixed

- **template:** a platform sign-in is matched to its local workspace on the platform's workspace id, not the slug. The platform frees a slug when a workspace is purged and a later signup can choose it, so the new workspace's first sign-in was bound to the row, and the data, the old one left behind. The local Tenant now records `platformTenantId` (nullable and unique, with a migration). The slug is used only to create the row on a first sign-in or to stamp a row made before the column existed. A slug already bound to a different platform workspace is refused, nothing is written, and one server log line tells the operator why. Apps already generated from the template need the same change applied by hand ([#363](https://github.com/evomedia-net/evo.platform/pull/363))

## v0.0.1.0.34

### Changed

- **deps:** each of the four packages lists the install scripts npm 12 may run. npm 12, which the workstation now runs, runs a dependency's install script only if `allowScripts` in package.json lists it, so a local install had been skipping them: Prisma's two in `platform/` and `templates/next/`, which fetch the engines that migrations need, esbuild's binary check, and the native-binding checks of `@parcel/watcher` and unrs-resolver. Each is approved, pinned to its version where npm can pin it; `templates/next/` gets name-only entries for the three that also arrive through its linked `packages/sdk-node`. The Docker images and CI install with Node 22's own npm, which ignores the field, so they are unchanged ([#347](https://github.com/evomedia-net/evo.platform/pull/347))

## v0.0.1.0.33

### Fixed

- **deps:** the test tooling in `platform/`, `cli/` and `packages/sdk-node/` is past two moderate advisories in glob and minimatch. No Jest release has the fix yet (30.5.2 still asks for glob 13), so `overrides` entries scoped to the four packages that pull them in (`@jest/reporters`, `jest-config`, `jest-runtime`, `test-exclude`) move them to glob 14.0.6 and minimatch 11.0.9. Development only; each package runs the same test files with the same coverage, file for file ([#345](https://github.com/evomedia-net/evo.platform/pull/345))

## v0.0.1.0.32

### Added

- **containers:** the app has a health check, so the box's self-heal watcher can restart it when it stops answering (evo.hostops#47). Docker asks every 30 seconds, on the container's own loopback, and three failures in a row mark it unhealthy. It asks for the JWKS document, which is built from the signing key already in memory: no database, and every app that signs anyone in reads it. Failures do not count for the first five minutes, while `prisma migrate deploy` runs. The check runs on node, which the image is built on. Rehearsed in the running production container: the check as written passes, and the same check pointed at a closed port fails ([#341](https://github.com/evomedia-net/evo.platform/pull/341))

## v0.0.1.0.31

### Fixed

- **app:** a stop ends the app. As the first process in its container it had no handler for the stop signal, so every stop and every deploy waited out Docker's timeout and then killed it. On `SIGTERM` or `SIGINT` it now stops taking requests, disconnects from the database and exits with code 0, and the two production compose files start it under Docker's init process, which passes a stop on during the seconds at start before the app is up. Rehearsed on local Docker with ten seconds allowed: a stop took 1 second and ended with code 0, where it took 11 and ended in a kill; a stop one second after a start took 1 second with the init process and 11 without ([#336](https://github.com/evomedia-net/evo.platform/pull/336))

## v0.0.1.0.30

### Fixed

- **containers:** the app runs as uid 1000, the image's own `node` user, and holds no capability, where it ran as root with Docker's default fourteen. Its one use of root was reading the signing key: the keys belong to uid 1000 on the server and the private key is readable by its owner alone. Rehearsed on an image built from `main` with keys laid out that way: as uid 1000 with no capabilities it runs the migrations, publishes the key and signs a token with it ([#335](https://github.com/evomedia-net/evo.platform/pull/335))

## v0.0.1.0.29

### Fixed

- **containers:** the database starts as the postgres user with every capability dropped instead of starting as root, and both containers get a memory and a process ceiling and cannot gain privileges they did not start with ([#329](https://github.com/evomedia-net/evo.platform/pull/329))

## v0.0.1.0.26

### Added

- **billing:** stripe_catalogue.py builds an account's products and prices from a catalogue file, idempotently, and refuses a live run that was not spelled out ([#323](https://github.com/evomedia-net/evo.platform/pull/323))
- **docs:** docs/BILLING.md - statuses, what a customer sees, setting an app up to sell, and the test-to-live sequence ([#323](https://github.com/evomedia-net/evo.platform/pull/323))

### Fixed

- **billing:** read every price from Stripe or refuse to register it, and make a stale one repairable - a row saved before the keys arrived advertised $0.00 for a $10 plan ([#323](https://github.com/evomedia-net/evo.platform/pull/323))

## v0.0.1.0.24

### Documentation

- **changelog:** the fleet format, evo.polaris's with no date on version headings; the .txt twins underline a third-level heading with ~ ([#315](https://github.com/evomedia-net/evo.platform/pull/315))

## v0.0.1.0.23

### Maintenance

- **deps:** bump the npm-version-updates group across 4 directories with 22 updates ([#311](https://github.com/evomedia-net/evo.platform/pull/311))

## v0.0.1.0.22

### Fixed

- **tests:** the passkey challenge-token test cannot fail by chance ([#309](https://github.com/evomedia-net/evo.platform/pull/309))
- **deps:** drop sprintf-js by giving js-yaml 3 argparse 2 (no patched sprintf-js exists) ([#306](https://github.com/evomedia-net/evo.platform/pull/306))

### Maintenance

- **deps:** bump the npm-version-updates group across 4 directories with 14 updates ([#307](https://github.com/evomedia-net/evo.platform/pull/307))
- **deps:** bump the npm-security-updates group across 4 directories with 4 updates ([#305](https://github.com/evomedia-net/evo.platform/pull/305))
- **deps:** bump the npm-version-updates group across 4 directories with 7 updates ([#302](https://github.com/evomedia-net/evo.platform/pull/302))
- **deps:** bump stripe from 22.6.2 to 23.0.0 in /platform ([#303](https://github.com/evomedia-net/evo.platform/pull/303))
- **deps-dev:** bump jsdom from 27.4.0 to 30.1.2 in /templates/next ([#304](https://github.com/evomedia-net/evo.platform/pull/304))
- **deps:** upgrade the platform to NestJS 12 ([#301](https://github.com/evomedia-net/evo.platform/pull/301))
- **deps:** bump the npm-version-updates group across 4 directories with 10 updates ([#293](https://github.com/evomedia-net/evo.platform/pull/293))
- **ci:** re-run a test run once when a job in it times out ([#299](https://github.com/evomedia-net/evo.platform/pull/299))
- **ci:** stop a hung test run after 5-10 minutes instead of GitHub's 6 hours ([#298](https://github.com/evomedia-net/evo.platform/pull/298))

## v0.0.1.0.21

### Maintenance

- **deps:** @nestjs/schematics 11 -> 12, which means TypeScript 6 ([#291](https://github.com/evomedia-net/evo.platform/pull/291))
- **deps:** @simplewebauthn/server 13 -> 14, and read stored transports as the strings they are ([#290](https://github.com/evomedia-net/evo.platform/pull/290))
- **deps:** bump the npm-security-updates group across 2 directories with 3 updates ([#289](https://github.com/evomedia-net/evo.platform/pull/289))
- **deps:** bump the npm-version-updates group across 4 directories with 8 updates ([#286](https://github.com/evomedia-net/evo.platform/pull/286))
- **deps:** bump multer ([#287](https://github.com/evomedia-net/evo.platform/pull/287))
- **deps:** bump dotenv from 16.6.1 to 18.0.1 in /platform ([#281](https://github.com/evomedia-net/evo.platform/pull/281))
- **deps-dev:** bump @nestjs/cli from 11.0.24 to 12.0.3 in /platform ([#283](https://github.com/evomedia-net/evo.platform/pull/283))
- **deps:** bump dotenv from 17.4.2 to 18.0.1 in /templates/next ([#285](https://github.com/evomedia-net/evo.platform/pull/285))

## v0.0.1.0.20

### Fixed

- **ci:** test on the Node version production runs, and keep every declaration of it in step ([#277](https://github.com/evomedia-net/evo.platform/pull/277))
- **backup:** the header check rejected good dumps under pipefail ([#262](https://github.com/evomedia-net/evo.platform/pull/262))
- **backup:** docker exec has no -T flag ([#261](https://github.com/evomedia-net/evo.platform/pull/261))
- **backup:** call the script with bash, not by its execute bit ([#260](https://github.com/evomedia-net/evo.platform/pull/260))
- **repo:** pin line endings, so shell scripts reach the server able to run ([#259](https://github.com/evomedia-net/evo.platform/pull/259))
- **backup:** stop producing empty backups, and keep the schedule in the repo ([#258](https://github.com/evomedia-net/evo.platform/pull/258))

### Maintenance

- **deps:** hold TypeScript majors until ts-jest can accept one ([#278](https://github.com/evomedia-net/evo.platform/pull/278))
- **deps-dev:** bump @types/node from 22.20.2 to 26.6.0 in /cli ([#270](https://github.com/evomedia-net/evo.platform/pull/270))
- **deps-dev:** bump @types/node in /packages/sdk-node ([#273](https://github.com/evomedia-net/evo.platform/pull/273))
- **deps-dev:** bump @types/node from 22.20.2 to 26.6.0 in /platform ([#274](https://github.com/evomedia-net/evo.platform/pull/274))
- **deps-dev:** bump jest and @types/jest in /packages/sdk-node ([#271](https://github.com/evomedia-net/evo.platform/pull/271))
- **deps-dev:** bump jest and @types/jest in /cli ([#268](https://github.com/evomedia-net/evo.platform/pull/268))
- **deps:** bump the npm-version-updates group across 1 directory with 5 updates ([#267](https://github.com/evomedia-net/evo.platform/pull/267))
- point the SWAG-Estimates cross-references at ProvenSheet ([#265](https://github.com/evomedia-net/evo.platform/pull/265))
- retire the SmartPlant EHS name from public cross-references (and fix two dead paths) ([#263](https://github.com/evomedia-net/evo.platform/pull/263))

## v0.0.1.0.19

### Added

- **release:** cut a release from the Actions tab instead of by hand ([#254](https://github.com/evomedia-net/evo.platform/pull/254))

### Fixed

- **release:** stop at the branch — the org forbids Actions opening pull requests ([#256](https://github.com/evomedia-net/evo.platform/pull/256))
- **release:** cut the release through a pull request, not a push to main ([#255](https://github.com/evomedia-net/evo.platform/pull/255))

## v0.0.1.0.18

### Documentation

- **install:** say where a user actually meets the password policy ([#252](https://github.com/evomedia-net/evo.platform/pull/252))

### Maintenance

- attribution headers, package metadata and a README byline before the flip ([#251](https://github.com/evomedia-net/evo.platform/pull/251))

## v0.0.1.0.17

### Fixed

- **deps:** keep majors out of the grouped version updates ([#247](https://github.com/evomedia-net/evo.platform/pull/247))

### Maintenance

- **test:** migrate templates/next to vitest 5, and close the two gaps its stricter counting exposed ([#249](https://github.com/evomedia-net/evo.platform/pull/249))
- **deps:** bump the npm-version-updates group across 2 directories with 3 updates ([#248](https://github.com/evomedia-net/evo.platform/pull/248))

## v0.0.1.0.16

### Maintenance

- **deps:** bump the actions-version-updates group with 4 updates ([#235](https://github.com/evomedia-net/evo.platform/pull/235))
- **deps:** patch the service's Prisma-supplied transitives too ([#244](https://github.com/evomedia-net/evo.platform/pull/244))
- **deps:** patch the template's Prisma-supplied transitives ([#242](https://github.com/evomedia-net/evo.platform/pull/242))
- **deps:** patch the Node SDK's build-time dependencies ([#240](https://github.com/evomedia-net/evo.platform/pull/240))
- **deps:** patch the CLI's build-time dependencies ([#239](https://github.com/evomedia-net/evo.platform/pull/239))
- **deps:** patch the service's shipping dependencies (nodemailer, qs, multer) ([#238](https://github.com/evomedia-net/evo.platform/pull/238))
- **deps:** bump next, nodemailer and vitest together, and group Dependabot so lockfiles regenerate whole ([#234](https://github.com/evomedia-net/evo.platform/pull/234))

## v0.0.1.0.15

### Maintenance

- **repo:** add issue forms and a pull-request template ([#226](https://github.com/evomedia-net/evo.platform/pull/226))

## v0.0.1.0.14

### Maintenance

- **template:** templates/next reaches 100% statements — pages, components and hooks (#204 step 3), plus three UI bugs found on the way ([#223](https://github.com/evomedia-net/evo.platform/pull/223))
- **email:** prove all three SMTP resolution branches, as #51 asked ([#220](https://github.com/evomedia-net/evo.platform/pull/220))

## v0.0.1.0.13

### Added

- **version:** report the build version at GET /api/build-version ([#217](https://github.com/evomedia-net/evo.platform/pull/217))

### Maintenance

- **template:** cover every API route handler at the branch level ([#215](https://github.com/evomedia-net/evo.platform/pull/215))
- **template:** cover lib, auth, and sync at the branch level; fix whitespace-only passwords (#204 step 1) ([#214](https://github.com/evomedia-net/evo.platform/pull/214))

## v0.0.1.0.12

### Maintenance

- **template:** browser tests for the auth screens in CI — and the two fleet-rule violations they found (#208, #209) ([#210](https://github.com/evomedia-net/evo.platform/pull/210))
- run sdk-node's integration script against a live platform on every PR ([#206](https://github.com/evomedia-net/evo.platform/pull/206))
- **template:** measure templates/next coverage - 12% of statements, every file counted ([#205](https://github.com/evomedia-net/evo.platform/pull/205))
- **sdk-node:** cover every function - 37.5% of functions to 100% on every metric ([#203](https://github.com/evomedia-net/evo.platform/pull/203))
- **cli:** cover evo new and evo register end to end - 34% to 100% ([#202](https://github.com/evomedia-net/evo.platform/pull/202))

## v0.0.1.0.11

### Documentation

- drop the MVP roadmap section from the platform README ([#195](https://github.com/evomedia-net/evo.platform/pull/195))
- move mvp.md out of the repo before it goes public ([#194](https://github.com/evomedia-net/evo.platform/pull/194))

### Maintenance

- **repo:** open-source readiness — .txt twins generated and CI-gated, code of conduct, NiceGUI placeholder removed ([#193](https://github.com/evomedia-net/evo.platform/pull/193))

## v0.0.1.0.10

### Added

- **template:** signing out deletes the tenant's browser database ([#190](https://github.com/evomedia-net/evo.platform/pull/190))
- **template:** the standalone reset link carries its token in the fragment ([#189](https://github.com/evomedia-net/evo.platform/pull/189))
- **passkeys:** ceremonies require user verification by default ([#188](https://github.com/evomedia-net/evo.platform/pull/188))
- **sdk:** an unknown kid refetches the JWKS at most once per quiet interval, in both SDKs ([#187](https://github.com/evomedia-net/evo.platform/pull/187))
- **security:** helmet with a self-only Content-Security-Policy, HSTS in production, no inline script ([#183](https://github.com/evomedia-net/evo.platform/pull/183))
- **auth:** a revoked refresh token coming back ends the whole token family ([#182](https://github.com/evomedia-net/evo.platform/pull/182))
- **email:** per-app send quota on POST /email/send, 429 and audited on breach ([#181](https://github.com/evomedia-net/evo.platform/pull/181))

### Fixed

- **cli:** evo new runs npm without a shell, and --password warns ([#191](https://github.com/evomedia-net/evo.platform/pull/191))
- **invites:** the invite email names the platform by its configured brand ([#184](https://github.com/evomedia-net/evo.platform/pull/184))
- **audit:** POST /events requires the app-tenant relationship and stores app events under the app's namespace ([#180](https://github.com/evomedia-net/evo.platform/pull/180))
- **tenant:** a platform admin's in-tenant row is out of reach of tenant-admin mutations ([#179](https://github.com/evomedia-net/evo.platform/pull/179))
- **auth:** validate signup-link expiry and checkout quantity, 409 on slug races, uniform 401, client-keyed recovery budgets ([#178](https://github.com/evomedia-net/evo.platform/pull/178))
- **hygiene:** dockerignore, loopback dev ports, prod env example names, env-based screenshot credentials ([#177](https://github.com/evomedia-net/evo.platform/pull/177))

### Documentation

- **security:** state what client credentials can and cannot do ([#186](https://github.com/evomedia-net/evo.platform/pull/186))

### Maintenance

- **ci:** read-only token and SHA-pinned actions ([#185](https://github.com/evomedia-net/evo.platform/pull/185))

## v0.0.1.0.9

### Fixed

- **ci:** add templates/next to CI, and stop building the SDK inside a consumer install ([#151](https://github.com/evomedia-net/evo.platform/pull/151))

## v0.0.1.0.8

### Fixed

- **ci:** build and test packages/sdk-python, whose 40 tests never ran ([#149](https://github.com/evomedia-net/evo.platform/pull/149))

## v0.0.1.0.7

### Added

- **sdk:** let AskAi assert the asking user, so evo-ai memory is per person ([#145](https://github.com/evomedia-net/evo.platform/pull/145))

### Maintenance

- **sdk:** release 0.4.1 — AskAi userId support ([#146](https://github.com/evomedia-net/evo.platform/pull/146))
- cover the admin surface and auth/passkey controllers — 83.4% → 90.1% ([#144](https://github.com/evomedia-net/evo.platform/pull/144))

## v0.0.1.0.6

### Added

- **billing:** Stripe mode awareness, a go-live readiness report, and per-tenant revenue ([#143](https://github.com/evomedia-net/evo.platform/pull/143))

### Fixed

- **security:** close the passkey enumeration oracle and the template's frozen session role (#140) ([#142](https://github.com/evomedia-net/evo.platform/pull/142))

## v0.0.1.0.4

### Added

- **brand:** serve brand identity to apps, so a fleet rename is one edit ([#111](https://github.com/evomedia-net/evo.platform/pull/111))
- **template:** account recovery for the Next.js starter ([#110](https://github.com/evomedia-net/evo.platform/pull/110))
- **console:** a real editor for email copy, and labels that are not clipped ([#109](https://github.com/evomedia-net/evo.platform/pull/109))
- **email:** platform-level editable copy for every message it sends ([#107](https://github.com/evomedia-net/evo.platform/pull/107))
- **billing:** apps sell any number of priced tiers (monthly/annual/one-time), with a collapsible console ([#99](https://github.com/evomedia-net/evo.platform/pull/99))
- **console:** Forgot password is a button, not a link ([#98](https://github.com/evomedia-net/evo.platform/pull/98))
- **billing:** entitlement endpoint + scope billing calls to the calling app's own tenants ([#94](https://github.com/evomedia-net/evo.platform/pull/94))
- **auth:** POST /auth/workspaces - email an address its workspace list ([#92](https://github.com/evomedia-net/evo.platform/pull/92))
- **console:** edit app callback URLs and rename a workspace ([#88](https://github.com/evomedia-net/evo.platform/pull/88))
- **admin-ui:** Revenue page — charts, whose-fault stale banner, CSV ([#64](https://github.com/evomedia-net/evo.platform/pull/64))
- **sdk-python:** implement the Python SDK, mirrored with sdk-node ([#62](https://github.com/evomedia-net/evo.platform/pull/62))
- **revenue:** operator revenue analytics, pulled from Stripe with the outage classified ([#58](https://github.com/evomedia-net/evo.platform/pull/58))
- **admin:** app delete/restore/purge, and wire up the purge and export the console never exposed ([#46](https://github.com/evomedia-net/evo.platform/pull/46))
- **admin-ui:** reveal toggle on the sign-in password, and a forgot-password link ([#45](https://github.com/evomedia-net/evo.platform/pull/45))
- **users:** let platform admins change a user's email address ([#42](https://github.com/evomedia-net/evo.platform/pull/42))
- **brand:** put the mini mark in front of the copyright line ([#39](https://github.com/evomedia-net/evo.platform/pull/39))
- **admin-ui:** show "© {year} Evomedia.net LLC. All rights reserved." on every page ([#33](https://github.com/evomedia-net/evo.platform/pull/33))
- **auth:** replace composition-rule password policy with the NIST/OWASP Standard ([#32](https://github.com/evomedia-net/evo.platform/pull/32))
- **auth:** replace composition-rule password policy with the NIST/OWASP Standard ([#31](https://github.com/evomedia-net/evo.platform/pull/31))
- **sdk:** audience check in verifyToken - reject tokens minted for other apps ([#30](https://github.com/evomedia-net/evo.platform/pull/30))
- **platform:** per-app autoEnroll flag - opt out of new-tenant auto-enablement ([#29](https://github.com/evomedia-net/evo.platform/pull/29))
- **sdk:** add AskAi client so apps stop hand-rolling the evo-ai HTTP call ([#26](https://github.com/evomedia-net/evo.platform/pull/26))
- **platform:** rate limiting, first-boot admin bootstrap, evo register CLI (Phase 7) ([#15](https://github.com/evomedia-net/evo.platform/pull/15))
- **platform:** per-app Stripe billing drives app enablement (Phase 6) ([#14](https://github.com/evomedia-net/evo.platform/pull/14))
- **platform:** self-service signup behind SIGNUP_MODE (Phase 5) ([#13](https://github.com/evomedia-net/evo.platform/pull/13))
- **platform:** invites — emailed accept links replace temporary passwords ([#12](https://github.com/evomedia-net/evo.platform/pull/12))
- **platform:** email verification gate + self-service password reset ([#11](https://github.com/evomedia-net/evo.platform/pull/11))
- **platform:** tenant admins with /tenant/* member management (Layer 2) ([#10](https://github.com/evomedia-net/evo.platform/pull/10))
- **platform:** per-app tenant enablement (Layer 1) ([#9](https://github.com/evomedia-net/evo.platform/pull/9))
- **admin-ui:** New User as a collapsible overlay, matching New Tenant ([#7](https://github.com/evomedia-net/evo.platform/pull/7))
- **admin-ui:** New User as a collapsible overlay ([#6](https://github.com/evomedia-net/evo.platform/pull/6))
- **users:** person profile — first/last name + phone ([#3](https://github.com/evomedia-net/evo.platform/pull/3))
- **tenant:** company profile + New Tenant overlay ([#4](https://github.com/evomedia-net/evo.platform/pull/4))
- **platform:** data lifecycle - tenant export, purge (erasure), retention sweeps ([#2](https://github.com/evomedia-net/evo.platform/pull/2))
- **platform:** built-in admin console ([#1](https://github.com/evomedia-net/evo.platform/pull/1))
- **cli:** evo new - scaffold, rename identities, vendor SDK, secrets, checklist
- **templates:** extract evo-app-next - offline-first multi-tenant Next.js starter
- **sdk-node:** forward browser Origin on passkey options calls for server-side proxies
- **billing:** Stripe subscriptions - checkout, portal, webhook sync, 7-day grace
- **auth:** per-user passkey (WebAuthn) registration and login
- **platform:** bundled Mailpit SMTP so email works out of the box in dev
- **sdk-node:** Node SDK - local JWKS verification, auth proxy, events, email
- **platform:** platform service v1 - tenants, users, auth/JWKS, apps, audit, email

### Changed

- Reapply "chore(deps): Prisma 6 -> 7 across platform and the next template - co…" (#68) ([#69](https://github.com/evomedia-net/evo.platform/pull/69))
- Revert "chore(deps): Prisma 6 -> 7 across platform and the next template - co…" ([#68](https://github.com/evomedia-net/evo.platform/pull/68))

### Fixed

- **security:** require an app-tenant relationship before /email/send uses a tenant relay ([#134](https://github.com/evomedia-net/evo.platform/pull/134))
- **security:** both SDKs reject single-purpose tokens and require a bound audience ([#135](https://github.com/evomedia-net/evo.platform/pull/135))
- **security:** production refuses to start on the default SECRET_KEY ([#136](https://github.com/evomedia-net/evo.platform/pull/136))
- **security:** the template's password-change path enforces the password policy (#128) ([#137](https://github.com/evomedia-net/evo.platform/pull/137))
- **security:** session gates, session revocation, CSV injection, SMTP default index (#129) ([#138](https://github.com/evomedia-net/evo.platform/pull/138))
- **security:** trust the proxy by default in production, so the audit log records the client ([#133](https://github.com/evomedia-net/evo.platform/pull/133))
- **security:** key local users on the platform identity, bind the session to the workspace signed into ([#130](https://github.com/evomedia-net/evo.platform/pull/130))
- **security:** the workspace-lookup email takes its sender and link from the registry ([#131](https://github.com/evomedia-net/evo.platform/pull/131))
- **console:** the brand example is indented like a saved record ([#119](https://github.com/evomedia-net/evo.platform/pull/119))
- **console:** the brand example names the app you are looking at ([#118](https://github.com/evomedia-net/evo.platform/pull/118))
- **ui:** the admin header never scrolls away ([#117](https://github.com/evomedia-net/evo.platform/pull/117))
- **docs:** the console screenshots belong to evo.docs, not this repo ([#116](https://github.com/evomedia-net/evo.platform/pull/116))
- **admin-ui:** brand placeholder read as saved config, not an example ([#114](https://github.com/evomedia-net/evo.platform/pull/114))
- **template:** give a member's name and email their own line ([#113](https://github.com/evomedia-net/evo.platform/pull/113))
- **auth:** recovery names the product and returns the user to it ([#105](https://github.com/evomedia-net/evo.platform/pull/105))
- **billing:** acknowledge webhooks naming an unknown tenant instead of 500ing ([#101](https://github.com/evomedia-net/evo.platform/pull/101))
- **console:** stop telling platform admins to leave the workspace blank ([#97](https://github.com/evomedia-net/evo.platform/pull/97))
- **template:** resolve platform mode at request time on the login page ([#90](https://github.com/evomedia-net/evo.platform/pull/90))
- **auth:** show/hide toggle on the hosted reset and invite password fields ([#86](https://github.com/evomedia-net/evo.platform/pull/86))
- **config:** refuse to boot in production with a localhost PUBLIC_BASE_URL ([#85](https://github.com/evomedia-net/evo.platform/pull/85))
- **auth:** reset page rejected valid passphrases (stale composition rule) + tenant-homed admin reset lookup ([#83](https://github.com/evomedia-net/evo.platform/pull/83))
- **console:** let a tenant-homed platform admin sign in and reset a password ([#81](https://github.com/evomedia-net/evo.platform/pull/81))
- **template:** enforce the NIST/OWASP password policy on standalone signup ([#79](https://github.com/evomedia-net/evo.platform/pull/79))
- **deps:** patch Auth.js critical, Next middleware bypass, nodemailer SMTP injection in the Next template ([#76](https://github.com/evomedia-net/evo.platform/pull/76))
- **docs:** paint flow-diagram step badges over the arrow lines ([#74](https://github.com/evomedia-net/evo.platform/pull/74))
- **revenue:** platform could not boot - optional Stripe param lacked @Optional() ([#66](https://github.com/evomedia-net/evo.platform/pull/66))
- **admin-ui:** footer spaces survive the flex container ([#60](https://github.com/evomedia-net/evo.platform/pull/60))
- **apps:** app updates are audited — autoEnroll changes were leaving no trace ([#59](https://github.com/evomedia-net/evo.platform/pull/59))
- **deps:** clear all npm advisories and drop the deprecated test tooling ([#56](https://github.com/evomedia-net/evo.platform/pull/56))
- **seed:** seeded accounts could not log in (no emailVerifiedAt) ([#53](https://github.com/evomedia-net/evo.platform/pull/53))
- **console:** mask + confirm new-user password, suggest roles, verify Stripe price ([#55](https://github.com/evomedia-net/evo.platform/pull/55))
- **users:** close the platform-level duplicate-email hole and guard the last admin ([#50](https://github.com/evomedia-net/evo.platform/pull/50))
- **deploy:** apply Prisma migrations on container start ([#49](https://github.com/evomedia-net/evo.platform/pull/49))
- **auth:** show the password rules that are actually enforced ([#47](https://github.com/evomedia-net/evo.platform/pull/47))
- **admin-ui:** darken light-theme --muted to clear WCAG AA on every surface ([#35](https://github.com/evomedia-net/evo.platform/pull/35))
- **guides:** repair Windows-breaking setup commands and warn about no Docker GPU on macOS ([#27](https://github.com/evomedia-net/evo.platform/pull/27))
- **template:** compute invite expiry at fetch time — render must stay pure ([#17](https://github.com/evomedia-net/evo.platform/pull/17))
- **admin-ui:** badges never wrap - fixes the SMTP status pill turning into a blob

### Documentation

- name the platform's real consumers - ProvenSheet, CivilCode, DocketMail ([#121](https://github.com/evomedia-net/evo.platform/pull/121))
- **console:** a screenshot tour of all seven sections, and the script that makes it ([#115](https://github.com/evomedia-net/evo.platform/pull/115))
- describe the platform that exists, not the one designed in July ([#112](https://github.com/evomedia-net/evo.platform/pull/112))
- **rename:** fleet rename runbook, and let a self-hosted instance sign its own mail ([#108](https://github.com/evomedia-net/evo.platform/pull/108))
- **readme:** embed the three flow diagrams on the repo front page ([#72](https://github.com/evomedia-net/evo.platform/pull/72))
- sequence diagrams for the three core flows, with explicit direction semantics ([#71](https://github.com/evomedia-net/evo.platform/pull/71))
- **guides:** split the Ask AI guides into evo-ai; this repo documents the platform only ([#28](https://github.com/evomedia-net/evo.platform/pull/28))
- **guides:** add data-connection guide explaining indexing, not training ([#23](https://github.com/evomedia-net/evo.platform/pull/23))
- **guides:** add air-gapped install procedure and index for the five customer guides ([#25](https://github.com/evomedia-net/evo.platform/pull/25))
- **guides:** add Ask AI install guide covering the cloud-vs-local model decision ([#22](https://github.com/evomedia-net/evo.platform/pull/22))
- **guides:** add Ask AI integration guide covering the three client patterns ([#24](https://github.com/evomedia-net/evo.platform/pull/24))
- **guides:** add customer self-hosting guide, retiring DEPLOY.md into it ([#21](https://github.com/evomedia-net/evo.platform/pull/21))
- point signup guide at docs.evomedia.net (single source of truth) ([#18](https://github.com/evomedia-net/evo.platform/pull/18))
- step-by-step signup user guide (workspace creation through billing) ([#16](https://github.com/evomedia-net/evo.platform/pull/16))
- install guide, pitch copy, README status to working v1

### Maintenance

- **deploy:** track the production compose file, ignore coverage and local notes ([#141](https://github.com/evomedia-net/evo.platform/pull/141))
- **sdk:** make both SDKs registry-publishable, at 0.4.0 ([#120](https://github.com/evomedia-net/evo.platform/pull/120))
- **sdk:** 0.3.0 — the release that added entitlement and price listing ([#102](https://github.com/evomedia-net/evo.platform/pull/102))
- point repo URLs at evomedia-net/evo.* ([#95](https://github.com/evomedia-net/evo.platform/pull/95))
- **build:** run prisma generate on postinstall so a fresh checkout compiles ([#75](https://github.com/evomedia-net/evo.platform/pull/75))
- add Evomedia.net header (repo URL, author, MIT) to all 174 source files ([#70](https://github.com/evomedia-net/evo.platform/pull/70))
- **deps:** Prisma 6 -> 7 across platform and the next template - config file, pg adapter, lazy template client (verified boot + login) ([#67](https://github.com/evomedia-net/evo.platform/pull/67))
- open-source readiness - security policy, contributing guide, accurate scope ([#38](https://github.com/evomedia-net/evo.platform/pull/38))
- **docs:** add screenshot capture scripts for console and member flows ([#19](https://github.com/evomedia-net/evo.platform/pull/19))
- **platform:** CI, backups, and production deploy artifacts ([#8](https://github.com/evomedia-net/evo.platform/pull/8))
- MIT license ([#5](https://github.com/evomedia-net/evo.platform/pull/5))
- repo scaffold - README, architecture docs, template contract, mvp
