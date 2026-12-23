import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { sameName } from '../../src/core/identity.js';
import { Ledger } from '../../src/core/ledger.js';
import { configSchema } from '../../src/core/schema.js';
import type { Device } from '../../src/mobile/driver.js';
import { MobileExplorer } from '../../src/mobile/run.js';
import { parseSource, type UiNode, walk } from '../../src/mobile/source.js';

// The policy judges one control, and a finger must never land on another one.
// Regression: a swipe that scrolled less than before left the recorded
// position on "Delete orchard".

const screen = (buttons: string[], title = 'Orchard') =>
  `<hierarchy><android.widget.ScrollView scrollable="true" bounds="[0,0][1000,2000]"><android.widget.TextView text="${title}" bounds="[0,0][1000,90]"/>${buttons
    .map(
      (b, i) => `<android.widget.Button text="${b}" clickable="true" enabled="true" bounds="[0,${100 + i * 200}][1000,${290 + i * 200}]"/>`,
    )
    .join('')}</android.widget.ScrollView></hierarchy>`;

/** A page of two views. After a restart the first swipe may get stuck. */
class FakePhone {
  platform = 'android';
  appId = 'dev.test';
  size = { width: 1000, height: 2000 };
  density = 2;
  pressed: string[] = [];
  #view = 0;
  #stuck = 0;
  #launches = 0;
  #done = '';
  constructor(private readonly stuckSwipes: number) {}
  source = async (): Promise<UiNode> =>
    parseSource(this.#view ? screen(['Below the fold'], `End${this.#done}`) : screen(['Delete orchard', 'Buy seeds']));
  settle = () => this.source();
  activity = async () => '.Main';
  foreground = async () => this.appId;
  crashes = async () => [];
  screenshot = async () => undefined;
  background = async () => {};
  back = async () => {};
  restart = async () => {
    this.#view = 0;
    this.#done = '';
    this.#stuck = this.#launches ? this.stuckSwipes : 0;
    this.#launches += 1;
  };
  swipe = async (direction: string) => {
    if (this.#stuck > 0) this.#stuck -= 1;
    else this.#view = direction === 'up' ? 1 : 0;
  };
  /** Looks locators up like Appium: by text, or by position in the page. */
  resolve = async (locators: string[]) => {
    const buttons = walk(await this.source()).filter((n) => n.type.endsWith('.Button'));
    for (const l of locators) {
      const text = /@text='(.+)'/.exec(l)?.[1];
      const at = /Button\[(\d+)\]$/.exec(l)?.[1];
      const hit = text ? buttons.find((b) => b.attrs.text === text) : at ? buttons[Number(at) - 1] : undefined;
      if (hit) return hit.attrs.text;
    }
    return undefined;
  };
  click = async (id: string) => {
    this.pressed.push(id);
    this.#done = ' reached';
  };
}

describe('a mobile control that is not where it was', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coresweep-test-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const sweep = async (stuckSwipes: number) => {
    const phone = new FakePhone(stuckSwipes);
    const ledger = new Ledger();
    const config = configSchema.parse({ mobile: { platform: 'android', app: 'x.apk' } });
    await new MobileExplorer(phone as unknown as Device, config, ledger, dir, () => {}).run();
    return { pressed: phone.pressed, status: ledger.entries().find((e) => e.element.name === 'Below the fold')?.status };
  };

  it.each([0, 1, 2])('is scrolled to again after %i swipes that got stuck', async (n) => {
    const { pressed, status } = await sweep(n);
    expect(new Set(pressed)).toEqual(new Set(['Below the fold']));
    expect(status).toBe('exercised');
  });
  it('is reported as unreachable when it does not come back, and nothing else is pressed', async () => {
    expect(await sweep(99)).toEqual({ pressed: [], status: 'unreachable' });
  });
});

describe('names of a control found by its position', () => {
  it.each([
    ['Pin note', 'Pin note'],
    ['Inbox (3)', 'Inbox (12)'],
    ['Save changes', '  save   CHANGES '],
    ['DeleteItem', 'Delete Item'],
    ['A very long label that was cut o', 'A very long label that was cut off here'],
    ['', 'anything'],
  ])('"%s" fits "%s"', (a, b) => expect(sameName(a, b)).toBe(true));
  it.each([
    ['Pin note', 'Delete note'],
    ['Below the fold', 'Delete orchard'],
    ['Open', ''],
    ['Save changes', 'Save'],
  ])('"%s" does not fit "%s"', (a, b) => expect(sameName(a, b)).toBe(false));
});
