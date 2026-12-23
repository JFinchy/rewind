import { describe, expect, it } from 'vitest';
import { createSessionMasker, createTextScrubber } from '../index.js';

const GIFT = String.raw`^GC-\d{4}-\d{4}$`;

const LEAKS = [
  '/c/GC-1234-5678.json',
  'GET /c/GC-1234-5678|x',
  '/c#GC-1234-5678',
  'lookup [GC-1234-5678]',
  '/u/ada%2540example.com',
  '/u/ada%40example.com',
  'mailto:ada@example.com.',
  'call +1-555-010-9999',
  '/acct/4111111111111111/x',
  '/o/CUS-0001',
  'ssn 555 12 4111',
];
const SECRET = /GC-1234|ada(?:@|%)|555|4111|0001/;

const STRUCTURAL = [
  'GET /api/memory',
  'POST /users/{userId}/orders',
  '/users/:id/[slug]/<kind>',
  'sendMessage',
  'ContactSchema.safeParse',
  'email.egress',
  'ipc.get_memories',
  'crate::commands::save',
  'pkg.(*Server).Handle',
  'Email sent successfully',
  'Invalid contact payload',
  'GET /v1/oauth2/token',
  'java.lang.NullPointerException',
  'repo-a-web',
  '200',
  'HTTP/1.1',
];

describe('text scrubbing', () => {
  it('removes identifiers however they are wrapped or encoded, with or without a pack', () => {
    for (const scrub of [createTextScrubber([GIFT]), createTextScrubber()]) {
      for (const text of LEAKS) {
        expect(scrub(text), text).not.toMatch(SECRET);
        expect(scrub(scrub(text)), text).toBe(scrub(text));
      }
    }
  });

  it('keeps structural names so code matching still works', () => {
    const scrub = createTextScrubber([GIFT]);
    for (const text of STRUCTURAL) expect(scrub(text), text).toBe(text);
  });

  it('drops very long text whole', () => {
    expect(createTextScrubber()('a '.repeat(2000))).toBe('[masked]');
  });

  it('keeps dates in patterns mode but still removes sensitive identifiers', () => {
    const scrub = createTextScrubber([GIFT], 'patterns');
    expect(scrub('2024-03-01')).toBe('2024-03-01');
    expect(scrub('card GC-1234-5678 (primary)')).toBe('card [masked] (primary)');
  });
});

describe('masker applies scrubbing on every cleartext path', () => {
  const masker = createSessionMasker({ sensitivePatterns: [GIFT] });

  it('scrubs span names, allowlisted values, log attributes and keys', () => {
    const trace = masker.maskTrace({
      traceId: 't',
      payloadMeta: { revealed: false, readOnly: true, source: 'live_trace' },
      spans: [
        {
          spanId: 's',
          traceId: 't',
          name: 'GET /c/GC-1234-5678.json',
          startTimeUnixNano: '1',
          endTimeUnixNano: '2',
          statusCode: 'ok',
          attributes: {
            'http.route': '/c/GC-1234-5678',
            command: 'open ada@example.com',
            'action.name': 'GC-1234-5678',
            'flag.value': 4111111111111111,
            'owner.ada@example.com': 'x',
          },
        },
      ],
      logs: [
        {
          logId: 'l',
          timestampUnixNano: '1',
          severity: 'info',
          body: 'redeemed GC-1234-5678',
          attributes: { 'log.prefix': 'redeemed GC-1234-5678' },
        },
      ],
    });
    // Fingerprints are random hex and can contain any digit run by chance.
    const shown = JSON.stringify(trace, (key, value) => (key === 'fingerprint' ? undefined : value));
    expect(shown).not.toMatch(SECRET);
    expect(trace.spans[0]!.attributes.find((a) => a.key === 'action.name')?.state).toBe('masked');
  });

  it('scrubs log ids that carry free text, and keeps real ids', () => {
    const log = (spanId: string) =>
      masker.maskLog({ logId: 'l', spanId, timestampUnixNano: '1', severity: 'info', body: 'x' });
    expect(log('ada@example.com').spanId).toBe('[masked]');
    expect(log('GC-1234-5678').spanId).toBe('[masked]');
    expect(log('1234567812345678').spanId).toBe('1234567812345678');
    expect(log('span-replay-http-1').spanId).toBe('span-replay-http-1');
  });

  it('re-scrubs a field that arrives already shaped', () => {
    const field = masker.maskField('http.route', {
      key: 'http.route',
      state: 'allowed',
      display: '/c/GC-1234-5678',
    });
    expect(field.display).toBe('/c/[masked]');
  });
});
