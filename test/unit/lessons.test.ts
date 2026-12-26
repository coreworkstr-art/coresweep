import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { completenessOf, Ledger, verdictOf } from '../../src/core/ledger.js';
import { decide, riskOfText } from '../../src/core/policy.js';
import { configSchema, type LedgerEntry, type Report } from '../../src/core/schema.js';
import { reportToPlaywright } from '../../src/export.js';
import { Device } from '../../src/mobile/driver.js';
import { MobileExplorer } from '../../src/mobile/run.js';
import { controlsOf, hasContent, parseSource, screenName } from '../../src/mobile/source.js';

const { policy } = configSchema.parse({});
const button = (name: string) => decide({ role: 'button', name, context: '', locators: [] }, policy);

// Rules that independent apps taught us. The pages are in test/e2e/field.test.ts.
describe('words that only look dangerous', () => {
  it.each([
    'Drag and Drop',
    'drag-and-drop',
    'drag & drop',
    'Drag n drop',
    'dragdrop',
    '/drag_and_drop',
    'Dropdown',
    'Drop down',
    'drop-down list',
    'Change profile photo. Click or drop an image.',
    'Drop files here',
  ])('lets "%s" pass', (t) => expect(riskOfText(t)).toBeUndefined());
  it.each([
    'Drop table',
    'Drop',
    'Drag and drop, then delete',
    'Dropdown: remove all',
    'Drop image',
    'Drop the file',
    'Click or drop, then delete',
    'backdrop drop',
  ])('still stops at "%s"', (t) => expect(riskOfText(t)).toBe('delete'));
  it('may put a message away, but only with the guard up', () => {
    for (const n of ['dismiss cookie message', 'Close message', 'Hide email'])
      expect(button(n), n).toMatchObject({ verdict: 'guarded', risk: 'send' });
    for (const n of ['Send message', 'Close account', 'Dismiss and delete', 'Do not close, send', 'Closed message'])
      expect(button(n).verdict, n).toBe('block');
  });
});

describe('native apps that start slowly', () => {
  const tree = (pkg: string, inner: string) =>
    parseSource(`<hierarchy><a.FrameLayout package="${pkg}">${inner}</a.FrameLayout></hierarchy>`);
  it('are not mistaken for the home screen or an empty splash screen', () => {
    expect(hasContent(tree('launcher', '<a.TextView package="launcher" text="Email" clickable="true"/>'), 'my.app')).toBe('');
    expect(hasContent(tree('my.app', '<a.View package="my.app"/>'), 'my.app')).toBe('');
    expect(hasContent(tree('my.app', '<a.View package="my.app" content-desc="Welcome"/>'), 'my.app')).toBe('text');
    expect(hasContent(tree('my.app', '<a.View package="my.app" clickable="true"/>'), 'my.app')).toBe('controls');
  });
  it('tell which filter is chosen and keep Turkish titles readable', () => {
    const t = tree(
      'my.app',
      '<a.TextView package="my.app" text="BİLDİRİM" bounds="[0,0][9,9]"/><a.Button package="my.app" text="All" selected="true"/>',
    );
    expect(controlsOf(t, 'android', '/')[0]?.selected).toBe(true);
    expect(screenName(t, 'android', 'x.Main')).toBe('/Main/bildirim');
  });
  it('name the right reason for "share" in Turkish', () => {
    expect(riskOfText('PDF olarak paylaş')).toBe('send');
    expect(riskOfText('Pay now')).toBe('payment');
    for (const t of ['18 yaşından büyüğüm', 'Büyüt', 'Büyük yazı']) expect(riskOfText(t), t).toBeUndefined();
    for (const t of ['Buy', 'Buy now', 'Buying']) expect(riskOfText(t), t).toBe('payment');
  });
});

describe('a device that goes away during the run', () => {
  const tree = parseSource(
    '<hierarchy><a.TextView package="my.app" text="Home" bounds="[0,0][90,20]"/><a.Button package="my.app" text="First" clickable="true" bounds="[0,100][300,300]"/><a.Button package="my.app" text="Second" clickable="true" bounds="[0,400][300,700]"/></hierarchy>',
  );
  const sweep = async (alive: boolean) => {
    let starts = 0;
    const device = {
      platform: 'android',
      appId: 'my.app',
      density: 1,
      size: { width: 400, height: 800 },
      crashes: async () => [],
      restart: async () => {
        starts += 1;
        if (starts > 1) throw new Error('device not found');
      },
      settle: async () => tree,
      source: async () => tree,
      activity: async () => 'x.Main',
      alive: async () => alive,
    } as unknown as Device;
    const dir = mkdtempSync(join(tmpdir(), 'coresweep-'));
    const ledger = new Ledger();
    const x = new MobileExplorer(device, configSchema.parse({}), ledger, dir, () => {});
    try {
      await x.run();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    return { entries: ledger.entries(), notes: [...x.notes] };
  };
  it('never leads to a complete run', async () => {
    const { entries, notes } = await sweep(false);
    expect(entries.map((e) => [e.element.name, e.status, e.reason])).toEqual([
      ['First', 'skipped', 'the connection to the device was lost'],
      ['Second', 'skipped', 'the connection to the device was lost'],
    ]);
    expect(completenessOf(entries)).toBe('incomplete');
    expect(notes.join()).toMatch(/connection to the device was lost/);
  });
  it('is told apart from a control that cannot be operated', async () => {
    const { entries } = await sweep(true);
    expect(entries.map((e) => e.status)).toEqual(['unreachable', 'unreachable']);
    // Nothing was tested, so this must not pass either.
    expect(completenessOf(entries)).toBe('incomplete');
    expect(verdictOf(entries, [], [], 'high')).toBe('incomplete');
  });
});

describe('typing on a device', () => {
  it.each([
    ['android', ['/element/f/click', '/element/f/value']],
    ['ios', ['/element/f/value']],
  ])('gives the field the focus first where the driver does not: %s', async (platform, wanted) => {
    const calls: string[] = [];
    const server = createServer((req, res) => {
      const path = (req.url ?? '').replace(/^\/session\/s/, '');
      if (path.startsWith('/element/')) calls.push(path);
      const value =
        req.url === '/session' ? { sessionId: 's', capabilities: {} } : path.includes('rect') ? { width: 400, height: 800 } : null;
      res.setHeader('content-type', 'application/json').end(JSON.stringify({ value }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address() as AddressInfo;
      const cfg = configSchema.parse({ mobile: { platform, app: 'app.apk' } }).mobile;
      const device = await Device.open(cfg as NonNullable<typeof cfg>, `http://127.0.0.1:${port}`);
      await device.type('f', 'x');
      expect(calls).toEqual(wanted);
    } finally {
      server.close();
    }
  });
});

describe('a session on a new device', () => {
  const open = async (failures: number, message: string) => {
    let asked = 0;
    const server = createServer((req, res) => {
      if (req.url === '/session') asked += 1;
      const fails = req.url === '/session' && asked <= failures;
      const value = fails
        ? { error: 'unknown error', message }
        : req.url === '/session'
          ? { sessionId: 's', capabilities: {} }
          : { width: 400, height: 800 };
      res.writeHead(fails ? 500 : 200, { 'content-type': 'application/json' }).end(JSON.stringify({ value }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address() as AddressInfo;
      const cfg = configSchema.parse({ mobile: { platform: 'android', app: 'app.apk' } }).mobile;
      const error = await Device.open(cfg as NonNullable<typeof cfg>, `http://127.0.0.1:${port}`, 1).then(
        () => '',
        (e) => String(e),
      );
      return { asked, error };
    } finally {
      server.close();
    }
  };
  it('is asked for again until the device knows the keyboard of Appium', async () => {
    const message = 'Unknown input method io.appium.settings/.EmptyIME cannot be enabled for user #0';
    expect(await open(2, message)).toEqual({ asked: 3, error: '' });
    expect(await open(99, message)).toEqual({ asked: 5, error: expect.stringContaining('Unknown input method') });
  });
  it('is not asked for again after any other error', async () => {
    expect(await open(99, 'The app could not be installed')).toEqual({
      asked: 1,
      error: expect.stringContaining('could not be installed'),
    });
  });
});

describe('text in a field when the device is turned', () => {
  /** `empty` tells for which readings after the first one the field looks empty. */
  const sweep = async (empty: (reading: number) => boolean) => {
    const tree = parseSource(
      '<hierarchy><a.TextView package="my.app" text="Home" bounds="[0,0][90,20]"/><a.EditText package="my.app" hint="Search" text="" bounds="[0,100][300,300]"/></hierarchy>',
    );
    let [value, turned, readings] = ['', false, 0];
    const device = {
      platform: 'android',
      appId: 'my.app',
      foreground: async () => 'my.app',
      density: 1,
      size: { width: 400, height: 800 },
      crashes: async () => [],
      restart: async () => {},
      settle: async () => tree,
      source: async () => tree,
      activity: async () => 'x.Main',
      resolve: async () => 'id',
      type: async (_: string, v: string) => {
        value = v;
      },
      clear: async () => {},
      hideKeyboard: async () => {},
      rotate: async () => {
        turned = true;
      },
      text: async () => (turned && empty(readings++) ? '' : value),
      screenshot: async () => Buffer.from(''),
    } as unknown as Device;
    const dir = mkdtempSync(join(tmpdir(), 'coresweep-'));
    const ledger = new Ledger();
    try {
      await new MobileExplorer(device, configSchema.parse({}), ledger, dir, () => {}, undefined, 1).run();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    return ledger.findings().map((f) => f.rule);
  };
  it('is not called lost while the screen is drawn anew', async () => {
    expect(await sweep((n) => n < 2)).toEqual([]);
    expect(await sweep((n) => n < 5)).toEqual([]);
  });
  it('is called lost when it does not come back', async () => {
    expect(await sweep(() => true)).toEqual(['rotation-data-loss']);
  });
});

describe('a native app that reacts late', () => {
  const page = (title: string, button: string) =>
    parseSource(
      `<hierarchy><a.TextView package="my.app" text="${title}" bounds="[0,0][90,20]"/><a.Button package="my.app" text="${button}" clickable="true" bounds="[0,100][300,300]"/></hierarchy>`,
    );
  /** `reacts` tells after how many looks and taps the next page is there. */
  const sweep = async (reacts: (looks: number, taps: number) => boolean) => {
    let [looks, taps] = [0, 0];
    const now = () => (taps && reacts(looks, taps) ? page('Terms', 'Agree') : page('Home', 'Read terms'));
    const device = {
      platform: 'android',
      appId: 'my.app',
      density: 1,
      size: { width: 400, height: 800 },
      crashes: async () => [],
      restart: async () => {
        [looks, taps] = [0, 0];
      },
      settle: async () => {
        if (taps) looks += 1;
        return now();
      },
      source: async () => now(),
      activity: async () => 'x.Main',
      foreground: async () => 'my.app',
      resolve: async () => 'id',
      click: async () => {
        taps += 1;
      },
      background: async () => {},
      back: async () => {},
      screenshot: async () => Buffer.from(''),
    } as unknown as Device;
    const dir = mkdtempSync(join(tmpdir(), 'coresweep-'));
    const ledger = new Ledger();
    try {
      await new MobileExplorer(device, configSchema.parse({}), ledger, dir, () => {}, undefined, 1).run();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    return ledger.entries().find((x) => x.element.name === 'Read terms');
  };
  it('is not called dead', async () => {
    expect(await sweep((looks) => looks >= 1)).toMatchObject({ status: 'exercised', effects: ['opened /Main/terms'] });
    expect(await sweep((looks) => looks >= 3)).toMatchObject({ status: 'exercised', effects: ['reacted late', 'opened /Main/terms'] });
    expect((await sweep((_, taps) => taps >= 2))?.effects[0]).toBe('reacted to a second tap');
  });
  it('is called dead when nothing ever happens', async () => {
    expect((await sweep(() => false))?.status).toBe('failed');
  });
});

describe('steps through set-up screens', () => {
  it('are exported as Playwright code', () => {
    const step = { locators: ['css=x'], label: '' };
    const f = {
      id: 'f',
      rule: 'uncaught-error',
      severity: 'high',
      title: 't',
      detail: '',
      screen: '/',
      elementId: 'e',
      evidence: [],
      occurrences: 1,
      steps: [
        { ...step, action: 'select', value: 'de' },
        { ...step, action: 'check' },
      ],
    };
    const code = reportToPlaywright({ screens: [], entries: [], findings: [f] } as unknown as Report);
    expect(code).toContain('.selectOption("de");');
    expect(code).toContain('.check();');
  });
});

describe('a control that was not reached', () => {
  const run = (reason: string) =>
    completenessOf([
      { status: 'exercised', reason: '' },
      { status: 'unreachable', reason },
    ] as LedgerEntry[]);
  it.each(['could not be operated: Error', 'could not repeat step: Click button "Next"'])('is a gap if the tool failed: %s', (reason) =>
    expect(run(reason)).toBe('incomplete'),
  );
  it.each(['no longer present after a restart', 'covered by "Info"'])('is a result if the app explains it: %s', (reason) =>
    expect(run(reason)).toBe('complete'),
  );
});

describe('a sweep that did not get in', () => {
  const entries = [{ status: 'exercised', reason: '' }] as LedgerEntry[];
  it('is never complete and never passes', () => {
    expect(completenessOf(entries)).toBe('complete');
    expect(completenessOf(entries, true)).toBe('incomplete');
    expect(verdictOf(entries, [], [], 'high')).toBe('pass');
    expect(verdictOf(entries, [], [], 'high', true)).toBe('incomplete');
  });
});

it('exports hover and key steps', () => {
  const steps = [
    { action: 'goto', value: '/', label: '' },
    { action: 'press', value: 'Escape', label: '' },
    { action: 'fill', locators: ['css=#a'], value: 'x', label: '' },
    { action: 'press', locators: ['css=#a'], value: 'Enter', label: '' },
    { action: 'hover', locators: ['css=li'], label: '' },
    { action: 'click', locators: ['css=#b'], label: '' },
  ];
  const finding = {
    id: 'f',
    rule: 'uncaught-error',
    severity: 'high',
    title: 't',
    detail: '',
    screen: '/',
    elementId: 'e',
    steps,
    evidence: [],
  };
  const text = reportToPlaywright({ screens: [], entries: [], findings: [finding] } as unknown as Report);
  const at = [
    'page.keyboard.press("Escape")',
    'locator("css=#a").fill("x")',
    'locator("css=#a").press("Enter")',
    'locator("css=li").hover()',
    'locator("css=#b").click()',
  ].map((l) => text.indexOf(l));
  expect(at.every((n) => n > 0)).toBe(true);
  expect(at).toEqual([...at].sort((a, b) => a - b));
});
