import { describe, expect, it } from 'vitest';
import { createSessionMasker } from '../index.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const masker = createSessionMasker();

describe('a full commit hash is kept readable', () => {
  it.each(['commit.sha', 'vcs.commit.sha'])('keeps %s, also when masked again', (key) => {
    const first = masker.maskField(key, SHA);
    expect(first).toMatchObject({ state: 'allowed', display: SHA });
    expect(masker.maskField(key, first)).toMatchObject({ state: 'allowed', display: SHA });
  });

  it.each([
    ['commit.sha', 0],
    ['commit.sha', false],
    ['commit.sha', 'ada@example.com'],
    ['commit.sha', '4111111111111111'],
    ['commit.sha', SHA.slice(0, 12)],
    ['commit.sha', `${SHA} ada`],
    ['session.id', SHA],
  ])('does not show %s = %s', (key, value) => {
    expect(masker.maskField(key, value).state).toBe('masked');
  });
});
