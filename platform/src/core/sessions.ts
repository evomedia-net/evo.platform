// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { Prisma } from '@prisma/client';

/** The client or a transaction: these helpers run inside the caller's. */
type Db = Pick<Prisma.TransactionClient, 'user' | 'refreshToken'>;

/**
 * End every session an account holds, and answer how many refresh tokens that
 * revoked.
 *
 * Two halves. Revoking the refresh tokens stops a session from renewing;
 * `sessionsEndedAt` makes JwtAuthGuard refuse access tokens issued earlier,
 * which would otherwise keep working for up to ACCESS_TOKEN_TTL_SEC.
 */
export async function endSessions(db: Db, userId: string, now = new Date()): Promise<number> {
  await db.user.update({ where: { id: userId }, data: { sessionsEndedAt: now } });
  const { count } = await db.refreshToken.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: now },
  });
  return count;
}

/** Withdraw the invites someone sent that nobody has accepted yet. An invite
 *  carries its sender's authority, so it ends when that does. */
export async function cancelInvitesFrom(
  db: Pick<Prisma.TransactionClient, 'invite'>,
  userId: string,
): Promise<void> {
  await db.invite.deleteMany({ where: { invitedById: userId, acceptedAt: null } });
}

/** Whether a token issued at `iat` (seconds) predates the account's last
 *  session end. Whole seconds, so signing in right after a reset works. */
export function issuedBeforeSessionEnd(iat: unknown, sessionsEndedAt: Date | null): boolean {
  if (!sessionsEndedAt) return false;
  return typeof iat !== 'number' || iat < Math.floor(sessionsEndedAt.getTime() / 1000);
}
