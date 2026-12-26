import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { connectEditor, EDITORS, initProject, PACKAGE } from '../../src/commands.js';
import { authorizedHosts, inside, loadConfig } from '../../src/config.js';
import { hashTree, verifyTree } from '../../src/core/integrity.js';
import { decide, judgeRequest } from '../../src/core/policy.js';
import { type Config, configSchema, type Report } from '../../src/core/schema.js';
import { compare, reportToPlaywright, scenarioToPlaywright } from '../../src/export.js';
import { boxOf, controlsOf, parseSource, screenName, scrollArea, signature, walk } from '../../src/mobile/source.js';
import { esc, toJunit, toMarkdown, toSarif } from '../../src/report/formats.js';
import { toHtml } from '../../src/report/html.js';
import { parseAuthority, permitted, startProxy } from '../../src/sandbox/proxy.js';
import { plan } from '../../src/sandbox/run.js';
import { type Fingerprint, heal } from '../../src/scenario/heal.js';
import { expand, parseScenario } from '../../src/scenario/schema.js';
import { VERSION } from '../../src/version.js';
import { tabKey, UNASKED } from '../../src/web/checks.js';
import { extremeValue, formCases, invalidValue, PROBE, validValue } from '../../src/web/values.js';

const tmp = mkdtempSync(join(tmpdir(), 'coresweep-unit-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const EVIL = '</script><script>alert(1)</script>"\'><img src=x onerror=alert(1)> @team ](http://evil.test) | x';
const evilReport = (): Report =>
  ({
    schemaVersion: 1,
    tool: { name: 'coresweep', version: VERSION },
    target: 'http://localhost:1',
    platform: 'web',
    browser: 'chromium',
    isolation: 'none',
    startedAt: '2030-01-01T00:00:00.000Z',
    durationMs: 1000,
    verdict: 'fail',
    completeness: 'complete',
    screens: ['/'],
    counts: { pending: 0, verified: 0, exercised: 0, failed: 1, blocked: 0, unreachable: 0, skipped: 0 },
    entries: [
      {
        element: {
          id: 'aaaaaaaaaaaaaaaa',
          platform: 'web',
          screen: '/',
          role: 'button',
          name: EVIL,
          locators: ['x'],
          frame: '',
          context: EVIL,
          group: 'g',
          disabled: false,
        },
        status: 'failed',
        reason: EVIL,
        effects: [],
        findings: ['f1'],
        path: [{ action: 'goto', value: '/', label: 'Open /' }],
      },
    ],
    findings: [
      {
        id: 'f1',
        rule: 'uncaught-error',
        severity: 'high',
        title: EVIL,
        detail: `${EVIL}\u0000`,
        screen: '/',
        elementId: 'aaaaaaaaaaaaaaaa',
        steps: [
          { action: 'goto', value: '/', label: 'Open /' },
          { action: 'click', locators: [EVIL], label: EVIL },
        ],
        evidence: [],
        occurrences: 1,
      },
    ],
    scenarios: [{ name: EVIL, file: 'x.yaml', status: 'failed', durationMs: 1, error: EVIL, healed: [EVIL], evidence: [] }],
    blockedRequests: [],
    gaps: [],
    notes: [EVIL],
    chain: 'c'.repeat(64),
  }) as unknown as Report;

describe('reports with hostile content', () => {
  it('HTML contains no markup from the page and forbids foreign scripts', () => {
    const html = toHtml(evilReport());
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>alert(1)');
    expect(html).toMatch(/Content-Security-Policy.*default-src 'none'/);
  });
  it('Markdown cannot mention people, link or break the table', () => {
    const md = toMarkdown(evilReport());
    expect(md).not.toMatch(/@team/);
    expect(md).not.toMatch(/http:\/\/evil/);
    expect(md).not.toContain('<img');
    for (const row of md.split('\n').filter((l) => l.startsWith('| high'))) expect(row.replace(/\\\|/g, '').split('|')).toHaveLength(6);
  });
  it('JUnit is well formed', () => {
    const xml = toJunit(evilReport());
    expect(xml).not.toContain('\u0000');
    expect(xml).toMatch(/tests="2" failures="2"/);
    expect(walk(parseSource(xml)).filter((n) => n.type === 'testcase')).toHaveLength(2);
  });
  it('SARIF carries a stable fingerprint', () => {
    expect(toSarif(evilReport())).toMatchObject({
      version: '2.1.0',
      runs: [{ results: [{ ruleId: 'uncaught-error', level: 'error', partialFingerprints: { coresweep: 'f1' } }] }],
    });
  });
  it('escaping leaves no special character for any input', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary' }), (s) => {
        expect(esc(s)).not.toMatch(/[<>"']/);
      }),
    );
  });
});

const scenario = (steps: string) => parseScenario(`name: ${JSON.stringify(EVIL)}\nsteps:\n${steps.replace(/^/gm, '  ')}`);
describe('exported Playwright code', () => {
  it('stays one test whatever the names contain', () => {
    const evil = JSON.stringify(`"); process.exit(1); ("${EVIL}\n*/`);
    const code = scenarioToPlaywright(
      scenario(
        `- goto: /\n- click: ${evil}\n- fill: { target: ${evil}, value: "a\${env.CORESWEEP_X}b" }\n- mock: { path: /x, json: { a: ${evil} } }\n- expect: { noErrors: true }`,
      ),
    );
    expect(code).toContain('.fill("a" + process.env.CORESWEEP_X! + "b")');
    // Outside of string literals the payload must not exist.
    const bare = code.replace(/"(?:[^"\\]|\\.)*"/g, '""');
    expect(bare).not.toContain('process.exit');
    expect(bare).not.toContain('alert(1)');
    expect(bare.match(/^test\(/gm)).toHaveLength(1);
  });
  it('turns findings into regression tests', () => {
    const code = reportToPlaywright(evilReport());
    expect(code).toContain('regression f1: uncaught-error on /');
    expect(code.split('\n').find((l) => l.startsWith('// </script>'))).toBeDefined();
  });
  it('refuses mobile steps', () => expect(() => scenarioToPlaywright(scenario('- swipe: up'))).toThrow(/only exists for mobile/));
  it('compares runs', () => {
    const [a, b] = [evilReport(), evilReport()];
    b.findings = [];
    b.entries = [];
    expect(compare(a, b)).toMatchObject({ newFindings: [], fixedFindings: [{ id: 'f1' }], newControls: [] });
    expect(compare(a, b).lostControls).toHaveLength(1);
  });
});

describe('scenario files', () => {
  it('names the step that is wrong', () => {
    expect(() => parseScenario('name: x\nsteps:\n  - goto: /\n  - clik: Save')).toThrow(/step 2.*unknown action/);
    expect(() => parseScenario('name: x\nsteps: []')).toThrow();
    expect(() => parseScenario(`name: ${'x'.repeat(200_001)}`)).toThrow(/larger than/);
  });
  it('resists alias bombs', () => {
    const bomb = `a: &a [x,x,x,x,x,x,x,x,x]\n${'bcdefg'
      .split('')
      .map((c, i) => `${c}: &${c} [${Array(9).fill(`*${'abcdef'[i]}`)}]`)
      .join('\n')}`;
    expect(() => parseScenario(bomb)).toThrow();
  });
  it('reads only its own variables', () => {
    const secrets = new Set<string>();
    expect(expand('${env.CORESWEEP_A}!', { CORESWEEP_A: 'value' }, secrets)).toBe('value!');
    expect([...secrets]).toEqual(['value']);
    expect(() => expand('${env.GITHUB_TOKEN}', { GITHUB_TOKEN: 'x' }, secrets)).toThrow(/may only read/);
    expect(() => expand('${env.CORESWEEP_B}', {}, secrets)).toThrow(/not set/);
  });
});

describe('self-healing', () => {
  const print = (o: Partial<Fingerprint>): Fingerprint => ({
    role: 'button',
    name: 'Save changes',
    hook: '',
    landmark: 'main',
    context: 'profile settings',
    path: 'form>button',
    ...o,
  });
  it('follows a renamed control', () => {
    const match = { print: print({ name: 'Save all changes' }) };
    expect(heal(print({}), [match, { print: print({ name: 'Cancel', path: 'form>a', role: 'link' }) }])?.match).toBe(match);
  });
  it('declines when two candidates are equally good or none is close', () => {
    expect(heal(print({}), [{ print: print({}) }, { print: print({}) }])).toBeUndefined();
    expect(
      heal(print({}), [{ print: print({ name: 'Delete account', landmark: 'footer', context: 'danger', path: 'a' }) }]),
    ).toBeUndefined();
    expect(heal(print({}), [{ print: print({ role: 'textbox' }) }])).toBeUndefined();
    expect(heal(print({}), [])).toBeUndefined();
  });
});

const field = (o: object) =>
  ({
    selector: 's',
    type: 'text',
    name: '',
    autocomplete: '',
    label: '',
    min: '',
    max: '',
    minLength: -1,
    maxLength: -1,
    options: [],
    required: false,
    ...o,
  }) as never;
describe('form values', () => {
  it.each([
    [{ type: 'email' }, 'sweep@example.com'],
    [{ label: 'E-mail' }, 'sweep@example.com'],
    [{ type: 'number', min: '5' }, '5'],
    [{ type: 'number', max: '0' }, '0'],
    [{ type: 'number' }, '1'],
    [{ type: 'date', min: '2031-01-01' }, '2031-01-01'],
    [{ type: 'select', options: ['', 'a'] }, 'a'],
    [{ label: 'Phone' }, '+12025550123'],
    [{ maxLength: 3 }, 'Swe'],
    [{ minLength: 12 }, 'Sweep testxx'],
    [{ type: 'time' }, '10:30'],
    [{ type: 'color' }, '#336699'],
    [{ type: 'url' }, 'https://example.com/'],
    [{ label: 'Quantity' }, '1'],
  ])('valid value for %j is %s', (f, v) => expect(validValue(field(f))).toBe(v));
  it.each([
    [{ type: 'email' }, 'not-an-email'],
    [{ type: 'number', min: '1' }, '0'],
    [{ type: 'number', max: '9' }, '10'],
    [{ minLength: 8 }, 'xxxxxxx'],
    [{}, undefined],
    [{ type: 'number' }, undefined],
    [{ type: 'url' }, 'not a url'],
  ])('invalid value for %j is %s', (f, v) => expect(invalidValue(field(f))).toBe(v));
  it('respects maxLength in every case', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 60 }), (maxLength) => {
        const f = field({ maxLength });
        for (const c of formCases([f])) for (const v of c.values.values()) expect(v.length).toBeLessThanOrEqual(maxLength);
        expect(extremeValue(f).length).toBeLessThanOrEqual(maxLength);
      }),
    );
  });
  it('expects rejection only where the form states a rule', () => {
    expect(formCases([field({})]).filter((c) => c.mustReject)).toEqual([]);
    expect(
      formCases([field({ required: true, type: 'email' })])
        .filter((c) => c.mustReject)
        .map((c) => c.name),
    ).toEqual(['empty', 'invalid']);
    expect(
      formCases([field({})])
        .find((c) => c.name === 'markup')
        ?.values.get('s'),
    ).toBe(PROBE);
  });
});

const ANDROID = `<?xml version='1.0' encoding='UTF-8'?>
<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]>
<hierarchy rotation="0"><android.widget.LinearLayout package="dev.app" bounds="[0,0][1080,2000]">
<android.widget.TextView package="dev.app" text="Order 42" bounds="[0,10][500,60]"/>
<android.widget.Button package="dev.app" text="Save &amp; close &#x1F600;" clickable="true" enabled="true" bounds="[0,100][200,300]"/>
<android.widget.Button package="dev.app" text="Off" clickable="true" enabled="false" bounds="[0,300][200,400]"/>
<android.widget.FrameLayout package="dev.app" clickable="true" bounds="[0,400][900,600]"><android.widget.TextView package="dev.app" text="Row title"/><android.widget.Button package="dev.app" text="Inner" clickable="true" bounds="[1,1][99,99]"/></android.widget.FrameLayout>
<android.widget.EditText package="dev.app" text="typed" hint="Name" resource-id="dev.app:id/name" clickable="true" bounds="[0,600][900,700]"/>
<android.widget.Switch package="dev.app" text="Wifi" checkable="true" checked="true" clickable="true" bounds="[0,700][900,800]"/>
<android.widget.ImageButton package="com.android.systemui" clickable="true" bounds="[0,0][99,99]"/>
</android.widget.LinearLayout></hierarchy>`;

describe('native screens', () => {
  const root = parseSource(ANDROID);
  const controls = controlsOf(root, 'android', '/main');
  it('lists controls with the name a user sees', () => {
    expect(controls.map((c) => `${c.element.role} ${c.element.name}`)).toEqual([
      'button Save & close 😀',
      'button Off',
      'button Row title',
      'button Inner',
      'textbox Name',
      'switch Wifi',
    ]);
    expect(controls.find((c) => c.element.name === 'Off')?.element.disabled).toBe(true);
    expect(controls.find((c) => c.element.role === 'switch')?.checked).toBe(true);
    expect(controls.find((c) => c.element.role === 'textbox')?.element.locators[0]).toBe('id=dev.app:id/name');
  });
  it('names screens without volatile numbers', () => expect(screenName(root, 'android', '.MainActivity')).toBe('/MainActivity/order-#'));
  it('reads bounds of both platforms', () => {
    expect(boxOf(controls[0] ? (walk(root).find((n) => n.attrs.text === 'Off') as never) : root)).toEqual({
      x: 0,
      y: 300,
      width: 200,
      height: 100,
    });
    expect(boxOf({ type: 'x', children: [], attrs: { x: '1', y: '2', width: '3', height: '4' } })).toEqual({
      x: 1,
      y: 2,
      width: 3,
      height: 4,
    });
  });
  it('ignores the status bar when comparing screens', () => {
    expect(signature(parseSource(ANDROID.replace('package="com.android.systemui"', 'package="com.android.systemui" text="12:01"')))).toBe(
      signature(root),
    );
    expect(signature(parseSource(ANDROID.replace('Row title', 'Changed')))).not.toBe(signature(root));
  });
  it('reads the question that a dialog button answers', () => {
    const dialog = parseSource(
      '<h><android.widget.FrameLayout><a><android.widget.TextView text="Clean up"/><s><android.widget.TextView text="Delete all trees?"/></s></a><p><android.widget.Button text="Keep" clickable="true"/><android.widget.Button text="OK" clickable="true"/></p></android.widget.FrameLayout></h>',
    );
    const [keep, ok] = controlsOf(dialog, 'android', '/x').map((c) => decide(c.element, configSchema.parse({}).policy).verdict);
    expect([keep, ok]).toEqual(['act', 'block']);
  });
  it('scrolls only the main area', () => {
    const node = (h: number) => parseSource(`<h><s scrollable="true" bounds="[0,0][100,${h}]"/></h>`);
    expect(scrollArea(node(900), 1000)?.height).toBe(900);
    expect(scrollArea(node(200), 1000)).toBeUndefined();
  });
  it('understands iOS', () => {
    const ios = parseSource(
      '<AppiumAUT><XCUIElementTypeNavigationBar name="Settings"/><XCUIElementTypeSwitch label="Sounds" value="1" x="0" y="0" width="51" height="31"/><XCUIElementTypeButton name="done-btn" label="Done" x="0" y="0" width="60" height="44"/><XCUIElementTypeSecureTextField label="Password" x="0" y="0" width="60" height="44"/></AppiumAUT>',
    );
    const c = controlsOf(ios, 'ios', '/x');
    expect(c.map((x) => [x.element.role, x.element.name, x.checked])).toEqual([
      ['switch', 'Sounds', true],
      ['button', 'Done', false],
      ['textbox', 'Password', false],
    ]);
    expect(c[2]?.element.inputType).toBe('password');
    expect(screenName(ios, 'ios', 'app')).toBe('/app/settings');
  });
  it('never hangs or throws on broken input', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 400 }), (s) => {
        walk(parseSource(`<a>${s}<b x="${s}">`));
      }),
      { numRuns: 300 },
    );
    const start = performance.now();
    parseSource(`<a ${'x="'.repeat(20_000)}`);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe('sandbox', () => {
  const config: Config = configSchema.parse({ url: 'http://localhost:3000/start' });
  const p = plan('id', 'runner', 'app', '/proj', config, { port: 3000, allowHosts: [] });
  it('gives no container a way to the internet or to the host', () => {
    expect(p.network).toContain('--internal');
    expect(p.proxy).toBeUndefined();
    for (const c of [p.app, p.runner]) {
      expect(c.join(' ')).toContain('--cap-drop ALL --security-opt no-new-privileges');
      expect(c).not.toContain('-p');
      expect(c.join(' ')).not.toMatch(/docker\.sock|--privileged|--network host/);
    }
    expect(p.runner).toContain('--read-only');
    expect(p.runner.join(' ')).toContain('source=/proj,target=/work,readonly');
    expect(p.runner.at(-1)).toBe('http://app-under-test:3000/start');
  });
  it('refuses paths that would add mount options', () => {
    const evil = { ...config, output: '/proj/out,source=/' };
    expect(() => plan('id', 'r', 'a', '/proj', evil, { port: 1, allowHosts: [] })).toThrow(/commas/);
    expect(() => plan('id', 'r', 'a', '/a,b', config, { port: 1, allowHosts: [] })).toThrow(/commas/);
  });
  it('passes on names of variables, never their values or foreign ones', () => {
    process.env.CORESWEEP_UNIT_SECRET = 'hush-hush';
    process.env.CORESWEEP_HOME = '/x';
    const args = plan('id', 'r', 'a', '/p', config, { port: 1, allowHosts: ['npm.test'] });
    delete process.env.CORESWEEP_UNIT_SECRET;
    delete process.env.CORESWEEP_HOME;
    expect(args.runner).toContain('CORESWEEP_UNIT_SECRET');
    expect(JSON.stringify(args)).not.toContain('hush-hush');
    expect(args.runner).not.toContain('CORESWEEP_HOME');
    expect(args.proxy).toContain('npm.test');
    expect(args.runner.join(' ')).not.toContain('proxy:8080');
  });
  it.each([
    ['a.test:443', true],
    ['a.test:80', true],
    ['a.test:22', false],
    ['b.a.test:443', false],
    ['a.test.evil:443', false],
    ['[::1]:443', false],
    ['169.254.169.254:80', false],
    ['a.test:443:1', false],
    ['', false],
  ])('proxy target %s permitted: %s', (t, ok) => {
    expect(permitted(parseAuthority(t, 443), new Set(['a.test']))).toBe(ok);
  });
  it('proxy refuses tunnels and plain requests to other hosts', async () => {
    let hits = 0;
    const victim = createServer((_, res) => {
      hits += 1;
      res.end('secret');
    });
    await new Promise<void>((r) => victim.listen(0, '127.0.0.1', r));
    const target = `127.0.0.1:${(victim.address() as AddressInfo).port}`;
    const proxy = await startProxy(0, ['allowed.test']);
    const port = (proxy.address() as AddressInfo).port;
    const status = await new Promise((r) =>
      request({ port, host: '127.0.0.1', path: `http://${target}/` }, (res) => {
        res.resume();
        r(res.statusCode);
      }).end(),
    );
    const tunnel = await new Promise<string>((r) => {
      const s = connect(port, '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
      s.once('data', (d) => {
        s.destroy();
        r(String(d));
      });
    });
    proxy.close();
    victim.close();
    expect([status, tunnel.split('\r\n')[0], hits]).toEqual([403, 'HTTP/1.1 403 Forbidden', 0]);
  });
});

describe('GraphQL requests', () => {
  const policy = configSchema.parse({}).policy;
  const judge = (method: string, path: string, query: string) =>
    judgeRequest({ method, url: `http://localhost${path}`, body: JSON.stringify({ query }) }, 'http://localhost', policy, false);
  it('does not let a query-shaped body excuse the address or method', () => {
    expect(judge('POST', '/graphql', 'query { me { id } }').ok).toBe(true);
    expect(judge('POST', '/api/users/delete', '{ a }').ok).toBe(false);
    expect(judge('DELETE', '/graphql', '{ a }').ok).toBe(false);
  });
  it('sees every operation of a mutation', () => {
    expect(judge('POST', '/graphql', 'mutation { rename(id: 1) { id deletedAt } }').ok).toBe(true);
    expect(judge('POST', '/graphql', 'mutation Clean { deleteAll }').ok).toBe(false);
    expect(judge('POST', '/graphql', 'mutation { a: rename(id: 1) { id } b: deleteUser(id: 1) { id } }')).toMatchObject({
      ok: false,
      risk: 'delete',
    });
  });
});

describe('project files', () => {
  it('keeps paths inside the project', () => {
    expect(() => inside(tmp, '../x', 'output')).toThrow(/must stay inside/);
    expect(inside(tmp, 'a/b', 'output')).toBe(join(tmp, 'a', 'b'));
  });
  it('does not follow links out of the project', () => {
    const [project, other] = [join(tmp, 'linked'), join(tmp, 'elsewhere')];
    mkdirSync(project);
    mkdirSync(other);
    symlinkSync(other, join(project, '.coresweep'), 'junction');
    expect(() => inside(project, '.coresweep/run', 'output')).toThrow(/link that leaves it/);
    expect(() => inside(project, '..notes', 'output')).not.toThrow();
  });
  it('rejects unknown keys', () => {
    const dir = join(tmp, 'strict');
    mkdirSync(dir);
    writeFileSync(join(dir, 'coresweep.config.json'), '{"polcy":{}}');
    expect(() => loadConfig(dir)).toThrow();
  });
  it('accepts authorised hosts only as exact names', () => {
    const old = process.env.CORESWEEP_AUTHORIZED_HOSTS;
    process.env.CORESWEEP_AUTHORIZED_HOSTS = 'staging.test';
    try {
      expect(authorizedHosts()).toContain('staging.test');
    } finally {
      if (old === undefined) delete process.env.CORESWEEP_AUTHORIZED_HOSTS;
      else process.env.CORESWEEP_AUTHORIZED_HOSTS = old;
    }
  });
  it('connects every editor with a pinned version', () => {
    const dir = join(tmp, 'editors');
    mkdirSync(dir);
    initProject(dir, undefined, [...EDITORS]);
    for (const f of ['.mcp.json', '.cursor/mcp.json', '.vscode/mcp.json', '.gemini/settings.json', '.zed/settings.json'])
      expect(readFileSync(join(dir, f), 'utf8'), f).toContain(PACKAGE);
    for (const e of ['codex', 'windsurf', 'jetbrains'] as const) expect(connectEditor(dir, e)).toContain(PACKAGE);
    // The plugin and the first command in the README name the same file.
    for (const f of ['.claude-plugin/plugin.json', 'README.md', 'skills/coresweep/SKILL.md'])
      expect(readFileSync(f, 'utf8'), f).toContain(PACKAGE);
    writeFileSync(join(dir, '.mcp.json'), '{ // comment\n}');
    expect(connectEditor(dir, 'claude')).toContain('by hand');
    expect(readFileSync(join(dir, '.mcp.json'), 'utf8')).toContain('// comment');
  });
  it('notices changed, added and missing files', () => {
    const dir = join(tmp, 'tree');
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writeFileSync(join(dir, 'dist', 'a.js'), '1');
    writeFileSync(join(dir, 'dist', 'b.js'), '1');
    const manifest = { algorithm: 'sha256' as const, files: hashTree(dir), tools: 't' };
    expect(verifyTree(dir, manifest, 't').ok).toBe(true);
    expect(verifyTree(dir, manifest, 'other')).toMatchObject({ ok: false, toolsChanged: true });
    writeFileSync(join(dir, 'dist', 'a.js'), '2');
    writeFileSync(join(dir, 'dist', 'c.js'), '1');
    rmSync(join(dir, 'dist', 'b.js'));
    expect(verifyTree(dir, manifest, 't')).toMatchObject({
      ok: false,
      changed: ['dist/a.js'],
      missing: ['dist/b.js'],
      added: ['dist/c.js'],
    });
  });
});

it('reaches every control with the keyboard, which takes another key in Safari on macOS', () => {
  expect(tabKey('webkit', 'darwin')).toBe('Alt+Tab');
  for (const [browser, platform] of [
    ['webkit', 'linux'],
    ['webkit', 'win32'],
    ['chromium', 'darwin'],
    ['firefox', 'darwin'],
  ] as const)
    expect(tabKey(browser, platform)).toBe('Tab');
});

it('only excuses missing files that the browser asked for by itself', () => {
  for (const p of ['/favicon.ico', '/app/favicon-32x32.png', '/main.js.map']) expect(UNASKED.test(p), p).toBe(true);
  for (const p of ['/favicon/help', '/my-favicons', '/map', '/site.map/edit']) expect(UNASKED.test(p), p).toBe(false);
});
