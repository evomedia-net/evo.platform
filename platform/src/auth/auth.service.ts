// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { AppTenant, Prisma, Tenant } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { randomBytes } from 'crypto';
import { PrismaService } from '../core/prisma.service';
import { KeysService } from '../core/keys.service';
import { AuditService } from '../audit/audit.service';
import { sha256 } from '../core/crypto.util';
import { config } from '../config';
import { LoginDto } from './dto';

/**
 * How long after revocation a replay is treated as a race rather than theft.
 * Two tabs refreshing at the same moment present the same token; the loser
 * is not an attacker, and ending every session for it would log people out
 * of their own app for doing nothing wrong.
 */
export const REFRESH_REUSE_GRACE_MS = 10_000;

export type UserWithRoles = Prisma.UserGetPayload<{
  include: { roles: { include: { role: { include: { app: true } } } } };
}>;

/** A real hash to compare against when no account matches, so the no-user
 *  path takes the same time as a wrong password. Computed once at load. */
const DUMMY_HASH = bcrypt.hashSync('no-such-account-timing-pad', 10);

/**
 * A workspace that has stopped paying, as opposed to one an operator shut:
 * its trial ended, or a past-due grace window closed. Its admins may still
 * sign in far enough to pay (a billing-only session, #371); everyone else is
 * refused with a message that says who can fix it. An operator's SUSPENDED
 * is never lapsed: the two states must not share a door.
 */
export class WorkspaceLapsedException extends ForbiddenException {}

/** The claim and response flag a billing-only session carries. */
export const BILLING_ONLY_CLAIM = 'billing_only';

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private keys: KeysService,
    private audit: AuditService,
  ) {}

  async login(dto: LoginDto, ip?: string) {
    let tenant: Tenant | null = null;
    if (dto.tenantSlug) {
      tenant = await this.prisma.tenant.findFirst({
        where: { slug: dto.tenantSlug, deletedAt: null },
      });
      if (!tenant) throw new UnauthorizedException('Invalid credentials');
    }

    let user = await this.prisma.user.findFirst({
      where: { tenantId: tenant?.id ?? null, email: dto.email.toLowerCase(), deletedAt: null },
      include: { roles: { include: { role: { include: { app: true } } } } },
    });
    // Console sign-in with the Workspace box blank: a platform admin's row may
    // live inside a workspace. Password reset already finds that row from a
    // blank box (AccountFlowsService.findByEmail), so without the same rule
    // here a reset "succeeds" and the new password is then refused as
    // invalid. Same narrowing as reset: platform admins only, and only when
    // exactly one row matches, so the workspace is never guessed between
    // candidates. App logins (clientId) always name their workspace and are
    // not widened.
    if (!user && !dto.tenantSlug && !dto.clientId) {
      const admins = await this.prisma.user.findMany({
        where: {
          email: dto.email.toLowerCase(),
          deletedAt: null,
          isPlatformAdmin: true,
          tenantId: { not: null },
        },
        include: { roles: { include: { role: { include: { app: true } } } }, tenant: true },
        take: 2,
      });
      if (admins.length === 1 && admins[0].tenant && !admins[0].tenant.deletedAt) {
        const { tenant: home, ...row } = admins[0];
        user = row;
        tenant = home;
      }
    }
    // One bcrypt compare on every path, so an unknown address costs the same
    // as a wrong password and timing does not answer "does this account
    // exist?". The tenant's suspension is checked in completeLogin, after the
    // password is proven: before that point it is not the caller's to learn
    // (#165).
    const ok = await bcrypt.compare(dto.password, user?.passwordHash ?? DUMMY_HASH);
    if (!user || !ok) throw new UnauthorizedException('Invalid credentials');

    return this.completeLogin(user, tenant, dto.clientId, { ip, method: 'password' });
  }

  /**
   * Shared final gate for every login method (password, passkey). Account and
   * tenant checks live here so all methods enforce identical rules — the
   * ceremony/credential check alone never grants a session.
   */
  async completeLogin(
    user: UserWithRoles,
    tenant: Tenant | null,
    clientId: string | undefined,
    meta: { ip?: string; method: string },
  ) {
    if (user.deletedAt) throw new UnauthorizedException('Invalid credentials');
    // Hard gate: a mailbox that was never proven cannot sign in. Distinct
    // message so apps can offer a "re-send verification email" action.
    if (!user.emailVerifiedAt) {
      throw new ForbiddenException('Email not verified');
    }
    const billingOnly = await this.admissionFor(user, tenant, clientId);
    const result = await this.issueTokens(user, tenant, clientId, billingOnly);
    await this.audit.record('auth.login', {
      tenantId: tenant?.id,
      userId: user.id,
      appClientId: clientId,
      ip: meta.ip,
      detail: billingOnly ? { method: meta.method, billingOnly: true } : { method: meta.method },
    });
    return result;
  }

  async refresh(rawToken: string) {
    const stored = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: sha256(rawToken) },
      include: {
        user: {
          include: {
            roles: { include: { role: { include: { app: true } } } },
            tenant: true,
          },
        },
      },
    });
    if (!stored) throw new UnauthorizedException('Invalid refresh token');
    if (stored.revokedAt) {
      await this.onRefreshReuse(stored);
      throw new UnauthorizedException('Invalid refresh token');
    }
    if (stored.expiresAt < new Date()) throw new UnauthorizedException('Invalid refresh token');
    const user = stored.user;
    if (user.deletedAt) throw new UnauthorizedException('Invalid refresh token');
    if (!user.emailVerifiedAt) throw new ForbiddenException('Email not verified');
    const tenant = user.tenant;
    // The SAME gate login applies. Refresh used to check only deletedAt and
    // SUSPENDED, so a tenant whose PAST_DUE grace window had closed kept
    // working forever for anyone holding a refresh token: each call rotates a
    // fresh 30-day token, and the billing lockout only ever reached users who
    // fully signed out.
    // A billing-only session refreshes into a full one once the workspace
    // pays, with no second sign-in: the gate is re-run on every refresh.
    const billingOnly = await this.admissionFor(
      user,
      tenant ?? null,
      stored.appClientId ?? undefined,
    );
    // Rotate: revoke the used token, issue a fresh pair. Conditional, and the
    // count is the answer: two requests can both have read this token as live
    // above, and only the one whose update lands may have a new pair. Reuse
    // detection rests on there being one live token per chain.
    const { count } = await this.prisma.refreshToken.updateMany({
      where: { id: stored.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (count === 0) throw new UnauthorizedException('Invalid refresh token');
    return this.issueTokens(user, tenant ?? null, stored.appClientId ?? undefined, billingOnly);
  }

  /**
   * The one door login, refresh and standing share. Throws for anyone who may
   * not hold a session at all; answers `true` when the session must be
   * billing-only: the workspace has lapsed and the person is one of its
   * admins, the only people who can pay (#371).
   *
   * The workspace's own lapse is raised last. It opens a door, so anything
   * that keeps this app shut (never enabled, suspended) has to be found first.
   */
  private async admissionFor(
    user: { isTenantAdmin: boolean; isPlatformAdmin: boolean },
    tenant: Tenant | null,
    clientId: string | undefined,
  ): Promise<boolean> {
    try {
      await this.assertOpen(tenant, clientId);
      return false;
    } catch (err) {
      // The console is not something a workspace pays for: a platform admin
      // whose row lives in a lapsed workspace still runs the platform.
      if (err instanceof WorkspaceLapsedException && user.isPlatformAdmin && !clientId) return false;
      if (err instanceof WorkspaceLapsedException && user.isTenantAdmin) return true;
      throw err;
    }
  }

  /**
   * A revoked refresh token coming back is the one signal theft leaves
   * behind. Rotation means exactly one party ever holds the live token, so a
   * second presentation means two do: whoever used it first was either the
   * thief or the victim, and either way the chain is compromised. Before this
   * the replay was simply refused, and an attacker who had stolen and rotated
   * a token kept a valid chain for the full 30 days while the real client
   * silently failed (#158). Now every session for the user ends and the
   * event is recorded; the legitimate client signs in again, the attacker's
   * chain dies with it.
   */
  private async onRefreshReuse(stored: {
    userId: string;
    revokedAt: Date | null;
    appClientId: string | null;
    user: { tenantId: string | null };
  }): Promise<void> {
    if (stored.revokedAt && Date.now() - stored.revokedAt.getTime() < REFRESH_REUSE_GRACE_MS) {
      return;
    }
    const { count } = await this.prisma.refreshToken.updateMany({
      where: { userId: stored.userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await this.audit.record('auth.refresh_reuse_detected', {
      tenantId: stored.user.tenantId ?? undefined,
      userId: stored.userId,
      appClientId: stored.appClientId ?? undefined,
      detail: { revoked: count },
    });
  }

  async logout(rawToken: string) {
    await this.prisma.refreshToken.updateMany({
      where: { tokenHash: sha256(rawToken), revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return { ok: true };
  }

  /**
   * Whether a member the calling app already holds a session for would still
   * be admitted right now, and with what authority.
   *
   * An app's own session outlives the access token it was created from, so
   * without this a member deactivated here, or a workspace suspended here,
   * keeps working in the app until that session expires. The app asks on an
   * interval and ends the session on `active: false`.
   *
   * `active` is the login door, checked without a password: the same tenant
   * and app gates login and refresh apply, a member row in THAT tenant that
   * is not deactivated, and a proven mailbox. The gates run before the member
   * is looked up, so an app learns nothing about a workspace it has no
   * relationship with. Every refusal is the same soft answer, as entitlement
   * does, so the reason is not the caller's to learn and "not active" is
   * never mistaken for a platform error.
   */
  async memberStanding(
    tenantId: string,
    userId: string,
    app: { clientId: string },
  ): Promise<{ active: boolean; tenantAdmin: boolean; roles: string[]; billingOnly?: boolean }> {
    const inactive = { active: false, tenantAdmin: false, roles: [] };
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) return inactive;
    let lapsed = false;
    try {
      await this.assertOpen(tenant, app.clientId);
    } catch (err) {
      if (err instanceof WorkspaceLapsedException) lapsed = true;
      else if (err instanceof ForbiddenException) return inactive;
      else throw err;
    }
    const user = await this.prisma.user.findFirst({
      where: { id: userId, tenantId: tenant.id, deletedAt: null },
      include: { roles: { include: { role: { include: { app: true } } } } },
    });
    if (!user || !user.emailVerifiedAt) return inactive;
    // A lapsed workspace keeps its admins, billing-only, so a session opened
    // to pay is not ended by the app's next standing check, and becomes a
    // full one the moment the payment lands. Its other members are out.
    if (lapsed && !user.isTenantAdmin) return inactive;
    return {
      active: true,
      tenantAdmin: user.isTenantAdmin,
      roles: this.rolesForApp(user, app.clientId),
      billingOnly: lapsed,
    };
  }

  /** Every gate between a workspace and a session, in the order that matters:
   *  what shuts the door for everyone, then what only payment reopens. */
  private async assertOpen(tenant: Tenant | null, clientId?: string): Promise<void> {
    this.assertTenantUsable(tenant);
    await this.assertAppEnabled(tenant, clientId);
    this.assertTenantNotLapsed(tenant);
  }

  /**
   * Whether a tenant may hold a session at all.
   *
   * Shared by login and refresh so the two cannot drift: a check that exists
   * on one path and not the other is a lockout that only applies to people
   * who sign out.
   */
  private assertTenantUsable(tenant: Tenant | null): void {
    if (!tenant) return;
    if (tenant.deletedAt || tenant.status === 'SUSPENDED') {
      throw new ForbiddenException('Tenant is suspended');
    }
  }

  private assertTenantNotLapsed(tenant: Tenant | null): void {
    // PAST_DUE keeps working until the billing grace window closes.
    if (
      tenant?.status === 'PAST_DUE' &&
      tenant.graceUntil != null &&
      tenant.graceUntil < new Date()
    ) {
      throw new WorkspaceLapsedException(
        'Payment is overdue for this workspace. A workspace admin can sign in to update billing.',
      );
    }
  }

  /**
   * App-enablement gate: a session scoped to an app (clientId) requires an
   * enabled AppTenant row for the user's tenant. Platform-level logins (no
   * tenant) have nothing to check.
   *
   * A workspace login that names no app reaches the member-management API, so
   * it answers for the workspace as a whole: lapsed when every app it has is
   * shut and payment would reopen at least one.
   */
  private async assertAppEnabled(tenant: Tenant | null, clientId?: string) {
    if (!tenant) return;
    if (!clientId) {
      const rows = await this.prisma.appTenant.findMany({
        where: { tenantId: tenant.id, app: { deletedAt: null } },
      });
      let lapsed: WorkspaceLapsedException | undefined;
      for (const row of rows) {
        try {
          this.assertEnablementOpen(row);
          return;
        } catch (err) {
          if (err instanceof WorkspaceLapsedException) lapsed = err;
          else if (!(err instanceof ForbiddenException)) throw err;
        }
      }
      if (lapsed) throw lapsed;
      return;
    }
    // A soft-deleted app is not enabled for anyone. findFirst because deletedAt
    // is not part of a unique index; a null result falls through to the same
    // "not enabled" branch an unknown clientId already took.
    const app = await this.prisma.app.findFirst({ where: { clientId, deletedAt: null } });
    const enablement = app
      ? await this.prisma.appTenant.findUnique({
          where: { tenantId_appId: { tenantId: tenant.id, appId: app.id } },
        })
      : null;
    if (!enablement) throw new ForbiddenException('App is not enabled for this workspace');
    this.assertEnablementOpen(enablement);
  }

  private assertEnablementOpen(enablement: AppTenant): void {
    const now = new Date();
    if (enablement.status === 'SUSPENDED') {
      throw new ForbiddenException('App access is suspended for this workspace');
    }
    if (
      enablement.status === 'TRIAL' &&
      enablement.trialEndsAt != null &&
      enablement.trialEndsAt < now
    ) {
      throw new WorkspaceLapsedException(
        'Trial has ended for this workspace. A workspace admin can sign in to subscribe.',
      );
    }
    if (
      enablement.status === 'PAST_DUE' &&
      enablement.graceUntil != null &&
      enablement.graceUntil < now
    ) {
      throw new WorkspaceLapsedException(
        'Payment is overdue for this workspace. A workspace admin can sign in to update billing.',
      );
    }
  }

  private rolesForApp(user: UserWithRoles, clientId?: string): string[] {
    return user.roles
      .filter((ur) => !clientId || ur.role.app.clientId === clientId)
      .map((ur) => ur.role.name);
  }

  private async issueTokens(
    user: UserWithRoles,
    tenant: Tenant | null,
    clientId?: string,
    billingOnly = false,
  ) {
    const accessToken = this.keys.sign(
      {
        // Present only on a billing-only session, so every existing token
        // and every app that predates #371 reads exactly as before.
        ...(billingOnly ? { [BILLING_ONLY_CLAIM]: true } : {}),
        sub: user.id,
        email: user.email,
        tenant_id: tenant?.id ?? null,
        tenant_slug: tenant?.slug ?? null,
        roles: this.rolesForApp(user, clientId),
        app: clientId ?? null,
        platform_admin: user.isPlatformAdmin,
        tenant_admin: user.isTenantAdmin,
      },
      config.accessTtlSec,
    );

    const rawRefresh = randomBytes(48).toString('base64url');
    await this.prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash: sha256(rawRefresh),
        appClientId: clientId ?? null,
        expiresAt: new Date(Date.now() + config.refreshTtlDays * 86_400_000),
      },
    });

    return {
      accessToken,
      refreshToken: rawRefresh,
      expiresIn: config.accessTtlSec,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        platformAdmin: user.isPlatformAdmin,
        tenantAdmin: user.isTenantAdmin,
        tenant: tenant ? { id: tenant.id, slug: tenant.slug, name: tenant.name } : null,
        ...(billingOnly ? { billingOnly: true } : {}),
      },
    };
  }
}
