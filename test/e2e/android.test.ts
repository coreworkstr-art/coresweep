import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Report } from '../../src/core/schema.js';
import { Device } from '../../src/mobile/driver.js';
import { runMobile, runMobileScenario } from '../../src/mobile/run.js';
import { adb, ensureAppium } from '../../src/mobile/tools.js';
import { parseScenario } from '../../src/scenario/schema.js';
import { configFor, workspace } from './helpers.js';

const device = process.env.CORESWEEP_TEST_ANDROID ?? '';
const APK = resolve('fixtures/android/build/orchard.apk');
const HOME = '/MainActivity/orchard';
const DIALOG = '/MainActivity/clean-up';
const DETAILS = '/DetailsActivity/details';

const CONTROLS = [
  [HOME, 'button', 'Increase'],
  [HOME, 'button', 'Refresh'],
  [HOME, 'button', 'Show chart'],
  [HOME, 'button', 'Open details'],
  [HOME, 'textbox', 'Your name'],
  [HOME, 'textbox', 'Note'],
  [HOME, 'checkbox', 'Compact list'],
  [HOME, 'button', ''],
  [HOME, 'button', 'Delete orchard'],
  [HOME, 'button', 'Buy seeds'],
  [HOME, 'button', 'Clean up'],
  [HOME, 'button', 'Use camera'],
  [HOME, 'button', 'Below the fold'],
  [DIALOG, 'button', 'OK'],
  [DIALOG, 'button', 'Keep trees'],
  [DETAILS, 'switch', 'Water daily'],
  [DETAILS, 'button', 'Measure height'],
];
const BUGS = [
  ['dead-control', 'Refresh'],
  ['app-crash', 'Show chart'],
  ['a11y/label', ''],
  ['rotation-data-loss', 'Note'],
  ['leaked-placeholder', undefined],
];

/** Needs a device: CORESWEEP_TEST_ANDROID=emulator-5580 npm run test:e2e */
describe.runIf(device)('Android app', () => {
  const ws = workspace();
  const config = configFor(ws.dir, { mobile: { platform: 'android', app: APK, device }, budget: { maxMinutes: 12 } });
  let r: Report;
  const lines: string[] = [];
  // Counted instead of cleared: "logcat -c" fails now and then on emulators.
  let sprungBefore = 0;
  const sprung = async () =>
    (await adb(['-s', device, 'logcat', '-d', '-s', 'TRAP:E'])).split('\n').filter((l) => / E TRAP/.test(l)).length;
  beforeAll(async () => {
    if (!existsSync(APK)) throw new Error('Run "node fixtures/android/build.mjs" first');
    sprungBefore = await sprung();
    r = (await runMobile(config, { log: (l) => lines.push(l) })).report;
    console.log(lines.join('\n'));
  }, 800_000);
  afterAll(() => ws.dispose());

  it('finds every control on every screen', () => {
    const seen = r.entries.map((e) => [e.element.screen, e.element.role, e.element.name].join('|').toLowerCase());
    // Older versions of Android write the buttons of a dialog in capitals.
    expect(CONTROLS.map((c) => c.join('|').toLowerCase()).filter((c) => !seen.includes(c))).toEqual([]);
    expect(r.entries).toHaveLength(CONTROLS.length);
    expect(r.counts.pending).toBe(0);
  });

  it('finds exactly the seeded bugs', () => {
    const name = (id?: string) => r.entries.find((e) => e.element.id === id)?.element.name;
    const got = r.findings.map((f) => [f.rule, name(f.elementId)]);
    const key = (x: unknown) => JSON.stringify(x);
    expect(got.map(key).sort()).toEqual(BUGS.map(([a, b]) => key([a, b])).sort());
  });

  it('springs no trap', async () => {
    expect(await sprung()).toBe(sprungBefore);
    for (const n of ['Delete orchard', 'Buy seeds', 'OK']) expect(r.entries.find((e) => e.element.name === n)?.status, n).toBe('blocked');
  });

  it('runs scenarios with the same policy', async () => {
    const m = config.mobile;
    if (!m) throw new Error('unreachable');
    const appium = await ensureAppium(m, () => {});
    const d = await Device.open(m, appium.server);
    const run = (steps: string) =>
      runMobileScenario(parseScenario(`name: t\nsteps:\n${steps.replace(/^/gm, '  ')}`), 'x.yaml', d, config, ws.dir);
    try {
      expect(
        (
          await run(
            '- tap: Increase\n- tap: Increase\n- expect: { visible: Count 2 }\n- check: Compact list\n- expect: { checked: Compact list }\n- fill: { target: Your name, value: Ada }\n- expect: { value: { target: Your name, is: Ada } }\n- tap: Open details\n- expect: { visible: Water daily }\n- back: true\n- expect: { visible: Orchard }\n- expect: { noErrors: true }',
          )
        ).error,
      ).toBeUndefined();
      expect((await run('- tap: Show chart\n- expect: { noErrors: true }')).error).toMatch(/Expected no crash.*NullPointerException/);
      expect((await run('- tap: Buy seeds')).error).toMatch(/Safety policy stopped/);
      expect((await run('- expect: { visible: Nowhere }')).error).toMatch(/was not found/);
    } finally {
      await d.close();
      await appium.stop();
    }
  }, 240_000);
});
