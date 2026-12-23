import { describe, expect, it } from 'vitest';
import {
  JSON_SCHEMAS,
  SCHEMA_VERSION,
  createPatternDetector,
  detectIdentifier,
  validateDomainPackManifest,
  validateSubjectRef,
  type IdentifierKindDefinition,
} from '../index.js';

const order: IdentifierKindDefinition = {
  kind: 'order_number',
  label: 'Order number',
  sensitive: false,
  exactPattern: '^BK-\\d{6}$',
  likelyPattern: '^\\d{6}$',
};
const customer: IdentifierKindDefinition = {
  kind: 'customer_id',
  label: 'Customer id',
  sensitive: false,
  likelyPattern: '^\\d{4,6}$',
};
const detectors = [order, customer].map(createPatternDetector);

describe('detectIdentifier', () => {
  it('reports a single exact match', () => {
    const result = detectIdentifier('  BK-000123 ', detectors);
    expect(result.status).toBe('exact');
    expect(result.candidates.map((c) => c.kind)).toEqual(['order_number']);
  });

  it('reports a lone loose match as likely, not exact', () => {
    expect(detectIdentifier('1234', detectors).status).toBe('likely');
  });

  it('reports competing loose matches as ambiguous, ordered by kind', () => {
    const result = detectIdentifier('000123', detectors);
    expect(result.status).toBe('ambiguous');
    expect(result.candidates.map((c) => c.kind)).toEqual(['customer_id', 'order_number']);
  });

  it('reports two exact matches as ambiguous', () => {
    const twin = createPatternDetector({ ...order, kind: 'invoice_number' });
    expect(detectIdentifier('BK-000123', [...detectors, twin]).status).toBe('ambiguous');
  });

  it('does not let a removed or corrupted format stay exact', () => {
    expect(detectIdentifier('000123', detectors).status).not.toBe('exact');
    expect(detectIdentifier('BK-00O123', detectors).status).toBe('unrecognized');
  });

  it('matches the whole input even when a pattern alternates outside its anchors', () => {
    const loose = createPatternDetector({ ...order, exactPattern: '^AB-\\d+|\\d{4}$' });
    expect(loose.detect('phone 5551234')).toBeNull();
    expect(loose.detect('AB-1 trailing')).toBeNull();
    expect(loose.detect('AB-1')).toBe('exact');
  });

  it('ignores empty and oversized input and never echoes the input', () => {
    expect(detectIdentifier('   ', detectors).status).toBe('unrecognized');
    expect(detectIdentifier('1'.repeat(10_000), detectors).status).toBe('unrecognized');
    expect(JSON.stringify(detectIdentifier('BK-000123', detectors))).not.toContain('000123');
  });
});

describe('domain pack contracts', () => {
  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    packId: 'demo',
    subjectType: 'customer',
    identifierKinds: [order, customer],
  };

  it('accepts a valid manifest and registers schemas', () => {
    expect(validateDomainPackManifest(manifest).ok).toBe(true);
    expect(JSON_SCHEMAS.DomainPackManifest.title).toBe('DomainPackManifest');
    expect(JSON_SCHEMAS.SubjectRef.title).toBe('SubjectRef');
  });

  it.each([
    ['unanchored pattern', { ...order, exactPattern: 'BK-\\d+' }],
    ['invalid regex', { ...order, exactPattern: '^([$' }],
    ['no pattern', { kind: 'x', label: 'X', sensitive: false }],
    ['unknown key', { ...order, extra: 1 }],
    ['missing sensitivity', { kind: 'x', label: 'X', exactPattern: '^x$' }],
  ])('rejects %s', (_name, kind) => {
    expect(validateDomainPackManifest({ ...manifest, identifierKinds: [kind] }).ok).toBe(false);
  });

  it('rejects duplicate kinds', () => {
    expect(validateDomainPackManifest({ ...manifest, identifierKinds: [order, order] }).ok).toBe(false);
  });

  it('accepts only an opaque SubjectRef', () => {
    const ref = `hmac-sha256:${'a'.repeat(64)}`;
    expect(validateSubjectRef({ subjectType: 'customer', ref }).ok).toBe(true);
    expect(validateSubjectRef({ subjectType: 'customer', ref: 'CUS-0001' }).ok).toBe(false);
  });
});
