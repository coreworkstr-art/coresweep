import { existsSync } from 'node:fs';
import type {
  Browser,
  BrowserContext,
  BrowserContextOptions,
  ConsoleMessage,
  Dialog,
  FrameLocator,
  Locator,
  Page,
  Request,
} from 'playwright';
import * as pw from 'playwright';
import { sameName } from '../core/identity.js';
import { judgeRequest, riskOfText } from '../core/policy.js';
import type { Config, Risk, Step } from '../core/schema.js';
import { recorder, textsOf } from './inpage.js';

export const FRAME_SEP = ' >>> ';

export interface Blocked {
  method: string;
  url: string;
  reason: string;
  risk: Risk;
}

export interface SeenRequest {
  method: string;
  url: string;
  status: number;
  body: string;
  kind: string;
}

/** Everything observed on one page since the last {@link Probe.reset}. */
export interface Observation {
  errors: string[];
  consoleErrors: string[];
  requests: SeenRequest[];
  failed: SeenRequest[];
  blocked: Blocked[];
  dialogs: string[];
  downloads: number;
  popups: number;
  navigations: number;
  crashed: boolean;
}

const empty = (): Observation => ({
  errors: [],
  consoleErrors: [],
  requests: [],
  failed: [],
  blocked: [],
  dialogs: [],
  downloads: 0,
  popups: 0,
  navigations: 0,
  crashed: false,
});

/** The first request of a new window arrives before the window has a frame. */
function isTopLevel(r: Request): boolean {
  if (!r.isNavigationRequest()) return false;
  try {
    return r.frame().parentFrame() === null;
  } catch {
    return true;
  }
}

/** Browsers that run without the protection of their own sandbox. */
const exposed = new WeakSet<Browser>();
export const NO_BROWSER_SANDBOX =
  'This system does not let Chromium use its own sandbox, so it ran without one. Use "coresweep sandbox" for apps you do not trust.';
export const lacksSandbox = (b: Browser): boolean => exposed.has(b);

async function start(browser: Config['browser'], headless: boolean): Promise<Browser> {
  if (browser !== 'chromium') return pw[browser].launch({ headless });
  // Playwright switches the sandbox of Chromium off unless told otherwise. In
  // the runner container the container itself takes its place.
  const contained = process.env.CORESWEEP_ISOLATION === 'container';
  try {
    return await pw.chromium.launch({ headless, chromiumSandbox: !contained });
  } catch (e) {
    if (contained || !/sandbox/i.test(String(e))) throw e;
    const b = await pw.chromium.launch({ headless, chromiumSandbox: false });
    exposed.add(b);
    return b;
  }
}

export async function launch(config: Pick<Config, 'browser'>, headed = false): Promise<Browser> {
  try {
    return await start(config.browser, !headed);
  } catch (e) {
    if (/Executable doesn't exist|playwright install/.test(String(e))) {
      throw new Error(`The ${config.browser} browser is not installed. Run: npx playwright install ${config.browser}`);
    }
    // A complete build that cannot start is almost always held back by the
    // operating system: Smart App Control on Windows, missing packages on Linux.
    if (/spawn UNKNOWN|missing dependencies/i.test(String(e))) {
      const how =
        process.platform === 'linux'
          ? `Run: npx playwright install-deps ${config.browser}`
          : 'Windows Smart App Control may be blocking its unsigned files. Use "coresweep sandbox", which runs all browsers in a Linux container.';
      throw new Error(`${config.browser} is installed but this computer refuses to start it. ${how}`);
    }
    throw e;
  }
}

/** One isolated browser page plus the guard that watches its traffic. */
export class Probe {
  seen: Observation = empty();
  /** While true, every state-changing request is aborted. */
  guarded = false;
  readonly allBlocked: Blocked[] = [];
  #inflight = new Set<Request>();

  private constructor(
    readonly context: BrowserContext,
    readonly page: Page,
    readonly origin: string,
    readonly config: Config,
  ) {}

  static async open(browser: Browser, origin: string, config: Config, options: BrowserContextOptions = {}): Promise<Probe> {
    if (config.storageState && !existsSync(config.storageState)) throw new Error(`storageState file not found: ${config.storageState}`);
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      // Service workers would bypass request interception.
      serviceWorkers: 'block',
      acceptDownloads: false,
      permissions: [],
      ...(config.storageState ? { storageState: config.storageState } : {}),
      ...options,
    });
    context.setDefaultTimeout(5000);
    context.setDefaultNavigationTimeout(20000);
    await context.addInitScript(recorder);
    const page = await context.newPage();
    const probe = new Probe(context, page, origin, config);
    await probe.#guard();
    probe.#listen();
    return probe;
  }

  async #guard(): Promise<void> {
    const note = (b: Blocked) => {
      this.seen.blocked.push(b);
      this.allBlocked.push(b);
    };
    await this.context.route('**/*', async (route) => {
      const r = route.request();
      const url = r.url();
      let v: ReturnType<typeof judgeRequest>;
      try {
        v = judgeRequest(
          { method: r.method(), url, body: r.postData(), isNavigation: isTopLevel(r) },
          this.origin,
          this.config.policy,
          this.guarded,
        );
      } catch {
        // A request that cannot be judged does not leave.
        v = { ok: false, reason: 'request could not be inspected', risk: 'unknown' };
      }
      if (v.ok) return route.continue().catch(() => {});
      note({ method: r.method(), url, reason: v.reason, risk: v.risk });
      return route.abort('blockedbyclient').catch(() => {});
    });
    await this.context.routeWebSocket(/.*/, (ws) => {
      const v = judgeRequest({ method: 'GET', url: ws.url() }, this.origin, { ...this.config.policy, thirdParty: 'block' }, this.guarded);
      if (!v.ok) {
        note({ method: 'WS', url: ws.url(), reason: v.reason, risk: v.risk });
        ws.close({ code: 1008, reason: 'blocked by CoreSweep' }).catch(() => {});
        return;
      }
      const server = ws.connectToServer();
      ws.onMessage((m) => {
        const verdict = judgeRequest(
          { method: 'POST', url: ws.url(), body: typeof m === 'string' ? m : '' },
          this.origin,
          this.config.policy,
          this.guarded,
        );
        if (verdict.ok) server.send(m);
        else note({ method: 'WS', url: ws.url(), reason: verdict.reason, risk: verdict.risk });
      });
      server.onMessage((m) => ws.send(m));
    });
  }

  #listen(): void {
    const p = this.page;
    p.on('pageerror', (e) => this.seen.errors.push(`${e.name}: ${e.message}`.slice(0, 500)));
    p.on('console', (m: ConsoleMessage) => {
      // The browser logs failed requests itself; those are tracked separately.
      if (
        m.type() === 'error' &&
        !/Failed to load resource|net::ERR_|blocked by client|NS_ERROR|due to access control|Opener-Policy header has been ignored/i.test(
          m.text(),
        )
      )
        this.seen.consoleErrors.push(m.text().slice(0, 500));
    });
    p.on('crash', () => {
      this.seen.crashed = true;
    });
    p.on('dialog', (d: Dialog) => {
      this.seen.dialogs.push(`${d.type()}: ${d.message()}`.slice(0, 300));
      // Declining keeps confirm() guarded flows from running.
      (d.type() === 'alert' || d.type() === 'beforeunload' ? d.accept() : d.dismiss()).catch(() => {});
    });
    p.on('download', (d) => {
      this.seen.downloads += 1;
      d.cancel().catch(() => {});
    });
    p.on('popup', (w) => {
      this.seen.popups += 1;
      w.close().catch(() => {});
    });
    p.on('framenavigated', (f) => {
      if (f === p.mainFrame()) this.seen.navigations += 1;
    });
    p.on('request', (r) => this.#inflight.add(r));
    const done = async (r: Request, failed: boolean) => {
      const seen = this.seen;
      const status = failed ? 0 : ((await r.response().catch(() => null))?.status() ?? 0);
      const rec: SeenRequest = { method: r.method(), url: r.url(), status, body: r.postData() ?? '', kind: r.resourceType() };
      seen.requests.push(rec);
      const cancelled =
        failed &&
        /ERR_ABORTED|BLOCKED_BY_CLIENT|cancelled|NS_BINDING_ABORTED|Load request cancelled|Blocked by/i.test(r.failure()?.errorText ?? '');
      if (!cancelled && (failed || status >= 400) && !seen.blocked.some((b) => b.url === rec.url)) seen.failed.push(rec);
    };
    // A request stays open until its answer is on record. Otherwise settle()
    // could return in between, and a check would not see the answer.
    const record = (r: Request, failed: boolean) =>
      void done(r, failed)
        .catch(() => {})
        .finally(() => this.#inflight.delete(r));
    p.on('requestfinished', (r) => record(r, false));
    p.on('requestfailed', (r) => record(r, true));
  }

  reset(): void {
    this.seen = empty();
  }

  /** DOM changes so far, embedded frames included. */
  async mutations(): Promise<number> {
    const counts = await Promise.all(
      this.page.frames().map(async (f) => {
        const n = await f
          .evaluate(() => {
            const cs = (window as unknown as { __cs?: { mutations: number; watched: Node; watch: (n: Node) => void } }).__cs;
            if (cs && cs.watched !== document) cs.watch(document);
            return cs?.mutations;
          })
          .catch(() => 0);
        if (n === undefined) await f.evaluate(recorder).catch(() => {});
        return n ?? 0;
      }),
    );
    return counts.reduce((a, b) => a + b, 0);
  }

  /** Forgets loading problems of a page that has its own visit. */
  forgetLoading(): void {
    this.seen.failed = this.seen.failed.filter((r) => r.method !== 'GET');
    this.seen.errors = [];
    this.seen.consoleErrors = [];
  }

  /** Waits until network and DOM have been quiet for a moment. */
  async settle(maxMs = 2500): Promise<void> {
    const end = Date.now() + maxMs;
    // The answer to a write decides what the checks conclude, so a slow machine
    // gets more time for it. Streams and polling use GET and do not hold it up.
    const open = () => Date.now() < end + 10_000 && [...this.#inflight].some((r) => !['GET', 'HEAD', 'OPTIONS'].includes(r.method()));
    await this.page.waitForLoadState('domcontentloaded', { timeout: maxMs }).catch(() => {});
    let last = await this.mutations();
    let quiet = 0;
    while ((Date.now() < end || open()) && quiet < 3) {
      await new Promise((r) => setTimeout(r, 40));
      const now = await this.mutations();
      quiet = now === last && this.#inflight.size === 0 ? quiet + 1 : 0;
      last = now;
    }
  }

  async goto(url: string): Promise<number> {
    this.#inflight.clear();
    const res = await this.page.goto(url, { waitUntil: 'domcontentloaded' });
    await this.settle(5000);
    return res?.status() ?? 200;
  }

  scope(frame: string): Page | FrameLocator {
    if (!frame) return this.page;
    const [first = '', ...rest] = frame.split(FRAME_SEP);
    return rest.reduce((f, s) => f.frameLocator(s), this.page.frameLocator(first));
  }

  /**
   * Finds a control by its candidates, most resilient first. A candidate only
   * counts when it matches exactly one element. The last candidate is the
   * position in the page, which can belong to another control by now. It counts
   * only for one of the matches of a better candidate, or if the name fits.
   */
  async resolve(locators: string[], frame = '', name?: string): Promise<{ locator: Locator; index: number } | undefined> {
    const scope = this.scope(frame);
    let several: Locator | undefined;
    for (const [index, sel] of locators.entries()) {
      const locator = scope.locator(sel);
      const n = await locator.count().catch(() => 0);
      const position = index === locators.length - 1;
      if (n > 1 && !position) several ??= locator;
      if (n !== 1) continue;
      if (!position || name === undefined) return { locator, index };
      if (several)
        return (await several
          .and(locator)
          .count()
          .catch(() => 0)) === 1
          ? { locator, index }
          : undefined;
      const found = await locator.evaluate(textsOf).catch(() => undefined);
      const fits = found !== undefined && sameName(name, found) && (riskOfText(name) || !riskOfText(found));
      return fits ? { locator, index } : undefined;
    }
    return undefined;
  }

  /**
   * Like resolve(), but gives a page time that is still working on the last
   * step. Deriving a key from a password shows no sign of it for a second. A
   * page that is drawn in parts can show another button of the same name first,
   * so a control in an unexpected place is taken only if nothing better comes.
   */
  async find(locators: string[], frame = '', name?: string, maxMs = 5000): Promise<{ locator: Locator; index: number } | undefined> {
    const start = Date.now();
    for (;;) {
      const found = await this.resolve(locators, frame, name);
      const waited = Date.now() - start;
      // An id can point at the button before the page has given it its new role.
      const texts =
        found && name && found.index < locators.length - 1 ? await found.locator.evaluate(textsOf).catch(() => undefined) : undefined;
      const fits = texts === undefined || !name || sameName(name, texts);
      if (waited > (found ? (fits ? 1000 : 2500) : maxMs)) return found;
      const place = locators.at(-1) ?? '';
      if (
        found &&
        fits &&
        (found.index === locators.length - 1 ||
          (await found.locator
            .and(this.scope(frame).locator(place))
            .count()
            .catch(() => 0)) === 1)
      )
        return found;
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  /** Clicks like a user: a hidden checkbox is operated through its label. */
  async click(loc: Locator): Promise<void> {
    const label = await loc
      .evaluateHandle((n) => {
        const r = n.getBoundingClientRect();
        const s = getComputedStyle(n);
        const hidden =
          r.width < 3 || r.height < 3 || r.right <= 0 || r.bottom + scrollY <= 0 || s.opacity === '0' || s.pointerEvents === 'none';
        return hidden ? [...((n as HTMLInputElement).labels ?? [])].find((l) => l.checkVisibility() && l.offsetWidth > 2) : undefined;
      })
      .catch(() => null);
    const shown = label?.asElement();
    if (shown) await shown.click({ timeout: 2000 }).catch(() => loc.click());
    else await loc.click();
  }

  /** Repeats recorded steps, returning the first one that no longer works. */
  async replay(steps: Step[]): Promise<Step | undefined> {
    for (const s of steps) {
      try {
        if (s.action === 'goto') await this.goto(new URL(s.value ?? '/', this.origin).href);
        else if (s.action === 'press' && !s.locators) {
          await this.page.keyboard.press(s.value ?? 'Escape');
          await this.settle();
        } else if (s.action === 'hover') {
          await this.scope(s.frame ?? '')
            .locator(s.locators?.[0] ?? 'body')
            .hover();
          await this.settle();
        } else {
          let target = await this.find(s.locators ?? [], s.frame, s.name ?? '');
          // Other controls of this name can still be on their way.
          if (target && (await target.locator.count()) !== 1) target = await this.find(s.locators ?? [], s.frame, s.name ?? '');
          if (!target) return s;
          this.guarded = s.guarded ?? false;
          if (s.action === 'fill') await target.locator.fill(s.value ?? '');
          else if (s.action === 'press') await target.locator.press(s.value ?? 'Enter');
          else if (s.action === 'select') await target.locator.selectOption(s.value ?? '');
          else if (s.action === 'check') {
            if (!(await target.locator.isChecked())) await this.click(target.locator);
          } else
            await this.click(target.locator).catch(async (err) => {
              const again = /strict mode violation/.test(String(err))
                ? await this.find(s.locators ?? [], s.frame, s.name ?? '')
                : undefined;
              if (!again) throw err;
              await this.click(again.locator);
            });
          await this.settle();
        }
      } catch {
        return s;
      } finally {
        this.guarded = false;
      }
    }
    return undefined;
  }

  async close(): Promise<void> {
    await this.context.close().catch(() => {});
  }
}
