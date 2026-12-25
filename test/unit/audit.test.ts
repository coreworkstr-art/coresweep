import { describe, expect, it } from 'vitest';
import { routeKey } from '../../src/core/identity.js';
import { barredChoice, decide, judgeRequest, type RequestInfo } from '../../src/core/policy.js';
import { line, redact, redactDeep, secretsIn } from '../../src/core/redact.js';
import { type PolicyConfig, policySchema } from '../../src/core/schema.js';

// Regression cases for the findings of the security audit before the first release.

const O = 'http://localhost:3000';
const policy = (over: Partial<PolicyConfig> = {}): PolicyConfig => policySchema.parse(over);
const button = (name: string, over: object = {}) => ({ role: 'button', name, context: '', locators: [], ...over });
const judge = (req: Partial<RequestInfo> & { url: string }, over: Partial<PolicyConfig> = {}, guarded = false) =>
  judgeRequest({ method: 'POST', ...req, url: O + req.url }, O, policy(over), guarded);

describe('own danger words only add protection', () => {
  it.each<[string, Partial<PolicyConfig>, string]>([
    ['Pay now', { allow: ['delete'], dangerWords: ['pay*'] }, 'payment'],
    ['Publish', { allow: ['send'], dangerWords: ['publish'] }, 'delete'],
  ])('"%s" needs permission for both risks', (name, over, risk) => {
    expect(decide(button(name), policy(over))).toMatchObject({ verdict: 'block', risk });
    expect(decide(button('OK', { context: name }), policy(over)).verdict).toBe('block');
    expect(decide(button('X', { locators: [`id=${name.replace(' ', '-')}`] }), policy(over)).verdict).toBe('block');
    expect(decide(button(name), policy({ ...over, allow: ['delete', 'payment', 'send'] })).verdict).toBe('act');
  });
  it('judges requests in the same way', () => {
    expect(judge({ url: '/api/payment' }, { allow: ['delete'], dangerWords: ['pay*'] })).toMatchObject({ ok: false, risk: 'payment' });
    expect(judge({ url: '/api/publish' }, { allow: ['send'], dangerWords: ['publish'] })).toMatchObject({ ok: false, risk: 'delete' });
    expect(judge({ url: '/rpc', body: '{"action":"pay"}' }, { allow: ['delete'], dangerWords: ['pay'] }).ok).toBe(false);
  });
});

describe('labels of links and of elements that look like fields', () => {
  it('lets a risky link navigate, but not write', () => {
    expect(decide(button('Pay now', { role: 'link', href: '/x' }), policy())).toMatchObject({ verdict: 'guarded', risk: 'payment' });
    expect(decide(button('Pay now', { role: 'link', href: '/x' }), policy({ allow: ['payment'] })).verdict).toBe('act');
    expect(decide(button('Delete', { role: 'link', href: '/x' }), policy({ allow: ['payment'] })).verdict).toBe('block');
    expect(decide(button('Orders', { role: 'link', href: '/x' }), policy()).verdict).toBe('act');
  });
  it('guards a combobox that is a clickable box', () => {
    expect(decide(button('Send to all', { role: 'combobox' }), policy())).toMatchObject({ verdict: 'guarded', risk: 'send' });
    expect(decide(button('Send to all', { role: 'combobox', inputType: 'select' }), policy()).verdict).toBe('act');
    expect(decide(button('Country', { role: 'combobox' }), policy()).verdict).toBe('act');
    expect(decide(button('Delete all', { role: 'combobox', inputType: 'button' }), policy())).toMatchObject({ verdict: 'block' });
  });
  it('tells a choice that acts from a topic or a consent', () => {
    for (const bad of [
      'Delete all data',
      'Delete All items 7',
      'Pay now',
      'Gửi cho mọi người',
      'I confirm that this will be sent to all customers',
      'I agree to publish this post',
    ])
      expect(barredChoice(bad, policy()), bad).toBeTruthy();
    for (const fine of ['Billing', 'Order status', 'I agree that you may answer by email', 'I agree that offers are sent to me by email'])
      expect(barredChoice(fine, policy()), fine).toBeFalsy();
  });
});

describe('requests that only read', () => {
  it.each(['fetch', 'xhr', 'image', 'document', 'other', undefined])('stops GET /items/3/delete as %s', (kind) => {
    expect(judge({ method: 'GET', url: '/items/3/delete', ...(kind ? { kind } : {}) })).toMatchObject({ ok: false, risk: 'delete' });
    expect(judge({ method: 'GET', url: '/logout', ...(kind ? { kind } : {}) })).toMatchObject({ ok: false, risk: 'session' });
    expect(judge({ method: 'GET', url: '/items/3/delete', ...(kind ? { kind } : {}) }, { allow: ['delete'] }).ok).toBe(true);
  });
  it.each([
    ['/icons/trash.svg', 'image'],
    ['/assets/delete-dialog.js', 'script'],
    ['/assets/remove.css', 'stylesheet'],
    ['/api/items?includeDeleted=false', 'fetch'],
    ['/api/items?deleted=true', 'xhr'],
    ['/api/orders', 'fetch'],
  ])('lets %s load as %s', (url, kind) => expect(judge({ method: 'GET', url, kind }).ok).toBe(true));
  it.each([
    '/api/orders?status=cancelled',
    '/api/trash',
    '/api/search?q=delete',
    '/icons/trash.svg',
    '/locales/en/delete-dialog.json',
    '/api/drop-locations',
    '/api/products/stain-remover',
    '/api/files?sort=deletedAt',
  ])('lets %s load as data', (url) => expect(judge({ method: 'GET', url, kind: 'fetch' }).ok).toBe(true));
  it.each(['script', 'stylesheet', 'media'])('judges the address of a %s as well', (kind) => {
    expect(judge({ method: 'GET', url: '/items/3/delete', kind })).toMatchObject({ ok: false, risk: 'delete' });
  });
  it.each([
    ['/graphql?query=mutation{deleteItem(id:3){id}}', 'fetch'],
    ['/graphql?query=mutation{ping}&more=mutation{deleteItem(id:3){id}}', 'fetch'],
    ['/items?action=delete&q=mutation{ping}', 'fetch'],
    ['/items/3/delete.js', 'xhr'],
    ['/items/delete_item.html?id=3', 'fetch'],
    ['/delete.ashx?id=3', 'image'],
    ['/delete.cfm?id=3', 'image'],
    ['/items/3?state=delete', 'fetch'],
  ])('stops the order in %s as %s', (url, kind) =>
    expect(judge({ method: 'GET', url, kind })).toMatchObject({ ok: false, risk: 'delete' }),
  );
  it.each(['/graphql?query={items{id}}', '/api/search?q=mutation', '/api/v1/trash', '/locales/delete-dialog.json?v=3'])(
    'lets %s pass',
    (url) => expect(judge({ method: 'GET', url, kind: 'fetch' }).ok).toBe(true),
  );
  it('judges a harmless mutation in an address like one in a body', () => {
    const r = { method: 'GET', url: '/graphql?query=mutation{ping}', kind: 'fetch', unreadable: true };
    expect(judge(r).ok).toBe(true);
    expect(judge(r, { mode: 'strict' }).ok).toBe(false);
  });
  it('stops a picture address that is no picture', () => {
    expect(judge({ method: 'GET', url: '/delete?id=1', kind: 'image' }).ok).toBe(false);
  });
  it('knows the danger words of the project', () => {
    for (const isNavigation of [true, false])
      expect(judge({ method: 'GET', url: '/api/launch', isNavigation }, { dangerWords: ['launch'] })).toMatchObject({
        ok: false,
        risk: 'delete',
      });
  });
});

describe('operations in request bodies', () => {
  const graphql = (query: string) => JSON.stringify({ query });
  it.each([
    ['a tab', graphql('mutation {\tdeleteItem(id: 1) { id } }')],
    ['a line break without indentation', graphql('mutation {\ndeleteItem(id: 1) {\nid\n}\n}')],
    ['a form', `query=${encodeURIComponent('mutation { deleteItem(id: 1) { id } }')}`],
    ['a form with plus signs', 'query=mutation+%7B+deleteItem+%7B+id+%7D+%7D'],
    ['encoded separators', 'x=1&action=delete%5Faccount'],
    ['an escaped key', '{"\\u0061ction":"delete"}'],
    ['an escaped value', '{"action":"\\u0064elete"}'],
    ['a comment with a brace', graphql('mutation { # }\n deleteItem { id } }')],
    ['a string with a brace', graphql('mutation { a(x: "}") { id } deleteItem }')],
    ['a fragment', graphql('mutation { ...F } fragment F on Mutation { deleteItem }')],
    ['an inline fragment', graphql('mutation { ... on Mutation { deleteItem } }')],
    [
      'a message in a message',
      JSON.stringify({ data: graphql('mutation { deleteItem }').length ? { query: 'mutation { deleteItem }' } : 0 }),
    ],
    ['a multipart field', '--b\r\nContent-Disposition: form-data; name="_method"\r\n\r\nDELETE\r\n--b--\r\n'],
    [
      'a multipart operation',
      `--b\r\nContent-Disposition: form-data; name="operations"\r\n\r\n${graphql('mutation { deleteItem }')}\r\n--b--\r\n`,
    ],
  ])('reads %s', (_, body) => expect(judge({ url: '/graphql', body })).toMatchObject({ ok: false, risk: 'delete' }));

  it.each([
    ['an end that is out of sight', graphql(`mutation { addItem(x: 1) { ${'a '.repeat(11_000)}} deleteItem }`)],
    ['an unknown fragment', graphql('mutation { ...Elsewhere }')],
    ['no field at all', graphql('mutation')],
  ])('stops a mutation with %s', (_, body) => expect(judge({ url: '/graphql', body })).toMatchObject({ ok: false, risk: 'unknown' }));

  it.each([
    ['ordinary text', '{"text":"please delete me, the mutation (of a gene) is known"}'],
    ['a file', '--b\r\nContent-Disposition: form-data; name="action"; filename="a.txt"\r\n\r\ndelete\r\n--b--\r\n'],
    ['a harmless mutation', graphql('mutation Add($x: Int = 1) @live { add: addItem(x: $x) { deleted removedAt } }')],
    ['a form with ordinary values', 'text=delete+me&name=Ada'],
  ])('lets %s through', (_, body) => expect(judge({ url: '/notes', body })).toEqual({ ok: true }));

  it('takes only a real GraphQL message for one that reads', () => {
    expect(judge({ url: '/rpc', body: '{"query":"{ a }","action":"delete"}' })).toMatchObject({ ok: false, risk: 'delete' });
    expect(judge({ url: '/rpc', body: '{"query":"{ a }","action":"x"}' }, {}, true).ok).toBe(false);
    expect(judge({ url: '/rpc', body: '{"query":"{ a }","variables":{}}' }, {}, true).ok).toBe(true);
  });
  it('stops a body that cannot be read', () => {
    expect(judge({ url: '/x', unreadable: true })).toMatchObject({ ok: false, risk: 'unknown' });
    expect(judge({ url: '/x', unreadable: true }, { allow: ['unknown'] }).ok).toBe(true);
  });
  it('reads hostile bodies in reasonable time', () => {
    for (const body of [
      '{"a":'.repeat(150_000),
      '[{"query":"mutation {"},'.repeat(40_000),
      '--a\r\n'.repeat(150_000),
      `${'"""'.repeat(100_000)}mutation {`,
    ]) {
      const start = performance.now();
      judge({ url: '/x', body });
      expect(performance.now() - start).toBeLessThan(2000);
    }
  });
});

describe('headers that replace the method', () => {
  it.each(['X-HTTP-Method-Override', 'x-http-method', 'X-Method-Override'])('%s gets the verdict of its method', (name) => {
    expect(judge({ url: '/items/1', headers: { [name]: 'DELETE' } })).toMatchObject({ ok: false, risk: 'delete' });
    expect(judge({ url: '/items/1', method: 'GET', headers: { [name]: 'delete' } }).ok).toBe(false);
    expect(judge({ url: '/items/1', headers: { [name]: 'DELETE, DELETE' } })).toMatchObject({ ok: false, risk: 'delete' });
    expect(judge({ url: '/items/1', headers: { [name]: 'PATCH' } }).ok).toBe(true);
  });
  it('never makes a verdict milder', () => {
    const headers = { 'x-http-method-override': 'GET' };
    expect(judge({ url: '/items', headers }, { mode: 'strict' }).ok).toBe(false);
    expect(judge({ url: '/items', headers }, {}, true).ok).toBe(false);
    expect(judge({ url: '/items/delete', headers }).ok).toBe(false);
  });
});

describe('secrets in text', () => {
  it.each([
    ['?access_token=abc123&x=1', 'abc123'],
    ['client_secret: s3cr3t-value', 's3cr3t'],
    ['{"refreshToken":"abc def ghi"}', 'def'],
    ['"x-api-key": "k-1 2"', 'k-1'],
    ['userPassword=hunter2', 'hunter2'],
    ['{"password":"two words \\" quoted"}', 'words'],
    ['{"password":"cut off in the mid', 'mid'],
    ['{\\"password\\":\\"in a text\\"}', 'text'],
    [`{"password":"${'long words '.repeat(100)}"}`, 'words'],
    ['password_confirmation=hunter2', 'hunter2'],
    ['{"passwordConfirmation":"hunter2"}', 'hunter2'],
    ['{"password2":"hunter2"}', 'hunter2'],
    ['{"credentials":"hunter2"}', 'hunter2'],
    ['{"pwd":"hunter2"}', 'hunter2'],
    ['PGPASSWORD=hunter2', 'hunter2'],
    ['DBPassword=hunter2', 'hunter2'],
    ['password%3Dhunter2', 'hunter2'],
    ['Authorization: Token hunter2abc', 'hunter2'],
    ['Authorization: ApiKey hunter2abc', 'hunter2'],
    ['Authorization: SSWS hunter2abc', 'hunter2'],
    ['{"dbCredentials":"hunter2"}', 'hunter2'],
    ['{"apiTokens":["hunter2"]}', 'hunter2'],
    ['password_new=hunter2', 'hunter2'],
    ['Cookie: theme=dark; sid=hunter2', 'hunter2'],
  ])('hides the value of %s', (text, secret) => expect(redact(text)).not.toContain(secret));
  it('keeps masked JSON readable', () => {
    expect(JSON.parse(redact('{"accessToken":"abc","n":1}'))).toEqual({ accessToken: '[redacted]', n: 1 });
    expect(JSON.parse(redact('{"tokens":["abc","def"],"n":1}'))).toEqual({ tokens: ['[redacted]'], n: 1 });
    expect(JSON.parse(redact('{"password":{"value":"abc"},"n":1}'))).toEqual({ password: '[redacted]', n: 1 });
  });
  it.each([
    ['The reset password page', 'password123'],
    ['Forgot password? Go to the page where you can set a new password again.', 'password123'],
    ['GET http://localhost:9999/shop failed', 'http://localhost:3000/api'],
    ['Welcome test user, test users page', 'test user one'],
  ])('leaves "%s" alone, which only starts like a known value', (text, value) => expect(redact(text, [value])).toBe(text));
  it('looks for shortened values in reasonable time', () => {
    const start = performance.now();
    redact('password '.repeat(40_000), ['password123']);
    expect(performance.now() - start).toBeLessThan(1500);
  });
  it('puts text of the project on one line', () => expect(line('a\r\n\nb\u2028c\u001b[2J')).toBe('a b c[2J'));

  const known = 'p@ss "word" & co\\2026-long-value';
  it.each([
    ['form encoding', new URLSearchParams({ q: known }).toString()],
    ['URL encoding', encodeURIComponent(known)],
    ['JSON', JSON.stringify({ q: known })],
    ['markup', known.replaceAll('&', '&amp;').replaceAll('"', '&quot;')],
  ])('hides a known value in %s', (_, text) => {
    expect(redact(text, [known])).not.toMatch(/word|2026|co\\/);
  });
  it('hides a value that a cut has shortened', () => {
    const cut = `${'x'.repeat(80)} ${known}`.slice(0, 110);
    expect(redact(cut, [known])).not.toContain('word');
    expect(redactDeep({ a: [cut] }, [known]).a[0]).toMatch(/\[redacted\]$/);
  });
  it('treats every variable that does not steer CoreSweep as secret', () => {
    const env = { CORESWEEP_TEST_PASSWORD: 'hunter2-long', CORESWEEP_HOME: '/h', CORESWEEP_TEST_BROWSERS: 'webkit', PATH: '/bin' };
    expect(secretsIn(env)).toEqual(['hunter2-long']);
  });
});

describe('names of screens', () => {
  it('stay on one line', () => {
    const key = routeKey(`${O}/a%0A## Verdict: pass?x%0Ay=1#/b%0Dc`);
    expect(key).not.toMatch(/[\r\n]/);
  });
});
