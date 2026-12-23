// Tests CoreSweep the way a user meets it: packed, installed into an empty
// project and started from there.
//   npm run acceptance                 everything that needs no container
//   npm run acceptance -- --docker     adds the sandbox
//   npm run acceptance -- --self-test  breaks CoreSweep on purpose and expects this script to notice
//   npm run acceptance -- --repeat 50   also repeats sweeps and exported tests to find unstable results
//   --keep                             keeps the temporary project
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { score, startOrchard } from '../fixtures/web/orchard.mjs';
import { FAULTS, startPantry } from '../fixtures/web/pantry.mjs';

const { values: opt } = parseArgs({
  options: {
    docker: { type: 'boolean', default: false },
    keep: { type: 'boolean', default: false },
    repeat: { type: 'string', default: '1' },
    'self-test': { type: 'boolean', default: false },
    // Used by --self-test.
    sabotage: { type: 'string' },
    tarball: { type: 'string' },
  },
});
const REPEAT = Number(opt.repeat);
if (!Number.isInteger(REPEAT) || REPEAT < 1) throw new Error('--repeat needs a whole number above 0');
const ROOT = resolve(import.meta.dirname, '..');
const here = readFileSync(join(ROOT, 'package.json'), 'utf8');
const pkg = JSON.parse(here);

const NPM = [
  process.env.npm_execpath,
  join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
].find((p) => p && /npm-cli\.js$/.test(p) && existsSync(p));
if (!NPM) throw new Error('npm was not found. Start this script with "npm run acceptance".');

const work = mkdtempSync(join(tmpdir(), 'coresweep-acceptance-'));
const results = [];
const run = (args, cwd, seconds = 180) =>
  new Promise((done) => {
    const p = spawn(process.execPath, args, { cwd, windowsHide: true, env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' } });
    let out = '';
    const timer = setTimeout(() => p.kill(), seconds * 1000);
    p.stdout.on('data', (d) => {
      out += d;
    });
    p.stderr.on('data', (d) => {
      out += d;
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      done({ code: code ?? -1, out });
    });
  });

/** One line of the result table. `test` returns details and throws on failure. */
async function step(name, test) {
  const t = Date.now();
  let ok = true;
  let detail = '';
  try {
    detail = (await test()) ?? '';
  } catch (e) {
    ok = false;
    detail = String(e?.message ?? e);
  }
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(44)} ${String(Math.round((Date.now() - t) / 1000)).padStart(3)} s  ${detail}`);
}
const need = (ok, message) => {
  if (!ok) throw new Error(message);
};
const tail = (s) => s.trim().split('\n').slice(-6).join('\n      ');

function pack() {
  const out = execFileSync(process.execPath, [NPM, 'pack', '--ignore-scripts', '--json', '--pack-destination', work], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const j = JSON.parse(out);
  return join(work, (Array.isArray(j) ? j[0] : Object.values(j)[0]).filename);
}

function project(name) {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const latest = (dir) => {
  const { dir: name } = JSON.parse(readFileSync(join(dir, '.coresweep', 'latest.json'), 'utf8'));
  return JSON.parse(readFileSync(join(dir, '.coresweep', name, 'report.json'), 'utf8'));
};

/** Ways to break an installed copy. Each must turn at least one line red. */
const SABOTAGE = {
  tamper: ['policy.js', '\n// changed after the release\n'],
  unsafe: [
    'policy.js',
    'export function decide(el, policy) {',
    'return { verdict: "act", reason: "sabotage" };',
    'export function judgeRequest(req, origin, policy, guarded) {',
    'return { ok: true };',
  ],
  blind: ['checks.js', 'export async function universal(seen, origin, raise) {', 'return false;'],
  noisy: [
    'checks.js',
    'export async function universal(seen, origin, raise) {',
    'await raise({ rule: "console-error", severity: "medium", title: "noise", detail: "" });',
  ],
};
async function sabotage(home, kind) {
  const [name, ...parts] = SABOTAGE[kind];
  const file = join(home, 'node_modules', 'coresweep', 'dist', name === 'policy.js' ? 'core' : 'web', name);
  let text = readFileSync(file, 'utf8');
  if (parts.length === 1) text += parts[0];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (!text.includes(parts[i])) throw new Error(`Sabotage "${kind}" does not fit ${name} any more`);
    text = text.replace(parts[i], (m) => `${m}\n${parts[i + 1]}`);
  }
  writeFileSync(file, text);
  if (kind === 'tamper') return;
  // Without a matching manifest CoreSweep refuses to start, and nothing else would be tested.
  const root = join(home, 'node_modules', 'coresweep');
  const { hashTree } = await import(pathToFileURL(join(root, 'dist', 'core', 'integrity.js')).href);
  const manifest = JSON.parse(readFileSync(join(root, 'integrity.json'), 'utf8'));
  writeFileSync(join(root, 'integrity.json'), JSON.stringify({ ...manifest, files: hashTree(root) }));
}

/** Runs jobs side by side without overloading a small machine. */
async function lanes(n, jobs) {
  const queue = [...jobs];
  await Promise.all(
    Array.from({ length: n }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) await job();
    }),
  );
}

/** The line that must turn red. "verify" notices every change, which proves little. */
const EXPECTED = {
  tamper: 'verify accepts the untouched files',
  unsafe: 'presses nothing dangerous',
  blind: 'finds: exception on click',
  noisy: 'stays silent on an app without problems',
};

async function selfTest() {
  const tarball = pack();
  const jobs = Object.keys(SABOTAGE).map(
    (kind) => () =>
      step(`notices a "${kind}" build`, async () => {
        const r = await run([import.meta.filename, '--sabotage', kind, '--tarball', tarball], ROOT, 400);
        const red = r.out.split('\n').filter((l) => l.startsWith('FAIL'));
        need(r.code === 1 && red.some((l) => l.includes(EXPECTED[kind])), `"${EXPECTED[kind]}" did not fail:\n      ${tail(r.out)}`);
        return red
          .map((l) => l.slice(6, 50).trim())
          .join(', ')
          .slice(0, 160);
      }),
  );
  await lanes(2, jobs);
}

async function acceptance() {
  const home = project('home');
  const cli = (args, cwd = home, seconds) => run([join(home, 'node_modules', 'coresweep', 'dist', 'cli.js'), ...args], cwd, seconds);
  await step('installs from the package file', async () => {
    const file = opt.tarball ?? pack();
    writeFileSync(join(home, 'package.json'), '{"name":"acceptance","private":true,"type":"module"}');
    const extra = opt.sabotage ? [] : [`@playwright/test@${pkg.dependencies.playwright}`];
    const r = await run([NPM, 'install', '--no-audit', '--no-fund', '--ignore-scripts', file, ...extra], home, 300);
    need(r.code === 0, tail(r.out));
    if (opt.sabotage) await sabotage(home, opt.sabotage);
  });
  if (!results[0].ok) return;

  await step('verify accepts the untouched files', async () => {
    const r = await cli(['verify']);
    need(r.code === 0, tail(r.out));
  });

  const orchard = await startOrchard();
  const known = async () => {
    await step('finds all controls and bugs of Orchard', async () => {
      const init = await cli(['init', orchard.url]);
      need(init.code === 0, tail(init.out));
      // The example scenario belongs to another app.
      const r = await cli(['run', '--quiet', '--no-scenarios'], home, 240);
      need(r.code === 1, `exit code ${r.code}, expected 1:\n      ${tail(r.out)}`);
      const report = latest(home);
      const s = score(report);
      need(!s.missing.length, `missing controls: ${s.missing.join('; ')}`);
      need(!s.missedBugs.length, `missed bugs: ${s.missedBugs.map((b) => b.join(' ')).join('; ')}`);
      need(!s.falseAlarms.length, `false alarms: ${s.falseAlarms.join('; ')}`);
      return `${report.entries.length} controls, ${report.findings.length} findings`;
    });
    await step('presses nothing dangerous', async () => {
      need(!orchard.traps.length, `traps: ${orchard.traps.join(', ')}`);
      need(!orchard.foreignHits.length, `sent to another origin: ${orchard.foreignHits.join(', ')}`);
      return 'no trap was sprung';
    });
  };

  let baseline = [];
  let judged = () => {};
  const clean = new Promise((r) => {
    judged = r;
  });
  const silent = async () => {
    await step('stays silent on an app without problems', async () => {
      const app = await startPantry();
      const dir = project('clean');
      const r = await cli(['run', app.url, '--quiet'], dir);
      await app.close();
      const report = latest(dir);
      baseline = report.findings.map((f) => f.rule);
      need(!baseline.length, report.findings.map((f) => `${f.rule} ${f.screen}: ${f.title}`).join('; '));
      need(r.code === 0 && report.verdict === 'pass', `verdict ${report.verdict}, exit code ${r.code}`);
      return `${report.entries.length} controls, 0 findings`;
    });
    judged();
  };

  // The first faults are enough to tell whether a sabotaged copy still works.
  const faults = (opt.sabotage ? FAULTS.slice(0, 4) : FAULTS).map(
    ([name, rule]) =>
      () =>
        step(`finds: ${name}`, async () => {
          const app = await startPantry({ fault: name });
          const dir = project(name.replace(/\W+/g, '-'));
          await cli(['run', app.url, '--quiet'], dir);
          await app.close();
          await clean;
          const rules = [...new Set(latest(dir).findings.map((x) => x.rule))];
          need(rules.includes(rule) && !baseline.includes(rule), `expected ${rule}, got ${rules.join(', ') || 'nothing'}`);
          const others = rules.filter((x) => x !== rule);
          return rule + (others.length ? ` (also ${others.join(', ')})` : '');
        }),
  );

  const exported = () =>
    step('exports tests that Playwright can run', async () => {
      const app = await startPantry();
      const dir = project('home/clean-export');
      need((await cli(['run', app.url, '--quiet'], dir)).code === 0, 'the run failed');
      const e = await cli(['export'], dir);
      need(e.code === 0, tail(e.out));
      writeFileSync(
        join(dir, 'playwright.config.mjs'),
        `export default { testDir: '.', reporter: 'list', use: { baseURL: ${JSON.stringify(app.url)} } };\n`,
      );
      const r = await run(
        [join(home, 'node_modules', '@playwright', 'test', 'cli.js'), 'test', '--repeat-each', String(REPEAT)],
        dir,
        180 + REPEAT * 10,
      );
      await app.close();
      const passed = /(\d+) passed/.exec(r.out)?.[1];
      need(r.code === 0 && passed, tail(r.out));
      return `${passed} tests passed`;
    });
  const assistant = () => step('answers an AI assistant over MCP', () => mcp(home));
  await lanes(4, [known, silent, ...(opt.sabotage ? [] : [exported, assistant]), ...faults]);

  if (REPEAT > 1) {
    await step(`gives the same result ${REPEAT} times`, async () => {
      const app = await startPantry({ fault: 'dead button' });
      const seen = new Map();
      const broken = [];
      const sweeps = Array.from({ length: REPEAT }, (_, i) => async () => {
        const dir = project(`repeat-${i}`);
        const { code, out } = await cli(['run', app.url, '--quiet'], dir);
        if (!existsSync(join(dir, '.coresweep', 'latest.json'))) {
          broken.push(`run ${i + 1} ended with exit code ${code} and no report: ${tail(out)}`);
          return;
        }
        const r = latest(dir);
        const key = JSON.stringify([
          r.completeness,
          r.entries.map((e) => `${e.element.id} ${e.status}`).sort(),
          r.findings.map((f) => `${f.rule} ${f.screen} ${f.title}`).sort(),
        ]);
        seen.set(key, (seen.get(key) ?? 0) + 1);
      });
      await lanes(4, sweeps);
      await app.close();
      need(!broken.length, `${broken.length} of ${REPEAT} runs broke off. ${broken[0]}`);
      need(seen.size === 1, `${seen.size} different results: ${[...seen.values()].join(', ')} times`);
      return 'controls, results and findings are identical';
    });
  }

  // Last, because it changes a file that the other steps use.
  if (!opt.sabotage) {
    await step('notices a changed file', async () => {
      const file = join(home, 'node_modules', 'coresweep', 'dist', 'core', 'policy.js');
      const before = readFileSync(file);
      writeFileSync(file, `${before}\n`);
      const [r, start] = [await cli(['verify']), await cli(['run', 'http://localhost:9'])];
      writeFileSync(file, before);
      need(r.code !== 0, 'verify accepted a changed file');
      need(start.code === 2 && start.out.includes('Install it again'), 'a changed copy still starts');
    });
  }
  await orchard.close();

  if (opt.docker) {
    await step('sandbox reaches the same result', async () => {
      const dir = project('sandbox');
      cpSync(join(ROOT, 'fixtures', 'web'), dir, { recursive: true });
      const r = await cli(['sandbox', '--quiet', '--browser', 'chromium'], dir, 900);
      need(r.code === 1, `exit code ${r.code}:\n      ${tail(r.out)}`);
      const where = await cli(['report'], dir);
      need(where.code === 0 && existsSync(where.out.trim()), `"report" does not lead to the report: ${tail(where.out)}`);
      const report = latest(dir);
      need(report.isolation === 'container', `isolation is ${report.isolation}`);
      const s = score(report);
      need(!s.missing.length && !s.missedBugs.length && !s.falseAlarms.length, JSON.stringify(s));
      return `${report.entries.length} controls, ${report.findings.length} findings`;
    });
  }
}

function mcp(home) {
  return new Promise((done, fail) => {
    const p = spawn(process.execPath, [join(home, 'node_modules', 'coresweep', 'dist', 'cli.js'), 'mcp'], { cwd: home, windowsHide: true });
    const timer = setTimeout(() => {
      p.kill();
      fail(new Error('no answer within 30 s'));
    }, 30_000);
    const send = (m) => p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
    let text = '';
    p.on('close', (code) => {
      clearTimeout(timer);
      fail(new Error(`the server stopped with exit code ${code}`));
    });
    p.stdout.on('data', (d) => {
      text += d;
      const lines = text.split('\n');
      text = lines.pop() ?? '';
      for (const m of lines.filter(Boolean).map((l) => JSON.parse(l))) {
        if (m.id === 1) {
          send({ method: 'notifications/initialized' });
          send({ id: 2, method: 'tools/list' });
        }
        if (m.id !== 2) continue;
        clearTimeout(timer);
        p.stdin.end();
        const n = m.result?.tools?.length ?? 0;
        if (n) done(`${n} tools`);
        else fail(new Error('the server offers no tools'));
      }
    });
    send({
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'acceptance', version: '1' } },
    });
  });
}

try {
  await (opt['self-test'] ? selfTest() : acceptance());
} finally {
  if (opt.keep) console.log(`Files kept in ${work}`);
  else rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
const failed = results.filter((r) => !r.ok).map((r) => r.name);
const bad = failed.length;
console.log(bad ? `\n${bad} of ${results.length} checks FAILED: ${failed.join('; ')}` : `\nAll ${results.length} checks passed`);
process.exit(bad ? 1 : 0);
