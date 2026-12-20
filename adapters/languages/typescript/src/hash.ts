import { createHash } from 'node:crypto';

/**
 * Compute a deterministic SHA-256 hash of AST source text after normalizing
 * CRLF line endings to LF.
 */
export function hashAstText(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n');
  const digest = createHash('sha256').update(normalized, 'utf8').digest('hex');
  return `sha256:${digest}`;
}
