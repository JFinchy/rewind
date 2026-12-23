import { describe, expect, it } from 'vitest';
import { domainPack } from '../../../../adapters/domain/example-bookshop/src/index.js';
import { createCardBuilder } from '../subjects.js';

const subject = { subjectType: 'customer', ref: `hmac-sha256:${'0'.repeat(64)}` };

async function card(key: string, value: unknown) {
  const build = createCardBuilder({
    manifest: {
      ...domainPack.manifest,
      cardFacts: [{ key, label: 'Fact', disclosure: 'allowed' }],
    },
    subjectAdapter: {
      ...domainPack.subjectAdapter,
      fetchCard: async () => ({ status: 'found', facts: { [key]: value } }),
    },
  });
  return (await build({ subject, nativeId: 'CUS-0001' })).facts[0]!.field;
}

describe('card values are cleartext only when safe to show', () => {
  it.each([
    ['primary_buyer', 'Ada Lovelace'],
    ['favourite', 'Ada'],
    ['nominee', 'Lovelace'],
    ['born_on', '1987-03-01'],
    ['account_status', 'ada lovelace'],
    ['health_status', 'diabetic'],
    ['username', 'alovelace'],
    ['membership_tier', 'ada.reader@example.com'],
    ['membership_tier', { holder: 'Ada' }],
    ['membership_tier', ['Ada']],
  ])('masks %s', async (key, value) => {
    const field = await card(key, value);
    expect(field.state).toBe('masked');
    expect(JSON.stringify(field)).not.toMatch(/ada|lovelace|diabetic|1987/i);
  });

  it('keeps the example pack’s cards readable', async () => {
    const facts = (await createCardBuilder(domainPack)({ subject, nativeId: 'CUS-0002' })).facts;
    expect(Object.fromEntries(facts.map((f) => [f.field.key, f.field.display]))).toMatchObject({
      membership_tier: 'standard',
      member_since: '2025-07-15',
      loyalty_points: '40',
    });
  });
});
