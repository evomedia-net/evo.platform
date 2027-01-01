// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { Injectable, OnModuleInit } from '@nestjs/common';
import { createHash, createPublicKey, generateKeyPairSync, KeyObject } from 'crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import jwt from 'jsonwebtoken';
import { config } from '../config';

/** Public keys published beside the signing key, one PEM file each. */
export const ADDITIONAL_KEYS_DIR = 'additional';

type SigningAlg = 'RS256' | 'ES384';

interface PublishedKey {
  kid: string;
  alg: SigningAlg;
  pem: string;
  jwk: { kty: string; [member: string]: unknown };
}

/**
 * The one algorithm a key may be used with, decided by the key itself and
 * never by a token's header. Supporting a new type starts here.
 */
function algorithmFor(key: KeyObject, source: string): SigningAlg {
  const details = key.asymmetricKeyDetails;
  if (key.asymmetricKeyType === 'rsa' && (details?.modulusLength ?? 0) >= 2048) return 'RS256';
  if (key.asymmetricKeyType === 'ec' && details?.namedCurve === 'secp384r1') return 'ES384';
  throw new Error(`${source}: signing keys must be RSA (2048 bits or more) or EC P-384`);
}

/** RFC 7638-style thumbprint: the required members, in alphabetical order. */
function thumbprint(jwk: PublishedKey['jwk']): string {
  const members = jwk.kty === 'RSA' ? ['e', 'kty', 'n'] : ['crv', 'kty', 'x', 'y'];
  return createHash('sha256')
    .update(JSON.stringify(Object.fromEntries(members.map((m) => [m, jwk[m]]))))
    .digest('base64url')
    .slice(0, 16);
}

function publish(pem: string, source: string): PublishedKey {
  const key = createPublicKey(pem);
  const alg = algorithmFor(key, source);
  const jwk = key.export({ format: 'jwk' }) as PublishedKey['jwk'];
  return {
    kid: thumbprint(jwk),
    alg,
    pem: key.export({ type: 'spki', format: 'pem' }) as string,
    jwk,
  };
}

/**
 * Owns the platform's signing keypair. Apps never call the platform to
 * verify tokens — they fetch the JWKS once, cache it, and verify locally.
 *
 * One key signs (private.pem / public.pem). Any public key in `additional/`
 * is published and accepted as well, so a key can be replaced without ending
 * sessions: the next key is published before it signs, and the previous one
 * stays until the last token it signed has expired (docs/INSTALL.md).
 */
@Injectable()
export class KeysService implements OnModuleInit {
  private privatePem!: string;
  private active!: PublishedKey;
  private published = new Map<string, PublishedKey>();

  get kid(): string {
    return this.active.kid;
  }

  onModuleInit() {
    this.loadOrGenerate();
  }

  loadOrGenerate(dir: string = config.keysDir) {
    const privPath = join(dir, 'private.pem');
    const pubPath = join(dir, 'public.pem');
    let publicPem: string;
    if (existsSync(privPath) && existsSync(pubPath)) {
      this.privatePem = readFileSync(privPath, 'utf8');
      publicPem = readFileSync(pubPath, 'utf8');
    } else {
      const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      this.privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
      publicPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
      mkdirSync(dir, { recursive: true });
      writeFileSync(privPath, this.privatePem);
      writeFileSync(pubPath, publicPem);
    }
    this.active = publish(publicPem, pubPath);
    this.published = new Map([[this.active.kid, this.active]]);

    const extraDir = join(dir, ADDITIONAL_KEYS_DIR);
    if (!existsSync(extraDir)) return;
    for (const file of readdirSync(extraDir).filter((f) => f.endsWith('.pem')).sort()) {
      const path = join(extraDir, file);
      const key = publish(readFileSync(path, 'utf8'), path);
      if (!this.published.has(key.kid)) this.published.set(key.kid, key);
    }
  }

  sign(claims: object, ttlSec: number = config.accessTtlSec): string {
    return jwt.sign(claims, this.privatePem, {
      algorithm: this.active.alg,
      keyid: this.active.kid,
      expiresIn: ttlSec,
      issuer: config.jwtIssuer,
    });
  }

  verify<T = Record<string, unknown>>(token: string): T {
    const kid = jwt.decode(token, { complete: true })?.header.kid;
    const key = kid ? this.published.get(kid) : undefined;
    if (!key) throw new jwt.JsonWebTokenError('unknown signing key');
    return jwt.verify(token, key.pem, {
      algorithms: [key.alg],
      issuer: config.jwtIssuer,
    }) as T;
  }

  jwks() {
    return {
      keys: [...this.published.values()].map(({ jwk, alg, kid }) => ({
        ...jwk,
        use: 'sig',
        alg,
        kid,
      })),
    };
  }
}
