import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AxeBuilder } from '@axe-core/playwright';
import pixelmatch from 'pixelmatch';
import type { Page } from 'playwright';
import { PNG } from 'pngjs';
import { sha256, squash } from '../core/identity.js';
import type { Config, Finding, Severity } from '../core/schema.js';
import { inside, writeInside } from '../files.js';
import { facts } from './inpage.js';
import { masksOf, type Observation, type Probe } from './session.js';

export type Raise = (f: Pick<Finding, 'rule' | 'severity' | 'title' | 'detail'> & { help?: string; shot?: boolean }) => Promise<void>;

/** What browsers say when a request did not go through. */
export const NETWORK =
  /failed to fetch|networkerror|network error|network request failed|load failed|ERR_NETWORK|cross-origin request blocked/i;

/** Files that the browser asks for by itself. */
export const UNASKED = /\/favicon[^/]*$|\.map$/;

const HELP = 'https://playwright.dev/docs/best-practices';
const stripOrigin = (url: string, origin: string) => (url.startsWith(origin) ? url.slice(origin.length) || '/' : url);

/** Oracles that hold for every application, whatever was just done to it. */
export async function universal(seen: Observation, origin: string, raise: Raise): Promise<boolean> {
  // An aborted request can make healthy code fail. What was there before it, and
  // every answer of the server, is still about the app. A stopped tracking call
  // to another origin only explains network messages.
  const sound = seen.blocked.some((b) => b.risk !== 'external')
    ? (seen.undisturbed ?? { errors: 0, consoleErrors: 0 })
    : { errors: Number.POSITIVE_INFINITY, consoleErrors: Number.POSITIVE_INFINITY };
  const ours = (e: string) => seen.blocked.length > 0 && NETWORK.test(e);
  const absent = seen.failed.find((r) => r.kind === 'script' && r.status === 0 && !r.url.startsWith(origin));
  let faulty = false;
  const fault: Raise = async (f) => {
    faulty = true;
    await raise(f);
  };
  if (seen.crashed)
    await fault({ rule: 'page-crash', severity: 'critical', title: 'The page crashed', detail: 'The browser reported a renderer crash.' });
  const after = new Set([...seen.errors.slice(sound.errors), ...seen.consoleErrors.slice(sound.consoleErrors)]);
  for (const e of after)
    if (!ours(e))
      await raise({
        rule: 'error-after-block',
        severity: 'low',
        title: `After a stopped request: ${squash(e, 90)}`,
        detail: `CoreSweep had stopped a request before this error appeared. It may be the result, or an error of its own: ${e}`,
      });
  for (const e of new Set(seen.errors.slice(0, sound.errors))) {
    if (ours(e)) continue;
    if (absent && /^ReferenceError/.test(e))
      await raise({
        rule: 'third-party-script',
        severity: 'low',
        title: `Fails without ${new URL(absent.url).host}: ${squash(e, 90)}`,
        detail: `${absent.url} could not be loaded, and the page does not handle that. A sandbox run has no internet access unless --allow-host names the host.`,
      });
    else await fault({ rule: 'uncaught-error', severity: 'high', title: squash(e, 120), detail: e });
  }
  for (const e of new Set(seen.consoleErrors.slice(0, sound.consoleErrors).filter((x) => !ours(x))))
    await raise({ rule: 'console-error', severity: 'medium', title: squash(e, 120), detail: e });
  for (const r of seen.failed) {
    const where = stripOrigin(r.url, origin).split('?')[0] ?? '';
    const own = r.url.startsWith(origin);
    // Same rule and title as the check for images that did not render, so one
    // missing file is one finding.
    if (r.kind === 'image' && own && r.status === 404)
      await fault({
        rule: 'broken-image',
        severity: 'medium',
        title: `Image does not load: ${squash(stripOrigin(r.url, origin), 90)}`,
        detail: r.url,
      });
    else if (r.status >= 500)
      await fault({
        rule: 'server-error',
        severity: 'high',
        title: `${r.method} ${where} returned ${r.status}`,
        detail: `The server failed to handle ${r.method} ${r.url}.`,
      });
    else if (r.status === 404 && own && r.method === 'GET' && !UNASKED.test(where))
      await fault({ rule: 'not-found', severity: 'medium', title: `${where} does not exist`, detail: `GET ${r.url} returned 404.` });
    else if (r.status === 0 && own)
      await fault({
        rule: 'request-failed',
        severity: 'medium',
        title: `${r.method} ${where} did not complete`,
        detail: `The request to ${r.url} failed at network level.`,
      });
  }
  return faulty;
}

/** Checks that need one visit per screen. */
export async function screenChecks(
  probe: Probe,
  config: Config,
  url: string,
  screen: string,
  raise: Raise,
  notes: (n: string) => void,
): Promise<void> {
  const { page } = probe;
  const c = config.checks;

  if (c.content) {
    const f = await page.evaluate(facts);
    const framed = await Promise.all(
      page.frames().map((x) => (x === page.mainFrame() ? 0 : x.evaluate(() => document.body?.innerText.trim().length ?? 0).catch(() => 0))),
    );
    if (f.textLength + framed.reduce((a, b) => a + b, 0) === 0)
      await raise({
        rule: 'blank-page',
        severity: 'high',
        title: 'The page has no visible text',
        detail: 'Nothing readable was rendered after the page settled.',
        shot: true,
      });
    if (!f.title.trim())
      await raise({
        rule: 'missing-title',
        severity: 'low',
        title: 'The page has no title',
        detail: 'Browser tabs, history and screen readers rely on <title>.',
      });
    for (const t of f.leaks)
      await raise({
        rule: 'leaked-placeholder',
        severity: 'medium',
        title: `Unrendered value in text: ${squash(t, 80)}`,
        detail: `The text "${t}" looks like a template or code value that reached the user.`,
        shot: true,
      });
    for (const i of f.brokenImages)
      await raise({
        rule: 'broken-image',
        severity: 'medium',
        title: `Image does not load: ${squash(stripOrigin(i, probe.origin), 90)}`,
        detail: i,
        shot: true,
      });
    for (const id of f.duplicateIds)
      await raise({
        rule: 'duplicate-id',
        severity: 'low',
        title: `Duplicate id "${squash(id, 60)}"`,
        detail: 'Labels, anchors and scripts that use this id reach only the first element.',
      });
    if (c.performance && config.browser === 'chromium') {
      if (f.lcp > 4000)
        await raise({
          rule: 'slow-lcp',
          severity: 'medium',
          title: 'Largest Contentful Paint is above 4 s',
          detail: `Measured ${Math.round(f.lcp)} ms on this machine.`,
          help: 'https://web.dev/articles/lcp',
        });
      if (f.cls > 0.25)
        await raise({
          rule: 'layout-shift',
          severity: 'medium',
          title: 'Cumulative Layout Shift is above 0.25',
          detail: `Measured ${f.cls.toFixed(3)}.`,
          help: 'https://web.dev/articles/cls',
        });
    }
  }
  if (c.accessibility) await accessibility(probe, raise);
  if (c.keyboard) await keyboard(page, tabKey(config.browser), raise);
  if (c.responsive) await responsive(page, config, raise);
  if (c.visual) await visual(page, config, screen, raise, notes);
  if (c.offline) await offline(probe, url, raise);
}

const IMPACT: Record<string, Severity> = { critical: 'high', serious: 'medium', moderate: 'low', minor: 'info' };

/** Violations of WCAG 2.2 level AA. The checker opens an empty window for its own work. */
export const violations = async (probe: Probe) =>
  (
    await probe.lend(() =>
      new AxeBuilder({ page: probe.page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze(),
    )
  ).violations;

async function accessibility(probe: Probe, raise: Raise): Promise<void> {
  for (const v of await violations(probe)) {
    const nodes = v.nodes.slice(0, 5).map((n) => `${n.target.join(' ')}: ${squash(n.html, 160)}`);
    await raise({
      rule: `a11y/${v.id}`,
      severity: IMPACT[v.impact ?? 'minor'] ?? 'info',
      title: `${v.help} (${v.nodes.length} element${v.nodes.length === 1 ? '' : 's'})`,
      detail: `${v.description}\n${nodes.join('\n')}`,
      help: v.helpUrl,
    });
  }
}

/** Safari on macOS skips links and buttons with Tab alone. Option and Tab together reach everything. */
export const tabKey = (browser: string, platform: string = process.platform): string =>
  browser === 'webkit' && platform === 'darwin' ? 'Alt+Tab' : 'Tab';

/** Walks the page with Tab, looking for traps and invisible focus. */
async function keyboard(page: Page, key: string, raise: Raise): Promise<void> {
  const total = await page.evaluate(() => {
    const look = (e: Element) => {
      const s = getComputedStyle(e);
      return [
        s.outlineStyle,
        s.outlineWidth,
        s.outlineColor,
        s.boxShadow,
        s.borderColor,
        s.backgroundColor,
        s.textDecoration,
        s.color,
        s.transform,
      ].join('|');
    };
    (document.activeElement as HTMLElement | null)?.blur?.();
    const list = [
      ...document.querySelectorAll<HTMLElement>('a[href],button,input:not([type=hidden]),select,textarea,summary,[tabindex]'),
    ].filter((e) => e.tabIndex >= 0 && !(e as HTMLButtonElement).disabled && e.checkVisibility({ visibilityProperty: true }));
    const w = window as unknown as { __csFocus: { look: typeof look; before: Map<Element, string>; box: (e: Element) => string } };
    const box = (e: Element) => look(e) + (e.parentElement ? look(e.parentElement) : '');
    Object.defineProperty(w, '__csFocus', {
      configurable: true,
      enumerable: false,
      value: { look, box, before: new Map(list.map((e) => [e, box(e)])) },
    });
    return list.length;
  });
  const invisible = new Set<string>();
  let previous = '';
  let stuck = 0;
  for (let i = 0; i < Math.min(total, 40); i += 1) {
    await page.keyboard.press(key);
    const f = await page.evaluate(() => {
      const w = window as unknown as { __csFocus?: { before: Map<Element, string>; box: (e: Element) => string } };
      const e = document.activeElement;
      if (!e || e === document.body || !w.__csFocus) return null;
      const before = w.__csFocus.before.get(e);
      const index = [...w.__csFocus.before.keys()].indexOf(e);
      const label =
        (e.getAttribute('aria-label') ?? e.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || e.getAttribute('name') || e.id;
      return {
        key: `${index}`,
        // Date and time fields have a tab stop for day, month and so on.
        inner:
          Boolean(e.shadowRoot) || e.tagName === 'IFRAME' || /^(?:date|time|datetime-local|month|week)$/.test((e as HTMLInputElement).type),
        same: before !== undefined && before === w.__csFocus.box(e),
        label: `${e.tagName.toLowerCase()} "${label}"`,
      };
    });
    if (!f) continue;
    if (f.same && !f.inner) invisible.add(f.label);
    // Focus moving inside a frame or shadow root looks unchanged from outside.
    stuck = f.key === previous && !f.inner && f.key !== '-1' ? stuck + 1 : 0;
    previous = f.key;
    if (stuck >= 3 && total > 1) {
      await raise({
        rule: 'keyboard-trap',
        severity: 'high',
        title: `Tab cannot leave ${f.label}`,
        detail: 'Keyboard users cannot reach the rest of the page.',
        help: 'https://www.w3.org/WAI/WCAG22/Understanding/no-keyboard-trap',
      });
      break;
    }
  }
  if (invisible.size) {
    await raise({
      rule: 'focus-not-visible',
      severity: 'medium',
      title: `Focus is not visible on ${invisible.size} control${invisible.size === 1 ? '' : 's'}`,
      detail: [...invisible].slice(0, 10).join('\n'),
      help: 'https://www.w3.org/WAI/WCAG22/Understanding/focus-visible',
    });
  }
}

async function responsive(page: Page, config: Config, raise: Raise): Promise<void> {
  const original = page.viewportSize();
  for (const v of config.viewports) {
    await page.setViewportSize(v);
    await page.waitForTimeout(80);
    const over = await page.evaluate(() => {
      const d = document.documentElement;
      const extra = d.scrollWidth - d.clientWidth;
      if (extra <= 1 || getComputedStyle(d).overflowX === 'hidden' || getComputedStyle(document.body).overflowX === 'hidden') return null;
      const wide = [...document.body.querySelectorAll('*')].find((e) => e.getBoundingClientRect().right > d.clientWidth + 1);
      return {
        extra,
        culprit: wide
          ? `${wide.tagName.toLowerCase()}${wide.id ? `#${wide.id}` : ''}${wide.classList.length ? `.${[...wide.classList].join('.')}` : ''}`
          : 'unknown',
      };
    });
    if (over) {
      await raise({
        rule: 'horizontal-overflow',
        severity: 'medium',
        title: `Content overflows sideways at ${v.width}px`,
        detail: `The page is ${over.extra}px wider than the viewport. First element past the edge: ${over.culprit}.`,
        shot: true,
      });
    }
  }
  if (original) await page.setViewportSize(original);
}

async function visual(page: Page, config: Config, screen: string, raise: Raise, notes: (n: string) => void): Promise<void> {
  const root = join(config.scenarios, '..');
  const name = join('baselines', `${config.browser}-${process.platform}-${sha256(screen).slice(0, 12)}.png`);
  const file = inside(root, name, 'A visual baseline');
  const shot = await page.screenshot({ animations: 'disabled', caret: 'hide', mask: masksOf(page) });
  if (!existsSync(file)) {
    writeInside(root, name, shot, 'A visual baseline');
    notes(`Visual baseline created for ${screen}`);
    return;
  }
  const a = PNG.sync.read(readFileSync(file));
  const b = PNG.sync.read(shot);
  if (a.width !== b.width || a.height !== b.height) {
    await raise({
      rule: 'visual-change',
      severity: 'medium',
      title: 'Screen size differs from the baseline',
      detail: `${a.width}x${a.height} became ${b.width}x${b.height}.`,
      shot: true,
    });
    return;
  }
  const changed = pixelmatch(a.data, b.data, undefined, a.width, a.height, { threshold: 0.15 });
  const ratio = changed / (a.width * a.height);
  if (ratio > 0.002)
    await raise({
      rule: 'visual-change',
      severity: 'medium',
      title: `Appearance changed by ${(ratio * 100).toFixed(1)}%`,
      detail: `Baseline: ${file}. Delete it to accept the new appearance.`,
      shot: true,
    });
}

/** Losing the connection must not crash the page. Leaves the page reloaded. */
async function offline(probe: Probe, url: string, raise: Raise): Promise<void> {
  probe.reset();
  await probe.context.setOffline(true);
  await probe.page.waitForTimeout(150);
  await probe.context.setOffline(false);
  await probe.page.waitForTimeout(50);
  for (const e of new Set(probe.seen.errors)) {
    await raise({ rule: 'offline-crash', severity: 'medium', title: `Error after losing the connection: ${squash(e, 90)}`, detail: e });
  }
  probe.reset();
  await probe.goto(url).catch(() => {});
}

/** Passive review of the document response. Sends nothing extra. */
export async function headerChecks(
  headers: Record<string, string>,
  cookies: { name: string; httpOnly: boolean; secure: boolean; sameSite: string }[],
  origin: string,
  raise: Raise,
): Promise<void> {
  const missing = (rule: string, title: string, detail: string, severity: Severity = 'low') =>
    raise({
      rule: `security/${rule}`,
      severity,
      title,
      detail,
      help: 'https://cheatsheetseries.owasp.org/cheatsheets/HTTP_Headers_Cheat_Sheet.html',
    });
  const csp = headers['content-security-policy'];
  if (!csp) await missing('csp', 'No Content-Security-Policy header', 'A policy limits the damage of injected scripts.');
  else if (/script-src[^;]*'unsafe-inline'/.test(csp) && !/'nonce-|'sha256-|'strict-dynamic'/.test(csp))
    await missing('csp-unsafe-inline', 'Content-Security-Policy allows inline scripts', csp.slice(0, 300));
  if (headers['x-content-type-options']?.toLowerCase() !== 'nosniff')
    await missing('nosniff', 'X-Content-Type-Options is not "nosniff"', 'Browsers may guess content types.');
  if (!headers['x-frame-options'] && !/frame-ancestors/.test(csp ?? ''))
    await missing('framing', 'The page can be framed by any site', 'Set frame-ancestors or X-Frame-Options to prevent clickjacking.');
  if (origin.startsWith('https:') && !headers['strict-transport-security'])
    await missing('hsts', 'No Strict-Transport-Security header', 'Browsers may still try plain HTTP first.');
  for (const c of cookies.filter((k) => /sess|auth|token|sid|jwt/i.test(k.name))) {
    if (!c.httpOnly)
      await missing(
        'cookie-httponly',
        `Cookie "${squash(c.name, 40)}" is readable by scripts`,
        'Set HttpOnly on session cookies.',
        'medium',
      );
    if (origin.startsWith('https:') && !c.secure)
      await missing('cookie-secure', `Cookie "${squash(c.name, 40)}" is sent over plain HTTP`, 'Set Secure on session cookies.', 'medium');
  }
}

export { HELP };
