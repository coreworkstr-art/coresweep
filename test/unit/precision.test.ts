import { describe, expect, it } from 'vitest';
import { barredChoice, barredText, decide, isLoopback, judgeRequest, riskOfText, strictest } from '../../src/core/policy.js';
import { line, redact, redactDeep, secretsIn } from '../../src/core/redact.js';
import { type PolicyConfig, policySchema } from '../../src/core/schema.js';

// Exact results of the two parts that protect the user: what is masked, and what is stopped.
// The mutation tests change these rules one by one and expect a test to notice.

const MASK = '[redacted]';

describe('masked fields', () => {
  it.each([
    ['password="abc" x', `password="${MASK}" x`],
    ["password='abc' x", `password='${MASK}' x`],
    ['password="abc', `password=${MASK}`],
    ['token=abc&x=1', `token=${MASK}&x=1`],
    ['{\\"password\\":\\"abc\\"}', `{\\"password\\":\\"${MASK}\\"}`],
    ['Authorization: Token abc def', `Authorization: ${MASK}`],
    ['proxy-authorization = Digest abc, def', `proxy-authorization = ${MASK}`],
    ['"authorization" : "ApiKey abc def"', `"authorization" : "${MASK}"`],
    ['authorization: Key abc def\nnext', `authorization: ${MASK}\nnext`],
    ['Cookie: a=b; c=d', `Cookie: ${MASK}`],
    ['set-cookie : sid=abc; Path=/\nnext', `set-cookie : ${MASK}\nnext`],
    ['{"cookie" : "a=b; c=d"}', `{"cookie" : "${MASK}"}`],
    ['tokens = [1, 2] x', `tokens = ["${MASK}"] x`],
    ['{"tokens" : ["abc"],"n":1}', `{"tokens" : ["${MASK}"],"n":1}`],
    ['PGPASSWORD=abc x', `PGPASSWORD=${MASK} x`],
  ])('%s', (text, want) => expect(redact(text)).toBe(want));

  it('keeps text on one line', () => expect(line('a \r\n\n b\u2028c')).toBe('a b c'));

  it('takes values for scenarios as secrets, and no setting of CoreSweep', () => {
    const settings = ['HOME', 'AUTHORIZED_HOSTS', 'APPROVED_POLICY', 'ISOLATION', 'PROJECT', 'RUN_LIST', 'APPIUM_SERVER'];
    for (const k of [...settings, 'TEST_BROWSERS', 'TEST_DOCKER', 'TEST_ANDROID'])
      expect(secretsIn({ [`CORESWEEP_${k}`]: 'v' }), k).toEqual([]);
    expect(secretsIn({ CORESWEEP_HOME_KEY: 'a', CORESWEEP_USER: 'b', OTHER: 'c', CORESWEEP_EMPTY: '' })).toEqual(['a', 'b']);
  });

  it('leaves the fixed fields of a report alone', () => {
    const known = ['abcd'];
    for (const k of ['id', 'group', 'elementId', 'platform', 'browser', 'isolation', 'status', 'risk', 'severity', 'rule', 'action'])
      expect(redactDeep({ [k]: 'x abcd' }, known), k).toEqual({ [k]: 'x abcd' });
    expect(redactDeep({ title: 'x abcd', id: ['abcd'], n: 1, z: null }, known)).toEqual({ title: `x ${MASK}`, id: [MASK], n: 1, z: null });
  });
});

describe('known values', () => {
  const value = `p<q>r  "s" 't' & u/é`;
  const html = value.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;');
  const query = encodeURIComponent(value);
  const form = new URLSearchParams({ x: value }).toString().slice(2);
  const small = (s: string) => s.replace(/%../g, (m) => m.toLowerCase());
  it.each([
    ['as it is', value],
    ['with single spaces', value.replace('  ', ' ')],
    ['in JSON', JSON.stringify(value).slice(1, -1)],
    ['in JSON inside JSON', JSON.stringify(JSON.stringify(value).slice(1, -1)).slice(1, -1)],
    ['in an address', query],
    ['in an address with small letters', small(query)],
    ['in a form', form],
    ['in a form with small letters', small(form)],
    ['in a whole address', encodeURI(value)],
    ['in HTML', html],
    ['in an attribute', html.replaceAll('"', '&quot;')],
    ['in a strict attribute', html.replaceAll('"', '&quot;').replaceAll("'", '&#39;')],
  ])('are masked %s', (_, written) => expect(redact(`v ${written} w`, [value])).toBe(`v ${MASK} w`));

  it('counts the length before a value is encoded', () => expect(redact('a%26b', ['a&b'])).toBe('a%26b'));
  it('are all masked, wherever they are cut', () => {
    const known = ['correcthorsebattery', 'zebra-crossing-value'];
    expect(redact('correcthorse… then zebra-cros... end', known)).toBe(`${MASK}… then ${MASK}... end`);
  });
});

describe('cut values', () => {
  const known = ['correcthorsebattery'];
  const piece = 'correcthorse';
  const fill = (n: number) => 'ab '.repeat(n).slice(0, n);
  const same = (text: string) => expect(redact(text, known)).toBe(text);

  it('are masked at the end of a text that is long enough', () => {
    expect(redact(fill(28) + piece, known)).toBe(fill(28) + MASK);
    same(fill(27) + piece);
    same(`${fill(28)}${piece} more`);
  });
  it.each(['""', "''", '``', '()', '[]'])('are masked at the end of a long quote in %s', ([open, close]) => {
    expect(redact(`${open}${fill(28)}${piece}${close} more`, known)).toBe(`${open}${fill(28)}${MASK}${close} more`);
    same(`${open}${fill(27)}${piece}${close} more`);
    same(`${fill(60)}${piece}${close} more`);
  });
  it('looks for the start of the quote nearby only', () => {
    same(`"${fill(1500)}${piece}" more`);
    same(`${fill(1500)}"${fill(20)}${piece}" more`);
    expect(redact(`${fill(1500)}"${fill(40)}${piece}" more`, known)).toBe(`${fill(1500)}"${fill(40)}${MASK}" more`);
  });
  it('are masked from the fourth character on at the end of a very long text', () => {
    for (const n of [4, 5, 6, 7]) expect(redact(fill(96) + piece.slice(0, n), known), String(n)).toBe(fill(96) + MASK);
    same(fill(95) + piece.slice(0, 4));
    same(fill(120) + piece.slice(0, 3));
  });
});

const policy = (over: Partial<PolicyConfig> = {}): PolicyConfig => policySchema.parse(over);
const control = (name: string, over: Partial<Parameters<typeof decide>[0]> = {}) => ({
  role: 'button',
  name,
  context: '',
  locators: ['css=button'],
  ...over,
});

describe('words', () => {
  it.each([
    'Drag and drop',
    'Drag & drop',
    'Drag n drop',
    'Drag-and-drop',
    'Drag drop',
    'dragdrop',
    'Drop down',
    'Drop-down',
    'Dropdown',
    'Click or drop',
    'Tap or drop',
    'Browse or drop',
    'Paste or drop',
    'Drop an image',
    'Drop a photo',
    'Drop your files',
    'Drop pictures here',
  ])('"%s" removes nothing', (text) => expect(riskOfText(text)).toBeUndefined());
  it('"Drop table" does', () => expect(riskOfText('Drop table')).toBe('delete'));

  it('judges a text by what the configuration permits', () => {
    expect(barredText('Delete', policy())).toBe('delete');
    expect(barredText('Delete', policy({ allow: ['delete'] }))).toBeUndefined();
    expect(barredText('Frobnicate', policy({ dangerWords: ['frobnicate'] }))).toBe('delete');
  });
  it('tells a consent from an order', () => {
    expect(barredChoice('Send message', policy())).toBe('send');
    for (const verb of ['have read', 'agree', 'accept', 'consent', 'understand', 'acknowledge', 'confirm'])
      for (const who of ['I', 'We', 'Yes, I'])
        expect(barredChoice(`${who} ${verb}, send message`, policy()), `${who} ${verb}`).toBeUndefined();
    for (const to of ['everyone', 'everybody', 'all users', 'all our customers', 'all members', 'all contacts', 'all recipients'])
      expect(barredChoice(`I agree, send message to ${to}`, policy()), to).toBe('send');
    // "Subscribe" points to a payment too, and one risk is enough.
    expect(barredChoice('I agree, send message to all subscribers', policy())).toBeDefined();
    expect(barredChoice('I agree, delete account', policy())).toBe('delete');
  });
  it.each(['Billing', 'Order status', 'Invoice numbers', 'Payment history', 'Order questions', 'Payment problem', 'Payment issues'])(
    'takes "%s" as a topic',
    (text) => expect(barredChoice(text, policy())).toBeUndefined(),
  );
});

describe('decisions about controls', () => {
  it('keeps the first of two equally careful ones', () => {
    const [a, b, c] = (['guarded', 'guarded', 'block'] as const).map((verdict, i) => ({ verdict, reason: String(i) }));
    if (!a || !b || !c) throw new Error('unreachable');
    expect(strictest(a, b)).toBe(a);
    expect(strictest(a, c, b)).toBe(c);
  });
  it.each([
    [control('Delete'), 'block', 'delete', 'label "Delete" suggests: delete'],
    [control('OK', { context: 'Delete this item?' }), 'block', 'delete', 'label "OK" is ambiguous and its surroundings suggest: delete'],
    [control('Write us', { href: ' mailto:a@b.test' }), 'block', 'external', 'opens another application ( mailto:)'],
    [control('Row', { href: '/items/3/delete' }), 'block', 'delete', 'link suggests: delete'],
    [control('Pay now', { href: '/pay' }), 'guarded', 'payment', 'link label suggests: payment, state changes stay blocked'],
    [control('Orders', { href: '/orders' }), 'act', undefined, 'navigation'],
    [control(''), 'guarded', 'unknown', 'label does not say what the control does'],
    [control('Frob'), 'act', undefined, 'no risk indicators'],
    [control('Show delete log'), 'guarded', 'delete', 'label describes viewing, state changes stay blocked'],
    [control('Name', { role: 'textbox', inputType: 'text' }), 'act', undefined, 'input control'],
  ] as const)('%j', (el, verdict, risk, reason) => {
    const d = decide({ ...el, locators: [...el.locators] }, policy());
    expect([d.verdict, d.risk, d.reason]).toEqual([verdict, risk, reason]);
  });
  it('says what the configuration allows', () => {
    expect(decide(control('Delete'), policy({ allow: ['delete'] }))).toEqual({
      verdict: 'act',
      risk: 'delete',
      reason: 'delete is allowed by configuration',
    });
    expect(decide(control(''), policy({ allow: ['unknown'] }))).toEqual({
      verdict: 'act',
      risk: 'unknown',
      reason: 'unknown is allowed by configuration',
    });
  });
  it('guards what is clicked, and lets people type', () => {
    for (const role of ['checkbox', 'switch', 'radio'])
      expect(decide(control('Delete all', { role, inputType: 'checkbox' }), policy()), role).toMatchObject({
        verdict: 'guarded',
        reason: `the label of this ${role} suggests: delete`,
      });
    expect(decide(control('Delete all', { role: 'textbox' }), policy()).verdict).toBe('guarded');
    expect(decide(control('Delete all', { role: 'textbox', inputType: 'text' }), policy()).verdict).toBe('act');
    for (const inputType of ['button', 'submit', 'reset', 'image'])
      expect(decide(control('Delete all', { role: 'combobox', inputType }), policy()).verdict, inputType).toBe('block');
  });
  it('reads identifiers, and no structural paths', () => {
    for (const l of ['css=[data-testid="delete-row"]', 'css=#delete-row', 'data-testid=delete-row', 'id=delete-row', 'resource=delete-row'])
      expect(decide(control('Frob', { locators: [l] }), policy()), l).toMatchObject({
        verdict: 'block',
        reason: 'identifier suggests: delete',
      });
    for (const l of ['css=[data-testid="delete-row"] > b', 'css=#delete-row > b', 'css=ul > #delete-row', 'text=id=delete-row'])
      expect(decide(control('Frob', { locators: [l] }), policy()).verdict, l).toBe('act');
  });
});

const origin = 'https://app.test';
type Request = Parameters<typeof judgeRequest>[0];
const judge = (url: string, over: Partial<Request> = {}, p = policy(), guarded = false) =>
  judgeRequest({ url: new URL(url, origin).href, method: 'GET', isNavigation: false, ...over } as Request, origin, p, guarded);
const ok = (url: string, over: Partial<Request> = {}) => judge(url, over).ok;

describe('addresses that are read', () => {
  it('takes the name of a file for what it shows', () => {
    for (const x of 'svg png jpg jpeg gif webp avif ico bmp css map woff woff2 ttf otf wasm mp3 mp4 webm ogg wav vtt'.split(' '))
      expect(ok(`/img/delete.${x}`), x).toBe(true);
    for (const x of 'js mjs json htm html xml txt yml yaml csv md'.split(' ')) {
      expect(ok(`/x/delete-dialog.${x}`), x).toBe(true);
      expect(ok(`/x/delete.${x}`), x).toBe(false);
    }
    expect(ok('/api/delete')).toBe(false);
  });
  it('knows the parts of a page from programs on the server', () => {
    for (const kind of ['script', 'stylesheet', 'font', 'media', 'manifest', 'texttrack', 'image'])
      expect(ok('/x/delete.bundle', { kind }), kind).toBe(true);
    expect(ok('/x/delete.bundle', { kind: 'fetch' })).toBe(false);
    for (const x of 'php php5 phtml do action asp aspx ashx asmx axd jsp jspx jsf cfm cfc cgi pl py rb exe dll'.split(' '))
      expect(ok(`/x/delete.${x}`, { kind: 'script' }), x).toBe(false);
  });
  it('knows which parameters order something', () => {
    for (const k of 'v ver version _ t ts h hash cb rev'.split(' ')) expect(ok(`/x/delete-dialog.json?${k}=1`), k).toBe(true);
    for (const k of ['id', 'vx', 'xv']) expect(ok(`/x/delete-dialog.json?${k}=1`), k).toBe(false);
    for (const k of 'q query search term s filter keyword keywords text sort order orderby order_by tab view label name title lang locale'.split(
      ' ',
    ))
      expect(ok(`/items?${k}=delete`), k).toBe(true);
    for (const k of ['status', 'state', 'xq', 'qx', 'do']) expect(ok(`/items?${k}=delete`), k).toBe(false);
  });
  it('tells a state and a place from an order', () => {
    for (const w of 'deleted removed trashed erased discarded purged revoked terminated uninstalled wiped'.split(' '))
      expect(ok(`/api/${w}-items`), w).toBe(true);
    for (const p of ['/api/trash', '/v2/trash', '/api/bin', '/api/drop-points']) expect(ok(p), p).toBe(true);
    for (const p of ['/items/3/trash', '/items/delete']) expect(ok(p), p).toBe(false);
  });
});

describe('reasons for a stopped request', () => {
  const post = { method: 'POST' };
  const strict = policy({ mode: 'strict' });
  it.each([
    [judge('ftp://app.test/x'), 'external', 'scheme ftp: is not allowed'],
    [judge('/api/delete'), 'delete', 'GET target suggests: delete'],
    [judge('/logout', { isNavigation: true }), 'session', 'navigation target suggests: session'],
    [judge('/x', { method: 'DELETE' }), 'delete', 'DELETE request'],
    [judge('/items/delete', post), 'delete', 'POST target suggests: delete'],
    [judge('/x', post, strict), 'unknown', 'strict mode aborts every state-changing request'],
    [judge('/x', { ...post, unreadable: true }), 'unknown', 'the body of this POST request cannot be read'],
    [judge('/x', { ...post, body: 'mutation {' }), 'unknown', 'the operation of this POST request cannot be read'],
    [judge('/x', post, policy(), true), 'unknown', 'POST request from a control whose effect cannot be judged'],
    [judge('/x', { ...post, body: 'a'.repeat(1_000_001) }), 'unknown', 'POST request is too large to be judged'],
    [judge('https://other.test/x', post, policy({ thirdParty: 'read' as never })), 'external', 'state change on a third-party origin'],
    [judge('/x', { ...post, headers: { 'X-HTTP-Method-Override': 'post, delete' } }), 'delete', 'DELETE request'],
  ])('%j', (got, risk, reason) => expect(got).toEqual({ ok: false, risk, reason }));

  it('cannot judge a malformed address', () =>
    expect(judgeRequest({ url: 'http://', method: 'GET', isNavigation: false } as Request, origin, policy(), false)).toEqual({
      ok: false,
      risk: 'unknown',
      reason: 'malformed URL',
    }));
  it('reads long addresses unless they change something', () => {
    const long = `/x?a=${'a'.repeat(16_000)}`;
    expect(ok(long)).toBe(true);
    expect(ok(long, { isNavigation: true })).toBe(false);
    expect(ok(long, post)).toBe(false);
  });
});

describe('operations in a body', () => {
  const sent = (body: string, p = policy()) => judge('/rpc', { method: 'POST', body }, p).ok;
  const keys = ['_method', 'action', 'operation', 'op', 'cmd', 'command'];
  it('are found in JSON', () => {
    for (const k of [...keys, 'method', 'operationName', 'type']) {
      expect(sent(JSON.stringify({ [k.toUpperCase()]: 'delete_user' })), k).toBe(false);
      expect(sent(`broken {"${k}" : "delete_user"`), k).toBe(false);
    }
    expect(sent('{"a":[{"ACTION":["delete_user"]}]}')).toBe(false);
    expect(sent('\uFEFF{"ACTION":"delete_user"}')).toBe(false);
    expect(sent('{"note":"delete_user","x":null}')).toBe(true);
  });
  it('are found in forms', () => {
    for (const k of keys) {
      expect(sent(`a=1&${k}=delete_user`), k).toBe(false);
      expect(sent(`data[${k}]=delete_user`), k).toBe(false);
      expect(sent(`${k.toUpperCase()}=delete_user`), k).toBe(false);
    }
    expect(sent('note=delete_user')).toBe(true);
    expect(sent('data=%7B%22ACTION%22%3A%22delete_user%22%7D')).toBe(false);
  });
  it('are found in the parts of a form with files', () => {
    const part = (head: string, value: string, nl = '\r\n') =>
      `--b${nl}Content-Disposition: form-data; ${head}${nl}${nl}${value}${nl}--b--${nl}`;
    for (const nl of ['\r\n', '\n']) {
      expect(sent(part('name="action"', 'delete_user', nl))).toBe(false);
      expect(sent(part('name=action', 'delete_user', nl))).toBe(false);
      expect(sent(part('name = "action"', 'delete_user', nl))).toBe(false);
      expect(sent(part('name="note"', 'delete_user', nl))).toBe(true);
      expect(sent(part('name="action"; filename="a.txt"', 'delete_user', nl))).toBe(true);
    }
  });
  it('tells a GraphQL query from other bodies', () => {
    const strict = policy({ mode: 'strict' });
    const query = '{ items { id } }';
    expect(sent(JSON.stringify({ query, variables: {}, operationName: 'A', extensions: {}, id: 1 }), strict)).toBe(true);
    expect(sent(JSON.stringify([{ query: ' query A { a }' }, { query: 'fragment F on A { a }' }]), strict)).toBe(true);
    for (const other of [{ query, more: 1 }, { query: 'x { a }' }, { query: 1 }, { variables: {} }, null, []])
      expect(sent(JSON.stringify(other), strict), JSON.stringify(other)).toBe(false);
  });
  it('reads the calls of a GraphQL mutation, and not its texts', () => {
    const gql = (query: string) => sent(JSON.stringify({ query }));
    for (const q of [
      'mutation { deleteUser(id: 1) { id } }',
      'mutation { a: addNote { id } deleteUser }',
      'mutation { addNote(text: "}") { id } deleteUser }',
      'mutation { addNote(text: """ } " """) { id } deleteUser }',
      'mutation { addNote # }\n deleteUser }',
      'mutation { addNote @include(if: true) deleteUser }',
      'mutation { ...F } fragment F on Mutation { deleteUser }',
      'mutation { ... on Mutation { deleteUser } }',
      'mutation { ... on Mutation @x { addNote } deleteUser }',
      'mutation { ...F deleteUser } fragment F on Mutation { addNote }',
    ])
      expect(gql(q), q).toBe(false);
    for (const q of [
      'mutation { addNote(text: "deleteUser") { id } }',
      'mutation { addNote { id deleteUser } }',
      'mutation { ...F } fragment F on Mutation { addNote }',
      'mutation { ... on Mutation { addNote } }',
    ])
      expect(gql(q), q).toBe(true);
    expect(gql('mutation { ...Missing }')).toBe(false);
  });
});

it('knows the names of this computer', () => {
  for (const h of ['localhost', '127.0.0.1', '[::1]', '::1']) expect(isLoopback(h), h).toBe(true);
  for (const h of ['', 'app.test', '10.0.0.1']) expect(isLoopback(h), h).toBe(false);
});
