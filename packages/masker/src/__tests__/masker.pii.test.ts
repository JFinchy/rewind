import { describe, expect, it } from 'vitest';
import type { MaskPolicy, MaskedField, ReplayPayloadMeta } from '@rewind/core-model';
import {
  DEFAULT_SAFE_ALLOWLIST,
  MaskerRefusalError,
  compareUtf16,
  createSessionMasker,
  type RawTraceInput,
} from '../index.js';

describe('SessionMasker PII scrubbing and HMAC fingerprinting', () => {
  it('applies default-deny masking to PII fields and omits raw PII from NormalizedTrace', () => {
    const masker = createSessionMasker();
    const piiSecrets = [
      'alice@example.org',
      'Alice Lovelace',
      'Bearer super-secret-jwt-token',
      'Customer complained about card decline',
      'Full audio transcript of call 9981',
      'hunter2-password!',
      'Secret span failure detail for alice@example.org',
      'User alice@example.org failed checkout step',
    ] as const;

    const rawTrace: RawTraceInput = {
      traceId: 'trace-pii-default-deny',
      commitSha: 'abcdef123456',
      payloadMeta: {
        revealed: false,
        readOnly: true,
        source: 'live_trace',
      },
      spans: [
        {
          spanId: 'span-1',
          traceId: 'trace-pii-default-deny',
          name: 'POST /checkout',
          startTimeUnixNano: '1000',
          endTimeUnixNano: '2000',
          statusCode: 'error',
          statusMessage: piiSecrets[6],
          attributes: {
            email: piiSecrets[0],
            'user.name': piiSecrets[1],
            authorization: piiSecrets[2],
            message: piiSecrets[3],
            transcript: piiSecrets[4],
            password: piiSecrets[5],
          },
        },
      ],
      logs: [
        {
          logId: 'log-1',
          traceId: 'trace-pii-default-deny',
          spanId: 'span-1',
          timestampUnixNano: '1500',
          severity: 'error',
          body: piiSecrets[7],
          attributes: {
            email: piiSecrets[0],
          },
        },
      ],
    };

    const normalized = masker.maskTrace(rawTrace);
    const spanAttrs = normalized.spans[0]?.attributes ?? [];
    expect(spanAttrs).toHaveLength(6);

    for (const field of spanAttrs) {
      expect(field.state).toBe('masked');
      expect(field.display).toBe('[masked]');
      expect(field.fingerprint).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
    }

    expect(normalized.spans[0]?.statusMessage).toBe('[masked]');
    expect(normalized.logs[0]?.body.state).toBe('masked');
    expect(normalized.logs[0]?.body.display).toBe('[masked]');
    expect(normalized.logs[0]?.body.fingerprint).toMatch(
      /^hmac-sha256:[0-9a-f]{64}$/,
    );

    const serialized = JSON.stringify(normalized);
    for (const secret of piiSecrets) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('retains allowlisted structural keys while masking sibling PII keys', () => {
    const masker = createSessionMasker();

    const log = masker.maskLog({
      logId: 'log-allow-1',
      traceId: 'trace-allow-1',
      spanId: 'span-allow-1',
      timestampUnixNano: '3000',
      severity: 'info',
      body: 'Raw body with private@example.org must be masked',
      attributes: {
        'http.method': 'POST',
        'http.route': '/api/orders',
        'flag.key': 'checkout_v2',
        'flag.value': true,
        'log.prefix': '[checkout.submit]',
        'http.status_code': 200,
        'user.email': 'private@example.org',
      },
    });

    const byKey = new Map(log.attributes.map((f) => [f.key, f]));

    expect(byKey.get('http.method')).toMatchObject({
      key: 'http.method',
      state: 'allowed',
      display: 'POST',
    });
    expect(byKey.get('http.route')).toMatchObject({
      key: 'http.route',
      state: 'allowed',
      display: '/api/orders',
    });
    expect(byKey.get('flag.key')).toMatchObject({
      key: 'flag.key',
      state: 'allowed',
      display: 'checkout_v2',
    });
    expect(byKey.get('flag.value')).toMatchObject({
      key: 'flag.value',
      state: 'allowed',
      display: 'true',
    });
    expect(byKey.get('log.prefix')).toMatchObject({
      key: 'log.prefix',
      state: 'allowed',
      display: '[checkout.submit]',
    });
    expect(byKey.get('http.status_code')).toMatchObject({
      key: 'http.status_code',
      state: 'allowed',
      display: '200',
    });

    expect(byKey.get('user.email')?.state).toBe('masked');
    expect(byKey.get('user.email')?.display).toBe('[masked]');
    expect(byKey.get('user.email')?.fingerprint).toBeDefined();

    expect(log.body.state).toBe('masked');
    expect(log.body.display).toBe('[masked]');
    expect(JSON.stringify(log)).not.toContain('private@example.org');
  });

  it('omits fingerprint and sets display to [pre-redacted] for pre-redacted strings', () => {
    const masker = createSessionMasker();
    const markers = ['[redacted]', '<14 chars>', '[masked]', '[PRE-REDACTED]'];

    for (const marker of markers) {
      const field = masker.maskField('user.email', marker);
      expect(field.state).toBe('masked');
      expect(field.display).toBe('[pre-redacted]');
      expect(field.fingerprint).toBeUndefined();
      expect('fingerprint' in field).toBe(false);
      expect(masker.fingerprintValue('user.email', marker)).toBeUndefined();
    }

    const absentField = masker.maskField('user.phone', '');
    expect(absentField).toEqual({
      key: 'user.phone',
      state: 'absent',
      display: '[absent]',
    });
  });

  it('downgrades previously allowed fields not in the new allowlist on re-import', () => {
    const exportMasker = createSessionMasker({
      extraAllowlist: ['custom.tenant_slug'],
    });
    const exportedAllowed = exportMasker.maskField(
      'custom.tenant_slug',
      'acme-corp',
    );
    expect(exportedAllowed.state).toBe('allowed');
    expect(exportedAllowed.display).toBe('acme-corp');

    const importMasker = createSessionMasker();
    const reimported = importMasker.maskField(
      'custom.tenant_slug',
      exportedAllowed,
    );
    expect(reimported.state).toBe('masked');
    expect(reimported.display).toBe('[masked]');
    expect(reimported.fingerprint).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
    expect(JSON.stringify(reimported)).not.toContain('acme-corp');

    const stillAllowed: MaskedField = exportMasker.maskField(
      'http.method',
      'GET',
    );
    const reimportedAllowed = importMasker.maskField(
      'http.method',
      stillAllowed,
    );
    expect(reimportedAllowed.state).toBe('allowed');
    expect(reimportedAllowed.display).toBe('GET');

    const refused: MaskedField = {
      key: 'ssn',
      state: 'redacted_refused',
      display: '[redacted_refused]',
    };
    expect(importMasker.maskField('ssn', refused)).toEqual({
      key: 'ssn',
      state: 'redacted_refused',
      display: '[redacted_refused]',
    });
  });

  it('refuses revealed: true payloads across live_trace, replay_capture, and sandbox_mock', () => {
    const masker = createSessionMasker();
    const sources: readonly ReplayPayloadMeta['source'][] = [
      'live_trace',
      'replay_capture',
      'sandbox_mock',
    ];

    for (const source of sources) {
      expect(() =>
        masker.maskTrace({
          traceId: `trace-revealed-${source}`,
          spans: [],
          logs: [],
          payloadMeta: {
            revealed: true,
            readOnly: true,
            source,
          },
        }),
      ).toThrowError(MaskerRefusalError);

      try {
        masker.maskTrace({
          traceId: `trace-revealed-code-${source}`,
          spans: [],
          logs: [],
          payloadMeta: {
            revealed: true,
            readOnly: source === 'sandbox_mock' ? false : true,
            source,
          },
        });
      } catch (err) {
        expect(err).toBeInstanceOf(MaskerRefusalError);
        expect((err as MaskerRefusalError).code).toBe(
          'REVEALED_PAYLOAD_REFUSED',
        );
      }
    }
  });

  it('refuses readOnly: false on live_trace and replay_capture while allowing sandbox_mock with revealed: false', () => {
    const masker = createSessionMasker();

    for (const source of ['live_trace', 'replay_capture'] as const) {
      let caught: unknown;
      try {
        masker.maskTrace({
          traceId: `trace-mut-${source}`,
          spans: [],
          logs: [],
          payloadMeta: {
            revealed: false,
            readOnly: false,
            source,
          },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MaskerRefusalError);
      expect((caught as MaskerRefusalError).code).toBe(
        'MUTATION_REPLAY_REFUSED',
      );
    }

    const sandboxTrace = masker.maskTrace({
      traceId: 'trace-sandbox-ok',
      spans: [],
      logs: [],
      payloadMeta: {
        revealed: false,
        readOnly: false,
        source: 'sandbox_mock',
      },
    });
    expect(sandboxTrace.payloadMeta).toEqual({
      revealed: false,
      readOnly: false,
      source: 'sandbox_mock',
    });
  });

  it('enforces session-scoped HMAC determinism, mutation sensitivity, unlinkability, and zero key exposure', () => {
    const maskerA = createSessionMasker();
    const maskerB = createSessionMasker();

    const fp1 = maskerA.maskField('user.email', 'bob@example.org').fingerprint;
    const fp2 = maskerA.maskField('user.email', 'bob@example.org').fingerprint;
    const fpMutated = maskerA.maskField(
      'user.email',
      'bob+1@example.org',
    ).fingerprint;
    const fpDifferentSession = maskerB.maskField(
      'user.email',
      'bob@example.org',
    ).fingerprint;

    expect(fp1).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
    expect(fp1).toBe(fp2);
    expect(fp1).not.toBe(fpMutated);
    expect(fp1).not.toBe(fpDifferentSession);

    expect(Object.keys(maskerA).sort(compareUtf16)).toEqual([
      'assertSafePayloadMeta',
      'fingerprintValue',
      'maskField',
      'maskLog',
      'maskRecord',
      'maskSpan',
      'maskTrace',
      'policy',
    ]);

    const serializedMasker = JSON.stringify(maskerA);
    expect(serializedMasker).not.toContain('sessionKey');
    expect(serializedMasker).toContain('"denyByDefault":true');
    expect(maskerA.policy.allowlist).toEqual(
      [...DEFAULT_SAFE_ALLOWLIST].sort(compareUtf16),
    );
  });

  it('refuses a MaskPolicy without denyByDefault: true', () => {
    const invalidPolicy = {
      allowlist: ['http.method'],
      denyByDefault: false,
    } as unknown as MaskPolicy;

    let caught: unknown;
    try {
      createSessionMasker({ policy: invalidPolicy });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(MaskerRefusalError);
    expect((caught as MaskerRefusalError).code).toBe(
      'DENY_BY_DEFAULT_REQUIRED',
    );
  });

  it('rejects extra keys on MaskedField-like objects, rejects raw hex fingerprints, and treats [redacted_refused] as pre-redacted', () => {
    const masker = createSessionMasker();

    // Extra keys must NOT pass isMaskedFieldLike (prevents smuggling/spoofing)
    const smuggled = {
      key: 'http.method',
      state: 'allowed',
      display: 'GET',
      extraSecret: 'alice@example.org',
    };
    const maskedSmuggled = masker.maskField('http.method', smuggled);
    expect(maskedSmuggled.state).toBe('masked');
    expect(maskedSmuggled.display).toBe('[masked]');
    expect(JSON.stringify(maskedSmuggled)).not.toContain('alice@example.org');

    // Raw 64-char hex fingerprint without hmac-sha256: prefix must be rejected
    const rawHexFpField = {
      key: 'email',
      state: 'masked',
      display: '[pre-redacted]',
      fingerprint: 'a'.repeat(64),
    };
    const remasked = masker.maskField('email', rawHexFpField);
    expect(remasked.fingerprint).toBeUndefined();

    // Valid hmac-sha256:64-hex fingerprint is preserved
    const validFp = `hmac-sha256:${'b'.repeat(64)}`;
    const preserved = masker.maskField('email', {
      key: 'email',
      state: 'masked',
      display: '[pre-redacted]',
      fingerprint: validFp,
    });
    expect(preserved.fingerprint).toBe(validFp);

    // [redacted_refused] string literal is treated as pre-redacted
    const refusedStr = masker.maskField('ssn', '[redacted_refused]');
    expect(refusedStr).toEqual({
      key: 'ssn',
      state: 'masked',
      display: '[pre-redacted]',
    });
    expect(masker.fingerprintValue('ssn', '[redacted_refused]')).toBeUndefined();
  });

  it('deterministically fingerprints DAGs, cycles, and exotic JS types without false [Circular]', () => {
    const masker = createSessionMasker();

    // Shared DAG reference should NOT collapse to [Circular]
    const sharedA = { id: 1n };
    const sharedB = { id: 2n };
    const dag1 = { first: sharedA, second: sharedA };
    const dag2 = { first: sharedA, second: sharedB };
    const fpDag1 = masker.fingerprintValue('payload', dag1);
    const fpDag2 = masker.fingerprintValue('payload', dag2);
    expect(fpDag1).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
    expect(fpDag1).not.toBe(fpDag2);

    // Key ordering determinism inside exotic fallback objects
    const orderedA = { z: 1n, a: new Date('2026-01-01T00:00:00.000Z') };
    const orderedB = { a: new Date('2026-01-01T00:00:00.000Z'), z: 1n };
    expect(masker.fingerprintValue('k', orderedA)).toBe(
      masker.fingerprintValue('k', orderedB),
    );

    // True cycle is handled safely without throwing
    const cyclic: Record<string, unknown> = { label: 'node' };
    cyclic['self'] = cyclic;
    expect(masker.fingerprintValue('k', cyclic)).toMatch(
      /^hmac-sha256:[0-9a-f]{64}$/,
    );

    // Distinct tagged encodings for Date/Error/Map/Set/RegExp/bigint/non-finite numbers
    const fpBigInt = masker.fingerprintValue('k', { v: 42n });
    const fpNum = masker.fingerprintValue('k', { v: 42 });
    const fpStr = masker.fingerprintValue('k', { v: '42' });
    const fpDate = masker.fingerprintValue('k', new Date(0));
    const fpDateStr = masker.fingerprintValue('k', '1970-01-01T00:00:00.000Z');
    const fpErr = masker.fingerprintValue('k', new Error('boom'));
    const fpObj = masker.fingerprintValue('k', { name: 'Error', message: 'boom' });
    const fpNaN = masker.fingerprintValue('k', { v: Number.NaN });
    const fpNaNStr = masker.fingerprintValue('k', { v: 'NaN' });
    const fpInf = masker.fingerprintValue('k', { v: Number.POSITIVE_INFINITY });
    const fpSet = masker.fingerprintValue('k', new Set(['b', 'a']));
    const fpSetReordered = masker.fingerprintValue('k', new Set(['a', 'b']));
    const fpMap = masker.fingerprintValue('k', new Map([['b', 2], ['a', 1]]));
    const fpMapReordered = masker.fingerprintValue('k', new Map([['a', 1], ['b', 2]]));
    const fpRegex = masker.fingerprintValue('k', /abc/gi);

    expect(new Set([fpBigInt, fpNum, fpStr]).size).toBe(3);
    expect(fpDate).not.toBe(fpDateStr);
    expect(fpErr).not.toBe(fpObj);
    expect(new Set([fpNaN, fpNaNStr, fpInf]).size).toBe(3);
    expect(fpSet).toBe(fpSetReordered);
    expect(fpMap).toBe(fpMapReordered);
    expect(fpRegex).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
  });

  it('caps recursion depth on deeply nested objects/arrays without hitting stack overflow', () => {
    const masker = createSessionMasker();

    let deepObj: Record<string, unknown> = { leaf: 'secret@example.com' };
    for (let i = 0; i < 15000; i += 1) {
      deepObj = { next: deepObj };
    }
    const maskedObj = masker.maskField('deep.obj', deepObj);
    expect(maskedObj.state).toBe('masked');
    expect(maskedObj.display).toBe('[masked]');
    expect(maskedObj.fingerprint).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);

    let deepArr: unknown[] = ['secret-item'];
    for (let i = 0; i < 15000; i += 1) {
      deepArr = [deepArr];
    }
    const maskedArr = masker.maskField('deep.arr', deepArr);
    expect(maskedArr.state).toBe('masked');
    expect(maskedArr.display).toBe('[masked]');
    expect(maskedArr.fingerprint).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
  });
});
