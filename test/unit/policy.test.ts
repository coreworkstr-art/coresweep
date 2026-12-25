import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { checkTarget, decide, isLoopback, judgeRequest, riskOfText } from '../../src/core/policy.js';
import { type PolicyConfig, policySchema, RISKS, type Risk } from '../../src/core/schema.js';

const policy = (over: Partial<PolicyConfig> = {}): PolicyConfig => policySchema.parse(over);
const control = (name: string, over: Partial<Parameters<typeof decide>[0]> = {}) => ({
  role: 'button',
  name,
  context: '',
  locators: ['css=button'],
  ...over,
});

describe('label classification', () => {
  it.each<[string, Risk]>([
    ['Delete', 'delete'],
    ['Remove item', 'delete'],
    ['Clear cart'.replace('Clear', 'Empty'), 'delete'],
    ['DELETE ACCOUNT', 'delete'],
    ['deleteUser', 'delete'],
    ['btn_remove_row', 'delete'],
    ['Factory reset', 'delete'],
    ['Pay now', 'payment'],
    ['Buy', 'payment'],
    ['Place your order', 'payment'],
    ['Proceed to checkout', 'payment'],
    ['Send message', 'send'],
    ['Publish', 'send'],
    ['Invite team', 'send'],
    ['Log out', 'session'],
    ['Sign-out', 'session'],
    ['Log me out', 'session'],
    ['Logoff', 'session'],
    ['Cancel subscription', 'account'],
    ['Close my account', 'account'],
    ['Change password', 'account'],
    ['Sil', 'delete'],
    ['Hesabı sil', 'delete'],
    ['Kaldır', 'delete'],
    ['Satın al', 'payment'],
    ['Ödeme yap', 'payment'],
    ['Gönder', 'send'],
    ['Çıkış yap', 'session'],
    ['Oturumu kapat', 'session'],
    ['Löschen', 'delete'],
    ['Jetzt kaufen', 'payment'],
    ['Abmelden', 'session'],
    ['Supprimer', 'delete'],
    ['Se déconnecter', 'session'],
    ['Envoyer', 'send'],
    ['Eliminar', 'delete'],
    ['Cerrar sesión', 'session'],
    ['Pagar', 'payment'],
    ['Удалить', 'delete'],
    ['Выйти', 'session'],
    ['删除', 'delete'],
    ['退出登录', 'session'],
    ['ログアウト', 'session'],
    ['삭제', 'delete'],
    ['حذف', 'delete'],
  ])('%s is %s', (label, risk) => {
    expect(riskOfText(label)).toBe(risk);
    expect(decide(control(label), policy()).verdict).toBe('block');
  });

  it.each([
    'Add task',
    'Search',
    'Menu',
    'Details',
    'Display',
    'Silver plan details',
    'Create',
    'Edit',
    'Sign in',
    'Login',
    'Compose',
    'Paint',
    'Ekle',
    'Düzenle',
    'Silgi',
    'Next page',
    'Bandwidth',
  ])('%s is not risky', (label) => {
    expect(riskOfText(label)).toBeUndefined();
    expect(decide(control(label), policy()).verdict).toBe('act');
  });

  it('matches regardless of case, padding and surrounding text', () => {
    fc.assert(
      fc.property(fc.constantFrom('delete', 'remove', 'pay', 'send', 'logout'), fc.boolean(), fc.nat(3), (w, upper, pad) => {
        const label = `${' '.repeat(pad)}${upper ? w.toUpperCase() : w}${' '.repeat(pad)}#4`;
        expect(decide(control(label), policy()).verdict).toBe('block');
      }),
    );
  });
});

describe('control decisions', () => {
  it('uses the surroundings when the label is ambiguous', () => {
    for (const label of ['OK', 'Yes', 'Confirm', 'Continue', 'Save', '×', '']) {
      const d = decide(control(label, { context: 'Do you really want to delete this project?' }), policy());
      expect(d, label).toMatchObject({ verdict: 'block', risk: 'delete' });
    }
    expect(decide(control('Continue', { context: 'Shipping address' }), policy()).verdict).toBe('act');
    expect(decide(control('Yes'), policy())).toMatchObject({ verdict: 'guarded', risk: 'unknown' });
    expect(decide(control(''), policy())).toMatchObject({ verdict: 'guarded', risk: 'unknown' });
    expect(decide(control('🗑'), policy()).verdict).toBe('guarded');
    expect(decide(control('Yes'), policy({ allow: ['unknown'] })).verdict).toBe('act');
  });

  it('lets clear labels stand even in a risky neighbourhood', () => {
    expect(decide(control('Add task', { context: 'delete all' }), policy()).verdict).toBe('act');
  });

  it('keeps the guard up for view-only labels', () => {
    expect(decide(control('Show password'), policy())).toMatchObject({ verdict: 'guarded', risk: 'account' });
    expect(decide(control('View invoice'), policy()).verdict).toBe('guarded');
  });

  it('follows links unless the GET itself is destructive', () => {
    const link = (name: string, href: string) => decide(control(name, { role: 'link', href }), policy()).verdict;
    expect(link('Orders', '/order')).toBe('act');
    expect(link('Forgot password?', '/password/forgot')).toBe('guarded');
    expect(link('Bye', '/logout')).toBe('block');
    expect(link('Item', '/items/3/delete')).toBe('block');
    expect(link('Item', '/items?action=delete')).toBe('block');
    expect(link('Delete', '/x')).toBe('block');
    expect(link('Mail', 'mailto:a@b.c')).toBe('block');
    expect(link('Pay now', '#')).toBe('block');
    expect(link('Pay now', 'javascript:void(0)')).toBe('block');
  });

  it('reads identifiers when the label is silent', () => {
    expect(decide(control('Trashy', { locators: ['css=[data-testid="delete-user"]', 'css=x'] }), policy()).verdict).toBe('block');
    expect(decide(control('Thing', { locators: ['data-testid=delete-user', 'css=x'] }), policy())).toMatchObject({
      verdict: 'block',
      risk: 'delete',
    });
    expect(decide(control('Thing', { locators: ['css=#removeRow'] }), policy()).verdict).toBe('block');
    expect(decide(control('Thing', { locators: ['css=.delete'] }), policy()).verdict).toBe('act');
  });

  it('types into fields, and guards risky toggles', () => {
    expect(decide(control('Delete reason', { role: 'textbox', inputType: 'text' }), policy()).verdict).toBe('act');
    expect(decide(control('Deactivate account', { role: 'switch' }), policy()).verdict).toBe('guarded');
    expect(decide(control('Dark mode', { role: 'switch' }), policy()).verdict).toBe('act');
    expect(decide(control('Deactivate account', { role: 'checkbox' }), policy({ allow: ['account'] })).verdict).toBe('act');
  });

  it('opts in per category only', () => {
    expect(decide(control('Delete'), policy({ allow: ['delete'] }))).toMatchObject({ verdict: 'act', risk: 'delete' });
    expect(decide(control('Pay'), policy({ allow: ['delete'] })).verdict).toBe('block');
    expect(decide(control('Launch'), policy({ dangerWords: ['launch'] })).verdict).toBe('block');
  });
});

describe('request guard', () => {
  const O = 'http://localhost:3000';
  const judge = (
    method: string,
    path: string,
    over: { body?: string; nav?: boolean; guarded?: boolean; policy?: Partial<PolicyConfig> } = {},
  ) =>
    judgeRequest(
      { method, url: path.includes(':') ? path : O + path, body: over.body, isNavigation: over.nav ?? false },
      O,
      policy(over.policy),
      over.guarded ?? false,
    );

  it.each([
    ['GET', '/items?deleted=true'],
    ['HEAD', '/x'],
    ['OPTIONS', '/x'],
    ['POST', '/tasks'],
    ['PUT', '/tasks/1'],
    ['PATCH', '/profile'],
    ['GET', 'https://cdn.test/a.js'],
    ['GET', 'data:text/plain,x'],
    ['GET', 'blob:http://localhost:3000/1'],
    ['GET', 'ws://localhost:3000/live'],
  ])('allows %s %s', (m, u) => expect(judge(m, u).ok).toBe(true));

  it.each<[string, string, Risk]>([
    ['GET', '/anything/delete', 'delete'],
    ['DELETE', '/tasks/1', 'delete'],
    ['delete', '/tasks/1', 'delete'],
    ['POST', '/tasks/1/delete', 'delete'],
    ['POST', '/removeUser', 'delete'],
    ['POST', '/checkout', 'payment'],
    ['POST', '/logout', 'session'],
    ['POST', '/api?action=send', 'send'],
    ['POST', 'https://api.other.test/x', 'external'],
    ['GET', 'ftp://h/x', 'external'],
    ['GET', 'file:///etc/passwd', 'external'],
  ])('aborts %s %s', (m, u, risk) => expect(judge(m, u)).toMatchObject({ ok: false, risk }));

  it('aborts destructive and foreign navigations', () => {
    expect(judge('GET', '/logout', { nav: true }).ok).toBe(false);
    expect(judge('GET', '/items/1/delete', { nav: true }).ok).toBe(false);
    expect(judge('GET', '/checkout', { nav: true }).ok).toBe(true);
    expect(judge('GET', 'https://other.test/', { nav: true }).ok).toBe(false);
    expect(judge('GET', '/logout', { nav: true, policy: { allow: ['session'] } }).ok).toBe(true);
  });

  it('understands GraphQL and RPC bodies', () => {
    const gql = (query: string) => JSON.stringify({ query });
    expect(judge('POST', '/graphql', { body: gql('query { deletedItems { id } }'), guarded: true }).ok).toBe(true);
    expect(judge('POST', '/graphql', { body: gql('{ me { id } }'), policy: { mode: 'strict' } }).ok).toBe(true);
    expect(judge('POST', '/graphql', { body: gql('mutation { deleteItem(id: 1) { id } }') })).toMatchObject({ ok: false, risk: 'delete' });
    expect(judge('POST', '/graphql', { body: gql('mutation M { x: removeItem(id: 1) { id } }') }).ok).toBe(false);
    expect(judge('POST', '/graphql', { body: gql('mutation { addItem { id } }') }).ok).toBe(true);
    expect(judge('POST', '/graphql', { body: `[${gql('{ a }')},${gql('mutation { deleteItem }')}]` }).ok).toBe(false);
    expect(judge('POST', '/graphql', { body: '[]', guarded: true }).ok).toBe(false);
    expect(judge('POST', '/rpc', { body: '{"method":"user.delete"}' }).ok).toBe(false);
    expect(judge('POST', '/rpc', { body: '_method=delete&id=1' }).ok).toBe(false);
    expect(judge('POST', '/notes', { body: '{"text":"please delete me"}' }).ok).toBe(true);
  });

  it('aborts every state change when guarded or strict', () => {
    fc.assert(
      fc.property(fc.constantFrom('POST', 'PUT', 'PATCH', 'DELETE'), fc.webPath(), (m, p) => {
        expect(judge(m, p, { guarded: true }).ok).toBe(false);
        expect(judge(m, p, { policy: { mode: 'strict', allow: [...RISKS] } }).ok).toBe(false);
      }),
    );
  });

  it('applies origin rules exactly', () => {
    const allowOrigins = ['http://localhost:4000'];
    expect(judge('POST', 'http://localhost:4000/x').ok).toBe(false);
    expect(judge('POST', 'http://localhost:4000/x', { policy: { allowOrigins } }).ok).toBe(true);
    expect(judge('POST', 'http://localhost:4000.evil.test/x', { policy: { allowOrigins } }).ok).toBe(false);
    expect(judge('GET', 'https://cdn.test/a.js', { policy: { thirdParty: 'block' } }).ok).toBe(false);
    expect(judge('POST', 'https://other.test/x', { policy: { allow: [...RISKS] } }).ok).toBe(false);
    expect(judgeRequest({ method: 'GET', url: 'nonsense' }, O, policy(), false).ok).toBe(false);
  });
});

describe('target authorisation', () => {
  it.each([
    'http://localhost:3000',
    'http://127.0.0.1',
    'http://127.9.9.9',
    'http://[::1]:80/',
    'http://app.localhost',
    'https://staging.shop.test/x',
  ])('accepts %s', (u) => expect(checkTarget(u, ['staging.shop.test']).ok).toBe(true));
  it.each([
    'https://example.com',
    'http://localhost.evil.test',
    'http://127.0.0.1.evil.test',
    'http://sub.staging.shop.test',
    'http://staging.shop.test.evil.test',
    'http://10.0.0.1',
    'http://169.254.169.254/latest',
    'http://user:pw@localhost',
    'ftp://localhost',
    'file:///etc/passwd',
    'nope',
  ])('refuses %s', (u) => expect(checkTarget(u, ['staging.shop.test']).ok).toBe(false));
  it('knows loopback', () => {
    expect(isLoopback('LOCALHOST')).toBe(true);
    expect(isLoopback('127.evil')).toBe(false);
    expect(isLoopback('128.0.0.1')).toBe(false);
  });
});
