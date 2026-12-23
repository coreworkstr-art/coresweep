import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { chainOf, completenessOf, countStatuses, Ledger, verdictOf } from './core/ledger.js';
import { checkTarget } from './core/policy.js';
import { redactDeep, secretsIn } from './core/redact.js';
import { type Config, type Report, reportSchema, type ScenarioResult } from './core/schema.js';
import { inside, writeInside } from './files.js';
import { writeReports } from './report/index.js';
import { parseScenario, type Scenario } from './scenario/schema.js';
import { runScenario } from './scenario/web.js';
import { VERSION } from './version.js';
import { Explorer } from './web/explore.js';
import { lacksSandbox, launch, NO_BROWSER_SANDBOX, Probe } from './web/session.js';

export interface RunOptions {
  /** Hosts a person has authorised. Loopback never needs an entry. */
  authorized?: readonly string[];
  explore?: boolean;
  scenarios?: boolean;
  headed?: boolean;
  tag?: string | undefined;
  log?: (line: string) => void;
  signal?: AbortSignal;
  /** Directory name inside `output`. Defaults to a timestamp. */
  runId?: string;
}

export interface RunResult {
  report: Report;
  dir: string;
}

export class TargetError extends Error {}

export function loadScenarios(dir: string, tag?: string): { scenario: Scenario; file: string }[] {
  let names: string[];
  try {
    names = statSync(dir).isFile()
      ? ['']
      : readdirSync(dir)
          .filter((f) => /\.ya?ml$/.test(f))
          .sort();
  } catch {
    return [];
  }
  return names
    .map((n) => {
      const file = n ? join(dir, n) : dir;
      if (n) inside(dir, n, 'A scenario');
      return { file, scenario: parseScenario(readFileSync(file, 'utf8'), file) };
    })
    .filter(({ scenario }) => !tag || scenario.tags.includes(tag));
}

/** Sorts by time. The suffix keeps runs apart that start in the same second. */
export const newRunId = (): string => `${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}-${randomBytes(3).toString('hex')}`;

/** A run directory is always new, so nothing in it can be a link. */
export function newRunDir(output: string, id = newRunId()): string {
  mkdirSync(output, { recursive: true });
  const dir = resolve(output, id);
  try {
    mkdirSync(dir);
  } catch (e) {
    throw (e as NodeJS.ErrnoException).code === 'EEXIST' ? new TargetError(`The run directory exists already: ${dir}`) : e;
  }
  return dir;
}

export function finish(output: string, dir: string, report: Report): RunResult {
  writeReports(report, dir);
  writeInside(output, 'latest.json', JSON.stringify({ dir: basename(dir) }), 'latest.json');
  return { report, dir };
}

export function assemble(
  base: Pick<Report, 'target' | 'platform' | 'browser' | 'isolation' | 'screens' | 'notes' | 'blockedRequests'> & {
    started: number;
    walled?: boolean;
  },
  ledger: Ledger,
  scenarios: ScenarioResult[],
  failOn: Config['failOn'],
  scenariosOnly: boolean,
): Report {
  const { started, walled, ...rest } = base;
  // Redact first, hash second: the chain covers exactly what is on disk.
  const known = secretsIn(process.env);
  const entries = redactDeep(ledger.entries(), known);
  const findings = redactDeep(ledger.findings(), known);
  const clean = redactDeep(scenarios, known);
  const verdict = scenariosOnly
    ? clean.some((s) => s.status === 'failed')
      ? 'fail'
      : 'pass'
    : verdictOf(entries, findings, clean, failOn, walled);
  const body = {
    ...redactDeep(rest, known),
    schemaVersion: 1 as const,
    tool: { name: 'coresweep' as const, version: VERSION },
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    verdict,
    completeness: scenariosOnly ? ('complete' as const) : completenessOf(entries, walled),
    counts: countStatuses(entries),
    entries,
    findings,
    scenarios: clean,
  };
  return reportSchema.parse({ ...body, chain: chainOf(body) });
}

export async function runWeb(config: Config, opts: RunOptions = {}): Promise<RunResult> {
  if (!config.url) throw new TargetError('No URL given. Pass one on the command line or set "url" in coresweep.config.json.');
  const target = checkTarget(config.url, opts.authorized ?? []);
  if (!target.ok) throw new TargetError(target.reason);

  const started = Date.now();
  const log = opts.log ?? (() => {});
  const explore = opts.explore ?? true;
  const start = new URL(config.url);
  const ledger = new Ledger();
  const list = (opts.scenarios ?? true) ? loadScenarios(config.scenarios, opts.tag) : [];
  if (!explore && !list.length) throw new TargetError(`No scenarios found in ${config.scenarios}`);

  const browser = await launch(config, opts.headed);
  try {
    const dir = newRunDir(config.output, opts.runId);
    const probe = await Probe.open(browser, start.origin, config);
    try {
      await probe.goto(start.href);
      const landed = new URL(probe.page.url());
      if (landed.origin !== start.origin)
        throw new TargetError(`${start.origin} redirects to ${landed.origin}. Use that address as the target.`);
    } catch (e) {
      if (e instanceof TargetError) throw e;
      throw new TargetError(`${start.origin} cannot be reached. Is the app running? (${String(e).split('\n')[0]})`);
    } finally {
      await probe.close();
    }

    const result = explore
      ? await new Explorer(browser, config, ledger, start.origin, dir, log, opts.signal).run(start.href)
      : { screens: [], blocked: [], notes: [], walled: false };
    const scenarios: ScenarioResult[] = [];
    for (const { scenario, file } of list) {
      if (opts.signal?.aborted) break;
      scenarios.push(await runScenario(scenario, file, { browser, config, origin: start.origin, outDir: dir, ledger, log }));
    }
    const unique = new Map(
      result.blocked.map((b) => [`${b.method} ${b.url} ${b.reason}`, { method: b.method, url: b.url, reason: b.reason }]),
    );
    const report = assemble(
      {
        target: start.href,
        platform: 'web',
        browser: config.browser,
        isolation: process.env.CORESWEEP_ISOLATION === 'container' ? 'container' : 'local',
        screens: result.screens,
        notes: [...(lacksSandbox(browser) ? [NO_BROWSER_SANDBOX] : []), ...result.notes],
        blockedRequests: [...unique.values()],
        started,
        walled: result.walled,
      },
      ledger,
      scenarios,
      config.failOn,
      !explore,
    );
    return finish(config.output, dir, report);
  } finally {
    await browser.close();
  }
}
