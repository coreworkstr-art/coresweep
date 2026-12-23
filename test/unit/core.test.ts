import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { elementId, groupKey, routeKey, stableName } from '../../src/core/identity.js';
import { atLeast, canonical, chainOf, completenessOf, countStatuses, Ledger, SAMPLED, verdictOf } from '../../src/core/ledger.js';
import { redact, redactDeep } from '../../src/core/redact.js';
import { configSchema, type ElementRecord, type Finding, type ScenarioResult, SEVERITIES } from '../../src/core/schema.js';

const el = (over: Partial<ElementRecord> = {}): ElementRecord => ({
  id: 'e1',
  platform: 'web',
  screen: '/',
  role: 'button',
  name: 'Go',
  locators: ['id=x'],
  frame: '',
  context: '',
  group: 'g',
  disabled: false,
  ...over,
});
const finding = (over: Partial<Finding> = {}): Omit<Finding, 'id' | 'occurrences'> => ({
  rule: 'r',
  severity: 'high',
  title: 't',
  detail: 'd',
  screen: '/',
  steps: [],
  evidence: [],
  ...over,
});

describe('identity', () => {
  it.each([
    ['http://a/orders/17', '/orders/:id'],
    ['http://a/orders/17/', '/orders/:id'],
    ['http://a/', '/'],
    ['http://a/u/3f2504e0-4f89-11d3-9a0c-0305e82c3301/edit', '/u/:id/edit'],
    ['http://a/s?b=1&a=2&b=3', '/s?a&b'],
    ['http://a/#/orders/9?x=1', '/#/orders/:id'],
    ['http://a/docs#install', '/docs'],
    ['http://a/v2/api', '/v2/api'],
  ])('routeKey(%s) = %s', (url, key) => expect(routeKey(url)).toBe(key));

  it('is insensitive to record ids and query values', () => {
    fc.assert(
      fc.property(fc.nat(), fc.nat(), fc.string(), (a, b, q) => {
        const url = (n: number, v: string) => `http://h/items/${n}?q=${encodeURIComponent(v)}`;
        expect(routeKey(url(a, q))).toBe(routeKey(url(b, 'z')));
      }),
    );
  });

  it('ignores counters and whitespace in labels', () => {
    expect(stableName('  Inbox\n (3) ')).toBe('Inbox (#)');
    expect(stableName('Inbox (12)')).toBe(stableName('Inbox (7)'));
  });

  const base = { platform: 'web', screen: '/', frame: '', role: 'button', name: 'Save', landmark: 'form' };
  it('separates different controls and joins relabelled hooked ones', () => {
    expect(groupKey(base)).not.toBe(groupKey({ ...base, role: 'link' }));
    expect(groupKey(base)).not.toBe(groupKey({ ...base, landmark: 'nav' }));
    expect(groupKey(base)).not.toBe(groupKey({ ...base, frame: 'f' }));
    expect(groupKey({ ...base, hook: 'h' })).toBe(groupKey({ ...base, hook: 'h', name: 'Store', landmark: 'nav' }));
    expect(groupKey({ ...base, name: 'h' })).not.toBe(groupKey({ ...base, hook: 'h' }));
    expect(elementId('g', 0)).not.toBe(elementId('g', 1));
    expect(elementId('g', 0)).toMatch(/^[0-9a-f]{12}$/);
    expect(groupKey(base)).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('ledger', () => {
  it('registers an element once', () => {
    const l = new Ledger();
    expect(l.add(el())).toBe(true);
    expect(l.add(el({ name: 'Other' }))).toBe(false);
    expect(l.entries()).toHaveLength(1);
    expect(l.pending()).toHaveLength(1);
    expect(l.get('e1')).toMatchObject({ status: 'pending', reason: '', path: [], findings: [], effects: [] });
  });

  it.each(['blocked', 'unreachable', 'skipped'] as const)('refuses %s without a reason', (s) => {
    const l = new Ledger();
    l.add(el());
    expect(() => l.close('e1', s)).toThrow('needs a reason');
    expect(() => l.close('e1', s, '  ')).toThrow('needs a reason');
    l.close('e1', s, 'why', { risk: 'delete', effects: ['x'] });
    expect(l.get('e1')).toMatchObject({ status: s, reason: 'why', risk: 'delete', effects: ['x'] });
  });

  it('closes once, and only a scenario may upgrade the result', () => {
    const l = new Ledger();
    expect(() => l.close('nope', 'failed')).toThrow('Unknown element');
    l.add(el());
    l.close('e1', 'exercised');
    expect(() => l.close('e1', 'failed')).toThrow('already exercised');
    l.close('e1', 'verified');
    expect(l.get('e1')?.status).toBe('verified');
    expect(() => l.close('e1', 'verified')).toThrow('already verified');
    l.add(el({ id: 'e2' }));
    l.close('e2', 'failed');
    expect(() => l.close('e2', 'verified')).toThrow('already failed');
  });

  it('merges repeated findings and sorts by severity', () => {
    const l = new Ledger();
    l.add(el());
    const low = l.report(finding({ severity: 'low', title: 'low' }));
    const a = l.report(finding({ elementId: 'e1' }));
    const b = l.report(finding({ elementId: 'e1', detail: 'again' }));
    expect(b.id).toBe(a.id);
    expect(a.occurrences).toBe(2);
    expect(l.get('e1')?.findings).toEqual([a.id]);
    expect(l.findings().map((f) => f.id)).toEqual([a.id, low.id]);
    expect(a.id).toMatch(/^[0-9a-f]{12}$/);
  });

  const entries = (...s: [string, string?][]) => {
    const l = new Ledger();
    s.forEach(([status, reason], i) => {
      l.add(el({ id: `e${i}` }));
      if (status !== 'pending') l.close(`e${i}`, status as 'failed', reason);
    });
    return l.entries();
  };

  it('grades completeness', () => {
    expect(completenessOf([])).toBe('incomplete');
    expect(completenessOf(entries(['exercised'], ['blocked', 'r']))).toBe('complete');
    expect(completenessOf(entries(['exercised'], ['skipped', `${SAMPLED} x`]))).toBe('sampled');
    expect(completenessOf(entries(['skipped', `${SAMPLED} x`], ['skipped', 'budget']))).toBe('incomplete');
    expect(completenessOf(entries(['exercised'], ['pending']))).toBe('incomplete');
  });

  it('never passes a run with an open entry', () => {
    const statuses = ['verified', 'exercised', 'blocked', 'unreachable', 'skipped'] as const;
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...statuses), { maxLength: 8 }), (list) => {
        const open = entries(...list.map((s) => [s, 'r'] as [string, string]), ['pending']);
        expect(verdictOf(open, [], [], 'high')).toBe('incomplete');
      }),
    );
  });

  it('derives the verdict from severity threshold and scenarios', () => {
    const done = entries(['exercised']);
    const f = (severity: Finding['severity']): Finding => ({ ...finding({ severity }), id: 'f', occurrences: 1 });
    const s = (status: ScenarioResult['status']): ScenarioResult => ({
      name: 's',
      file: 'f',
      status,
      durationMs: 1,
      healed: [],
      evidence: [],
    });
    expect(verdictOf(done, [], [], 'high')).toBe('pass');
    expect(verdictOf(done, [f('medium')], [s('passed')], 'high')).toBe('pass');
    expect(verdictOf(done, [f('high')], [], 'high')).toBe('fail');
    expect(verdictOf(done, [f('medium')], [], 'medium')).toBe('fail');
    expect(verdictOf(done, [], [s('passed'), s('failed')], 'high')).toBe('fail');
    for (const [i, a] of SEVERITIES.entries()) for (const [j, b] of SEVERITIES.entries()) expect(atLeast(a, b)).toBe(i <= j);
  });

  it('counts every status', () => {
    expect(countStatuses(entries(['exercised'], ['exercised'], ['failed'], ['pending']))).toEqual({
      pending: 1,
      verified: 0,
      exercised: 2,
      failed: 1,
      blocked: 0,
      unreachable: 0,
      skipped: 0,
    });
  });

  it('detects any edit through the hash chain', () => {
    const f1: Finding = { ...finding(), id: 'f1', occurrences: 1 };
    const f2: Finding = { ...finding(), id: 'f2', occurrences: 1 };
    const base = {
      target: 't',
      startedAt: 's',
      verdict: 'pass' as const,
      entries: entries(['exercised'], ['failed']),
      findings: [f1, f2],
      scenarios: [],
    };
    const head = chainOf(base);
    expect(chainOf(JSON.parse(JSON.stringify(base)))).toBe(head);
    const edits = [
      { ...base, verdict: 'fail' as const },
      { ...base, target: 'u' },
      { ...base, startedAt: 'u' },
      { ...base, entries: base.entries.slice(1) },
      { ...base, entries: [...base.entries].reverse() },
      { ...base, findings: [f2, f1] },
      { ...base, findings: [f1] },
      { ...base, findings: [f1, { ...f2, severity: 'low' as const }] },
    ];
    expect(new Set([head, ...edits.map(chainOf)]).size).toBe(edits.length + 1);
  });

  it('canonicalises key order but not values', () => {
    expect(canonical({ b: 1, a: [null, undefined, 'x'], c: undefined })).toBe('{"a":[null,null,"x"],"b":1}');
    fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (o) => {
        const reversed = Object.fromEntries(Object.entries(o).reverse());
        expect(canonical(reversed)).toBe(canonical(o));
      }),
    );
  });
});

describe('redaction', () => {
  // Assembled at runtime so that secret scanners do not flag this file.
  const j = (...p: string[]) => p.join('');
  const secrets = [
    j('ghp', '_', 'a'.repeat(36)),
    j('github', '_pat_', 'B1'.repeat(15)),
    j('npm', '_', 'c'.repeat(36)),
    j('sk', '_live_', 'd'.repeat(24)),
    j('xoxb', '-', '1234567890-abcdef'),
    j('AK', 'IA', 'ABCDEFGHIJKLMNOP'),
    j('AIz', 'a', 'e'.repeat(35)),
    j('ey', 'JhbGciOi', '.', 'eyJzdWIi', '.', 'c2lnbmF0'),
  ];
  it.each(secrets)('removes %s wherever it appears', (s) => {
    for (const t of [s, `x ${s} y`, `"${s}"`, `https://h/?q=${s}`]) expect(redact(t)).not.toContain(s);
  });

  it.each([
    ['password=hunter22', 'password=[redacted]'],
    ['{"password":"hunter22"}', '{"password":"[redacted]"}'],
    ['Authorization: Bearer abcdefgh1234', 'Authorization: [redacted]'],
    ['https://user:pw123@host/x', 'https://user:[redacted]@host/x'],
    ['card 4111 1111 1111 1111 ok', 'card [card] ok'],
    ['card 4242-4242-4242-4242', 'card [card]'],
    ['order 4111 1111 1111 1112', 'order 4111 1111 1111 1112'],
    ['mail jane.doe@corp.co.uk now', 'mail [email] now'],
    ['mail test@example.com', 'mail test@example.com'],
    ['the passenger list', 'the passenger list'],
    ['nothing here', 'nothing here'],
  ])('redact(%j)', (input, want) => {
    const out = redact(input);
    if (input.startsWith('Authorization')) expect(out).not.toContain('abcdefgh1234');
    else expect(out).toBe(want);
  });

  it('removes a private key even when the end marker was cut off', () => {
    const key = j('-----BEGIN RSA PRIV', 'ATE KEY-----\nMIIabc\n');
    expect(redact(`a ${key}`)).toBe('a [redacted]');
    expect(redact(`${key}-----END RSA PRIV${'ATE KEY-----'} z`)).toBe('[redacted] z');
  });

  it('removes known values, also URL-encoded, whatever surrounds them', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z0-9 !@#$%&*]{8,20}$/), fc.lorem(), (secret, noise) => {
        fc.pre(!noise.includes(secret));
        expect(redact(`${noise}${secret}${noise}`, [secret])).not.toContain(secret);
        expect(redact(`?q=${encodeURIComponent(secret)}`, [secret])).not.toContain(encodeURIComponent(secret));
      }),
    );
    expect(redact('abcdef', ['abcd', 'abcdef'])).toBe('[redacted]');
    expect(redact('abc', ['abc'])).toBe('abc');
  });

  it('walks nested values and keeps other types', () => {
    expect(redactDeep({ a: ['token=abc123', 4, null], b: { c: true } })).toEqual({ a: ['token=[redacted]', 4, null], b: { c: true } });
  });

  it('is stable when applied twice', () => {
    fc.assert(
      fc.property(fc.string(), (s) => {
        expect(redact(redact(s))).toBe(redact(s));
      }),
    );
  });
});

describe('config', () => {
  it('fills safe defaults', () => {
    const c = configSchema.parse({});
    expect(c.policy).toEqual({ mode: 'safe', allow: [], allowOrigins: [], thirdParty: 'read', dangerWords: [] });
    expect(c.failOn).toBe('high');
    expect(c.browser).toBe('chromium');
  });
  it.each([
    [{ polcy: {} }],
    [{ policy: { mode: 'off' } }],
    [{ policy: { alow: [] } }],
    [{ url: 'file:///etc/passwd' }],
    [{ url: 'javascript:alert(1)' }],
    [{ routes: ['http://evil'] }],
    [{ workers: 0 }],
    [{ mobile: { platform: 'android', app: 'a.apk', server: 'http://10.0.0.5:4723' } }],
  ])('rejects %j', (bad) => expect(configSchema.safeParse(bad).success).toBe(false));
});
