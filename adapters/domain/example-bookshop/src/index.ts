import {
  SCHEMA_VERSION,
  type DomainPack,
  type DomainPackManifest,
  type RawSubjectCard,
  type RawSubjectResolution,
  type SubjectAdapter,
  type SubjectQuery,
} from '@rewind/core-model';

/** Manifest for a fictional bookshop. Every identifier format here is invented. */
export const BOOKSHOP_MANIFEST: DomainPackManifest = {
  schemaVersion: SCHEMA_VERSION,
  packId: 'example-bookshop',
  subjectType: 'customer',
  identifierKinds: [
    {
      kind: 'customer_email',
      label: 'Customer email',
      sensitive: true,
      exactPattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$',
    },
    {
      kind: 'customer_id',
      label: 'Customer id',
      sensitive: false,
      exactPattern: '^CUS-\\d{4}$',
      likelyPattern: '^\\d{4,6}$',
    },
    {
      kind: 'order_number',
      label: 'Order number',
      sensitive: false,
      exactPattern: '^BK-\\d{6}$',
      likelyPattern: '^\\d{6}$',
    },
    {
      kind: 'gift_card',
      label: 'Gift card',
      sensitive: true,
      exactPattern: '^GC-\\d{4}-\\d{4}$',
    },
  ],
  cardFacts: [
    {
      key: 'membership_tier',
      label: 'Membership tier',
      disclosure: 'allowed',
      values: ['standard', 'gold'],
    },
    { key: 'member_since', label: 'Member since', disclosure: 'allowed' },
    { key: 'email', label: 'Email', disclosure: 'masked' },
    { key: 'loyalty_points', label: 'Loyalty points', disclosure: 'allowed' },
  ],
  history: {
    attribute: 'bookshop.customer_id',
    identifierKind: 'customer_id',
    service: 'bookshop-web',
  },
  appServices: [{ appId: 'bookshop', services: ['bookshop-web', 'bookshop-api'] }],
  journeys: [
    {
      id: 'buy-a-book',
      label: 'Buy a book',
      appId: 'bookshop',
      maxGapMs: 30 * 60 * 1000,
      correlationAttribute: 'bookshop.checkout_id',
      steps: [
        { id: 'browse', label: 'Browse books', entryKind: 'http_route', entry: 'GET /api/books' },
        { id: 'cart', label: 'Add to cart', entryKind: 'http_route', entry: 'POST /api/cart' },
        { id: 'pay', label: 'Check out', entryKind: 'http_route', entry: 'POST /api/checkout' },
      ],
    },
  ],
  incidentServices: [
    {
      incidentServiceId: 'PBOOKWEB',
      service: 'bookshop-web',
      repository: 'example-org/bookshop-web',
      environment: 'production',
    },
  ],
};

/** Synthetic card rows. `loyalty_points` is deliberately missing for one. */
const CARDS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  'CUS-0001': {
    membership_tier: 'gold',
    member_since: '2024-03-01',
    email: 'ada.reader@example.com',
  },
  'CUS-0002': {
    membership_tier: 'standard',
    member_since: '2025-07-15',
    email: 'shared.household@example.com',
    loyalty_points: 40,
  },
};

/** Synthetic fixture rows: identifier value to fixture customer ids. */
const FIXTURES: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  customer_email: {
    'ada.reader@example.com': ['CUS-0001'],
    'shared.household@example.com': ['CUS-0002', 'CUS-0003'],
  },
  customer_id: { 'CUS-0001': ['CUS-0001'], 'CUS-0002': ['CUS-0002'] },
  order_number: { 'BK-000123': ['CUS-0001'], 'BK-000456': ['CUS-0002'] },
};

/** Fixture-backed subject adapter. It cannot search gift cards, and says so. */
export function createBookshopSubjectAdapter(): SubjectAdapter {
  return {
    async resolveSubject(query: SubjectQuery): Promise<RawSubjectResolution> {
      if (!Object.hasOwn(FIXTURES, query.kind)) return { status: 'unsupported' };
      const rows = FIXTURES[query.kind]!;
      const key =
        query.kind === 'customer_email' ? query.value.toLowerCase() : query.value;
      if (!Object.hasOwn(rows, key)) return { status: 'not_found' };
      return { status: 'found', nativeIds: rows[key]! };
    },
    async fetchCard(nativeId: string): Promise<RawSubjectCard> {
      if (!Object.hasOwn(CARDS, nativeId)) return { status: 'not_found' };
      return { status: 'found', facts: CARDS[nativeId]!, asOf: '2026-01-15T09:00:00Z' };
    },
  };
}

/** The example pack, loadable with `--pack`. */
export const domainPack: DomainPack = {
  manifest: BOOKSHOP_MANIFEST,
  subjectAdapter: createBookshopSubjectAdapter(),
};
