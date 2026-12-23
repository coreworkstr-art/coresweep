import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PNG } from 'pngjs';
import { sha256, squash } from '../core/identity.js';
import { Ledger, NOT_OPERATED, NOT_REPEATED, SAMPLED } from '../core/ledger.js';
import { decide, riskOfText } from '../core/policy.js';
import { redact } from '../core/redact.js';
import type { Config, ElementRecord, Finding, LedgerEntry, ScenarioResult, Status, Step } from '../core/schema.js';
import { assemble, finish, loadScenarios, newRunDir, type RunOptions, type RunResult, TargetError } from '../run.js';
import { actionText, expand, type Scenario, type Target, targetText } from '../scenario/schema.js';
import { extremeValue, validValue } from '../web/values.js';
import { Device } from './driver.js';
import {
  type Box,
  boxOf,
  controlsOf,
  fieldBoxes,
  type MobileControl,
  overlap,
  screenName,
  scrollArea,
  signature,
  type UiNode,
  walk,
} from './source.js';
import { emulators, ensureAppium } from './tools.js';

type RawFinding = Omit<Finding, 'id' | 'occurrences'>;
const LEAK = /\[object \w+\]|\bundefined\b|\bNaN\b|\bnull\b|\{\{[^}]{0,60}\}\}/;
const MAX_SCROLLS = 6;
const LOST = 'the connection to the device was lost';

const hint = (e: { name: string; inputType?: string | undefined }) => ({
  type: e.inputType ?? 'text',
  name: '',
  autocomplete: '',
  label: e.name,
  min: '',
  max: '',
  minLength: -1,
  maxLength: -1,
  options: [],
});

export class MobileExplorer {
  readonly screens: string[] = [];
  readonly notes = new Set<string>();
  readonly #groups = new Map<string, number>();
  readonly #deadline: number;

  constructor(
    private readonly device: Device,
    private readonly config: Config,
    private readonly ledger: Ledger,
    private readonly dir: string,
    private readonly log: (l: string) => void,
    private readonly signal?: AbortSignal,
    /** Pause between two looks at a control that shows no effect, in ms. */
    private readonly patience = 1000,
  ) {
    this.#deadline = Date.now() + config.budget.maxMinutes * 60_000;
    mkdirSync(join(dir, 'evidence'), { recursive: true });
  }

  #lost = false;

  get #over(): string | undefined {
    if (this.#lost) return LOST;
    if (this.signal?.aborted) return 'run was cancelled';
    return Date.now() > this.#deadline ? `time budget of ${this.config.budget.maxMinutes} min used up` : undefined;
  }

  async run(): Promise<void> {
    const launch: Step = { action: 'launch', label: 'Launch the app with cleared data' };
    await this.device.crashes();
    await this.device.restart();
    if (await this.#crashed('/launch', [launch])) this.notes.add('The app crashes on start, so nothing else could be tested.');
    else await this.#survey([launch]);
    for (;;) {
      const entry = this.#next();
      if (!entry || this.#over) break;
      const e = entry.element;
      const r = await this.#exercise(entry).catch((x: unknown) => ({
        status: 'unreachable' as const,
        reason: `${NOT_OPERATED}: ${squash(String(x), 200)}`,
        effects: [] as string[],
      }));
      // A device that went away says nothing about the app.
      if (r.reason?.startsWith(NOT_OPERATED) && !(await this.device.alive())) {
        this.#lost = true;
        this.notes.add('The connection to the device was lost during the run. Start the device again and repeat the run.');
        break;
      }
      this.ledger.close(e.id, r.status, r.reason ?? '', { effects: r.effects, ...('risk' in r && r.risk ? { risk: r.risk } : {}) });
      this.log(`${r.status.padEnd(11)} ${e.screen}  ${e.role} "${e.name || '(no label)'}"${r.reason ? `  (${r.reason})` : ''}`);
    }
    for (const e of this.ledger.pending()) this.ledger.close(e.element.id, 'skipped', this.#over ?? 'not reached');
  }

  #next(): LedgerEntry | undefined {
    for (const e of this.ledger.pending()) {
      const used = this.#groups.get(e.element.group) ?? 0;
      const total = [...this.#groups.values()].reduce((a, b) => a + b, 0);
      if (used >= this.config.budget.maxSimilar)
        this.ledger.close(e.element.id, 'skipped', `${SAMPLED} ${used} identical controls were exercised already`);
      else if (total >= this.config.budget.maxElements)
        this.ledger.close(e.element.id, 'skipped', `limit of ${this.config.budget.maxElements} elements reached`);
      else {
        this.#groups.set(e.element.group, used + 1);
        return e;
      }
    }
    return undefined;
  }

  /** Controls that steps refer to, by the locator list they share. */
  readonly #operated = new Map<string[], ElementRecord>();

  async #report(f: Omit<RawFinding, 'evidence'>, shot = true): Promise<void> {
    const evidence: string[] = [];
    if (shot) {
      const png = await photo(this.device);
      if (png) {
        const name = `${sha256(JSON.stringify([f.rule, f.title, f.screen, f.elementId])).slice(0, 12)}.png`;
        writeFileSync(join(this.dir, 'evidence', name), png);
        evidence.push(`evidence/${name}`);
      }
    }
    this.ledger.report({ ...f, evidence });
  }

  async #crashed(screen: string, steps: Step[], elementId?: string): Promise<boolean> {
    const list = await this.device.crashes();
    for (const c of list) {
      const cause = c.split('\n').find((l) => /(?:Exception|Error)\b/.test(l) && !/FATAL EXCEPTION/.test(l)) ?? c.split('\n')[0] ?? 'crash';
      const anr = c.startsWith('ANR');
      await this.#report(
        {
          rule: anr ? 'app-not-responding' : 'app-crash',
          severity: 'critical',
          title: anr ? 'The app stopped responding' : `The app crashed: ${squash(cause, 110)}`,
          detail: c,
          screen,
          steps,
          ...(elementId ? { elementId } : {}),
        },
        false,
      );
    }
    return list.length > 0;
  }

  async #read(): Promise<{ root: UiNode; screen: string }> {
    const root = await this.device.settle();
    return { root, screen: screenName(root, this.device.platform, await this.device.activity().catch(() => 'app')) };
  }

  /** Registers all controls of the current screen, scrolling to its end. */
  async #survey(path: Step[], known?: string): Promise<void> {
    let { root, screen } = await this.#read();
    if (known) screen = known;
    const isNew = !this.screens.includes(screen);
    if (isNew) {
      if (this.screens.length >= this.config.budget.maxScreens) {
        this.notes.add(`Screen not visited: ${screen} (limit of ${this.config.budget.maxScreens} screens)`);
        return;
      }
      this.screens.push(screen);
      this.log(`screen      ${screen}`);
    }
    let steps = path;
    let before = '';
    // The edge of the scrolled area can cut a control off, so its largest view counts.
    const views = new Map<string, { c: MobileControl; steps: Step[] }>();
    for (let i = 0; ; i += 1) {
      const controls = controlsOf(root, this.device.platform, screen);
      for (const c of controls) {
        const seen = views.get(c.element.id);
        if (seen && c.box && c.box.width * c.box.height > (seen.c.box?.width ?? 0) * (seen.c.box?.height ?? 0)) seen.c = c;
        if (!this.ledger.add(c.element, steps)) continue;
        views.set(c.element.id, { c, steps });
        if (c.element.disabled) this.ledger.close(c.element.id, 'exercised', 'disabled in this state; presence and label checked');
        await this.#label(c, steps);
      }
      if (isNew && i === 0) await this.#texts(root, screen, steps);
      const now = signature(root);
      const area = scrollArea(root, this.device.size.height);
      if (!area || now === before || i >= MAX_SCROLLS) break;
      before = now;
      await this.device.swipe('up', area);
      steps = [...steps, { action: 'swipe', value: 'up', label: 'Scroll down' }];
      root = await this.device.settle();
      if (signature(root) === before) break;
    }
    for (const v of views.values()) await this.#size(v.c, v.steps);
  }

  async #label(c: MobileControl, steps: Step[]): Promise<void> {
    const e = c.element;
    if (!e.name) {
      await this.#report(
        {
          rule: 'a11y/label',
          severity: 'high',
          title: `A ${e.role} has no label`,
          detail: `Screen readers cannot announce it. Locator: ${e.locators[0]}`,
          screen: e.screen,
          elementId: e.id,
          steps,
          help: 'https://support.google.com/accessibility/android/answer/7158690',
        },
        false,
      );
    }
  }

  async #size(c: MobileControl, steps: Step[]): Promise<void> {
    const e = c.element;
    const min = this.device.platform === 'android' ? 48 : 44;
    const unit = this.device.platform === 'android' ? this.device.density : 1;
    // Buttons of system dialogs have a larger touch area than their box.
    if (c.box && !e.locators[0]?.startsWith('id=android:id/')) {
      const [w, h] = [c.box.width / unit, c.box.height / unit];
      if (w < min - 1 || h < min - 1)
        await this.#report(
          {
            rule: 'touch-target',
            severity: 'low',
            title: `"${e.name || e.role}" is only ${Math.round(w)} x ${Math.round(h)} ${this.device.platform === 'android' ? 'dp' : 'pt'}`,
            detail: `Touch targets should be at least ${min} x ${min}.`,
            screen: e.screen,
            elementId: e.id,
            steps,
          },
          false,
        );
    }
  }

  async #texts(root: UiNode, screen: string, steps: Step[]): Promise<void> {
    for (const n of walk(root)) {
      const t = n.attrs.text || n.attrs.label || '';
      if (LEAK.test(t))
        await this.#report({
          rule: 'leaked-placeholder',
          severity: 'medium',
          title: `Unrendered value in text: ${squash(t, 80)}`,
          detail: `The text "${t}" looks like a code value that reached the user.`,
          screen,
          steps,
        });
    }
  }

  /** Everything on the current screen, including what has to be scrolled to. */
  async #whole(): Promise<string> {
    const seen = new Set<string>();
    for (const direction of ['down', 'up'] as const) {
      let last = '';
      for (let i = 0; i <= MAX_SCROLLS; i += 1) {
        const root = await this.device.settle();
        const now = signature(root);
        for (const line of now.split('\n')) seen.add(line);
        const area = scrollArea(root, this.device.size.height);
        if (!area || now === last) break;
        last = now;
        await this.device.swipe(direction, area);
      }
    }
    return [...seen].sort().join('\n');
  }

  /**
   * Finds a control again in what is on the screen now. A recorded position is
   * never reused: after a shorter scroll it belongs to another control. The
   * policy judges the control that was found, right before it is touched.
   */
  async #locate(e: ElementRecord, scrolled: boolean): Promise<string | undefined> {
    const { device } = this;
    // The same swipe does not always scroll equally far.
    for (const direction of scrolled ? (['up', 'up', 'down', 'down', 'down', undefined] as const) : [undefined]) {
      const root = await device.source();
      const now = controlsOf(root, device.platform, e.screen).find((c) => c.element.id === e.id);
      if (now) return decide(now.element, this.config.policy).verdict === 'block' ? undefined : device.resolve(now.element.locators);
      const area = scrollArea(root, device.size.height);
      if (!direction || !area) return undefined;
      await device.swipe(direction, area);
      await device.settle();
    }
    return undefined;
  }

  async #replay(path: Step[]): Promise<Step | undefined> {
    let scrolled = false;
    for (const s of path) {
      if (s.action === 'launch') await this.device.restart();
      else if (s.action === 'swipe') {
        const root = await this.device.source();
        await this.device.swipe('up', scrollArea(root, this.device.size.height));
        await this.device.settle();
        scrolled = true;
      } else {
        const e = s.locators && this.#operated.get(s.locators);
        const id = e && (await this.#locate(e, scrolled));
        scrolled = false;
        if (!id) return s;
        if (s.action === 'fill') await this.device.type(id, s.value ?? '');
        else await this.device.click(id);
        await this.device.settle();
      }
    }
    return undefined;
  }

  async #exercise(
    entry: LedgerEntry,
  ): Promise<{ status: Exclude<Status, 'pending'>; reason?: string; risk?: NonNullable<LedgerEntry['risk']>; effects: string[] }> {
    const e = entry.element;
    const { device } = this;
    const d = decide(e, this.config.policy);
    const effects: string[] = [];
    if (d.verdict === 'block') return { status: 'blocked', reason: d.reason, effects, ...(d.risk ? { risk: d.risk } : {}) };
    // Requests of a native app cannot be judged one by one. With the network
    // off nothing can leave the device; with it on, unclear means no.
    if (d.verdict === 'guarded' && this.config.mobile?.network === 'on') {
      return {
        status: 'blocked',
        reason: `${d.reason}; requests of a native app cannot be inspected while the network is on`,
        risk: d.risk ?? 'unknown',
        effects,
      };
    }
    const broken = await this.#replay(entry.path);
    const scrolled = entry.path.at(-1)?.action === 'swipe';
    const id = broken ? undefined : await this.#locate(e, scrolled);
    if (!id)
      return {
        status: 'unreachable',
        reason: broken ? `${NOT_REPEATED}: ${broken.label}` : 'no longer present after a restart',
        effects,
      };
    const isField = e.role === 'textbox' || e.role === 'searchbox';
    const step: Step = {
      action: isField ? 'fill' : 'click',
      locators: e.locators,
      label: `${isField ? 'Fill' : 'Tap'} ${e.role} "${e.name || '(no label)'}"`,
      ...(isField ? { value: validValue(hint(e)) } : {}),
    };
    this.#operated.set(e.locators, e);
    const steps = [...entry.path, step];
    const at = { screen: e.screen, elementId: e.id, steps };

    if (isField) {
      const value = step.value ?? '';
      await device.type(id, value);
      await device.hideKeyboard();
      await device.settle(1500);
      const kept = await device.text(id).catch(() => '');
      effects.push('accepts input');
      if (!kept) {
        await this.#report({
          ...at,
          rule: 'input-ignored',
          severity: 'high',
          title: `${e.role} "${e.name}" does not keep its value`,
          detail: 'The typed value disappeared.',
        });
        return { status: 'failed', effects };
      }
      if (e.inputType !== 'password' && this.config.checks.responsive) {
        await device.rotate('LANDSCAPE').catch(() => {});
        await device.settle(2500);
        // While the screen is drawn anew, a field can look empty for a moment.
        const read = async () => {
          let now: string | undefined;
          for (let i = 0; i < 5; i += 1) {
            const again = await this.#locate(e, false);
            now = again ? await device.text(again).catch(() => '') : undefined;
            if (now === kept) break;
            await new Promise((r) => setTimeout(r, this.patience));
          }
          return now;
        };
        let after = await read();
        await device.rotate('PORTRAIT').catch(() => {});
        await device.settle(2500);
        // What is lost stays lost when the device is turned back.
        if (after !== kept) after = await read();
        if (after !== undefined && after !== kept)
          await this.#report({
            ...at,
            rule: 'rotation-data-loss',
            severity: 'medium',
            title: `Rotating the device clears "${e.name}"`,
            detail: `The field held "${kept}" and shows "${after}" after rotation.`,
          });
        else if (after !== undefined) effects.push('survives rotation');
      }
      if (this.config.checks.forms) {
        const target = await this.#locate(e, false);
        if (target) {
          await device.clear(target).catch(() => {});
          await device.type(target, extremeValue(hint(e)).slice(0, 300)).catch(() => {});
          await device.settle(1500);
        }
      }
      return { status: (await this.#crashed(e.screen, steps, e.id)) ? 'failed' : 'exercised', effects };
    }

    const before = { root: await device.settle(), screen: e.screen };
    // Once scrolled, the title is out of sight and cannot name the screen.
    const look = async () => {
      const now = await this.#read();
      return scrolled && overlap(before.root, now.root) >= 0.7 ? { root: now.root, screen: e.screen } : now;
    };
    const was = controlsOf(before.root, device.platform, e.screen).find((c) => c.element.id === e.id);
    const wasChecked = was?.checked;
    await device.click(id);
    let after = await look();
    // An app that has just started, or a slow device, can react late or miss
    // the first tap. Only a control that ignores both is called dead.
    const same = () => signature(before.root) === signature(after.root);
    const toggled = () => controlsOf(after.root, device.platform, e.screen).find((c) => c.element.id === e.id)?.checked !== wasChecked;
    const quiet = async () =>
      same() && !toggled() && !was?.selected && (await device.foreground().catch(() => device.appId)) === device.appId;
    for (let i = 0; i < 6 && (await quiet()); i += 1) {
      if (i === 3) {
        const again = await this.#locate(e, false);
        if (again) await device.click(again).catch(() => {});
      } else await new Promise((r) => setTimeout(r, this.patience));
      after = await look();
      if (!(await quiet())) effects.push(i < 3 ? 'reacted late' : 'reacted to a second tap');
    }
    if (await this.#crashed(e.screen, steps, e.id)) return { status: 'failed', effects: ['crash'] };

    const front = await device.foreground().catch(() => device.appId);
    if (front && front !== device.appId) {
      effects.push(`opened ${front}`);
      if (/permission/.test(front)) {
        effects.push('asked for a permission, which was declined');
        await device.back();
        after = await look();
        if (await this.#crashed(e.screen, steps, e.id)) return { status: 'failed', effects };
      }
      return { status: 'exercised', effects };
    }
    if (signature(before.root) === signature(after.root)) {
      const nowChecked = controlsOf(after.root, device.platform, e.screen).find((c) => c.element.id === e.id)?.checked;
      if (was?.selected) return { status: 'exercised', effects: ['selected already'] };
      let dead = nowChecked === wasChecked && !(e.role === 'radio' && wasChecked);
      if (dead && scrollArea(after.root, device.size.height)) {
        // The effect may be outside the visible part. Compare the whole screen
        // with and without the tap before calling the control dead.
        const tapped = await this.#whole();
        // Without the second look there is nothing to compare with.
        dead = !(await this.#replay(entry.path)) && tapped === (await this.#whole());
        if (!dead) effects.push('effect outside the visible part, or not comparable');
      }
      if (dead) {
        await this.#report({
          ...at,
          rule: 'dead-control',
          severity: 'high',
          title: `${e.role} "${e.name || '(no label)'}" does nothing`,
          detail: 'Nothing on the screen changed after the tap.',
        });
        return { status: 'failed', effects };
      }
    }
    effects.push(after.screen === before.screen ? 'changed the screen' : `opened ${after.screen}`);
    const isNew = !this.screens.includes(after.screen);
    await this.#survey(steps, after.screen);
    if (isNew) {
      await device.background(1).catch(() => {});
      await device.settle();
      if (await this.#crashed(after.screen, [...steps, { action: 'launch', label: 'Send the app to the background and return' }], e.id))
        return { status: 'failed', effects };
    }
    if (after.screen !== before.screen) {
      await device.back();
      await device.settle();
      if (await this.#crashed(after.screen, [...steps, { action: 'back', label: 'Go back' }], e.id)) return { status: 'failed', effects };
    }
    return { status: 'exercised', effects };
  }
}

export async function runMobileScenario(
  s: Scenario,
  file: string,
  device: Device,
  config: Config,
  dir: string,
  ledger?: Ledger,
): Promise<ScenarioResult> {
  const started = Date.now();
  const secrets = new Set<string>();
  const touched = new Set<string>();
  let asserted = false;
  const matches = async (t: Target): Promise<{ node: UiNode; control?: MobileControl | undefined }[]> => {
    const root = await device.source();
    const screen = screenName(root, device.platform, await device.activity().catch(() => 'app'));
    const controls = controlsOf(root, device.platform, screen);
    const label = (n: UiNode) =>
      [n.attrs.text, n.attrs['content-desc'], n.attrs.label, n.attrs.name, n.attrs.hint]
        .filter((x): x is string => Boolean(x))
        .map((x) => squash(x));
    if (typeof t === 'object' && t.css) throw new Error('css targets only exist on the web');
    const want = typeof t === 'string' ? t : (t.name ?? t.label ?? t.text);
    const role = typeof t === 'object' ? t.role : undefined;
    const id = typeof t === 'object' ? t.testId : undefined;
    const byControl = controls.filter(
      (c) =>
        (!role || c.element.role === role) &&
        (id
          ? c.element.locators.some((l) => l === `id=${id}` || l.endsWith(`/${id}`) || l === `accessibility id=${id}`)
          : want
            ? c.element.name === want
            : true),
    );
    if (byControl.length || role) return byControl.map((control) => ({ control, node: root }));
    return walk(root)
      .filter((n) =>
        id
          ? (n.attrs['resource-id'] ?? '').endsWith(`/${id}`)
          : label(n).some((l) => l === want || (typeof t === 'string' && l.includes(t))),
      )
      .filter((n, _, all) => !all.some((o) => o !== n && o.parent === n))
      .map((node) => ({ node }));
  };
  const find = async (t: Target, ms = 6000) => {
    const end = Date.now() + ms;
    let found: Awaited<ReturnType<typeof matches>> = [];
    do {
      found = await matches(t);
      const n = typeof t === 'object' ? t.nth : undefined;
      const hit = n ? found[n - 1] : found.length === 1 ? found[0] : undefined;
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 250));
    } while (Date.now() < end);
    throw new Error(
      found.length ? `${targetText(t)} matches ${found.length} elements. Add role, testId or nth.` : `${targetText(t)} was not found`,
    );
  };
  const operate = async (t: Target, acts: boolean): Promise<string> => {
    const { control, node } = await find(t);
    if (control) {
      touched.add(control.element.id);
      const d = acts ? decide(control.element, config.policy) : undefined;
      if (d?.verdict === 'block')
        throw new Error(
          `Safety policy stopped this step: ${d.reason}. To permit it, a person can add ${JSON.stringify(d.risk)} to policy.allow in the configuration.`,
        );
      const id = await device.resolve(control.element.locators);
      if (id) return id;
    }
    const text = node.attrs.text ?? node.attrs.label ?? '';
    const risk = acts ? riskOfText(text, config.policy.dangerWords) : undefined;
    if (risk && !config.policy.allow.includes(risk)) throw new Error(`Safety policy stopped this step: label suggests ${risk}`);
    const id =
      boxOf(node) && text
        ? await device.resolve([`xpath=//*[@text=${JSON.stringify(text)} or @label=${JSON.stringify(text)}]`])
        : undefined;
    if (!id) throw new Error(`${targetText(t)} cannot be operated`);
    return id;
  };
  let error: string | undefined;
  await device.restart();
  await device.crashes();
  for (const [i, a] of s.steps.entries()) {
    try {
      if ('expect' in a) {
        asserted = true;
        const x = a.expect;
        const poll = async (what: string, test: () => Promise<boolean>) => {
          const end = Date.now() + 6000;
          do {
            if (await test()) return;
            await new Promise((r) => setTimeout(r, 250));
          } while (Date.now() < end);
          throw new Error(`Expected ${what}`);
        };
        const control = async (t: Target) => (await find(t)).control;
        if ('visible' in x) await find(x.visible);
        else if ('hidden' in x) await poll(`${targetText(x.hidden)} to be hidden`, async () => (await matches(x.hidden)).length === 0);
        else if ('enabled' in x)
          await poll(`${targetText(x.enabled)} to be enabled`, async () => (await control(x.enabled))?.element.disabled === false);
        else if ('disabled' in x)
          await poll(`${targetText(x.disabled)} to be disabled`, async () => (await control(x.disabled))?.element.disabled === true);
        else if ('checked' in x)
          await poll(`${targetText(x.checked)} to be checked`, async () => (await control(x.checked))?.checked === true);
        else if ('unchecked' in x)
          await poll(`${targetText(x.unchecked)} to be unchecked`, async () => (await control(x.unchecked))?.checked === false);
        else if ('count' in x)
          await poll(`${x.count.is} × ${targetText(x.count.target)}`, async () => (await matches(x.count.target)).length === x.count.is);
        else if ('value' in x) {
          const want = expand(x.value.is, process.env, secrets);
          await poll(
            `${targetText(x.value.target)} to have the value "${want}"`,
            async () => (await device.text(await operate(x.value.target, false))) === want,
          );
        } else if ('text' in x)
          await poll(`${targetText(x.text.target)} to contain "${x.text.contains}"`, async () =>
            (await device.text(await operate(x.text.target, false))).includes(x.text.contains),
          );
        else if ('noErrors' in x) {
          const c = await device.crashes();
          if (c.length) throw new Error(`Expected no crash, got: ${squash(c[0] ?? '', 300)}`);
        } else throw new Error(`expect ${Object.keys(x)[0]} only exists on the web`);
        continue;
      }
      if ('tap' in a) await device.click(await operate(a.tap, true));
      else if ('click' in a) await device.click(await operate(a.click, true));
      else if ('fill' in a) {
        const id = await operate(a.fill.target, false);
        await device.clear(id).catch(() => {});
        await device.type(id, expand(a.fill.value, process.env, secrets));
        await device.hideKeyboard();
      } else if ('check' in a || 'uncheck' in a) {
        const t = 'check' in a ? a.check : a.uncheck;
        if ((await find(t)).control?.checked !== 'check' in a) await device.click(await operate(t, true));
      } else if ('back' in a) await device.back();
      else if ('swipe' in a) await device.swipe(a.swipe);
      else if ('rotate' in a) await device.rotate(a.rotate === 'landscape' ? 'LANDSCAPE' : 'PORTRAIT');
      else if ('offline' in a) await device.online(!a.offline);
      else throw new Error(`"${Object.keys(a)[0]}" only exists on the web`);
      await device.settle();
    } catch (e) {
      error = redact(`Step ${i + 1}, ${actionText(a)}: ${e instanceof Error ? (e.message.split('\n')[0] ?? '') : String(e)}`, [...secrets]);
      break;
    }
  }
  const evidence: string[] = [];
  if (error && !secrets.size) {
    const png = await photo(device);
    if (png) {
      const name = `scenario-${sha256(file + s.name).slice(0, 12)}.png`;
      mkdirSync(join(dir, 'evidence'), { recursive: true });
      writeFileSync(join(dir, 'evidence', name), png);
      evidence.push(`evidence/${name}`);
    }
  } else if (!error && asserted && ledger) {
    for (const id of touched)
      if (['exercised', 'skipped', 'unreachable'].includes(ledger.get(id)?.status ?? ''))
        ledger.close(id, 'verified', `asserted by scenario "${s.name}"`);
  }
  return {
    name: s.name,
    file,
    status: error ? 'failed' : 'passed',
    durationMs: Date.now() - started,
    healed: [],
    evidence,
    ...(error ? { error } : {}),
  };
}

/** Paints over input fields. The boxes are in points on iOS and in pixels on Android. */
export function maskFields(png: Buffer, boxes: Box[], scale: number): Buffer {
  const img = PNG.sync.read(png);
  for (const b of boxes) {
    const [x1, y1] = [Math.max(0, Math.floor(b.x * scale)), Math.max(0, Math.floor(b.y * scale))];
    const x2 = Math.min(img.width, Math.ceil((b.x + b.width) * scale));
    const y2 = Math.min(img.height, Math.ceil((b.y + b.height) * scale));
    for (let y = y1; y < y2; y += 1) for (let x = x1; x < x2; x += 1) img.data.set([255, 0, 255, 255], (y * img.width + x) * 4);
  }
  return PNG.sync.write(img);
}

/** A screenshot without the content of input fields, or none at all if they cannot be located. */
async function photo(device: Device): Promise<Buffer | undefined> {
  try {
    const boxes = fieldBoxes(await device.source(), device.platform);
    const png = await device.screenshot();
    if (!boxes.length) return png;
    const { width, height } = PNG.sync.read(png);
    const scale = device.platform === 'ios' ? Math.min(width, height) / Math.min(device.size.width, device.size.height) : 1;
    return maskFields(png, boxes, scale);
  } catch {
    return undefined;
  }
}

export async function runMobile(config: Config, opts: RunOptions = {}): Promise<RunResult> {
  const m = config.mobile;
  if (!m)
    throw new TargetError(
      'No mobile app configured. Add "mobile": { "platform": "android", "app": "path/to/app.apk" } to coresweep.config.json.',
    );
  const app = resolve(m.app);
  if (!existsSync(app)) throw new TargetError(`App file not found: ${app}`);
  if (m.platform === 'ios' && process.platform !== 'darwin')
    throw new TargetError('iOS simulators only exist on macOS. Run this on a Mac or on a macOS CI runner.');
  const started = Date.now();
  const log = opts.log ?? (() => {});
  const explore = opts.explore ?? true;
  const list = (opts.scenarios ?? true) ? loadScenarios(config.scenarios, opts.tag) : [];
  if (!explore && !list.length) throw new TargetError(`No scenarios found in ${config.scenarios}`);

  if (m.platform === 'android' && !m.device) {
    // Never pick a phone on its own: the run clears app data and cuts the network.
    const [only, ...more] = await emulators();
    if (!only || more.length)
      throw new TargetError(
        only
          ? 'Several emulators are running. Set mobile.device to the one to use.'
          : 'No emulator is running. Start one with: coresweep device start',
      );
    m.device = only;
  }
  const dir = newRunDir(config.output, opts.runId);
  const stopServer = await ensureAppium(m, log);
  let device: Device | undefined;
  const ledger = new Ledger();
  const scenarios: ScenarioResult[] = [];
  const notes: string[] = [];
  let screens: string[] = [];
  try {
    device = await Device.open({ ...m, app });
    if (m.network === 'off') {
      const cut = await device.online(false).catch(() => false);
      if (cut) notes.push('The device was offline during this run. Set mobile.network to "on" once the app talks to a test backend.');
      else if (m.platform === 'ios') notes.push('The iOS simulator shares the network of the Mac, so it could not be taken offline.');
      else throw new TargetError('The device could not be taken offline. Set mobile.network to "on" to accept that.');
    }
    if (explore) {
      const x = new MobileExplorer(device, config, ledger, dir, log, opts.signal);
      await x.run();
      screens = x.screens;
      notes.push(...x.notes);
    }
    for (const { scenario, file } of list) {
      if (opts.signal?.aborted) break;
      const r = await runMobileScenario(scenario, file, device, config, dir, ledger);
      log(`${r.error ? 'FAIL' : 'ok  '} ${r.name}${r.error ? `\n     ${r.error}` : ''}`);
      scenarios.push(r);
    }
  } finally {
    if (device && m.network === 'off') await device.online(true).catch(() => {});
    await device?.close();
    await stopServer();
  }
  const report = assemble(
    {
      target: device.appId,
      platform: m.platform,
      isolation: m.platform === 'ios' ? 'simulator' : 'emulator',
      screens,
      notes,
      blockedRequests: [],
      started,
    },
    ledger,
    scenarios,
    config.failOn,
    !explore,
  );
  return finish(config.output, dir, report);
}
