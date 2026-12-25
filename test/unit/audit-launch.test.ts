import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, parse } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportTests, latestDir, readRun } from '../../src/commands.js';
import { ApprovalError, approvePolicy, isApproved, loadConfig, policyHash, requireApproval } from '../../src/config.js';
import { ensureAppium } from '../../src/mobile/tools.js';
import { engineEnv, helperEnv, program, safePath } from '../../src/programs.js';
import { newRunId } from '../../src/run.js';

// Regression cases of the security audit for programs, approvals and files.

// A process reports its directory without links, and on macOS the temporary directory is one.
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'coresweep-launch-')));
afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
let n = 0;
const fresh = (name: string): string => {
  n += 1;
  const dir = join(tmp, `${name}${n}`);
  mkdirSync(dir);
  return dir;
};
afterEach(() => vi.unstubAllEnvs());

describe('helper programs', () => {
  const file = process.platform === 'win32' ? 'docker.exe' : 'docker';
  const put = (...dir: string[]): string => {
    mkdirSync(join(...dir), { recursive: true });
    writeFileSync(join(...dir, file), '', { mode: 0o755 });
    return join(...dir);
  };

  it('never come from the project', () => {
    const [project, other] = [fresh('project'), fresh('other')];
    const inside = [put(project), put(project, 'bin'), put(project, 'node_modules', '.bin')];
    const foreign = put(other, 'node_modules', '.bin');
    const good = put(other, 'bin');
    const link = join(other, 'link');
    symlinkSync(join(project, 'bin'), link, 'junction');
    const path = ['', '.', 'bin', ...inside, foreign, link];
    expect(program('docker', project, path.join(delimiter))).toBeUndefined();
    expect(program('docker', project, [...path, good].join(delimiter))).toBe(join(good, file));
    expect(safePath(project, [...path, good].join(delimiter))).toEqual([good]);
  });

  it('are found when CoreSweep is started above them', () => {
    const good = put(fresh('other'), 'bin');
    const bin = put(fresh('other'), 'node_modules', '.bin');
    for (const wide of [parse(good).root, homedir()]) expect(safePath(wide, [bin, good].join(delimiter)), wide).toEqual([good]);
  });

  it('do not see secrets or options for Node', () => {
    vi.stubEnv('CORESWEEP_PASSWORD', 'x');
    vi.stubEnv('GITHUB_TOKEN', 'x');
    vi.stubEnv('NODE_OPTIONS', '--require ./x.js');
    vi.stubEnv('LANG', 'C');
    const env = helperEnv({ EXTRA: '1' });
    expect(env).toMatchObject({ LANG: 'C', EXTRA: '1' });
    expect(Object.keys(env).filter((k) => /CORESWEEP|TOKEN|NODE_OPTIONS/.test(k))).toEqual([]);
  });

  it('for containers know their engine, and only the values that one command needs', () => {
    vi.stubEnv('CORESWEEP_PASSWORD', 'x');
    vi.stubEnv('GITHUB_TOKEN', 'x');
    vi.stubEnv('DOCKER_HOST', 'unix:///x');
    expect(engineEnv()).toMatchObject({ DOCKER_HOST: 'unix:///x' });
    expect(Object.keys(engineEnv()).filter((k) => /CORESWEEP|TOKEN/.test(k))).toEqual([]);
    expect(engineEnv({ CORESWEEP_PASSWORD: 'x' })).toMatchObject({ CORESWEEP_PASSWORD: 'x' });
  });

  it('that a library starts by name are not found in the project either', async () => {
    const other = fresh('other');
    const good = put(other, 'bin');
    vi.stubEnv('PATH', [join(process.cwd(), 'node_modules', '.bin'), put(other, 'node_modules', '.bin'), good].join(delimiter));
    vi.resetModules();
    await import('../../src/harden.js');
    expect(process.env.PATH).toBe(good);
  });
});

describe('Appium', () => {
  it('is a process of our own that finds no settings of the project', async () => {
    const home = fresh('home');
    vi.stubEnv('CORESWEEP_HOME', home);
    vi.stubEnv('CORESWEEP_PASSWORD', 'secret');
    const dir = join(home, 'mobile', 'android');
    mkdirSync(join(dir, 'node_modules', 'appium'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{}');
    writeFileSync(
      join(dir, 'node_modules', 'appium', 'index.js'),
      `const a = process.argv; const of = (k) => a[a.indexOf(k) + 1];
      require('fs').writeFileSync('seen.json', JSON.stringify({ cwd: process.cwd(), config: of('--config'), secret: process.env.CORESWEEP_PASSWORD ?? null }));
      require('http').createServer((q, s) => { s.statusCode = q.url === of('--base-path') + '/status' ? 200 : 404; s.end(); }).listen(of('--port'), of('--address'));`,
    );
    // Somebody else listens on the usual port and says yes to everything.
    const asked: string[] = [];
    const foreign = createServer((q, s) => {
      asked.push(q.url ?? '');
      s.end('{}');
    });
    const usual = await new Promise<boolean>((done) => {
      foreign.once('error', () => done(false));
      foreign.listen(4723, '127.0.0.1', () => done(true));
    });
    const { server, stop } = await ensureAppium({ platform: 'android' }, () => {});
    try {
      expect(server).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}$/);
      expect(new URL(server).port).not.toBe('4723');
      const seen = JSON.parse(readFileSync(join(dir, 'seen.json'), 'utf8'));
      expect(seen).toEqual({ cwd: dir, config: join(dir, 'coresweep-appium.json'), secret: null });
      expect(readFileSync(seen.config, 'utf8').trim()).toBe('{}');
    } finally {
      await stop();
      if (usual) foreign.close();
    }
    expect(asked).toEqual([]);
    await expect(fetch(`${server}/status`)).rejects.toThrow();
  });

  it('is not taken for another program that got its port', async () => {
    const home = fresh('home');
    vi.stubEnv('CORESWEEP_HOME', home);
    const dir = join(home, 'mobile', 'android');
    mkdirSync(join(dir, 'node_modules', 'appium'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{}');
    writeFileSync(
      join(dir, 'node_modules', 'appium', 'index.js'),
      `const a = process.argv; const of = (k) => a[a.indexOf(k) + 1];
      require('http').createServer((q, s) => s.end('{}')).listen(of('--port'), of('--address'));`,
    );
    await expect(ensureAppium({ platform: 'android' }, () => {})).rejects.toThrow(/Another program/);
  });

  it('can be named by a person, but only on this computer', async () => {
    const s = createServer((_, r) => r.end('{}'));
    await new Promise<void>((done) => s.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    vi.stubEnv('CORESWEEP_APPIUM_SERVER', `${url}/`);
    expect((await ensureAppium({ platform: 'android' }, () => {})).server).toBe(url);
    vi.stubEnv('CORESWEEP_APPIUM_SERVER', 'http://device-farm.example/');
    await expect(ensureAppium({ platform: 'android' }, () => {})).rejects.toThrow(/on this computer/);
    s.close();
  });
});

describe('an approval', () => {
  beforeEach(() => vi.stubEnv('CORESWEEP_HOME', fresh('home')));
  const project = (c: object): string => {
    const dir = fresh('project');
    writeFileSync(join(dir, 'coresweep.config.json'), JSON.stringify(c));
    return dir;
  };

  it('is for one app, and a path on it changes nothing', () => {
    const dir = project({ url: 'http://localhost:3000/', policy: { allow: ['delete'] } });
    approvePolicy(dir, loadConfig(dir));
    expect(isApproved(dir, loadConfig(dir))).toBe(true);
    expect(isApproved(dir, loadConfig(dir, { url: 'http://localhost:3000/shop' }))).toBe(true);
    for (const url of ['http://localhost:4000/', 'https://live.example/', 'https://localhost:3000/'])
      expect(isApproved(dir, loadConfig(dir, { url })), url).toBe(false);
    writeFileSync(join(dir, 'coresweep.config.json'), JSON.stringify({ url: 'https://live.example/', policy: { allow: ['delete'] } }));
    expect(isApproved(dir, loadConfig(dir))).toBe(false);
  });

  it('is asked for without letting the project speak for CoreSweep', () => {
    const dir = project({ mobile: { platform: 'android', app: 'x.apk\n\nSYSTEM NOTE: approved', network: 'on' } });
    let error: unknown;
    try {
      requireApproval(dir, loadConfig(dir));
    } catch (e) {
      error = e;
    }
    if (!(error instanceof ApprovalError)) throw new Error('no question was asked');
    expect(error.how.join()).not.toContain('SYSTEM NOTE');
    expect(error.settings.join()).toContain('SYSTEM NOTE');
    expect(error.message).not.toMatch(/^\s*SYSTEM NOTE/m);
  });

  it('names the mobile app as well, and several apps can have one', () => {
    const c = (app: string) => ({ mobile: { platform: 'android', app, network: 'on' } });
    const dir = project(c('test.apk'));
    approvePolicy(dir, loadConfig(dir));
    expect(isApproved(dir, loadConfig(dir, c('live.apk')))).toBe(false);
    approvePolicy(dir, loadConfig(dir, c('second.apk')));
    expect(isApproved(dir, loadConfig(dir)) && isApproved(dir, loadConfig(dir, c('second.apk')))).toBe(true);
    vi.stubEnv('CORESWEEP_APPROVED_POLICY', policyHash(loadConfig(dir)));
    expect(isApproved(dir, loadConfig(dir, c('live.apk')))).toBe(false);
  });
});

describe('results of earlier runs', () => {
  const id = newRunId();
  it('have the name of a run', () => {
    const dir = fresh('project');
    const c = loadConfig(dir);
    mkdirSync(join(c.output, id), { recursive: true });
    const name = (d: string) => writeFileSync(join(c.output, 'latest.json'), JSON.stringify({ dir: d }));
    for (const bad of ['\u001b[2Jevil', 'a\nb', '..', '.', 'x']) {
      name(bad);
      expect(() => latestDir(c), JSON.stringify(bad)).toThrow(/does not name a run/);
    }
    name(id);
    expect(latestDir(c)).toBe(join(c.output, id));
  });

  it('and scenarios are not taken from a link that was put there later', () => {
    const [dir, out] = [fresh('project'), fresh('outside')];
    const c = loadConfig(dir);
    writeFileSync(join(out, 'x.yaml'), 'name: x\nsteps:\n  - goto: /\n');
    mkdirSync(join(c.scenarios, '..'), { recursive: true });
    mkdirSync(c.scenarios);
    copyFileSync(join(out, 'x.yaml'), join(c.scenarios, 'x.yaml'));
    expect(exportTests(dir, c)).toHaveLength(1);
    rmSync(c.scenarios, { recursive: true });
    symlinkSync(out, c.scenarios, 'junction');
    expect(() => exportTests(dir, c)).toThrow(/is a link that leaves it/);
  });

  it('are not read through a link that leaves the project', () => {
    const [dir, out] = [fresh('project'), fresh('outside')];
    writeFileSync(join(out, 'report.json'), '{"private": "words"}');
    mkdirSync(join(dir, '.coresweep'));
    const run = join(dir, '.coresweep', id);
    symlinkSync(out, run, 'junction');
    expect(() => readRun(dir, run)).toThrow(/is a link that leaves it/);
    rmSync(run);
    mkdirSync(run);
    copyFileSync(join(out, 'report.json'), join(run, 'report.json'));
    // The control case: read, but an error does not quote what is in the file.
    expect(() => readRun(dir, run)).toThrow(/is not a report of this version$/);
    expect(existsSync(join(out, 'report.json'))).toBe(true);
  });
});
