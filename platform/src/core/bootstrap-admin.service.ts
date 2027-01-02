// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { PrismaService } from './prisma.service';
import { AuditService } from '../audit/audit.service';
import { PASSWORD_RULES_TEXT, validatePassword } from './password-policy';
import { config } from '../config';
import { USABLE_PLATFORM_ADMIN } from './platform-admins';

/**
 * First-boot platform-admin bootstrap: when BOOTSTRAP_ADMIN_EMAIL and
 * BOOTSTRAP_ADMIN_PASSWORD are set and NO platform admin exists yet, create
 * one — the production replacement for the dev seed script. Deliberately
 * inert on every later boot (an admin exists), so leaving the env vars in
 * place is harmless and a lost-admin recovery is: set vars, restart.
 */
@Injectable()
export class BootstrapAdminService implements OnApplicationBootstrap {
  private readonly log = new Logger(BootstrapAdminService.name);

  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
  ) {}

  async onApplicationBootstrap() {
    try {
      await this.run();
    } catch (err) {
      // Never block boot on bootstrap problems; the console still works for
      // an existing admin and the error says exactly what to fix.
      this.log.error(`admin bootstrap failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  async run(): Promise<{ created: boolean; reason: string }> {
    const { email, password } = config.bootstrapAdmin;
    if (!email || !password) return { created: false, reason: 'not configured' };

    const existing = await this.prisma.user.count({
      // One who can sign in: an admin inside a suspended or deleted workspace
      // would otherwise make this recovery path refuse to run.
      where: USABLE_PLATFORM_ADMIN,
    });
    if (existing > 0) {
      this.log.log(`admin bootstrap skipped: ${existing} platform admin(s) already exist`);
      return { created: false, reason: 'admin exists' };
    }
    const problem = validatePassword(password);
    if (problem !== null) {
      // Name the rule. This used to be one generic line, and an operator who
      // had followed an out-of-date example arrived at a console with no way
      // in and nothing in the log saying why.
      this.log.error(
        `admin bootstrap refused: BOOTSTRAP_ADMIN_PASSWORD does not meet the password policy - ${problem}. ${PASSWORD_RULES_TEXT}`,
      );
      return { created: false, reason: 'weak password' };
    }

    const user = await this.prisma.user.create({
      data: {
        tenantId: null,
        email: email.toLowerCase(),
        passwordHash: await bcrypt.hash(password, 10),
        isPlatformAdmin: true,
        // Env-provisioned by the operator — that is the identity proof.
        emailVerifiedAt: new Date(),
      },
    });
    await this.audit.record('admin.bootstrapped', { userId: user.id, detail: { email } });
    this.log.log(`admin bootstrap: created platform admin ${email}`);
    return { created: true, reason: 'created' };
  }
}
