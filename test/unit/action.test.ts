import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// Runs the shell steps of the GitHub action with a stand-in for the command line.

const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
const works = spawnSync(bash, ['-c', 'cat <(echo yes)'], { encoding: 'utf8', timeout: 10_000 }).stdout?.trim() === 'yes';
const steps = (parse(readFileSync('action.yml', 'utf8')) as { runs: { steps: { name?: string; run?: string }[] } }).runs.steps;
const script = (name: string): string => steps.find((s) => s.name === name)?.run ?? '';

const tmp = mkdtempSync(join(tmpdir(), 'coresweep-action-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;

/** `made` are the directories that the run names, `there` those that came with the checkout. */
function act(made: string[], there: string[] = [], prepare: (dir: string) => void = () => {}) {
  n += 1;
  const [dir, temp] = [join(tmp, `p${n}`), join(tmp, `t${n}`)];
  mkdirSync(temp, { recursive: true });
  const put = (d: string, text: string) => {
    mkdirSync(join(dir, d), { recursive: true });
    for (const f of ['report.md', 'report.json']) writeFileSync(join(dir, d, f), `${text}\n`);
  };
  mkdirSync(dir);
  for (const d of there) put(d, 'planted');
  prepare(dir);
  const cli = join(temp, 'cli.mjs');
  writeFileSync(
    cli,
    `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
for (const d of ${JSON.stringify(made)}) {
  mkdirSync(d, { recursive: true });
  for (const f of ['report.md', 'report.json']) writeFileSync(d + '/' + f, 'result\\n');
  appendFileSync(process.env.CORESWEEP_RUN_LIST, d + '\\n');
}
process.exitCode = 1;`,
  );
  const env = {
    PATH: process.env.PATH ?? '',
    RUNNER_TEMP: temp,
    GITHUB_OUTPUT: join(temp, 'output'),
    GITHUB_STEP_SUMMARY: join(temp, 'summary'),
    CLI: cli,
    COMMAND: 'run',
    BROWSER: 'chromium',
    MINUTES: '1',
    URL: '',
    START: '',
    DIRECTORY: 'app',
  };
  const run = (name: string) =>
    spawnSync(bash, ['-eo', 'pipefail', '-c', script(name)], { cwd: dir, env, encoding: 'utf8', timeout: 30_000 });
  const first = run('Remove links from the output directory');
  const second = run('Test');
  const text = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8') : '');
  return { dir, first: first.status, code: second.status, output: text(env.GITHUB_OUTPUT), summary: text(env.GITHUB_STEP_SUMMARY) };
}

describe('GitHub action', () => {
  it('has the steps that these tests run', () => {
    expect(script('Test')).toContain('CORESWEEP_RUN_LIST');
    expect(script('Remove links from the output directory')).toContain('find');
  });

  it.skipIf(!works)('publishes what the run has made and nothing from the checkout', () => {
    const r = act(['.coresweep/20260101-1-aaaaaa'], ['.coresweep/20250101-1-bbbbbb', '.coresweep/zzz']);
    expect(r).toMatchObject({ first: 0, code: 1, summary: 'result\n' });
    expect(r.output).toContain('app/.coresweep/20260101-1-aaaaaa/report.json');
    expect(r.output).not.toMatch(/bbbbbb|zzz/);
  });

  it.skipIf(!works)('finds the results in another output directory', () => {
    const r = act(['reports/ui/20260101-1-aaaaaa'], ['.coresweep/zzz']);
    expect(r).toMatchObject({ code: 1, summary: 'result\n' });
    expect(r.output).toContain('app/reports/ui/20260101-1-aaaaaa/report.json');
  });

  it.skipIf(!works)('publishes nothing when the run made nothing', () => {
    expect(act([], ['.coresweep/zzz'])).toMatchObject({ code: 1, output: '', summary: '' });
  });

  it.skipIf(!works)('ignores names that leave the project or start a new line of output', () => {
    const r = act(['../outside', '.coresweep/a%0Ab', '.coresweep/good']);
    expect(r.output.match(/report\.json/g)).toHaveLength(1);
    expect(r.output).toContain('app/.coresweep/good/report.json');
  });

  it.skipIf(!works)('removes links before anything can follow them', () => {
    const outside = join(tmp, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'keep.txt'), 'x');
    const whole = act([], [], (d) => symlinkSync(outside, join(d, '.coresweep'), 'junction'));
    expect(whole.first).toBe(0);
    expect(existsSync(join(whole.dir, '.coresweep'))).toBe(false);
    const part = act([], ['.coresweep/zzz'], (d) => symlinkSync(outside, join(d, '.coresweep', 'link'), 'junction'));
    expect(existsSync(join(part.dir, '.coresweep', 'link'))).toBe(false);
    expect(existsSync(join(part.dir, '.coresweep', 'zzz', 'report.md'))).toBe(true);
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
  });
});
