# Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
# Created by Kelly Michels · dev@evomedia.net
# Licensed under the MIT License. See LICENSE.

"""The EvoPlatform client, mirrored method-for-method with sdk-node.

Same surface, same wire: the platform speaks camelCase JSON, so parameters
here are Python snake_case and this module does the renaming at the boundary.
Anything sdk-node sends, this sends byte-for-byte the same — the two SDKs are
one contract in two languages, and the platform test suite is the referee.

Synchronous by design. The first consumer is evo.ehs, whose service
code runs sync (NiceGUI hands blocking work to run.io_bound); an async client
can wrap this later without changing the wire.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any
from urllib.parse import quote

import httpx
import jwt as pyjwt

from .errors import ConfigError, PlatformError, TokenError
from .jwks import JwksCache, algorithm_for

DEFAULT_TIMEOUT_SECONDS = 15.0


class EvoPlatform:
    def __init__(
        self,
        platform_url: str,
        *,
        client_id: str | None = None,
        client_secret: str | None = None,
        issuer: str = "evoplatform",
        jwks_ttl_seconds: float | None = None,
        jwks_min_refresh_seconds: float | None = None,
        timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS,
        transport: httpx.BaseTransport | None = None,
        visitor_ip: Callable[[], str | None] | None = None,
    ) -> None:
        """``visitor_ip`` answers the address of the visitor being served, for
        the platform's rate limit and audit log. Without it the platform sees
        only this app's server, and every visitor shares one sign-in budget.
        Called once per ``/auth/*`` request, and sent only when both client
        credentials are set, because the platform believes it only beside
        them. Return the address your own proxy recorded, not one the visitor
        can write, or None when unknown.
        """
        if not platform_url:
            raise ConfigError("EvoPlatform requires a platform_url")
        self._base = platform_url.rstrip("/")
        self._client_id = client_id
        self._client_secret = client_secret
        self._issuer = issuer
        self._visitor_ip = visitor_ip
        self._http = httpx.Client(timeout=timeout_seconds, transport=transport)
        self._jwks = JwksCache(
            f"{self._base}/.well-known/jwks.json",
            **({"ttl_seconds": jwks_ttl_seconds} if jwks_ttl_seconds is not None else {}),
            **(
                {"min_refresh_seconds": jwks_min_refresh_seconds}
                if jwks_min_refresh_seconds is not None
                else {}
            ),
            http=self._http,
        )

    # ---- token verification (local; no platform call) ----

    def verify_token(self, token: str, *, audience: bool = True) -> dict[str, Any]:
        """Verify a platform-issued access token against the cached JWKS.

        When this client is configured with a ``client_id``, the token's
        ``app`` claim must match it — a token minted for a different app,
        however obtained, is rejected. Pass ``audience=False`` to opt out for
        the rare case of deliberately inspecting foreign tokens.
        """
        try:
            header = pyjwt.get_unverified_header(token)
        except pyjwt.PyJWTError as exc:
            raise TokenError(f"Malformed token: {exc}") from exc
        kid = header.get("kid")
        if not kid:
            raise TokenError("Token has no kid header")
        key = self._jwks.get_key(kid)
        try:
            claims: dict[str, Any] = pyjwt.decode(
                token, key=key, algorithms=[algorithm_for(key)], issuer=self._issuer
            )
        except pyjwt.PyJWTError as exc:
            raise TokenError(str(exc)) from exc
        # Single-purpose tokens are signed with the SAME key and kid as access
        # tokens - email_verify, password_reset, signup_link, and the WebAuthn
        # challenge tokens. The platform refuses them for itself in
        # auth/jwt.guard.ts; without the same check here every app built on
        # this SDK is missing a guard the platform considered necessary.
        #
        # One of those tokens is handed to anyone who asks: the passkey
        # login-options endpoint is unauthenticated and returns a live
        # challenge token for any address.
        purpose = claims.get("purpose")
        if purpose is not None:
            raise TokenError(
                f'Token is a single-purpose "{purpose}" token, not an access token'
            )
        if audience:
            # Without a client_id there is nothing to compare against, and
            # silently skipping would degrade verification to "any token this
            # platform ever issued". Refuse: opting out must be deliberate.
            if not self._client_id:
                raise ConfigError(
                    "verify_token requires client_id so the token can be bound to "
                    "this app. Pass client_id to the constructor, or "
                    "verify_token(token, audience=False) to deliberately accept "
                    "tokens minted for any app."
                )
            if claims.get("app") != self._client_id:
                raise TokenError(
                    f'Token was issued for app "{claims.get("app") or "none"}", '
                    f'not "{self._client_id}"'
                )
        return claims

    # ---- auth proxy (for apps that render their own login form) ----

    def login(
        self, *, email: str, password: str, tenant_slug: str | None = None
    ) -> dict[str, Any]:
        return self._post(
            "/auth/login",
            {
                "tenantSlug": tenant_slug,
                "email": email,
                "password": password,
                "clientId": self._client_id,
            },
        )

    def refresh(self, refresh_token: str) -> dict[str, Any]:
        return self._post("/auth/refresh", {"refreshToken": refresh_token})

    def signup(self, **params: Any) -> dict[str, Any]:
        """Self-service signup through THIS app. Gated by the platform's
        SIGNUP_MODE; carries no tokens — the first login follows email
        verification."""
        return self._post(
            "/auth/signup", {**_camel(params), "clientId": self._client_id}
        )

    def logout(self, refresh_token: str) -> dict[str, Any]:
        return self._post("/auth/logout", {"refreshToken": refresh_token})

    # ---- email verification & password reset ----
    # Send endpoints always answer ok (no account enumeration).

    def send_verification_email(
        self, *, email: str, tenant_slug: str | None = None
    ) -> dict[str, Any]:
        return self._post(
            "/auth/verify/send", _drop_none({"tenantSlug": tenant_slug, "email": email})
        )

    def verify_email(self, token: str) -> dict[str, Any]:
        return self._post("/auth/verify", {"token": token})

    def forgot_password(
        self, *, email: str, tenant_slug: str | None = None
    ) -> dict[str, Any]:
        """Starts recovery. The client's own id rides along so the platform can
        name the product in the email and send the user back to THIS app."""
        return self._post(
            "/auth/forgot",
            _drop_none(
                {
                    "tenantSlug": tenant_slug,
                    "email": email,
                    "clientId": self._client_id,
                }
            ),
        )

    def reset_password(
        self, token: str, password: str, *, keep_passkeys: bool | None = None
    ) -> dict[str, Any]:
        """Resets the password, ends every session of that user, and removes
        their passkeys unless ``keep_passkeys`` is true."""
        return self._post(
            "/auth/reset",
            _drop_none(
                {"token": token, "password": password, "keepPasskeys": keep_passkeys}
            ),
        )

    # ---- passkeys (WebAuthn) ----

    def passkey_register_options(
        self, access_token: str, *, origin: str | None = None
    ) -> dict[str, Any]:
        return self._request(
            "POST",
            "/auth/passkeys/register/options",
            {},
            {**_bearer(access_token), **_origin(origin)},
        )

    def passkey_register_verify(
        self,
        access_token: str,
        *,
        credential: Any,
        challenge_token: str,
        nickname: str | None = None,
    ) -> dict[str, Any]:
        return self._request(
            "POST",
            "/auth/passkeys/register/verify",
            _drop_none(
                {
                    "credential": credential,
                    "challengeToken": challenge_token,
                    "nickname": nickname,
                }
            ),
            _bearer(access_token),
        )

    def list_passkeys(self, access_token: str) -> list[dict[str, Any]]:
        return self._request("GET", "/auth/passkeys", None, _bearer(access_token))

    def delete_passkey(self, access_token: str, passkey_id: str) -> dict[str, Any]:
        return self._request(
            "DELETE", f"/auth/passkeys/{passkey_id}", None, _bearer(access_token)
        )

    def passkey_login_options(
        self, *, email: str, tenant_slug: str | None = None, origin: str | None = None
    ) -> dict[str, Any]:
        return self._request(
            "POST",
            "/auth/passkeys/login/options",
            _drop_none({"tenantSlug": tenant_slug, "email": email}),
            _origin(origin),
        )

    def passkey_login_verify(
        self, *, credential: Any, challenge_token: str
    ) -> dict[str, Any]:
        return self._post(
            "/auth/passkeys/login/verify",
            {
                "credential": credential,
                "challengeToken": challenge_token,
                "clientId": self._client_id,
            },
        )

    # ---- tenant member management (tenant-admin user's token) ----
    # The platform scopes every call to the token's own tenant.

    def list_tenant_members(self, access_token: str) -> list[dict[str, Any]]:
        return self._request("GET", "/tenant/users", None, _bearer(access_token))

    def list_tenant_roles(self, access_token: str) -> list[dict[str, Any]]:
        return self._request("GET", "/tenant/roles", None, _bearer(access_token))

    def create_tenant_member(
        self, access_token: str, **params: Any
    ) -> dict[str, Any]:
        return self._request(
            "POST", "/tenant/users", _camel(params), _bearer(access_token)
        )

    def update_tenant_member(
        self, access_token: str, member_id: str, **params: Any
    ) -> dict[str, Any]:
        return self._request(
            "PATCH", f"/tenant/users/{member_id}", _camel(params), _bearer(access_token)
        )

    def deactivate_tenant_member(
        self, access_token: str, member_id: str
    ) -> dict[str, Any]:
        return self._request(
            "DELETE", f"/tenant/users/{member_id}", None, _bearer(access_token)
        )

    def restore_tenant_member(
        self, access_token: str, member_id: str
    ) -> dict[str, Any]:
        return self._request(
            "POST", f"/tenant/users/{member_id}/restore", None, _bearer(access_token)
        )

    def set_tenant_member_roles(
        self, access_token: str, member_id: str, role_ids: list[str]
    ) -> dict[str, Any]:
        return self._request(
            "PUT",
            f"/tenant/users/{member_id}/roles",
            {"roleIds": role_ids},
            _bearer(access_token),
        )

    # ---- invites (tenant-admin token; accept is public) ----

    def list_tenant_invites(self, access_token: str) -> list[dict[str, Any]]:
        return self._request("GET", "/tenant/invites", None, _bearer(access_token))

    def create_tenant_invite(self, access_token: str, **params: Any) -> dict[str, Any]:
        return self._request(
            "POST", "/tenant/invites", _camel(params), _bearer(access_token)
        )

    def resend_tenant_invite(self, access_token: str, invite_id: str) -> dict[str, Any]:
        return self._request(
            "POST", f"/tenant/invites/{invite_id}/resend", None, _bearer(access_token)
        )

    def revoke_tenant_invite(self, access_token: str, invite_id: str) -> dict[str, Any]:
        return self._request(
            "DELETE", f"/tenant/invites/{invite_id}", None, _bearer(access_token)
        )

    def accept_invite(self, **params: Any) -> dict[str, Any]:
        return self._post("/auth/invites/accept", _camel(params))

    # ---- client-credential services ----

    def get_entitlement(self, *, tenant_id: str) -> dict[str, Any]:
        """The tenant's standing on THIS app - status, plan, trial/grace
        deadlines, and whether a login would be admitted right now. A cheap
        DB read on the platform (no Stripe round-trip), so calling it per
        page load is fine."""
        return self._request(
            "GET",
            f"/billing/entitlement?tenantId={quote(tenant_id, safe='')}",
            None,
            self._client_headers(),
        )

    def get_member_standing(self, *, tenant_id: str, user_id: str) -> dict[str, Any]:
        """Whether a member this app holds a session for would still be
        admitted right now: ``{"active", "tenantAdmin", "roles"}``, plus
        ``billingOnly`` on an active answer. ``billingOnly: True`` means the
        workspace's trial ended or its payment grace closed and this admin
        may only reach billing; lift that as soon as it turns false, which is
        the payment landing. A lapsed workspace's other members are simply
        ``active: False``.

        An app's own session outlives the access token it was created from,
        so a member deactivated on the platform, or a workspace suspended
        there, keeps working in the app until that session ends unless the
        app asks. Call it on an interval for each open session (``user_id``
        is the token's ``sub``, ``tenant_id`` its ``tenant_id``) and end the
        session on ``active: False``.

        ``active: False`` is an answer; a raised error is not. Every refusal
        (deactivated, suspended, app not enabled, unknown ids) is the same
        ``active: False``. An unreachable platform (``PlatformError`` status
        0 or 504), or one too old to have this route (status 404), raises.
        Treat a raise as "no answer" and keep the session, or a platform
        outage signs everyone out."""
        return self._request(
            "GET",
            "/members/standing"
            f"?tenantId={quote(tenant_id, safe='')}&userId={quote(user_id, safe='')}",
            None,
            self._client_headers(),
        )

    def list_prices(self) -> list[dict[str, Any]]:
        """What this app sells, cheapest first - enough to render a pricing
        table without holding any Stripe ids in your own code."""
        return self._request("GET", "/billing/prices", None, self._client_headers())

    def create_checkout(
        self,
        *,
        tenant_id: str,
        success_url: str,
        cancel_url: str,
        tier: str | None = None,
        interval: str | None = None,
        interval_count: int | None = None,
        price_id: str | None = None,
        quantity: int | None = None,
    ) -> dict[str, Any]:
        """Stripe Checkout for the tenant's subscription to THIS app. The
        webhook then drives the tenant's access (paid → active, failed →
        grace → suspended)."""
        return self._post(
            "/billing/checkout",
            _drop_none(
                {
                    "tenantId": tenant_id,
                    "successUrl": success_url,
                    "cancelUrl": cancel_url,
                    "tier": tier,
                    "interval": interval,
                    "intervalCount": interval_count,
                    "priceId": price_id,
                    "quantity": quantity,
                }
            ),
            self._client_headers(),
        )

    def create_billing_portal(
        self, *, tenant_id: str, return_url: str
    ) -> dict[str, Any]:
        return self._post(
            "/billing/portal",
            {"tenantId": tenant_id, "returnUrl": return_url},
            self._client_headers(),
        )

    def send_email(self, **params: Any) -> dict[str, Any]:
        return self._post("/email/send", _camel(params), self._client_headers())

    def push_event(self, **params: Any) -> dict[str, Any]:
        return self._post("/events", _camel(params), self._client_headers())

    def get_brand(self) -> dict[str, Any] | None:
        """This app's brand identity, or None when the platform has none.

        EvoPlatform#91. The returned shape matches the ``brand.json`` an app
        ships as its offline fallback, field for field, so one reader handles
        either source.

        **None is the useful answer, not an error.** It means "keep using your
        own file" — a half-empty record would blank fields the file had
        filled. Callers should treat a raised error the same way: branding
        must never be able to stop an app from starting.
        """
        return self._request("GET", "/brand", None, self._client_headers())

    # ---- internals ----

    def _client_headers(self) -> dict[str, str]:
        if not self._client_id or not self._client_secret:
            raise ConfigError("client_id and client_secret are required for this call")
        return {
            "x-client-id": self._client_id,
            "x-client-secret": self._client_secret,
        }

    def _post(
        self, path: str, body: Any, headers: dict[str, str] | None = None
    ) -> Any:
        return self._request("POST", path, body, headers or {})

    def _visitor_headers(self, path: str) -> dict[str, str]:
        """See ``visitor_ip``. Never a reason for a call to fail."""
        if not (self._visitor_ip and self._client_id and self._client_secret):
            return {}
        if not path.startswith("/auth/"):
            return {}
        try:
            ip = self._visitor_ip()
        except Exception:  # noqa: BLE001 - the app's own code, whatever it raises
            return {}
        return {**self._client_headers(), "x-visitor-ip": ip} if ip else {}

    def _request(
        self, method: str, path: str, body: Any, headers: dict[str, str]
    ) -> Any:
        headers = {**self._visitor_headers(path), **headers}
        try:
            res = self._http.request(
                method,
                f"{self._base}{path}",
                headers=headers,
                **({} if body is None else {"json": body}),
            )
        except httpx.TimeoutException as exc:
            raise PlatformError(504, f"Platform request timed out: {exc}") from exc
        except httpx.HTTPError as exc:
            raise PlatformError(0, f"Platform is unreachable: {exc}") from exc

        try:
            parsed = res.json() if res.text else None
        except ValueError:
            parsed = res.text
        if res.status_code >= 400:
            message = (
                str(parsed.get("message"))
                if isinstance(parsed, dict) and "message" in parsed
                else f"Platform request failed with status {res.status_code}"
            )
            raise PlatformError(res.status_code, message, parsed)
        return parsed


def _bearer(access_token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {access_token}"}


def _origin(origin: str | None) -> dict[str, str]:
    return {"Origin": origin} if origin else {}


def _drop_none(d: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in d.items() if v is not None}


def _camel(params: dict[str, Any]) -> dict[str, Any]:
    """snake_case kwargs -> the camelCase the platform DTOs validate.

    Mechanical, so a parameter added to the node SDK needs no table entry
    here — the rename rule is the same for every key.
    """
    out: dict[str, Any] = {}
    for key, value in params.items():
        if value is None:
            continue
        parts = key.split("_")
        out[parts[0] + "".join(p.title() for p in parts[1:])] = value
    return out
