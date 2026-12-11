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
import { EvoPlatform, type LoginResult } from "@evoplatform/sdk-node";
import { prisma } from "@/lib/prisma";

export function isPlatformMode(): boolean {
  return Boolean(process.env.PLATFORM_URL);
}

let client: EvoPlatform | null | undefined;

export function getPlatform(): EvoPlatform {
  if (client === undefined) {
    client = process.env.PLATFORM_URL
      ? new EvoPlatform({
          platformUrl: process.env.PLATFORM_URL,
          clientId: process.env.EVO_CLIENT_ID,
          clientSecret: process.env.EVO_CLIENT_SECRET,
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
 * The local workspace for a platform workspace, matched on the platform's
 * workspace id and never on the slug alone.
 *
 * A slug names a workspace only while that workspace exists: the platform
 * frees it when a workspace is purged, and a later signup may choose it.
 * Matching on the slug bound that new workspace to the row the old one left
 * behind, with everything stored under it. So the slug is consulted only when
 * no row carries the id yet, and only to create a row or to stamp one made
 * before the id was recorded. A slug already bound to a different platform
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
    // A row from before the id was recorded (or a standalone workspace moving
    // to platform mode). The first sign-in under its slug claims it.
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

  // The tenant is returned, not looked up later: the session must be bound to
  // the workspace that was actually authenticated against. Resolving it from
  // the user's memberships instead is what let a second workspace's sign-in
  // land in the first one.
  return { user, tenantId: tenant.id };
}
