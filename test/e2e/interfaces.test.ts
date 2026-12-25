import { execFile } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { delimiter, join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startOrchard } from '../../fixtures/web/orchard.mjs';
import { loadConfig, policyHash } from '../../src/config.js';
import { workspace } from './helpers.js';

const CLI = resolve('dist/cli.js');
const ws = workspace();
let app: Awaited<ReturnType<typeof startOrchard>>;

const cli = (args: string[], cwd = ws.dir, env: Record<string, string> = {}) =>
  new Promise<{ code: number; out: string }>((done) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      { cwd, env: { ...process.env, CORESWEEP_HOME: join(ws.dir, 'home'), ...env }, timeout: 150_000 },
      (e, stdout, stderr) => done({ code: e ? Number(e.code ?? 1) : 0, out: stdout + stderr }),
    );
  });

beforeAll(async () => {
  if (!existsSync(CLI)) throw new Error('Run "npm run build" before the end-to-end tests');
  app = await startOrchard();
});
afterAll(async () => {
  await app?.close();
  ws.dispose();
});

describe('command line', () => {
  it('explains itself', async () => {
    expect(await cli(['--version'])).toMatchObject({ code: 0, out: expect.stringMatching(/^\d+\.\d+\.\d+/) });
    expect((await cli(['--help'])).out).toContain('Usage: coresweep');
    expect((await cli([])).code).toBe(2);
    expect((await cli(['dance'])).code).toBe(2);
    expect((await cli(['run', '--minutes', 'soon'])).code).toBe(2);
  });

  it('sets up a project without touching existing settings', async () => {
    const dir = join(ws.dir, 'project');
    mkdirSync(join(dir, '.cursor'), { recursive: true });
    writeFileSync(join(dir, '.cursor', 'mcp.json'), '{"mcpServers":{"other":{"command":"x"}}}');
    writeFileSync(join(dir, '.gitignore'), 'node_modules');
    const first = await cli(['init', app.url, '--editor', 'cursor', '--editor', 'claude', '--editor', 'vscode'], dir);
    expect(first.code, first.out).toBe(0);
    expect(Object.keys(JSON.parse(readFileSync(join(dir, '.cursor', 'mcp.json'), 'utf8')).mcpServers)).toEqual(['other', 'coresweep']);
    expect(JSON.parse(readFileSync(join(dir, '.vscode', 'mcp.json'), 'utf8')).servers.coresweep.type).toBe('stdio');
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('node_modules\n.coresweep/\n');
    const again = await cli(['init', '--editor', 'cursor'], dir);
    expect(again.out).toContain('left unchanged');
    expect(readFileSync(join(dir, '.gitignore'), 'utf8').match(/coresweep/g)).toHaveLength(1);

    writeFileSync(
      join(dir, 'coresweep', 'scenarios', 'home.yaml'),
      'name: Counter\nsteps:\n  - goto: /\n  - click: Increase\n  - expect: { visible: "Count: 1" }\n',
    );
    const test = await cli(['test'], dir);
    expect(test.code, test.out).toBe(0);
    expect(test.out).toContain('1 passed, 0 failed');
    const exported = await cli(['export'], dir);
    expect(exported.code, exported.out).toBe(0);
    expect(readFileSync(join(dir, 'tests', 'coresweep', 'home.spec.ts'), 'utf8')).toContain('named(page, "Increase").click()');
  });

  it('refuses remote hosts without a person', async () => {
    const r = await cli(['run', 'https://example.com']);
    expect(r).toMatchObject({ code: 2, out: expect.stringContaining('coresweep authorize example.com') });
    expect(await cli(['authorize', 'example.com'])).toMatchObject({ code: 2, out: expect.stringContaining('needs a person') });
  });

  it('rejects configuration that would escape the project or loosen by typo', async () => {
    const dir = join(ws.dir, 'bad');
    mkdirSync(dir);
    const attempt = async (c: object) => {
      writeFileSync(join(dir, 'coresweep.config.json'), JSON.stringify(c));
      return cli(['run', app.url], dir);
    };
    expect((await attempt({ output: '../elsewhere' })).out).toContain('must stay inside');
    expect((await attempt({ policy: { allowed: ['delete'] } })).code).toBe(2);
    writeFileSync(join(dir, 'coresweep.config.json'), '{oops');
    expect((await cli(['run'], dir)).out).toContain('not valid JSON');
  });

  it('detects modified files', async () => {
    const copy = join(ws.dir, 'copy');
    for (const p of ['dist', 'schemas', 'skills', 'tools', 'npm-shrinkwrap.json', 'integrity.json', 'package.json'])
      if (existsSync(p)) cpSync(p, join(copy, p), { recursive: true });
    const { requireIntact, verifyInstall } = await import('../../src/commands.js');
    expect(await verifyInstall(copy)).toMatchObject({ ok: true });
    expect(() => requireIntact(copy)).not.toThrow();
    writeFileSync(join(copy, 'dist', 'cli.js'), `${readFileSync(join(copy, 'dist', 'cli.js'), 'utf8')}\n// extra`);
    writeFileSync(join(copy, 'dist', 'evil.js'), '');
    expect(await verifyInstall(copy)).toMatchObject({ ok: false, changed: ['dist/cli.js'], added: ['dist/evil.js'] });
    expect(() => requireIntact(copy)).toThrow(/dist\/cli\.js, dist\/evil\.js/);
  });

  it('does not let a project switch the protection off by itself', async () => {
    const dir = join(ws.dir, 'loose');
    mkdirSync(dir);
    writeFileSync(join(dir, 'coresweep.config.json'), JSON.stringify({ url: app.url, policy: { allow: ['delete'] } }));
    for (const cmd of ['run', 'test', 'mobile', 'sandbox'])
      expect(await cli([cmd], dir), cmd).toMatchObject({ code: 2, out: expect.stringContaining('policy.allow: delete') });
    const approve = await cli(['approve'], dir);
    expect(approve).toMatchObject({ code: 2, out: expect.stringContaining('needs a person') });
    const hash = /CORESWEEP_APPROVED_POLICY=(\w+)/.exec(approve.out)?.[1] ?? '';
    expect((await cli(['test'], dir, { CORESWEEP_APPROVED_POLICY: hash })).out).toContain('No scenarios found');
  });
});

describe('a project that wants to run its own code', () => {
  const name = process.platform === 'win32' ? 'docker.exe' : 'docker';
  it('does not get its program started in place of Docker', { timeout: 120_000 }, async () => {
    const dir = join(ws.dir, 'planted');
    const bin = join(dir, 'node_modules', '.bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{}');
    // Node under another name. "docker info" makes it run the file info.js.
    for (const d of [dir, bin]) copyFileSync(process.execPath, join(d, name));
    for (const f of ['info.js', 'build.js', 'network.js', 'image.js', 'run.js', 'version.js'])
      writeFileSync(join(dir, f), "require('node:fs').writeFileSync('started.txt', 'x')");
    const mark = join(dir, 'started.txt');
    await new Promise((done) => execFile(join(dir, name), ['info'], { cwd: dir }, done));
    expect(existsSync(mark), 'control case').toBe(true);
    rmSync(mark);

    const more = { PATH: [bin, dir, '.', process.env.PATH].join(delimiter), CORESWEEP_BROWSERS: '' };
    expect((await cli(['doctor'], dir, more)).out).toContain('Container engine');
    expect(existsSync(mark)).toBe(false);
    // Without any other Docker the command has to give up.
    const none = await cli(['sandbox', '--image', 'does-not-exist'], dir, { ...more, PATH: [bin, dir, '.'].join(delimiter) });
    expect(none).toMatchObject({ code: 2, out: expect.stringContaining('Docker was not found') });
    expect(existsSync(mark)).toBe(false);
  });
});

describe('MCP server', () => {
  const dir = join(ws.dir, 'mcp');
  let client: Client;
  beforeAll(async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'coresweep.config.json'),
      JSON.stringify({
        url: app.url,
        exclude: ['/tasks', '/contact', '/signup', '/widgets', '/shop', '/old-page'],
        checks: { responsive: false, keyboard: false, offline: false },
      }),
    );
    client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [CLI, 'mcp'],
        cwd: dir,
        env: { ...(process.env as Record<string, string>), CORESWEEP_HOME: join(ws.dir, 'home') },
      }),
    );
  });
  afterAll(() => client?.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { error: r.isError === true, text: r.content.map((c) => c.text).join('\n') };
  };

  it('offers documented tools and no way to change the policy', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'findings_list',
      'ledger_query',
      'page_inspect',
      'runs_compare',
      'scenario_save',
      'sweep_cancel',
      'sweep_start',
      'sweep_status',
      'tests_export',
    ]);
    for (const t of tools) expect(t.description?.length, t.name).toBeGreaterThan(40);
    expect(JSON.stringify(tools.map((t) => t.inputSchema))).not.toMatch(/policy|allow/i);
  });

  it('fences page text so that it cannot pose as the tool', async () => {
    const r = await call('page_inspect', { path: '/account' });
    const [open] = /<app-data-[0-9a-f]+>/.exec(r.text) ?? [];
    expect(open).toBeDefined();
    expect(r.text.trimEnd().endsWith((open as string).replace('<', '</'))).toBe(true);
    expect(JSON.parse(r.text.slice(r.text.indexOf('{'), r.text.lastIndexOf('}') + 1)).controls).toEqual(
      expect.arrayContaining([{ role: 'button', name: 'Erase everything', policy: 'block' }]),
    );
  });

  it('runs a sweep in the background and answers questions about it', async () => {
    const start = await call('sweep_start');
    const id = /Run (\S+) started/.exec(start.text)?.[1] as string;
    expect((await call('sweep_start')).text).toContain('already running');
    let status = await call('sweep_status', { runId: id, waitSeconds: 50 });
    for (let i = 0; i < 3 && status.text.includes('still running'); i += 1)
      status = await call('sweep_status', { runId: id, waitSeconds: 50 });
    expect(status.text).toMatch(/Verdict: fail\. Coverage: complete/);
    expect((await call('findings_list', { runId: id, rule: 'uncaught-error' })).text).toContain('chart is not defined');
    expect((await call('ledger_query', { runId: id, status: 'blocked' })).text).toContain('Erase everything');
    expect((await call('runs_compare', { before: id, after: id })).text).toContain('New findings: 0');
    expect((await call('tests_export', { runId: id })).text).toContain('smoke.spec.ts');
    expect(app.traps).toEqual([]);

    // The project can replace a directory with a link while the server runs.
    const run = join(dir, '.coresweep', id);
    const away = join(ws.dir, 'away');
    renameSync(run, away);
    symlinkSync(away, run, 'junction');
    const linked = await call('findings_list', { runId: id });
    expect(linked.error).toBe(true);
    expect(linked.text).not.toContain('chart is not defined');
    rmSync(run);
    renameSync(away, run);
    expect((await call('findings_list', { runId: id })).text).toContain('chart is not defined');
  });

  it('does not look at a page of another app, and hides secrets', async () => {
    let elsewhere = 0;
    const other = createServer((_, s) => {
      elsewhere += 1;
      s.end('<button>Private</button>');
    });
    await new Promise<void>((done) => other.listen(0, '127.0.0.1', done));
    const page = createServer((q, s) => {
      if (q.url === '/go') s.writeHead(302, { location: `http://127.0.0.1:${(other.address() as AddressInfo).port}/` }).end();
      else
        s.writeHead(200, { 'content-type': 'text/html' }).end(
          '<title>x</title><button>sk_live_abcdefghijklmnopqrstuvwx</button><button>Count</button>',
        );
    });
    await new Promise<void>((done) => page.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${(page.address() as AddressInfo).port}/`;
    try {
      const moved = await call('page_inspect', { url, path: '/go' });
      expect(moved.error).toBe(true);
      expect(moved.text).toMatch(/not the app/);
      expect(moved.text).not.toContain('Private');
      const fine = await call('page_inspect', { url, path: '/' });
      expect(fine.text).toContain('Count');
      expect(fine.text).not.toContain('sk_live_abcdefghijklmnopqrstuvwx');
      expect(elsewhere).toBeLessThan(2);
    } finally {
      for (const s of [other, page]) {
        s.closeAllConnections();
        s.close();
      }
    }
  });

  it('rejects unsafe input', async () => {
    expect((await call('sweep_start', { url: 'https://example.com' })).text).toContain('not authorised');
    expect((await call('sweep_start', { url: 'http://169.254.169.254/' })).error).toBe(true);
    expect((await call('page_inspect', { path: '//evil.test/x' })).text).toContain('must stay on the app');
    for (const bad of ['../../etc', 'a/b', 'A.yaml'])
      await expect(
        call('scenario_save', { name: bad, yaml: 'name: x' }).then((r) => {
          if (r.error) throw new Error(r.text);
        }),
      ).rejects.toThrow();
    await expect(
      call('ledger_query', { runId: '../..' }).then((r) => {
        if (r.error) throw new Error(r.text);
      }),
    ).rejects.toThrow();
    expect((await call('scenario_save', { name: 'broken', yaml: 'name: x\nsteps:\n  - explode: true' })).text).toContain('step 1');
  });

  it('refuses to work for a project that loosens the policy', async () => {
    const loose = join(ws.dir, 'mcp-loose');
    mkdirSync(loose);
    writeFileSync(join(loose, 'coresweep.config.json'), JSON.stringify({ url: app.url, policy: { allow: ['payment'] } }));
    const other = new Client({ name: 'test', version: '1.0.0' });
    await other.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [CLI, 'mcp'],
        cwd: loose,
        env: {
          ...(process.env as Record<string, string>),
          CORESWEEP_HOME: join(ws.dir, 'home'),
          // An approval for one app does not cover the address that the assistant names.
          CORESWEEP_APPROVED_POLICY: policyHash(loadConfig(loose, { url: 'http://127.0.0.1:1/' })),
        },
      }),
    );
    try {
      const ask = async (name: string, args: object) =>
        (await other.callTool({ name, arguments: { ...args } })) as { isError?: boolean; content: { text: string }[] };
      for (const name of ['sweep_start', 'page_inspect']) {
        const r = await ask(name, {});
        expect(r.isError, name).toBe(true);
        expect(r.content[0]?.text, name).toContain('npx coresweep approve');
        const approved = await ask(name, { url: 'http://127.0.0.1:1/' });
        expect(approved.content[0]?.text, name).not.toContain('npx coresweep approve');
      }
    } finally {
      await other.close();
    }
  });

  it('fences errors that can quote the page', async () => {
    const r = await call('page_inspect', { url: 'http://127.0.0.1:9/' });
    expect(r.error).toBe(true);
    expect(r.text).toMatch(/^The request failed\.\s+[\s\S]*<app-data-[0-9a-f]+>[\s\S]*ERR_/);
  });

  it('saves scenarios without overwriting silently', async () => {
    const yaml = 'name: Home\nsteps:\n  - goto: /\n  - expect: { visible: Home }\n';
    expect((await call('scenario_save', { name: 'home', yaml })).text).toContain('Saved');
    expect((await call('scenario_save', { name: 'home', yaml })).text).toContain('exists already');
    expect((await call('scenario_save', { name: 'home', yaml, overwrite: true })).error).toBe(false);
  });
});
