import { describe, expect, it } from 'vitest';
import type { CodeMap, EntryPoint, JourneyStepDefinition } from '@rewind/core-model';
import { detectStaleSteps } from '../stale.js';

const step: JourneyStepDefinition = {
  id: 'pay',
  label: 'Pay',
  entryKind: 'http_route',
  entry: 'POST /pay',
};

const ep = (label: string, symbol: string, file = 'app.ts') =>
  ({
    id: `${file}:${symbol}:${label}`,
    kind: 'http_route',
    label,
    symbol,
    file,
    line: 1,
    astHash: label,
  }) as EntryPoint;

const map = (...entryPoints: EntryPoint[]) =>
  ({ manifest: { appId: 'shop' }, entryPoints, nodes: [], boundaryEdges: [] }) as unknown as CodeMap;

const status = (head: CodeMap, older: CodeMap[]) => detectStaleSteps([step], [head], older)[0];

const before = map(ep('POST /pay', 'pay'));

describe('stale journey steps', () => {
  it('is current while the head commit has the entry point', () => {
    expect(status(before, [])).toEqual({ stepId: 'pay', status: 'current' });
  });

  it('reports a removed and a relabelled entry point', () => {
    expect(status(map(), [before])).toEqual({ stepId: 'pay', status: 'removed' });
    expect(status(map(ep('POST /checkout', 'pay')), [before])).toEqual({
      stepId: 'pay',
      status: 'renamed',
      renamedTo: 'POST /checkout',
    });
  });

  it("removal twin: with no earlier commit it is can't tell", () => {
    expect(status(map(), [])!.status).toBe('cant_tell');
  });

  it("corruption twin: an earlier commit with another entry point is can't tell", () => {
    expect(status(map(), [map(ep('POST /pays', 'pays'))])!.status).toBe('cant_tell');
    const otherApp = { ...before, manifest: { appId: 'other' } } as CodeMap;
    expect(status(map(), [otherApp])!.status).toBe('cant_tell');
  });

  const at = (appId: string, commitSha: string, ...eps: EntryPoint[]) =>
    ({ ...map(...eps), manifest: { appId, commitSha } }) as unknown as CodeMap;
  const statusOf = (heads: CodeMap[], appId?: string, older: CodeMap[] = []) =>
    detectStaleSteps([step], heads, older, appId)[0]!.status;

  it("looks only at the journey's app", () => {
    const other = at('other', 'a', ep('POST /pay', 'pay'));
    const shop = at('shop', 'b');
    expect(statusOf([other, shop], 'shop')).toBe('cant_tell');
    expect(statusOf([other, shop], 'shop', [at('other', 'z', ep('POST /pay', 'pay'))])).toBe('cant_tell');
    expect(statusOf([other, shop], 'shop', [before])).toBe('removed');
    expect(statusOf([other], 'shop')).toBe('cant_tell');
    // Without a named app, two loaded apps cannot be told apart.
    expect(statusOf([other, shop])).toBe('cant_tell');
  });

  it("is can't tell when several commits of the app are loaded", () => {
    const has = at('shop', 'a', ep('POST /pay', 'pay'));
    expect(statusOf([has], 'shop')).toBe('current');
    expect(statusOf([has, at('shop', 'b')], 'shop', [before])).toBe('cant_tell');
  });
});
