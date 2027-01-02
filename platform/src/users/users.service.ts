// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { PrismaService } from '../core/prisma.service';
import { AuditService } from '../audit/audit.service';
import { Prisma } from '@prisma/client';
import { assertPlatformAdminRemains } from '../core/platform-admins';
import { cancelInvitesFrom, endSessions } from '../core/sessions';
import { CreateUserDto, UpdateUserDto } from './dto';

const PUBLIC_FIELDS = {
  id: true,
  tenantId: true,
  email: true,
  name: true,
  firstName: true,
  lastName: true,
  phone: true,
  isPlatformAdmin: true,
  isTenantAdmin: true,
  emailVerifiedAt: true,
  createdAt: true,
  deletedAt: true,
  roles: { select: { role: { select: { id: true, name: true, appId: true } } } },
} as const;

/** Where audit detail holds an email address. */
const ADDRESS_KEYS = ['email', 'from', 'to'];

const PROFILE_KEYS = ['firstName', 'lastName', 'phone'] as const;

interface ProfileInput {
  firstName?: string;
  lastName?: string;
  name?: string;
  phone?: string;
}

/** Pick only the profile keys present on the DTO (so an update never nulls a
 *  field the caller didn't mention). */
function profileData(dto: ProfileInput): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const k of PROFILE_KEYS) if (dto[k] !== undefined) out[k] = dto[k];
  return out;
}

function fullName(first?: string | null, last?: string | null): string | null {
  return [first, last].filter(Boolean).join(' ').trim() || null;
}

@Injectable()
export class UsersService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
  ) {}

  list(tenantId?: string | null, includeDeleted = false) {
    return this.prisma.user.findMany({
      where: {
        ...(tenantId !== undefined ? { tenantId } : {}),
        ...(includeDeleted ? {} : { deletedAt: null }),
      },
      select: PUBLIC_FIELDS,
      orderBy: { createdAt: 'asc' },
    });
  }

  async get(id: string) {
    const user = await this.prisma.user.findUnique({ where: { id }, select: PUBLIC_FIELDS });
    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  async create(dto: CreateUserDto) {
    const email = dto.email.toLowerCase();
    const tenantId = dto.tenantId ?? null;
    if (tenantId !== null) {
      const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId } });
      if (!tenant) throw new NotFoundException('Tenant not found');
    }
    // Postgres treats NULLs as distinct in unique constraints, so enforce
    // (null tenant, email) uniqueness here rather than in the schema.
    const existing = await this.prisma.user.findFirst({ where: { tenantId, email } });
    if (existing) throw new ConflictException('A user with that email already exists');

    const name =
      dto.firstName || dto.lastName ? fullName(dto.firstName, dto.lastName) : (dto.name ?? null);
    const user = await this.prisma.user.create({
      data: {
        tenantId,
        email,
        ...profileData(dto),
        name,
        passwordHash: await bcrypt.hash(dto.password, 10),
        isPlatformAdmin: dto.isPlatformAdmin ?? false,
        isTenantAdmin: dto.isTenantAdmin ?? false,
        // Admin handed the credentials over directly — that is the identity proof.
        emailVerifiedAt: new Date(),
      },
      select: PUBLIC_FIELDS,
    });
    await this.audit.record('user.created', { tenantId: tenantId ?? undefined, userId: user.id });
    return user;
  }

  async update(id: string, dto: UpdateUserDto) {
    const existing = await this.get(id);

    // Email is the login identity, so a change here changes who can sign in.
    // Same manual uniqueness check as create(): Postgres treats NULLs as
    // distinct in unique constraints, so platform-level users (tenantId null)
    // are not covered by the schema constraint. `not: { id }` so saving the
    // form without touching the address is not a conflict with yourself.
    let email: string | undefined;
    if (dto.email !== undefined) {
      email = dto.email.toLowerCase();
      if (email !== existing.email) {
        const clash = await this.prisma.user.findFirst({
          where: { tenantId: existing.tenantId, email, id: { not: id } },
        });
        if (clash) throw new ConflictException('A user with that email already exists');
      }
    }
    // Recompute the display name when either name part changes, merging with
    // whatever's already stored so a single-field edit keeps the other half.
    let name: string | null | undefined;
    if (dto.firstName !== undefined || dto.lastName !== undefined) {
      name = fullName(
        dto.firstName ?? existing.firstName,
        dto.lastName ?? existing.lastName,
      );
    } else if (dto.name !== undefined) {
      name = dto.name;
    }
    const passwordHash = dto.password ? await bcrypt.hash(dto.password, 10) : undefined;
    const emailChanged = email !== undefined && email !== existing.email;

    // A password change is incident response: whoever knew the old one may
    // still hold a refresh token, and refresh rotates itself, so without this
    // an attacker keeps minting tokens for the full REFRESH_TOKEN_TTL_DAYS
    // while the admin believes the account is secured. The self-service reset
    // does the same. Demoting a platform admin is the same argument, and so is
    // changing the address: the account now belongs to another mailbox.
    const reason = dto.password
      ? 'password_changed'
      : existing.isPlatformAdmin && dto.isPlatformAdmin === false
        ? 'admin_demoted'
        : emailChanged
          ? 'email_changed'
          : null;

    const { user, sessions, passkeys } = await this.prisma.$transaction(async (tx) => {
      // Demoting the last platform admin locks the console exactly as deleting
      // them would, so it fails the same way.
      if (dto.isPlatformAdmin === false) await this.assertNotLastPlatformAdmin(tx, existing);
      const sessions = reason ? await endSessions(tx, id) : 0;
      // A passkey is a credential like the password: one added from a stolen
      // session would go on signing in after the password changed.
      const passkeys =
        dto.password && !dto.keepPasskeys
          ? (await tx.passkeyCredential.deleteMany({ where: { userId: id } })).count
          : 0;
      if (existing.isTenantAdmin && dto.isTenantAdmin === false) await cancelInvitesFrom(tx, id);
      const user = await tx.user.update({
        where: { id },
        data: {
          ...profileData(dto),
          ...(name !== undefined ? { name } : {}),
          // emailVerifiedAt is deliberately NOT cleared. Sign-in is refused for
          // an unverified mailbox, so clearing it would lock the account out
          // until someone clicked a link — including the platform admin renaming
          // their own account, who would then have no way back in. An admin
          // typing the address is the same identity proof create() relies on.
          ...(email !== undefined ? { email } : {}),
          isPlatformAdmin: dto.isPlatformAdmin,
          isTenantAdmin: dto.isTenantAdmin,
          ...(passwordHash ? { passwordHash } : {}),
        },
        select: PUBLIC_FIELDS,
      });
      return { user, sessions, passkeys };
    });

    if (sessions > 0) {
      await this.audit.record('auth.sessions_revoked', {
        tenantId: existing.tenantId ?? undefined,
        userId: id,
        detail: { count: sessions, reason },
      });
    }
    if (passkeys > 0) {
      await this.audit.record('auth.passkeys_removed', {
        tenantId: existing.tenantId ?? undefined,
        userId: id,
        detail: { count: passkeys, reason },
      });
    }

    if (emailChanged) {
      // Recorded because it changes who can sign in. Both addresses are kept:
      // the old one is what makes an unexpected change traceable afterwards.
      await this.audit.record('user.email_changed', {
        tenantId: existing.tenantId ?? undefined,
        userId: id,
        detail: { from: existing.email, to: email },
      });
    }

    return user;
  }

  /** See assertPlatformAdminRemains. Must run in the transaction that makes
   *  the change. */
  private async assertNotLastPlatformAdmin(
    tx: Prisma.TransactionClient,
    user: { id: string; isPlatformAdmin: boolean; deletedAt: Date | null },
  ) {
    if (!user.isPlatformAdmin || user.deletedAt) return;
    await assertPlatformAdminRemains(
      tx,
      { id: user.id },
      'This is the last platform admin — promote another account before removing this one',
    );
  }

  async remove(id: string) {
    const existing = await this.get(id);
    const user = await this.prisma.$transaction(async (tx) => {
      await this.assertNotLastPlatformAdmin(tx, existing);
      await endSessions(tx, id);
      await cancelInvitesFrom(tx, id);
      return tx.user.update({
        where: { id },
        data: { deletedAt: new Date() },
        select: PUBLIC_FIELDS,
      });
    });
    await this.audit.record('user.deleted', { userId: id });
    return user;
  }

  async restore(id: string) {
    await this.get(id);
    return this.prisma.$transaction(async (tx) => {
      // Again here, for accounts removed before removal ended sessions.
      await endSessions(tx, id);
      return tx.user.update({ where: { id }, data: { deletedAt: null }, select: PUBLIC_FIELDS });
    });
  }

  /**
   * Hard delete (erasure). Requires prior soft-delete, same safety pattern as
   * tenant purge. Audit rows survive but are unlinked from the user id and
   * lose the person's addresses, so the trail keeps its shape without
   * pointing at an erased person.
   */
  async purge(id: string) {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException('User not found');
    if (!user.deletedAt) {
      throw new ConflictException('Purge requires the user to be soft-deleted first');
    }
    await this.prisma.$transaction(async (tx) => {
      await this.eraseAddresses(tx, user);
      await tx.auditEvent.updateMany({ where: { userId: id }, data: { userId: null } });
      await tx.invite.deleteMany({ where: { tenantId: user.tenantId ?? '', email: user.email } });
      await tx.user.delete({ where: { id } });
    });
    await this.audit.record('user.purged', { tenantId: user.tenantId ?? undefined });
    return { ok: true };
  }

  /**
   * Blank this person's addresses, current and former, in the audit detail of
   * their own workspace. The same address elsewhere is another account.
   */
  private async eraseAddresses(
    tx: Prisma.TransactionClient,
    user: { id: string; tenantId: string | null; email: string },
  ) {
    const addresses = new Set([user.email]);
    const changes = await tx.auditEvent.findMany({
      where: { userId: user.id, action: 'user.email_changed' },
      select: { detail: true },
    });
    for (const { detail } of changes) {
      const { from, to } = (detail ?? {}) as { from?: unknown; to?: unknown };
      for (const value of [from, to]) if (typeof value === 'string') addresses.add(value);
    }
    const rows = await tx.auditEvent.findMany({
      where: {
        tenantId: user.tenantId,
        OR: [...addresses].flatMap((address) =>
          ADDRESS_KEYS.map((key) => ({ detail: { path: [key], equals: address } })),
        ),
      },
      select: { id: true, detail: true },
    });
    for (const row of rows) {
      const detail = { ...(row.detail as Prisma.JsonObject) };
      for (const key of ADDRESS_KEYS) {
        const value = detail[key];
        if (typeof value === 'string' && addresses.has(value)) detail[key] = '[erased]';
      }
      await tx.auditEvent.update({ where: { id: row.id }, data: { detail } });
    }
  }

  async setRoles(id: string, roles: string[]) {
    await this.get(id);
    const roleIds = [...new Set(roles)];
    const known = await this.prisma.role.count({ where: { id: { in: roleIds } } });
    if (known !== roleIds.length) throw new NotFoundException('Role not found');
    await this.prisma.$transaction([
      this.prisma.userRole.deleteMany({ where: { userId: id } }),
      this.prisma.userRole.createMany({ data: roleIds.map((roleId) => ({ userId: id, roleId })) }),
    ]);
    return this.get(id);
  }
}
