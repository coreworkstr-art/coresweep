import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configSchema } from '../../src/core/schema.js';
import { inventory } from '../../src/web/explore.js';
import { Probe } from '../../src/web/session.js';

// A page may change between the visit that recorded a control and the visit
// that operates it. The recorded position can then belong to another control.
describe('a web control that is not where it was', () => {
  const origin = 'http://127.0.0.1:9';
  const box = (label: string) => `<div onclick="document.title='pressed ${label}'">${label}</div>`;
  let browser: Awaited<ReturnType<typeof chromium.launch>>;
  let probe: Probe;
  beforeAll(async () => {
    browser = await chromium.launch();
    probe = await Probe.open(browser, origin, configSchema.parse({}));
  }, 60_000);
  afterAll(async () => {
    await probe.close();
    await browser.close();
  });

  /** Records a control in one version of the page and looks for it in another. */
  const again = async (before: string, name: string, after: string, nth = 0): Promise<string | undefined> => {
    await probe.page.setContent(`<main>${before}</main>`);
    const item = (await inventory(probe.page, origin)).filter((d) => d.element.name === name)[nth];
    if (!item) throw new Error(`"${name}" was not recorded`);
    await probe.page.setContent(`<main>${after}</main>`);
    const hit = await probe.resolve(item.element.locators, '', item.element.name);
    return hit && ((await hit.locator.getAttribute('data-n')) ?? (await hit.locator.innerText()));
  };

  it('is not confused with the button that took its place', async () => {
    const [pin, wipe] = [box('Pin note'), box('Delete note')];
    expect(await again(pin + wipe, 'Pin note', pin + wipe)).toBe('Pin note');
    expect(await again(pin + wipe, 'Pin note', wipe + pin)).toBeUndefined();
    expect(await again('<button>Pin</button>', 'Pin', '<button>Delete</button>')).toBeUndefined();
    expect(await again('<button><i></i></button>', '', '<button>Delete</button>')).toBeUndefined();
  });
  it('is still found when only a number changed', async () => {
    expect(await again(box('Inbox 3'), 'Inbox 3', box('Inbox 14'))).toBe('Inbox 14');
  });
  it('is told apart from its look-alikes by position', async () => {
    const edit = (n: number) => `<button data-n="${n}">Edit</button>`;
    expect(await again(edit(1) + edit(2), 'Edit', edit(1) + edit(2), 1)).toBe('2');
    expect(await again(edit(1) + edit(2), 'Edit', `${edit(1)}<button>Delete</button>${edit(2)}`, 1)).toBeUndefined();
  });
});
