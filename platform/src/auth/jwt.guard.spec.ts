// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { KeysService } from '../core/keys.service';
import { JwtAuthGuard } from './jwt.guard';

const keys = new KeysService();
const live = {
  deletedAt: null as Date | null,
  isPlatformAdmin: true,
  isTenantAdmin: true,
  sessionsEndedAt: null as Date | null,
  tenant: { deletedAt: null as Date | null, status: 'ACTIVE' },
};

/** Present a token for an admin while the database says `account`. */
async function present(account: Partial<typeof live> | null, claims: Record<string, unknown> = {}) {
  const token = keys.sign({ sub: 'u1', platform_admin: true, tenant_admin: true, ...claims }, 60);
  const req: { headers: object; user?: Record<string, unknown> } = {
    headers: { authorization: `Bearer ${token}` },
  };
  const prisma = {
    user: { findUnique: jest.fn().mockResolvedValue(account && { ...live, ...account }) },
  };
  const ctx = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
  await new JwtAuthGuard(keys, prisma as never).canActivate(ctx);
  return req.user!;
}

beforeAll(() => keys.loadOrGenerate(mkdtempSync(join(tmpdir(), 'evokeys-'))));

describe('JwtAuthGuard', () => {
  it('admits a person the database still agrees with', async () => {
    expect(await present({})).toMatchObject({ sub: 'u1', platform_admin: true, tenant_admin: true });
  });

  it('takes away authority lost since the token was issued', async () => {
    expect(await present({ isPlatformAdmin: false, isTenantAdmin: false })).toMatchObject({
      platform_admin: false,
      tenant_admin: false,
    });
  });

  it('never adds authority the token does not carry', async () => {
    expect(await present({}, { platform_admin: false, tenant_admin: false })).toMatchObject({
      platform_admin: false,
      tenant_admin: false,
    });
  });

  it.each([
    ['erased', null],
    ['deactivated', { deletedAt: new Date() }],
    ['in a deleted workspace', { tenant: { deletedAt: new Date(), status: 'ACTIVE' } }],
    ['in a suspended workspace', { tenant: { deletedAt: null, status: 'SUSPENDED' } }],
    ['signed out everywhere since', { sessionsEndedAt: new Date(Date.now() + 2_000) }],
  ])('refuses someone %s', async (_what, account) => {
    await expect(present(account)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('admits a token issued after the sessions were ended', async () => {
    await expect(present({ sessionsEndedAt: new Date(Date.now() - 2_000) })).resolves.toBeTruthy();
  });
});
