import { createServer, request } from 'node:http';
import { type AddressInfo, connect, createServer as createTcp } from 'node:net';
import { describe, expect, it } from 'vitest';
import { elementId, groupKey, squash } from '../../src/core/identity.js';
import { checkTarget, decide, judgeRequest, riskOfText } from '../../src/core/policy.js';
import { redact } from '../../src/core/redact.js';
import { type PolicyConfig, policySchema } from '../../src/core/schema.js';
import { parseAuthority, permitted, startProxy } from '../../src/sandbox/proxy.js';
import { type Fingerprint, heal, similarity } from '../../src/scenario/heal.js';

const policy = (over: Partial<PolicyConfig> = {}): PolicyConfig => policySchema.parse(over);
const control = (name: string, over: Partial<Parameters<typeof decide>[0]> = {}) => ({
  role: 'button',
  name,
  context: '',
  locators: [],
  ...over,
});
const listen = (s: { listen: (p: number, h: string, cb: () => void) => unknown; address: () => unknown }) =>
  new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));

describe('decisions explain themselves', () => {
  it.each([
    [control('Mail us', { href: ' mailto:a@b.c' }), 'block', 'external', 'opens another application'],
    [control('Install', { href: 'itms-apps://x' }), 'block', 'external', 'opens another application'],
    [control('Call', { href: 'TEL:1' }), 'block', 'external', 'opens another application'],
    [control('Docs', { href: '/mailto:x' }), 'act', undefined, 'navigation'],
    [control('Docs', { href: ' /pay' }), 'act', undefined, 'navigation'],
    [control('Pay', { href: ' #' }), 'block', 'payment', 'label "Pay" suggests: payment'],
    [control('Pay', { href: '/a#b' }), 'guarded', 'payment', 'link label suggests: payment'],
    [control('Save'), 'act', undefined, 'ordinary form control'],
    [control('Yes'), 'guarded', 'unknown', 'label does not say what the control does'],
    [control('Chart'), 'act', undefined, 'no risk indicators'],
    [control('Thing', { locators: ['id=com.app:id/delete_btn'] }), 'block', 'delete', 'identifier suggests: delete'],
    [control('Thing', { locators: ['css=[data-qa="wipe"]'] }), 'block', 'delete', 'identifier suggests: delete'],
    [control('Thing', { locators: ['css=div > css=#delete'] }), 'act', undefined, 'no risk indicators'],
    [control('Thing', { locators: ['css=#a > .delete'] }), 'act', undefined, 'no risk indicators'],
  ])('%j', (c, verdict, risk, reason) => {
    const d = decide(c, policy());
    expect(d.verdict).toBe(verdict);
    expect(d.risk).toBe(risk);
    expect(d.reason).toContain(reason);
  });

  it.each(['textbox', 'searchbox', 'combobox', 'listbox', 'slider', 'spinbutton', 'file'])(
    'a %s may always be filled, but not clicked',
    (role) => {
      expect(decide(control('Delete reason', { role, inputType: 'text' }), policy())).toEqual({ verdict: 'act', reason: 'input control' });
      expect(decide(control('Delete reason', { role }), policy())).toMatchObject({ verdict: 'guarded', risk: 'delete' });
    },
  );
  it.each(['checkbox', 'radio', 'switch'])('a risky %s keeps the guard up', (role) => {
    expect(decide(control('Delete backups', { role }), policy())).toMatchObject({ verdict: 'guarded', risk: 'delete' });
    expect(decide(control('Compact', { role }), policy()).verdict).toBe('act');
  });
  it.each([
    ['Do not show', undefined],
    ['Re-submit payment', 'payment'],
    ['log   me   out', 'session'],
    ['log - out', 'session'],
    ['oturum kapat', 'session'],
    ['place order', 'payment'],
    ['user__delete', 'delete'],
    ['Großer Reset', 'delete'],
    ['Schließen', undefined],
    ['betalen', 'payment'],
    ['支付', 'payment'],
    ['发布', 'send'],
    ['verstuur', 'send'],
    ['şifre değiştir', 'account'],
    ['Passwort ändern', 'account'],
    ['signoff', 'session'],
    ['', undefined],
  ])('risk of "%s" is %s', (text, risk) => expect(riskOfText(text)).toBe(risk));
  it('treats danger words as text, not as patterns', () => {
    expect(riskOfText('run a.b', ['a.b'])).toBe('delete');
    expect(riskOfText('run axb', ['a.b'])).toBeUndefined();
  });
});

describe('request decisions', () => {
  const O = 'http://localhost:3000';
  const judge = (method: string, url: string, over: Partial<PolicyConfig> = {}, body?: string, guarded = false) =>
    judgeRequest({ method, url, body }, O, policy(over), guarded);
  it('does not open every origin when one is allowed', () => {
    expect(judge('POST', 'http://b.test/x', { allowOrigins: ['http://a.test'] })).toMatchObject({ ok: false, risk: 'external' });
  });
  it('treats sockets like their http origin', () => {
    expect(judge('GET', 'ws://localhost:3000/x', { thirdParty: 'block' }).ok).toBe(true);
    expect(judge('GET', 'wss://localhost:3000/x', { thirdParty: 'block' })).toMatchObject({ ok: false, reason: 'third-party origin' });
    expect(judge('GET', 'about:blank').ok).toBe(true);
  });
  it('allows harmless methods on other origins only', () => {
    for (const m of ['GET', 'HEAD', 'OPTIONS']) expect(judge(m, 'http://b.test/x').ok).toBe(true);
    expect(judge('PUT', 'http://b.test/x')).toMatchObject({ reason: 'state change on a third-party origin' });
  });
  it('is not fooled by bodies that merely mention a query', () => {
    for (const body of ['{"query":5}', '{"text":"query { a }"}', '{"query":"delete query { a }"}', 'null', '[null]', 'query { a }']) {
      expect(judge('POST', `${O}/graphql`, {}, body, true), body).toMatchObject({ ok: false, risk: 'unknown' });
    }
  });
  it('separates operations from arguments and results', () => {
    const run = (query: string) => judge('POST', `${O}/graphql`, {}, JSON.stringify({ query })).ok;
    expect(run('mutation { save(remove: false, nested: { delete: 1 }) { id removed } }')).toBe(true);
    expect(run('mutation { ok(a: 1) purge }')).toBe(false);
    expect(run('mutation { ok { id } } fragment delete on X { id }')).toBe(true);
    expect(run('mutation { ok   :   purge }')).toBe(false);
  });
  it('refuses unusual targets with a reason', () => {
    expect(checkTarget('nope', [])).toEqual({ ok: false, host: '', reason: 'not a valid URL' });
    expect(checkTarget('http://user@localhost', [])).toMatchObject({ reason: 'credentials in the URL are not accepted' });
    expect(checkTarget('http://:pw@localhost', []).ok).toBe(false);
    expect(checkTarget('ftp://localhost', [])).toMatchObject({ reason: 'only http and https are supported' });
    expect(checkTarget('http://x.test', [])).toMatchObject({
      host: 'x.test',
      reason: expect.stringContaining('coresweep authorize x.test'),
    });
  });
});

describe('redaction limits', () => {
  // Built from parts so that secret scanners do not flag this file.
  const j = (...p: string[]) => p.join('');
  it.each([
    [j('gh', 'p_', 'a'.repeat(20))],
    [j('github_', 'pat_', 'a'.repeat(20))],
    [j('gl', 'pat-', 'a'.repeat(20))],
    [j('np', 'm_', 'a'.repeat(20))],
    [j('sk', '-ant-', 'a'.repeat(10))],
    [j('sk', '_live_', 'a'.repeat(10))],
    [j('xo', 'xb-', 'a'.repeat(10))],
    [j('AI', 'za', 'a'.repeat(30))],
    [j('AK', 'IA', 'A'.repeat(16))],
    [j('ey', 'JhbGci', '.eyJzdWIi', '.c2ln')],
  ])('hides %s completely', (secret) => expect(redact(`a ${secret} b`)).toBe('a [redacted] b'));
  it.each(['ghp_short', 'sk-live-abc', 'xoxb-1', 'AIzaShort', 'Basic idea', 'the pin number', 'tokens: many'])('leaves "%s" alone', (t) =>
    expect(redact(t)).toBe(t),
  );
  it.each([
    ['password=hunter2', 'password=[redacted]'],
    ['passwd: hunter2', 'passwd: [redacted]'],
    ['pass = hunter2', 'pass = [redacted]'],
    ['"apiKey": "abc"', '"apiKey": "[redacted]"'],
    ["'api_key':'abc'", "'api_key':'[redacted]'"],
    ['access-key=abc&x=1', 'access-key=[redacted]&x=1'],
    ['session_id=abc; a=1', 'session_id=[redacted]; a=1'],
    ['authorization: abc', 'authorization: [redacted]'],
    ['auth=abc', 'auth=[redacted]'],
    ['Bearer   abcdefgh', 'Bearer [redacted]'],
    ['http://u:pw@h/x', 'http://u:[redacted]@h/x'],
    ['a.b@corp.co.uk', '[email]'],
    ['a@example.com', 'a@example.com'],
  ])('%s becomes %s', (a, b) => expect(redact(a)).toBe(b));
  it('checks card numbers', () => {
    expect(redact('4242 4242 4242 4242')).toBe('[card]');
    expect(redact('5555-5555-5555-4444')).toBe('[card]');
    expect(redact('378282246310005')).toBe('[card]');
    expect(redact('4242 4242 4242 4241')).toBe('4242 4242 4242 4241');
    expect(redact('1234567890123')).toBe('1234567890123');
  });
  it('hides known values from four characters on, encoded ones too', () => {
    expect(redact('x abcd y', ['abcd'])).toBe('x [redacted] y');
    expect(redact('x abc y', ['abc'])).toBe('x abc y');
    expect(redact('a%20b%26 a b&', ['a b&'])).toBe('[redacted] [redacted]');
  });
});

describe('fingerprint similarity', () => {
  const print = (o: Partial<Fingerprint> = {}): Fingerprint => ({
    role: 'button',
    name: 'Save changes',
    hook: '',
    landmark: 'main',
    context: 'profile',
    path: 'form>button',
    ...o,
  });
  const score = (o: Partial<Fingerprint>, base: Partial<Fingerprint> = {}) => similarity(print(base), print(o));
  it.each<[string, Partial<Fingerprint>, number]>([
    ['an identical control', {}, 1],
    ['a button that became a link', { role: 'link' }, 0.9],
    ['another kind of control', { role: 'checkbox' }, 0],
    ['half of the words', { name: 'Save' }, 0.8],
    ['other case and punctuation', { name: 'SAVE, changes!' }, 1],
    ['another name', { name: 'Close' }, 0.6],
    ['another landmark', { landmark: 'nav' }, 0.85],
    ['other surroundings', { context: 'billing' }, 0.85],
    ['another position', { path: 'a' }, 0.85],
    ['no label', { name: '' }, 0.6],
  ])('%s', (_, o, want) => expect(score(o)).toBeCloseTo(want, 5));
  it('trusts an identifier most', () => {
    const far = { name: 'X', landmark: 'nav', context: 'y', path: 'z' };
    expect(score({ ...far, hook: 'save' }, { hook: 'save' })).toBeCloseTo(0.6, 5);
    expect(score({ ...far, hook: 'other' }, { hook: 'save' })).toBeCloseTo(0.15, 5);
    expect(similarity(print({ role: 'link' }), print({ role: 'tab' }))).toBe(0);
  });
  it('needs a clear winner, whatever the order', () => {
    const best = { print: print() };
    const other = { print: print({ name: 'Close', path: 'a' }) };
    expect(heal(print(), [other, best])?.match).toBe(best);
    expect(heal(print(), [best, other])).toMatchObject({ match: best, score: 1 });
    expect(heal(print(), [best, { print: print({ role: 'link' }) }])).toBeUndefined();
  });
});

describe('identity', () => {
  const parts = { platform: 'web' as const, screen: '/', frame: '', role: 'button', name: 'Edit 4', hook: undefined, landmark: 'main' };
  it('groups look-alikes and keeps different controls apart', () => {
    expect(groupKey(parts)).toBe(groupKey({ ...parts, name: 'Edit 17' }));
    expect(groupKey(parts)).not.toBe(groupKey({ ...parts, name: 'Remove 4' }));
    expect(groupKey({ ...parts, hook: 'a' })).not.toBe(groupKey({ ...parts, hook: 'b' }));
    expect(elementId('g', 0)).not.toBe(elementId('g', 1));
  });
  it('shortens long text', () => expect(squash(`  a \n ${'b'.repeat(500)}`, 10)).toBe('a bbbbbbbb'));
});

describe('egress proxy', () => {
  const allowed = new Set(['a.test']);
  it.each([
    ['a.test:1', 1],
    ['a.test:65535', 65535],
    ['a.test', 443],
    ['A.TEST:80', 80],
  ])('parses %s', (t, port) => expect(parseAuthority(t, 443)).toEqual({ host: 'a.test', port }));
  it.each(['a.test:0', 'a.test:65536', 'a.test:x', '/a.test:80', 'a.test/:80', 'a b:80', ':80'])('refuses %s', (t) =>
    expect(parseAuthority(t, 443)).toBeUndefined(),
  );
  it('needs host and port to match', () => {
    expect(permitted({ host: 'a.test', port: 443 }, allowed)).toBe(true);
    expect(permitted({ host: 'a.test', port: 8080 }, allowed)).toBe(false);
    expect(permitted({ host: 'b.test', port: 443 }, allowed)).toBe(false);
  });

  it('passes requests and tunnels to an allowed host, and reports refusals', async () => {
    const web = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => {
        body += d;
      });
      req.on('end', () =>
        res
          .writeHead(201, { 'x-seen': `${req.method} ${req.headers.host} ${req.headers['proxy-authorization'] ?? 'clean'}` })
          .end(`got ${body}`),
      );
    });
    const echo = createTcp((s) => s.on('error', () => {}).pipe(s));
    const [webPort, echoPort] = [await listen(web), await listen(echo)];
    const denied: string[] = [];
    const proxy = await startProxy(0, ['LOCALHOST', '127.0.0.1'], undefined, (l) => denied.push(l), [webPort, echoPort, 9]);
    const address = proxy.address() as AddressInfo;
    expect(address.address).toBe('127.0.0.1');
    const send = (path: string, body = '') =>
      new Promise<{ status?: number | undefined; seen: unknown; text: string }>((r) => {
        const q = request(
          { host: '127.0.0.1', port: address.port, method: 'POST', path, headers: { 'proxy-authorization': 'x' } },
          (res) => {
            let text = '';
            res.on('data', (d) => {
              text += d;
            });
            res.on('end', () => r({ status: res.statusCode, seen: res.headers['x-seen'], text }));
          },
        );
        q.end(body);
      });
    const tunnel = (target: string, first = '') =>
      new Promise<string>((r) => {
        let text = '';
        const s = connect(address.port, '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: x\r\n\r\n${first}`));
        s.on('data', (d) => {
          text += d;
          if (text.endsWith('one')) s.write('two');
          if (text.endsWith('two')) s.end();
        });
        s.on('close', () => r(text));
        s.on('error', () => {});
      });
    try {
      expect(await send(`http://127.0.0.1:${webPort}/x`, 'hello')).toEqual({
        status: 201,
        seen: `POST 127.0.0.1:${webPort} clean`,
        text: 'got hello',
      });
      expect(await tunnel(`127.0.0.1:${echoPort}`, 'one')).toBe('HTTP/1.1 200 Connection Established\r\n\r\nonetwo');
      expect((await send('http://127.0.0.1:9/')).status).toBe(502);
      expect(await tunnel('127.0.0.1:9')).toBe('');
      expect(await send('http://other.test/')).toMatchObject({ status: 403, text: 'blocked by CoreSweep' });
      expect((await send('/relative')).status).toBe(400);
      expect((await send(`https://127.0.0.1:${webPort}/`)).status).toBe(403);
      expect(await tunnel('other.test:443')).toBe('HTTP/1.1 403 Forbidden\r\n\r\n');
      expect(denied).toEqual(['denied POST other.test', `denied POST 127.0.0.1:${webPort}`, 'denied CONNECT other.test:443']);
    } finally {
      for (const s of [proxy, web]) s.closeAllConnections();
      for (const s of [proxy, web, echo]) s.close();
    }
  });
});
