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
});
