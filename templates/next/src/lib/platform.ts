// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

/**
 * EvoPlatform integration. When PLATFORM_URL is set the app runs in
 * "platform mode": logins are delegated to the platform service (password or
 * passkey) and local Tenant/User/Membership rows are JIT-provisioned from the
 * verified claims so every downstream tenant-scoped query and the Auth.js
 * session machinery keep working unchanged. Without PLATFORM_URL the app is
 * fully standalone (local credentials, local SMTP, works offline).
 */
import "server-only";
import { headers } from "next/headers";
import { EvoPlatform, type LoginResult, type MemberStanding } from "@evoplatform/sdk-node";
import { prisma } from "@/lib/prisma";

export function isPlatformMode(): boolean {
  return Boolean(process.env.PLATFORM_URL);
}

/**
 * The visitor's address, as the proxy in front of this app recorded it: the
 * last entry of X-Forwarded-For. Earlier entries are whatever the visitor
 * sent. The platform limits sign-in attempts by it; without it, every visitor
 * of this app would share one budget.
 */
async function visitorIp(): Promise<string | undefined> {
  const chain = (await headers()).get("x-forwarded-for");
  return chain?.split(",").pop()?.trim() || undefined;
}

let client: EvoPlatform | null | undefined;

export function getPlatform(): EvoPlatform {
  if (client === undefined) {
    client = process.env.PLATFORM_URL
      ? new EvoPlatform({
          platformUrl: process.env.PLATFORM_URL,
          clientId: process.env.EVO_CLIENT_ID,
          clientSecret: process.env.EVO_CLIENT_SECRET,
          visitorIp,
        })
      : null;
  }
  if (!client) throw new Error("PLATFORM_URL is not configured");
  return client;
}

/** Workspace slug used when the login form leaves the field blank. */
export function defaultWorkspace(): string | undefined {
  return process.env.PLATFORM_DEFAULT_WORKSPACE || undefined;
}

/**
 * Slugs of local workspaces with no platform id that a platform sign-in may
 * adopt: PLATFORM_ADOPT_SLUGS, comma-separated. Empty by default, so nothing
 * is adopted unless the operator says which rows are whose.
 */
function adoptableSlugs(): Set<string> {
  return new Set(
    (process.env.PLATFORM_ADOPT_SLUGS ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

/**
 * The local workspace for a platform workspace, matched on the platform's
 * workspace id and never on the slug alone.
 *
 * A slug names a workspace only while that workspace exists: the platform
 * frees it when a workspace is purged, and a later signup may choose it.
 * Matching on the slug bound that new workspace to the row the old one left
 * behind, with everything stored under it. So the slug is consulted only when
 * no row carries the id yet, and only to create a row or to stamp one made
 * before the id was recorded that the operator has listed. A slug already bound to a different platform
 * workspace is refused: adopting it is the bug, and renaming or deleting the
 * old row is a decision about someone's data that belongs to the operator.
 */
async function resolveTenant(platformTenantId: string, slug: string, name: string) {
  const bound = await prisma.tenant.findUnique({ where: { platformTenantId } });
  if (bound) {
    return prisma.tenant.update({ where: { id: bound.id }, data: { name } });
  }

  const sameSlug = await prisma.tenant.findUnique({ where: { slug } });
  if (!sameSlug) {
    return prisma.tenant.create({ data: { slug, name, platformTenantId } });
  }
  if (sameSlug.platformTenantId === null) {
    // A row from before the id was recorded, or a standalone workspace moving
    // to platform mode. Nothing ties it to the platform workspace signing in
    // except the slug, and anyone can pick a slug at signup: adopting on the
    // match alone gave the row, and the data under it, to whoever registered
    // its slug first. So it is adopted only when the operator has named the
    // slug in PLATFORM_ADOPT_SLUGS, which says "this row is that workspace".
    if (!adoptableSlugs().has(slug)) {
      console.error(
        `[platform] sign-in refused: slug "${slug}" belongs to local tenant ${sameSlug.id}, ` +
          `which has no platform workspace id, and this sign-in carries ${platformTenantId}. ` +
          `If they are the same workspace, add the slug to PLATFORM_ADOPT_SLUGS and ` +
          `sign in again (template README, "Platform mode").`,
      );
      return null;
    }
    return prisma.tenant.update({
      where: { id: sameSlug.id },
      data: { name, platformTenantId },
    });
  }

  console.error(
    `[platform] sign-in refused: slug "${slug}" is bound to another platform workspace. ` +
      `Local tenant ${sameSlug.id} holds platform id ${sameSlug.platformTenantId}; ` +
      `this sign-in carries ${platformTenantId}. Retire or re-slug the old local row ` +
      `to let the new workspace in (template README, "Platform mode").`,
  );
  return null;
}

/**
 * JIT-provision local rows from a platform login. The platform owns identity
 * (passwords, passkeys, tenant lifecycle); the local rows exist so domain
 * data can reference them. Claims are taken from the verified access token,
 * not the response body. Returns null for logins without a workspace (e.g.
 * platform global admins) — this app is strictly tenant-scoped — and for a
 * workspace whose slug is bound to a different platform workspace.
 */
export async function provisionFromPlatform(result: LoginResult) {
  const claims = await getPlatform().verifyToken(result.accessToken);
  if (!claims.tenant_id || !claims.tenant_slug || !result.user.tenant) return null;

  const tenant = await resolveTenant(claims.tenant_id, claims.tenant_slug, result.user.tenant.name);
  if (!tenant) return null;

  // Keyed on the platform's user id, never the address. The platform scopes
  // accounts per workspace (@@unique([tenantId, email])), so the same address
  // is a different person — different password, different workspace — in each
  // one. Upserting on email merged them into a single local account, and
  // whoever signed in second inherited the first one's tenant and data.
  const email = claims.email.toLowerCase();
  const user = await prisma.user.upsert({
    where: { platformUserId: claims.sub },
    update: { email, name: result.user.name ?? undefined },
    // No passwordHash: in platform mode the platform owns the password.
    create: { platformUserId: claims.sub, email, name: result.user.name },
  });

  const existing = await prisma.membership.findUnique({
    where: { userId_tenantId: { userId: user.id, tenantId: tenant.id } },
  });
  // In platform mode the platform owns roles, so the local row follows the
  // token's claims -- in BOTH directions. Only raising it (which is what
  // "never downgrade" amounted to) means a platform-side demotion never
  // reaches the app: revoke someone's admin there and they keep it here for
  // as long as the row survives, which is forever.
  const platformRole = claims.roles.includes("admin") ? "ADMIN" : "MEMBER";
  if (!existing) {
    await prisma.membership.create({
      data: { userId: user.id, tenantId: tenant.id, role: platformRole },
    });
  } else if (existing.role !== "OWNER" && existing.role !== platformRole) {
    // OWNER is exempt, and that is not the old carve-out returning: the
    // platform has no OWNER concept -- it grants "admin" or nothing -- so it
    // cannot be the authority for a role it never issues. Reconciling OWNER
    // against these claims would demote every workspace owner on their next
    // login. ADMIN and MEMBER are exactly what the platform does say, so
    // those it decides.
    await prisma.membership.update({
      where: { userId_tenantId: { userId: user.id, tenantId: tenant.id } },
      data: { role: platformRole },
    });
  }

  // The platform admitted this member a moment ago, which is the freshest
  // answer there is. Recording it also replaces a remembered "not active"
  // from before a reactivation, which would otherwise end the new session.
  rememberStanding(user.id, tenant.id, {
    active: true,
    tenantAdmin: claims.tenant_admin,
    roles: claims.roles,
  });

  // The tenant is returned, not looked up later: the session must be bound to
  // the workspace that was actually authenticated against. Resolving it from
  // the user's memberships instead is what let a second workspace's sign-in
  // land in the first one.
  return { user, tenantId: tenant.id };
}

/**
 * How long one answer about a member's standing is good for. Bounds the
 * window between a member being deactivated on the platform (or the
 * workspace being suspended there) and this app noticing.
 *
 * Minutes, not seconds: each question is a network call on which the
 * platform verifies this app's client secret. Held in this process rather
 * than in the session cookie, because auth() cannot rewrite the cookie from a
 * server component, and a stamp that does not persist would turn "once per
 * interval" into "on every request".
 */
const STANDING_TTL_MS = 5 * 60_000;

/**
 * How long to wait for the platform's answer. The question is asked from
 * inside auth(), so an unresponsive platform would otherwise hold every page
 * of every signed-in user open.
 */
const STANDING_TIMEOUT_MS = 3_000;

/** Past this many remembered answers, expired ones are swept on a miss. */
const STANDING_MEMO_SWEEP_AT = 5_000;

/** The last answer per local (user, workspace). null = no answer was had. */
const standingMemo = new Map<string, { at: number; standing: MemberStanding | null }>();

const standingKey = (userId: string, tenantId: string) => `${userId}\n${tenantId}`;

function rememberStanding(userId: string, tenantId: string, standing: MemberStanding | null) {
  const now = Date.now();
  if (standingMemo.size >= STANDING_MEMO_SWEEP_AT) {
    for (const [key, entry] of standingMemo) {
      if (now - entry.at > STANDING_TTL_MS) standingMemo.delete(key);
    }
  }
  standingMemo.set(standingKey(userId, tenantId), { at: now, standing });
}

/**
 * Ask the platform whether the member behind an open session would still be
 * admitted. The local rows only know what the platform said at sign-in: a
 * member deactivated there, or a workspace suspended there, changes nothing
 * here, and the session would otherwise outlive the decision by up to its
 * 30-day cookie.
 *
 * Returns the platform's answer, or null when there is NO answer: the local
 * rows carry no platform ids (made before they were recorded, so there is
 * nothing to ask about), the platform is unreachable or slow, or it is too
 * old to have the route. Null must never end a session, or a platform outage
 * signs everyone out; only an explicit `active: false` does. Either way the
 * outcome stands for STANDING_TTL_MS, so a "not active" cannot be turned back
 * into "no answer" by asking again until a request fails.
 *
 * An active answer also carries the member's current role, which is applied
 * to the local membership here, once per answer, by the rules
 * provisionFromPlatform applies at sign-in. The session picks it up through
 * its usual role refresh.
 */
export async function platformMemberStanding(
  userId: string,
  tenantId: string,
): Promise<MemberStanding | null> {
  const known = standingMemo.get(standingKey(userId, tenantId));
  if (known && Date.now() - known.at <= STANDING_TTL_MS) return known.standing;

  const [user, tenant] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { platformUserId: true } }),
    prisma.tenant.findUnique({ where: { id: tenantId }, select: { platformTenantId: true } }),
  ]);
  let standing: MemberStanding | null = null;
  if (user?.platformUserId && tenant?.platformTenantId) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      standing = await Promise.race([
        getPlatform().getMemberStanding({
          tenantId: tenant.platformTenantId,
          userId: user.platformUserId,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timed out")), STANDING_TIMEOUT_MS);
        }),
      ]);
    } catch (err) {
      console.warn("[platform] member standing: no answer, keeping the session", err);
    } finally {
      clearTimeout(timer);
    }
  }

  if (standing?.active) {
    // ADMIN and MEMBER are the platform's to decide; OWNER it never issues,
    // so an owner's row is left alone (see provisionFromPlatform).
    const platformRole = standing.roles.includes("admin") ? "ADMIN" : "MEMBER";
    await prisma.membership.updateMany({
      where: { userId, tenantId, role: { notIn: ["OWNER", platformRole] } },
      data: { role: platformRole },
    });
  }
  rememberStanding(userId, tenantId, standing);
  return standing;
}
