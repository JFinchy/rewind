import { describe, expect, it } from 'vitest';
import {
  createPatternDetector,
  detectIdentifier,
  validateDomainPackManifest,
} from '@rewind/core-model';
import { BOOKSHOP_MANIFEST, createBookshopSubjectAdapter } from '../index.js';

const detectors = BOOKSHOP_MANIFEST.identifierKinds.map(createPatternDetector);

describe('example bookshop pack', () => {
  it('has a valid manifest', () => {
    expect(validateDomainPackManifest(BOOKSHOP_MANIFEST).ok).toBe(true);
  });

  it('is exact for prefixed ids and ambiguous for a bare number', () => {
    expect(detectIdentifier('BK-000123', detectors).status).toBe('exact');
    expect(detectIdentifier('000123', detectors).status).toBe('ambiguous');
  });

  it('separates unsupported from empty', async () => {
    const adapter = createBookshopSubjectAdapter();
    expect((await adapter.resolveSubject({ kind: 'gift_card', value: 'GC-0000-0000' })).status).toBe('unsupported');
    expect((await adapter.resolveSubject({ kind: 'order_number', value: 'BK-999999' })).status).toBe('not_found');
    expect((await adapter.resolveSubject({ kind: 'constructor', value: 'x' })).status).toBe('unsupported');
  });
});
