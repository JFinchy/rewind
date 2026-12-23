/**
 * Scrubbing for free text that is shown in cleartext: span names, allowlisted
 * attribute values and log bodies, attribute keys.
 *
 * `structural` (the default) is default-deny: a segment survives only when it
 * is plainly structural (a method, a route word, a code identifier, a short
 * number). `patterns` only removes what looks personal, for values a pack has
 * explicitly allowed, such as dates.
 *
 * Neither can tell a person's name from a route word.
 */

/** How strictly {@link createTextScrubber} treats text. */
export type TextScrubMode = 'structural' | 'patterns';

const MASKED = '[masked]';
const MAX_DECODE_ROUNDS = 5;
const MAX_WORD_LENGTH = 40;
const MAX_IDENTIFIER_DIGITS = 4;
/** Longer text is dropped whole: nothing structural is this long. */
const MAX_TEXT_LENGTH = 2048;

/** Personal shapes that are removed wherever they appear. */
const BUILTIN_PATTERNS: readonly string[] = [
  String.raw`[^\s/?&=#|,;:()\[\]{}<>"'@]+@[^\s/?&=#|,;:()\[\]{}<>"'@]+\.[^\s/?&=#|,;:()\[\]{}<>"'@]+`,
  String.raw`\d{8,}`,
  String.raw`\+\d[\d ().-]{7,}\d`,
  String.raw`\b\d{3}[-. ]\d{3}[-. ]\d{4}\b`,
  String.raw`\b\d{3}[- ]\d{2}[- ]\d{4}\b`,
];

/** Separators are kept; the text between them is judged segment by segment. */
const SEPARATORS_RE = /([\s/\\?&=#|,;:()[\]{}<>"'`]+)/;

/** Drop `^` and `$` anchors so a whole-value pattern also matches inside text. */
function unanchor(source: string): string {
  let out = '';
  let inClass = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (ch === '\\') {
      out += ch + (source[i + 1] ?? '');
      i += 1;
      continue;
    }
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    if (!inClass && (ch === '^' || ch === '$')) continue;
    out += ch;
  }
  return out;
}

/** Percent-decode until the text stops changing, so double encoding is seen. */
function decodeRepeatedly(text: string): string {
  let current = text;
  for (let round = 0; round < MAX_DECODE_ROUNDS; round += 1) {
    const next = current.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
    if (next === current) break;
    current = next;
  }
  return current;
}

function isStructural(segment: string): boolean {
  // Punctuation only, such as `->`, `*` or `...`.
  if (/^[-_.!+*~^$]*$/.test(segment)) return true;
  if (/^(?:\d{1,3}|\d\.\d)$/.test(segment)) return true;
  if (!/^[A-Za-z0-9$_.*!+-]+$/.test(segment)) return false;
  if ((segment.match(/\d/g)?.length ?? 0) > MAX_IDENTIFIER_DIGITS) return false;
  return segment
    .replace(/^[$*]+|[!*+]+$/g, '')
    .split(/[._$*+-]+/)
    .every(
      (word) =>
        word.length <= MAX_WORD_LENGTH &&
        /^(?:[A-Za-z]+(?:\d{1,3}[A-Za-z]*)?)?$/.test(word),
    );
}

/** Build a scrubber. `sensitivePatterns` are regular expression sources. */
export function createTextScrubber(
  sensitivePatterns: readonly string[] = [],
  mode: TextScrubMode = 'structural',
): (text: string) => string {
  const patterns = [...sensitivePatterns.map(unanchor), ...BUILTIN_PATTERNS].map(
    (source) => new RegExp(source, 'g'),
  );
  return (text) => {
    if (text.length > MAX_TEXT_LENGTH) return MASKED;
    let out = decodeRepeatedly(text);
    for (const pattern of patterns) {
      out = out.replace(pattern, (match) => (match === '' ? match : MASKED));
    }
    if (mode === 'patterns') return out === decodeRepeatedly(text) ? text : out;
    return out
      .split(SEPARATORS_RE)
      .map((part, i) => (i % 2 === 1 || isStructural(part) ? part : MASKED))
      .join('');
  };
}
