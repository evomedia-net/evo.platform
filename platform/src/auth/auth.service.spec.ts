// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AuthService, WorkspaceLapsedException } from './auth.service';
import { KeysService } from '../core/keys.service';

describe('AuthService.login', () => {
  const keys = new KeysService();
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const passwordHash = bcrypt.hashSync('correct-password', 10);

  const tenant = { id: 't1', slug: 'acme', name: 'Acme', status: 'ACTIVE', deletedAt: null };
  const user = {
    id: 'u1',
    tenantId: 't1',
    email: 'owner@acme.example',
    passwordHash,
    name: 'Owner',
    isPlatformAdmin: false,
    isTenantAdmin: false,
    emailVerifiedAt: new Date('2026-01-01'),
    deletedAt: null,
    roles: [{ role: { name: 'admin', app: { clientId: 'app_demo' } } }],
  };

  const enabledAccess = {
    tenantId: 't1',
    appId: 'a1',
    status: 'ACTIVE',
    plan: 'free',
    trialEndsAt: null,
    graceUntil: null,
  };

  let prisma: {
    tenant: { findFirst: jest.Mock };
    user: { findFirst: jest.Mock; findMany: jest.Mock };
    refreshToken: { create: jest.Mock };
    app: { findFirst: jest.Mock };
    appTenant: { findUnique: jest.Mock; findMany: jest.Mock };
  };
  let svc: AuthService;

  beforeAll(() => keys.loadOrGenerate(mkdtempSync(join(tmpdir(), 'evokeys-'))));

  beforeEach(() => {
    prisma = {
      tenant: { findFirst: jest.fn().mockResolvedValue(tenant) },
      user: { findFirst: jest.fn().mockResolvedValue(user), findMany: jest.fn().mockResolvedValue([]) },
      refreshToken: { create: jest.fn().mockResolvedValue({}) },
      app: { findFirst: jest.fn().mockResolvedValue({ id: 'a1', clientId: 'app_demo' }) },
      appTenant: {
        findUnique: jest.fn().mockResolvedValue(enabledAccess),
        findMany: jest.fn().mockResolvedValue([enabledAccess]),
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    svc = new AuthService(prisma as any, keys, audit as any);
  });

  it('issues tenant-scoped tokens on valid credentials', async () => {
    const result = await svc.login({
      tenantSlug: 'acme',
      email: 'owner@acme.example',
      password: 'correct-password',
      clientId: 'app_demo',
    });
    const claims = keys.verify<Record<string, unknown>>(result.accessToken);
    expect(claims.tenant_slug).toBe('acme');
    expect(claims.roles).toEqual(['admin']);
    expect(claims.app).toBe('app_demo');
    expect(result.refreshToken).toBeTruthy();
    expect(prisma.refreshToken.create).toHaveBeenCalled();
  });

  it('rejects a wrong password', async () => {
    await expect(
      svc.login({ tenantSlug: 'acme', email: 'owner@acme.example', password: 'wrong' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects login into a suspended tenant', async () => {
    prisma.tenant.findFirst.mockResolvedValue({ ...tenant, status: 'SUSPENDED' });
    await expect(
      svc.login({ tenantSlug: 'acme', email: 'owner@acme.example', password: 'correct-password' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('blocks login once the PAST_DUE grace window has expired', async () => {
    prisma.tenant.findFirst.mockResolvedValue({
      ...tenant,
      status: 'PAST_DUE',
      graceUntil: new Date(Date.now() - 1000),
    });
    await expect(
      svc.login({ tenantSlug: 'acme', email: 'owner@acme.example', password: 'correct-password' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('allows login while the PAST_DUE grace window is still open', async () => {
    prisma.tenant.findFirst.mockResolvedValue({
      ...tenant,
      status: 'PAST_DUE',
      graceUntil: new Date(Date.now() + 86_400_000),
    });
    const result = await svc.login({
      tenantSlug: 'acme',
      email: 'owner@acme.example',
      password: 'correct-password',
    });
    expect(result.accessToken).toBeTruthy();
  });

  it('refuses login while the email is unverified', async () => {
    prisma.user.findFirst.mockResolvedValue({ ...user, emailVerifiedAt: null });
    await expect(
      svc.login({ tenantSlug: 'acme', email: 'owner@acme.example', password: 'correct-password' }),
    ).rejects.toMatchObject({ message: 'Email not verified' });
  });

  it('answers 401, not 403, when the password is wrong for a suspended tenant', async () => {
    prisma.tenant.findFirst.mockResolvedValue({ ...tenant, status: 'SUSPENDED' });
    await expect(
      svc.login({ tenantSlug: 'acme', email: 'owner@acme.example', password: 'wrong' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('runs a bcrypt compare even when no account matches, so timing cannot enumerate', async () => {
    prisma.user.findFirst.mockResolvedValue(null);
    const compare = jest.spyOn(bcrypt, 'compare');
    await expect(
      svc.login({ tenantSlug: 'acme', email: 'ghost@acme.example', password: 'whatever' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(compare).toHaveBeenCalledTimes(1);
    compare.mockRestore();
  });

  it('rejects an unknown tenant slug without leaking its absence', async () => {
    prisma.tenant.findFirst.mockResolvedValue(null);
    await expect(
      svc.login({ tenantSlug: 'ghost', email: 'owner@acme.example', password: 'correct-password' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  describe('blank workspace (console sign-in)', () => {
    const admin = { ...user, isPlatformAdmin: true, tenant };

    it('finds a platform admin whose account lives in a workspace, as reset does', async () => {
      prisma.user.findFirst.mockResolvedValue(null);
      prisma.user.findMany.mockResolvedValue([admin]);
      const result = await svc.login({ email: 'OWNER@acme.example', password: 'correct-password' });
      const claims = keys.verify<Record<string, unknown>>(result.accessToken);
      expect(claims.tenant_slug).toBe('acme');
      expect(prisma.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ email: 'owner@acme.example', isPlatformAdmin: true }),
        }),
      );
    });

    it('still checks the password', async () => {
      prisma.user.findFirst.mockResolvedValue(null);
      prisma.user.findMany.mockResolvedValue([admin]);
      await expect(
        svc.login({ email: 'owner@acme.example', password: 'wrong' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('refuses when more than one workspace holds an admin with that email', async () => {
      prisma.user.findFirst.mockResolvedValue(null);
      prisma.user.findMany.mockResolvedValue([admin, { ...admin, id: 'u2', tenantId: 't2' }]);
      await expect(
        svc.login({ email: 'owner@acme.example', password: 'correct-password' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('does not widen an app login or a login that names a workspace', async () => {
      prisma.user.findFirst.mockResolvedValue(null);
      prisma.user.findMany.mockResolvedValue([admin]);
      await expect(
        svc.login({ email: 'owner@acme.example', password: 'correct-password', clientId: 'app_demo' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(
        svc.login({ tenantSlug: 'acme', email: 'owner@acme.example', password: 'correct-password' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(prisma.user.findMany).not.toHaveBeenCalled();
    });

    it('still refuses an admin of a suspended workspace', async () => {
      prisma.user.findFirst.mockResolvedValue(null);
      prisma.user.findMany.mockResolvedValue([{ ...admin, tenant: { ...tenant, status: 'SUSPENDED' } }]);
      await expect(
        svc.login({ email: 'owner@acme.example', password: 'correct-password' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // App enablement: a login scoped to an app requires an enabled AppTenant row
  const appLogin = {
    tenantSlug: 'acme',
    email: 'owner@acme.example',
    password: 'correct-password',
    clientId: 'app_demo',
  };

  it('rejects an app-scoped login when the app is not enabled for the tenant', async () => {
    prisma.appTenant.findUnique.mockResolvedValue(null);
    await expect(svc.login(appLogin)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('rejects an app-scoped login for an unknown clientId', async () => {
    prisma.app.findFirst.mockResolvedValue(null);
    await expect(svc.login(appLogin)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('rejects when app access is suspended for the tenant', async () => {
    prisma.appTenant.findUnique.mockResolvedValue({ ...enabledAccess, status: 'SUSPENDED' });
    await expect(svc.login(appLogin)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('rejects once the app trial has ended', async () => {
    prisma.appTenant.findUnique.mockResolvedValue({
      ...enabledAccess,
      status: 'TRIAL',
      trialEndsAt: new Date(Date.now() - 1000),
    });
    await expect(svc.login(appLogin)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('allows login while the app trial is still running', async () => {
    prisma.appTenant.findUnique.mockResolvedValue({
      ...enabledAccess,
      status: 'TRIAL',
      trialEndsAt: new Date(Date.now() + 86_400_000),
    });
    const result = await svc.login(appLogin);
    expect(result.accessToken).toBeTruthy();
  });

  it('rejects once the app-level PAST_DUE grace window has expired', async () => {
    prisma.appTenant.findUnique.mockResolvedValue({
      ...enabledAccess,
      status: 'PAST_DUE',
      graceUntil: new Date(Date.now() - 1000),
    });
    await expect(svc.login(appLogin)).rejects.toBeInstanceOf(ForbiddenException);
  });

  // #371: a lapsed workspace's admins sign in billing-only, so they can pay.
  describe('when the workspace has lapsed', () => {
    const admin = { ...user, isTenantAdmin: true };
    const lapsedAccess: [string, Record<string, unknown>][] = [
      ['the trial has ended', { status: 'TRIAL', trialEndsAt: new Date(Date.now() - 1000) }],
      ['the grace window has closed', { status: 'PAST_DUE', graceUntil: new Date(Date.now() - 1000) }],
    ];

    it.each(lapsedAccess)('gives an admin a billing-only session when %s', async (_l, patch) => {
      prisma.user.findFirst.mockResolvedValue(admin);
      prisma.appTenant.findUnique.mockResolvedValue({ ...enabledAccess, ...patch });
      const result = await svc.login(appLogin);
      const claims = keys.verify<Record<string, unknown>>(result.accessToken);
      expect(claims.billing_only).toBe(true);
      expect(result.user.billingOnly).toBe(true);
      expect(audit.record).toHaveBeenLastCalledWith(
        'auth.login',
        expect.objectContaining({ detail: { method: 'password', billingOnly: true } }),
      );
    });

    it('tells a member who is not an admin who can fix it', async () => {
      prisma.appTenant.findUnique.mockResolvedValue({ ...enabledAccess, ...lapsedAccess[0][1] });
      const err = await svc.login(appLogin).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WorkspaceLapsedException);
      expect((err as Error).message).toMatch(/workspace admin can sign in to subscribe/);
    });

    it('gives an admin a billing-only session when the workspace grace has closed', async () => {
      prisma.user.findFirst.mockResolvedValue(admin);
      prisma.tenant.findFirst.mockResolvedValue({
        ...tenant,
        status: 'PAST_DUE',
        graceUntil: new Date(Date.now() - 1000),
      });
      const result = await svc.login(appLogin);
      expect(result.user.billingOnly).toBe(true);
    });

    // "Lapsed" and "suspended" must not share a door.
    it('still refuses an admin whose app access an operator suspended', async () => {
      prisma.user.findFirst.mockResolvedValue(admin);
      prisma.appTenant.findUnique.mockResolvedValue({ ...enabledAccess, status: 'SUSPENDED' });
      const err = await svc.login(appLogin).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err).not.toBeInstanceOf(WorkspaceLapsedException);
    });

    it('still refuses an admin of a suspended workspace', async () => {
      prisma.user.findFirst.mockResolvedValue(admin);
      prisma.tenant.findFirst.mockResolvedValue({ ...tenant, status: 'SUSPENDED' });
      const err = await svc.login(appLogin).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err).not.toBeInstanceOf(WorkspaceLapsedException);
    });

    it('issues an ordinary session, with no billing-only flag, to a paid workspace', async () => {
      prisma.user.findFirst.mockResolvedValue(admin);
      const result = await svc.login(appLogin);
      const claims = keys.verify<Record<string, unknown>>(result.accessToken);
      expect(claims).not.toHaveProperty('billing_only');
      expect(result.user).not.toHaveProperty('billingOnly');
    });
  });

  it('skips the enablement gate for tenant logins without an app scope', async () => {
    prisma.appTenant.findUnique.mockResolvedValue(null);
    const result = await svc.login({
      tenantSlug: 'acme',
      email: 'owner@acme.example',
      password: 'correct-password',
    });
    expect(result.accessToken).toBeTruthy();
    expect(prisma.appTenant.findUnique).not.toHaveBeenCalled();
  });

  describe('a workspace login that names no app', () => {
    const over = { ...enabledAccess, status: 'TRIAL', trialEndsAt: new Date(Date.now() - 1000) };
    const suspended = { ...enabledAccess, status: 'SUSPENDED' };
    const signIn = async (as: Record<string, unknown>, rows: unknown[]) => {
      prisma.user.findFirst.mockResolvedValue({ ...user, ...as });
      prisma.appTenant.findMany.mockResolvedValue(rows);
      const out = await svc.login({ tenantSlug: 'acme', email: user.email, password: 'correct-password' });
      return keys.verify<Record<string, unknown>>(out.accessToken).billing_only === true;
    };

    it('is billing-only for an admin when every app has lapsed', async () => {
      expect(await signIn({ isTenantAdmin: true }, [over, suspended])).toBe(true);
      await expect(signIn({}, [over])).rejects.toBeInstanceOf(WorkspaceLapsedException);
    });

    it('is a full one while any app is open, or when payment would reopen none', async () => {
      expect(await signIn({ isTenantAdmin: true }, [over, enabledAccess])).toBe(false);
      expect(await signIn({ isTenantAdmin: true }, [suspended])).toBe(false);
      expect(await signIn({ isTenantAdmin: true }, [])).toBe(false);
    });

    it('never shuts a platform admin out of the console', async () => {
      expect(await signIn({ isPlatformAdmin: true }, [over])).toBe(false);
    });
  });

  it('a lapsed workspace does not open an app that is suspended or was never enabled', async () => {
    prisma.tenant.findFirst.mockResolvedValue({
      ...tenant,
      status: 'PAST_DUE',
      graceUntil: new Date(Date.now() - 1000),
    });
    prisma.user.findFirst.mockResolvedValue({ ...user, isTenantAdmin: true });
    for (const row of [null, { ...enabledAccess, status: 'SUSPENDED' }]) {
      prisma.appTenant.findUnique.mockResolvedValue(row);
      const attempt = svc.login({
        tenantSlug: 'acme',
        email: user.email,
        password: 'correct-password',
        clientId: 'app_demo',
      });
      await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
      await expect(attempt).rejects.not.toBeInstanceOf(WorkspaceLapsedException);
    }
  });
});

describe('AuthService.refresh tenant gate', () => {
  const keys = new KeysService();
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const keysDir = () => mkdtempSync(join(tmpdir(), 'evokeys-'));
  const user = {
    id: 'u1',
    email: 'owner@acme.example',
    deletedAt: null,
    emailVerifiedAt: new Date(),
    isPlatformAdmin: false,
    isTenantAdmin: true,
    roles: [],
    tenantId: 't1',
  };

  const storedFor = (tenant: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    id: 'rt1',
    userId: 'u1',
    revokedAt: null,
    expiresAt: new Date(Date.now() + 60_000),
    appClientId: null,
    user: { ...user, tenant },
    ...extra,
  });

  const makeSvc = (tenant: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const prisma = {
      refreshToken: {
        findUnique: jest.fn().mockResolvedValue(storedFor(tenant, extra)),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
        create: jest.fn().mockResolvedValue({}),
      },
      app: { findFirst: jest.fn().mockResolvedValue(null) },
      appTenant: {
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { svc: new AuthService(prisma as any, keys, audit as any), prisma };
  };

  beforeAll(() => keys.loadOrGenerate(keysDir()));

  // The gate existed on login and not on refresh, so a tenant whose PAST_DUE
  // grace window had closed kept working indefinitely for anyone holding a
  // refresh token: each call rotates a fresh 30-day token, and the billing
  // lockout only ever reached users who fully signed out (security #129).
  it('refuses a member who is not an admin once the PAST_DUE grace window has closed', async () => {
    const past = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const { svc } = makeSvc(
      { id: 't1', status: 'PAST_DUE', graceUntil: past, deletedAt: null },
      { user: { ...user, isTenantAdmin: false, tenant: { id: 't1', status: 'PAST_DUE', graceUntil: past, deletedAt: null } } },
    );

    await expect(svc.refresh('raw')).rejects.toBeInstanceOf(ForbiddenException);
  });

  // #371: the admin keeps a billing-only session, and the refresh after the
  // payment lands is a full one, with no second sign-in.
  it('refreshes an admin into billing-only once grace closes, and back once paid', async () => {
    const past = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const lapsed = makeSvc({ id: 't1', status: 'PAST_DUE', graceUntil: past, deletedAt: null });
    const during = await lapsed.svc.refresh('raw');
    expect(keys.verify<Record<string, unknown>>(during.accessToken).billing_only).toBe(true);

    const paid = makeSvc({ id: 't1', status: 'ACTIVE', graceUntil: null, deletedAt: null });
    const after = await paid.svc.refresh('raw');
    expect(keys.verify<Record<string, unknown>>(after.accessToken)).not.toHaveProperty('billing_only');
  });

  it('still refuses an admin of a suspended workspace', async () => {
    const { svc } = makeSvc({ id: 't1', status: 'SUSPENDED', graceUntil: null, deletedAt: null });

    await expect(svc.refresh('raw')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('still refreshes while the grace window is open', async () => {
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const { svc } = makeSvc({ id: 't1', status: 'PAST_DUE', graceUntil: future, deletedAt: null });

    await expect(svc.refresh('raw')).resolves.toBeDefined();
  });

  it('still refreshes an ACTIVE tenant', async () => {
    const { svc } = makeSvc({ id: 't1', status: 'ACTIVE', graceUntil: null, deletedAt: null });

    await expect(svc.refresh('raw')).resolves.toBeDefined();
  });
});

// An app's own session outlives the access token it was made from. Before
// this an app had nothing to ask, so a member deactivated on the platform, or
// a workspace suspended there, kept working in the app until that session
// expired. The answer must be the login door, and must say nothing about a
// workspace the calling app has no relationship with.
describe('AuthService.memberStanding', () => {
  const keys = new KeysService();
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const app = { clientId: 'app_demo' };
  const tenant = { id: 't1', slug: 'acme', status: 'ACTIVE', graceUntil: null, deletedAt: null };
  const member = {
    id: 'u1',
    tenantId: 't1',
    isTenantAdmin: true,
    emailVerifiedAt: new Date('2026-01-01'),
    deletedAt: null,
    roles: [
      { role: { name: 'admin', app: { clientId: 'app_demo' } } },
      { role: { name: 'auditor', app: { clientId: 'app_other' } } },
    ],
  };
  const access = { tenantId: 't1', appId: 'a1', status: 'ACTIVE', trialEndsAt: null, graceUntil: null };
  const INACTIVE = { active: false, tenantAdmin: false, roles: [] };

  let prisma: {
    tenant: { findUnique: jest.Mock };
    user: { findFirst: jest.Mock };
    app: { findFirst: jest.Mock };
    appTenant: { findUnique: jest.Mock };
  };
  let svc: AuthService;

  beforeEach(() => {
    prisma = {
      tenant: { findUnique: jest.fn().mockResolvedValue(tenant) },
      user: { findFirst: jest.fn().mockResolvedValue(member) },
      app: { findFirst: jest.fn().mockResolvedValue({ id: 'a1', clientId: 'app_demo' }) },
      appTenant: { findUnique: jest.fn().mockResolvedValue(access) },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    svc = new AuthService(prisma as any, keys, audit as any);
  });

  it("answers active, with the admin flag and only the calling app's roles", async () => {
    expect(await svc.memberStanding('t1', 'u1', app)).toEqual({
      active: true,
      tenantAdmin: true,
      roles: ['admin'],
      billingOnly: false,
    });
    // The member is looked up inside the named workspace, never by id alone:
    // a user id from one workspace must not answer for another.
    expect(prisma.user.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'u1', tenantId: 't1', deletedAt: null } }),
    );
  });

  it('answers not active for a deactivated or unknown member', async () => {
    // deletedAt is in the query, so a deactivated member simply is not found.
    prisma.user.findFirst.mockResolvedValue(null);
    expect(await svc.memberStanding('t1', 'u1', app)).toEqual(INACTIVE);
  });

  it('answers not active while the mailbox is unproven, as login does', async () => {
    prisma.user.findFirst.mockResolvedValue({ ...member, emailVerifiedAt: null });
    expect(await svc.memberStanding('t1', 'u1', app)).toEqual(INACTIVE);
  });

  const unusableTenants: [string, Record<string, unknown>][] = [
    ['suspended', { status: 'SUSPENDED' }],
    ['soft-deleted', { deletedAt: new Date() }],
  ];
  it.each(unusableTenants)('answers not active for a %s workspace', async (_label, patch) => {
    prisma.tenant.findUnique.mockResolvedValue({ ...tenant, ...patch });
    expect(await svc.memberStanding('t1', 'u1', app)).toEqual(INACTIVE);
  });

  it('stays active while the billing grace window is open', async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      ...tenant,
      status: 'PAST_DUE',
      graceUntil: new Date(Date.now() + 86_400_000),
    });
    expect((await svc.memberStanding('t1', 'u1', app)).active).toBe(true);
  });

  it('answers not active when the app access is suspended', async () => {
    prisma.appTenant.findUnique.mockResolvedValue({ ...access, status: 'SUSPENDED' });
    expect(await svc.memberStanding('t1', 'u1', app)).toEqual(INACTIVE);
  });

  // #371: a lapsed workspace keeps its admins billing-only, so the app's
  // standing check does not end the session opened to pay. Its other
  // members are out.
  const lapsed: [string, () => void][] = [
    ['the app trial has ended', () =>
      prisma.appTenant.findUnique.mockResolvedValue({
        ...access, status: 'TRIAL', trialEndsAt: new Date(Date.now() - 1000),
      })],
    ['the app grace has expired', () =>
      prisma.appTenant.findUnique.mockResolvedValue({
        ...access, status: 'PAST_DUE', graceUntil: new Date(Date.now() - 1000),
      })],
    ['the workspace grace has expired', () =>
      prisma.tenant.findUnique.mockResolvedValue({
        ...tenant, status: 'PAST_DUE', graceUntil: new Date(Date.now() - 1000),
      })],
  ];
  it.each(lapsed)('answers billing-only for an admin when %s', async (_label, arrange) => {
    arrange();
    expect(await svc.memberStanding('t1', 'u1', app)).toEqual({
      active: true,
      tenantAdmin: true,
      roles: ['admin'],
      billingOnly: true,
    });
  });
  it.each(lapsed)('answers not active for a non-admin when %s', async (_label, arrange) => {
    arrange();
    prisma.user.findFirst.mockResolvedValue({ ...member, isTenantAdmin: false });
    expect(await svc.memberStanding('t1', 'u1', app)).toEqual(INACTIVE);
  });

  // The cross-app case. The member exists and is in good standing, but the
  // calling app has no AppTenant row for that workspace. It gets the same
  // soft answer as an unknown workspace, and the member is never read.
  it('tells an app nothing about a workspace it has no relationship with', async () => {
    prisma.appTenant.findUnique.mockResolvedValue(null);
    expect(await svc.memberStanding('t1', 'u1', app)).toEqual(INACTIVE);
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
    expect(prisma.appTenant.findUnique).toHaveBeenCalledWith({
      where: { tenantId_appId: { tenantId: 't1', appId: 'a1' } },
    });
  });

  it('answers not active for an unknown workspace without reading the member', async () => {
    prisma.tenant.findUnique.mockResolvedValue(null);
    expect(await svc.memberStanding('nope', 'u1', app)).toEqual(INACTIVE);
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
  });

  // "Not active" ends sessions in the calling app, so only a real refusal may
  // produce it. A database failure must surface as an error instead.
  it('lets a failure through rather than reporting it as not active', async () => {
    prisma.appTenant.findUnique.mockRejectedValue(new Error('db down'));
    await expect(svc.memberStanding('t1', 'u1', app)).rejects.toThrow('db down');
  });
});

describe('AuthService.refresh reuse detection', () => {
  const keys = new KeysService();
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const active = { id: 't1', status: 'ACTIVE', graceUntil: null, deletedAt: null };

  const makeSvc = (revokedAt: Date | null) => {
    const prisma = {
      refreshToken: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'rt1',
          userId: 'u1',
          revokedAt,
          expiresAt: new Date(Date.now() + 60_000),
          appClientId: 'app_demo',
          user: {
            id: 'u1',
            tenantId: 't1',
            email: 'owner@acme.example',
            deletedAt: null,
            emailVerifiedAt: new Date(),
            isPlatformAdmin: false,
            isTenantAdmin: false,
            roles: [],
            tenant: active,
          },
        }),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 3 }),
        create: jest.fn(),
      },
      app: { findFirst: jest.fn().mockResolvedValue({ id: 'a1' }) },
      appTenant: { findUnique: jest.fn().mockResolvedValue({ status: 'ACTIVE' }) },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { svc: new AuthService(prisma as any, keys, audit as any), prisma };
  };

  beforeAll(() => keys.loadOrGenerate(mkdtempSync(join(tmpdir(), 'evokeys-'))));
  beforeEach(() => jest.clearAllMocks());

  // Rotation means exactly one party ever holds the live token. A revoked one
  // coming back means two do, and before this the replay was simply refused
  // while the thief kept a valid chain for the full 30 days (#158).
  it('treats a revoked token coming back as theft: every session ends and it is recorded', async () => {
    const { svc, prisma } = makeSvc(new Date(Date.now() - 60_000));

    await expect(svc.refresh('raw')).rejects.toBeInstanceOf(UnauthorizedException);

    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(audit.record).toHaveBeenCalledWith(
      'auth.refresh_reuse_detected',
      expect.objectContaining({ userId: 'u1', tenantId: 't1', appClientId: 'app_demo' }),
    );
    expect(prisma.refreshToken.create).not.toHaveBeenCalled();
  });

  it('gives a new pair to only one of two requests that both saw the token live', async () => {
    const { svc, prisma } = makeSvc(null);
    prisma.refreshToken.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    const results = await Promise.allSettled([svc.refresh('raw'), svc.refresh('raw')]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(prisma.refreshToken.create).toHaveBeenCalledTimes(1);
  });

  it('refuses a replay inside the grace window without ending the family (two tabs racing)', async () => {
    const { svc, prisma } = makeSvc(new Date(Date.now() - 2_000));

    await expect(svc.refresh('raw')).rejects.toBeInstanceOf(UnauthorizedException);

    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });
});
