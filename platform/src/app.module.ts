// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { config } from './config';
import { AdminUiModule } from './admin-ui/admin-ui.module';
import { CoreModule } from './core/core.module';
import { VisitorThrottlerGuard } from './core/visitor-throttler.guard';
import { AuthModule } from './auth/auth.module';
import { PasskeysModule } from './passkeys/passkeys.module';
import { TenantsModule } from './tenants/tenants.module';
import { TenantModule } from './tenant/tenant.module';
import { UsersModule } from './users/users.module';
import { AppsModule } from './apps/apps.module';
import { AuditModule } from './audit/audit.module';
import { BillingModule } from './billing/billing.module';
import { EmailModule } from './email/email.module';
import { RevenueModule } from './revenue/revenue.module';
import { VersionModule } from './version/version.module';

@Module({
  imports: [
    // Per-visitor rate limiting, enforced globally via APP_GUARD: the caller's
    // IP, or the visitor an authenticated app names. The public auth
    // surface tightens this with class-level @Throttle overrides; the Stripe
    // webhook and JWKS opt out with @SkipThrottle.
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: config.rateLimit.defaultPerMin }]),
    AdminUiModule,
    CoreModule,
    AuthModule,
    PasskeysModule,
    TenantsModule,
    TenantModule,
    UsersModule,
    AppsModule,
    AuditModule,
    BillingModule,
    EmailModule,
    RevenueModule,
    VersionModule,
  ],
  providers: [{ provide: APP_GUARD, useClass: VisitorThrottlerGuard }],
})
export class AppModule {}
