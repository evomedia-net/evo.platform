evoplatform-sdk (Python)
========================

Python SDK for EvoPlatform, mirrored method-for-method with
@evoplatform/sdk-node (https://github.com/evomedia-net/evo.platform/tree/main/packages/sdk-node). Verifies platform-issued JWTs
locally (cached JWKS — no per-request platform call), proxies auth, and
exposes the client-credential services (billing, email, events) plus the
Ask AI client for evo-ai.

Synchronous by design: the consuming apps call it from blocking service code
(DocketMail runs it inside FastAPI def endpoints, which execute on a worker
thread).

Install
-------
    pip install evoplatform-sdk

From a checkout of this repo:
    pip install ./packages/sdk-python

Setup
-----
    from evoplatform_sdk import EvoPlatform

    platform = EvoPlatform(
        os.environ["PLATFORM_URL"],            # e.g. https://platform.example.com
        client_id=os.environ["EVO_CLIENT_ID"],         # from the platform admin
        client_secret=os.environ["EVO_CLIENT_SECRET"], # server-side only
    )

Pass visitor_ip, a function that answers the address of the visitor being served
as your own proxy recorded it. The platform limits sign-in attempts by address, and
without this it sees only your server, so one visitor can use up the budget for all
of them.

Verifying requests
------------------
    claims = platform.verify_token(bearer_token)
    # claims["tenant_id"], claims["tenant_slug"], claims["roles"], claims["platform_admin"]

The JWKS is fetched once and cached (default 10 min). An unknown kid
triggers a re-fetch, so platform key rotation needs no app redeploys.

When the client is configured with a client_id, a token minted for a
different app is rejected — pass audience=False to opt out for the rare
case of deliberately inspecting foreign tokens.

Auth proxy (apps that render their own login form)
--------------------------------------------------
    session = platform.login(tenant_slug=slug, email=email, password=password)
    # -> {"accessToken", "refreshToken", "expiresIn", "user"} — store httpOnly
    nxt = platform.refresh(session["refreshToken"])  # rotates
    platform.logout(nxt["refreshToken"])

Email verification, password reset, passkeys (WebAuthn), tenant member and
invite management all mirror sdk-node — same endpoints, snake_case
parameters, camelCase on the wire.

Member standing (client credentials)
------------------------------------

Your app's own session outlives the access token it was created from. Without a
check, a member deactivated on the platform, or a workspace suspended there, keeps
working in your app until that session ends.
    standing = platform.get_member_standing(
        tenant_id=claims["tenant_id"],  # the workspace the session was signed into
        user_id=claims["sub"],          # the platform's user id
    )
    # {"active", "tenantAdmin", "roles"}
    if not standing["active"]:
        end_the_session()

active is the login door asked without a password: the member is in that workspace
and not deactivated, the workspace is usable, and your app is enabled for it. Every
refusal is the same active: False, with no reason, and a workspace your app is not
enabled for answers the same way. tenantAdmin and roles are the member's current
authority on your app, so a demotion can be applied without a new sign-in.

Ask on an interval per open session (a few minutes is plenty), not per request: each
call verifies your client secret. Only active: False ends a session. A raised
PlatformError (status 0 or 504 when the platform cannot be reached, 404 from a
platform older than this route) is no answer; keep the session and ask again later.

Billing (client credentials)
----------------------------
    prices = platform.list_prices()
    # [{"stripeProductId", "stripePriceId", "productName", "tier", "unitAmount",
    #   "currency", "interval", "intervalCount", "trialDays"}] - cheapest first.

    ent = platform.get_entitlement(tenant_id=tenant_id)
    # {"enabled", "status", "plan", "trialEndsAt", "graceUntil", "daysLeft"}
    # enabled mirrors the login gate; daysLeft counts down a trial or grace window.
    # A cheap DB read (no Stripe round-trip) — fine to call per page load, and it
    # answers even before Stripe is configured.

    out = platform.create_checkout(
        tenant_id=tenant_id,
        tier="pro",          # or interval="year"; or price_id= from list_prices()
        success_url=f"{app_url}/billing/success",
        cancel_url=f"{app_url}/billing",
    )
    # out["url"] -> redirect the browser to Stripe Checkout

    portal = platform.create_billing_portal(tenant_id=tenant_id, return_url=app_url)

The platform's Stripe webhook then drives the tenant's access to the app
(paid → active, failed → grace → suspended).

Billing calls are scoped: the tenant must already have the calling app
enabled, and every redirect URL (success_url, cancel_url, return_url)
must share an origin with one of the app's registered callback URLs.

An app sells any number of tiers, each with its own billing period - name the
one you want by tier (+ interval, default monthly) rather than a Stripe id, so
repricing is a console edit instead of a redeploy. A tier billed once is a
one-time purchase: permanent access, with no renewal or grace lifecycle.

Ask AI (evo-ai)
---------------

evo-ai is a separate service with its own URL and credentials, so AskAi is
a sibling of EvoPlatform, not a method on it:
    from evoplatform_sdk import AskAi

    ai = AskAi(os.environ["EVOAI_URL"], service_key=os.environ["EVOAI_SERVICE_KEY"])
    out = ai.ask(
        "which permits expire this quarter?",
        tenant_id=tenant_id,          # the service key names the app; this names the customer
        user_id=user_id,              # ...and this names the person asking
        source_types=["permit"],
    )
    out.answer, out.sources
    out.gated         # declined as unrelated to the indexed data — not an error
    out.unconfigured  # no usable model for this tenant — an administrator problem

tenant_id says whose data to search; user_id says who is asking. When
evo-ai has conversation memory enabled it keys remembered turns on the pair —
and a service key is one identity however many humans are behind it, so
omitting user_id pools every user of a tenant into a single memory where they
would recall each other's questions. Derive both from your own session. With an
access_token the user comes from verified claims and user_id is unnecessary.

In platform mode, pass access_token= instead of tenant_id= and the tenant
comes from the token's verified claims.

Errors
------

- PlatformError(status, message, body) — non-2xx from a service. Status 0
  means unreachable; 504 is a client-side timeout.
- TokenError — the credential failed local verification.
- ConfigError — the calling code is wrong (missing credentials, both auth
  modes at once); raised before any network call.

Tests
-----
    pip install -e .[dev]
    pytest

Token tests sign real RS256 and ES384 JWTs against generated keys and serve a real
JWKS through a mock transport — no verification step is stubbed.
