import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { CONFIG_FILE, inside } from './config.js';
import { type Manifest, type Verification, verifyTree } from './core/integrity.js';
import { BROWSERS, type Config, type Report, reportSchema } from './core/schema.js';
import { reportToPlaywright, scenarioToPlaywright } from './export.js';
import { writeInside } from './files.js';
import { androidSdk, emulators, javaHome, systemImages, toolsDir } from './mobile/tools.js';
import { engineEnv, helperEnv, program, startIn } from './programs.js';
import { loadScenarios, RUN_ID } from './run.js';
import { VERSION } from './version.js';
import { lacksSandbox, launch } from './web/session.js';

const run = promisify(execFile);
export const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));

export function readReport(path: string): Report {
  const text = readFileSync(path, 'utf8');
  try {
    return reportSchema.parse(JSON.parse(text));
  } catch {
    // The parser quotes the file, which need not be a report at all.
    throw new Error(`${path} is not a report of this version`);
  }
}

/** The report of a run below `root`. Neither the directory nor the file may be a link that leaves it. */
export const readRun = (root: string, dir: string): Report => readReport(inside(root, join(dir, 'report.json'), 'A report'));

export function latestDir(config: Config): string {
  const f = inside(config.output, 'latest.json', 'latest.json');
  if (!existsSync(f)) throw new Error('There is no finished run yet. Start with: coresweep run');
  let dir: string;
  try {
    ({ dir } = z.object({ dir: z.string().regex(RUN_ID) }).parse(JSON.parse(readFileSync(f, 'utf8'))));
  } catch {
    throw new Error(`${f} does not name a run. Delete it and run again.`);
  }
  return inside(config.output, dir, 'latest run');
}

export function exportTests(cwd: string, config: Config, report?: Report): string[] {
  const files: string[] = [];
  const write = (name: string, text: string) => {
    files.push(writeInside(cwd, join('tests', 'coresweep', name), text, 'tests'));
  };
  // The project can put a link in its place while the MCP server runs.
  inside(cwd, config.scenarios, 'scenarios');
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

/** CoreSweep is not on npm. Whoever takes the name there is somebody else. */
export const PACKAGE = `https://github.com/coreworkstr-art/coresweep/releases/download/v${VERSION}/coresweep-${VERSION}.tgz`;
// The exact version is pinned: a new release never runs without a visible edit.
// npm 12 and later only load a package from an address when told so.
const command = { command: 'npx', args: ['-y', '--allow-remote=all', PACKAGE, 'mcp'] };

/** Adds the server to a JSON settings file and keeps everything else in it. */
function mergeJson(cwd: string, name: string, key: string, entry: object): string {
  const file = inside(cwd, name, name);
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
  writeInside(cwd, name, `${JSON.stringify({ ...current, [key]: { ...servers, coresweep: entry } }, null, 2)}\n`, name);
  return `Updated ${file}`;
}

export function connectEditor(cwd: string, editor: Editor): string {
  const json = JSON.stringify({ mcpServers: { coresweep: command } });
  switch (editor) {
    case 'claude':
      return mergeJson(cwd, '.mcp.json', 'mcpServers', command);
    case 'cursor':
      return mergeJson(cwd, join('.cursor', 'mcp.json'), 'mcpServers', command);
    case 'vscode':
      return mergeJson(cwd, join('.vscode', 'mcp.json'), 'servers', { type: 'stdio', ...command });
    case 'gemini':
      return mergeJson(cwd, join('.gemini', 'settings.json'), 'mcpServers', command);
    case 'zed':
      return mergeJson(cwd, join('.zed', 'settings.json'), 'context_servers', command);
    case 'codex':
      return `Codex: run  codex mcp add coresweep -- npx -y --allow-remote=all ${PACKAGE} mcp`;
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
    writeInside(
      cwd,
      CONFIG_FILE,
      `${JSON.stringify({ $schema: './node_modules/coresweep/schemas/config.schema.json', url: url ?? 'http://localhost:3000', policy: { mode: 'safe', allow: [] } }, null, 2)}\n`,
      CONFIG_FILE,
    );
    done.push(`Created ${CONFIG_FILE}`);
  }
  const example = join(cwd, 'coresweep', 'scenarios', 'home.yaml');
  if (!existsSync(dirname(example))) {
    writeInside(cwd, example, EXAMPLE, 'The example scenario');
    done.push('Created coresweep/scenarios/home.yaml');
  }
  const ignore = inside(cwd, '.gitignore', '.gitignore');
  const text = existsSync(ignore) ? readFileSync(ignore, 'utf8') : '';
  if (!/^\.coresweep\/?$/m.test(text)) {
    writeInside(cwd, ignore, `${text}${text && !text.endsWith('\n') ? '\n' : ''}.coresweep/\n`, '.gitignore');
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
    await launch({ browser: b }).then(
      async (x) => {
        await x.close();
        add('web', b, true, lacksSandbox(x) ? 'starts, but this system does not allow its sandbox' : 'starts');
      },
      (e: Error) => add('web', b, false, e.message.split('\n')[0] ?? 'failed'),
    );
  }
  const engine = program('docker');
  const docker = engine
    ? await run(engine, ['info', '--format', '{{.ServerVersion}}'], {
        cwd: startIn(engine),
        env: engineEnv(),
        timeout: 15_000,
        windowsHide: true,
      }).then(
        (r) => r.stdout.trim(),
        () => '',
      )
    : '';
  add('sandbox', 'Container engine', Boolean(docker), docker ? `Docker ${docker}` : 'not running; runs use the local browser instead');
  const sdk = androidSdk();
  add('android', 'Android SDK', Boolean(sdk), sdk ?? 'install Android Studio or set ANDROID_HOME');
  add('android', 'Java', Boolean(javaHome()), javaHome() ?? 'set JAVA_HOME or install Android Studio');
  if (sdk) {
    const images = systemImages();
    add('android', 'System image', images.length > 0, images.join(', ') || 'add one in the SDK Manager');
    const accel = await run(join(sdk, 'emulator', process.platform === 'win32' ? 'emulator-check.exe' : 'emulator-check'), ['accel'], {
      cwd: join(sdk, 'emulator'),
      env: helperEnv(),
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
  const appium = (p: 'android' | 'ios') => {
    const found = existsSync(join(toolsDir(p), 'node_modules', 'appium'));
    add(p, 'Appium', found, found ? toolsDir(p) : `run: coresweep setup ${p}`);
  };
  appium('android');
  if (process.platform === 'darwin') {
    appium('ios');
    const sims = await run('/usr/bin/xcrun', ['simctl', 'list', 'devices', 'available'], {
      cwd: '/',
      env: helperEnv(),
      timeout: 20_000,
    }).then(
      (r) => (r.stdout.match(/iPhone/g) ?? []).length,
      () => 0,
    );
    add('ios', 'iOS simulators', sims > 0, sims ? `${sims} available` : 'install Xcode and a simulator runtime');
  }
  return checks;
}

// -------------------------------------------------------------- verify

function readManifest(root: string): Manifest {
  const file = join(root, 'integrity.json');
  if (!existsSync(file)) throw new Error('integrity.json is missing. This copy was not built by the release workflow.');
  return JSON.parse(readFileSync(file, 'utf8')) as Manifest;
}

export async function verifyInstall(root = PACKAGE_ROOT): Promise<Verification> {
  const manifest = readManifest(root);
  const { toolsHash } = await import('./mcp.js');
  return verifyTree(resolve(root), manifest, toolsHash());
}

/**
 * Runs before every command that operates an app. The tool definitions are
 * part of the compared files, so loading them is not necessary here.
 */
export function requireIntact(root = PACKAGE_ROOT): void {
  const manifest = readManifest(root);
  const r = verifyTree(resolve(root), manifest, manifest.tools);
  if (r.ok) return;
  const files = [...r.changed, ...r.missing, ...r.added];
  throw new Error(
    `The installed files of CoreSweep differ from its manifest (${files.slice(0, 5).join(', ')}${files.length > 5 ? ', ...' : ''}). Install it again. "coresweep verify" lists every difference.`,
  );
}
