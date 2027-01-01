// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { generateKeyPairSync } from 'crypto';

/** COSE algorithm numbers, as registered with IANA. */
const ML_DSA_44 = -48;
const ES384 = -35;
const RS256 = -257;
const ES256 = -7;

/** Whether this Node (and the OpenSSL inside it) can check an ML-DSA signature. */
function runtimeHasMlDsa(): boolean {
  try {
    (generateKeyPairSync as (type: string) => unknown)('ml-dsa-44');
    return true;
  } catch {
    return false;
  }
}

/**
 * The key types a NEW passkey may use, most preferred first: an authenticator
 * takes the first one it supports.
 *
 * - ML-DSA-44 is post-quantum, and offered only where it can be verified.
 * - ES256 (P-256) comes last. NIST disallows it after 2027, but the passkeys
 *   built into Apple and Google devices use it, so it has to stay for now.
 * - Ed25519 is left out: NIST disallows it on the same date, and nothing
 *   depends on it.
 *
 * This limits registration only. A passkey that already exists keeps working,
 * whatever its type.
 */
export const PASSKEY_ALGORITHMS: number[] = [
  ...(runtimeHasMlDsa() ? [ML_DSA_44] : []),
  ES384,
  RS256,
  ES256,
];
