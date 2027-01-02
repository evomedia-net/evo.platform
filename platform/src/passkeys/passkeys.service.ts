// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { PasskeyCredential, Prisma, User } from '@prisma/client';
import { createHmac, randomUUID } from 'crypto';
import { PrismaService } from '../core/prisma.service';
import { decryptSecret, encryptSecret, sha256 } from '../core/crypto.util';
import { KeysService } from '../core/keys.service';
import { AuditService } from '../audit/audit.service';
import { config } from '../config';
import { PASSKEY_ALGORITHMS } from './algorithms';
import { RpContext } from './rp';

/**
 * Owns the WebAuthn ceremony (build challenge → verify response) and
 * credential storage. It does NOT decide whether an account may log in —
 * that's AuthService.completeLogin(), so password and passkey logins enforce
 * identical account rules.
 *
 * Ceremonies are stateless: the challenge travels in a short-lived
 * single-purpose JWT ("challenge token") signed with the platform key. The
 * JwtAuthGuard rejects any token carrying a `purpose` claim, so challenge
 * tokens can never pass as access tokens. The one thing stored is that a
 * challenge has been answered, so a captured answer cannot be sent again.
 */
@Injectable()
export class PasskeysService {
  constructor(
    private prisma: PrismaService,
    private keys: KeysService,
    private audit: AuditService,
  ) {}

  // ---- challenge tokens ----

  private challengeToken(purpose: string, userId: string, challenge: string, rp: RpContext) {
    return this.keys.sign(
      // Encrypted, not raw. The token is handed to an UNAUTHENTICATED caller
      // and a JWT is signed, not secret — anyone who asks for login options
      // could read the payload. A raw `uid` there hands out the victim's
      // internal user id for the price of knowing their email address.
      { purpose, uid: encryptSecret(userId), challenge, rp_id: rp.rpId, origin: rp.origin },
      config.webauthn.challengeTtlSec,
    );
  }

  private readChallengeToken(token: string, expectedPurpose: string) {
    let claims: { purpose?: string; uid?: string; challenge?: string; rp_id?: string; origin?: string };
    try {
      claims = this.keys.verify(token);
    } catch {
      throw new UnauthorizedException('Passkey ceremony expired — try again');
    }
    if (
      claims.purpose !== expectedPurpose ||
      !claims.uid ||
      !claims.challenge ||
      !claims.rp_id ||
      !claims.origin
    ) {
      throw new UnauthorizedException('Passkey ceremony expired — try again');
    }
    let uid: string;
    try {
      uid = decryptSecret(claims.uid);
    } catch {
      // Not decryptable means not minted by us.
      throw new UnauthorizedException('Passkey ceremony expired — try again');
    }
    return { ...claims, uid } as {
      uid: string;
      challenge: string;
      rp_id: string;
      origin: string;
    };
  }

  /**
   * Spend a challenge. Called once the answer has been verified; the insert is
   * the check, so of two identical answers at the same moment one is refused.
   * An authenticator's signature counter would catch a replay too, but synced
   * passkeys report zero every time.
   */
  private async spendChallenge(challenge: string) {
    try {
      await this.prisma.passkeyChallengeUse.create({
        data: {
          challengeHash: sha256(challenge),
          expiresAt: new Date(Date.now() + config.webauthn.challengeTtlSec * 1000),
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new UnauthorizedException('Passkey ceremony expired — try again');
      }
      throw err;
    }
  }

  // ---- registration ----

  async registrationOptions(userId: string, rp: RpContext) {
    const user = await this.requireUser(userId);
    const existing = await this.prisma.passkeyCredential.findMany({
      where: { userId: user.id },
    });
    // User verification follows config (default required): a key that cannot
    // prove the person is refused here, at enrolment, not later at login (#161).
    const options = await generateRegistrationOptions({
      rpName: config.webauthn.rpName,
      rpID: rp.rpId,
      userID: Buffer.from(user.id, 'utf8'),
      userName: user.email,
      userDisplayName: user.name || user.email,
      attestationType: 'none',
      supportedAlgorithmIDs: PASSKEY_ALGORITHMS,
      authenticatorSelection: { userVerification: config.webauthn.userVerification, residentKey: 'preferred' },
      excludeCredentials: existing.map((c) => ({
        id: c.credentialId,
        transports: strToTransports(c.transports),
      })),
    });
    return {
      options,
      challengeToken: this.challengeToken('webauthn_reg', user.id, options.challenge, rp),
    };
  }

  async verifyRegistration(
    userId: string,
    credential: RegistrationResponseJSON,
    challengeToken: string,
    nickname?: string,
  ) {
    const ticket = this.readChallengeToken(challengeToken, 'webauthn_reg');
    if (ticket.uid !== userId) {
      throw new UnauthorizedException('Passkey ceremony expired — try again');
    }
    const user = await this.requireUser(userId);

    let verified;
    try {
      verified = await verifyRegistrationResponse({
        response: credential,
        expectedChallenge: ticket.challenge,
        expectedRPID: ticket.rp_id,
        expectedOrigin: ticket.origin,
        requireUserVerification: config.webauthn.userVerification === 'required',
        supportedAlgorithmIDs: PASSKEY_ALGORITHMS,
      });
    } catch {
      // Never leak which part of verification failed
      throw new BadRequestException('Passkey registration could not be verified');
    }
    if (!verified.verified || !verified.registrationInfo) {
      throw new BadRequestException('Passkey registration could not be verified');
    }

    await this.spendChallenge(ticket.challenge);

    const info = verified.registrationInfo;
    const row = await this.prisma.passkeyCredential.create({
      data: {
        tenantId: user.tenantId,
        userId: user.id,
        credentialId: info.credential.id,
        publicKey: Buffer.from(info.credential.publicKey),
        signCount: info.credential.counter,
        transports: transportsToStr(credential.response?.transports),
        aaguid: info.aaguid || null,
        nickname: (nickname ?? 'Passkey').trim().slice(0, 100) || 'Passkey',
      },
    });
    await this.audit.record('auth.passkey_registered', {
      tenantId: user.tenantId ?? undefined,
      userId: user.id,
      detail: { nickname: row.nickname },
    });
    return this.publicShape(row);
  }

  // ---- login ceremony (account gating happens in AuthService.completeLogin) ----

  /**
   * Build a login ceremony. ALWAYS returns options, for a known account
   * and an unknown one alike — the response must not tell the caller which
   * it was. An unknown account gets decoys that are stable for that
   * (workspace, email); see decoyCredentials.
   */
  async loginOptions(tenantSlug: string | undefined, email: string, rp: RpContext) {
    const user = await this.findLoginUser(tenantSlug, email);
    // Looked up for an unknown account too, so both answers cost one query.
    const creds = await this.prisma.passkeyCredential.findMany({
      where: { userId: user?.id ?? randomUUID() },
    });

    // No `options: null` for an unknown account. That answer proved the
    // address exists in this workspace AND has a passkey, to anyone who cared
    // to type it — every other recovery flow here is deliberately
    // non-enumerating (account-flows.service.ts:40, client.guard.ts:21) and
    // this one was the exception.
    if (!user || creds.length === 0) {
      const options = await generateAuthenticationOptions({
        rpID: rp.rpId,
        userVerification: config.webauthn.userVerification,
        allowCredentials: decoyCredentials(tenantSlug, email),
      });
      return {
        options,
        // A ticket for nobody: the uid is a random id, encrypted like a real
        // one, so the token reads exactly as a real account's does. Answering
        // it fails where a real account with the wrong authenticator fails: no such
        // credential for that user.
        challengeToken: this.challengeToken('webauthn_auth', randomUUID(), options.challenge, rp),
      };
    }

    const options = await generateAuthenticationOptions({
      rpID: rp.rpId,
      userVerification: config.webauthn.userVerification,
      allowCredentials: creds.map((c) => ({
        id: c.credentialId,
        transports: strToTransports(c.transports),
      })),
    });
    return {
      options,
      challengeToken: this.challengeToken('webauthn_auth', user.id, options.challenge, rp),
    };
  }

  /**
   * Verify a login assertion. The credential row is looked up scoped to the
   * challenge-token's user — a credential is never trusted on its own.
   * Returns the verified user id; the caller must still run the shared
   * account gate before issuing tokens.
   */
  async verifyLogin(credential: AuthenticationResponseJSON, challengeToken: string) {
    const ticket = this.readChallengeToken(challengeToken, 'webauthn_auth');
    const row = await this.prisma.passkeyCredential.findFirst({
      where: { credentialId: credential.id, userId: ticket.uid },
    });
    if (!row) throw new UnauthorizedException('Passkey sign-in could not be verified');

    let verified;
    try {
      verified = await verifyAuthenticationResponse({
        response: credential,
        expectedChallenge: ticket.challenge,
        expectedRPID: ticket.rp_id,
        expectedOrigin: ticket.origin,
        requireUserVerification: config.webauthn.userVerification === 'required',
        credential: {
          id: row.credentialId,
          publicKey: new Uint8Array(row.publicKey),
          counter: row.signCount,
          transports: strToTransports(row.transports),
        },
      });
    } catch {
      throw new UnauthorizedException('Passkey sign-in could not be verified');
    }
    if (!verified.verified) {
      throw new UnauthorizedException('Passkey sign-in could not be verified');
    }

    await this.spendChallenge(ticket.challenge);
    await this.prisma.passkeyCredential.update({
      where: { id: row.id },
      data: { signCount: verified.authenticationInfo.newCounter, lastUsedAt: new Date() },
    });
    return { userId: row.userId };
  }

  // ---- management ----

  async list(userId: string) {
    const rows = await this.prisma.passkeyCredential.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((r) => this.publicShape(r));
  }

  /** Scoped to userId so a user can't delete another user's credential by guessing ids. */
  async remove(userId: string, id: string) {
    const { count } = await this.prisma.passkeyCredential.deleteMany({
      where: { id, userId },
    });
    if (count === 0) throw new BadRequestException('Passkey not found');
    await this.audit.record('auth.passkey_deleted', { userId, detail: { credentialRowId: id } });
    return { ok: true };
  }

  // ---- helpers ----

  private async requireUser(id: string): Promise<User> {
    const user = await this.prisma.user.findFirst({ where: { id, deletedAt: null } });
    if (!user) throw new UnauthorizedException('Invalid credentials');
    return user;
  }

  async findLoginUser(tenantSlug: string | undefined, email: string) {
    if (tenantSlug) {
      const tenant = await this.prisma.tenant.findFirst({
        where: { slug: tenantSlug, deletedAt: null },
      });
      if (!tenant) return null;
      return this.prisma.user.findFirst({
        where: { tenantId: tenant.id, email: email.toLowerCase(), deletedAt: null },
      });
    }
    return this.prisma.user.findFirst({
      where: { tenantId: null, email: email.toLowerCase(), deletedAt: null },
    });
  }

  private publicShape(row: PasskeyCredential) {
    return {
      id: row.id,
      nickname: row.nickname,
      transports: row.transports,
      createdAt: row.createdAt,
      lastUsedAt: row.lastUsedAt,
    };
  }
}

function transportsToStr(transports?: string[]): string | null {
  return transports?.length ? transports.join(',') : null;
}

/**
 * The transports a stored credential reported at registration, as a plain
 * list of strings.
 *
 * `string[]` is what @simplewebauthn/server asks for on every call that takes
 * them (v14: `WebAuthnCredential.transports`, `allowCredentials[].transports`,
 * `excludeCredentials[].transports`), and it is also the honest type for this
 * value. The old signature cast arbitrary database text to a closed union,
 * which asserted something nobody had checked.
 *
 * v14 also narrowed its own `AuthenticatorTransport` to the five the spec now
 * names, dropping `'cable'` (renamed `'hybrid'`) and `'smart-card'` (CTAP 2.2,
 * which some authenticators do report). Rows written under v13 can hold
 * either. Narrowing here would not remove those values from the database — it
 * would only stop the code admitting they are there, and the strings are
 * passed through to the browser either way.
 */
function strToTransports(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  return parts.length ? parts : undefined;
}

/** What the common authenticators report: a platform or synced passkey, a
 *  passkey on this device, a security key. */
const DECOY_TRANSPORTS = [['hybrid', 'internal'], ['internal'], ['nfc', 'usb']];

/**
 * Credential ids for an account that does not exist, or has no passkey.
 *
 * Derived, not random, and that is the whole point: random decoys move the
 * oracle rather than closing it. Ask twice about a real account and the
 * credential ids match; ask twice about an unknown one and random decoys would
 * differ, which answers the same question a `null` did.
 *
 * HMAC'd with the platform secret so the ids cannot be computed offline to
 * re-identify which addresses are decoys, and keyed on (workspace, email) —
 * the same pair the real lookup uses — so one address is one answer forever.
 *
 * The count varies 1..3 by the same digest, because a fixed count would itself
 * be a tell once anyone noticed real accounts rarely have exactly two. Each
 * carries transports for the same reason: real credentials report them.
 */
function decoyCredentials(
  tenantSlug: string | undefined,
  email: string,
): { id: string; transports?: string[] }[] {
  const seed = createHmac('sha256', config.secretKey)
    .update(`webauthn_decoy:${tenantSlug ?? ''}:${email.trim().toLowerCase()}`)
    .digest();
  const count = (seed[0] % 3) + 1;
  return Array.from({ length: count }, (_, i) => ({
    // base64url, the same shape @simplewebauthn emits for a real credential id.
    id: createHmac('sha256', config.secretKey)
      .update(seed)
      .update(String(i))
      .digest('base64url')
      .slice(0, 43),
    transports: DECOY_TRANSPORTS[seed[i + 1] % DECOY_TRANSPORTS.length],
  }));
}
