// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { ConflictException, NotFoundException } from '@nestjs/common';
import { UsersService } from './users.service';

const audit = { record: jest.fn().mockResolvedValue(undefined) };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const makeSvc = (prisma: any) => {
  // A transaction runs against the same fake, plus what every path touches.
  prisma.$transaction ??= jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma));
  prisma.$executeRaw ??= jest.fn().mockResolvedValue(1);
  prisma.refreshToken ??= { updateMany: jest.fn().mockResolvedValue({ count: 0 }) };
  prisma.passkeyCredential ??= { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) };
  prisma.invite ??= { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) };
  return new UsersService(prisma, audit as any);
};

/** The data of the update that changed the account, not the one that ended
 *  its sessions. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const accountUpdate = (prisma: any) =>
  prisma.user.update.mock.calls
    .map(([arg]: [{ data: Record<string, unknown> }]) => arg.data)
    .find((data: Record<string, unknown>) => !('sessionsEndedAt' in data));

beforeEach(() => jest.clearAllMocks());

// ── profile / name derivation ────────────────────────────────────────────────

function makeProfilePrisma(existing: Record<string, unknown> | null = null) {
  return {
    user: {
      findFirst: jest.fn().mockResolvedValue(null), // no email conflict
      findUnique: jest.fn().mockResolvedValue(existing),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => data),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => data),
    },
  };
}

// ── last-platform-admin lockout guard ────────────────────────────────────────
//
// The console has no recovery path: with the last platform admin gone,
// tenants, apps and users are reachable only by editing the database.

function makeAdminPrisma(user: Record<string, unknown>, otherAdmins: number) {
  return {
    user: {
      findUnique: jest.fn().mockResolvedValue(user),
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(otherAdmins),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => data),
    },
  };
}

const lastAdmin = { id: 'u1', isPlatformAdmin: true, deletedAt: null, email: 'a@b.co' };

describe('UsersService last-platform-admin guard', () => {
  it('refuses to soft-delete the only platform admin', async () => {
    const prisma = makeAdminPrisma(lastAdmin, 0);
    await expect(makeSvc(prisma).remove('u1')).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('allows deleting a platform admin when another one remains', async () => {
    const prisma = makeAdminPrisma(lastAdmin, 1);
    await makeSvc(prisma).remove('u1');
    expect(accountUpdate(prisma).deletedAt).toBeInstanceOf(Date);
  });

  it('refuses to demote the only platform admin', async () => {
    const prisma = makeAdminPrisma(lastAdmin, 0);
    await expect(
      makeSvc(prisma).update('u1', { isPlatformAdmin: false }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('leaves ordinary users alone', async () => {
    const prisma = makeAdminPrisma(
      { id: 'u2', isPlatformAdmin: false, deletedAt: null, email: 'c@d.co' },
      0,
    );
    await makeSvc(prisma).remove('u2');
    expect(prisma.user.update).toHaveBeenCalled();
    expect(prisma.user.count).not.toHaveBeenCalled();
  });

  it('does not count an already-deleted admin as the last one', async () => {
    const prisma = makeAdminPrisma(
      { id: 'u3', isPlatformAdmin: true, deletedAt: new Date(), email: 'e@f.co' },
      0,
    );
    await makeSvc(prisma).remove('u3');
    expect(prisma.user.update).toHaveBeenCalled();
  });
});

describe('UsersService.create name derivation', () => {
  it('derives the display name from first + last', async () => {
    const prisma = makeProfilePrisma();
    await makeSvc(prisma).create({
      email: 'a@b.co',
      password: 'x',
      firstName: 'Ada',
      lastName: 'Lovelace',
    });
    const data = prisma.user.create.mock.calls[0][0].data;
    expect(data.name).toBe('Ada Lovelace');
    expect(data.firstName).toBe('Ada');
    expect(data.lastName).toBe('Lovelace');
  });

  it('falls back to an explicit name when no first/last given', async () => {
    const prisma = makeProfilePrisma();
    await makeSvc(prisma).create({ email: 'a@b.co', password: 'x', name: 'Legacy Name' });
    expect(prisma.user.create.mock.calls[0][0].data.name).toBe('Legacy Name');
  });

  it('stores phone and omits keys that were not provided', async () => {
    const prisma = makeProfilePrisma();
    await makeSvc(prisma).create({ email: 'a@b.co', password: 'x', firstName: 'Ada', phone: '555' });
    const data = prisma.user.create.mock.calls[0][0].data;
    expect(data.phone).toBe('555');
    expect('lastName' in data).toBe(false);
  });
});

describe('UsersService.update name derivation', () => {
  it('re-merges a single changed name part with the stored other half', async () => {
    const prisma = makeProfilePrisma({ firstName: 'Ada', lastName: 'Lovelace' });
    await makeSvc(prisma).update('u1', { lastName: 'Byron' });
    expect(prisma.user.update.mock.calls[0][0].data.name).toBe('Ada Byron');
  });

  it('leaves name untouched when only phone changes', async () => {
    const prisma = makeProfilePrisma({ firstName: 'Ada', lastName: 'Lovelace' });
    await makeSvc(prisma).update('u1', { phone: '555' });
    const data = prisma.user.update.mock.calls[0][0].data;
    expect('name' in data).toBe(false);
    expect(data.phone).toBe('555');
  });
});

// ── purge (erasure) ──────────────────────────────────────────────────────────

function makePurgePrisma(user: Record<string, unknown> | null) {
  return {
    user: {
      findUnique: jest.fn().mockResolvedValue(user),
      delete: jest.fn().mockResolvedValue({}),
    },
    auditEvent: {
      updateMany: jest.fn().mockResolvedValue({ count: 2 }),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
    },
  };
}

describe('UsersService.purge', () => {
  it('refuses to purge a user that is not soft-deleted', async () => {
    const prisma = makePurgePrisma({ id: 'u1', tenantId: 't1', deletedAt: null });
    await expect(makeSvc(prisma).purge('u1')).rejects.toBeInstanceOf(ConflictException);
  });

  it('unlinks audit rows and hard-deletes the user', async () => {
    const prisma = makePurgePrisma({ id: 'u1', tenantId: 't1', deletedAt: new Date() });
    const out = await makeSvc(prisma).purge('u1');
    expect(out).toEqual({ ok: true });
    expect(prisma.auditEvent.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1' },
      data: { userId: null },
    });
    expect(prisma.user.delete).toHaveBeenCalledWith({ where: { id: 'u1' } });
    expect(audit.record).toHaveBeenCalledWith('user.purged', { tenantId: 't1' });
  });

  it('erases current and former addresses from the audit detail', async () => {
    const prisma = makePurgePrisma({ id: 'u1', tenantId: 't1', email: 'new@x.co', deletedAt: new Date() });
    const changed = { id: 'e1', detail: { from: 'old@x.co', to: 'new@x.co' } };
    const invited = { id: 'e2', detail: { memberId: 'u1', email: 'old@x.co' } };
    prisma.auditEvent.findMany.mockResolvedValueOnce([changed]).mockResolvedValueOnce([changed, invited]);

    await makeSvc(prisma).purge('u1');

    // Only this workspace's rows: the address elsewhere is another account.
    expect(prisma.auditEvent.findMany.mock.calls[1][0].where.tenantId).toBe('t1');
    expect(prisma.auditEvent.update).toHaveBeenCalledWith({
      where: { id: 'e1' },
      data: { detail: { from: '[erased]', to: '[erased]' } },
    });
    expect(prisma.auditEvent.update).toHaveBeenCalledWith({
      where: { id: 'e2' },
      data: { detail: { memberId: 'u1', email: '[erased]' } },
    });
  });
});

// -- email change (admin-editable identity) ----------------------------------
//
// Email is what a user signs in with, so these guard the two ways this can go
// wrong: silently colliding with another account, and locking someone out.

function makeEmailPrisma(existing: Record<string, unknown>, clash: unknown = null) {
  return {
    user: {
      findUnique: jest.fn().mockResolvedValue(existing),
      findFirst: jest.fn().mockResolvedValue(clash),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => data),
    },
  };
}

const EXISTING = { id: "u1", tenantId: null, email: "old@example.com" };

describe("UsersService.update email", () => {
  it("changes the address and lowercases it", async () => {
    const prisma = makeEmailPrisma(EXISTING);
    await makeSvc(prisma).update("u1", { email: "New@Evomedia.NET" });
    expect(accountUpdate(prisma).email).toBe("new@evomedia.net");
  });

  it("rejects an address already used in the same tenant", async () => {
    const prisma = makeEmailPrisma(EXISTING, { id: "u2" });
    await expect(makeSvc(prisma).update("u1", { email: "taken@example.com" })).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it("excludes the user itself, so re-saving an unchanged form is not a conflict", async () => {
    const prisma = makeEmailPrisma(EXISTING);
    await makeSvc(prisma).update("u1", { email: "old@example.com" });
    // Same address: no lookup needed at all, and certainly no conflict.
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
    expect(prisma.user.update).toHaveBeenCalled();
  });

  it("does NOT clear emailVerifiedAt", async () => {
    // Sign-in is refused for an unverified mailbox, so clearing this would lock
    // the account out - including a platform admin renaming their own account.
    const prisma = makeEmailPrisma(EXISTING);
    await makeSvc(prisma).update("u1", { email: "new@example.com" });
    expect(accountUpdate(prisma)).not.toHaveProperty("emailVerifiedAt");
  });

  it("audits the change with both addresses", async () => {
    const prisma = makeEmailPrisma(EXISTING);
    await makeSvc(prisma).update("u1", { email: "new@example.com" });
    expect(audit.record).toHaveBeenCalledWith(
      "user.email_changed",
      expect.objectContaining({ detail: { from: "old@example.com", to: "new@example.com" } }),
    );
  });

  it("does not audit when the address is unchanged", async () => {
    const prisma = makeEmailPrisma(EXISTING);
    await makeSvc(prisma).update("u1", { email: "old@example.com" });
    expect(audit.record).not.toHaveBeenCalled();
  });

  it("leaves the address alone when the field is omitted", async () => {
    const prisma = makeEmailPrisma(EXISTING);
    await makeSvc(prisma).update("u1", { firstName: "Ada" });
    expect(prisma.user.update.mock.calls[0][0].data).not.toHaveProperty("email");
    expect(audit.record).not.toHaveBeenCalled();
  });
});


describe('UsersService.update revokes sessions', () => {
  // A password change is incident response. Refresh tokens rotate themselves,
  // so without revocation an attacker keeps minting tokens for the full
  // REFRESH_TOKEN_TTL_DAYS while the admin believes the account is secured.
  // The self-service reset already did this; the admin path did not (#129).
  const makePrisma = () => ({
    user: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'u1',
        email: 'a@b.test',
        tenantId: 't1',
        isPlatformAdmin: true,
      }),
      update: jest.fn().mockResolvedValue({ id: 'u1', email: 'a@b.test' }),
      count: jest.fn().mockResolvedValue(5),
    },
    refreshToken: { updateMany: jest.fn().mockResolvedValue({ count: 2 }) },
  });

  it('revokes live refresh tokens when the password is changed', async () => {
    const prisma = makePrisma();
    await makeSvc(prisma).update('u1', { password: 'a new long passphrase' });

    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
  });

  it('revokes live refresh tokens when a platform admin is demoted', async () => {
    const prisma = makePrisma();
    await makeSvc(prisma).update('u1', { isPlatformAdmin: false });

    expect(prisma.refreshToken.updateMany).toHaveBeenCalled();
  });

  it('leaves sessions alone for an unrelated profile edit', async () => {
    const prisma = makePrisma();
    await makeSvc(prisma).update('u1', { firstName: 'Renamed' });

    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
  });

  it('ends sessions when the address changes: the account is another mailbox now', async () => {
    const prisma = { ...makePrisma(), refreshToken: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) } };
    (prisma.user as Record<string, unknown>).findFirst = jest.fn().mockResolvedValue(null);
    await makeSvc(prisma).update('u1', { email: 'other@b.test' });
    expect(prisma.refreshToken.updateMany).toHaveBeenCalled();
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: { sessionsEndedAt: expect.any(Date) },
    });
  });

  it('removes passkeys with the old password, unless told to keep them', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const prisma: any = makePrisma();
    await makeSvc(prisma).update('u1', { password: 'a new long passphrase', keepPasskeys: true });
    expect(prisma.passkeyCredential.deleteMany).not.toHaveBeenCalled();
    prisma.passkeyCredential.deleteMany.mockResolvedValue({ count: 2 });
    await makeSvc(prisma).update('u1', { password: 'a new long passphrase' });
    expect(prisma.passkeyCredential.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
    expect(audit.record).toHaveBeenCalledWith(
      'auth.passkeys_removed',
      expect.objectContaining({ detail: { count: 2, reason: 'password_changed' } }),
    );
  });
});

describe('UsersService removal and ids', () => {
  it('ends sessions and withdraws open invites on removal, and ends sessions again on restore', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const prisma: any = makeAdminPrisma({ id: 'u2', isPlatformAdmin: false, deletedAt: null }, 1);
    const svc = makeSvc(prisma);
    await svc.remove('u2');
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.invite.deleteMany).toHaveBeenCalledWith({
      where: { invitedById: 'u2', acceptedAt: null },
    });
    await svc.restore('u2');
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledTimes(2);
  });

  it('takes the lock before counting the admins that remain', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const prisma: any = makeAdminPrisma(lastAdmin, 1);
    await makeSvc(prisma).remove('u1');
    expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.user.count.mock.invocationCallOrder[0],
    );
  });

  it('404s on an unknown role or workspace instead of failing on the foreign key', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const prisma: any = makeAdminPrisma({ id: 'u2', isPlatformAdmin: false, deletedAt: null }, 1);
    prisma.role = { count: jest.fn().mockResolvedValue(1) };
    prisma.tenant = { findUnique: jest.fn().mockResolvedValue(null) };
    await expect(makeSvc(prisma).setRoles('u2', ['r1', 'ghost'])).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      makeSvc(prisma).create({ email: 'a@b.co', password: 'x', tenantId: 'ghost' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
