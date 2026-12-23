import { execFile, spawn } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { MobileConfig } from './driver.js';

const run = promisify(execFile);
const WIN = process.platform === 'win32';
const exe = (p: string): string => (WIN ? `${p}.exe` : p);

type Platform = MobileConfig['platform'];
/** Each platform has its own directory, because each has its own lock file. */
export const toolsDir = (platform: Platform): string =>
  join(process.env.CORESWEEP_HOME ?? join(homedir(), '.coresweep'), 'mobile', platform);

export function androidSdk(): string | undefined {
  const guesses = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    WIN ? join(process.env.LOCALAPPDATA ?? '', 'Android', 'Sdk') : undefined,
    join(homedir(), 'Library', 'Android', 'sdk'),
    join(homedir(), 'Android', 'Sdk'),
  ];
  return guesses.find((g) => g && existsSync(join(g, 'platform-tools')));
}

export function javaHome(): string | undefined {
  const guesses = [
    process.env.JAVA_HOME,
    ...(WIN
      ? ['C:\\Program Files\\Android\\Android Studio\\jbr']
      : process.platform === 'darwin'
        ? ['/Applications/Android Studio.app/Contents/jbr/Contents/Home']
        : ['/opt/android-studio/jbr', '/usr/lib/jvm/default-java']),
  ];
  return guesses.find((g) => g && existsSync(join(g, 'bin', exe('java'))));
}

const toolEnv = (platform: Platform = 'android'): NodeJS.ProcessEnv => {
  const [sdk, java] = [androidSdk(), javaHome()];
  return {
    ...process.env,
    ...(sdk ? { ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk } : {}),
    ...(java ? { JAVA_HOME: java } : {}),
    APPIUM_HOME: toolsDir(platform),
  };
};

/** Installs Appium into a private directory. The shipped lock file fixes the hash of every package. */
export async function setupMobile(platform: Platform, log: (l: string) => void): Promise<void> {
  const dir = toolsDir(platform);
  mkdirSync(dir, { recursive: true });
  for (const f of ['package.json', 'package-lock.json'])
    copyFileSync(fileURLToPath(new URL(`../../tools/${platform}/${f}`, import.meta.url)), join(dir, f));
  log(`Installing Appium for ${platform} into ${dir}`);
  // The iOS driver compiles parts of itself while it is installed.
  const args = ['ci', '--no-fund', '--no-audit', ...(platform === 'android' ? ['--ignore-scripts'] : [])];
  const cli = join(process.execPath, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  // Calling npm through node avoids a shell on Windows.
  if (existsSync(cli)) await run(process.execPath, [cli, ...args], { cwd: dir, maxBuffer: 1e8 });
  else await run('npm', args, { cwd: dir, maxBuffer: 1e8 });
}

const appiumEntry = (platform: Platform): string | undefined => {
  const p = join(toolsDir(platform), 'node_modules', 'appium', 'index.js');
  return existsSync(p) ? p : undefined;
};

const up = (server: string): Promise<boolean> =>
  fetch(`${server}/status`, { signal: AbortSignal.timeout(2000) }).then(
    (r) => r.ok,
    () => false,
  );

/** Uses a running Appium server or starts a private one on loopback. */
export async function ensureAppium(cfg: MobileConfig, log: (l: string) => void): Promise<() => Promise<void>> {
  if (await up(cfg.server)) return async () => {};
  const entry = appiumEntry(cfg.platform);
  if (!entry) throw new Error(`Appium is not installed. Run: coresweep setup ${cfg.platform}`);
  const { port } = new URL(cfg.server);
  log('starting Appium');
  const child = spawn(process.execPath, [entry, 'server', '--address', '127.0.0.1', '--port', port || '4723', '--log-level', 'error'], {
    env: toolEnv(cfg.platform),
    stdio: 'ignore',
    windowsHide: true,
  });
  let exited = false;
  child.once('exit', () => {
    exited = true;
  });
  const end = Date.now() + 60_000;
  while (!(await up(cfg.server))) {
    if (exited || Date.now() > end) {
      child.kill();
      throw new Error('Appium did not start. Run "coresweep doctor" for details.');
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return async () => {
    if (exited) return;
    child.kill();
    await new Promise<void>((r) => {
      child.once('exit', () => r());
      setTimeout(r, 5000).unref();
    });
  };
}

export async function adb(args: string[], timeout = 30_000): Promise<string> {
  const sdk = androidSdk();
  if (!sdk) throw new Error('Android SDK not found. Install Android Studio or set ANDROID_HOME.');
  return (await run(join(sdk, 'platform-tools', exe('adb')), args, { timeout, windowsHide: true })).stdout.trim();
}

export async function emulators(): Promise<string[]> {
  return (await adb(['devices']))
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter(([id, state]) => id?.startsWith('emulator-') && state === 'device')
    .map(([id]) => id as string);
}

export function systemImages(): string[] {
  const root = join(androidSdk() ?? '', 'system-images');
  if (!existsSync(root)) return [];
  const list = (p: string) => (existsSync(p) ? readdirSync(p) : []);
  return list(root).flatMap((api) =>
    list(join(root, api)).flatMap((tag) => list(join(root, api, tag)).map((abi) => `system-images;${api};${tag};${abi}`)),
  );
}

const AVD = 'coresweep';
const avdHome = (): string => join(process.env.CORESWEEP_HOME ?? join(homedir(), '.coresweep'), 'avd');

export const emulatorLog = (): string => join(avdHome(), 'emulator.log');

/** Boots a throwaway emulator: private AVD directory, no snapshots, loopback only. */
export async function startEmulator(opts: { image?: string; port?: number; window?: boolean }, log: (l: string) => void): Promise<string> {
  const sdk = androidSdk();
  if (!sdk) throw new Error('Android SDK not found. Install Android Studio or set ANDROID_HOME.');
  const env = { ...toolEnv(), ANDROID_AVD_HOME: avdHome() };
  mkdirSync(avdHome(), { recursive: true });
  if (!existsSync(join(avdHome(), `${AVD}.ini`)) || opts.image) {
    const image =
      opts.image ??
      systemImages()
        .filter((i) => !/playstore|wear|tv|automotive/.test(i))
        .at(-1) ??
      systemImages().at(-1);
    if (!image)
      throw new Error('No Android system image installed. In Android Studio open SDK Manager and add one, for example API 35 Google APIs.');
    log(`Creating a private virtual device from ${image}`);
    const [, api = '', tag = 'default', abi = 'x86_64'] = image.split(';');
    writeAvd(api, tag, abi);
  }
  const port = opts.port ?? 5580;
  const serial = `emulator-${port}`;
  if ((await emulators()).includes(serial)) {
    // A frozen emulator stays in the list of devices.
    if ((await adb(['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], 10_000).catch(() => '')) === '1') return serial;
    throw new Error(`${serial} is running but does not answer. Stop it with "coresweep device stop", or end its qemu process.`);
  }
  log(`Starting ${serial}`);
  const output = openSync(emulatorLog(), 'w');
  const child = spawn(
    join(sdk, 'emulator', exe('emulator')),
    [
      '-avd',
      AVD,
      '-port',
      String(port),
      '-no-audio',
      '-no-boot-anim',
      '-no-snapshot',
      '-wipe-data',
      '-no-metrics',
      '-gpu',
      'swiftshader_indirect',
      ...(opts.window ? [] : ['-no-window']),
    ],
    { env, detached: true, stdio: ['ignore', output, output], windowsHide: true },
  );
  closeSync(output);
  let exited: number | null | undefined;
  child.once('exit', (c) => {
    exited = c;
  });
  child.unref();
  const end = Date.now() + 300_000;
  for (;;) {
    if (exited !== undefined)
      throw new Error(
        `The emulator exited with code ${exited}. See ${emulatorLog()}, or run "coresweep doctor" to check hardware acceleration.`,
      );
    if ((await adb(['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], 5000).catch(() => '')) === '1') break;
    if (Date.now() > end) throw new Error('The emulator did not finish booting within 5 minutes');
    await new Promise((r) => setTimeout(r, 1500));
  }
  for (const k of ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale'])
    await adb(['-s', serial, 'shell', 'settings', 'put', 'global', k, '0']).catch(() => '');
  return serial;
}

/** Writes the AVD files directly, so avdmanager and its Java setup are not needed. */
function writeAvd(api: string, tag: string, abi: string): void {
  const dir = join(avdHome(), `${AVD}.avd`);
  mkdirSync(dir, { recursive: true });
  const level = Number(/android-(\d+)/.exec(api)?.[1] ?? 0);
  writeFileSync(join(avdHome(), `${AVD}.ini`), `avd.ini.encoding=UTF-8\npath=${dir}\npath.rel=avd/${AVD}.avd\ntarget=${api}\n`);
  const cfg: Record<string, string> = {
    AvdId: AVD,
    'avd.ini.displayname': 'CoreSweep',
    'avd.ini.encoding': 'UTF-8',
    'PlayStore.enabled': 'false',
    'abi.type': abi,
    'hw.cpu.arch': abi === 'arm64-v8a' ? 'arm64' : abi,
    'hw.cpu.ncore': '2',
    'hw.ramSize': level >= 37 ? '4096' : '2048',
    'vm.heapSize': '256',
    'disk.dataPartition.size': '4G',
    'hw.lcd.width': '1080',
    'hw.lcd.height': '2220',
    'hw.lcd.density': '440',
    'hw.keyboard': 'yes',
    'hw.mainKeys': 'no',
    'hw.gpu.enabled': 'yes',
    'hw.gpu.mode': 'swiftshader_indirect',
    'hw.audioInput': 'no',
    'hw.audioOutput': 'no',
    'hw.camera.back': 'none',
    'hw.camera.front': 'none',
    'image.sysdir.1': `system-images/${api}/${tag}/${abi}/`,
    'tag.id': tag,
    target: api,
    'hw.sdCard': 'no',
    'fastboot.forceColdBoot': 'yes',
  };
  writeFileSync(
    join(dir, 'config.ini'),
    `${Object.entries(cfg)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n')}\n`,
  );
}

/** Returns whether the emulator is gone. A frozen one ignores the request. */
export async function stopEmulator(serial = 'emulator-5580'): Promise<boolean> {
  await adb(['-s', serial, 'emu', 'kill']).catch(() => '');
  for (let i = 0; i < 20; i += 1) {
    const listed = await adb(['devices']).catch(() => '');
    if (!listed.includes(serial)) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}
