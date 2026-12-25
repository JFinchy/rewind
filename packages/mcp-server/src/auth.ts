import crypto from 'node:crypto';

/** Minimum non-whitespace character length required for MCP bearer tokens. */
export const MIN_MCP_TOKEN_LENGTH = 16;

/** Minimum number of distinct characters required to reject low-entropy tokens. */
export const MIN_MCP_TOKEN_UNIQUE_CHARS = 6;

const KNOWN_PLACEHOLDER_TOKENS: ReadonlySet<string> = new Set([
  'replace-with-16plus-char-secret',
  'changeme-changeme',
  'changeme-changeme-changeme',
  'your-secret-token-here',
  'your-mcp-token-here',
  'insert-secret-token-here',
  'example-secret-token-1234',
  '0123456789abcdef',
  '0123456789abcdef0123456789abcdef',
  '1234567890abcdef',
  'abcdefghijklmnop',
  'abcdefghijklmnopqrstuvwxyz',
  'password12345678',
  'secret-token-123456',
]);

/** Result of verifying an incoming MCP authentication token. */
export type AuthResult =
  | { readonly ok: true; readonly actorId: string }
  | { readonly ok: false; readonly reason: string };

/** Constant-time token verifier for MCP HTTP and JSON-RPC callers. */
export interface TokenAuthenticator {
  verify(candidateToken: string | undefined): AuthResult;
  verifyAuthorizationHeader(header: string | undefined): AuthResult;
}

function sha256Digest(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Create a fail-closed, constant-time token authenticator.
 *
 * Rejects empty or weak tokens (`< 16` non-whitespace characters) at server
 * construction time and derives a non-sensitive `actorId` prefix from the
 * token SHA-256 digest without ever retaining or logging the raw token.
 */
export function createTokenAuthenticator(
  expectedToken: string,
): TokenAuthenticator {
  if (typeof expectedToken !== 'string') {
    throw new Error('Invalid MCP authToken: non-empty string required');
  }

  const trimmed = expectedToken.trim();
  const nonWhitespaceCount = trimmed.replace(/\s+/g, '').length;
  if (
    trimmed.length < MIN_MCP_TOKEN_LENGTH ||
    nonWhitespaceCount < MIN_MCP_TOKEN_LENGTH
  ) {
    throw new Error(
      `Weak or empty MCP authToken rejected: at least ${String(MIN_MCP_TOKEN_LENGTH)} non-whitespace characters required`,
    );
  }
  if (/\s/.test(expectedToken)) {
    throw new Error(
      'Invalid MCP authToken: whitespace characters are not permitted',
    );
  }
  if (new Set(trimmed).size < MIN_MCP_TOKEN_UNIQUE_CHARS) {
    throw new Error(
      `Weak MCP authToken rejected: at least ${String(MIN_MCP_TOKEN_UNIQUE_CHARS)} distinct characters required`,
    );
  }
  if (KNOWN_PLACEHOLDER_TOKENS.has(trimmed.toLowerCase())) {
    throw new Error(
      'Weak MCP authToken rejected: known placeholder token is not permitted',
    );
  }

  const expectedDigest = sha256Digest(expectedToken);
  const actorId = `token:${expectedDigest.toString('hex').slice(0, 8)}`;

  function verify(candidateToken: string | undefined): AuthResult {
    if (typeof candidateToken !== 'string' || candidateToken.length === 0) {
      return { ok: false, reason: 'Missing authentication token' };
    }
    const candidateDigest = sha256Digest(candidateToken);
    if (
      candidateDigest.length !== expectedDigest.length ||
      !crypto.timingSafeEqual(candidateDigest, expectedDigest)
    ) {
      return { ok: false, reason: 'Invalid authentication token' };
    }
    return { ok: true, actorId };
  }

  function verifyAuthorizationHeader(header: string | undefined): AuthResult {
    if (typeof header !== 'string' || header.trim().length === 0) {
      return { ok: false, reason: 'Missing Authorization header' };
    }
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
    if (match === null || match[1] === undefined) {
      return {
        ok: false,
        reason: 'Invalid Authorization header; Bearer token required',
      };
    }
    return verify(match[1]);
  }

  return {
    verify,
    verifyAuthorizationHeader,
  };
}
