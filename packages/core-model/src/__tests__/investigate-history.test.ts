import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION,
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

describe('manifest card and history declarations', () => {
  const ok = (change: object) => validateDomainPackManifest({ ...manifest, ...change }).ok;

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
