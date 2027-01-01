// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { createPublicKey, KeyObject } from 'crypto';
import { TokenError } from './errors';

interface Jwk {
  kid: string;
  kty: string;
  [key: string]: unknown;
}

/** A published key and the one algorithm it may be used with. */
export interface SigningKey {
  pem: string;
  alg: 'RS256' | 'ES384';
}

/** Decided by the key itself, never by a token's header. */
function algorithmFor(key: KeyObject): SigningKey['alg'] | null {
  if (key.asymmetricKeyType === 'rsa') return 'RS256';
  if (key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'secp384r1') {
    return 'ES384';
  }
  return null;
}

function toSigningKey(jwk: Jwk): SigningKey | null {
  try {
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    const alg = algorithmFor(key);
    return alg && { pem: key.export({ type: 'spki', format: 'pem' }).toString(), alg };
  } catch {
    return null; // a key type this runtime does not know
  }
}

/**
 * Caches the platform's JWKS so token verification is local — no per-request
 * platform call. Refreshes on TTL expiry or when an unknown kid appears
 * (covers key rotation).
 *
 * An unknown kid is also something anyone can put in a token, and the JWKS
 * endpoint is deliberately exempt from the platform's throttling. Before
 * `minRefreshMs` every token with a made-up kid forced a fetch, so an
 * unauthenticated caller of any app could multiply requests against the
 * platform. Now a refresh that did not produce the kid it was made for
 * starts a quiet interval in which further unknown kids do not refetch: a
 * flood costs the platform one request per interval instead of one per token
 * (#162). A genuine rotation is unaffected, because the refresh it triggers
 * finds the new key and starts no quiet interval.
 */
export class JwksCache {
  private keys = new Map<string, SigningKey>();
  private fetchedAt = 0;
  /** When a refresh last came back without the kid that prompted it. */
  private lastMissAt = 0;

  constructor(
    private jwksUrl: string,
    private ttlMs: number = 10 * 60_000,
    private fetchFn: typeof fetch = fetch,
    private minRefreshMs: number = 30_000,
  ) {}

  async getPem(kid: string): Promise<string> {
    return (await this.getKey(kid)).pem;
  }

  async getKey(kid: string): Promise<SigningKey> {
    const now = Date.now();
    const stale = now - this.fetchedAt > this.ttlMs;
    const unknown = !this.keys.has(kid);
    let refreshed = false;
    if (stale || (unknown && now - this.lastMissAt > this.minRefreshMs)) {
      await this.refresh();
      refreshed = true;
    }
    const key = this.keys.get(kid);
    if (!key) {
      if (refreshed) this.lastMissAt = Date.now();
      throw new TokenError(`Unknown signing key: ${kid}`);
    }
    return key;
  }

  async refresh(): Promise<void> {
    const res = await this.fetchFn(this.jwksUrl);
    if (!res.ok) throw new TokenError(`JWKS fetch failed with status ${res.status}`);
    const body = (await res.json()) as { keys: Jwk[] };
    this.keys.clear();
    for (const jwk of body.keys ?? []) {
      if (!jwk.kid) continue;
      // A key this version cannot use is skipped, so publishing a newer type
      // never stops an app verifying with the keys it does understand.
      const key = toSigningKey(jwk);
      if (key) this.keys.set(jwk.kid, key);
    }
    this.fetchedAt = Date.now();
  }
}
