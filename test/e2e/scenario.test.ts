import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startOrchard } from '../../fixtures/web/orchard.mjs';
import { runWeb, TargetError } from '../../src/run.js';
import { parseScenario } from '../../src/scenario/schema.js';
import { runScenario } from '../../src/scenario/web.js';
import { launch } from '../../src/web/session.js';
import { configFor, workspace } from './helpers.js';

const ws = workspace();
let app: Awaited<ReturnType<typeof startOrchard>>;
let browser: Browser;
beforeAll(async () => {
  app = await startOrchard();
  browser = await launch({ browser: 'chromium' });
});
afterAll(async () => {
  await browser?.close();
  await app?.close();
  ws.dispose();
});

const run = (steps: string, over: { env?: Record<string, string>; file?: string; policy?: object } = {}) =>
  runScenario(parseScenario(`name: t\nsteps:\n${steps.replace(/^/gm, '  ')}`), join(ws.dir, 'scenarios', over.file ?? 'x.yaml'), {
    browser,
    config: configFor(ws.dir, over.policy ? { policy: over.policy } : {}),
    origin: app.url,
    outDir: ws.dir,
    env: over.env ?? {},
  });

describe('scenarios', () => {
  it('completes a realistic sign-up with secrets from the environment', async () => {
    const r = await run(
      `- goto: /signup
- expect: { accessible: true }
- fill: { target: Full name, value: Ada Lovelace }
- fill: { target: { label: Email }, value: ada@example.com }
- fill: { target: Password, value: "\${env.CORESWEEP_PASSWORD}" }
- select: { target: Plan, value: Team }
- check: I accept the terms
- expect: { checked: I accept the terms }
- expect: { value: { target: Plan, is: team } }
- click: Create profile
- expect: { text: { target: { role: status }, contains: "Welcome, Ada" } }
- expect: { request: { path: /api/signup, status: 201 } }
- expect: { noErrors: true }`,
      { env: { CORESWEEP_PASSWORD: 'correct-horse-battery' } },
    );
    expect(r).toMatchObject({ status: 'passed', healed: [] });
  });

  it('simulates server failures and lost connections', async () => {
    const r = await run(`- mock: { path: /api/weather, json: { temp: 20 } }
- goto: /
- click: Load weather
- expect: { visible: Weather loaded }
- offline: true
- click: Increase
- expect: { visible: "Count: 1" }
- offline: false
- reload: true
- expect: { visible: "Count: 0" }
- expect: { title: Home - Orchard }
- goto: /tasks
- expect: { url: /tasks }
- expect: { count: { target: { role: button, name: Edit }, is: 5 } }
- click: { role: button, name: Edit, nth: 2 }
- expect: { text: { target: { css: "#msg" }, contains: Task 2 } }
- expect: { hidden: Nothing like this }`);
    expect(r.error).toBeUndefined();
  });

  it.each([
    ['a wrong expectation', '- goto: /\n- expect: { visible: Goodbye }', /Step 2, expect visible "Goodbye": "Goodbye" was not found on \//],
    ['an ambiguous target', '- goto: /tasks\n- click: Edit', /matches 5 visible elements/],
    ['a page that does not exist', '- goto: /nope', /returned 404/],
    ['an uncaught error', '- goto: /\n- click: Show chart\n- expect: { noErrors: true }', /Expected no errors.*chart/],
    ['a server error', '- goto: /\n- click: Load weather\n- expect: { noErrors: true }', /503/],
    ['an accessibility violation', '- goto: /contact\n- expect: { accessible: true }', /label \(1\)/],
    ['a mobile-only step', '- swipe: up', /only available for mobile/],
  ])('fails with a clear message for %s', async (_, steps, message) => {
    const r = await run(steps);
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(message);
    expect(r.evidence).toHaveLength(1);
  });

  it('applies the safety policy to scripted steps as well', async () => {
    const before = app.traps.length;
    expect((await run('- goto: /shop\n- click: Buy now')).error).toMatch(/Safety policy stopped this step.*policy\.allow/);
    expect((await run('- goto: /account\n- click: Synchronise')).error).toMatch(/Safety policy aborted DELETE/);
    expect(app.traps).toHaveLength(before);
    expect((await run('- goto: /shop\n- click: Buy now', { policy: { allow: ['payment'] } })).status).toBe('passed');
    expect(app.traps).toHaveLength(before + 1);
  });

  it('never reveals environment secrets, and refuses foreign variables', async () => {
    const leak = await run(
      '- goto: /signup\n- fill: { target: Full name, value: "${env.CORESWEEP_TOKEN}" }\n- expect: { value: { target: Full name, is: "${env.CORESWEEP_TOKEN}x" } }',
      { env: { CORESWEEP_TOKEN: 'tok-98765-abcdef' } },
    );
    expect(leak.status).toBe('failed');
    expect(JSON.stringify(leak)).not.toContain('tok-98765-abcdef');
    expect(
      (
        await run('- fill: { target: x, value: "${env.AWS_SECRET_ACCESS_KEY}" }\n- expect: { noErrors: true }', {
          env: { AWS_SECRET_ACCESS_KEY: 'nope-nope' },
        })
      ).status,
    ).toBe('failed');
    const direct = await run('- goto: /signup\n- fill: { target: Full name, value: "${env.HOME}" }', { env: { HOME: '/root' } });
    expect(direct.error).toMatch(/only read variables that start with CORESWEEP_/);
  });

  it('heals a renamed control and says so', async () => {
    const file = 'heal.yaml';
    const steps = '- goto: /tasks\n- click: Add task\n- expect: { visible: Tasks }';
    const saved = process.env.CI;
    delete process.env.CI;
    try {
      expect((await run(steps, { file })).status).toBe('passed');
    } finally {
      if (saved !== undefined) process.env.CI = saved;
    }
    const memory = join(ws.dir, 'scenarios', '.memory', `${file}.json`);
    // The control was called "Create task" when the scenario was recorded.
    writeFileSync(memory, readFileSync(memory, 'utf8').replaceAll('Add task', 'Create task'));
    const r = await run(steps.replace('Add task', 'Create task'), { file });
    expect(r.error).toBeUndefined();
    expect(r.healed).toEqual([expect.stringMatching(/"Create task" is now button "Add task"/)]);
  });
});

describe('scenarios inside a run', () => {
  it('upgrades asserted controls to verified', async () => {
    const dir = join(ws.dir, 'full');
    mkdirSync(join(dir, 'scenarios'), { recursive: true });
    writeFileSync(
      join(dir, 'scenarios', 'count.yaml'),
      'name: Counting\ntags: [core]\nsteps:\n  - goto: /\n  - click: Increase\n  - expect: { visible: "Count: 1" }\n',
    );
    const config = configFor(dir, {
      url: `${app.url}/`,
      exclude: ['/tasks', '/contact', '/signup', '/widgets', '/shop', '/account', '/old-page'],
      checks: { responsive: false, offline: false, keyboard: false },
    });
    const { report } = await runWeb(config);
    expect(report.scenarios).toMatchObject([{ status: 'passed' }]);
    expect(report.entries.find((e) => e.element.name === 'Increase')).toMatchObject({ status: 'verified' });
    expect(report.screens).toEqual(['/']);
  });

  it('refuses targets it may not or cannot test', async () => {
    await expect(runWeb(configFor(ws.dir, { url: 'https://example.com' }))).rejects.toThrow(/not authorised/);
    await expect(runWeb(configFor(ws.dir, { url: 'http://127.0.0.1:9' }))).rejects.toThrow(TargetError);
    await expect(runWeb(configFor(ws.dir))).rejects.toThrow(/No URL/);
  });

  it('stops at the time budget and reports an incomplete run', async () => {
    const { report } = await runWeb(configFor(ws.dir, { url: app.url, budget: { maxMinutes: 0.03 } }), { scenarios: false });
    expect(report.completeness).toBe('incomplete');
    expect(report.verdict).not.toBe('pass');
    expect(report.entries.every((e) => e.status !== 'pending')).toBe(true);
  });
});
