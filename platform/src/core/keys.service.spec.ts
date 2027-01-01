// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { createHash, generateKeyPairSync } from 'crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import jwt from 'jsonwebtoken';
import { ADDITIONAL_KEYS_DIR, KeysService } from './keys.service';

describe('KeysService', () => {
  const svc = new KeysService();

  beforeAll(() => {
    svc.loadOrGenerate(mkdtempSync(join(tmpdir(), 'evokeys-')));
  });

  it('signs and verifies a token round-trip', () => {
    const token = svc.sign({ sub: 'user-1', tenant_id: 'tenant-1' }, 60);
    const claims = svc.verify<{ sub: string; tenant_id: string; iss: string }>(token);
    expect(claims.sub).toBe('user-1');
    expect(claims.tenant_id).toBe('tenant-1');
    expect(claims.iss).toBe('evoplatform');
  });

  it('rejects tampered tokens', () => {
    const token = svc.sign({ sub: 'user-1' }, 60);
    expect(() => svc.verify(token.slice(0, -3) + 'abc')).toThrow();
  });

  it('publishes a JWKS containing the signing kid', () => {
    const jwks = svc.jwks() as { keys: Array<{ kid: string; kty: string; alg: string }> };
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0].kid).toBe(svc.kid);
    expect(jwks.keys[0].kty).toBe('RSA');
    expect(jwks.keys[0].alg).toBe('RS256');
  });

  it('reloads the same key from disk (stable kid)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'evokeys-'));
    const first = new KeysService();
    first.loadOrGenerate(dir);
    const second = new KeysService();
    second.loadOrGenerate(dir);
    expect(second.kid).toBe(first.kid);
  });
});

type Pair = { privatePem: string; publicPem: string };

const encoding = {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
} as const;
const rsa = (modulusLength = 2048): Pair => {
  const k = generateKeyPairSync('rsa', { modulusLength, ...encoding });
  return { privatePem: k.privateKey, publicPem: k.publicKey };
};
const ec = (namedCurve: string): Pair => {
  const k = generateKeyPairSync('ec', { namedCurve, ...encoding });
  return { privatePem: k.privateKey, publicPem: k.publicKey };
};

/** A KeysService over a folder signing with `active` and also publishing `additional`. */
function serviceWith(active: Pair, additional: Pair[] = []): KeysService {
  const dir = mkdtempSync(join(tmpdir(), 'evokeys-'));
  writeFileSync(join(dir, 'private.pem'), active.privatePem);
  writeFileSync(join(dir, 'public.pem'), active.publicPem);
  mkdirSync(join(dir, ADDITIONAL_KEYS_DIR));
  additional.forEach((k, i) => writeFileSync(join(dir, ADDITIONAL_KEYS_DIR, `${i}.pem`), k.publicPem));
  const svc = new KeysService();
  svc.loadOrGenerate(dir);
  return svc;
}

describe('KeysService with more than one key', () => {
  const oldKey = rsa();
  const newKey = rsa();

  it('replaces a key without ending a session at any step', () => {
    const before = serviceWith(oldKey, [newKey]);
    const after = serviceWith(newKey, [oldKey]);
    const fromOld = before.sign({ sub: 'u1' }, 60);
    const fromNew = after.sign({ sub: 'u1' }, 60);

    expect(before.kid).not.toBe(after.kid);
    // Published before it signs, and still accepted after it stops signing.
    expect(before.verify<{ sub: string }>(fromNew).sub).toBe('u1');
    expect(after.verify<{ sub: string }>(fromOld).sub).toBe('u1');
  });

  it('refuses the old key once it is taken out of the folder', () => {
    const fromOld = serviceWith(oldKey).sign({ sub: 'u1' }, 60);
    expect(() => serviceWith(newKey).verify(fromOld)).toThrow('unknown signing key');
  });

  it('lists the signing key first and a repeated key once', () => {
    const svc = serviceWith(newKey, [oldKey, newKey]);
    const kids = svc.jwks().keys.map((k) => k.kid);
    expect(kids).toHaveLength(2);
    expect(kids[0]).toBe(svc.kid);
  });

  it('keeps the kid an existing RSA key already has', () => {
    const svc = serviceWith(oldKey);
    const { e, kty, n } = svc.jwks().keys[0] as Record<string, unknown>;
    const expected = createHash('sha256').update(JSON.stringify({ e, kty, n })).digest('base64url');
    expect(svc.kid).toBe(expected.slice(0, 16));
  });

  it('signs with a P-384 key as ES384, beside an RSA key', () => {
    const svc = serviceWith(ec('secp384r1'), [oldKey]);
    const token = svc.sign({ sub: 'u1' }, 60);
    expect(jwt.decode(token, { complete: true })?.header.alg).toBe('ES384');
    expect(svc.verify<{ sub: string }>(token).sub).toBe('u1');
    expect(svc.jwks().keys.map((k) => k.alg)).toEqual(['ES384', 'RS256']);
  });

  it('never lets a token choose its own algorithm', () => {
    const svc = serviceWith(oldKey);
    const forged = jwt.sign({ sub: 'u1' }, 'guess', { algorithm: 'HS256', keyid: svc.kid, issuer: 'evoplatform' });
    expect(() => svc.verify(forged)).toThrow('invalid algorithm');
  });

  it('refuses a token with no kid, and one that is not a token', () => {
    const svc = serviceWith(oldKey);
    const unnamed = jwt.sign({ sub: 'u1' }, oldKey.privatePem, { algorithm: 'RS256', issuer: 'evoplatform' });
    expect(() => svc.verify(unnamed)).toThrow('unknown signing key');
    expect(() => svc.verify('not-a-token')).toThrow('unknown signing key');
  });

  it.each([
    ['P-256', () => ec('prime256v1')],
    ['RSA below 2048 bits', () => rsa(1024)],
  ])('refuses to start on a %s key, as the signing key or an additional one', (_name, make) => {
    const weak = make();
    expect(() => serviceWith(weak)).toThrow('signing keys must be RSA (2048 bits or more) or EC P-384');
    expect(() => serviceWith(oldKey, [weak])).toThrow('signing keys must be');
  });
});
