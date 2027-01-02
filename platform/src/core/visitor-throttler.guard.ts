// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { Inject, Injectable } from '@nestjs/common';
import { ThrottlerGuard, type ThrottlerRequest } from '@nestjs/throttler';
import bcrypt from 'bcryptjs';
import { isIP } from 'net';
import { sha256 } from './crypto.util';
import { PrismaService } from './prisma.service';

/** Wrong app credentials one address may present per minute before they stop
 *  being checked. Each check costs a bcrypt compare. */
const MAX_FAILED_CHECKS = 10;
const WINDOW_MS = 60_000;

type Req = {
  ip?: string;
  headers: Record<string, string | string[] | undefined>;
  body?: { email?: unknown; tenantSlug?: unknown };
  forwardedByApp?: string;
};

/**
 * The global rate limit, keyed on the person rather than on the app server.
 *
 * An app that renders its own sign-in form calls the platform from its server,
 * so a per-IP budget saw one address for all of that app's visitors: one of
 * them guessing passwords used up everybody's sign-ins. An app may now name
 * its visitor in `x-visitor-ip`. That is believed only beside the app's own
 * client credentials, never from an anonymous caller, who could otherwise
 * choose a new address per request and have no limit at all.
 *
 * A forwarded request is also counted against the account it names, so a
 * leaked client secret does not buy unlimited guesses at one password.
 */
@Injectable()
export class VisitorThrottlerGuard extends ThrottlerGuard {
  // A property, because the base class owns the constructor.
  @Inject(PrismaService) private readonly prisma!: PrismaService;
  /** Stored secret hash -> sha256 of the secret that matched it. Keyed on the
   *  stored hash, so rotating a secret drops the old one at once. */
  private readonly verified = new Map<string, string>();
  private readonly failures = new Map<string, { count: number; resetAt: number }>();

  protected async handleRequest(props: ThrottlerRequest): Promise<boolean> {
    const req = props.context.switchToHttp().getRequest<Req>();
    const visitor = await this.visitorFrom(req);
    if (visitor) {
      // Everything downstream reads req.ip (the audit log, the mail-sending
      // budget), and should see the visitor for the same reason.
      Object.defineProperty(req, 'ip', { value: visitor.ip, configurable: true });
      req.forwardedByApp = visitor.clientId;
    }
    const ok = await super.handleRequest(props);
    const email = req.body?.email;
    if (!ok || !req.forwardedByApp || typeof email !== 'string') return ok;
    const account = sha256(`${String(req.body?.tenantSlug ?? '')}\n${email.toLowerCase()}`);
    return super.handleRequest({ ...props, getTracker: async () => `account:${account}` });
  }

  private async visitorFrom(req: Req): Promise<{ ip: string; clientId: string } | null> {
    const ip = req.headers['x-visitor-ip'];
    const clientId = req.headers['x-client-id'];
    const secret = req.headers['x-client-secret'];
    if (typeof ip !== 'string' || !isIP(ip)) return null;
    if (typeof clientId !== 'string' || typeof secret !== 'string') return null;

    const now = Date.now();
    const from = req.ip ?? 'unknown';
    const failed = this.failures.get(from);
    if (failed && failed.resetAt > now && failed.count >= MAX_FAILED_CHECKS) return null;

    const app = await this.prisma.app.findFirst({ where: { clientId, deletedAt: null } });
    if (app) {
      const digest = sha256(secret);
      if (this.verified.get(app.clientSecretHash) === digest) return { ip, clientId };
      if (await bcrypt.compare(secret, app.clientSecretHash)) {
        if (this.verified.size > 1_000) this.verified.clear();
        this.verified.set(app.clientSecretHash, digest);
        return { ip, clientId };
      }
    }
    if (this.failures.size > 5_000) {
      for (const [key, entry] of this.failures) if (entry.resetAt <= now) this.failures.delete(key);
    }
    if (failed && failed.resetAt > now) failed.count += 1;
    else this.failures.set(from, { count: 1, resetAt: now + WINDOW_MS });
    return null;
  }
}
