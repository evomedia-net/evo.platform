// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/**
 * A platform admin who can actually sign in. An admin whose row lives in a
 * suspended or deleted workspace cannot, so counting the row alone called the
 * console reachable when it was not.
 */
export const USABLE_PLATFORM_ADMIN = {
  isPlatformAdmin: true,
  deletedAt: null,
  emailVerifiedAt: { not: null },
  OR: [{ tenantId: null }, { tenant: { deletedAt: null, status: { not: 'SUSPENDED' } } }],
} satisfies Prisma.UserWhereInput;

/** Advisory lock key: "who may remove a platform admin". Any fixed number. */
const PLATFORM_ADMIN_LOCK = 7_301_102;

/**
 * Refuse an action that would leave the platform with no way in. The admin
 * console has no recovery path: with the last platform admin gone, tenants,
 * apps and users can only be reached by editing the database directly.
 *
 * Call it inside the transaction that makes the change, before the change.
 * The lock is held until that transaction ends, so of two removals at the
 * same moment the second one counts after the first has landed.
 */
export async function assertPlatformAdminRemains(
  tx: Prisma.TransactionClient,
  losing: Prisma.UserWhereInput,
  message: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PLATFORM_ADMIN_LOCK}::bigint)`;
  const others = await tx.user.count({ where: { AND: [USABLE_PLATFORM_ADMIN, { NOT: losing }] } });
  if (others === 0) throw new ConflictException(message);
}
