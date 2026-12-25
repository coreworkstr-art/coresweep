import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { completenessOf, Ledger } from '../../src/core/ledger.js';
import { configSchema } from '../../src/core/schema.js';
import type { Device } from '../../src/mobile/driver.js';
import { judgeControl, MobileExplorer, runMobileScenario } from '../../src/mobile/run.js';
import { controlsOf, parseSource, walk } from '../../src/mobile/source.js';
import { runAll } from '../../src/run.js';
import { parseScenario } from '../../src/scenario/schema.js';
import { LateError } from '../../src/web/session.js';

// Regression cases for the audit findings about native apps. They run against
// a stand-in for the device, which keeps a list of everything that was done.

const APP = 'my.app';
let row = 0;
const node = (type: string, attrs: Record<string, string>, inner = '') => {
  const y = (row++ % 7) * 100;
  const all = { package: APP, bounds: `[0,${y}][300,${y + 90}]`, ...attrs };
  return `<a.${type} ${Object.entries(all)
    .map(([k, v]) => `${k}="${v}"`)
    .join(' ')}>${inner}</a.${type}>`;
};
const button = (text: string, over: Record<string, string> = {}) => node('Button', { text, clickable: 'true', ...over });
const page = (title: string, ...inner: string[]) =>
  `<hierarchy>${node('TextView', { text: title, bounds: '[0,0][90,20]' })}${inner.join('')}</hierarchy>`;

interface World {
  platform?: 'android' | 'ios';
  pages: Record<string, string>;
  /** Next page for a tap on a label. */
  links?: Record<string, string>;
  /** App in front of each page, if it is not the tested one. */
  front?: Record<string, string>;
}

function phone({ platform = 'android', pages, links = {}, front = {} }: World) {
  const [home = ''] = Object.keys(pages);
  let at = home;
  const did: string[] = [];
  const tree = () => parseSource(pages[at] ?? '');
  const labelOf = (id: string) => id.slice(id.indexOf(':') + 1);
  const device = {
    platform,
    appId: APP,
    density: 1,
    size: { width: 400, height: 800 },
    crashes: async () => [],
    alive: async () => true,
    foreground: async () => front[at] ?? APP,
    wipe: async () => {
      did.push('wipe');
    },
    restart: async (on?: boolean) => {
      did.push('wipe');
      if (on !== undefined) did.push(on ? 'online' : 'offline');
      at = home;
    },
    settle: async () => tree(),
    source: async () => tree(),
    activity: async () => 'x.Main',
    resolve: async (locators: string[]) => {
      for (const l of locators) {
        const text = /@text=['"](.*?)['"]/.exec(l)?.[1] ?? /^accessibility id=(.*)$/.exec(l)?.[1];
        if (text) return `id:${text}`;
      }
      return `id:${locators.at(-1)}`;
    },
    click: async (id: string) => {
      did.push(`tap ${labelOf(id)}`);
      at = links[labelOf(id)] ?? at;
    },
    back: async () => {
      at = home;
    },
    text: async (id: string) => labelOf(id),
    online: async (on: boolean) => {
      did.push(on ? 'online' : 'offline');
      return platform === 'android';
    },
    background: async () => {},
    swipe: async () => {},
    screenshot: async () => Buffer.from(''),
  } as unknown as Device;
  return { device, did, taps: () => did.filter((d) => d.startsWith('tap')) };
}

const config = (network: 'on' | 'off' = 'off', over: object = {}, platform = 'android') =>
  configSchema.parse({ ...over, mobile: { platform, app: 'x.apk', network } });

async function inDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'coresweep-'));
  try {
    return await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const explore = (world: World, cfg = config()) =>
  inDir(async (dir) => {
    const { device, taps } = phone(world);
    const ledger = new Ledger();
    const x = new MobileExplorer(device, cfg, ledger, dir, () => {}, undefined, 1);
    await x.run();
    return { ledger, taps: taps(), gaps: [...x.gaps], entry: (name: string) => ledger.entries().find((e) => e.element.name === name) };
  });

const play = (world: World, steps: string, cfg = config(), ledger?: Ledger) =>
  inDir(async (dir) => {
    const p = phone(world);
    const result = await runMobileScenario(parseScenario(`name: t\nsteps:\n${steps}`), 'x.yaml', p.device, cfg, dir, ledger);
    return { ...result, taps: p.taps(), did: p.did };
  });

describe('a control is judged by everything it says', () => {
  const [control] = controlsOf(parseSource(page('A', button('Delete account', { 'content-desc': 'Continue' }))), 'android', '/a', APP);
  it('also by the text that its description hides', async () => {
    if (!control) throw new Error('no control');
    expect(control.element.name).toBe('Continue');
    expect(judgeControl(control, config().policy, false)).toMatchObject({ verdict: 'block', risk: 'delete' });
    const r = await explore({ pages: { home: page('Home', button('Delete account', { 'content-desc': 'Continue' })) } });
    expect(r.taps).toEqual([]);
    expect(r.entry('Continue')).toMatchObject({ status: 'blocked', risk: 'delete' });
  });
  it('and by the text of its parts', () => {
    const card = page('A', node('ViewGroup', { clickable: 'true', 'content-desc': 'Card' }, node('TextView', { text: 'Pay now' })));
    const [c] = controlsOf(parseSource(card), 'android', '/a', APP);
    expect(c && judgeControl(c, config().policy, false)).toMatchObject({ verdict: 'block', risk: 'payment' });
  });
  it('and by another control in its middle, which would get the tap', () => {
    const verdict = (bounds: string, text = 'Delete account', over = {}, connected = true) => {
      const inner = button(text, { bounds, ...over });
      const card = node('ViewGroup', { clickable: 'true', 'content-desc': 'Details', bounds: '[0,0][300,300]' }, inner);
      const c = controlsOf(parseSource(page('A', card)), 'android', '/a', APP).find((x) => x.element.name === 'Details');
      return c && judgeControl(c, config().policy, connected).verdict;
    };
    const middle = '[100,100][200,200]';
    for (const text of ['Submit', 'OK', 'Save']) expect(verdict(middle, text), text).toBe('block');
    expect(verdict(middle, 'Save', {}, false)).toBe('act');
    expect(verdict(middle, 'Delete account', { 'content-desc': 'Continue' }, false)).toBe('block');
    expect(verdict('[100,100][200,200]')).toBe('block');
    expect(verdict('[200,0][300,60]')).toBe('act');
  });
});

describe('unclear controls while the device is connected', () => {
  const pages = { home: page('Home', button('OK'), button('Submit'), button('Details')), two: page('Two') };
  const links = { Details: 'two', OK: 'two', Submit: 'two' };
  it('are left alone online, and used offline', async () => {
    const on = await explore({ pages, links }, config('on'));
    expect(on.taps).toEqual(['tap Details']);
    for (const n of ['OK', 'Submit']) expect(on.entry(n)).toMatchObject({ status: 'blocked', risk: 'unknown' });
    const off = await explore({ pages, links });
    expect(off.taps).toEqual(expect.arrayContaining(['tap OK', 'tap Submit', 'tap Details']));
    const allowed = await explore({ pages, links }, config('on', { policy: { allow: ['unknown'] } }));
    expect(allowed.taps).toEqual(expect.arrayContaining(['tap OK', 'tap Submit']));
  });
  it('are always left alone on iOS, whatever the setting says', async () => {
    const el = (type: string, label: string, y: number) =>
      `<XCUIElementType${type} type="x" label="${label}" name="${label}" x="0" y="${y}" width="300" height="60"/>`;
    const ios = `<AppiumAUT>${el('StaticText', 'Home', 0)}${el('Button', 'OK', 100)}${el('Button', 'Submit', 200)}</AppiumAUT>`;
    const r = await explore({ platform: 'ios', pages: { home: ios } }, config('off', {}, 'ios'));
    expect(r.taps).toEqual([]);
    expect(r.entry('OK')).toMatchObject({ status: 'blocked' });
  });
  it('also in scenarios', async () => {
    for (const n of ['OK', 'Submit']) {
      const r = await play({ pages, links }, `  - tap: ${n}`, config('on'));
      expect(r.error).toMatch(/Safety policy stopped this step/);
      expect(r.taps).toEqual([]);
      expect((await play({ pages, links }, `  - tap: ${n}`)).taps).toEqual([`tap ${n}`]);
    }
  });
});

describe('the connection in scenarios', () => {
  const world = { pages: { home: page('Home', button('Details')) } };
  it('stays off unless a person has set it to on', async () => {
    const r = await play(world, '  - offline: true\n  - offline: false\n  - tap: Details');
    expect(r.error).toMatch(/stays offline because mobile.network is "off"/);
    expect(r.did).not.toContain('online');
    expect(r.taps).toEqual([]);
  });
  it('can be cut and restored when it is on, and starts as configured', async () => {
    const r = await play(world, '  - offline: true\n  - offline: false', config('on'));
    expect(r.error).toBeUndefined();
    expect(r.did).toEqual(['wipe', 'online', 'offline', 'online']);
    expect((await play(world, '  - tap: Details')).did[1]).toBe('offline');
  });
  it('lets an unclear control through while it is cut', async () => {
    const pages = { home: page('Home', button('OK')) };
    expect((await play({ pages }, '  - offline: true\n  - tap: OK', config('on'))).taps).toEqual(['tap OK']);
  });
  it('does not come back while such a tap waits to be sent', async () => {
    const pages = { home: page('Home', button('OK'), button('Details')) };
    const steps = (name: string) => `  - offline: true\n  - tap: ${name}\n  - offline: false`;
    const r = await play({ pages }, steps('OK'), config('on'));
    expect(r.error).toMatch(/stays offline, because the app could now send/);
    expect(r.did.at(-1)).toBe('tap OK');
    expect((await play({ pages }, steps('Details'), config('on'))).did.at(-1)).toBe('online');
    const allowed = await play({ pages }, steps('OK'), config('on', { policy: { allow: ['unknown'] } }));
    expect(allowed.did.at(-1)).toBe('online');
  });
});

describe('a text in a card stands for the card', () => {
  const card = (name: string) =>
    page(
      'Home',
      node('ViewGroup', { clickable: 'true' }, `${node('TextView', { text: name })}${node('TextView', { text: 'Basic plan' })}`),
    );
  it('so its other texts count as well', async () => {
    const r = await play({ pages: { home: card('Delete account') } }, '  - tap: Basic plan');
    expect(r.error).toMatch(/Safety policy stopped this step/);
    expect(r.taps).toEqual([]);
    expect((await play({ pages: { home: card('Details') } }, '  - tap: Basic plan')).taps).toHaveLength(1);
  });
  it('and a text without a control is judged itself', async () => {
    const pages = { home: page('Home', node('TextView', { text: 'Pay now' })) };
    expect((await play({ pages }, '  - tap: Pay now')).error).toMatch(/Safety policy/);
  });
});

describe('controls of other apps', () => {
  const foreign = { package: 'com.other' };
  it('are neither listed nor touched', async () => {
    const pages = { home: page('Home', button('Details'), button('Uninstall me', foreign)) };
    const r = await explore({ pages });
    expect(r.ledger.entries().map((e) => e.element.name)).toEqual(['Details']);
    const s = await play({ pages }, '  - tap: Uninstall me');
    expect(s.error).toMatch(/belongs to com.other|not found/);
    expect(s.taps).toEqual([]);
  });
  it('get no tap when another app has come to the front', async () => {
    const world: World = { pages: { home: page('Home', button('Details')) }, front: { home: 'com.other' } };
    expect((await explore(world)).taps).toEqual([]);
    const s = await play(world, '  - tap: Details');
    expect(s.error).toMatch(/com.other is in front of the app/);
    expect(s.taps).toEqual([]);
  });
  it('and nothing counts as hidden then', async () => {
    const world: World = { pages: { home: page('Home') }, front: { home: 'com.other' } };
    expect((await play(world, '  - expect: { hidden: Error }')).status).toBe('failed');
  }, 15_000);
});

describe('what a scenario confirms', () => {
  const pages = { home: page('Home', button('Details'), button('Other')), two: page('Two') };
  const status = async (steps: string) => {
    const ledger = new Ledger();
    const [c] = controlsOf(parseSource(pages.home), 'android', '/Main/home', APP);
    if (!c) throw new Error('no control');
    ledger.add(c.element);
    ledger.close(c.element.id, 'skipped', 'limit');
    const r = await play({ pages, links: { Details: 'two' } }, steps, config(), ledger);
    expect(r.status).toBe('passed');
    return ledger.entries()[0]?.status;
  };
  it('needs an expectation after the step', async () => {
    expect(await status('  - tap: Details\n  - expect: { visible: Two }')).toBe('verified');
    expect(await status('  - expect: { visible: Home }\n  - tap: Details')).toBe('skipped');
    expect(await status('  - expect: { enabled: Details }')).toBe('skipped');
  });
});

describe('what was not tested', () => {
  it('is named when the limit of screens is reached', async () => {
    const pages = { home: page('Home', button('Details')), two: page('Two', button('More')) };
    const links = { Details: 'two' };
    const cut = await explore({ pages, links }, config('off', { budget: { maxScreens: 1 } }));
    expect(cut.gaps).toEqual(['Screen not tested: /Main/two (limit of 1 screens)']);
    expect(completenessOf(cut.ledger.entries(), cut.gaps.length > 0)).toBe('incomplete');
    const exact = await explore({ pages, links }, config('off', { budget: { maxScreens: 2 } }));
    expect(exact.gaps).toEqual([]);
  });
  it('is named when a run is cancelled between scenarios', async () => {
    const s = (name: string) => ({ file: `${name}.yaml`, scenario: parseScenario(`name: ${name}\nsteps:\n  - back: true`) });
    const passed = { name: 'a', file: 'a', status: 'passed' as const, durationMs: 1, healed: [], evidence: [] };
    const abort = new AbortController();
    const after = await runAll([s('a'), s('b'), s('c')], abort.signal, async () => {
      abort.abort();
      return passed;
    });
    expect(after.results).toHaveLength(1);
    expect(after.gaps).toHaveLength(2);
    const during = await runAll([s('a')], undefined, async () => {
      throw new LateError('', true);
    });
    expect(during).toEqual({ results: [], gaps: ['Scenario not completed: a (run was cancelled)'] });
  });
});

it('the stand-in builds real trees', () => {
  expect(walk(parseSource(page('A', button('B')))).filter((n) => n.attrs.package === APP)).toHaveLength(2);
});
