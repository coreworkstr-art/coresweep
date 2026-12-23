import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { AxeBuilder } from '@axe-core/playwright';
import type { Browser, Locator } from 'playwright';
import { sha256, squash } from '../core/identity.js';
import type { Ledger } from '../core/ledger.js';
import { decide } from '../core/policy.js';
import { redact } from '../core/redact.js';
import type { Config, ScenarioResult } from '../core/schema.js';
import { inside, writeInside } from '../files.js';
import { type Discovered, inventory } from '../web/explore.js';
import { Probe, type SeenRequest } from '../web/session.js';
import { type Fingerprint, heal, memorySchema } from './heal.js';
import { type Action, actionText, type Expectation, expand, type Scenario, type Target, targetText } from './schema.js';

const printOf = (d: Discovered): Fingerprint => ({
  role: d.element.role,
  name: d.element.name,
  hook: d.hook,
  landmark: d.landmark,
  context: d.element.context,
  path: d.element.locators.at(-1) ?? '',
});

/** Selectors for a target, in the order in which a person would read them. */
export function selectorsFor(t: Target): string[] {
  const q = JSON.stringify;
  if (typeof t === 'string') {
    const roles = [
      'button',
      'link',
      'textbox',
      'checkbox',
      'radio',
      'combobox',
      'searchbox',
      'spinbutton',
      'switch',
      'tab',
      'menuitem',
      'option',
      'slider',
      'heading',
    ];
    return [
      ...roles.map((r) => `role=${r}[name=${q(t)}]`),
      `internal:label=${q(t)}s`,
      `internal:attr=[placeholder=${q(t)}s]`,
      `text=${q(t)}`,
      `text=${t}`,
    ];
  }
  if (t.css) return [`css=${t.css}`];
  if (t.testId) return ['data-testid', 'data-test', 'data-test-id', 'data-qa', 'data-cy'].map((a) => `css=[${a}=${q(t.testId)}]`);
  if (t.role) return [t.name ? `role=${t.role}[name=${q(t.name)}]` : `role=${t.role}`];
  if (t.label) return [`internal:label=${q(t.label)}s`];
  return [`text=${q(t.text)}`, `text=${t.text}`];
}

export interface ScenarioDeps {
  browser: Browser;
  config: Config;
  origin: string;
  outDir: string;
  ledger?: Ledger;
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
}

const POLL = 100;

export async function runScenario(s: Scenario, file: string, deps: ScenarioDeps): Promise<ScenarioResult> {
  const started = Date.now();
  const secrets = new Set<string>();
  const { config, origin } = deps;
  const env = deps.env ?? process.env;
  const memoryName = join('.memory', `${basename(file)}.json`);
  const memoryFile = inside(dirname(file), memoryName, 'Scenario memory');
  const memory: Record<string, Fingerprint> = existsSync(memoryFile)
    ? (memorySchema.safeParse(JSON.parse(readFileSync(memoryFile, 'utf8'))).data ?? {})
    : {};
  const learned: Record<string, Fingerprint> = {};
  const healed: string[] = [];
  const touched = new Set<string>();
  const requests: SeenRequest[] = [];
  const errors: string[] = [];
  let asserted = false;

  const probe = await Probe.open(deps.browser, origin, config, {
    ...(s.viewport ? { viewport: s.viewport } : {}),
    ...(s.colorScheme ? { colorScheme: s.colorScheme } : {}),
    ...(s.locale ? { locale: s.locale } : {}),
  });
  const { page } = probe;

  const candidates = (t: Target) =>
    selectorsFor(t).map((sel) => (typeof t === 'object' && t.nth ? page.locator(sel).nth(t.nth - 1) : page.locator(sel)));

  /** One visible match, or the reason why there is none. */
  const lookup = async (t: Target): Promise<{ locator?: Locator; many?: number }> => {
    let many = 0;
    for (const c of candidates(t)) {
      const shown = c.filter({ visible: true });
      const n = await shown.count().catch(() => 0);
      if (n === 1) return { locator: shown };
      if (n > 1 && !many) many = n;
    }
    return many ? { many } : {};
  };

  const find = async (t: Target, key: string, timeout = 5000): Promise<Locator> => {
    const end = Date.now() + timeout;
    let last: { locator?: Locator; many?: number } = {};
    do {
      last = await lookup(t);
      if (last.locator) return last.locator;
      await page.waitForTimeout(POLL);
    } while (Date.now() < end);
    if (last.many) throw new Error(`${targetText(t)} matches ${last.many} visible elements. Add role, testId or nth.`);
    const wanted = memory[key];
    if (wanted) {
      const items = (await inventory(page, origin, config.policy.allowOrigins)).map((d) => ({ d, print: printOf(d) }));
      const hit = heal(wanted, items);
      const loc = hit && (await probe.resolve(hit.match.d.element.locators, hit.match.d.element.frame));
      if (hit && loc) {
        healed.push(
          `${targetText(t)} is now ${hit.match.d.element.role} "${hit.match.d.element.name}" (${Math.round(hit.score * 100)}% match)`,
        );
        return loc.locator;
      }
    }
    throw new Error(`${targetText(t)} was not found on ${new URL(page.url()).pathname}`);
  };

  /** Finds a control, applies the safety policy and remembers what it was. */
  const operate = async (t: Target, key: string, acts: boolean): Promise<Locator> => {
    const loc = await find(t, key);
    await loc.evaluate((e) =>
      (e.closest('a[href],button,input,select,textarea,summary,[role]') ?? e).setAttribute('data-coresweep-hit', '1'),
    );
    const hit = (await inventory(page, origin, config.policy.allowOrigins)).find((d) => d.hit);
    await page
      .evaluate(() =>
        document.querySelectorAll('[data-coresweep-hit]').forEach((e) => {
          e.removeAttribute('data-coresweep-hit');
        }),
      )
      .catch(() => {});
    if (hit) {
      learned[key] = printOf(hit);
      touched.add(hit.element.id);
      if (acts) {
        const d = decide(hit.element, config.policy);
        if (d.verdict === 'block')
          throw new Error(
            `Safety policy stopped this step: ${d.reason}. To permit it, a person can add ${JSON.stringify(d.risk)} to policy.allow in the configuration.`,
          );
      }
    }
    return loc;
  };

  const flush = () => {
    requests.push(...probe.seen.requests);
    if (!probe.seen.blocked.length)
      errors.push(
        ...probe.seen.errors,
        ...probe.seen.requests.filter((r) => r.status >= 500).map((r) => `${r.method} ${r.url} returned ${r.status}`),
      );
    const stopped = probe.seen.blocked.find((b) => b.risk !== 'external');
    probe.reset();
    if (stopped) throw new Error(`Safety policy aborted ${stopped.method} ${new URL(stopped.url).pathname}: ${stopped.reason}`);
  };

  const until = async (what: string, test: () => Promise<boolean>, actual?: () => Promise<string>) => {
    const end = Date.now() + 5000;
    do {
      if (await test().catch(() => false)) return;
      await page.waitForTimeout(POLL);
    } while (Date.now() < end);
    throw new Error(`Expected ${what}${actual ? `, but got ${await actual().catch(() => 'nothing')}` : ''}`);
  };

  const check = async (e: Expectation, key: string): Promise<void> => {
    asserted = true;
    if ('visible' in e) await find(e.visible, key);
    else if ('hidden' in e) {
      await until(`${targetText(e.hidden)} to be hidden`, async () => {
        const r = await lookup(e.hidden);
        return !r.locator && !r.many;
      });
    } else if ('enabled' in e)
      await until(`${targetText(e.enabled)} to be enabled`, async () => (await find(e.enabled, key, 0)).isEnabled());
    else if ('disabled' in e)
      await until(`${targetText(e.disabled)} to be disabled`, async () => (await find(e.disabled, key, 0)).isDisabled());
    else if ('checked' in e) await until(`${targetText(e.checked)} to be checked`, async () => (await find(e.checked, key, 0)).isChecked());
    else if ('unchecked' in e)
      await until(`${targetText(e.unchecked)} to be unchecked`, async () => !(await (await find(e.unchecked, key, 0)).isChecked()));
    else if ('url' in e)
      await until(
        `the address to be ${e.url}`,
        async () => {
          const u = new URL(page.url());
          return u.pathname + u.search + u.hash === e.url || u.pathname === e.url;
        },
        async () => page.url(),
      );
    else if ('title' in e)
      await until(
        `the title to be "${e.title}"`,
        async () => (await page.title()) === e.title,
        async () => `"${await page.title()}"`,
      );
    else if ('text' in e)
      await until(
        `${targetText(e.text.target)} to contain "${e.text.contains}"`,
        async () => squash(await (await find(e.text.target, key, 0)).innerText(), 10_000).includes(e.text.contains),
        async () => `"${squash(await (await find(e.text.target, key, 0)).innerText())}"`,
      );
    else if ('value' in e) {
      const want = expand(e.value.is, env, secrets);
      await until(
        `${targetText(e.value.target)} to have the value "${want}"`,
        async () => (await (await find(e.value.target, key, 0)).inputValue()) === want,
        async () => `"${await (await find(e.value.target, key, 0)).inputValue()}"`,
      );
    } else if ('count' in e) {
      const count = async () =>
        Math.max(
          ...(await Promise.all(
            candidates(e.count.target).map((c) =>
              c
                .filter({ visible: true })
                .count()
                .catch(() => 0),
            ),
          )),
        );
      await until(
        `${e.count.is} × ${targetText(e.count.target)}`,
        async () => (await count()) === e.count.is,
        async () => String(await count()),
      );
    } else if ('request' in e) {
      const { method, path, status } = e.request;
      await until(`${method} ${path}${status ? ` with status ${status}` : ''}`, async () =>
        [...requests, ...probe.seen.requests].some(
          (r) => r.method === method.toUpperCase() && new URL(r.url).pathname === path && (!status || r.status === status),
        ),
      );
    } else if ('accessible' in e) {
      const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
      if (r.violations.length)
        throw new Error(
          `Expected no accessibility violations, found: ${r.violations.map((v) => `${v.id} (${v.nodes.length})`).join(', ')}`,
        );
    } else {
      flush();
      if (errors.length) throw new Error(`Expected no errors, got: ${squash(errors.join(' | '), 500)}`);
    }
  };

  const perform = async (a: Action, key: string): Promise<void> => {
    if ('expect' in a) return check(a.expect, key);
    if ('goto' in a) {
      const status = await probe.goto(new URL(a.goto, origin).href);
      if (status >= 400) throw new Error(`${a.goto} returned ${status}`);
    } else if ('click' in a) await (await operate(a.click, key, true)).click();
    else if ('tap' in a) await (await operate(a.tap, key, true)).click();
    else if ('fill' in a) await (await operate(a.fill.target, key, false)).fill(expand(a.fill.value, env, secrets));
    else if ('select' in a) {
      const loc = await operate(a.select.target, key, false);
      await loc.selectOption({ label: a.select.value }).catch(() => loc.selectOption(a.select.value));
    } else if ('check' in a) await (await operate(a.check, key, true)).check();
    else if ('uncheck' in a) await (await operate(a.uncheck, key, true)).uncheck();
    else if ('hover' in a) await (await operate(a.hover, key, false)).hover();
    else if ('press' in a) await page.keyboard.press(a.press);
    else if ('upload' in a)
      await (await operate(a.upload.target, key, false)).setInputFiles({
        name: basename(a.upload.name),
        mimeType: 'application/octet-stream',
        buffer: Buffer.from(a.upload.content),
      });
    else if ('back' in a) await page.goBack();
    else if ('reload' in a) await page.reload();
    else if ('offline' in a) await probe.context.setOffline(a.offline);
    else if ('mock' in a) {
      const m = a.mock;
      await page.route(
        (u) => u.origin === origin && u.pathname === m.path,
        async (route) => {
          if (m.method && route.request().method() !== m.method.toUpperCase()) return route.fallback();
          if (m.delayMs) await new Promise((r) => setTimeout(r, m.delayMs));
          return route.fulfill({ status: m.status, json: m.json ?? null });
        },
      );
      return;
    } else throw new Error(`"${Object.keys(a)[0]}" is only available for mobile apps`);
    await probe.settle();
    flush();
  };

  let failure: string | undefined;
  const evidence: string[] = [];
  try {
    if (!('goto' in (s.steps[0] as object)) && !('mock' in (s.steps[0] as object))) await probe.goto(origin);
    for (const [i, a] of s.steps.entries()) {
      try {
        await perform(a, `${i}:${actionText(a)}`);
      } catch (e) {
        failure = redact(`Step ${i + 1}, ${actionText(a)}: ${e instanceof Error ? (e.message.split('\n')[0] ?? '') : String(e)}`, [
          ...secrets,
        ]);
        break;
      }
    }
    if (failure) {
      const name = `scenario-${sha256(file + s.name).slice(0, 12)}.png`;
      mkdirSync(join(deps.outDir, 'evidence'), { recursive: true });
      if (
        await page.screenshot({ path: join(deps.outDir, 'evidence', name), mask: [page.locator('input,textarea,[data-sensitive]')] }).then(
          () => true,
          () => false,
        )
      )
        evidence.push(`evidence/${name}`);
    } else {
      if (asserted && deps.ledger) {
        for (const id of touched) {
          const entry = deps.ledger.get(id);
          if (entry && ['exercised', 'skipped', 'unreachable'].includes(entry.status))
            deps.ledger.close(id, 'verified', `asserted by scenario "${s.name}"`);
        }
      }
      if (Object.keys(learned).length && !process.env.CI && JSON.stringify(learned) !== JSON.stringify(memory)) {
        writeInside(dirname(file), memoryName, `${JSON.stringify(learned, null, 2)}\n`, 'Scenario memory');
      }
    }
  } finally {
    await probe.close();
  }
  deps.log?.(`${failure ? 'FAIL' : 'ok  '} ${s.name}${failure ? `\n     ${failure}` : ''}`);
  return {
    name: s.name,
    file: basename(file),
    status: failure ? 'failed' : 'passed',
    durationMs: Date.now() - started,
    healed,
    evidence,
    ...(failure ? { error: failure } : {}),
  };
}
