import { describe, expect, it } from 'vitest';
import { SCHEMA_VERSION, validateDomainPackManifest } from '../index.js';

const step = { id: 's', label: 'Step', entryKind: 'http_route', entry: 'GET /api/books' };
const journey = { id: 'j', label: 'Journey', steps: [step], maxGapMs: 1000 };
const manifest = (journeys: unknown) => ({
  schemaVersion: SCHEMA_VERSION,
  packId: 'p',
  subjectType: 'customer',
  identifierKinds: [{ kind: 'k', label: 'K', sensitive: false, exactPattern: '^K-\\d$' }],
  journeys,
});

describe('journey declarations', () => {
  it('accepts a well formed journey', () => {
    expect(validateDomainPackManifest(manifest([journey])).ok).toBe(true);
    expect(validateDomainPackManifest(manifest([{ ...journey, appId: 'shop' }])).ok).toBe(true);
    expect(validateDomainPackManifest(manifest([{ ...journey, appId: '' }])).ok).toBe(false);
  });

  for (const [name, bad] of [
    ['no steps', { ...journey, steps: [] }],
    ['a zero gap', { ...journey, maxGapMs: 0 }],
    ['an unknown entry kind', { ...journey, steps: [{ ...step, entryKind: 'cron' }] }],
    ['two steps on one entry point', { ...journey, steps: [step, { ...step, id: 't' }] }],
    ['a strange correlation attribute', { ...journey, correlationAttribute: 'a b' }],
    ['an unknown key', { ...journey, note: 'x' }],
  ] as const) {
    it(`refuses ${name}`, () => {
      expect(validateDomainPackManifest(manifest([bad])).ok).toBe(false);
    });
  }
});
