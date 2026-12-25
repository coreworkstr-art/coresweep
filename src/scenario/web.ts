import { mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Browser, Locator } from 'playwright';
import { sha256, squash } from '../core/identity.js';
import type { Ledger } from '../core/ledger.js';
import { barredChoice } from '../core/policy.js';
import { redact, redactDeep, secretsIn } from '../core/redact.js';
import type { Config, ScenarioResult } from '../core/schema.js';
import { inside, writeInside } from '../files.js';
import { NETWORK, violations } from '../web/checks.js';
import { type Discovered, inventory } from '../web/explore.js';
import { pressedBy } from '../web/inpage.js';
import { LateError, masksOf, Probe, RefusedError, type SeenRequest, within } from '../web/session.js';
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
      loose(t),
    ];
  }
  if (t.css) return [`css=${t.css}`];
  if (t.testId) return ['data-testid', 'data-test', 'data-test-id', 'data-qa', 'data-cy'].map((a) => `css=[${a}=${q(t.testId)}]`);
  if (t.role) return [t.name ? `role=${t.role}[name=${q(t.name)}]` : `role=${t.role}`];
  if (t.label) return [`internal:label=${q(t.label)}s`];
  return [`text=${q(t.text)}`, loose(t.text ?? '')];
}

/** Part of a text in any case. Quoted, so that nothing in it is read as a selector. */
const loose = (text: string): string => `internal:text=${JSON.stringify(text)}i`;

export interface ScenarioDeps {
  browser: Browser;
  config: Config;
  origin: string;
  outDir: string;
  ledger?: Ledger;
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
  signal?: AbortSignal;
}

const POLL = 100;
/** The most time for one step. */
const STEP_MS = 60_000;

/** Waiting longer does not help. */
class FinalError extends Error {}

/** The element that has the focus. */
const focusedIn = (): Element | null => {
  let e = document.activeElement;
  while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement;
  return !e || e === document.body || e === document.documentElement ? null : e;
};
/** Enter and the space bar in all spellings that Playwright knows. */
const PRESSES = /(?:^|\+)(?:Enter|NumpadEnter|Space|[ \r\n])$/;

function readMemory(file: string): Record<string, Fingerprint> {
  try {
    return memorySchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    // Missing or damaged. It only helps to find renamed controls.
    return {};
  }
}

export async function runScenario(s: Scenario, file: string, deps: ScenarioDeps): Promise<ScenarioResult> {
  const started = Date.now();
  const secrets = new Set<string>();
  const { config, origin } = deps;
  const env = deps.env ?? process.env;
  const memoryName = join('.memory', `${basename(file)}.json`);
  const memoryFile = inside(dirname(file), memoryName, 'Scenario memory');
  const memory = readMemory(memoryFile);
  const learned: Record<string, Fingerprint> = {};
  const healed: string[] = [];
  /** Controls that a step has operated, and those of them that a later expectation followed. */
  const acted = new Set<string>();
  const confirmed = new Set<string>();
  const requests: SeenRequest[] = [];
  const errors: string[] = [];
  let crashed = false;
  /** Values that must not be written anywhere. */
  const known = () => [...secrets, ...secretsIn(env)];

  const probe = await Probe.open(deps.browser, origin, config, {
    ...(s.viewport ? { viewport: s.viewport } : {}),
    ...(s.colorScheme ? { colorScheme: s.colorScheme } : {}),
    ...(s.locale ? { locale: s.locale } : {}),
  });
  const { page } = probe;
  page.on('crash', () => {
    crashed = true;
  });

  const candidates = (t: Target) =>
    selectorsFor(t).map((sel) => (typeof t === 'object' && t.nth ? page.locator(sel).nth(t.nth - 1) : page.locator(sel)));

  /** Number of matches. An error is no answer: it must never count as "there is none". */
  const countOf = async (c: Locator, t: Target): Promise<number> => {
    if (crashed) throw new FinalError('The page crashed');
    try {
      return await c.count();
    } catch (e) {
      const text = e instanceof Error ? (e.message.split('\n')[0] ?? '') : String(e);
      if (crashed || page.isClosed()) throw new FinalError('The page crashed');
      if (/selector|parsing|unexpected (?:token|end|symbol)|unknown (?:engine|role)|must not be empty/i.test(text))
        throw new FinalError(`${targetText(t)} is not a valid target: ${text}`);
      // The page is being replaced. The next look can succeed.
      throw e;
    }
  };

  /** One visible match, or the reason why there is none. */
  const lookup = async (t: Target): Promise<{ locator?: Locator; many?: number }> => {
    let many = 0;
    for (const c of candidates(t)) {
      const shown = c.filter({ visible: true });
      const n = await countOf(shown, t);
      if (n === 1) return { locator: shown };
      if (n > 1 && !many) many = n;
    }
    return many ? { many } : {};
  };

  /** With a key, a control that was renamed is recognised again. An expectation never passes one. */
  const find = async (t: Target, key?: string, timeout = 5000): Promise<Locator> => {
    const end = Date.now() + timeout;
    let last: { locator?: Locator; many?: number } = {};
    do {
      let error: unknown;
      last = await lookup(t).catch((e: unknown) => {
        error = e;
        return {};
      });
      if (error instanceof FinalError || (error && Date.now() >= end)) throw error;
      if (last.locator) return last.locator;
      await new Promise((r) => setTimeout(r, POLL));
    } while (Date.now() < end);
    if (last.many) throw new Error(`${targetText(t)} matches ${last.many} visible elements. Add role, testId or nth.`);
    const wanted = key === undefined ? undefined : memory[key];
    if (wanted) {
      const items = (await inventory(page, origin, config.policy.allowOrigins)).map((d) => ({ d, print: redactDeep(printOf(d), known()) }));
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

  /** Says what a person can do when the safety policy refuses a control. */
  const permitted = async (work: Promise<unknown>): Promise<unknown> => {
    try {
      return await work;
    } catch (e) {
      if (!(e instanceof RefusedError)) throw e;
      throw new Error(
        `Safety policy stopped this step: ${e.decision.reason}. To permit it, a person can add ${JSON.stringify(e.decision.risk)} to policy.allow in the configuration.`,
      );
    }
  };

  /** Finds a control, remembers what it was, applies the safety policy and uses it. `use` says false if there was nothing to do. */
  const operate = async (t: Target, key: string, use: (loc: Locator) => Promise<unknown>, hover = false): Promise<void> => {
    const loc = await find(t, key);
    const marked = await loc.evaluateHandle((e) => {
      const control = e.closest('a[href],button,input,select,textarea,summary,[role]') ?? e;
      control.setAttribute('data-coresweep-hit', '1');
      return control;
    });
    const hits = (await inventory(page, origin, config.policy.allowOrigins)).filter((d) => d.hit);
    await marked.evaluate((e) => e.removeAttribute('data-coresweep-hit')).catch(() => {});
    // The page can set the mark as well. Then nobody knows which control it was.
    const hit = hits.length === 1 ? hits[0] : undefined;
    if (hit) learned[key] = printOf(hit);
    if (hover) probe.stay();
    const did = await permitted(use(loc));
    if (hit && !hover && did !== false) acted.add(hit.element.id);
  };

  /** Enter and the space bar operate the control that has the focus. */
  const press = async (key: string): Promise<void> => {
    if (PRESSES.test(key)) {
      let frame = page.mainFrame();
      for (;;) {
        const focused = (await frame.evaluateHandle(focusedIn)).asElement();
        const inner = await focused?.contentFrame();
        if (inner) frame = inner;
        else {
          const target = /[ e]$/.test(key) ? focused : (await focused?.evaluateHandle(pressedBy))?.asElement();
          if (target) await permitted(probe.permit(target));
          break;
        }
      }
    }
    probe.stay();
    await page.keyboard.press(key);
  };

  const flush = () => {
    const { seen } = probe;
    requests.push(...seen.requests);
    const stopped = seen.blocked.find((b) => b.risk !== 'external');
    const waits = probe.held && stopped?.risk === 'unknown';
    // A stopped call to another origin explains network messages, and nothing else.
    errors.push(...seen.errors.filter((e) => !(seen.blocked.length && NETWORK.test(e))));
    for (const r of seen.failed) {
      if (r.status >= 500) errors.push(`${r.method} ${r.url} returned ${r.status}`);
      else if (r.status === 0 && !r.offline && URL.parse(r.url)?.origin === origin) errors.push(`${r.method} ${r.url} did not complete`);
    }
    probe.reset();
    if (crashed) throw new FinalError('The page crashed');
    if (stopped)
      throw new Error(
        `Safety policy aborted ${stopped.method} ${new URL(stopped.url).pathname}: ${stopped.reason}. ${
          waits
            ? 'The effect of this control, or of one before it, is unclear. If the request belongs to a later step, add a "reload" or "goto" step before that one, which ends the wait. To permit it, a person can add "unknown" to policy.allow in the configuration.'
            : `To permit it, a person can add ${JSON.stringify(stopped.risk)} to policy.allow in the configuration.`
        }`,
      );
  };

  const until = async (what: string, test: () => Promise<boolean>, actual?: () => Promise<string>) => {
    const end = Date.now() + 5000;
    const met = () =>
      test().catch((e: unknown) => {
        if (e instanceof FinalError) throw e;
        return false;
      });
    do {
      if (await met()) {
        // The page can have moved to another place while it was looked at.
        probe.here();
        return;
      }
      if (crashed) throw new FinalError('The page crashed');
      await new Promise((r) => setTimeout(r, POLL));
    } while (Date.now() < end);
    throw new Error(`Expected ${what}${actual ? `, but got ${await actual().catch(() => 'nothing')}` : ''}`);
  };

  const check = async (e: Expectation): Promise<void> => {
    if (!('request' in e)) probe.here();
    if ('visible' in e) {
      await find(e.visible);
      probe.here();
    } else if ('hidden' in e) {
      await until(`${targetText(e.hidden)} to be hidden`, async () => {
        const r = await lookup(e.hidden);
        return !r.locator && !r.many;
      });
    } else if ('enabled' in e)
      await until(`${targetText(e.enabled)} to be enabled`, async () => (await find(e.enabled, undefined, 0)).isEnabled());
    else if ('disabled' in e)
      await until(`${targetText(e.disabled)} to be disabled`, async () => (await find(e.disabled, undefined, 0)).isDisabled());
    else if ('checked' in e)
      await until(`${targetText(e.checked)} to be checked`, async () => (await find(e.checked, undefined, 0)).isChecked());
    else if ('unchecked' in e)
      await until(`${targetText(e.unchecked)} to be unchecked`, async () => !(await (await find(e.unchecked, undefined, 0)).isChecked()));
    else if ('url' in e)
      await until(
        `the address to be ${e.url}`,
        async () => {
          const u = new URL(page.url());
          return u.origin === origin && (u.pathname + u.search + u.hash === e.url || u.pathname === e.url);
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
        async () => squash(await (await find(e.text.target, undefined, 0)).innerText(), 10_000).includes(e.text.contains),
        async () => `"${squash(await (await find(e.text.target, undefined, 0)).innerText())}"`,
      );
    else if ('value' in e) {
      const want = expand(e.value.is, env, secrets);
      await until(
        `${targetText(e.value.target)} to have the value "${want}"`,
        async () => (await (await find(e.value.target, undefined, 0)).inputValue()) === want,
        async () => `"${await (await find(e.value.target, undefined, 0)).inputValue()}"`,
      );
    } else if ('count' in e) {
      const count = async () =>
        Math.max(...(await Promise.all(candidates(e.count.target).map((c) => countOf(c.filter({ visible: true }), e.count.target)))));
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
      const found = await violations(probe);
      if (found.length)
        throw new Error(`Expected no accessibility violations, found: ${found.map((v) => `${v.id} (${v.nodes.length})`).join(', ')}`);
    } else {
      flush();
      if (errors.length) throw new Error(`Expected no errors, got: ${squash(errors.join(' | '), 500)}`);
    }
  };

  /** Says false if the box is as wanted already. */
  const tick = (l: Locator, want: boolean): Promise<boolean> =>
    probe.use(
      l,
      async (h) => {
        if ((await h.isChecked()) === want) return false;
        await h.setChecked(want);
        return true;
      },
      { mouse: true },
    );

  const perform = async (a: Action, key: string): Promise<void> => {
    if ('expect' in a) {
      await check(a.expect);
      for (const id of acted) confirmed.add(id);
      acted.clear();
      return;
    }
    if ('goto' in a) {
      const status = await probe.goto(new URL(a.goto, origin).href);
      if (status >= 400) throw new Error(`${a.goto} returned ${status}`);
    } else if ('click' in a) await operate(a.click, key, (l) => probe.click(l));
    else if ('tap' in a) await operate(a.tap, key, (l) => probe.click(l));
    else if ('fill' in a) {
      const value = expand(a.fill.value, env, secrets);
      await operate(a.fill.target, key, (l) => probe.use(l, (h) => h.fill(value), { state: 'editable' }));
    } else if ('select' in a)
      await operate(a.select.target, key, (l) =>
        probe.use(l, async (h) => {
          const label = await h.evaluate((e, v) => {
            const all = [...((e as HTMLSelectElement).options ?? [])];
            return (all.find((o) => o.label.trim() === v.trim()) ?? all.find((o) => o.value === v))?.label ?? v;
          }, a.select.value);
          const risk = barredChoice(label, config.policy);
          if (risk) throw new RefusedError({ verdict: 'block', risk, reason: `the option "${label}" suggests: ${risk}` });
          return h.selectOption({ label: a.select.value }).catch(() => h.selectOption(a.select.value));
        }),
      );
    else if ('check' in a) await operate(a.check, key, (l) => tick(l, true));
    else if ('uncheck' in a) await operate(a.uncheck, key, (l) => tick(l, false));
    else if ('hover' in a) await operate(a.hover, key, (l) => l.hover(), true);
    else if ('press' in a) await press(a.press);
    else if ('upload' in a) {
      const file = { name: basename(a.upload.name), mimeType: 'application/octet-stream', buffer: Buffer.from(a.upload.content) };
      await operate(a.upload.target, key, (l) => probe.use(l, (h) => h.setInputFiles(file), { state: '' }));
    } else if ('back' in a) await probe.back();
    else if ('reload' in a) await probe.reload();
    else if ('offline' in a) await probe.setOffline(a.offline);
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
    probe.stay();
  };

  let failure: string | undefined;
  const evidence: string[] = [];
  try {
    let opened = false;
    for (const [i, a] of s.steps.entries()) {
      try {
        if (deps.signal?.aborted) throw new LateError('The run was cancelled', true);
        // Prepared answers have to be in place before the first page asks for them.
        if (!opened && !('mock' in a)) {
          opened = true;
          if (!('goto' in a)) await within(STEP_MS, 'The page', probe.goto(origin), deps.signal);
        }
        await within(STEP_MS, 'The page', perform(a, `${i}:${actionText(a)}`), deps.signal);
      } catch (e) {
        if (e instanceof LateError && e.cancelled) throw e;
        failure = redact(`Step ${i + 1}, ${actionText(a)}: ${e instanceof Error ? (e.message.split('\n')[0] ?? '') : String(e)}`, known());
        break;
      }
    }
    if (failure) {
      const name = `scenario-${sha256(file + s.name).slice(0, 12)}.png`;
      mkdirSync(join(deps.outDir, 'evidence'), { recursive: true });
      if (
        await page.screenshot({ path: join(deps.outDir, 'evidence', name), mask: masksOf(page), timeout: 5000 }).then(
          () => true,
          () => false,
        )
      )
        evidence.push(`evidence/${name}`);
    } else {
      if (deps.ledger) {
        for (const id of confirmed) {
          const entry = deps.ledger.get(id);
          if (entry && ['exercised', 'skipped', 'unreachable'].includes(entry.status))
            deps.ledger.close(id, 'verified', `asserted by scenario "${s.name}"`);
        }
      }
      // Names and texts next to a control can show what a step has typed.
      const kept = redactDeep(learned, known());
      if (Object.keys(kept).length && !process.env.CI && JSON.stringify(kept) !== JSON.stringify(memory)) {
        writeInside(dirname(file), memoryName, `${JSON.stringify(kept, null, 2)}\n`, 'Scenario memory');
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
