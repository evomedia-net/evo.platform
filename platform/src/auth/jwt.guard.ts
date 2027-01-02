// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { KeysService } from '../core/keys.service';
import { PrismaService } from '../core/prisma.service';
import { issuedBeforeSessionEnd } from '../core/sessions';

/**
 * Verifies the access token, then asks the database whether the person still
 * holds what it says.
 *
 * Apps verify tokens offline, and for them a token is good until it expires.
 * The platform's own API is where members, admins and workspaces are managed,
 * so here a token does not outlast a deactivation or a demotion. Authority is
 * only ever narrowed; a promotion still needs a new token.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private keys: KeysService,
    private prisma: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    const header: string | undefined = req.headers['authorization'];
    if (!header?.startsWith('Bearer ')) throw new UnauthorizedException('Missing bearer token');
    try {
      req.user = this.keys.verify(header.slice(7));
    } catch {
      throw new UnauthorizedException('Invalid or expired token');
    }
    // Single-purpose tokens (e.g. WebAuthn challenge tokens) are signed with
    // the same key but must never pass as access tokens.
    if (req.user?.purpose) throw new UnauthorizedException('Invalid or expired token');

    const account =
      typeof req.user?.sub === 'string'
        ? await this.prisma.user.findUnique({
            where: { id: req.user.sub },
            select: {
              deletedAt: true,
              isPlatformAdmin: true,
              isTenantAdmin: true,
              sessionsEndedAt: true,
              tenant: { select: { deletedAt: true, status: true } },
            },
          })
        : null;
    if (
      !account ||
      account.deletedAt ||
      account.tenant?.deletedAt ||
      account.tenant?.status === 'SUSPENDED' ||
      issuedBeforeSessionEnd(req.user.iat, account.sessionsEndedAt)
    ) {
      throw new UnauthorizedException('Invalid or expired token');
    }
    req.user = {
      ...req.user,
      platform_admin: req.user.platform_admin === true && account.isPlatformAdmin,
      tenant_admin: req.user.tenant_admin === true && account.isTenantAdmin,
    };
    return true;
  }
}
