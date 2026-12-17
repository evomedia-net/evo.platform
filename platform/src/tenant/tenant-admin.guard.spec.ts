// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { TenantAdminGuard } from './tenant-admin.guard';

const ctxFor = (user: Record<string, unknown> | undefined) =>
  ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as unknown as ExecutionContext;

describe('TenantAdminGuard', () => {
  const guard = new TenantAdminGuard();

  it('admits a tenant admin of their own workspace', () => {
    expect(guard.canActivate(ctxFor({ tenant_admin: true, tenant_id: 't1' }))).toBe(true);
  });

  it('refuses a member who is not an admin', () => {
    expect(() => guard.canActivate(ctxFor({ tenant_admin: false, tenant_id: 't1' }))).toThrow(
      ForbiddenException,
    );
  });

  // #371: a billing-only session exists to pay, not to manage the workspace.
  it('refuses a billing-only session even for an admin', () => {
    expect(() =>
      guard.canActivate(ctxFor({ tenant_admin: true, tenant_id: 't1', billing_only: true })),
    ).toThrow('This workspace must be subscribed first');
  });
});
