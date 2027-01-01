// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { createHash, generateKeyPairSync, KeyObject, randomBytes, sign } from 'crypto';
import {
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { PASSKEY_ALGORITHMS } from './algorithms';

// The real library, against an authenticator written here: what matters is
// that a passkey of each type registers and signs in, not that a list was
// handed to a mock.

const RP_ID = 'localhost';
const ORIGIN = 'http://localhost:3000';
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest();
const b64u = (v: unknown) => Buffer.from(v as string, 'base64url');

type Cose = Map<number, number | Uint8Array>;
interface KeyType { alg: number; digest: string | null; make: () => { privateKey: KeyObject; cose: Cose } }

const pair = (type: string, options?: object) =>
  (generateKeyPairSync as unknown as (t: string, o?: object) => { publicKey: KeyObject; privateKey: KeyObject })(type, options);
const ec = (alg: number, namedCurve: string, crv: number) => () => {
  const { publicKey, privateKey } = pair('ec', { namedCurve });
  const jwk = publicKey.export({ format: 'jwk' });
  return { privateKey, cose: new Map<number, number | Uint8Array>([[1, 2], [3, alg], [-1, crv], [-2, b64u(jwk.x)], [-3, b64u(jwk.y)]]) };
};

const TYPES: Record<string, KeyType> = {
  'ML-DSA-44': {
    alg: -48,
    digest: null,
    make: () => {
      const { publicKey, privateKey } = pair('ml-dsa-44');
      const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
      return { privateKey, cose: new Map<number, number | Uint8Array>([[1, 7], [3, -48], [-1, b64u(jwk.pub)]]) };
    },
  },
  'P-384': { alg: -35, digest: 'sha384', make: ec(-35, 'P-384', 2) },
  'RSA-2048': {
    alg: -257,
    digest: 'sha256',
    make: () => {
      const { publicKey, privateKey } = pair('rsa', { modulusLength: 2048 });
      const jwk = publicKey.export({ format: 'jwk' });
      return { privateKey, cose: new Map<number, number | Uint8Array>([[1, 3], [3, -257], [-1, b64u(jwk.n)], [-2, b64u(jwk.e)]]) };
    },
  },
  'P-256': { alg: -7, digest: 'sha256', make: ec(-7, 'P-256', 1) },
  Ed25519: {
    alg: -8,
    digest: null,
    make: () => {
      const { publicKey, privateKey } = pair('ed25519');
      const jwk = publicKey.export({ format: 'jwk' });
      return { privateKey, cose: new Map<number, number | Uint8Array>([[1, 1], [3, -8], [-1, 6], [-2, b64u(jwk.x)]]) };
    },
  },
};

const clientData = (type: string, challenge: string) =>
  Buffer.from(JSON.stringify({ type, challenge, origin: ORIGIN, crossOrigin: false }));

function register(type: KeyType, supportedAlgorithmIDs = PASSKEY_ALGORITHMS) {
  const { privateKey, cose } = type.make();
  const id = randomBytes(16);
  const challenge = randomBytes(32).toString('base64url');
  const authData = Buffer.concat([
    sha256(Buffer.from(RP_ID)),
    Buffer.from([0x45]), // user present, user verified, credential data included
    Buffer.alloc(4),
    Buffer.alloc(16),
    Buffer.from([0, id.length]),
    id,
    isoCBOR.encode(cose),
  ]);
  const attestation = new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', new Uint8Array(authData)]]);
  const verified = verifyRegistrationResponse({
    response: {
      id: id.toString('base64url'),
      rawId: id.toString('base64url'),
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientData('webauthn.create', challenge).toString('base64url'),
        attestationObject: Buffer.from(isoCBOR.encode(attestation as never)).toString('base64url'),
      },
    },
    expectedChallenge: challenge,
    expectedOrigin: ORIGIN,
    expectedRPID: RP_ID,
    supportedAlgorithmIDs,
  });
  return { privateKey, verified };
}

async function signIn(type: KeyType, privateKey: KeyObject, credential: { id: string; publicKey: Uint8Array; counter: number }) {
  const challenge = randomBytes(32).toString('base64url');
  const client = clientData('webauthn.get', challenge);
  const authData = Buffer.concat([sha256(Buffer.from(RP_ID)), Buffer.from([0x05, 0, 0, 0, 1])]);
  const result = await verifyAuthenticationResponse({
    response: {
      id: credential.id,
      rawId: credential.id,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: client.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: sign(type.digest, Buffer.concat([authData, sha256(client)]), privateKey).toString('base64url'),
      },
    },
    expectedChallenge: challenge,
    expectedOrigin: ORIGIN,
    expectedRPID: RP_ID,
    credential: { ...credential, publicKey: new Uint8Array(credential.publicKey) },
  });
  return result.verified;
}

describe('passkey types', () => {
  it('offers post-quantum first, P-256 last and no Ed25519', async () => {
    const options = await generateRegistrationOptions({
      rpName: 'test', rpID: RP_ID, userName: 'u', supportedAlgorithmIDs: PASSKEY_ALGORITHMS,
    });
    expect(options.pubKeyCredParams.map((p) => p.alg)).toEqual([-48, -35, -257, -7]);
  });

  it.each(['ML-DSA-44', 'P-384', 'RSA-2048', 'P-256'])('a %s passkey registers and signs in', async (name) => {
    const { privateKey, verified } = register(TYPES[name]);
    const { registrationInfo } = await verified;
    expect(await signIn(TYPES[name], privateKey, registrationInfo!.credential)).toBe(true);
  });

  it('refuses a new Ed25519 passkey but still signs in with an existing one', async () => {
    await expect(register(TYPES.Ed25519).verified).rejects.toThrow('Unexpected public key alg "-8"');

    const existing = register(TYPES.Ed25519, [-8]);
    const { registrationInfo } = await existing.verified;
    expect(await signIn(TYPES.Ed25519, existing.privateKey, registrationInfo!.credential)).toBe(true);
  });
});
