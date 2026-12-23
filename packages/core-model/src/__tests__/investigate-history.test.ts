import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION,
  declaredServices,
  mayShowFactValue,
  searchableSubjectValue,
  validateDomainPackManifest,
  type DomainPackManifest,
} from '../index.js';

const manifest: DomainPackManifest = {
  schemaVersion: SCHEMA_VERSION,
  packId: 'p',
  subjectType: 'customer',
  identifierKinds: [
    { kind: 'id', label: 'Id', sensitive: false, exactPattern: '^C-\\d+$|^\\d+$|^.+@.+$' },
    { kind: 'email', label: 'Email', sensitive: true, likelyPattern: '^.+@.+$' },
  ],
  cardFacts: [{ key: 'tier', label: 'Tier', disclosure: 'allowed' }],
  history: { attribute: 'customer.id', identifierKind: 'id' },
};

describe('searchable subject values', () => {
  it('allows only the declared non-sensitive format', () => {
    expect(searchableSubjectValue(manifest, 'C-1')).toBe('C-1');
    expect(searchableSubjectValue(manifest, 'X-1')).toBeUndefined();
  });

  it('refuses all digits and anything a sensitive kind matches', () => {
    expect(searchableSubjectValue(manifest, '4111111111111111')).toBeUndefined();
    expect(searchableSubjectValue(manifest, 'a@b.example')).toBeUndefined();
  });

  it('refuses everything without a history declaration', () => {
    const { history: _omitted, ...without } = manifest;
    expect(searchableSubjectValue(without, 'C-1')).toBeUndefined();
  });
});

const ok = (change: object) => validateDomainPackManifest({ ...manifest, ...change }).ok;

describe('manifest card and history declarations', () => {
  it('accepts the declarations', () => {
    expect(ok({})).toBe(true);
  });

  it('refuses to allow a personal fact', () => {
    expect(ok({ cardFacts: [{ key: 'contact.email', label: 'E', disclosure: 'allowed' }] })).toBe(false);
    expect(ok({ cardFacts: [{ key: 'contact.email', label: 'E', disclosure: 'masked' }] })).toBe(true);
    for (const key of [
      'home_phone',
      'homeAddress',
      'full_name',
      'surname',
      'firstname',
      'username',
      'mobile',
      'msisdn',
      'dob',
      'date_of_birth',
      'customerDateOfBirth',
      'emailaddress',
      'phones',
      'phonenumber',
      'customername',
      'homeaddress',
      'e_mail',
      'birthday',
      'birthdate',
      'nickname',
      'passport',
      'passportNumber',
      'iban',
      'customeriban',
      'address1',
      'zip',
      'zipCode',
      'postcode',
      'street',
      'city',
      'homeCity',
      'card_number',
      'cardNumber',
      'cvv',
      'ip',
      'client_ip',
      'clientIp',
      'tel',
      'tel2',
      'national_id',
      'tax_id',
      'gender',
      'pwd',
      'mail',
      'clientip',
      'ipv4',
      'latitude',
      'longitude',
      'geo_location',
      'sex',
    ]) {
      expect(ok({ cardFacts: [{ key, label: 'x', disclosure: 'allowed' }] })).toBe(false);
    }
  });

  it('still allows ordinary fact keys', () => {
    for (const key of ['membership_tier', 'member_since', 'loyalty_points', 'class_number', 'capacity', 'hotel_rating', 'essex_branch', 'geography_tier']) {
      expect(ok({ cardFacts: [{ key, label: 'x', disclosure: 'allowed' }] })).toBe(true);
    }
  });

  it('refuses history keyed by a sensitive or undeclared kind', () => {
    expect(ok({ history: { attribute: 'a', identifierKind: 'email' } })).toBe(false);
    expect(ok({ history: { attribute: 'a', identifierKind: 'nope' } })).toBe(false);
    expect(ok({ history: { attribute: 'a b', identifierKind: 'id' } })).toBe(false);
  });
});

describe('declared app services', () => {
  const app = { appId: 'shop', services: ['shop-web', 'shop-api'] };

  it('accepts plain names, one app each', () => {
    expect(ok({ appServices: [app] })).toBe(true);
    expect(declaredServices({ ...(manifest as DomainPackManifest), appServices: [app] }, 'shop')).toEqual(app.services);
    expect(declaredServices({ ...(manifest as DomainPackManifest), appServices: [app] }, 'other')).toEqual([]);
  });

  it.each([
    ['not a list', app],
    ['no services', [{ appId: 'shop', services: [] }]],
    ['no app', [{ services: ['shop-web'] }]],
    ['a masked name', [{ appId: 'shop', services: ['[masked]'] }]],
    ['a pattern', [{ appId: 'shop', services: ['shop-*'] }]],
    ['a name that is not text', [{ appId: 'shop', services: [null] }]],
    ['one name in two apps', [app, { appId: 'other', services: ['shop-api'] }]],
    ['one app twice', [app, { appId: 'shop', services: ['x'] }]],
    ['an unknown key', [{ ...app, extra: true }]],
  ])('rejects %s', (_name, appServices) => {
    expect(ok({ appServices })).toBe(false);
  });
});

describe('cleartext card values', () => {
  const tiers = ['gold', 'standard'];

  it.each([
    ['membership_tier', 'gold', tiers],
    ['member_since', '2024-03-01', undefined],
    ['created_at', '2024-03-01T10:00:00Z', undefined],
    ['loyalty_points', 1500, undefined],
    ['order_count', '4', undefined],
    ['newsletter', true, undefined],
    ['newsletter', 'false', undefined],
  ])('shows %s = %s', (key, value, values) => {
    expect(mayShowFactValue(key, value, true, values)).toBe(true);
  });

  it.each([
    ['born_on', '1987-03-01', undefined],
    ['joined', '2024-03-01', undefined],
    ['diagnosed_since', '2024-03-01', undefined],
    ['born_year', 1987, undefined],
    ['rating', 4, undefined],
    ['hiv_status', 1, undefined],
    ['glucose_level', 180, undefined],
    ['account_status', 'ada', undefined],
    ['health_status', 'diabetic', undefined],
    ['health_status', 'diabetic', tiers],
    ['username', 'alovelace', undefined],
    ['membership_tier', 'gold', undefined],
    ['membership_tier', 'Gold', tiers],
    ['favourite', 'gold', tiers],
  ])('does not show %s = %s', (key, value, values) => {
    expect(mayShowFactValue(key, value, true, values)).toBe(false);
  });

  it.each([
    ['not a list', 'gold'],
    ['empty', []],
    ['not text', [1]],
    ['a pattern', ['gold*']],
    ['an address', ['a@example.com']],
  ])('rejects values that are %s', (_name, values) => {
    expect(ok({ cardFacts: [{ key: 'tier', label: 'Tier', disclosure: 'allowed', values }] })).toBe(false);
  });

  it('accepts a list of plain words', () => {
    const fact = { key: 'tier', label: 'Tier', disclosure: 'allowed', values: ['gold', 'plus tier-2'] };
    expect(ok({ cardFacts: [fact] })).toBe(true);
  });

  it.each([
    ['contact', 'Ada Lovelace'],
    ['handle', 'ada'],
    ['login', 'alovelace'],
    ['login_type', 'alovelace'],
    ['favourite', 'Ada Lovelace'],
    ['membership_tier_owner', 'Ada'],
    ['membership_tier', { name: 'Ada' }],
  ])('does not show %s = %s', (key, value) => {
    expect(mayShowFactValue(key, value, true, ['ada', 'Ada', 'alovelace', 'Ada Lovelace'])).toBe(false);
  });

  it('does not show a safe key’s value that is not structural', () => {
    expect(mayShowFactValue('membership_tier', 'CUS-0001-x9911', false, ['CUS-0001-x9911'])).toBe(false);
  });

  it('can never allow contact, handle or login', () => {
    for (const key of ['contact', 'primaryContact', 'handle', 'user_login', 'login']) {
      expect(ok({ cardFacts: [{ key, label: 'x', disclosure: 'allowed' }] })).toBe(false);
    }
  });
});
