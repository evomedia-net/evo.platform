// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

jest.mock('@simplewebauthn/server', () => ({
  generateRegistrationOptions: jest.fn(),
  generateAuthenticationOptions: jest.fn(),
  verifyRegistrationResponse: jest.fn(),
  verifyAuthenticationResponse: jest.fn(),
}));

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { decryptSecret } from '../core/crypto.util';
import { KeysService } from '../core/keys.service';
import { JwtAuthGuard } from '../auth/jwt.guard';
import { PasskeysService } from './passkeys.service';
import { deriveRpContext } from './rp';
import { config } from '../config';

const keys = new KeysService();
const rp = { rpId: 'localhost', origin: 'http://localhost:3000' };
const user = { id: 'u1', tenantId: 't1', email: 'owner@acme.example', name: 'Owner', deletedAt: null };

function makePrisma() {
  return {
    user: { findFirst: jest.fn().mockResolvedValue(user), findUnique: jest.fn() },
    tenant: { findFirst: jest.fn() },
    passkeyCredential: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn(),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: 'row1',
        createdAt: new Date(),
        lastUsedAt: null,
        ...data,
      })),
      update: jest.fn(),
      deleteMany: jest.fn(),
    },
    passkeyChallengeUse: { create: jest.fn().mockResolvedValue({}) },
  };
}

describe('deriveRpContext', () => {
  it('allows loopback with http for dev', () => {
    expect(deriveRpContext('http://localhost:3000', [])).toEqual(rp);
    expect(deriveRpContext('http://127.0.0.1:8080', [])?.rpId).toBe('127.0.0.1');
  });

  it('maps subdomains onto the configured base domain', () => {
    expect(deriveRpContext('https://acme.app.example.com', ['example.com'])).toEqual({
      rpId: 'example.com',
      origin: 'https://acme.app.example.com',
    });
  });

  it('rejects unrecognized hosts instead of guessing', () => {
    expect(deriveRpContext('https://evil.test', ['example.com'])).toBeNull();
    expect(deriveRpContext(undefined, ['example.com'])).toBeNull();
    expect(deriveRpContext('ftp://example.com', ['example.com'])).toBeNull();
  });
});

describe('PasskeysService', () => {
  let prisma: ReturnType<typeof makePrisma>;
  let svc: PasskeysService;
  const audit = { record: jest.fn().mockResolvedValue(undefined) };

  beforeAll(() => keys.loadOrGenerate(mkdtempSync(join(tmpdir(), 'evokeys-'))));

  beforeEach(() => {
    jest.clearAllMocks();
    prisma = makePrisma();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    svc = new PasskeysService(prisma as any, keys, audit as any);
    (generateRegistrationOptions as jest.Mock).mockResolvedValue({ challenge: 'chal-reg' });
    (generateAuthenticationOptions as jest.Mock).mockResolvedValue({ challenge: 'chal-auth' });
  });

  it('issues registration options with a purpose-scoped challenge token', async () => {
    // A long, distinctive id: the uid claim is random ciphertext, and random
    // text contains a 2-character id like 'u1' about one run in a hundred -
    // which failed CI on main for nothing (#308). 30 characters cannot turn
    // up by chance.
    const id = 'user-7c41e9-must-not-be-read';
    prisma.user.findFirst.mockResolvedValue({ ...user, id });
    const out = await svc.registrationOptions(id, rp);
    expect(out.options).toEqual({ challenge: 'chal-reg' });
    const claims = keys.verify<Record<string, string>>(out.challengeToken);
    expect(claims.purpose).toBe('webauthn_reg');
    expect(claims.challenge).toBe('chal-reg');
    expect(claims.rp_id).toBe('localhost');
    // The token goes to an unauthenticated caller and a JWT is signed, not
    // secret, so the user id must not be readable in it - and the claim is
    // the id, encrypted, so the server can still read it back.
    expect(claims.uid).not.toContain(id);
    expect(claims.uid).not.toContain(Buffer.from(id).toString('base64url'));
    expect(decryptSecret(claims.uid)).toBe(id);
  });

  it('challenge tokens never pass the access-token guard', async () => {
    const { challengeToken } = await svc.registrationOptions('u1', rp);
    const guard = new JwtAuthGuard(keys, prisma as never);
    const ctx = {
      switchToHttp: () => ({
        getRequest: () => ({ headers: { authorization: `Bearer ${challengeToken}` } }),
      }),
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(guard.canActivate(ctx as any)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('stores a verified registration mapped to the platform schema', async () => {
    const { challengeToken } = await svc.registrationOptions('u1', rp);
    (verifyRegistrationResponse as jest.Mock).mockResolvedValue({
      verified: true,
      registrationInfo: {
        credential: { id: 'cred-abc', publicKey: new Uint8Array([1, 2, 3]), counter: 5 },
        aaguid: 'aaguid-1',
      },
    });
    const out = await svc.verifyRegistration(
      'u1',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { id: 'cred-abc', response: { transports: ['internal', 'hybrid'] } } as any,
      challengeToken,
      '  My Yubikey  ',
    );
    const created = prisma.passkeyCredential.create.mock.calls[0][0].data;
    expect(created.credentialId).toBe('cred-abc');
    expect(created.signCount).toBe(5);
    expect(created.transports).toBe('internal,hybrid');
    expect(created.nickname).toBe('My Yubikey');
    expect(out.nickname).toBe('My Yubikey');
    expect(audit.record).toHaveBeenCalledWith('auth.passkey_registered', expect.anything());
  });

  it('rejects a registration whose challenge token belongs to another user', async () => {
    const { challengeToken } = await svc.registrationOptions('u1', rp);
    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      svc.verifyRegistration('other-user', {} as any, challengeToken),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects login with a registration-purpose challenge token', async () => {
    const { challengeToken } = await svc.registrationOptions('u1', rp);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(svc.verifyLogin({ id: 'cred-abc' } as any, challengeToken)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  // The point of these three: POST /auth/passkeys/login/options is public, so
  // any difference between a real account and an invented one answers "does
  // this address have an account here" for anyone who asks.
  it('answers an account with no passkeys the same shape as one with them', async () => {
    prisma.user.findFirst.mockResolvedValue(user);
    prisma.passkeyCredential.findMany.mockResolvedValue([]);
    const out = await svc.loginOptions(undefined, 'owner@acme.example', rp);
    expect(out.options).not.toBeNull();
    expect(out.challengeToken).toBeTruthy();
  });

  it('answers an unknown address with options rather than null', async () => {
    prisma.user.findFirst.mockResolvedValue(null);
    prisma.passkeyCredential.findMany.mockResolvedValue([]);
    const unknown = await svc.loginOptions(undefined, 'nobody@acme.example', rp);

    prisma.user.findFirst.mockResolvedValue(user);
    prisma.passkeyCredential.findMany.mockResolvedValue([
      { credentialId: 'cred-abc', transports: null },
    ]);
    const known = await svc.loginOptions(undefined, 'owner@acme.example', rp);

    expect(Object.keys(unknown).sort()).toEqual(Object.keys(known).sort());
    expect(unknown.options).not.toBeNull();
  });

  // Random decoys would move the oracle rather than close it: ask twice about
  // a real account and the credential ids match, so decoys that changed
  // between calls would answer the same question a null did.
  it('gives an unknown address the SAME decoys every time', async () => {
    prisma.user.findFirst.mockResolvedValue(null);
    prisma.passkeyCredential.findMany.mockResolvedValue([]);
    // The generator is mocked and returns a fixed object, so the decoys are
    // read from what was PASSED to it rather than from the result.
    const passedIds = (call: number) =>
      ((generateAuthenticationOptions as jest.Mock).mock.calls[call][0].allowCredentials ?? []).map(
        (c: { id: string }) => c.id,
      );

    (generateAuthenticationOptions as jest.Mock).mockClear();
    await svc.loginOptions(undefined, 'nobody@acme.example', rp);
    await svc.loginOptions(undefined, 'nobody@acme.example', rp);
    await svc.loginOptions(undefined, 'someone-else@acme.example', rp);

    expect(passedIds(0)).toEqual(passedIds(1));      // same address, same decoys
    expect(passedIds(0).length).toBeGreaterThan(0);
    expect(passedIds(2)).not.toEqual(passedIds(0));  // different address, different decoys
  });

  it('refuses a decoy challenge token, so the ceremony cannot be completed', async () => {
    prisma.user.findFirst.mockResolvedValue(null);
    prisma.passkeyCredential.findMany.mockResolvedValue([]);
    const { challengeToken } = await svc.loginOptions(undefined, 'nobody@acme.example', rp);
    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      svc.verifyLogin({ id: 'whatever' } as any, challengeToken as string),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  // The token is a JWT anyone can decode, so it must read the same either way.
  it('gives an unknown address a token that reads like a real one', async () => {
    prisma.user.findFirst.mockResolvedValue(null);
    const decoy = await svc.loginOptions(undefined, 'nobody@acme.example', rp);
    prisma.user.findFirst.mockResolvedValue({ ...user, id: randomUUID() });
    prisma.passkeyCredential.findMany.mockResolvedValue([{ credentialId: 'c', transports: 'internal' }]);
    const real = await svc.loginOptions(undefined, 'owner@acme.example', rp);

    const [a, b] = [decoy, real].map((o) => keys.verify<Record<string, string>>(o.challengeToken));
    expect(Object.keys(a)).toEqual(Object.keys(b));
    expect(a.uid).toHaveLength(b.uid.length);
    expect(() => decryptSecret(a.uid)).not.toThrow();
    const calls = (generateAuthenticationOptions as jest.Mock).mock.calls.slice(-2);
    for (const [{ allowCredentials }] of calls) expect(allowCredentials[0].transports).toBeTruthy();
  });

  it('rejects a login assertion for a credential not owned by the challenged user', async () => {
    prisma.passkeyCredential.findMany.mockResolvedValue([
      { credentialId: 'cred-abc', transports: null },
    ]);
    const { challengeToken } = (await svc.loginOptions(undefined, 'owner@acme.example', rp)) as {
      challengeToken: string;
    };
    prisma.passkeyCredential.findFirst.mockResolvedValue(null); // someone else's credential
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(svc.verifyLogin({ id: 'cred-zzz' } as any, challengeToken)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('verifies a login assertion and advances the sign counter', async () => {
    prisma.passkeyCredential.findMany.mockResolvedValue([
      { credentialId: 'cred-abc', transports: 'internal' },
    ]);
    const { challengeToken } = (await svc.loginOptions(undefined, 'owner@acme.example', rp)) as {
      challengeToken: string;
    };
    prisma.passkeyCredential.findFirst.mockResolvedValue({
      id: 'row1',
      userId: 'u1',
      credentialId: 'cred-abc',
      publicKey: Buffer.from([1, 2, 3]),
      signCount: 5,
      transports: 'internal',
    });
    (verifyAuthenticationResponse as jest.Mock).mockResolvedValue({
      verified: true,
      authenticationInfo: { newCounter: 6 },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const out = await svc.verifyLogin({ id: 'cred-abc' } as any, challengeToken);
    expect(out).toEqual({ userId: 'u1' });
    expect(prisma.passkeyCredential.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ signCount: 6 }),
      }),
    );

    // The same answer again: the insert is refused, and so is the sign-in.
    prisma.passkeyChallengeUse.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }),
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(svc.verifyLogin({ id: 'cred-abc' } as any, challengeToken)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(prisma.passkeyCredential.update).toHaveBeenCalledTimes(1);
  });
});

// 'preferred' let a roaming authenticator with no PIN or biometric sign in on
// possession alone: a stolen key was a session (#161).
describe('PasskeysService user verification', () => {
  const keys = new KeysService();
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  let prisma: ReturnType<typeof makePrisma>;
  let svc: PasskeysService;
  const saved = config.webauthn.userVerification;

  beforeAll(() => keys.loadOrGenerate(mkdtempSync(join(tmpdir(), 'evokeys-'))));
  beforeEach(() => {
    jest.clearAllMocks();
    prisma = makePrisma();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    svc = new PasskeysService(prisma as any, keys, audit as any);
    (generateRegistrationOptions as jest.Mock).mockResolvedValue({ challenge: 'chal-reg' });
    (generateAuthenticationOptions as jest.Mock).mockResolvedValue({ challenge: 'chal-auth' });
  });
  afterAll(() => {
    config.webauthn.userVerification = saved;
  });

  it('requires verification for registration and login by default', async () => {
    config.webauthn.userVerification = 'required';
    await svc.registrationOptions('u1', rp);
    expect((generateRegistrationOptions as jest.Mock).mock.calls[0][0].authenticatorSelection).toMatchObject({
      userVerification: 'required',
    });
    prisma.passkeyCredential.findMany.mockResolvedValue([{ credentialId: 'cred-abc', transports: null }]);
    const { challengeToken } = await svc.loginOptions(undefined, 'owner@acme.example', rp);
    expect((generateAuthenticationOptions as jest.Mock).mock.calls[0][0]).toMatchObject({
      userVerification: 'required',
    });

    prisma.passkeyCredential.findFirst.mockResolvedValue({
      id: 'row1',
      credentialId: 'cred-abc',
      publicKey: Buffer.from([1, 2, 3]),
      signCount: 0,
      transports: null,
      userId: 'u1',
    });
    (verifyAuthenticationResponse as jest.Mock).mockResolvedValue({
      verified: true,
      authenticationInfo: { newCounter: 1 },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await svc.verifyLogin({ id: 'cred-abc' } as any, challengeToken as string);
    expect((verifyAuthenticationResponse as jest.Mock).mock.calls[0][0]).toMatchObject({
      requireUserVerification: true,
    });
  });

  it('honours WEBAUTHN_USER_VERIFICATION=preferred for authenticators that cannot verify', async () => {
    config.webauthn.userVerification = 'preferred';
    await svc.registrationOptions('u1', rp);
    expect((generateRegistrationOptions as jest.Mock).mock.calls[0][0].authenticatorSelection).toMatchObject({
      userVerification: 'preferred',
    });
    prisma.passkeyCredential.findMany.mockResolvedValue([{ credentialId: 'cred-abc', transports: null }]);
    const { challengeToken } = await svc.loginOptions(undefined, 'owner@acme.example', rp);
    prisma.passkeyCredential.findFirst.mockResolvedValue({
      id: 'row1',
      credentialId: 'cred-abc',
      publicKey: Buffer.from([1, 2, 3]),
      signCount: 0,
      transports: null,
      userId: 'u1',
    });
    (verifyAuthenticationResponse as jest.Mock).mockResolvedValue({
      verified: true,
      authenticationInfo: { newCounter: 1 },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await svc.verifyLogin({ id: 'cred-abc' } as any, challengeToken as string);
    expect((verifyAuthenticationResponse as jest.Mock).mock.calls[0][0]).toMatchObject({
      requireUserVerification: false,
    });
  });
});

// @simplewebauthn/server v14 narrowed its transport union to the five the spec
// now names, dropping 'cable' (the old name for 'hybrid') and 'smart-card'
// (CTAP 2.2, which some authenticators do report). Rows written under v13 can
// hold either, and the service used to cast stored text to that union - so
// taking the rename at face value would have narrowed the declared type under
// data the database already contains.
//
// The library wants string[] on every one of these calls, so these assert the
// value is carried through untouched rather than filtered or re-typed.
describe('PasskeysService transports survive the round trip', () => {
  const keys = new KeysService();
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  let prisma: ReturnType<typeof makePrisma>;
  let svc: PasskeysService;

  beforeAll(() => keys.loadOrGenerate(mkdtempSync(join(tmpdir(), 'evokeys-'))));
  beforeEach(() => {
    jest.clearAllMocks();
    prisma = makePrisma();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    svc = new PasskeysService(prisma as any, keys, audit as any);
    (generateRegistrationOptions as jest.Mock).mockResolvedValue({ challenge: 'chal-reg' });
    (generateAuthenticationOptions as jest.Mock).mockResolvedValue({ challenge: 'chal-auth' });
  });

  it('offers a stored credential with every transport it was registered with', async () => {
    prisma.passkeyCredential.findMany.mockResolvedValue([
      { credentialId: 'cred-abc', transports: 'smart-card,cable,usb' },
    ]);
    await svc.loginOptions(undefined, 'owner@acme.example', rp);
    expect((generateAuthenticationOptions as jest.Mock).mock.calls[0][0].allowCredentials).toEqual([
      { id: 'cred-abc', transports: ['smart-card', 'cable', 'usb'] },
    ]);
  });

  it('verifies against the transports the credential was stored with', async () => {
    prisma.passkeyCredential.findMany.mockResolvedValue([
      { credentialId: 'cred-abc', transports: 'smart-card' },
    ]);
    const { challengeToken } = (await svc.loginOptions(undefined, 'owner@acme.example', rp)) as {
      challengeToken: string;
    };
    prisma.passkeyCredential.findFirst.mockResolvedValue({
      id: 'row1',
      userId: 'u1',
      credentialId: 'cred-abc',
      publicKey: Buffer.from([1, 2, 3]),
      signCount: 0,
      transports: 'smart-card',
    });
    (verifyAuthenticationResponse as jest.Mock).mockResolvedValue({
      verified: true,
      authenticationInfo: { newCounter: 1 },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await svc.verifyLogin({ id: 'cred-abc' } as any, challengeToken);
    expect((verifyAuthenticationResponse as jest.Mock).mock.calls[0][0].credential).toMatchObject({
      transports: ['smart-card'],
    });
  });

  it('excludes an already-registered credential with its transports', async () => {
    prisma.passkeyCredential.findMany.mockResolvedValue([
      { credentialId: 'cred-abc', transports: 'cable' },
    ]);
    await svc.registrationOptions('u1', rp);
    expect((generateRegistrationOptions as jest.Mock).mock.calls[0][0].excludeCredentials).toEqual([
      { id: 'cred-abc', transports: ['cable'] },
    ]);
  });

  it('sends no transports at all when the column is empty', async () => {
    prisma.passkeyCredential.findMany.mockResolvedValue([
      { credentialId: 'cred-abc', transports: null },
    ]);
    await svc.loginOptions(undefined, 'owner@acme.example', rp);
    expect((generateAuthenticationOptions as jest.Mock).mock.calls[0][0].allowCredentials).toEqual([
      { id: 'cred-abc', transports: undefined },
    ]);
  });

  it('sends no transports when the column holds only separators', async () => {
    // undefined, not [] - an empty list tells the browser the credential is
    // reachable by no transport at all, which is a different claim from "we
    // were not told". A null column takes an early return, so this is the
    // only input that reaches the empty-after-split branch.
    prisma.passkeyCredential.findMany.mockResolvedValue([
      { credentialId: 'cred-abc', transports: ', ,' },
    ]);
    await svc.loginOptions(undefined, 'owner@acme.example', rp);
    expect((generateAuthenticationOptions as jest.Mock).mock.calls[0][0].allowCredentials).toEqual([
      { id: 'cred-abc', transports: undefined },
    ]);
  });
});
