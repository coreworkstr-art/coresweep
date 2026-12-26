import type { Config } from '../core/schema.js';
import { type Box, hasContent, parseSource, type UiNode } from './source.js';

const ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf';
export type MobileConfig = NonNullable<Config['mobile']>;

/** Small W3C WebDriver client for a local Appium server. */
export class Device {
  private constructor(
    private readonly base: string,
    readonly platform: 'android' | 'ios',
    readonly appId: string,
    readonly density: number,
    readonly size: { width: number; height: number },
  ) {}

  static async open(cfg: MobileConfig, server: string, pause = 3000): Promise<Device> {
    const caps: Record<string, unknown> =
      cfg.platform === 'android'
        ? {
            platformName: 'Android',
            'appium:automationName': 'UiAutomator2',
            'appium:app': cfg.app,
            'appium:autoGrantPermissions': false,
            'appium:noReset': false,
            // The app starts when the connection is as configured, not before.
            'appium:autoLaunch': false,
            'appium:disableWindowAnimation': true,
            'appium:newCommandTimeout': 180,
            'appium:uiautomator2ServerLaunchTimeout': 120_000,
            'appium:adbExecTimeout': 120_000,
            'appium:androidInstallTimeout': 180_000,
            'appium:hideKeyboard': true,
            'appium:settings[waitForIdleTimeout]': 500,
            ...(cfg.device ? { 'appium:udid': cfg.device } : {}),
            ...(cfg.activity ? { 'appium:appActivity': cfg.activity } : {}),
          }
        : {
            platformName: 'iOS',
            'appium:automationName': 'XCUITest',
            'appium:app': cfg.app,
            'appium:newCommandTimeout': 180,
            'appium:reduceMotion': true,
            ...(cfg.device ? { 'appium:udid': cfg.device } : {}),
          };
    const start = () => http(`${server}/session`, 'POST', { capabilities: { alwaysMatch: caps, firstMatch: [{}] } }, 240_000);
    let made = start();
    // A new device needs a moment to notice the keyboard that Appium has just installed.
    for (let i = 0; i < 4; i += 1)
      made = made.catch(async (e) => {
        if (!/Unknown input method/.test(String(e))) throw e;
        await new Promise((r) => setTimeout(r, pause));
        return start();
      });
    const res = (await made) as { sessionId: string; capabilities: Record<string, unknown> };
    const c = res.capabilities;
    const get = (k: string) => c[k] ?? c[`appium:${k}`];
    const base = `${server}/session/${res.sessionId}`;
    // Its data is cleared before each step, so the id must come from the installed file.
    const appId = String(get('appPackage') ?? get('CFBundleIdentifier') ?? get('bundleId') ?? '');
    const rect = (await http(`${base}/window/rect`, 'GET')) as { width: number; height: number };
    return new Device(base, cfg.platform, appId, Number(get('deviceScreenDensity') ?? 160) / 160, rect);
  }

  #call = (path: string, method = 'GET', body?: unknown, timeout?: number) => http(this.base + path, method, body, timeout);
  exec = (script: string, args: Record<string, unknown> = {}): Promise<unknown> =>
    this.#call('/execute/sync', 'POST', { script, args: [args] });

  async source(): Promise<UiNode> {
    return parseSource(await this.#xml());
  }

  async foreground(): Promise<string> {
    if (this.platform === 'android') return String(await this.exec('mobile: getCurrentPackage'));
    const state = Number(await this.exec('mobile: queryAppState', { bundleId: this.appId }));
    return state === 4 ? this.appId : '';
  }

  /** Whether the device still answers, as opposed to one command that failed. */
  async alive(): Promise<boolean> {
    for (let i = 0; i < 3; i += 1) {
      if (i) await new Promise((r) => setTimeout(r, 2000));
      if (
        await this.foreground().then(
          () => true,
          () => false,
        )
      )
        return true;
    }
    return false;
  }

  async activity(): Promise<string> {
    return this.platform === 'android' ? String(await this.exec('mobile: getCurrentActivity')) : 'app';
  }

  /** Ends the app. On Android its data goes as well, and with it what it still wanted to send. */
  async wipe(): Promise<void> {
    if (this.platform === 'android') await this.exec('mobile: clearApp', { appId: this.appId });
    else await this.exec('mobile: terminateApp', { appId: this.appId, bundleId: this.appId });
  }

  /** Starts the app from a clean state, with or without a connection if that is given. */
  async restart(online?: boolean): Promise<void> {
    await this.wipe();
    if (online !== undefined) await this.online(online);
    await this.exec('mobile: activateApp', { appId: this.appId, bundleId: this.appId });
    // Until the app has drawn something, the home screen is still there and
    // looks just as settled.
    const end = Date.now() + 20_000;
    let shown = 0;
    while (this.platform === 'android' && Date.now() < end) {
      const state = hasContent(await this.source(), this.appId);
      if (state === 'controls') break;
      // A splash screen shows a name and nothing to touch. Some apps start
      // with such a screen for good, which has to be waited for only once.
      if (state === 'text') {
        shown ||= Date.now();
        if (this.#textOnly || Date.now() - shown > 10_000) {
          this.#textOnly = true;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    await this.settle();
  }

  #textOnly = false;

  /**
   * The screen as XML. A slow app can keep its main thread busy for longer than
   * the driver waits for an answer.
   */
  async #xml(): Promise<string> {
    for (let i = 0; ; i += 1) {
      try {
        return String(await this.#call('/source'));
      } catch (e) {
        if (i >= 3 || !/AccessibilityNodeInfo/.test(String(e))) throw e;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }

  /** Waits until two consecutive snapshots are equal. */
  async settle(maxMs = 4000): Promise<UiNode> {
    const end = Date.now() + maxMs;
    let last = '';
    for (;;) {
      const xml = await this.#xml();
      // "System UI isn't responding" on a slow machine is not a screen of the
      // app. If the app itself hangs, the device log says so.
      if (xml.includes('"android:id/aerr_wait"') && Date.now() <= end) {
        const wait = await this.resolve(['id=android:id/aerr_wait']);
        if (wait) await this.click(wait).catch(() => {});
        continue;
      }
      if (xml === last || Date.now() > end) return parseSource(xml);
      last = xml;
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  /** Same rule as on the web: a locator counts only when it is unambiguous. */
  async resolve(locators: string[]): Promise<string | undefined> {
    for (const l of locators) {
      const i = l.indexOf('=');
      const found = (await this.#call('/elements', 'POST', { using: l.slice(0, i), value: l.slice(i + 1) }).catch(() => [])) as Record<
        string,
        string
      >[];
      if (found.length === 1) return found[0]?.[ELEMENT_KEY];
    }
    return undefined;
  }

  click = (id: string) => this.#call(`/element/${id}/click`, 'POST', {});
  clear = (id: string) => this.#call(`/element/${id}/clear`, 'POST', {});
  /** Android can write into a field without focus. A Flutter app then shows the text but never gets it. */
  async type(id: string, text: string): Promise<void> {
    if (this.platform === 'android') await this.click(id);
    await this.#call(`/element/${id}/value`, 'POST', { text });
  }
  text = async (id: string) => String((await this.#call(`/element/${id}/text`)) ?? '');
  attribute = async (id: string, name: string) => String((await this.#call(`/element/${id}/attribute/${name}`)) ?? '');
  back = () => this.#call('/back', 'POST', {});
  screenshot = async () => Buffer.from(String(await this.#call('/screenshot')), 'base64');
  rotate = (orientation: 'PORTRAIT' | 'LANDSCAPE') => this.#call('/orientation', 'POST', { orientation });
  background = (seconds: number) => this.exec('mobile: backgroundApp', { seconds });
  hideKeyboard = () => this.exec('mobile: hideKeyboard').catch(() => {});

  async swipe(direction: 'up' | 'down' | 'left' | 'right', area: Box = { x: 0, y: 0, ...this.size }): Promise<void> {
    const { x, y, width: w, height: h } = area;
    const [cx, cy] = [x + w / 2, y + h / 2];
    const [top, bottom, left, right] = [y + h * 0.28, y + h * 0.74, x + w * 0.2, x + w * 0.8];
    const d = { up: [cx, bottom, cx, top], down: [cx, top, cx, bottom], left: [right, cy, left, cy], right: [left, cy, right, cy] }[
      direction
    ].map(Math.round);
    const [x1, y1, x2, y2] = d;
    const gesture = {
      actions: [
        {
          type: 'pointer',
          id: 'f',
          parameters: { pointerType: 'touch' },
          actions: [
            { type: 'pointerMove', duration: 0, x: x1, y: y1 },
            { type: 'pointerDown', button: 0 },
            { type: 'pointerMove', duration: 500, x: x2, y: y2 },
            { type: 'pause', duration: 150 },
            { type: 'pointerUp', button: 0 },
          ],
        },
      ],
    };
    // Android drops a gesture that a busy app does not take in time.
    for (let i = 0; ; i += 1) {
      try {
        await this.#call('/actions', 'POST', gesture);
        return;
      } catch (e) {
        if (i >= 2) throw e;
        await new Promise((r) => setTimeout(r, 1500));
        await this.settle();
      }
    }
  }

  async online(on: boolean): Promise<boolean> {
    if (this.platform !== 'android') return false;
    await this.exec('mobile: setConnectivity', { wifi: on, data: on });
    return true;
  }

  /** Crash and ANR lines that mention the app since the last call. */
  async crashes(): Promise<string[]> {
    if (this.platform !== 'android') return [];
    const log = (await this.#call('/se/log', 'POST', { type: 'logcat' }).catch(() => [])) as { message: string }[];
    const lines = log.map((l) => l.message);
    // "com.example.shop" must not answer for "com.example.shop.beta".
    const app = `${this.appId.replace(/[^\w]/g, '\\$&')}(?![\\w.])`;
    const [died, hung] = [new RegExp(`Process: ${app}`), new RegExp(`ANR in ${app}`)];
    const out: string[] = [];
    lines.forEach((l, i) => {
      if (/FATAL EXCEPTION/.test(l)) {
        const block = lines
          .slice(i, i + 12)
          .filter((x) => /AndroidRuntime/.test(x))
          .map((x) => x.replace(/^.*AndroidRuntime:\s?/, ''));
        if (block.some((b) => died.test(b))) out.push(block.join('\n'));
      } else if (hung.test(l)) out.push(l.slice(l.indexOf('ANR in')));
    });
    return out;
  }

  close = () => this.#call('', 'DELETE').catch(() => {});
}

async function http(url: string, method: string, body?: unknown, timeout = 60_000): Promise<unknown> {
  const res = await fetch(url, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const { value } = (await res.json()) as { value: unknown };
  if (!res.ok) {
    const v = value as { error?: string; message?: string };
    throw new Error(`${v?.error ?? res.status}: ${(v?.message ?? '').split('\n')[0]}`);
  }
  return value;
}
