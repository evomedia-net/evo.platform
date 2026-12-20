// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

/**
 * The sudo cookies, and the one rule for trusting them.
 *
 * Unlocking member or passkey management stores a 15-minute platform access
 * token in an httpOnly cookie. The cookie belongs to the browser, not to the
 * app session, so it outlives a sign-out: an admin of workspace A unlocks
 * Members and signs out, someone from workspace B signs in at the same
 * machine inside the window, and the proxies forwarded A's admin token for
 * B's session. B could read A's member list and add an admin to it.
 *
 * So a sudo token is used only when it was minted for the member behind the
 * session making the request: same platform user, same platform workspace.
 * Anything else is "sudo-required", which sends the person through the
 * password prompt and replaces the cookie with their own. Sign-out also
 * deletes both cookies (signout-action.ts); the check here is what covers a
 * session that ended any other way.
 */
import "server-only";
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { getPlatform } from "@/lib/platform";

export const MEMBER_SUDO_COOKIE = "evo_member_sudo";
export const MEMBER_SUDO_PATH = "/api/platform/members";
export const PASSKEY_SUDO_COOKIE = "evo_sudo";
export const PASSKEY_SUDO_PATH = "/api/platform/passkeys";

/** Every sudo cookie with the path it was set on; a delete must name both. */
export const SUDO_COOKIES = [
  { name: MEMBER_SUDO_COOKIE, path: MEMBER_SUDO_PATH },
  { name: PASSKEY_SUDO_COOKIE, path: PASSKEY_SUDO_PATH },
] as const;

/**
 * The request's sudo token, or null when there is none this session may use:
 * no cookie, a token that does not verify (expired, or minted for another
 * app), or one minted for a different member or workspace.
 */
export async function sudoTokenFor(
  req: NextRequest,
  cookie: string,
  session: { userId: string; tenantId: string },
): Promise<string | null> {
  const token = req.cookies.get(cookie)?.value;
  if (!token) return null;
  let claims: { sub?: string; tenant_id?: string | null };
  try {
    claims = await getPlatform().verifyToken(token);
  } catch {
    return null;
  }
  if (!claims.sub || !claims.tenant_id) return null;
  const [user, tenant] = await Promise.all([
    prisma.user.findUnique({ where: { id: session.userId }, select: { platformUserId: true } }),
    prisma.tenant.findUnique({
      where: { id: session.tenantId },
      select: { platformTenantId: true },
    }),
  ]);
  if (user?.platformUserId !== claims.sub) return null;
  if (tenant?.platformTenantId !== claims.tenant_id) return null;
  return token;
}
