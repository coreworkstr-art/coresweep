import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { routeKey, squash } from './core/identity.js';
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
import { AwayError, closeSoon, LateError, lacksSandbox, launch, NO_BROWSER_SANDBOX, Probe, within } from './web/session.js';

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

export const RUN_ID = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-[0-9a-f]{6}$/;

/** Where each run directory really was when it was made. */
const made = new Map<string, string>();

/** A run directory is always new, so nothing in it can be a link. */
export function newRunDir(output: string, id = newRunId()): string {
  mkdirSync(output, { recursive: true });
  const dir = resolve(output, id);
  try {
    mkdirSync(dir);
  } catch (e) {
    throw (e as NodeJS.ErrnoException).code === 'EEXIST' ? new TargetError(`The run directory exists already: ${dir}`) : e;
  }
  made.set(dir, realpathSync(dir));
  return dir;
}

export function finish(output: string, dir: string, report: Report): RunResult {
  if (made.get(dir) !== realpathSync(dir)) throw new TargetError(`The run directory was replaced during the run: ${dir}`);
  writeReports(report, dir);
  writeInside(output, 'latest.json', JSON.stringify({ dir: basename(dir) }), 'latest.json');
  return { report, dir };
}

export function assemble(
  base: Pick<Report, 'target' | 'platform' | 'browser' | 'isolation' | 'screens' | 'notes' | 'blockedRequests'> & {
    started: number;
    walled?: boolean;
    /** Known screens and scenarios that were not tested. */
    gaps?: string[];
  },
  ledger: Ledger,
  scenarios: ScenarioResult[],
  failOn: Config['failOn'],
  scenariosOnly: boolean,
): Report {
  const { started, walled, ...rest } = { gaps: [], ...base };
  const cut = Boolean(walled) || rest.gaps.length > 0;
  // Redact first, hash second: the chain covers exactly what is on disk.
  const known = secretsIn(process.env);
  const entries = redactDeep(ledger.entries(), known);
  const findings = redactDeep(ledger.findings(), known);
  const clean = redactDeep(scenarios, known);
  const verdict = scenariosOnly
    ? clean.some((s) => s.status === 'failed')
      ? 'fail'
      : cut
        ? 'incomplete'
        : 'pass'
    : verdictOf(entries, findings, clean, failOn, cut);
  const body = {
    ...redactDeep(rest, known),
    schemaVersion: 1 as const,
    tool: { name: 'coresweep' as const, version: VERSION },
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    verdict,
    completeness: scenariosOnly && !cut ? ('complete' as const) : completenessOf(entries, cut),
    counts: countStatuses(entries),
    entries,
    findings,
    scenarios: clean,
  };
  return reportSchema.parse({ ...body, chain: chainOf(body) });
}

/** Runs scenarios one after the other. Those that a cancelled run does not reach are gaps, never a pass. */
export async function runAll(
  list: { scenario: Scenario; file: string }[],
  signal: AbortSignal | undefined,
  run: (scenario: Scenario, file: string) => Promise<ScenarioResult>,
): Promise<{ results: ScenarioResult[]; gaps: string[] }> {
  const results: ScenarioResult[] = [];
  const gaps: string[] = [];
  for (const { scenario, file } of list) {
    try {
      if (signal?.aborted) throw new LateError('', true);
      results.push(await run(scenario, file));
    } catch (e) {
      if (e instanceof LateError && e.cancelled) gaps.push(`Scenario not completed: ${scenario.name} (run was cancelled)`);
      // One scenario must not take the report of all others with it.
      else {
        const error = squash(e instanceof Error ? e.message : String(e), 500);
        results.push({ name: scenario.name, file: basename(file), status: 'failed', durationMs: 0, healed: [], evidence: [], error });
      }
    }
  }
  return { results, gaps };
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
    let hangs = false;
    try {
      await within(Math.min(60_000, config.budget.maxMinutes * 60_000), 'The page', probe.goto(start.href), opts.signal);
    } catch (e) {
      // It answers, but its script never ends. That is a result about the app.
      hangs = e instanceof LateError && !e.cancelled;
      if (e instanceof AwayError)
        throw new TargetError(`${start.origin} redirects to ${e.landed}. If that is your app, use it as the target.`);
      // A cancelled run still gets its report, which says that nothing was tested.
      if (!hangs && !opts.signal?.aborted)
        throw new TargetError(`${start.origin} cannot be reached. Is the app running? (${String(e).split('\n')[0]})`);
    } finally {
      await probe.close();
    }

    const none = { screens: [], blocked: [], notes: [], gaps: [], walled: false };
    const result = hangs
      ? { ...none, gaps: [`Screen not tested: ${routeKey(start.href)} (it stopped responding while it was loaded)`] }
      : explore
        ? await new Explorer(browser, config, ledger, start.origin, dir, log, opts.signal).run(start.href)
        : none;
    if (hangs) result.gaps.push(...list.map(({ scenario }) => `Scenario not completed: ${scenario.name} (the app stopped responding)`));
    const scenarios = await runAll(hangs ? [] : list, opts.signal, (s, file) =>
      runScenario(s, file, {
        browser,
        config,
        origin: start.origin,
        outDir: dir,
        ledger,
        log,
        ...(opts.signal ? { signal: opts.signal } : {}),
      }),
    );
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
        gaps: [...result.gaps, ...scenarios.gaps],
      },
      ledger,
      scenarios.results,
      config.failOn,
      !explore,
    );
    return finish(config.output, dir, report);
  } finally {
    await closeSoon(browser);
  }
}
