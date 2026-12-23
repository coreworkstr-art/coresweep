import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { CONFIG_FILE, inside } from './config.js';
import { type Manifest, type Verification, verifyTree } from './core/integrity.js';
import { BROWSERS, type Config, type Report, reportSchema } from './core/schema.js';
import { reportToPlaywright, scenarioToPlaywright } from './export.js';
import { androidSdk, emulators, javaHome, systemImages, toolsDir } from './mobile/tools.js';
import { loadScenarios } from './run.js';
import { VERSION } from './version.js';
import { launch } from './web/session.js';

const run = promisify(execFile);
export const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));

export function readReport(path: string): Report {
  return reportSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

export function latestDir(config: Config): string {
  const f = join(config.output, 'latest.json');
  if (!existsSync(f)) throw new Error('There is no finished run yet. Start with: coresweep run');
  const { dir } = z.object({ dir: z.string() }).parse(JSON.parse(readFileSync(f, 'utf8')));
  return inside(config.output, dir, 'latest run');
}

export function exportTests(cwd: string, config: Config, report?: Report): string[] {
  const out = inside(cwd, join('tests', 'coresweep'), 'tests');
  const files: string[] = [];
  const write = (name: string, text: string) => {
    mkdirSync(out, { recursive: true });
    const f = join(out, name);
    writeFileSync(f, text);
    files.push(f);
  };
  for (const { scenario, file } of loadScenarios(config.scenarios)) {
    write(
      `${file
        .split(/[\\/]/)
        .pop()
        ?.replace(/\.ya?ml$/, '')}.spec.ts`,
      scenarioToPlaywright(scenario),
    );
  }
  if (report?.platform === 'web') write('smoke.spec.ts', reportToPlaywright(report));
  return files;
}

// ---------------------------------------------------------------- init

export const EDITORS = ['claude', 'cursor', 'vscode', 'codex', 'gemini', 'windsurf', 'zed', 'jetbrains'] as const;
export type Editor = (typeof EDITORS)[number];

// The exact version is pinned: a new release never runs without a visible edit.
const command = { command: 'npx', args: ['-y', `coresweep@${VERSION}`, 'mcp'] };

/** Adds the server to a JSON settings file and keeps everything else in it. */
function mergeJson(file: string, key: string, entry: object): string {
  let current: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      current = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch {
      return `${file} contains comments or invalid JSON. Add this by hand under "${key}": ${JSON.stringify({ coresweep: entry })}`;
    }
  }
  const servers = (current[key] ?? {}) as Record<string, unknown>;
  if (servers.coresweep) return `${file} already lists CoreSweep`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ ...current, [key]: { ...servers, coresweep: entry } }, null, 2)}\n`);
  return `Updated ${file}`;
}

export function connectEditor(cwd: string, editor: Editor): string {
  const json = JSON.stringify({ mcpServers: { coresweep: command } });
  switch (editor) {
    case 'claude':
      return mergeJson(join(cwd, '.mcp.json'), 'mcpServers', command);
    case 'cursor':
      return mergeJson(join(cwd, '.cursor', 'mcp.json'), 'mcpServers', command);
    case 'vscode':
      return mergeJson(join(cwd, '.vscode', 'mcp.json'), 'servers', { type: 'stdio', ...command });
    case 'gemini':
      return mergeJson(join(cwd, '.gemini', 'settings.json'), 'mcpServers', command);
    case 'zed':
      return mergeJson(join(cwd, '.zed', 'settings.json'), 'context_servers', command);
    case 'codex':
      return `Codex: run  codex mcp add coresweep -- npx -y coresweep@${VERSION} mcp`;
    case 'windsurf':
      return `Windsurf: add this to ~/.codeium/windsurf/mcp_config.json  ${json}`;
    case 'jetbrains':
      return `JetBrains: Settings > Tools > AI Assistant > Model Context Protocol > Add, then paste  ${json}`;
  }
}

const EXAMPLE = `name: Home page works
description: Replace this with what your users actually do.
steps:
  - goto: /
  - expect: { noErrors: true }
  - expect: { accessible: true }
`;

export function initProject(cwd: string, url: string | undefined, editors: Editor[]): string[] {
  const done: string[] = [];
  const cfg = join(cwd, CONFIG_FILE);
  if (existsSync(cfg)) done.push(`${CONFIG_FILE} exists, left unchanged`);
  else {
    writeFileSync(
      cfg,
      `${JSON.stringify({ $schema: './node_modules/coresweep/schemas/config.schema.json', url: url ?? 'http://localhost:3000', policy: { mode: 'safe', allow: [] } }, null, 2)}\n`,
    );
    done.push(`Created ${CONFIG_FILE}`);
  }
  const example = join(cwd, 'coresweep', 'scenarios', 'home.yaml');
  if (!existsSync(dirname(example))) {
    mkdirSync(dirname(example), { recursive: true });
    writeFileSync(example, EXAMPLE);
    done.push('Created coresweep/scenarios/home.yaml');
  }
  const ignore = join(cwd, '.gitignore');
  const text = existsSync(ignore) ? readFileSync(ignore, 'utf8') : '';
  if (!/^\.coresweep\/?$/m.test(text)) {
    writeFileSync(ignore, `${text}${text && !text.endsWith('\n') ? '\n' : ''}.coresweep/\n`);
    done.push('Added .coresweep/ to .gitignore');
  }
  return [...done, ...editors.map((e) => connectEditor(cwd, e))];
}

// -------------------------------------------------------------- doctor

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
  needed: 'always' | 'web' | 'android' | 'ios' | 'sandbox';
}

export async function doctor(): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (needed: Check['needed'], name: string, ok: boolean, detail: string) => checks.push({ needed, name, ok, detail });
  const major = Number(process.versions.node.split('.')[0]);
  add('always', 'Node.js', major >= 24, `${process.versions.node}${major >= 24 ? '' : ', version 24 or newer is required'}`);
  for (const b of BROWSERS) {
    // Launching is the only proof: an installed browser may still be blocked.
    const error = await launch({ browser: b }).then(
      (x) => x.close().then(() => ''),
      (e: Error) => e.message.split('\n')[0] ?? 'failed',
    );
    add('web', b, !error, error || 'starts');
  }
  const docker = await run('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 15_000, windowsHide: true }).then(
    (r) => r.stdout.trim(),
    () => '',
  );
  add('sandbox', 'Container engine', Boolean(docker), docker ? `Docker ${docker}` : 'not running; runs use the local browser instead');
  const sdk = androidSdk();
  add('android', 'Android SDK', Boolean(sdk), sdk ?? 'install Android Studio or set ANDROID_HOME');
  add('android', 'Java', Boolean(javaHome()), javaHome() ?? 'set JAVA_HOME or install Android Studio');
  if (sdk) {
    const images = systemImages();
    add('android', 'System image', images.length > 0, images.join(', ') || 'add one in the SDK Manager');
    const accel = await run(join(sdk, 'emulator', process.platform === 'win32' ? 'emulator-check.exe' : 'emulator-check'), ['accel'], {
      timeout: 15_000,
      windowsHide: true,
    }).then(
      (r) => r.stdout,
      (e: { stdout?: string }) => e.stdout ?? '',
    );
    const line = accel
      .split('\n')
      .map((l) => l.trim())
      .find((l) => /install|usable|not|KVM|WHPX|HVF|Hypervisor/i.test(l));
    add(
      'android',
      'Hardware acceleration',
      /usable|installed and/i.test(accel) && !/not usable|is not installed/i.test(accel),
      line ?? 'could not be determined',
    );
    const live = await emulators().catch(() => []);
    add('android', 'Running emulator', live.length > 0, live.join(', ') || 'run: coresweep device start');
  }
  const appium = existsSync(join(toolsDir(), 'node_modules', 'appium'));
  add('android', 'Appium', appium, appium ? toolsDir() : 'run: coresweep setup android');
  if (process.platform === 'darwin') {
    const sims = await run('xcrun', ['simctl', 'list', 'devices', 'available'], { timeout: 20_000 }).then(
      (r) => (r.stdout.match(/iPhone/g) ?? []).length,
      () => 0,
    );
    add('ios', 'iOS simulators', sims > 0, sims ? `${sims} available` : 'install Xcode and a simulator runtime');
  }
  return checks;
}

// -------------------------------------------------------------- verify

export async function verifyInstall(root = PACKAGE_ROOT): Promise<Verification> {
  const file = join(root, 'integrity.json');
  if (!existsSync(file)) throw new Error('integrity.json is missing. This copy was not built by the release workflow.');
  const { toolsHash } = await import('./mcp.js');
  return verifyTree(resolve(root), JSON.parse(readFileSync(file, 'utf8')) as Manifest, toolsHash());
}
