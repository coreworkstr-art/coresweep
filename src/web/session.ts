import { existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import type {
  Browser,
  BrowserContext,
  BrowserContextOptions,
  ConsoleMessage,
  Dialog,
  ElementHandle,
  FrameLocator,
  JSHandle,
  Locator,
  Page,
  Request,
  Response,
  Route,
} from 'playwright';
import * as pw from 'playwright';
import { sameName } from '../core/identity.js';
import { type Decision, decide, judgeRequest, riskOfText, risksOf, strictest } from '../core/policy.js';
import { redact, secretsIn } from '../core/redact.js';
import type { Config, Risk, Step } from '../core/schema.js';
import { collect, type RawElement, recorder, textsOf } from './inpage.js';
import {
  CLOSE_NOTE,
  EXIT_NOTE,
  EXIT_SEEN,
  isWithheld,
  PRELUDE_PATH,
  plainUrl,
  preludeFor,
  restrict,
  SHARED_NOTE,
  sealExit,
  WORKER_NOTE,
  WORKER_STARTED,
  withhold,
  withholdArgs,
  workerType,
} from './workers.js';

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
  /** It was on its way while a scenario had cut the connection. */
  offline?: boolean;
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
  /** Errors that only exist because CoreSweep took a feature away. */
  withheld: number;
  /** How many errors were there when the first request was stopped. Later ones can be its result. */
  undisturbed?: { errors: number; consoleErrors: number };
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
  withheld: 0,
});

/** The page left the app for another origin, which nobody has allowed. */
export class AwayError extends Error {
  constructor(
    origin: string,
    readonly landed: string,
  ) {
    super(`${origin} redirects to ${landed}, which is not the app`);
  }
}

/** The policy does not permit a control as it is now, right before its use. */
export class RefusedError extends Error {
  constructor(readonly decision: Decision) {
    super(decision.reason);
  }
}

/** Something took too long, or went on after the run was cancelled. */
export class LateError extends Error {
  constructor(
    message: string,
    readonly cancelled = false,
  ) {
    super(message);
  }
}

/** How long work may go on after the run was cancelled. */
const CANCEL_GRACE = 5000;

/** Waits for work inside a page, but not for ever: a page can keep its main thread busy. */
export async function within<T>(ms: number, what: string, work: Promise<T>, signal?: AbortSignal): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let stop = () => {};
  const late = new Promise<never>((_, fail) => {
    timer = setTimeout(() => fail(new LateError(`${what} did not answer within ${Math.round(ms / 1000)} s`)), ms);
    stop = () => {
      clearTimeout(timer);
      timer = setTimeout(() => fail(new LateError('The run was cancelled', true)), CANCEL_GRACE);
    };
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

/** Closes a page or a browser. One that does not answer any more is left behind. */
export const closeSoon = (thing: { close(): Promise<void> }): Promise<void> => within(10_000, 'The browser', thing.close()).catch(() => {});

/** Where a screen can show what somebody typed or chose, in all its frames. */
const PRIVATE = 'input,textarea,select,[contenteditable]:not([contenteditable="false" i]),[data-sensitive]';
export const masksOf = (page: Page): Locator[] => page.frames().map((f) => f.locator(PRIVATE));

/** A binary message as text, or undefined if it is something else. */
function readable(data: string | Buffer): string | undefined {
  if (typeof data === 'string') return data;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: binary formats are full of them, text is not
    return /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text) ? undefined : text;
  } catch {
    return undefined;
  }
}

/** Bodies of these types are binary by nature. Their request is judged by its address. */
const BINARY = /^(?:image|audio|video|font)\/|^application\/(?:octet-stream|pdf|zip|wasm|grpc|(?:x-|vnd\.google\.)?protobuf|vnd\.)/;

const unzipped = (raw: Buffer): Buffer | undefined => {
  try {
    return gunzipSync(raw, { maxOutputLength: 4_000_000 });
  } catch {
    return undefined;
  }
};

/** The body of a request as text, and whether there is more in it than anybody can read. */
export function bodyOf(raw: Buffer | null, contentType = ''): { body: string | null; unreadable: boolean } {
  if (!raw) return { body: null, unreadable: false };
  const bytes = raw[0] === 0x1f && raw[1] === 0x8b ? unzipped(raw) : raw;
  const text = bytes && readable(bytes);
  if (text !== undefined) return { body: text, unreadable: false };
  const body = raw.toString('utf8');
  const type = contentType.trim().toLowerCase();
  // The names and texts of a form stay readable next to an uploaded file.
  const known = type.startsWith('multipart/form-data') ? /^\s*--/.test(body) : BINARY.test(type);
  return { body, unreadable: !known };
}

/** How long a page that is being left can take to send its last requests. */
const LAST_WORDS = 200;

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
  readonly allBlocked: Blocked[] = [];
  /** What a reader of the report should know about this page. */
  readonly notes = new Set<string>();
  #inflight = new Set<Request>();
  #held = false;
  /** The document in which a link raised the guard. When it is gone, the link has done its work. */
  #until: JSHandle | undefined;
  /** Requests that were on their way while the connection was cut. */
  #cut = new WeakSet<Request>();
  #offline = false;
  /** The address of a page of the app that could not be loaded. */
  #lost: string | undefined;
  /** How many of our own tools may open a window at the moment. */
  #lent = 0;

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
    await context.addInitScript(withhold, withholdArgs);
    if (config.browser === 'chromium') await context.addInitScript(sealExit, EXIT_SEEN);
    await context.addInitScript(recorder);
    const page = await context.newPage();
    const probe = new Probe(context, page, origin, config);
    await probe.#guard();
    probe.#listen();
    return probe;
  }

  /** Whether every state-changing request is aborted. */
  get held(): boolean {
    return this.#held;
  }

  /**
   * Aborts every state-changing request from now on, because a control with an
   * unclear effect is used. Nobody knows when that effect comes, so this lasts
   * until CoreSweep loads another document and the page is gone.
   */
  hold(): void {
    this.#held = true;
    this.#until = undefined;
  }

  /** A link leads to another page. Once that has replaced this one, the page is as good as opened by its address. */
  async #holdForLink(): Promise<void> {
    if (this.#held && !this.#until) return;
    this.#held = true;
    this.#until = await this.page.evaluateHandle(() => document);
  }

  async #afterLink(): Promise<void> {
    const old = this.#until;
    if (!old) return;
    const gone = await old.evaluate(() => false).catch(() => true);
    if (!gone || this.#until !== old) return;
    await new Promise((r) => setTimeout(r, LAST_WORDS));
    this.#until = undefined;
    this.#held = false;
  }

  /** Windows of the app are closed at once, so what one of them still wants to write was never looked at. */
  #fromWindow(r: Request): boolean {
    try {
      return !r.isNavigationRequest() && r.frame().page() !== this.page;
    } catch {
      return false;
    }
  }

  /** Cuts the connection of the page, or restores it. */
  async setOffline(offline: boolean): Promise<void> {
    if (offline) this.#offline = true;
    await this.context.setOffline(offline);
    this.#offline = offline;
  }

  /** The other origin on which the page ended up, if any. */
  away(): string | undefined {
    const u = URL.parse(this.page.url());
    return u && /^https?:$/.test(u.protocol) && u.origin !== this.origin ? u.origin : undefined;
  }

  /** Throws if the page is not on the app any more. */
  stay(): void {
    const away = this.away();
    if (away) throw new AwayError(this.origin, away);
  }

  /** Throws unless a page of the app is open. On an error page of the browser everything is absent. */
  here(): void {
    this.stay();
    if (this.#lost !== undefined) throw new Error(`${this.#lost} could not be loaded`);
    if (URL.parse(this.page.url())?.origin !== this.origin) throw new Error('no page of the app is open');
  }

  /**
   * Judges a control as it is now, right before its use. Its label may have
   * changed since it was listed. Throws if the policy does not permit it.
   */
  async permit(loc: Locator | ElementHandle<Element>): Promise<Decision> {
    this.stay();
    await this.#afterLink();
    const raw = await (loc as Locator).evaluate(collect as (e: Element) => RawElement[]);
    const { policy } = this.config;
    const [first, ...rest] = raw.flatMap((r) => {
      const el = { role: r.role, name: r.name, context: r.context, locators: r.locators, inputType: r.inputType, href: r.href };
      // A label for screen readers can say something else than the text on the button.
      return [decide(el, policy), ...(risksOf(r.shown, policy.dangerWords).length ? [decide({ ...el, name: r.shown }, policy)] : [])];
    });
    if (!first) throw new Error('The control could not be read');
    const decision = strictest(first, ...rest);
    if (decision.verdict === 'block') throw new RefusedError(decision);
    if (decision.verdict === 'guarded') {
      const [{ role, href } = { role: '', href: '' }] = raw;
      if (role === 'link' && href && !/^(?:#|javascript:)/i.test(href)) await this.#holdForLink();
      else this.hold();
    }
    return decision;
  }

  /**
   * Uses a control. Playwright looks for an element and waits for it at every
   * call, so a judged control could be another one by the time it is used. Here
   * the waiting comes first, then the policy, then the use of that very element.
   */
  async use<T>(
    loc: Locator,
    act: (h: ElementHandle<Element>) => Promise<T>,
    { mouse = false, state = 'enabled' as 'enabled' | 'editable' | '', judge = true, timeout = 5000 } = {},
  ): Promise<T> {
    // Some pages draw their controls anew all the time.
    const end = Date.now() + 2 * timeout;
    for (;;) {
      const h = (await loc.elementHandle({ timeout })) as ElementHandle<Element>;
      let acting = false;
      try {
        if (mouse) await (await this.#target(h)).hover({ timeout });
        if (state) await h.waitForElementState(state, { timeout });
        this.stay();
        if (judge) {
          await this.permit(h);
          const inner = mouse ? await this.#inMiddle(h) : undefined;
          if (inner) await this.permit(inner);
        }
        acting = true;
        return await act(h);
      } catch (e) {
        // The page has drawn the control anew.
        const replaced = acting ? /not attached/ : /not attached|context was destroyed|Cannot find context|detached/i;
        if (Date.now() > end || e instanceof RefusedError || !replaced.test(String(e))) throw e;
      } finally {
        await h.dispose().catch(() => {});
      }
    }
  }

  /** Answers for a worker script: the original with the restriction in front. */
  async #serveWorker(route: Route, url: string, type: string): Promise<void> {
    const res = await route.fetch({ url });
    if (new URL(res.url()).origin !== new URL(url).origin) return route.abort('blockedbyclient');
    return route.fulfill(await restrict(res, type));
  }

  async #guard(): Promise<void> {
    const note = (b: Blocked) => {
      if (b.risk !== 'external')
        this.seen.undisturbed ??= { errors: this.seen.errors.length, consoleErrors: this.seen.consoleErrors.length };
      this.seen.blocked.push(b);
      this.allBlocked.push(b);
    };
    await this.context.route('**/*', async (route) => {
      const r = route.request();
      const url = plainUrl(r.url());
      const prelude = preludeFor(url);
      if (prelude) return route.fulfill(prelude).catch(() => {});
      let v: ReturnType<typeof judgeRequest>;
      try {
        const { body, unreadable } = bodyOf(r.postDataBuffer(), r.headers()['content-type']);
        const isNavigation = isTopLevel(r);
        v = judgeRequest(
          {
            method: r.method(),
            url,
            body,
            isNavigation,
            headers: r.headers(),
            kind: r.resourceType(),
            // WebKit does not tell a file or blob from no body at all.
            unreadable: unreadable || (body === null && this.config.browser === 'webkit'),
          },
          this.origin,
          this.config.policy,
          this.#held || this.#fromWindow(r),
        );
      } catch {
        // A request that cannot be judged does not leave.
        v = { ok: false, reason: 'request could not be inspected', risk: 'unknown' };
      }
      const worker = workerType(r.url());
      if (v.ok && worker) return this.#serveWorker(route, url, worker).catch(() => route.abort('failed').catch(() => {}));
      if (v.ok) return route.continue().catch(() => {});
      note({ method: r.method(), url, reason: v.reason, risk: v.risk });
      return route.abort('blockedbyclient').catch(() => {});
    });
    await this.context.routeWebSocket(/.*/, (ws) => {
      const v = judgeRequest({ method: 'GET', url: ws.url() }, this.origin, { ...this.config.policy, thirdParty: 'block' }, this.#held);
      if (!v.ok) {
        note({ method: 'WS', url: ws.url(), reason: v.reason, risk: v.risk });
        ws.close({ code: 1008, reason: 'blocked by CoreSweep' }).catch(() => {});
        return;
      }
      const server = ws.connectToServer();
      ws.onMessage((m) => {
        const body = readable(m);
        const verdict = judgeRequest(
          { method: 'POST', url: ws.url(), body, unreadable: body === undefined },
          this.origin,
          this.config.policy,
          this.#held,
        );
        if (verdict.ok) server.send(m);
        else note({ method: 'WS', url: ws.url(), reason: verdict.reason, risk: verdict.risk });
      });
      server.onMessage((m) => ws.send(m));
    });
  }

  #listen(): void {
    const p = this.page;
    p.on('pageerror', (e) => {
      const text = `${e.name}: ${e.message}`;
      if (isWithheld(text)) {
        this.notes.add(SHARED_NOTE);
        this.seen.withheld += 1;
      } else this.seen.errors.push(this.#clean(text, 500));
    });
    p.on('console', (m: ConsoleMessage) => {
      if (m.text() === WORKER_STARTED) this.notes.add(WORKER_NOTE);
      if (m.text() === EXIT_SEEN) this.notes.add(EXIT_NOTE);
      // The browser logs failed requests itself; those are tracked separately.
      if (
        m.type() === 'error' &&
        !/Failed to load resource|net::ERR_|blocked by client|NS_ERROR|due to access control|Opener-Policy header has been ignored/i.test(
          m.text(),
        )
      )
        this.seen.consoleErrors.push(this.#clean(m.text(), 500));
    });
    p.on('crash', () => {
      this.seen.crashed = true;
    });
    p.on('dialog', (d: Dialog) => {
      this.seen.dialogs.push(this.#clean(`${d.type()}: ${d.message()}`, 300));
      // Declining keeps confirm() guarded flows from running.
      (d.type() === 'alert' || d.type() === 'beforeunload' ? d.accept() : d.dismiss()).catch(() => {});
    });
    p.on('download', (d) => {
      this.seen.downloads += 1;
      d.cancel().catch(() => {});
    });
    // Windows that a new window opens count as well.
    this.context.on('page', async (w) => {
      if (this.#lent && !(await w.opener().catch(() => null))) return;
      this.seen.popups += 1;
      await this.#shut(w);
    });
    p.on('framenavigated', (f) => {
      if (f === p.mainFrame()) this.seen.navigations += 1;
    });
    p.on('request', (r) => {
      this.#inflight.add(r);
      if (this.#offline) this.#cut.add(r);
    });
    const done = async (r: Request, failed: boolean) => {
      const seen = this.seen;
      const status = failed ? 0 : ((await r.response().catch(() => null))?.status() ?? 0);
      const rec: SeenRequest = { method: r.method(), url: plainUrl(r.url()), status, body: r.postData() ?? '', kind: r.resourceType() };
      if (this.#offline || this.#cut.has(r)) rec.offline = true;
      seen.requests.push(rec);
      const cancelled =
        failed &&
        /ERR_ABORTED|BLOCKED_BY_CLIENT|cancelled|NS_BINDING_ABORTED|Load request cancelled|Blocked by/i.test(r.failure()?.errorText ?? '');
      const ours = failed && seen.blocked.some((b) => b.url === rec.url && b.method === rec.method);
      if (!cancelled && (failed || status >= 400) && !ours) seen.failed.push(rec);
      if (!cancelled && isTopLevel(r) && r.frame() === p.mainFrame()) this.#lost = failed ? rec.url : undefined;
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

  /** For a tool of ours that needs a window of its own. All others are closed at once, and what is left goes at the end. */
  async lend<T>(work: () => Promise<T>): Promise<T> {
    this.#lent += 1;
    try {
      return await work();
    } finally {
      this.#lent -= 1;
      if (!this.#lent) await this.#closeOthers();
    }
  }

  async #closeOthers(): Promise<void> {
    await Promise.all(this.context.pages().map((w) => (w === this.page ? undefined : this.#shut(w))));
  }

  /**
   * Closes a window. Firefox and WebKit show what a page sends when it is left,
   * but not what it sends when its window is closed. So it is left first.
   */
  async #shut(w: Page): Promise<void> {
    if (this.config.browser !== 'chromium') {
      await w.goto('about:blank', { timeout: 3000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, LAST_WORDS));
    }
    await closeSoon(w);
  }

  /** Values of the person are hidden before a text is cut, while they are still whole. */
  #clean(text: string, max: number): string {
    return redact(text, secretsIn(process.env)).slice(0, max);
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
    if (this.seen.undisturbed) this.seen.undisturbed = { errors: 0, consoleErrors: 0 };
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
    // What a stopped request breaks can show late on a slow machine. It must not
    // be taken for the work of the next control.
    const enough = () => (this.seen.blocked.some((b) => b.risk !== 'external') ? 12 : 3);
    while ((Date.now() < end || open()) && quiet < enough()) {
      await new Promise((r) => setTimeout(r, 40));
      const now = await this.mutations();
      quiet = now === last && this.#inflight.size === 0 ? quiet + 1 : 0;
      last = now;
    }
  }

  /**
   * Leaves a page with the guard up. Many apps save when a page is closed, so
   * the page has to be gone, and its last requests judged, before the guard ends.
   */
  async #leave(): Promise<void> {
    await this.#closeOthers();
    if (!this.#held) return;
    await this.page.goto('about:blank');
    await new Promise((r) => setTimeout(r, LAST_WORDS));
    this.#until = undefined;
    this.#held = false;
  }

  /** Loads a document. The page before it is gone then, and with it what it was still about to do. */
  async #load(load: () => Promise<Response | null>): Promise<number> {
    await this.#leave();
    this.#inflight.clear();
    const res = await load();
    await this.settle(5000);
    this.stay();
    return res?.status() ?? 200;
  }

  /** Opens an address of the app. Throws {@link AwayError} if it leads somewhere else. */
  goto(url: string): Promise<number> {
    return this.#load(() => this.page.goto(url, { waitUntil: 'domcontentloaded' }));
  }

  reload(): Promise<number> {
    const [url, held] = [this.page.url(), this.#held];
    return this.#load(() =>
      held ? this.page.goto(url, { waitUntil: 'domcontentloaded' }) : this.page.reload({ waitUntil: 'domcontentloaded' }),
    );
  }

  /** Goes back like a user. The empty page of {@link Probe.#leave} is no stop. */
  async back(): Promise<void> {
    await this.page.goBack();
    if (this.page.url() === 'about:blank') await this.page.goBack();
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

  /** What the mouse has to meet: the control, or its label if a style hides the control. */
  async #target(h: ElementHandle<Element>): Promise<ElementHandle<Element>> {
    const label = await h
      .evaluateHandle((n) => {
        const r = n.getBoundingClientRect();
        const s = getComputedStyle(n);
        const hidden =
          r.width < 3 || r.height < 3 || r.right <= 0 || r.bottom + scrollY <= 0 || s.opacity === '0' || s.pointerEvents === 'none';
        return hidden ? [...((n as HTMLInputElement).labels ?? [])].find((l) => l.checkVisibility() && l.offsetWidth > 2) : undefined;
      })
      .catch(() => null);
    return label?.asElement() ?? h;
  }

  /** Another control in the middle of an element, where a click on the element goes. */
  async #inMiddle(h: ElementHandle<Element>): Promise<ElementHandle<Element> | undefined> {
    const found = await h.evaluateHandle((n) => {
      if (!n.isConnected) throw new Error('Element is not attached to the DOM');
      const r = n.getBoundingClientRect();
      const [x, y] = [r.x + r.width / 2, r.y + r.height / 2];
      let hit = (n.getRootNode() as Document | ShadowRoot).elementFromPoint(x, y);
      for (let next = hit?.shadowRoot?.elementFromPoint(x, y); next && next !== hit; next = hit?.shadowRoot?.elementFromPoint(x, y))
        hit = next;
      const control = hit?.closest(
        'button,a[href],input,select,textarea,summary,[role=button],[role=link],[role=menuitem],[role=tab],[role=switch],[role=checkbox],[role=radio],[role=option]',
      );
      return control && control !== n && !control.contains(n) ? control : undefined;
    });
    return found.asElement() ?? undefined;
  }

  /** Judges a control and clicks it like a user: a hidden checkbox is operated through its label. */
  click(loc: Locator, options: { timeout?: number; judge?: boolean; twice?: boolean } = {}): Promise<void> {
    const { twice, ...rest } = options;
    return this.use(
      loc,
      async (h) => {
        const target = await this.#target(h);
        const timeout = rest.timeout ?? 5000;
        if (twice) await target.dblclick({ timeout });
        else await target.click({ timeout });
      },
      { ...rest, mouse: true },
    );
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
          if (s.guarded) this.hold();
          const { locator } = target;
          if (s.action === 'fill') await this.use(locator, (h) => h.fill(s.value ?? ''), { state: 'editable' });
          else if (s.action === 'press') await this.use(locator, (h) => h.press(s.value ?? 'Enter'));
          else if (s.action === 'select') await this.use(locator, (h) => h.selectOption({ value: s.value ?? '' }));
          else if (s.action === 'check' || s.action === 'uncheck') {
            // Taking a tick away never adds a risk.
            if ((await locator.isChecked()) !== (s.action === 'check')) await this.click(locator, { judge: s.action === 'check' });
          } else
            await this.click(locator).catch(async (err) => {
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
      }
    }
    return undefined;
  }

  /** Leaves the page with the guard up before its window is closed, for the reason given at {@link Probe.#shut}. */
  async close(): Promise<void> {
    const before = this.allBlocked.length;
    this.hold();
    const leave = async () => {
      await this.#closeOthers();
      // An empty page of the same origin, answered by the route. It can say what the page before it wanted to send.
      await this.page.goto(this.origin + PRELUDE_PATH);
      if (this.config.browser !== 'chromium') await new Promise((r) => setTimeout(r, LAST_WORDS));
    };
    // A page that hangs cannot be left, but it can be cut off.
    await within(5000, 'The page', leave()).catch(() => within(2000, 'The browser', this.context.setOffline(true)).catch(() => {}));
    if (this.allBlocked.slice(before).some((b) => b.risk !== 'external')) this.notes.add(CLOSE_NOTE);
    return closeSoon(this.context);
  }
}
