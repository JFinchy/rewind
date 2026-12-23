/**
 * Read-only replay with the user's own identity, to origins pinned per
 * environment. An origin is a loopback address of a mock sandbox; nothing else
 * can be pinned. The token is held in memory inside a closure, added to the one
 * outbound request, and removed from whatever comes back.
 */

import { runReadOnlyReplay } from './replay.js';
import {
  ReplayRefusalError,
  type ReadOnlyReplayResult,
  type RunReadOnlyReplayInput,
} from './types.js';

const TOKEN = /^[A-Za-z0-9._~+/=-]{8,8192}$/;
const LOOPBACK_ORIGIN = /^https?:\/\/(?:127(?:\.\d{1,3}){3}|\[::1\])(?::\d{1,5})?$/;
const CREDENTIAL_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);
const BODILESS = new Set([204, 205, 304]);

/** A credential that can be described and sent, never read back. */
export interface ReplayIdentity {
  /** The one environment it may be sent to. */
  readonly environment: string;
  readonly expiresAt: number;
}

const tokens = new WeakMap<ReplayIdentity, string>();

/** `expiresAt` is in milliseconds since the epoch. */
export function createReplayIdentity(
  token: string,
  environment: string,
  expiresAt: number,
  now: () => number = Date.now,
): ReplayIdentity {
  if (!TOKEN.test(token)) {
    throw new ReplayRefusalError('IDENTITY_REFUSED', 'That is not a usable token');
  }
  if (!Number.isFinite(expiresAt) || expiresAt <= now()) {
    throw new ReplayRefusalError('IDENTITY_REFUSED', 'The token has expired or has no expiry');
  }
  const identity = Object.freeze({ environment, expiresAt });
  tokens.set(identity, token);
  return identity;
}

export interface GatewayEnvironment {
  /** Only a mock sandbox can be replayed against. */
  readonly source: 'sandbox_mock';
  /** Exact origins, such as `http://127.0.0.1:4000`. */
  readonly origins: readonly string[];
}

export interface GatewayDescription {
  readonly environment: string;
  readonly origins: readonly string[];
  /** ISO time, for showing when the identity stops working. */
  readonly identityExpiresAt?: string;
  readonly identityExpired?: boolean;
}

export interface ReplayGateway {
  describe(environment: string, identity?: ReplayIdentity): GatewayDescription;
  replay(
    environment: string,
    input: RunReadOnlyReplayInput,
    identity?: ReplayIdentity,
  ): Promise<ReadOnlyReplayResult>;
}

/** Remove the token from a parsed response, wherever it was echoed. */
function without(value: unknown, token: string): unknown {
  const clean = (text: string) => text.split(token).join('[redacted]');
  if (typeof value === 'string') return clean(value);
  if (Array.isArray(value)) return value.map((v) => without(v, token));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [clean(k), without(v, token)]));
}

/** `fetch` that alone knows the token. */
function authorised(base: typeof fetch, token: string): typeof fetch {
  return async (url, init) => {
    let response: Response;
    let body: string | null = null;
    try {
      response = await base(url, {
        ...init,
        redirect: 'manual',
        headers: { ...(init?.headers as Record<string, string>), Authorization: `Bearer ${token}` },
      });
      if (!BODILESS.has(response.status)) {
        body = JSON.stringify(without(await response.json().catch(() => null), token));
      }
    } catch {
      // A transport error can quote the request's headers.
      throw new Error('The replay request failed');
    }
    return new Response(body, { status: response.status });
  };
}

export function createReplayGateway(
  environments: Readonly<Record<string, GatewayEnvironment>>,
  now: () => number = Date.now,
): ReplayGateway {
  const pinned = new Map<string, readonly string[]>();
  for (const [name, environment] of Object.entries(environments)) {
    if (environment.source !== 'sandbox_mock' || /prod|live|stag/i.test(name)) {
      throw new ReplayRefusalError(
        'NON_LOOPBACK_SANDBOX_REFUSED',
        `Environment "${name}" is not a mock sandbox`,
      );
    }
    if (!environment.origins.every((origin) => LOOPBACK_ORIGIN.test(origin))) {
      throw new ReplayRefusalError(
        'NON_LOOPBACK_SANDBOX_REFUSED',
        `Environment "${name}" may pin only loopback address origins`,
      );
    }
    pinned.set(name, Object.freeze([...environment.origins]));
  }
  const originsOf = (name: string): readonly string[] => {
    const origins = pinned.get(name);
    if (origins === undefined) {
      throw new ReplayRefusalError('UNPINNED_HOST', 'No host is pinned for that environment');
    }
    return origins;
  };

  const assertFor = (environment: string, identity: ReplayIdentity) => {
    if (identity.environment !== environment) {
      throw new ReplayRefusalError('IDENTITY_REFUSED', 'That identity is for another environment');
    }
  };

  return {
    describe(environment, identity) {
      if (identity !== undefined) assertFor(environment, identity);
      return {
        environment,
        origins: originsOf(environment),
        ...(identity !== undefined
          ? {
              identityExpiresAt: new Date(identity.expiresAt).toISOString(),
              identityExpired: identity.expiresAt <= now(),
            }
          : {}),
      };
    },
    async replay(environment, input, identity) {
      const origins = originsOf(environment);
      let url: URL;
      try {
        url = new URL(input.request.url);
      } catch {
        throw new ReplayRefusalError('UNPINNED_HOST', 'Invalid replay URL rejected');
      }
      if (url.username !== '' || url.password !== '' || !origins.includes(url.origin)) {
        throw new ReplayRefusalError('UNPINNED_HOST', 'That host is not pinned for this environment');
      }
      const headers = Object.keys(input.request.headers ?? {});
      if (headers.some((h) => CREDENTIAL_HEADERS.has(h.trim().toLowerCase()))) {
        throw new ReplayRefusalError('IDENTITY_REFUSED', 'Credentials are given only as an identity');
      }
      let fetchImpl = input.fetchImpl ?? fetch;
      if (identity !== undefined) {
        assertFor(environment, identity);
        const token = tokens.get(identity);
        if (token === undefined || identity.expiresAt <= now()) {
          throw new ReplayRefusalError('IDENTITY_REFUSED', 'The identity has expired or is unknown');
        }
        fetchImpl = authorised(fetchImpl, token);
      }
      return runReadOnlyReplay({
        ...input,
        fetchImpl,
        // `revealed: true` is left in place so that it is refused.
        request: { ...input.request, revealed: input.request.revealed ?? false },
      });
    },
  };
}
