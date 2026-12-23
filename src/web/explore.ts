import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { elementId, groupKey, routeKey, sha256, squash } from '../core/identity.js';
import { type Ledger, NOT_OPERATED, NOT_REPEATED, SAMPLED } from '../core/ledger.js';
import { decide, riskOfText } from '../core/policy.js';
import type { Config, ElementRecord, Finding, LedgerEntry, Risk, Status, Step } from '../core/schema.js';
import { headerChecks, type Raise, screenChecks, universal } from './checks.js';
import {
  around,
  collect,
  fieldsOf,
  hoverable,
  markOf,
  neighbours,
  type Overlay,
  overlay,
  type RawElement,
  type RawField,
} from './inpage.js';
import { type Blocked, FRAME_SEP, Probe } from './session.js';
import { type FormCase, formCases, invalidValue, PROBE_ATTR, validValue } from './values.js';

type RawFinding = Omit<Finding, 'id' | 'occurrences'>;

/** Element record plus the facts that only matter while exploring. */
export interface Discovered {
  element: ElementRecord;
  mouseOnly: boolean;
  submits: string;
  hook: string;
  landmark: string;
  hit: boolean;
  /** Extra step that makes the control appear. */
  via?: Step;
  /** Counts the pages of a wizard that share one "Continue" button. */
  stage?: number;
}

/** A form that sends data is not repeated for more than this many controls behind it. */
const BEHIND_SENDING = 5;
const YES_NO = [() => true, () => false] as const;
const MAX_STAGES = 12;
/** How far from a button its fields may be. */
const NEAR = 4;
const ANYWHERE = 100;

interface Outcome {
  status: Exclude<Status, 'pending'>;
  reason?: string;
  risk?: Risk;
  effects: string[];
  findings: RawFinding[];
  discovered: Discovered[];
  /** What led to the discovered controls, if it was not a plain click. */
  steps?: Step[];
  route?: string;
  blocked: Blocked[];
  /** Reaching the discovered controls sends data to a server. */
  sends?: boolean;
  /** A step of a wizard asked for a password and did not go on. */
  refused?: boolean;
  /** The form led past the sign-in or set-up screen. */
  entered?: boolean;
}

interface Visit {
  url: string;
  wanted: string;
  landed?: string;
  /** Controls with the steps that make them reachable. */
  groups: { items: Discovered[]; path: Step[] }[];
  /** Label of an overlay that could not be closed. */
  stuck?: string;
  signIn: boolean;
  findings: RawFinding[];
  notes: string[];
  blocked: Blocked[];
}

export interface ExploreResult {
  screens: string[];
  blocked: Blocked[];
  notes: string[];
  /** The sweep did not get past the entrance of the app. */
  walled: boolean;
}

/** Converts untrusted page data into records with stable identities. */
export function toRecords(raw: RawElement[], screen: string, frame: string, known = new Map<string, number>()): Discovered[] {
  return raw.map((r) => {
    const group = groupKey({ platform: 'web', screen, frame, role: r.role, name: r.name, hook: r.hook || undefined, landmark: r.landmark });
    const ordinal = known.get(group) ?? 0;
    known.set(group, ordinal + 1);
    return {
      mouseOnly: r.mouseOnly,
      submits: r.submits,
      hook: r.hook,
      landmark: r.landmark,
      hit: r.hit === true,
      element: {
        id: elementId(group, ordinal),
        platform: 'web' as const,
        screen,
        role: r.role,
        name: squash(r.name),
        locators: r.locators,
        frame,
        ...(r.inputType ? { inputType: r.inputType } : {}),
        ...(r.href ? { href: r.href } : {}),
        context: r.context,
        group,
        disabled: r.disabled,
      },
    };
  });
}

/** Lists every control on the page, its shadow roots and same-origin frames. */
export async function inventory(page: Page, origin: string, allowOrigins: string[] = []): Promise<Discovered[]> {
  const screen = routeKey(page.url());
  const known = new Map<string, number>();
  const out = toRecords(await page.evaluate(collect), screen, '', known);
  const trusted = new Set([origin, ...allowOrigins.map((o) => new URL(o).origin)]);
  for (const f of page.frames()) {
    if (f === page.mainFrame()) continue;
    const chain: string[] = [];
    let ok = true;
    for (let c: typeof f | null = f; c?.parentFrame(); c = c.parentFrame()) {
      const handle = await c.frameElement().catch(() => null);
      const sel = await handle
        ?.evaluate((node) => {
          const e = node as HTMLIFrameElement;
          if (!e.checkVisibility()) return '';
          const tag = e.tagName.toLowerCase();
          if (e.id) return `${tag}#${CSS.escape(e.id)}`;
          const name = e.getAttribute('name') ?? e.getAttribute('title');
          if (name) return `${tag}[${e.hasAttribute('name') ? 'name' : 'title'}=${JSON.stringify(name)}]`;
          return `${tag} >> nth=${[...document.querySelectorAll(tag)].indexOf(e)}`;
        })
        .catch(() => '');
      if (!sel) ok = false;
      else chain.unshift(sel);
    }
    if (!ok || !chain.length) continue;
    const path = chain.join(FRAME_SEP);
    const url = f.url();
    const inherits = url === 'about:blank' || url === 'about:srcdoc' || url === '';
    if (inherits || trusted.has(new URL(url).origin)) {
      const raw = await f.evaluate(collect).catch(() => []);
      out.push(...toRecords(raw, screen, path, known));
    } else {
      const host = new URL(url).host;
      out.push(
        ...toRecords(
          [
            {
              role: 'frame',
              name: host,
              hook: '',
              landmark: '',
              context: '',
              locators: [`css=${chain.at(-1)}`],
              inputType: '',
              href: '',
              disabled: false,
              mouseOnly: false,
              submits: '',
            },
          ],
          screen,
          '',
          known,
        ),
      );
    }
  }
  return out;
}

const describe = (e: ElementRecord): string => `${e.role} "${e.name || '(no label)'}"`;

export class Explorer {
  readonly #meta = new Map<string, Discovered>();
  readonly #queue: string[] = [];
  readonly #routes = new Map<string, string>();
  readonly #screens: string[] = [];
  readonly #blocked: Blocked[] = [];
  readonly #notes = new Set<string>();
  readonly #groupUse = new Map<string, number>();
  readonly #linkUse = new Map<string, number>();
  readonly #deadline: number;
  readonly #shots: string;

  constructor(
    private readonly browser: Browser,
    private readonly config: Config,
    private readonly ledger: Ledger,
    private readonly origin: string,
    outDir: string,
    private readonly log: (line: string) => void = () => {},
    private readonly signal?: AbortSignal,
  ) {
    this.#deadline = Date.now() + config.budget.maxMinutes * 60_000;
    this.#shots = join(outDir, 'evidence');
    mkdirSync(this.#shots, { recursive: true });
  }

  #broken: string | undefined;
  #walled = false;
  /** Screens that ask for a password. */
  readonly #signIns = new Set<string>();
  /** Screens with a set-up that stopped at its password, and those where one went on. */
  readonly #refused = new Set<string>();
  readonly #passed = new Set<string>();
  /** Controls that the last look at a page has seen. */
  #onPage = new Set<string>();
  readonly #known = new Set<string>();
  /** Controls that need a sending form to be reached, with that form. */
  readonly #behind = new Map<string, string>();
  readonly #behindUse = new Map<string, number>();
  readonly #dialogs = new Set<string>();
  /** Screens with an overlay that could not be closed. */
  readonly #stuck = new Map<string, string>();

  get #over(): string | undefined {
    if (this.#broken) return this.#broken;
    if (this.signal?.aborted) return 'run was cancelled';
    if (Date.now() > this.#deadline) return `time budget of ${this.config.budget.maxMinutes} min used up`;
    return undefined;
  }

  async run(startUrl: string): Promise<ExploreResult> {
    this.#enqueueRoute(startUrl);
    for (const r of this.config.routes) this.#enqueueRoute(new URL(r, this.origin).href);

    try {
      await this.#waves();
    } catch (e) {
      // What was found so far is worth a report. It will say "incomplete".
      this.#broken = `internal error: ${squash(String(e), 200)}`;
      this.#notes.add(`The sweep stopped early because of an ${this.#broken}. Please report it.`);
    }
    const [start] = this.#screens;
    if (start && this.#signIns.has(start)) {
      // A sign-in box on a public page is no wall: other pages were reached.
      const outside = /(?:log|sign)[-_]?(?:in|up)|register|forgot|reset|recover|password|terms|privacy|imprint/i;
      if (this.#screens.every((s) => this.#signIns.has(s) || outside.test(s))) this.#walled = true;
      this.#notes.add(
        `The app starts with a sign-in at ${start}. Pages behind it were not tested. Set "storageState" to a recorded test session.`,
      );
    }
    for (const s of this.#refused) {
      if (this.#passed.has(s)) continue;
      this.#walled = true;
      this.#notes.add(
        `The set-up on ${s} did not go on after a password was chosen, so what follows was not tested. Set "storageState" to a recorded test session.`,
      );
    }
    const why = this.#over;
    for (const e of this.ledger.pending()) this.ledger.close(e.element.id, 'skipped', why ?? 'not reached');
    for (const r of this.#queue) this.#notes.add(`Screen not visited: ${routeKey(r)} (${why ?? 'budget'})`);
    return { screens: this.#screens, blocked: this.#blocked, notes: [...this.#notes], walled: this.#walled };
  }

  /**
   * Waves keep the result independent of worker timing: a wave runs in
   * parallel, its results are merged in a fixed order.
   */
  async #waves(): Promise<void> {
    while (!this.#over) {
      const routes = this.#queue.splice(0);
      if (routes.length) {
        const first = this.#screens.length === 0;
        for (const v of await this.#parallel(routes, (r, i) => this.#visit(r, first && i === 0))) if (v) this.#mergeVisit(v);
        continue;
      }
      const wave = this.#nextWave();
      if (!wave.length) break;
      const results = await this.#parallel(wave, (entry) =>
        this.#exercise(entry).catch(
          (e: unknown): Outcome => ({
            status: 'unreachable',
            reason: `${NOT_OPERATED}: ${squash(String(e), 200)}`,
            effects: [],
            findings: [],
            discovered: [],
            blocked: [],
          }),
        ),
      );
      wave.forEach((entry, i) => {
        const r = results[i];
        if (r) this.#merge(entry, r);
      });
    }
  }

  /** Runs jobs on all workers. Results keep the order of the input. */
  async #parallel<T, U>(jobs: T[], run: (job: T, index: number) => Promise<U>): Promise<(U | undefined)[]> {
    const results = new Array<U | undefined>(jobs.length).fill(undefined);
    let next = 0;
    const work = async () => {
      for (let i = next++; i < jobs.length && !this.#over; i = next++) results[i] = await run(jobs[i] as T, i);
    };
    await Promise.all(Array.from({ length: Math.min(this.config.workers, jobs.length) }, work));
    return results;
  }

  #enqueueRoute(url: string): void {
    const u = new URL(url);
    if (u.origin !== this.origin) return;
    const key = routeKey(url);
    if (this.#routes.has(key)) return;
    if (this.config.exclude.some((p) => key.startsWith(p))) {
      this.#routes.set(key, url);
      this.#notes.add(`Screen excluded by configuration: ${key}`);
      return;
    }
    if (this.#routes.size >= this.config.budget.maxScreens) {
      this.#notes.add(`Screen not visited: ${key} (limit of ${this.config.budget.maxScreens} screens)`);
      return;
    }
    this.#routes.set(key, url);
    this.#queue.push(url);
  }

  #register(found: Discovered[], path: Step[]): void {
    for (const d of found) {
      if (!this.ledger.add(d.element, d.via ? [...path, d.via] : path)) continue;
      this.#meta.set(d.element.id, d);
      this.#known.add(d.element.group);
      if (d.element.role === 'frame') this.ledger.close(d.element.id, 'blocked', 'embedded page of another origin', { risk: 'external' });
      else if (d.element.disabled && (d.element.role !== 'button' || decide(d.element, this.config.policy).verdict === 'block'))
        this.ledger.close(d.element.id, 'exercised', 'disabled in this state; presence and label checked');
      if (d.mouseOnly) {
        this.ledger.report({
          rule: 'mouse-only-control',
          severity: 'medium',
          title: `"${d.element.name || 'Unnamed element'}" only works with a mouse`,
          detail: 'The element reacts to clicks but has no focusable role, so keyboard and screen reader users cannot operate it.',
          screen: d.element.screen,
          elementId: d.element.id,
          steps: path,
          evidence: [],
          help: 'https://www.w3.org/WAI/ARIA/apg/patterns/button/',
        });
      }
    }
  }

  #nextWave(): LedgerEntry[] {
    const wave: LedgerEntry[] = [];
    for (const e of this.ledger.pending()) {
      const { maxElements, maxSimilar } = this.config.budget;
      // Navigation bars repeat on every screen. After a few real clicks the
      // remaining copies only need a destination that is known to work.
      const { role, href, name, screen } = e.element;
      if (role === 'link' && href && !e.findings.length) {
        const dest = destination(href, new URL(this.#routes.get(screen) ?? '/', this.origin).href);
        const key = `${dest} ${name}`;
        const clicks = this.#linkUse.get(key) ?? 0;
        if (dest && clicks >= maxSimilar && this.#screens.includes(dest)) {
          this.ledger.close(e.element.id, 'exercised', `same link was clicked on ${clicks} other screens; destination ${dest} was tested`, {
            effects: ['destination checked'],
          });
          continue;
        }
        this.#linkUse.set(key, clicks + 1);
      }
      const used = this.#groupUse.get(e.element.group) ?? 0;
      if (used >= maxSimilar) {
        this.ledger.close(e.element.id, 'skipped', `${SAMPLED} ${maxSimilar} identical controls were exercised already`);
        continue;
      }
      const total = [...this.#groupUse.values()].reduce((a, b) => a + b, 0);
      if (total >= maxElements) {
        this.ledger.close(e.element.id, 'skipped', `limit of ${maxElements} elements reached`);
        continue;
      }
      this.#groupUse.set(e.element.group, used + 1);
      wave.push(e);
    }
    return wave;
  }

  #merge(entry: LedgerEntry, r: Outcome): void {
    for (const f of r.findings) {
      // Several buttons can open the same dialog.
      const dialog = f.rule.startsWith('dialog-') ? `${f.rule} ${f.screen} ${f.title}` : '';
      if (dialog && this.#dialogs.has(dialog)) continue;
      if (dialog) this.#dialogs.add(dialog);
      this.ledger.report(f);
    }
    if (r.entered) {
      this.#signIns.delete(entry.element.screen);
      this.#passed.add(entry.element.screen);
    }
    if (r.refused) this.#refused.add(entry.element.screen);
    this.#register(r.discovered, [...entry.path, ...(r.steps ?? [this.#stepFor(entry.element)])]);
    const root = r.sends ? entry.element.id : this.#behind.get(entry.element.id);
    if (root)
      for (const { element } of r.discovered) {
        if (this.ledger.get(element.id)?.status !== 'pending' || this.#behind.has(element.id)) continue;
        const used = this.#behindUse.get(root) ?? 0;
        this.#behind.set(element.id, root);
        this.#behindUse.set(root, used + 1);
        if (used >= BEHIND_SENDING)
          this.ledger.close(
            element.id,
            'skipped',
            'appears only after a form that sends data to a server, which is not repeated for every control. Set "storageState" or write a scenario.',
          );
      }
    if (r.route) this.#enqueueRoute(r.route);
    this.#blocked.push(...r.blocked);
    this.ledger.close(entry.element.id, r.status, r.reason ?? '', { effects: r.effects, ...(r.risk ? { risk: r.risk } : {}) });
    this.log(`${r.status.padEnd(11)} ${entry.element.screen}  ${describe(entry.element)}${r.reason ? `  (${r.reason})` : ''}`);
  }

  #stepFor(e: ElementRecord): Step {
    const fill =
      e.inputType && !['checkbox', 'radio', 'file', 'select', 'button', 'submit', 'reset', 'image', 'range', 'color'].includes(e.inputType);
    return {
      action: fill ? 'fill' : 'click',
      locators: e.locators,
      name: e.name,
      frame: e.frame,
      label: fill ? `Fill ${describe(e)}` : `Click ${describe(e)}`,
      ...(!fill && decide(e, this.config.policy).verdict === 'guarded' ? { guarded: true } : {}),
      ...(fill
        ? {
            value: validValue({
              type: e.inputType ?? 'text',
              name: '',
              autocomplete: '',
              label: e.name,
              min: '',
              max: '',
              minLength: -1,
              maxLength: -1,
              options: [],
            }),
          }
        : {}),
    };
  }

  #raiser(sink: RawFinding[], probe: Probe, screen: string, steps: Step[], elementId?: string): Raise {
    return async ({ shot, help, ...f }) => {
      const evidence: string[] = [];
      if (shot || f.severity === 'critical' || f.severity === 'high') {
        const name = `${sha256(JSON.stringify([f.rule, f.title, screen, elementId])).slice(0, 12)}.png`;
        const ok = await probe.page
          .screenshot({
            path: join(this.#shots, name),
            animations: 'disabled',
            mask: [probe.page.locator('input,textarea,[data-sensitive]')],
          })
          .then(
            () => true,
            () => false,
          );
        if (ok) evidence.push(`evidence/${name}`);
      }
      sink.push({ ...f, screen, steps: [...steps], evidence, ...(help ? { help } : {}), ...(elementId ? { elementId } : {}) });
    };
  }

  /** Opens a screen and inspects it. Touches no shared state, so visits can overlap. */
  async #visit(url: string, first: boolean): Promise<Visit> {
    const wanted = routeKey(url);
    const v: Visit = { url, wanted, groups: [], signIn: false, findings: [], notes: [], blocked: [] };
    const goto: Step = { action: 'goto', value: this.#relative(url), label: `Open ${this.#relative(url)}` };
    const probe = await Probe.open(this.browser, this.origin, this.config);
    try {
      let headers: Record<string, string> = {};
      probe.page.on('response', (r) => {
        if (r.request().isNavigationRequest() && r.frame() === probe.page.mainFrame()) headers = r.headers();
      });
      const status = await probe.goto(url);
      const landed = probe.page.url();
      if (new URL(landed).origin !== this.origin) {
        v.notes.push(`Screen skipped: ${wanted} redirects to ${new URL(landed).origin}`);
        return v;
      }
      v.landed = landed;
      const screen = routeKey(landed);
      const path = [goto];
      const raise = this.#raiser(v.findings, probe, screen, path);
      await universal(probe.seen, this.origin, raise);
      const refused = status >= 400 && status !== 404 && status < 500;
      if (refused)
        await raise({
          rule: 'page-refused',
          severity: 'medium',
          title: `${screen} returned ${status}`,
          detail: 'A linked page could not be opened with the current session.',
        });
      v.signIn = await probe.page.locator('input[type=password]').filter({ visible: true }).count().then(Boolean);
      await this.#uncover(probe, v, path);
      if (this.config.checks.security && first) await headerChecks(headers, await probe.context.cookies(), this.origin, raise);
      probe.reset();
      // What a browser shows for a refused page is not the work of the app.
      if (!refused) await screenChecks(probe, this.config, landed, screen, raise, (n) => v.notes.push(n));
    } catch (e) {
      const detail = squash(String(e), 500);
      if (!v.landed && (probe.seen.downloads || /Download is starting/.test(detail))) {
        v.notes.push(`${wanted} is a file download. The file was not saved.`);
        return v;
      }
      v.notes.push(`Screen could not be opened: ${wanted} (${detail.slice(0, 200)})`);
      v.findings.push({
        rule: 'page-unavailable',
        severity: 'high',
        title: `${wanted} could not be opened`,
        detail,
        screen: wanted,
        steps: [goto],
        evidence: [],
      });
    } finally {
      v.blocked = probe.allBlocked;
      await probe.close();
    }
    return v;
  }

  /**
   * Closes dialogs and consent banners that lie over a freshly opened page, as
   * a user would, and records how. Their own controls are listed without that.
   */
  async #uncover(probe: Probe, v: Visit, path: Step[]): Promise<void> {
    const { page } = probe;
    const list = () => inventory(page, this.origin, this.config.policy.allowOrigins);
    const look = () => page.evaluate(overlay).catch(() => null);
    const address = page.url();
    let cover = await look();
    let items = await list();
    for (let i = 0; cover && i < 4; i += 1) {
      const close = cover.dismiss ? items.find((d) => d.hit)?.element : undefined;
      const ways: Step[] = [{ action: 'press', value: 'Escape', label: `Close "${squash(cover.label, 60)}" with Escape` }];
      if (close && decide(close, this.config.policy).verdict !== 'block')
        ways.unshift({ ...this.#stepFor(close), label: `Close "${squash(cover.label, 60)}" with ${describe(close)}` });
      let closed: Step | undefined;
      let next: Overlay | null = cover;
      for (const way of ways) {
        if (await probe.replay([way])) continue;
        next = await look();
        // Banners often fade out.
        for (let n = 0; n < 6 && next?.label === cover.label && page.url() === address; n += 1) {
          await new Promise((r) => setTimeout(r, 250));
          next = await look();
        }
        if (page.url() !== address) break;
        if (next?.label !== cover.label) {
          closed = way;
          break;
        }
      }
      if (!closed) {
        if (page.url() !== address) await probe.goto(address);
        if (cover.covered) v.stuck = squash(cover.label, 60);
        break;
      }
      const now = await list();
      const left = new Set(now.map((d) => d.element.id));
      v.groups.push({ items: items.filter((d) => !left.has(d.element.id)), path: [...path] });
      path.push(closed);
      items = now;
      cover = next;
    }
    v.groups.push({ items: [...items, ...(await this.#hovered(probe, items))], path: [...path] });
  }

  /** Row actions and menus that only show while the mouse is over their parent. */
  async #hovered(probe: Probe, known: Discovered[]): Promise<Discovered[]> {
    const { page } = probe;
    const ids = new Set(known.map((d) => d.element.id));
    const out: Discovered[] = [];
    const places = await page.evaluate(hoverable, 5).catch(() => []);
    for (const place of places) {
      const ok = await page
        .locator(place)
        .hover({ timeout: 1000 })
        .then(
          () => true,
          () => false,
        );
      if (!ok) continue;
      await probe.settle(600);
      const via: Step = { action: 'hover', locators: [place], label: 'Move the mouse over the place where the control appears' };
      for (const d of await inventory(page, this.origin, this.config.policy.allowOrigins)) {
        if (ids.has(d.element.id)) continue;
        ids.add(d.element.id);
        out.push({ ...d, via });
      }
    }
    if (places.length) await page.mouse.move(0, 0);
    return out;
  }

  #mergeVisit(v: Visit): void {
    for (const n of v.notes) this.#notes.add(n);
    this.#blocked.push(...v.blocked);
    if (v.landed) {
      const screen = routeKey(v.landed);
      if (screen !== v.wanted) this.#notes.add(`${v.wanted} redirects to ${screen}`);
      if (this.#screens.includes(screen)) return;
      this.#routes.set(screen, v.landed);
      this.#screens.push(screen);
      this.log(`screen      ${screen}`);
      if (v.signIn) this.#signIns.add(screen);
      if (v.stuck) {
        this.#walled = true;
        this.#stuck.set(screen, v.stuck);
        this.#notes.add(`"${v.stuck}" covers ${screen} and could not be closed, so the controls behind it were not tested.`);
      }
      for (const { items, path } of v.groups) {
        this.#register(items, path);
        for (const d of items) this.#followLink(d.element, v.landed);
      }
    }
    for (const f of v.findings) this.ledger.report(f);
  }

  #followLink(e: ElementRecord, base: string): void {
    if (e.role !== 'link' || !e.href || /^(?:#(?!!?\/)|javascript:|mailto:|tel:|data:|blob:)/i.test(e.href)) return;
    if (decide(e, this.config.policy).verdict === 'block') return;
    try {
      this.#enqueueRoute(new URL(e.href, base).href);
    } catch {
      this.ledger.report({
        rule: 'malformed-link',
        severity: 'medium',
        title: `Link "${e.name}" has a malformed address`,
        detail: e.href,
        screen: e.screen,
        elementId: e.id,
        steps: [],
        evidence: [],
      });
    }
  }

  #relative(url: string): string {
    const u = new URL(url);
    return u.pathname + u.search + u.hash;
  }

  async #exercise(entry: LedgerEntry): Promise<Outcome> {
    const e = entry.element;
    const meta = this.#meta.get(e.id);
    const decision = decide(e, this.config.policy);
    const out: Outcome = { status: 'exercised', effects: [], findings: [], discovered: [], blocked: [] };
    if (decision.risk) out.risk = decision.risk;
    if (decision.verdict === 'block') return { ...out, status: 'blocked', reason: decision.reason };

    const probe = await Probe.open(this.browser, this.origin, this.config);
    const steps = [...entry.path, this.#stepFor(e)];
    const raise = this.#raiser(out.findings, probe, e.screen, steps, e.id);
    try {
      const broken = await probe.replay(entry.path);
      const target = broken ? undefined : await probe.find(e.locators, e.frame, e.name);
      if (!target) {
        return {
          ...out,
          status: 'unreachable',
          reason: broken ? `${NOT_REPEATED}: ${broken.label}` : 'no longer present when the screen was reopened',
          blocked: probe.allBlocked,
        };
      }
      probe.reset();
      probe.guarded = decision.verdict === 'guarded';
      let faulty = false;
      const stage = meta?.stage ?? 1;
      if (!meta?.submits && (e.disabled || stage > 1)) {
        const { steps: before, ready } = await this.#prepare(probe, target.locator, e.frame, ANYWHERE);
        if (!ready)
          return { ...out, reason: 'disabled in this state, also after filling the fields around it; presence and label checked' };
        out.steps = [...before, this.#stepFor(e)];
        steps.splice(entry.path.length, steps.length, ...out.steps);
        probe.reset();
        probe.guarded = decision.verdict === 'guarded';
      }
      if (meta?.submits && decision.verdict === 'act') faulty = await this.#submitForm(probe, entry, meta.submits, raise, out);
      else if (this.#isField(e)) faulty = await this.#useField(probe, entry, target.locator, raise, out, steps);
      else faulty = await this.#press(probe, entry, target.locator, raise, out);
      faulty = (await universal(probe.seen, this.origin, raise)) || faulty;

      out.blocked = probe.allBlocked;
      const stopped = probe.seen.blocked.find((b) => b.risk !== 'external') ?? probe.seen.blocked[0];
      if (faulty) out.status = 'failed';
      else if (stopped) {
        out.status = 'blocked';
        out.risk = stopped.risk;
        out.reason = `operated, then ${stopped.method} ${routeKeySafe(stopped.url)} was aborted: ${stopped.reason}`;
      }
      return out;
    } finally {
      await probe.close();
    }
  }

  #isField = (e: ElementRecord): boolean =>
    ['textbox', 'searchbox', 'combobox', 'listbox', 'spinbutton', 'slider', 'checkbox', 'radio', 'switch', 'file'].includes(e.role);

  async #useField(
    probe: Probe,
    entry: LedgerEntry,
    loc: import('playwright').Locator,
    raise: Raise,
    out: Outcome,
    steps: Step[],
  ): Promise<boolean> {
    const e = entry.element;
    const lost = async (what: string) => {
      await raise({ rule: 'input-ignored', severity: 'high', title: `${describe(e)} does not keep its value`, detail: what, shot: true });
      return true;
    };
    if (e.role === 'file') {
      await loc.setInputFiles({ name: 'coresweep.txt', mimeType: 'text/plain', buffer: Buffer.from('CoreSweep test file\n') });
      await probe.settle();
      out.effects.push('file selected');
      return false;
    }
    if (e.role === 'checkbox' || e.role === 'radio' || e.role === 'switch') {
      const text = () => probe.page.evaluate(() => document.body?.innerText ?? '').catch(() => '');
      const [before, was] = [await loc.isChecked(), await text()];
      await probe.click(loc);
      await probe.settle();
      const after = await loc.isChecked().catch(() => !before);
      out.effects.push(`checked: ${before} to ${after}`);
      // "Select all" may empty the list it belongs to and start over.
      if (after === before && !(e.role === 'radio' && before) && !probe.seen.blocked.length && (await text()) === was)
        return lost('Clicking it did not change its state.');
      out.discovered = await this.#fresh(probe);
      return false;
    }
    const tag = await loc.evaluate((n) => ({
      tag: n.tagName,
      readOnly: (n as HTMLInputElement).readOnly === true,
      options: n instanceof HTMLSelectElement ? [...n.options].filter((o) => !o.disabled).map((o) => o.value) : [],
      min: n.getAttribute('min') ?? '',
      max: n.getAttribute('max') ?? '',
      maxLength: (n as HTMLInputElement).maxLength ?? -1,
      minLength: (n as HTMLInputElement).minLength ?? -1,
      autocomplete: n.getAttribute('autocomplete') ?? '',
      name: n.getAttribute('name') ?? '',
      // Enter is the only way to submit a field that has no button.
      lone:
        n instanceof HTMLInputElement &&
        /^(?:text|search|email|url|tel)$/.test(n.type) &&
        ![...(n.form?.elements ?? [])].some((x) => /^(?:submit|image)$/.test((x as HTMLButtonElement).type)),
    }));
    if (tag.readOnly) {
      out.effects.push('read only');
      return false;
    }
    if (tag.tag === 'SELECT') {
      const handle = await loc.elementHandle();
      for (const o of tag.options.slice(0, 20)) {
        if (!handle) break;
        out.steps = [{ ...this.#stepFor(e), action: 'select', value: o, label: `Choose "${o}" in ${describe(e)}` }];
        await handle.selectOption(o);
        // A language menu can translate its own label or replace itself.
        // An app that saves first shows the old value for a moment.
        const read = () => handle.evaluate((n) => (n.isConnected ? (n as HTMLSelectElement).value : null)).catch(() => null);
        let now = await read();
        for (let i = 0; i < 20 && now !== null && now !== o; i += 1) {
          await new Promise((r) => setTimeout(r, 100));
          now = await read();
        }
        if (now === null) {
          out.effects.push('replaced by the page after a choice');
          break;
        }
        if (now !== o) return lost(`Option "${o}" could not be selected.`);
      }
      await probe.settle();
      out.effects.push(`${Math.min(tag.options.length, 20)} options selected`);
    } else if (tag.tag === 'INPUT' || tag.tag === 'TEXTAREA') {
      const hint = { ...tag, type: e.inputType ?? 'text', label: e.name };
      const value = validValue(hint);
      const shown = () => loc.evaluate((n, v) => (n.ownerDocument.body?.innerText ?? '').includes(v), value).catch(() => false);
      const already = await shown();
      await loc.fill(value);
      await loc.blur();
      await probe.settle();
      const kept = await loc.inputValue().catch(() => '');
      out.effects.push('accepts input');
      // Formatting ("+1 202 ...") is fine, losing the content is not, unless
      // the page took it: a new list entry, a request, new controls.
      let taken = false;
      if (!kept && value) {
        const sent = probe.seen.requests.some((r) => r.url.includes(encodeURIComponent(value)) || r.body.includes(value));
        taken = sent || (!already && (await shown())) || (await this.#fresh(probe)).length > 0;
        if (!taken) return lost('The typed value disappeared.');
        out.effects.push('value was taken over by the page');
      }
      const bad = invalidValue(hint);
      if (bad && !taken && e.inputType !== 'number') {
        await loc.fill(bad);
        await loc.blur();
        await probe.settle();
      }
      if (tag.lone && e.role !== 'combobox') return this.#pressEnter(probe, entry, loc, value, taken, out, steps);
    } else {
      await loc.click();
      await probe.settle();
      out.effects.push('opened');
    }
    if (e.role === 'combobox' || e.role === 'listbox') out.discovered = await this.#fresh(probe);
    return false;
  }

  /** Submits a field that has no button, then lists what appeared. */
  async #pressEnter(
    probe: Probe,
    entry: LedgerEntry,
    loc: import('playwright').Locator,
    value: string,
    taken: boolean,
    out: Outcome,
    steps: Step[],
  ): Promise<boolean> {
    const e = entry.element;
    const { dangerWords, allow } = this.config.policy;
    const risk = riskOfText(e.name, dangerWords) ?? riskOfText(e.context, dangerWords);
    if (risk && !allow.includes(risk)) {
      out.effects.push(`Enter not pressed, the field suggests: ${risk}`);
      return false;
    }
    const { page } = probe;
    const before = page.url();
    const guarded = !e.name.trim();
    const press: Step = {
      action: 'press',
      value: 'Enter',
      locators: e.locators,
      name: e.name,
      frame: e.frame,
      label: `Press Enter in ${describe(e)}`,
      ...(guarded ? { guarded } : {}),
    };
    steps.splice(-1, 1, { ...this.#stepFor(e), value }, press);
    const m0 = await probe.mutations();
    if (!taken) {
      probe.guarded = guarded;
      await loc.fill(value);
      await loc.press('Enter');
      await probe.settle();
    }
    if (page.url() !== before) {
      out.effects.push(`Enter navigated to ${routeKeySafe(page.url())}`);
      if (routeKeySafe(page.url()) !== routeKey(before)) {
        if (new URL(page.url()).origin === this.origin) out.route = page.url();
        probe.forgetLoading();
        return false;
      }
    }
    if (!taken && (await probe.mutations()) === m0) return false;
    out.discovered = await this.#fresh(probe);
    out.steps = steps.slice(entry.path.length);
    if (out.discovered.length) out.effects.push(`Enter revealed ${out.discovered.length} control(s)`);
    return false;
  }

  async #fresh(probe: Probe, entry?: LedgerEntry): Promise<Discovered[]> {
    if (new URL(probe.page.url()).origin !== this.origin) return [];
    const all = await inventory(probe.page, this.origin, this.config.policy.allowOrigins);
    this.#onPage = new Set(all.map((d) => d.element.id));
    const fresh = [...all, ...(await this.#hovered(probe, all))].filter((d) => !this.ledger.get(d.element.id));
    const next = entry && this.#nextStage(entry, all, fresh);
    return next ? [...fresh, next] : fresh;
  }

  /** Whether controls that were next to this one have left the page. */
  #othersGone(entry: LedgerEntry): boolean {
    const place = JSON.stringify(entry.path);
    return this.ledger.entries().some((x) => x !== entry && !this.#onPage.has(x.element.id) && JSON.stringify(x.path) === place);
  }

  /**
   * The pages of a wizard share one "Continue" button. When a press replaced
   * other controls by new ones, the button that is left leads somewhere else
   * and counts as a control of its own.
   */
  #nextStage(entry: LedgerEntry, all: Discovered[], fresh: Discovered[]): Discovered | undefined {
    const e = entry.element;
    const stage = (this.#meta.get(e.id)?.stage ?? 1) + 1;
    if (e.role !== 'button' || stage > MAX_STAGES || !fresh.some((d) => !this.#known.has(d.element.group))) return undefined;
    // A button with an id keeps its identity when its text changes.
    const same = (d: Discovered) =>
      d.element.role === e.role &&
      d.element.locators.at(-1) === e.locators.at(-1) &&
      (d.element.name === e.name || Boolean(this.ledger.get(d.element.id)));
    const still = all.find(same);
    if (!still) return undefined;
    if (!this.#othersGone(entry)) return undefined;
    const group = sha256(
      `${groupKey({ platform: 'web', screen: e.screen, frame: e.frame, role: e.role, name: still.element.name, landmark: '' })} page ${stage}`,
    ).slice(0, 16);
    const id = elementId(group, 0);
    return this.ledger.get(id) ? undefined : { ...still, stage, element: { ...still.element, id, group } };
  }

  /** Steps that put valid values into empty fields. */
  #fillSteps(fields: RawField[], frame: string, boxes: boolean): Step[] {
    const chosen = new Set(fields.filter((f) => f.group && f.filled).map((f) => f.group));
    return fields.flatMap((f): Step[] => {
      const base = { locators: [f.path], frame, name: f.label };
      const what = f.label || f.name || f.type;
      if (f.filled || f.type === 'file') return [];
      if (f.type === 'radio') {
        if (chosen.has(f.group)) return [];
        chosen.add(f.group);
        return [{ ...base, action: 'check', label: `Choose "${what}"` }];
      }
      if (f.type === 'checkbox')
        return (boxes || f.required) && !riskOfText(what, this.config.policy.dangerWords)
          ? [{ ...base, action: 'check', label: `Tick "${what}"` }]
          : [];
      const value = validValue(f);
      if (!value) return [];
      return [{ ...base, action: f.type === 'select' ? 'select' : 'fill', value, label: `Fill "${what}"` }];
    });
  }

  /**
   * Fills the empty fields that belong to a button outside a form. Boxes such
   * as "I have saved the key" are ticked only if the button needs it.
   */
  async #prepare(
    probe: Probe,
    button: import('playwright').Locator,
    frame: string,
    reach: number,
    tick = false,
  ): Promise<{ steps: Step[]; ready: boolean }> {
    const steps: Step[] = [];
    const ready = () => button.isEnabled({ timeout: 1000 }).catch(() => false);
    for (const boxes of [false, true]) {
      if (boxes && !tick && (await ready())) break;
      const part = await button.evaluate(around, reach).catch(() => '');
      if (!part) break;
      const fields = await probe
        .scope(frame)
        .locator(part)
        .evaluate(fieldsOf)
        .catch(() => []);
      for (const s of this.#fillSteps(fields, frame, boxes)) if (!(await probe.replay([s]))) steps.push(s);
    }
    return { steps, ready: await ready() };
  }

  /** Whether a button that seemed to do nothing works once its fields are filled. */
  async #retryFilled(probe: Probe, entry: LedgerEntry, loc: import('playwright').Locator, out: Outcome, pressed = false): Promise<boolean> {
    if (out.steps) return false;
    const { guarded } = probe;
    const { steps } = await this.#prepare(probe, loc, entry.element.frame, NEAR);
    if (!steps.length) return false;
    probe.guarded = guarded;
    const before = await probe.mutations();
    const url = probe.page.url();
    const sent = probe.seen.requests.length;
    if (
      await loc.click({ timeout: 2000 }).then(
        () => false,
        () => true,
      )
    )
      return false;
    await probe.settle();
    if (probe.page.url() === url && (await probe.mutations()) === before && probe.seen.requests.length === sent) return false;
    out.effects.push('works once the fields around it are filled');
    out.steps = [...(pressed ? [this.#stepFor(entry.element)] : []), ...steps, this.#stepFor(entry.element)];
    if (probe.seen.requests.slice(sent).some((r) => !['GET', 'HEAD', 'OPTIONS'].includes(r.method))) out.sends = true;
    if (probe.page.url() !== url) {
      if (new URL(probe.page.url()).origin === this.origin && routeKeySafe(probe.page.url()) !== routeKey(url))
        out.route = probe.page.url();
      probe.forgetLoading();
    } else {
      out.discovered = await this.#freshAfter(
        probe,
        entry,
        steps.some((s) => s.action === 'fill'),
      );
      await this.#noteEntry(probe, out);
    }
    return true;
  }

  /**
   * Whether a silent button is the tab that is open already. Not every app says
   * so with aria-selected, but the mark moves away and comes back.
   */
  async #isChosen(probe: Probe, entry: LedgerEntry, loc: import('playwright').Locator): Promise<boolean> {
    if (!['button', 'tab'].includes(entry.element.role)) return false;
    const mark = () => loc.evaluate(markOf, undefined, { timeout: 1000 }).catch(() => '');
    const first = await mark();
    const beside = await loc.evaluate(neighbours).catch(() => []);
    const next = beside.find(
      (n) =>
        n.name &&
        decide({ role: 'button', name: n.name, context: entry.element.context, locators: [] }, this.config.policy).verdict === 'act',
    );
    if (!next) {
      // The policy may forbid the neighbour. Then its class has to do.
      const says = (c: string) => /(?:^|[\s_-])(?:active|selected|current)(?:$|\s)/.test(c);
      const own = await loc.evaluate((n) => n.className).catch(() => '');
      return beside.length > 0 && says(own) && !beside.some((n) => says(n.mark));
    }
    if (!first) return false;
    const { guarded } = probe;
    probe.guarded = true;
    try {
      await probe.scope(entry.element.frame).locator(next.path).click({ timeout: 2000 });
      await probe.settle();
      const away = await mark();
      if (!away || away === first) return false;
      await loc.click({ timeout: 2000 });
      await probe.settle();
      return (await mark()) === first;
    } catch {
      return false;
    } finally {
      probe.guarded = guarded;
    }
  }

  #secrets(probe: Probe): Promise<number> {
    return probe.page
      .locator('input[type=password]')
      .filter({ visible: true })
      .count()
      .catch(() => 0);
  }

  /**
   * Like #fresh(), for a step that may take a while. Deriving a key from a
   * password keeps an app busy without any sign of it.
   */
  async #freshAfter(probe: Probe, entry: LedgerEntry, secret: boolean): Promise<Discovered[]> {
    const e = entry.element;
    const end = Date.now() + (secret ? 6000 : 1000);
    // "Creating…" is the same button, busy. It is no new screen.
    const look = async () =>
      (await this.#fresh(probe, entry)).filter((d) => !(d.element.disabled && d.element.locators.at(-1) === e.locators.at(-1)));
    let found = await look();
    while (!found.length && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 250));
      found = await look();
    }
    await probe.settle();
    return found.length ? look() : found;
  }

  /** Notes when a set-up or sign-in screen was passed. */
  async #noteEntry(probe: Probe, out: Outcome): Promise<void> {
    if (!out.discovered.length) return;
    const asks = await probe.page
      .locator('input[type=password]')
      .filter({ visible: true })
      .count()
      .catch(() => 1);
    if (!asks) out.entered = true;
  }

  async #press(probe: Probe, entry: LedgerEntry, loc: import('playwright').Locator, raise: Raise, out: Outcome): Promise<boolean> {
    const e = entry.element;
    const { page } = probe;
    const snapshot = () =>
      page
        .evaluate(() =>
          JSON.stringify([
            location.href,
            history.length,
            scrollX,
            scrollY,
            Object.entries(localStorage),
            Object.entries(sessionStorage),
            document.cookie,
            [...document.querySelectorAll<HTMLInputElement>('input,select,textarea,details,dialog')].map((n) => [
              n.value,
              n.checked,
              (n as unknown as HTMLDetailsElement).open,
            ]),
          ]),
        )
        .catch(() => 'navigated');
    const later = (this.#meta.get(e.id)?.stage ?? 1) > 1;
    const modal = await this.#openModal(probe);
    const secret = later && (await this.#secrets(probe)) > 0;
    const beforeUrl = page.url();
    const [m0, s0] = [await probe.mutations(), await snapshot()];
    try {
      await loc.click().catch(async (err) => {
        // The page drew more buttons of this name since the control was found.
        const again = /strict mode violation/.test(String(err)) ? await probe.find(e.locators, e.frame, e.name) : undefined;
        if (again) return again.locator.click();
        // Both sides of a flip card belong to the same link: the click arrives.
        const same = await loc
          .evaluate((n) => {
            const r = n.getBoundingClientRect();
            const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
            return Boolean(top && n.parentElement?.closest('a[href],button')?.contains(top));
          })
          .catch(() => false);
        if (!same) throw err;
        await loc.click({ force: true });
      });
    } catch (err) {
      const text = String(err);
      if (/intercepts pointer events/.test(text)) {
        if (later) {
          out.effects.push('covered at this point');
          return false;
        }
        // Covering the page is what a modal dialog is for.
        const cover = this.#stuck.get(e.screen) ?? (modal && (modal.label || 'a dialog'));
        if (cover) {
          out.status = 'unreachable';
          out.reason = `covered by "${cover}"`;
          return false;
        }
        await raise({
          rule: 'covered-control',
          severity: 'high',
          title: `${describe(e)} is covered by another element`,
          detail: squash(text.match(/<[^>]+>[^\n]*intercepts pointer events/)?.[0] ?? 'A different element receives the click.', 300),
          shot: true,
        });
        return true;
      }
      throw err;
    }
    await probe.settle();
    const seen = probe.seen;
    const url = page.url();
    const [m1, s1] = [await probe.mutations(), await snapshot()];
    if (seen.navigations) probe.forgetLoading();
    if (url !== beforeUrl) out.effects.push(`navigated to ${routeKeySafe(url)}`);
    else if (seen.navigations) out.effects.push('reloaded');
    if (seen.requests.length) out.effects.push(`${seen.requests.length} request(s)`);
    if (seen.dialogs.length) out.effects.push(...seen.dialogs.map((d) => `dialog ${squash(d, 80)}`));
    if (seen.popups) out.effects.push('opened a new tab');
    if (seen.downloads) out.effects.push('started a download');
    if (m1 !== m0) out.effects.push('changed the page');
    else if (s1 !== s0 && url === beforeUrl) out.effects.push('changed state');
    else if (!out.effects.length) {
      // A click takes the focus out of a field, so one that has it now was given it.
      const given = await page.evaluate(() => Boolean(document.activeElement?.matches('input,textarea,select'))).catch(() => false);
      if (given) out.effects.push('moved the focus to a field');
    }

    let faulty = false;
    // A link to the current address has nothing to do. Any other link has.
    const selfLink =
      e.role === 'link' &&
      e.href &&
      !/^(?:#$|javascript:)/i.test(e.href) &&
      routeKeySafe(URL.parse(e.href, beforeUrl)?.href ?? '') === routeKey(beforeUrl);
    if (!out.effects.length && !selfLink) {
      // A new window or a slow answer can take longer on a busy machine.
      await new Promise((r) => setTimeout(r, 500));
      if (seen.popups) out.effects.push('opened a new tab');
      else if (seen.downloads) out.effects.push('started a download');
      else if (seen.dialogs.length || seen.requests.length || seen.navigations || (await probe.mutations()) !== m1)
        out.effects.push('reacted late');
      else if (await this.#opensUnderMouse(probe)) out.effects.push('opens a menu under the mouse');
    }
    const silent = !out.effects.length && !selfLink && !seen.blocked.length && !seen.errors.length && !seen.consoleErrors.length;
    if (silent) {
      // Some lists open or edit an entry on a double click.
      await loc.dblclick({ timeout: 1500 }).catch(() => {});
      await probe.settle();
      if ((await probe.mutations()) !== m1 || (await snapshot()) !== s1 || seen.requests.length)
        out.effects.push('reacts to a double click');
    }
    if (silent && !out.effects.length && later) {
      out.effects.push('no effect at this point of the wizard');
      return false;
    }
    if (silent && !out.effects.length && (await this.#retryFilled(probe, entry, loc, out))) return false;
    if (silent && !out.effects.length && (await this.#isChosen(probe, entry, loc))) {
      out.effects.push('chosen already');
      return false;
    }
    if (silent && !out.effects.length) {
      await raise({
        rule: 'dead-control',
        severity: 'high',
        title: `${describe(e)} does nothing`,
        detail: 'No navigation, request, dialog, page change or state change followed the click.',
        shot: true,
      });
      faulty = true;
    }

    if (url !== beforeUrl && new URL(url).origin === this.origin) {
      const next = routeKey(url);
      if (next !== routeKey(beforeUrl)) {
        out.route = url;
        await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => null);
        await probe.settle();
        if (page.url() !== beforeUrl && routeKeySafe(page.url()) !== routeKey(beforeUrl)) {
          await raise({
            rule: 'back-button',
            severity: 'medium',
            title: `Back does not return from ${next}`,
            detail: `Expected ${routeKey(beforeUrl)}, got ${routeKeySafe(page.url())}.`,
          });
        }
        probe.forgetLoading();
        return faulty;
      }
    }
    if (m1 !== m0 && new URL(url).origin === this.origin) {
      // A button that changes its own label ("Play" to "Pause") is one control.
      const self = e.locators.at(-1);
      // The button that was pressed is disabled while the app works on it.
      const busy = async () => {
        const last = probe.scope(e.frame).locator(e.locators.at(-1) ?? '');
        return (await last.count().catch(() => 0)) === 1 && (await last.isDisabled({ timeout: 500 }).catch(() => false));
      };
      for (let i = 0; i < 24 && (await busy()); i += 1) await new Promise((r) => setTimeout(r, 250));
      let found = secret ? await this.#freshAfter(probe, entry, true) : await this.#fresh(probe, entry);
      if (later && !found.length) {
        // "Please confirm that you have read this": the box was not ticked,
        // because the button did not look as if it needed that.
        const { steps } = await this.#prepare(probe, loc, e.frame, ANYWHERE, true);
        if (steps.length && (await loc.click({ timeout: 2000 }).then(...YES_NO))) {
          await probe.settle();
          found = await this.#freshAfter(probe, entry, secret);
          // The first press may have turned the page already, so it stays in.
          if (found.length) out.steps = [...(out.steps ?? [this.#stepFor(e)]), ...steps, this.#stepFor(e)];
        }
      }
      if (secret && !found.length && (await this.#secrets(probe))) out.refused = true;
      const replaced =
        this.#othersGone(entry) || found.some((d) => d.element.locators.at(-1) !== self && !this.#known.has(d.element.group));
      out.discovered = found.filter((d) => {
        const relabelled =
          !replaced &&
          !d.stage &&
          d.element.screen === e.screen &&
          d.element.frame === e.frame &&
          d.element.role === e.role &&
          d.element.locators.at(-1) === self;
        if (relabelled) out.effects.push(`label became "${d.element.name}"`);
        return !relabelled;
      });
      if (out.steps) await this.#noteEntry(probe, out);
      if (this.config.checks.keyboard && !modal) await this.#dialogCheck(probe, raise);
      // "Save" may have complained about empty fields.
      if (!out.discovered.length && !modal) await this.#retryFilled(probe, entry, loc, out, true);
    }
    return faulty;
  }

  /** Style sheets can open a menu while the mouse is over its button. */
  async #opensUnderMouse(probe: Probe): Promise<boolean> {
    const count = () =>
      probe.page.evaluate(
        () =>
          [...document.querySelectorAll('a[href],button,[role=menuitem]')].filter((e) => e.checkVisibility({ visibilityProperty: true }))
            .length,
      );
    const over = await count().catch(() => 0);
    await probe.page.mouse.move(0, 0);
    await probe.settle(600);
    return over > (await count().catch(() => over));
  }

  #openModal(probe: Probe): Promise<{ label: string; focused: boolean } | null> {
    return probe.page
      .evaluate(() => {
        const d = [...document.querySelectorAll<HTMLElement>('dialog[open],[role=dialog],[role=alertdialog]')].filter((x) =>
          x.checkVisibility({ visibilityProperty: true }),
        );
        const modal = d.find((x) => x.getAttribute('aria-modal') === 'true' || (x.tagName === 'DIALOG' && x.matches(':modal')));
        return modal
          ? {
              label: modal.getAttribute('aria-label') ?? modal.querySelector('h1,h2,h3')?.textContent?.trim() ?? '',
              focused: modal.contains(document.activeElement),
            }
          : null;
      })
      .catch(() => null);
  }

  /** An open modal must be closable with Escape and must hold the focus. */
  async #dialogCheck(probe: Probe, raise: Raise): Promise<void> {
    const before = await this.#openModal(probe);
    if (!before) return;
    const name = squash(before.label, 60) || 'unnamed';
    if (!before.focused)
      await raise({
        rule: 'dialog-focus',
        severity: 'medium',
        title: `Dialog "${name}" does not receive focus`,
        detail: 'Keyboard and screen reader users stay behind the dialog.',
        help: 'https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/',
      });
    await probe.page.keyboard.press('Escape');
    await probe.settle(800);
    if (await this.#openModal(probe))
      await raise({
        rule: 'dialog-escape',
        severity: 'medium',
        title: `Dialog "${name}" ignores Escape`,
        detail: 'Modal dialogs are expected to close with the Escape key.',
        help: 'https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/',
      });
  }

  async #submitForm(first: Probe, entry: LedgerEntry, formPath: string, raise: Raise, out: Outcome): Promise<boolean> {
    const e = entry.element;
    const locateForm = (p: Probe) => p.scope(e.frame).locator(formPath);
    const fields = await locateForm(first).evaluate(fieldsOf);
    const cases = this.config.checks.forms ? formCases(fields) : formCases(fields).slice(0, 1);
    let faulty = false;
    const done = new Set<string>();
    // A case that could not be started gets one more try, and is not claimed.
    for (const c of [...cases, ...cases]) {
      if (this.#over) break;
      if (done.has(c.name) || (c.name === 'valid' && done.size)) continue;
      const probe = c.name === 'valid' ? first : await Probe.open(this.browser, this.origin, this.config);
      try {
        if (probe !== first) {
          if (await probe.replay(entry.path)) continue;
          probe.reset();
        }
        if (!(await probe.resolve(e.locators, e.frame, e.name))) continue;
        done.add(c.name);
        await locateForm(probe).evaluate(fieldsOf);
        faulty =
          (await this.#submitCase(
            probe,
            entry,
            formPath,
            c,
            probe === first
              ? raise
              : this.#raiser(
                  out.findings,
                  probe,
                  e.screen,
                  [
                    ...entry.path,
                    { action: 'click', locators: e.locators, frame: e.frame, name: e.name, label: `Submit with ${c.name} input` },
                  ],
                  e.id,
                ),
            out,
          )) || faulty;
        if (probe !== first) {
          faulty = (await universal(probe.seen, this.origin, this.#raiser(out.findings, probe, e.screen, entry.path, e.id))) || faulty;
          out.blocked.push(...probe.allBlocked);
          if (probe.seen.blocked.length) first.seen.blocked.push(...probe.seen.blocked);
        }
      } finally {
        if (probe !== first) await probe.close();
      }
    }
    out.effects.push(`${done.size} form scenarios: ${[...done].join(', ')}`);
    const missed = cases.filter((c) => !done.has(c.name)).map((c) => c.name);
    if (missed.length) out.effects.push(`could not run: ${missed.join(', ')}`);
    return faulty;
  }

  async #submitCase(probe: Probe, entry: LedgerEntry, formPath: string, c: FormCase, raise: Raise, out: Outcome): Promise<boolean> {
    const e = entry.element;
    const scope = probe.scope(e.frame);
    const fields = await scope.locator(formPath).evaluate(fieldsOf);
    for (const f of fields) {
      const value = c.values.get(f.selector);
      const loc = scope.locator(f.selector);
      if (f.type === 'checkbox' || f.type === 'radio') {
        if (c.name !== 'empty' && f.required) await loc.check({ force: true }).catch(() => {});
      } else if (f.type === 'file') {
        if (c.name !== 'empty' && f.required)
          await loc.setInputFiles({ name: 'coresweep.txt', mimeType: 'text/plain', buffer: Buffer.from('CoreSweep') }).catch(() => {});
      } else if (f.type === 'select') {
        if (value) await loc.selectOption(value).catch(() => {});
      } else await loc.fill(value ?? '').catch(() => {});
    }
    const target = await probe.resolve(e.locators, e.frame, e.name);
    if (!target) return false;
    const steps = this.#fillSteps(
      fields.map((f) => ({ ...f, filled: f.type === 'radio' ? f.filled : f.type === 'select' && f.filled && !c.values.get(f.selector) })),
      e.frame,
      false,
    );
    const enabled = () => target.locator.isEnabled({ timeout: 1000 }).catch(() => false);
    if (c.name === 'valid' && !(await enabled())) {
      const more = await this.#prepare(probe, target.locator, e.frame, 0);
      steps.push(...more.steps);
    }
    // A form that keeps its button disabled refuses the input.
    if (!(await enabled())) {
      if (c.name === 'valid') out.effects.push('the button stays disabled with valid input');
      return false;
    }
    probe.reset();
    const before = probe.page.url();
    if (c.name === 'double')
      await target.locator.evaluate((b) => {
        (b as HTMLElement).click();
        (b as HTMLElement).click();
      });
    else await target.locator.click();
    await probe.settle();
    const seen = probe.seen;
    if (seen.blocked.some((b) => b.risk !== 'external')) return false;

    const writes = seen.requests.filter((r) => !['GET', 'HEAD', 'OPTIONS'].includes(r.method));
    const accepted = writes.some((r) => r.status > 0 && r.status < 400);
    const report: Raise = async (f) => raise({ ...f, shot: true });
    if (c.mustReject && accepted) {
      await report(
        c.name === 'empty'
          ? {
              rule: 'form-required',
              severity: 'high',
              title: `Form accepts missing required fields`,
              detail: `Required: ${fields
                .filter((f) => f.required)
                .map((f) => f.label || f.name)
                .join(', ')}. The server accepted the empty submission.`,
            }
          : {
              rule: 'form-validation',
              severity: 'high',
              title: 'Form accepts invalid values',
              detail: `Submitted ${fields
                .filter((f) => invalidValue(f))
                .map((f) => `${f.label || f.name} = "${squash(invalidValue(f) ?? '', 40)}"`)
                .join(', ')} and the server accepted it.`,
            },
      );
      return true;
    }
    if (c.name === 'markup') {
      const echoed = await probe.page
        .locator(`[${PROBE_ATTR}]`)
        .count()
        .catch(() => 0);
      if (echoed) {
        await report({
          rule: 'markup-injection',
          severity: 'critical',
          title: 'Form input is rendered as HTML',
          detail:
            'Harmless markup typed into the form became a real element. Script could be injected the same way (cross-site scripting).',
          help: 'https://cheatsheetseries.owasp.org/cheatsheets/Cross_Site_Scripting_Prevention_Cheat_Sheet.html',
        });
        return true;
      }
    }
    if (c.name === 'double') {
      const counts = new Map<string, number>();
      for (const w of writes.filter((r) => r.status > 0 && r.status < 400))
        counts.set(`${w.method} ${w.url} ${w.body}`, (counts.get(`${w.method} ${w.url} ${w.body}`) ?? 0) + 1);
      if ([...counts.values()].some((n) => n > 1)) {
        await report({
          rule: 'double-submit',
          severity: 'medium',
          title: 'A double click submits the form twice',
          detail:
            'Two identical state-changing requests were accepted. Disable the button while a submission is running, or make the endpoint idempotent.',
        });
        return true;
      }
    }
    if (c.name === 'invalid' && probe.page.url() === before) {
      const lost = await Promise.all(
        fields
          .filter((f) => ['text', 'email', 'textarea', 'url', 'tel'].includes(f.type) && c.values.get(f.selector))
          .map((f) =>
            scope
              .locator(f.selector)
              .inputValue({ timeout: 500 })
              .then(
                (v) => (v ? '' : f.label || f.name),
                () => '',
              ),
          ),
      );
      if (lost.filter(Boolean).length)
        await report({
          rule: 'form-data-loss',
          severity: 'medium',
          title: 'A rejected form loses what was typed',
          detail: `Cleared after the error: ${lost.filter(Boolean).join(', ')}.`,
        });
    }
    if (c.name === 'valid') {
      if (
        probe.page.url() !== before &&
        new URL(probe.page.url()).origin === this.origin &&
        routeKey(probe.page.url()) !== routeKey(before)
      )
        out.route = probe.page.url();
      else {
        // The app may continue at the same address.
        const secret = fields.some((f) => f.type === 'password');
        out.discovered = await this.#freshAfter(probe, entry, secret);
        out.steps = [...steps, this.#stepFor(e)];
        out.sends = writes.length > 0;
        await this.#noteEntry(probe, out);
      }
    }
    return false;
  }
}

function destination(href: string, base: string): string | undefined {
  try {
    const u = new URL(href, base);
    return u.origin === new URL(base).origin && !/^#/.test(href) ? routeKey(u.href) : undefined;
  } catch {
    return undefined;
  }
}

function routeKeySafe(url: string): string {
  try {
    return routeKey(url);
  } catch {
    return squash(url, 80);
  }
}
