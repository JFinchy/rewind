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
});
