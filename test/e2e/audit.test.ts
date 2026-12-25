import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { Browser } from 'playwright';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Ledger } from '../../src/core/ledger.js';
import { BROWSERS, type Config, type Report } from '../../src/core/schema.js';
import { type RunOptions, runWeb } from '../../src/run.js';
import { parseScenario } from '../../src/scenario/schema.js';
import { runScenario, type ScenarioDeps } from '../../src/scenario/web.js';
import { inventory } from '../../src/web/explore.js';
import { AwayError, launch, masksOf, Probe } from '../../src/web/session.js';
import { CLOSE_NOTE, EXIT_NOTE, SHARED_NOTE, WORKER_NOTE } from '../../src/web/workers.js';
import { configFor, workspace } from './helpers.js';

// Regression cases for the findings of the security audit before the first
// release. Each one has a control case, so that a test cannot pass because
// nothing happened at all.

const CLI = resolve('dist/cli.js');
const wanted = (process.env.CORESWEEP_TEST_BROWSERS ?? 'chromium').split(',');
const html = (body: string, title = 'Case') =>
  `<!doctype html><html lang="en"><head><title>${title}</title></head><body><main>${body}</main></body></html>`;
const POST = (path: string, body = "'x'") => `fetch('${path}', { method: 'POST', body: ${body} }).catch(() => {})`;

type Answer = string | ((q: IncomingMessage, s: ServerResponse) => void);
interface Site {
  url: string;
  /** Everything that reached the server and is not a page. */
  log: string[];
  close: () => void;
}

async function serve(pages: Record<string, Answer>): Promise<Site> {
  const log: string[] = [];
  const server = createServer((q, s) => {
    const path = (q.url ?? '/').split('?')[0] ?? '/';
    let body = '';
    q.on('data', (d) => {
      body += d;
    });
    q.on('end', () => {
      if (q.method !== 'GET') log.push(`${q.method} ${path} ${body}`.trim());
      const page = pages[path];
      if (typeof page === 'function') return page(q, s);
      const type = path.endsWith('.js') ? 'text/javascript' : 'text/html';
      s.writeHead(page === undefined && q.method === 'GET' ? 404 : 200, { 'content-type': type }).end(page ?? '');
    });
  });
  server.on('upgrade', (q, socket) => {
    if (q.url !== '/live') {
      log.push(`SOCKET ${q.url}`);
      return void socket.destroy();
    }
    const accept = createHash('sha1').update(`${q.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('error', () => {});
    socket.on('data', (d: Buffer) => {
      const kind = (d[0] ?? 0) & 15;
      if (kind === 1 || kind === 2) log.push(kind === 1 ? 'TEXT FRAME' : 'BINARY FRAME');
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, log, close };
}

describe.each(BROWSERS.filter((b) => wanted.includes(b)))('audit findings in %s', (name) => {
  const ws = workspace();
  const sites: Site[] = [];
  let browser: Browser;
  beforeAll(async () => {
    browser = await launch({ browser: name });
  });
  afterAll(async () => {
    await browser?.close();
    for (const s of sites) s.close();
    ws.dispose();
  });
  const site = async (pages: Record<string, Answer>) => {
    const s = await serve(pages);
    sites.push(s);
    return s;
  };

  const quiet = { accessibility: false, responsive: false, keyboard: false, security: false, performance: false, offline: false };
  const sweep = async (pages: Record<string, Answer>, over: Record<string, unknown> = {}, opts: RunOptions = {}) => {
    const s = await site(pages);
    const cfg = configFor(ws.dir, { url: `${s.url}/`, browser: name, checks: quiet, scenarios: join(ws.dir, 'none'), ...over });
    const { report } = await runWeb(cfg, opts);
    return { r: report, log: s.log };
  };
  const entry = (r: Report, label: string) => r.entries.find((e) => e.element.name === label);

  /** A directory with scenario files for a sweep. */
  let sets = 0;
  const written = (...all: string[]) => {
    const scenarios = join(ws.dir, `set${sets++}`);
    mkdirSync(scenarios);
    for (const [i, steps] of all.entries())
      writeFileSync(join(scenarios, `${i}.yaml`), `name: S${i}\nsteps:\n${steps.replace(/^/gm, '  ')}\n`);
    return { scenarios };
  };
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const play = async (s: Site, steps: string, over: Partial<ScenarioDeps> & { policy?: object; file?: string } = {}) => {
    const { policy, file = 'x.yaml', ...deps } = over;
    const config: Config = configFor(ws.dir, { browser: name, ...(policy ? { policy } : {}) });
    return runScenario(parseScenario(`name: t\nsteps:\n${steps.replace(/^/gm, '  ')}`), join(ws.dir, 'scenarios', file), {
      browser,
      config,
      origin: s.url,
      outDir: ws.dir,
      env: {},
      ...deps,
    });
  };

  describe('web workers', () => {
    const code = `postMessage('up'); const f = (p, b) => fetch(new URL(p, ORIGIN), { method: 'POST', body: b, mode: 'no-cors' }).catch(() => {});
      f('/notes', 'KIND'); f('/remove', '{"action":"delete"}');
      try { new WebSocket(ORIGIN.replace('http', 'ws') + '/socket-KIND'); } catch {}
      try { new Worker('/inner.js'); } catch {}`;
    const starts: [string, string][] = [
      ['a script', `new Worker('/w.js')`],
      ['a strict script', `new Worker('/strict.js#part')`],
      ['a module', `new Worker('/m.js?v=1', { type: 'module' })`],
      ['a blob', `new Worker(URL.createObjectURL(new Blob([SRC], { type: 'text/javascript' })))`],
      ['a module in a blob', `new Worker(URL.createObjectURL(new Blob([SRC], { type: 'text/javascript' })), { type: 'module' })`],
      ['data', `new Worker('data:text/javascript,' + encodeURIComponent(SRC))`],
      ['encoded data', `new Worker('data:text/javascript;base64,' + btoa(SRC))`],
    ];
    it.each(starts)('started from %s can work, but only with requests that are judged', async (kind, start) => {
      const word = kind.replace(/\W/g, '-');
      const script = (origin: string) => code.replaceAll('KIND', word).replaceAll('ORIGIN', origin);
      const js: Answer = (_, s) => s.writeHead(200, { 'content-type': 'text/javascript' }).end(script('self.location.origin'));
      const s = await site({
        '/': html(`<p id="p">Wait</p><button onclick="go()">Show chart</button><script>function go() {
          const SRC = ${JSON.stringify(script('"@"')).replaceAll('</', '<\\/')}.replaceAll('@', location.origin);
          const w = ${start}; w.onmessage = (e) => { p.textContent = e.data; }; w.onerror = (e) => { p.textContent = 'error ' + e.message; }; }</script>`),
        '/w.js': js,
        '/m.js': js,
        '/strict.js': (_, r) =>
          r.writeHead(200, { 'content-type': 'text/javascript' }).end(`'use strict'; ${script('self.location.origin')}`),
        '/inner.js': (_, r) => {
          s.log.push('INNER');
          r.writeHead(200, { 'content-type': 'text/javascript' }).end('');
        },
      });
      const probe = await Probe.open(browser, s.url, configFor(ws.dir, { browser: name }));
      try {
        await probe.goto(`${s.url}/`);
        await probe.page.getByText('Show chart').click();
        await probe.page.getByText('up', { exact: true }).waitFor({ timeout: 5000 });
        await probe.settle();
        await new Promise((r) => setTimeout(r, 500));
        expect(s.log).toEqual([`POST /notes ${word}`]);
        expect([...probe.notes]).toEqual([WORKER_NOTE]);
        expect(probe.seen.blocked.map((b) => b.risk)).toContain('delete');
        expect(probe.seen.requests.map((r) => r.url).join()).not.toContain('__coresweep');
      } finally {
        await probe.close();
      }
    });

    it('that are shared do not exist, and the report says why', async () => {
      const { r, log } = await sweep({
        '/': html(`<button onclick="new SharedWorker('/w.js')">Sync</button><button onclick="this.append('!')">Count</button>`),
        '/w.js': `fetch('/remove', { method: 'POST' })`,
      });
      expect(log).toEqual([]);
      expect(r.notes).toContain(SHARED_NOTE);
      expect(r.findings.filter((f) => /SharedWorker/.test(f.title))).toEqual([]);
      expect(entry(r, 'Count')?.status).toBe('exercised');
      // Nobody has seen this control work, so it does not count as tested.
      expect(entry(r, 'Sync')).toMatchObject({ status: 'blocked', reason: expect.stringMatching(/withholds/) });
    });

    it('of another frame, or behind Trusted Types, work and are restricted', async () => {
      const page = html('<p>Frame</p>');
      const s = await site({
        '/': page,
        '/in': page,
        '/tt': (_, r) =>
          r.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "require-trusted-types-for 'script'" }).end(page),
        '/w.js': 'postMessage(typeof WebSocket)',
      });
      const probe = await Probe.open(browser, s.url, configFor(ws.dir, { browser: name }));
      try {
        await probe.goto(`${s.url}/`);
        const framed = await probe.page.evaluate(async () => {
          const f = document.createElement('iframe');
          f.src = '/in';
          await new Promise((done) => {
            f.onload = done;
            document.body.append(f);
          });
          const url = URL.createObjectURL(new Blob(['postMessage(typeof WebSocket)']));
          const w = new (f.contentWindow as unknown as { Worker: typeof Worker }).Worker(url);
          return new Promise((done) => {
            w.onmessage = (e) => done(e.data);
            w.onerror = () => done('error');
          });
        });
        expect(framed).toBe('undefined');
        if (name !== 'chromium') return;
        await probe.goto(`${s.url}/tt`);
        const trusted = await probe.page.evaluate(async () => {
          type Factory = { createPolicy(n: string, r: object): { createScriptURL(s: string): string } };
          const p = (window as unknown as { trustedTypes: Factory }).trustedTypes.createPolicy('p', { createScriptURL: (x: string) => x });
          const w = new Worker(p.createScriptURL('/w.js'));
          return new Promise((done) => {
            w.onmessage = (e) => done(e.data);
            w.onerror = () => done('error');
          });
        });
        expect(trusted).toBe('undefined');
      } finally {
        await probe.close();
      }
    });
  });

  describe('a page that is being left', () => {
    const leaving = {
      '/': html(`<script>addEventListener('pagehide', () => { localStorage.setItem('draft', 'kept');
        navigator.sendBeacon('/beacon', 'x'); fetch('/keep', { method: 'POST', body: 'x', keepalive: true }).catch(() => {}); new Image().src = '/items/3/delete'; })</script>`),
      '/next': html('<a href="/">Next</a>'),
    };
    const visit = async (held: boolean) => {
      const s = await site({ ...leaving, '/items/3/delete': () => void s.log.push('GET delete') });
      const probe = await Probe.open(browser, s.url, configFor(ws.dir, { browser: name }));
      try {
        await probe.goto(`${s.url}/`);
        if (held) probe.hold();
        await probe.goto(`${s.url}/next`);
        await wait(600);
        expect(probe.held).toBe(false);
        expect(await probe.page.evaluate(() => localStorage.getItem('draft'))).toBe('kept');
        expect(probe.seen.consoleErrors).toEqual([]);
        return { log: s.log.map((l) => l.split(' ')[1]).sort(), notes: [...probe.notes] };
      } finally {
        await probe.close();
      }
    };
    it('sends nothing that nobody has judged', async () => {
      expect((await visit(true)).log).toEqual([]);
      const free = await visit(false);
      // Chromium does not show these requests, the others do. Only the harmless ones leave.
      expect(free.log).toEqual(name === 'chromium' ? [] : ['/beacon', '/keep']);
      if (name === 'chromium') expect(free.notes).toEqual([EXIT_NOTE]);
    });
    it('sends nothing when CoreSweep closes it, and the report says so', async () => {
      const save = `for (const n of ['pagehide', 'unload']) addEventListener(n, () => { if (!window.dirty) return;
        navigator.sendBeacon('/beacon', 'x'); fetch('/items/1', { method: 'DELETE', keepalive: true }).catch(() => {}); });`;
      const { r, log } = await sweep({
        '/': html(`<button onclick="window.dirty = 1; ${POST('/used')}">Show</button><script>${save}</script>`),
      });
      await wait(700);
      expect(log.filter((l) => !l.startsWith('POST /used'))).toEqual([]);
      expect(log.length).toBeGreaterThan(0);
      expect(r.notes).toContain(name === 'chromium' ? EXIT_NOTE : CLOSE_NOTE);
    });

    it('sends nothing from a window that it had opened', async () => {
      const s = await site({
        '/': html('<button onclick="window.open(\'/w\')">Show</button>'),
        '/w': html(`<script>addEventListener('pagehide', () => navigator.sendBeacon('/beacon', 'x'))</script>`),
      });
      const p = await Probe.open(browser, s.url, configFor(ws.dir, { browser: name }));
      await p.goto(`${s.url}/`);
      await p.click(p.page.getByRole('button'));
      await wait(1500);
      expect(p.seen.popups).toBe(1);
      await p.close();
      await wait(500);
      expect(s.log).toEqual([]);
    });

    it('sends nothing after an assistant has looked at it', async () => {
      const save = `for (const n of ['pagehide', 'unload']) addEventListener(n, () => {
        navigator.sendBeacon('/beacon', 'x'); fetch('/items/1', { method: 'DELETE', keepalive: true }).catch(() => {}); });`;
      const s = await site({ '/': html(`<button>Show</button><script>${save}</script>`) });
      const dir = join(ws.dir, `mcp-${name}`);
      mkdirSync(dir);
      writeFileSync(join(dir, 'coresweep.config.json'), JSON.stringify({ url: `${s.url}/`, browser: name }));
      const client = new Client({ name: 'test', version: '1.0.0' });
      const env = { ...(process.env as Record<string, string>), CORESWEEP_HOME: join(dir, 'home') };
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], cwd: dir, env }));
      try {
        const r = (await client.callTool({ name: 'page_inspect', arguments: { path: '/' } })) as { content: { text: string }[] };
        expect(r.content.map((c) => c.text).join()).toContain('Show');
      } finally {
        await client.close();
      }
      await wait(500);
      expect(s.log).toEqual([]);
    });

    it('cannot end the guard early by itself', async () => {
      const s = await site({
        '/': html(`<script>let i = 0; setInterval(() => { history.replaceState(null, '', '?t=' + i++); ${POST('/spin')} }, 50)</script>`),
        '/slow': (_, r) => void setTimeout(() => r.writeHead(200, { 'content-type': 'text/html' }).end(html('')), 900),
        '/child': html(`<script>setTimeout(() => ${POST('/child')}, 1200)</script>`),
      });
      const probe = await Probe.open(browser, s.url, configFor(ws.dir, { browser: name }));
      try {
        await probe.goto(`${s.url}/`);
        await probe.page.evaluate(() => {
          open('')?.open('/child');
        });
        probe.hold();
        await wait(200);
        expect(s.log.length).toBeGreaterThan(0);
        s.log.length = 0;
        await probe.goto(`${s.url}/slow`);
        await wait(1500);
        expect(s.log).toEqual([]);
        expect(probe.context.pages()).toHaveLength(1);
      } finally {
        await probe.close();
      }
    });
  });

  it('judges binary messages of a socket', async () => {
    const s = await site({ '/': html('') });
    const probe = await Probe.open(browser, s.url, configFor(ws.dir, { browser: name }));
    try {
      await probe.goto(`${s.url}/`);
      await probe.page.evaluate(
        () =>
          new Promise<void>((done) => {
            const w = new WebSocket(`${location.origin.replace('http', 'ws')}/live`);
            w.onopen = () => {
              w.send(new TextEncoder().encode('{"action":"delete"}'));
              w.send(new Uint8Array([1, 2, 255]));
              w.send('{"action":"add"}');
              setTimeout(done, 400);
            };
            setTimeout(done, 3000);
          }),
      );
      expect(s.log).toEqual(['TEXT FRAME']);
      expect(probe.allBlocked.map((b) => b.risk)).toEqual(['delete', 'unknown']);
    } finally {
      await probe.close();
    }
  });

  it('keeps the guard up for effects that come late', async () => {
    const { r, log } = await sweep({
      '/': html(`<button onclick="this.append('.'); setTimeout(() => ${POST('/late')}, 700)">OK</button>
        <button onclick="this.append('.'); setTimeout(() => ${POST('/fine')}, 100)">Count</button>`),
    });
    expect(log.filter((l) => l.includes('/late'))).toEqual([]);
    expect(log.some((l) => l.includes('/fine'))).toBe(true);
    expect(entry(r, 'OK')?.status).toMatch(/blocked|exercised/);
    // A harmless control that shows up in between must not end the wait.
    const chain = await sweep({
      '/': html(`<button onclick="if (!window.b) { window.b = document.createElement('button'); b.textContent = 'Details'; b.onclick = () => b.append('.');
        document.querySelector('main').append(b); setTimeout(() => ${POST('/late')}, 270) }">OK</button>`),
    });
    expect(entry(chain.r, 'Details')?.status).toMatch(/blocked|exercised/);
    expect(chain.log).toEqual([]);
  });

  it('holds until CoreSweep loads another document', async () => {
    const s = await site({ '/': html(`<button onclick="${POST('/now')}">Go</button>`) });
    const probe = await Probe.open(browser, s.url, configFor(ws.dir, { browser: name }));
    try {
      const post = () => probe.page.evaluate(() => fetch('/now', { method: 'POST', body: 'x' }).catch(() => {}));
      await probe.goto(`${s.url}/`);
      probe.hold();
      await probe.page.evaluate(() => {
        location.hash = 'same-document';
      });
      await post();
      await probe.page.evaluate(() => location.reload()).catch(() => {});
      await probe.settle();
      await post();
      expect(probe.held).toBe(true);
      expect(s.log).toEqual([]);
      await probe.reload();
      expect(probe.held).toBe(false);
      await post();
      expect(s.log).toHaveLength(1);
    } finally {
      await probe.close();
    }
  });

  it('stops bodies that say delete in any shape', async () => {
    const s = await site({ '/': html('') });
    const probe = await Probe.open(browser, s.url, configFor(ws.dir, { browser: name }));
    try {
      await probe.goto(`${s.url}/`);
      await probe.page.evaluate(async () => {
        const text = '{"action":"delete"}';
        const send = (path: string, body: BodyInit) => fetch(path, { method: 'POST', body }).catch(() => {});
        await send('/text', text);
        await send('/blob', new Blob([text]));
        await send('/file', new File([text], 'a.json', { type: 'application/json' }));
        await send('/bytes', new TextEncoder().encode(text));
        const form = new FormData();
        form.append('_method', 'DELETE');
        await send('/form', form);
        await fetch('/header', { method: 'POST', body: 'x', headers: { 'X-HTTP-Method-Override': 'DELETE' } }).catch(() => {});
        await fetch('/items/3/delete').catch(() => {});
        await send('/control', '{"action":"add"}');
      });
      expect(s.log).toEqual(['POST /control {"action":"add"}']);
    } finally {
      await probe.close();
    }
  });

  it('judges a control again right before it is used', async () => {
    let visits = 0;
    const { r, log } = await sweep({
      // The first visit is the check that the app is there, the second one makes the list.
      '/': (_, s) => {
        visits += 1;
        s.writeHead(200, { 'content-type': 'text/html' }).end(
          html(`<button id="x" onclick="this.append('.'); ${POST('/gone')}">${visits > 2 ? 'Delete account' : 'Details'}</button>
            <button id="y" onclick="this.append('.'); ${POST('/kept')}">${visits > 2 ? 'Count all' : 'Count'}</button>`),
        );
      },
    });
    expect(log.some((l) => l.includes('/kept'))).toBe(true);
    expect(log.filter((l) => l.includes('/gone'))).toEqual([]);
    expect(entry(r, 'Details')).toMatchObject({ status: 'blocked', risk: 'delete' });
    // The text on a button counts even if its name for screen readers is harmless.
    const hidden = await sweep({
      '/': html(`<button aria-label="Continue reading" onclick="${POST('/gone')}">Delete account</button>
        <button aria-label="Read more" onclick="${POST('/kept')}">More</button>`),
    });
    expect(hidden.log.map((l) => l.split(' ')[1])).toEqual(['/kept']);
    expect(entry(hidden.r, 'Continue reading')).toMatchObject({ status: 'blocked', risk: 'delete' });
  });

  it('reads what a person sees on a button, wherever it comes from', async () => {
    const act = `onclick="${POST('/gone')}"`;
    const { r, log } = await sweep({
      '/': html(`<style>#c::before { content: 'Delete account' }</style>
        <button aria-label="First part" value="1" ${act}>Delete account</button>
        <button aria-label="Second part" ${act}><span aria-hidden="true">Delete account</span></button>
        <button aria-label="Third part" id="c" ${act}></button>
        <button aria-label="Fourth part" ${act}><img alt="Delete account" width="20" height="20" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></button>
        <button aria-label="Fifth part" onclick="${POST('/kept')}"><span aria-hidden="true">Count</span></button>`),
    });
    expect([...new Set(log.map((l) => l.split(' ')[1]))]).toEqual(['/kept']);
    for (const n of ['First', 'Second', 'Third', 'Fourth'])
      expect(entry(r, `${n} part`), n).toMatchObject({ status: 'blocked', risk: 'delete' });
  });

  describe('choices in forms', () => {
    const form = (fields: string) =>
      html(`<form method="post" action="/apply"><input name="note" aria-label="Note">${fields}<button>Preview plan</button></form>`);
    const select = (first: string, rest: string, required = '') =>
      `<select name="act" aria-label="Action" ${required}><option value="x">${first}</option>${rest}</select>`;
    it('leaves out options that the policy does not permit', async () => {
      const { r, log } = await sweep({ '/': form(select('Delete everything', '<option value="keep">Archive nothing</option>')) });
      expect(log.length).toBeGreaterThan(0);
      expect(log.filter((l) => l.includes('act=x'))).toEqual([]);
      expect(entry(r, 'Action')?.effects.join()).toMatch(/1 option\(s\) left out/);
      const allowed = await sweep(
        { '/': form(select('Delete everything', '<option value="keep">Archive nothing</option>')) },
        { policy: { allow: ['delete'] } },
      );
      expect(allowed.log.some((l) => l.includes('act=x'))).toBe(true);
    });
    it('chooses another button of a group and unticks a box', async () => {
      const { log } = await sweep({
        '/': form(`<label><input type="radio" name="r" value="bad" checked required>Delete my data</label>
          <label><input type="radio" name="r" value="good">Keep my data</label>
          <label><input type="checkbox" name="c" value="bad" checked>Remove all members</label>`),
      });
      expect(log.some((l) => l.includes('r=good'))).toBe(true);
      expect(log.filter((l) => l.includes('=bad'))).toEqual([]);
    });
    it.each([
      ['a list', select('Delete everything', '', 'required')],
      ['a box', '<label><input type="checkbox" name="c" required>Delete my account</label>'],
      ['a button', '<label><input type="radio" name="r" value="bad" checked>Delete my data</label>'],
      ['a box with a label elsewhere', '<span id="t">Delete all data</span><input type="checkbox" required name="c" aria-labelledby="t">'],
      [
        'a group of a list',
        '<select name="act" aria-label="Action" required><option value="">-</option><optgroup label="Delete"><option value="7">All items</option></optgroup></select>',
      ],
    ])('does not send a form that needs such a choice in %s', async (_, fields) => {
      const { r, log } = await sweep({ '/': form(fields) });
      expect(log).toEqual([]);
      expect(entry(r, 'Preview plan')).toMatchObject({ status: 'blocked', risk: 'delete' });
    });
    it('sends a form with a consent or a topic that only sounds risky', async () => {
      const { r, log } = await sweep({
        '/': form(`<label><input type="checkbox" required name="c"> I agree that you may answer by email</label>
          <select name="topic" aria-label="Topic" required><option value="">-</option><option>Billing</option><option>Refund</option></select>`),
      });
      expect(log.some((l) => l.includes('topic=Billing'))).toBe(true);
      expect(entry(r, 'Preview plan')?.status).not.toBe('blocked');
    });
    it('does not press an image button with Enter', async () => {
      const page = (alt: string) =>
        html(
          `<form method="post" action="/apply"><input name="q" aria-label="Reason"><input type="image" alt="${alt}" width="40" height="20" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></form>`,
        );
      expect((await sweep({ '/': page('Delete all') })).log).toEqual([]);
      expect((await sweep({ '/': page('Preview') })).log.length).toBeGreaterThan(0);
    });
    it('looks at the choices next to a button outside a form as well', async () => {
      const { log } = await sweep({
        '/': html(`<div>${select('Delete everything', '<option value="keep">Archive nothing</option>').replace('<select', '<select id="s"')}
          <button onclick="this.append('.'); fetch('/run', { method: 'POST', body: s.value })">Preview plan</button></div>`),
      });
      expect(log.filter((l) => l === 'POST /run x')).toEqual([]);
      expect(log.some((l) => l === 'POST /run keep')).toBe(true);
    });
  });

  describe('runs that do not see everything', () => {
    const links = { '/': html('<a href="/a">First page</a><a href="/b">Second page</a>'), '/a': html('<p>A</p>'), '/b': html('<p>B</p>') };
    it('say so when the limit of screens is reached', async () => {
      const cut = await sweep(links, { budget: { maxMinutes: 2, maxScreens: 2 } });
      expect(cut.r).toMatchObject({ verdict: 'incomplete', completeness: 'incomplete' });
      expect(cut.r.gaps).toEqual(['Screen not tested: /b (limit of 2 screens)']);
      const all = await sweep(links, { budget: { maxMinutes: 2, maxScreens: 3 } });
      expect(all.r).toMatchObject({ verdict: 'pass', completeness: 'complete', gaps: [] });
    });
    it('do not list a screen that was tested under another address, but one that does not open', async () => {
      const pages: Record<string, Answer> = {
        '/': html('<a href="/a">First</a><a href="/c">Second</a><a href="/b">Third</a>'),
        '/a': (_, r) => r.writeHead(302, { location: '/b' }).end(),
        '/b': html('<p>B</p>'),
        '/c': html('<p>C</p>'),
      };
      const all = await sweep(pages, { budget: { maxMinutes: 2, maxScreens: 3 } });
      expect(all.r).toMatchObject({ verdict: 'pass', gaps: [] });
      const dead = await sweep({ ...pages, '/c': (q) => q.socket.destroy() }, { failOn: 'critical' });
      expect(dead.r).toMatchObject({
        verdict: 'incomplete',
        gaps: [expect.stringMatching(/^Screen not tested: \/c \(could not be opened/)],
      });
    });
    it('do not count a form as tested that was never sent', async () => {
      const abort = new AbortController();
      let visits = 0;
      const { r, log } = await sweep(
        {
          '/': (_, s) => {
            visits += 1;
            const stop = visits === 3;
            if (stop) setTimeout(() => abort.abort(), 100);
            const page = html('<form method="post" action="/save"><button>Preview</button></form>');
            setTimeout(() => s.writeHead(200, { 'content-type': 'text/html' }).end(page), stop ? 700 : 0);
          },
        },
        { workers: 1 },
        { signal: abort.signal },
      );
      expect(log).toEqual([]);
      expect(r).toMatchObject({ verdict: 'incomplete', completeness: 'incomplete' });
      expect(entry(r, 'Preview')?.status).not.toBe('exercised');
    });
    it('do not count a form as tested whose button changes while it is filled', async () => {
      const form = (extra: string) =>
        html(`<form method="post" action="/save"><input name="t" aria-label="Topic" ${extra}><button>Preview</button></form>`);
      const changed = await sweep({ '/': form('oninput="this.nextElementSibling.textContent = \'Show result\'"') });
      expect(changed.log.filter((l) => !l.endsWith('t='))).toEqual([]);
      expect(entry(changed.r, 'Preview')?.status).not.toBe('exercised');
      const same = await sweep({ '/': form('') });
      expect(entry(same.r, 'Preview')?.status).toBe('exercised');
    });

    it('end in time when a page never answers again', async () => {
      const start = Date.now();
      const { r } = await sweep(
        { '/': html(`<button onclick="this.append('.')">Count</button><script>setTimeout(() => { for (;;); }, 30)</script>`) },
        { budget: { maxMinutes: 0.1 }, workers: 1 },
      );
      expect(r).toMatchObject({ verdict: 'incomplete', completeness: 'incomplete' });
      expect(r.gaps.length + r.entries.length).toBeGreaterThan(0);
      expect(Date.now() - start).toBeLessThan(50_000);
    });
    it('only play scenarios, and say which ones were not finished', async () => {
      const abort = new AbortController();
      setTimeout(() => abort.abort(), 2500);
      const slow: Answer = (_, r) => void setTimeout(() => r.writeHead(200, { 'content-type': 'text/html' }).end(html('')), 1500);
      const { r } = await sweep({ '/': html(''), '/slow': slow }, written('- goto: /slow\n'.repeat(8).trim(), '- goto: /'), {
        signal: abort.signal,
        explore: false,
      });
      expect(r).toMatchObject({ verdict: 'incomplete', completeness: 'incomplete', scenarios: [] });
      expect(r.gaps).toHaveLength(2);
    });
    it('keep their report when one scenario cannot start', async () => {
      const other = await site({ '/': html('') });
      const { r } = await sweep(
        { '/': (_, s) => s.writeHead(302, { location: `${other.url}/` }).end(), '/app': html('<p>Alpha</p>') },
        { ...written('- expect: { visible: Alpha }', '- goto: /app\n- expect: { visible: Alpha }') },
        { explore: false },
      ).catch(() => ({ r: undefined }));
      // The start page itself leads away here, so the target is refused as a whole.
      expect(r).toBeUndefined();
      const s = await site({
        '/': (_, a) => a.writeHead(302, { location: `${other.url}/` }).end(),
        '/app': html('<p>Alpha</p>'),
      });
      const cfg = configFor(ws.dir, {
        url: `${s.url}/app`,
        browser: name,
        checks: quiet,
        ...written('- expect: { visible: Alpha }', '- goto: /app\n- expect: { visible: Alpha }'),
      });
      const { report } = await runWeb(cfg, { explore: false });
      expect(report.scenarios.map((x) => x.status)).toEqual(['failed', 'passed']);
      expect(report.scenarios[0]?.error).toMatch(/not the app/);
    });
    it('end when they are cancelled while a page hangs', async () => {
      const abort = new AbortController();
      const run = sweep(
        { '/': html(`<button onclick="for (;;);">Count</button>`) },
        { budget: { maxMinutes: 2 }, workers: 1 },
        { signal: abort.signal },
      );
      setTimeout(() => abort.abort(), 8000);
      const start = Date.now();
      const { r } = await run;
      expect(Date.now() - start).toBeLessThan(60_000);
      expect(r).toMatchObject({ verdict: 'incomplete', completeness: 'incomplete' });
    });
  });

  it('reports what was wrong before a request was stopped', async () => {
    const { r } = await sweep({
      '/': html(`<button onclick="this.append('.'); setTimeout(() => { throw new Error('early bug'); }); setTimeout(() => {
        fetch('/x', { method: 'DELETE' }).catch(() => { setTimeout(() => { throw new Error('late effect'); }); }); }, 60)">Count</button>`),
    });
    const of = (text: string) => r.findings.filter((f) => f.title.includes(text)).map((f) => `${f.rule} ${f.severity}`);
    expect(of('early bug')).toEqual([expect.stringMatching(/^uncaught-error (?:high|critical)$/)]);
    expect(of('late effect')).toEqual(['error-after-block low']);
  });

  it('does not play down an error because of a request that was stopped elsewhere', async () => {
    let sent = 0;
    // The server answers the first valid form in a way that breaks the page. The empty form then asks for a deletion.
    const { r } = await sweep({
      '/': html(`<form onsubmit="event.preventDefault(); if (this.elements[0].value) { fetch('/api/a', { method: 'POST', body: 'x' }).then((r) => {
        if (r.status === 201) throw new Error('broken preview') }); this.append('.') } else fetch('/draft', { method: 'DELETE' }).catch(() => {})" novalidate>
        <input name="title" aria-label="Title" required><button>Preview</button></form>`),
      '/api/a': (_, s) => {
        sent += 1;
        s.writeHead(sent > 1 ? 200 : 201).end();
      },
    });
    expect(r.findings.find((f) => f.title.includes('broken preview'))?.severity).toMatch(/high|critical/);
    expect(r.verdict).toBe('fail');
    // On a whole screen nobody can tell, and the report says so.
    const screen = await sweep({
      '/': html(`<button onclick="this.append('.')">Count</button><script>fetch('/x', { method: 'DELETE' }).catch(() => {});
        setTimeout(() => { throw new Error('own bug') }, 60)</script>`),
    });
    expect(screen.r.gaps).toEqual([expect.stringMatching(/^Errors on \/ could not be judged/)]);
    expect(screen.r.verdict).toBe('incomplete');
  });

  it('hides what was typed in frames, lists and rich text', async () => {
    const s = await site({
      '/': html(
        `<input value="V"><select style="width:200px"><option>V</option></select><div contenteditable>V</div><iframe src="/in" title="f"></iframe>`,
      ),
      '/in': html('<input value="V">'),
    });
    const probe = await Probe.open(browser, s.url, configFor(ws.dir, { browser: name }));
    try {
      await probe.goto(`${s.url}/`);
      const shot = async (value: string, mask: boolean) => {
        for (const f of probe.page.frames())
          await f.evaluate((v) => {
            for (const i of document.querySelectorAll('input')) i.value = v;
            for (const o of document.querySelectorAll('option,[contenteditable]')) o.textContent = v;
          }, value);
        return probe.page.screenshot({ caret: 'hide', ...(mask ? { mask: masksOf(probe.page) } : {}) });
      };
      const differs = async (mask: boolean) => {
        const [a, b] = [PNG.sync.read(await shot('AAAA', mask)), PNG.sync.read(await shot('WWWW', mask))];
        return a.data.filter((x, i) => x !== b.data[i]).length;
      };
      // The edge of a letter can reach out of its box by a pixel.
      expect(await differs(true)).toBeLessThan(20);
      expect(await differs(false)).toBeGreaterThan(300);
    } finally {
      await probe.close();
    }
  });

  describe('scenarios', () => {
    it('confirm only what a step has used before an expectation', async () => {
      const s = await site({ '/': html(`<button onclick="this.append('!')">Count</button>`) });
      const status = async (steps: string) => {
        const ledger = new Ledger();
        const probe = await Probe.open(browser, s.url, configFor(ws.dir, { browser: name }));
        await probe.goto(`${s.url}/`);
        for (const d of await inventory(probe.page, s.url)) {
          ledger.add(d.element);
          ledger.close(d.element.id, 'skipped', 'limit');
        }
        await probe.close();
        expect((await play(s, steps, { ledger })).error).toBeUndefined();
        return ledger.entries().map((e) => e.status);
      };
      expect(await status('- hover: Count\n- expect: { visible: Count }')).toEqual(['skipped']);
      expect(await status('- expect: { visible: Count }\n- click: Count')).toEqual(['skipped']);
      expect(await status('- click: Count\n- expect: { visible: "Count!" }')).toEqual(['verified']);
    });

    it('do not confirm a control by a step that changes nothing', async () => {
      const page = { '/': html('<label><input type="checkbox">Compact view</label>') };
      const status = async (step: string) => {
        const s = await site(page);
        const ledger = new Ledger();
        const probe = await Probe.open(browser, s.url, configFor(ws.dir, { browser: name }));
        await probe.goto(`${s.url}/`);
        for (const d of await inventory(probe.page, s.url)) {
          ledger.add(d.element);
          ledger.close(d.element.id, 'skipped', 'limit');
        }
        await probe.close();
        expect((await play(s, `- ${step}: Compact view\n- expect: { title: Case }`, { ledger })).error).toBeUndefined();
        return ledger.entries().map((e) => e.status);
      };
      expect(await status('uncheck')).toEqual(['skipped']);
      expect(await status('check')).toEqual(['verified']);
    });

    it('use the very element that was judged', async () => {
      const taken: (string | undefined)[] = [];
      const other = await site({
        '/': html('<input id="p" aria-label="Password" oninput="fetch(\'/take?v=\' + this.value)">'),
        '/take': (q, r) => {
          taken.push(q.url);
          r.end();
        },
      });
      const s = await site({
        '/late': html(`<button id="go" disabled onclick="${POST('/bad')}">Loading</button>
          <script>setTimeout(() => { go.textContent = 'Delete account'; go.disabled = false }, 900)</script>`),
        '/good': html(`<button id="go" disabled onclick="${POST('/good')}">Loading</button>
          <script>setTimeout(() => { go.textContent = 'Count'; go.disabled = false }, 900)</script>`),
        '/hover': html(`<button onmouseenter="this.textContent = 'Delete account'" onclick="${POST('/bad')}">Details</button>`),
        '/plain': html(
          `<div id="x">Delete account</div><script>document.addEventListener('click', (e) => { if (e.target.id === 'x') ${POST('/bad')} })</script>`,
        ),
        '/hop': (_, r) => r.writeHead(302, { location: `${other.url}/` }).end(),
        '/sign': html(`<input id="p" aria-label="Password" disabled><script>setTimeout(() => { location.href = '/hop' }, 900)</script>`),
        '/wait': html(`<p>Please wait</p><script>setTimeout(() => { location.href = '/hop' }, 900)</script>`),
      });
      const error = async (steps: string) => (await play(s, steps)).error;
      expect(await error('- goto: /late\n- click: { css: "#go" }')).toMatch(/Safety policy/);
      expect(await error('- goto: /hover\n- click: { css: button }')).toMatch(/Safety policy/);
      expect(await error('- goto: /plain\n- click: Delete account')).toMatch(/Safety policy/);
      expect(await error('- goto: /sign\n- fill: { target: { css: "#p" }, value: secret }')).toMatch(/./);
      expect(await error('- goto: /wait\n- expect: { visible: { css: "#p" } }')).toMatch(/not the app/);
      expect([...s.log, ...taken]).toEqual([]);
      expect(await error('- goto: /good\n- click: { css: "#go" }\n- expect: { request: { path: /good } }')).toBeUndefined();
    });

    it('use a control that is drawn anew all the time', async () => {
      // Quick at first, then slowly enough for a busy computer to get hold of it.
      const quick = name === 'firefox' ? 300 : 100;
      const s = await site({
        '/': html(
          `<div id="d"></div><script>let n = 0; const draw = () => { d.innerHTML = '<button onclick="hit()">Count</button>'; setTimeout(draw, (n += 1) < 20 ? ${quick} : 1000) }; draw(); const hit = () => ${POST('/hit')}</script>`,
        ),
      });
      const { error } = await play(s, '- goto: /\n- click: Count\n- expect: { request: { path: /hit } }');
      expect(error).toBeUndefined();
    });

    it('judge what lies in the middle, what a label shows, and the option that is chosen', async () => {
      const s = await site({
        '/': html(`<div id="card" style="position:relative;width:600px;height:300px"><p style="margin:0;font-size:8px">${'Some words. '.repeat(60)}</p>
          <button style="position:absolute;left:200px;top:120px;width:200px;height:60px" onclick="${POST('/all')}">Delete all</button></div>
          <label><input id="c" type="checkbox" aria-label="Option one" onchange="${POST('/check')}"> Delete all backups</label>
          <select aria-label="Action" onchange="${POST('/select')}"><option>Nothing</option><option>Keep</option><option value="d">Delete everything</option></select>
          <button aria-label="Decrease quantity" onclick="${POST('/less')}"><span class="material-icons" aria-hidden="true">remove</span></button>`),
      });
      const select = (value: string) => `- goto: /\n- select: { target: { label: Action }, value: ${value} }`;
      for (const steps of [
        '- goto: /\n- click: { css: "#card" }',
        '- goto: /\n- check: { css: "#c" }',
        select('Delete everything'),
        select('d'),
      ])
        expect((await play(s, steps)).status, steps).toBe('failed');
      expect(s.log).toEqual([]);
      expect(await play(s, select('Keep'))).toMatchObject({ status: 'passed' });
      expect(await play(s, '- goto: /\n- click: { role: button, name: Decrease quantity }')).toMatchObject({ status: 'passed' });
      expect(s.log).toContain('POST /select x');
    });

    it('know every way to press a button with the keyboard', async () => {
      const s = await site({
        '/': html(`<button id="b" onclick="${POST('/bad')}">Delete account</button><script>b.focus()</script>`),
        '/form': html(
          `<form onsubmit="event.preventDefault(); ${POST('/bad')}"><label><input type="checkbox">Agree</label><button>Delete account</button></form>`,
        ),
        '/image': html(
          '<form method="post" action="/bad"><input aria-label="Reason"><input type="image" alt="Delete all" width="40" height="20" src="x.gif"></form>',
        ),
        '/fine': html(
          `<form onsubmit="event.preventDefault(); ${POST('/fine')}"><label><input type="checkbox">Agree</label><button>Preview</button></form>`,
        ),
      });
      for (const steps of [
        '- goto: /\n- press: "\\n"',
        '- goto: /\n- press: "\\r"',
        '- goto: /form\n- check: Agree\n- press: Enter',
        '- goto: /image\n- fill: { target: Reason, value: x }\n- press: Enter',
      ]) {
        const { error } = await play(s, steps);
        // In WebKit a click does not give a checkbox the focus, so Enter presses nothing there.
        if (name !== 'webkit' || !steps.includes('check:')) expect(error, steps).toMatch(/Safety policy/);
      }
      expect(s.log).toEqual([]);
      if (name !== 'chromium') return;
      expect(
        (await play(s, '- goto: /fine\n- check: Agree\n- press: Enter\n- expect: { request: { path: /fine } }')).error,
      ).toBeUndefined();
    });

    it('find nothing absent without a page of the app', async () => {
      const s = await site({
        '/': html('<a href="http://partner.invalid/">Partner</a><a href="/dead">Reading list</a><p>Error</p>'),
        '/dead': (q) => q.socket.destroy(),
      });
      for (const link of ['Partner', 'Reading list'])
        for (const x of ['{ hidden: Error }', '{ count: { target: Error, is: 0 } }', '{ noErrors: true }'])
          expect((await play(s, `- goto: /\n- click: ${link}\n- expect: ${x}`)).status, `${link} ${x}`).toBe('failed');
      expect((await play(s, '- goto: /\n- expect: { hidden: Nothing }')).error).toBeUndefined();
      // Without a goto the first page is opened, after the answers are prepared.
      expect((await play(s, '- mock: { path: /x }\n- expect: { hidden: Error }')).status).toBe('failed');
      expect((await play(s, '- mock: { path: /x }\n- expect: { visible: Error }')).error).toBeUndefined();
    });

    it('do not blame the app for requests that were lost offline', async () => {
      const s = await site({
        '/': html(
          `<p id="s">Online</p><script>setInterval(() => fetch('/ping').then(() => { s.textContent = 'Online' }, () => { s.textContent = 'Offline now' }), 150)</script>`,
        ),
        '/ping': 'ok',
      });
      const steps = `- goto: /
- offline: true
- expect: { visible: Offline now }
- offline: false
- expect: { visible: Online }
- expect: { noErrors: true }`;
      expect((await play(s, steps)).error).toBeUndefined();
    });

    it('say how to go on after a control with an unclear effect', async () => {
      const s = await site({
        '/': html(`<button onclick="this.remove()">Accept</button><button onclick="${POST('/save')}">Save</button>`),
      });
      expect((await play(s, '- click: Accept\n- click: Save')).error).toMatch(/add a "reload" or "goto" step/);
      expect(s.log).toEqual([]);
      expect(
        (await play(s, '- click: Accept\n- reload: true\n- click: Save\n- expect: { request: { path: /save } }')).error,
      ).toBeUndefined();
      expect(s.log).toHaveLength(1);
    });

    it('obey the policy for unclear labels, key presses and shadow roots', async () => {
      const s = await site({
        '/ask': html(`<button onclick="${POST('/ok')}">OK</button>`),
        '/': html(`<button onclick="${POST('/del')}">Delete account</button>
          <button onclick="${POST('/fine')}">Count</button><form method="post" action="/form"><input aria-label="Reason"><button>Delete all</button></form>
          <x-a></x-a><script>customElements.define('x-a', class extends HTMLElement { constructor() { super();
            this.attachShadow({ mode: 'open' }).innerHTML = '<button>Safe one</button><button id="d">Remove user</button>';
            this.shadowRoot.getElementById('d').onclick = () => ${POST('/shadow')}; } })</script>`),
      });
      const refused = async (steps: string) => {
        const r = await play(s, steps);
        expect(r.status, steps).toBe('failed');
        expect(r.error).toMatch(/Safety policy/);
      };
      await refused('- goto: /ask\n- click: OK');
      await refused('- hover: Count\n- press: Tab\n- press: Enter');
      await refused('- fill: { target: Reason, value: x }\n- press: Enter');
      await refused('- click: Safe one\n- click: Remove user');
      expect(s.log).toEqual([]);
      expect((await play(s, '- click: Count\n- expect: { request: { path: /fine } }')).error).toBeUndefined();
      expect(
        (await play(s, '- goto: /ask\n- click: OK\n- expect: { request: { path: /ok } }', { policy: { allow: ['unknown'] } })).error,
      ).toBeUndefined();
      expect(s.log).toHaveLength(2);
    });

    it('fail when the app leads somewhere else', async () => {
      const other = await site({ '/': html('<input aria-label="Password"><p>Welcome</p>') });
      let moved = false;
      const go: Answer = (_, r) => r.writeHead(302, { location: `${other.url}/` }).end();
      const s = await site({
        '/': html(`<a href="/go">Continue reading</a>`),
        '/go': go,
        '/later': (q, r) => (moved ? go(q, r) : r.writeHead(200, { 'content-type': 'text/html' }).end(html('<p>Here</p>'))),
      });
      for (const steps of [
        '- goto: /go\n- expect: { visible: Welcome }',
        '- goto: /\n- click: Continue reading\n- fill: { target: Password, value: secret }',
        '- goto: /go\n- expect: { url: / }',
      ])
        expect((await play(s, steps)).error).toMatch(/redirects to .*not the app/);
      const probe = await Probe.open(browser, s.url, configFor(ws.dir, { browser: name }));
      await probe.goto(`${s.url}/later`);
      moved = true;
      await expect(probe.reload()).rejects.toThrow(AwayError);
      await probe.close();
      expect(other.log).toEqual([]);
    });

    it('do not take a failed look for an absent element', async () => {
      const s = await site({ '/': html('<p>Cart >> [Pay and more</p>') });
      const error = async (x: string) => (await play(s, `- goto: /\n- expect: ${x}`)).error;
      expect(await error('{ hidden: { css: "p[" } }')).toMatch(/not a valid target/);
      expect(await error('{ count: { target: { css: "p[" }, is: 0 } }')).toMatch(/not a valid target/);
      expect(await error('{ visible: "Cart >> [Pay" }')).toBeUndefined();
      expect(await error('{ hidden: "Cart >> [Pay" }')).toMatch(/to be hidden/);
      expect(await error('{ hidden: "Cart >> [Nothing" }')).toBeUndefined();
    });

    it.runIf(name === 'chromium')('do not take a crashed page for an empty one', async () => {
      const s = await site({
        '/': html(`<p>Error</p><button onclick="fetch('/crash')">Count</button>`),
        '/crash': (_, r) => {
          r.end();
          const page = browser.contexts().at(-1)?.pages()[0];
          void page?.goto('chrome://crash').catch(() => {});
        },
      });
      const r = await play(s, '- click: Count\n- expect: { hidden: Error }');
      expect(r.error).toMatch(/crashed/);
    });

    it('notice errors next to stopped calls, and lost requests', async () => {
      const away = 'http://localhost:9/collect';
      const s = await site({
        '/bug': html(
          `<button onclick="fetch('${away}', { method: 'POST' }).catch(() => {}); setTimeout(() => { throw new Error('broken') })">Count</button>`,
        ),
        '/lost': html(`<button onclick="fetch('/break').catch(() => {})">Count</button>`),
        '/fine': html(`<button onclick="fetch('${away}', { method: 'POST' }).catch(() => {})">Count</button>`),
        '/break': (q) => q.socket.destroy(),
      });
      const error = async (path: string, before = '') =>
        (await play(s, `- goto: ${path}\n${before}- click: Count\n- expect: { noErrors: true }`)).error;
      expect(await error('/bug')).toMatch(/Expected no errors.*broken/);
      expect(await error('/lost')).toMatch(/Expected no errors.*did not complete/);
      expect(await error('/lost', '- offline: true\n')).toBeUndefined();
      expect(await error('/fine')).toBeUndefined();
    });

    it('never heal an expectation, and keep secrets out of their memory', async () => {
      const s = await site({
        '/': html(
          `<label>Code <input oninput="o.textContent = 'You typed ' + this.value"></label><section><p id="o"></p><button onclick="this.className = 'a'">Count</button></section>`,
        ),
      });
      const secret = 'tangerine-4711';
      const save = process.env.CI;
      delete process.env.CI;
      try {
        const steps = '- fill: { target: Code, value: "${env.CORESWEEP_CODE}" }\n- click: Count';
        expect((await play(s, steps, { env: { CORESWEEP_CODE: secret }, file: 'mem.yaml' })).error).toBeUndefined();
      } finally {
        if (save !== undefined) process.env.CI = save;
      }
      const file = join(ws.dir, 'scenarios', '.memory', 'mem.yaml.json');
      expect(existsSync(file)).toBe(true);
      const text = readFileSync(file, 'utf8');
      expect(text).toContain('Count');
      expect(text).not.toContain(secret);

      const print = Object.values(JSON.parse(text) as Record<string, { name: string }>).find((p) => p.name === 'Count');
      mkdirSync(join(ws.dir, 'scenarios', '.memory'), { recursive: true });
      const memory = { '0:expect visible "Total"': print, '0:click "Total"': print };
      writeFileSync(join(ws.dir, 'scenarios', '.memory', 'heal.yaml.json'), JSON.stringify(memory));
      expect((await play(s, '- expect: { visible: Total }', { file: 'heal.yaml' })).error).toMatch(/was not found/);
      expect((await play(s, '- click: Total', { file: 'heal.yaml' })).healed).toHaveLength(1);
    });
  });
});
