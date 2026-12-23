import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reportSchema } from '../../src/core/schema.js';
import { plan } from '../../src/sandbox/run.js';
import { VERSION } from '../../src/version.js';
import { configFor, score, workspace } from './helpers.js';

const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8', timeout: 60_000 });

const browsers = (process.env.CORESWEEP_TEST_BROWSERS ?? 'chromium,firefox,webkit').split(',');

/** Needs a container engine: CORESWEEP_TEST_DOCKER=1 npm run test:e2e */
describe.runIf(process.env.CORESWEEP_TEST_DOCKER === '1')('container sandbox', () => {
  const ws = workspace();
  let out = '';
  beforeAll(() => {
    cpSync('fixtures/web', join(ws.dir), { recursive: true });
    const r = spawnSync(
      process.execPath,
      [
        resolve('dist/cli.js'),
        'sandbox',
        '--browser',
        browsers.length > 1 ? 'all' : (browsers[0] ?? 'chromium'),
        '--minutes',
        '10',
        '--quiet',
      ],
      { cwd: ws.dir, encoding: 'utf8', timeout: 1_500_000 },
    );
    out = r.stdout + r.stderr;
  }, 1_520_000);
  afterAll(() => ws.dispose());

  it.each(browsers)('sweeps the app in %s without internet access', (browser) => {
    const root = join(ws.dir, '.coresweep');
    const reports = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => reportSchema.parse(JSON.parse(readFileSync(join(root, d.name, 'report.json'), 'utf8'))));
    const r = reports.find((x) => x.browser === browser);
    if (!r) throw new Error(`no ${browser} report:\n${out.slice(-3000)}`);
    expect(r.isolation).toBe('container');
    // A run that hit its time limit would explain a missed bug; rule it out first.
    expect(r.completeness).toBe('sampled');
    expect(score(r)).toEqual({ missing: [], missedBugs: [], falseAlarms: [] });
    expect(r.counts.pending).toBe(0);
  });

  it('removes its containers and networks', () => {
    expect(docker('ps', '-a', '--filter', 'name=coresweep-', '--format', '{{.Names}}').stdout.trim()).toBe('');
    expect(docker('network', 'ls', '--filter', 'label=coresweep=1', '--format', '{{.Name}}').stdout.trim()).toBe('');
  });

  it('really has no route out, no capabilities and no writable root', () => {
    const p = plan(
      `t${process.pid}`,
      `coresweep-runner:${VERSION}`,
      'unused',
      ws.dir,
      configFor(ws.dir, { output: join(ws.dir, '.coresweep') }),
      { port: 3000, allowHosts: [] },
    );
    execFileSync('docker', p.network);
    try {
      const image = p.runner.indexOf(`coresweep-runner:${VERSION}`);
      const probe = `
        const fs = require('node:fs'), net = require('node:net');
        const dial = (host, port) => new Promise((r) => { const s = net.connect({ host, port, timeout: 3000 }, () => r('open')); s.on('error', (e) => r(e.code)); s.on('timeout', () => { s.destroy(); r('timeout'); }); });
        const write = (f) => { try { fs.writeFileSync(f, 'x'); return 'written'; } catch (e) { return e.code; } };
        (async () => console.log(JSON.stringify({
          ip: await dial('1.1.1.1', 443), host: await dial('host.docker.internal', 445), root: write('/x'), project: write('/work/x'), output: write('/work/.coresweep/probe'),
          uid: process.getuid(), caps: /CapEff:\\s*(\\w+)/.exec(fs.readFileSync('/proc/self/status', 'utf8'))[1], noNewPrivs: /NoNewPrivs:\\s*(\\d)/.exec(fs.readFileSync('/proc/self/status', 'utf8'))[1],
        })))();`;
      const r = docker(...p.runner.slice(0, image), '--entrypoint', 'node', `coresweep-runner:${VERSION}`, '-e', probe);
      const seen = JSON.parse(r.stdout || JSON.stringify({ error: r.stderr }));
      expect(seen).toMatchObject({ root: 'EROFS', project: 'EROFS', output: 'written', caps: '0000000000000000', noNewPrivs: '1' });
      expect(seen.uid).toBeGreaterThan(0);
      expect(seen.ip).not.toBe('open');
      expect(seen.host).not.toBe('open');
    } finally {
      docker('network', 'rm', p.net);
    }
  });
});
