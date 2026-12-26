#!/usr/bin/env node
import './harden.js';
import { appendFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import {
  connectEditor,
  doctor,
  EDITORS,
  type Editor,
  exportTests,
  initProject,
  latestDir,
  readReport,
  readRun,
  requireIntact,
  verifyInstall,
} from './commands.js';
import {
  approvedTarget,
  approvePolicy,
  authorizedHosts,
  authorizeHost,
  ConfigError,
  isApproved,
  loadConfig,
  loosened,
  policyHash,
  requireApproval,
} from './config.js';
import { line, plain, redact, secretsIn } from './core/redact.js';
import { type Report, STATUSES } from './core/schema.js';
import { compare } from './export.js';
import { VERSION } from './version.js';

const HELP = `CoreSweep ${VERSION}: end-to-end tests that account for every control

Usage: coresweep <command> [options]

Testing
  run [url]              explore the app, then run the saved scenarios
  test [url]             run only the saved scenarios
  mobile                 test the app configured under "mobile"
  sandbox                run app and browser in containers without internet access
  report                 print where the latest report is
  compare <a> <b>        compare two run directories
  export                 write Playwright tests from scenarios and the latest run

Setup
  init [url]             create configuration, example scenario and editor setup
  connect <editor>       ${EDITORS.join(', ')}
  doctor                 check browsers, containers and mobile tools
  setup <android|ios>    install the pinned mobile driver
  device <start|stop>    control the private Android emulator
  authorize <host>       confirm that you may test a remote host

Security and integration
  approve [url]          agree to a project configuration that loosens the safety policy
  verify                 compare the installed files with the release manifest
  mcp                    serve AI assistants over stdio

Options for run, test and mobile
  --browser <name>       chromium, firefox, webkit or all
  --minutes <n>          time budget
  --tag <name>           only scenarios with this tag
  --no-scenarios         skip saved scenarios
  --headed               show the browser
  --quiet                print only the result
  --help, --version

Options for sandbox
  --image <name>         start this image as the app
  --dockerfile <path>    build the app from this file (default: Dockerfile)
  --port <n>             port the app listens on (default: 3000)
  --allow-host <host>    let the app reach one host, repeatable

Exit codes: 0 passed, 1 problems found or incomplete, 2 could not run
`;

const summary = (r: Report, dir: string): string => {
  const lines = [
    `\n${r.verdict.toUpperCase()}  ${r.entries.length} controls on ${r.screens.length} screens, coverage ${r.completeness}, ${(r.durationMs / 1000).toFixed(1)} s`,
  ];
  const counts = STATUSES.filter((s) => r.counts[s]).map((s) => `${s} ${r.counts[s]}`);
  if (counts.length) lines.push(counts.join('  '));
  for (const g of r.gaps.slice(0, 5)) lines.push(`  ${g}`);
  if (r.gaps.length > 5) lines.push(`  ${r.gaps.length - 5} more screens or scenarios were not tested`);
  for (const f of r.findings.slice(0, 15)) lines.push(`  ${f.severity.padEnd(8)} ${f.rule.padEnd(22)} ${f.screen}  ${f.title}`);
  if (r.findings.length > 15) lines.push(`  ${r.findings.length - 15} more in the report`);
  const failed = r.scenarios.filter((s) => s.status === 'failed');
  if (r.scenarios.length) lines.push(`Scenarios: ${r.scenarios.length - failed.length} passed, ${failed.length} failed`);
  for (const s of r.scenarios) for (const h of s.healed) lines.push(`  healed in "${s.name}": ${h}`);
  // Inside the sandbox the project is mounted at /work; print the real path.
  const project = process.env.CORESWEEP_PROJECT;
  lines.push(`Report: ${project ? join(dir, 'report.html').replace(/^\/work/, () => project) : join(dir, 'report.html')}`);
  return lines.map((l, i) => (i ? line(l) : plain(l))).join('\n');
};

/** Tells the GitHub action which directories this run has made. */
const announce = (cwd: string, dir: string): void => {
  const list = process.env.CORESWEEP_RUN_LIST;
  if (list) appendFileSync(list, `${relative(cwd, dir).replaceAll('\\', '/')}\n`);
};

async function main(argv: string[]): Promise<number> {
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      browser: { type: 'string' },
      minutes: { type: 'string' },
      tag: { type: 'string' },
      'no-scenarios': { type: 'boolean' },
      headed: { type: 'boolean' },
      quiet: { type: 'boolean' },
      image: { type: 'string' },
      dockerfile: { type: 'string' },
      port: { type: 'string' },
      'allow-host': { type: 'string', multiple: true },
      window: { type: 'boolean' },
      editor: { type: 'string', multiple: true },
    },
  });
  const [cmd, ...args] = positionals;
  const cwd = process.cwd();
  if (v.version) {
    console.log(VERSION);
    return 0;
  }
  if (v.help || !cmd) {
    console.log(HELP);
    return v.help ? 0 : 2;
  }
  const log = (l: string) => {
    if (!v.quiet) console.log(line(redact(l, secretsIn(process.env))));
  };
  const minutes = v.minutes === undefined ? undefined : Number(v.minutes);
  if (minutes !== undefined && !(minutes > 0)) throw new ConfigError('--minutes needs a positive number');
  const load = (extra: Record<string, unknown> = {}) => {
    const c = loadConfig(cwd, extra);
    if (minutes) c.budget.maxMinutes = minutes;
    return c;
  };
  /** For commands that operate an app. */
  const loadApproved = (extra: Record<string, unknown> = {}) => {
    const c = load(extra);
    requireApproval(cwd, c);
    return c;
  };

  if (['run', 'test', 'mobile', 'sandbox', 'mcp'].includes(cmd)) requireIntact();
  switch (cmd) {
    case 'run':
    case 'test': {
      const { runWeb } = await import('./run.js');
      const browsers = v.browser === 'all' ? ['chromium', 'firefox', 'webkit'] : [v.browser];
      let code = 0;
      for (const b of browsers) {
        const c = loadApproved({ ...(args[0] ? { url: args[0] } : {}), ...(b ? { browser: b } : {}) });
        const { report, dir } = await runWeb(c, {
          authorized: authorizedHosts(),
          explore: cmd === 'run',
          scenarios: !v['no-scenarios'],
          headed: v.headed ?? false,
          tag: v.tag,
          log,
        });
        if (browsers.length > 1) console.log(`\n== ${b} ==`);
        console.log(summary(report, dir));
        announce(cwd, dir);
        if (report.verdict !== 'pass') code = 1;
      }
      return code;
    }
    case 'mobile': {
      const { runMobile } = await import('./mobile/run.js');
      const { report, dir } = await runMobile(loadApproved(), { scenarios: !v['no-scenarios'], tag: v.tag, log });
      console.log(summary(report, dir));
      announce(cwd, dir);
      return report.verdict === 'pass' ? 0 : 1;
    }
    case 'sandbox': {
      const { runSandbox } = await import('./sandbox/run.js');
      return runSandbox(
        cwd,
        loadApproved(),
        {
          image: v.image,
          dockerfile: v.dockerfile,
          port: Number(v.port ?? 3000),
          allowHosts: v['allow-host'] ?? [],
          minutes,
          browser: v.browser,
        },
        log,
      );
    }
    case 'egress-proxy': {
      const { startProxy } = await import('./sandbox/proxy.js');
      await startProxy(Number(v.port ?? 8080), v['allow-host'] ?? [], '0.0.0.0', log);
      return new Promise<number>(() => {});
    }
    case 'report':
      console.log(line(join(latestDir(load()), 'report.html')));
      return 0;
    case 'compare': {
      if (args.length !== 2) throw new ConfigError('compare needs two run directories');
      const c = compare(...(args.map((a) => readReport(join(resolve(a), 'report.json'))) as [Report, Report]));
      console.log(`New findings: ${c.newFindings.length}`);
      for (const f of c.newFindings) log(`  ${f.severity} ${f.rule} ${f.screen}  ${f.title}`);
      console.log(
        `Fixed findings: ${c.fixedFindings.length}\nControls gone: ${c.lostControls.length}\nControls added: ${c.newControls.length}`,
      );
      for (const l of c.lostControls) log(`  gone: ${l}`);
      return c.newFindings.length ? 1 : 0;
    }
    case 'export': {
      const c = load();
      let report: Report | undefined;
      try {
        report = readRun(c.output, latestDir(c));
      } catch {
        /* scenarios alone are fine */
      }
      const files = exportTests(cwd, c, report);
      console.log(files.length ? files.map(line).join('\n') : 'Nothing to export yet.');
      return 0;
    }
    case 'init': {
      const editors = (v.editor ?? []).map(asEditor);
      for (const l of initProject(cwd, args[0], editors)) console.log(line(l));
      if (!editors.length) console.log(`Connect an assistant with: coresweep connect <${EDITORS.join('|')}>`);
      return 0;
    }
    case 'connect':
      console.log(connectEditor(cwd, asEditor(args[0] ?? '')));
      return 0;
    case 'doctor': {
      const checks = await doctor();
      for (const c of checks) console.log(`${c.ok ? 'ok     ' : 'missing'} ${c.needed.padEnd(8)} ${c.name}: ${c.detail}`);
      return checks.some((c) => !c.ok && c.needed === 'always') || !checks.some((c) => c.needed === 'web' && c.ok) ? 1 : 0;
    }
    case 'setup': {
      const p = args[0];
      if (p !== 'android' && p !== 'ios') throw new ConfigError('setup needs "android" or "ios"');
      const { setupMobile } = await import('./mobile/tools.js');
      await setupMobile(p, console.log);
      console.log('Done.');
      return 0;
    }
    case 'device': {
      const tools = await import('./mobile/tools.js');
      if (args[0] === 'start')
        console.log(
          `${await tools.startEmulator({ window: v.window ?? false, ...(v.image ? { image: v.image } : {}) }, console.log)} is ready`,
        );
      else if (args[0] === 'stop') {
        if (!(await tools.stopEmulator())) {
          console.error('The emulator does not react. End its qemu process in the task manager.');
          return 2;
        }
      } else throw new ConfigError('device needs "start" or "stop"');
      return 0;
    }
    case 'authorize': {
      const host = args[0] ?? '';
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        console.error('authorize needs a person at a terminal. In CI set CORESWEEP_AUTHORIZED_HOSTS instead.');
        return 2;
      }
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question(
        `CoreSweep will click, type and submit forms on ${host}.\nOnly continue if you own this host or have written permission to test it.\nType the host name to confirm: `,
      );
      rl.close();
      if (answer.trim().toLowerCase() !== host.toLowerCase()) {
        console.error('The names do not match. Nothing was authorised.');
        return 2;
      }
      console.log(`${authorizeHost(host)} is authorised on this computer.`);
      return 0;
    }
    case 'approve': {
      const c = load(args[0] ? { url: args[0] } : {});
      const list = loosened(c);
      if (!list.length) {
        console.log('The configuration does not loosen the safety policy. There is nothing to approve.');
        return 0;
      }
      if (isApproved(cwd, c)) {
        console.log('This configuration is already approved.');
        return 0;
      }
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        console.error(`approve needs a person at a terminal. In CI set CORESWEEP_APPROVED_POLICY=${policyHash(c)} outside the repository.`);
        return 2;
      }
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question(
        plain(
          `The configuration of this project takes protection away:\n${[...list, ...approvedTarget(c)].map((l) => `  - ${line(l)}`).join('\n')}\nOnly continue if the app and its data are disposable.\nType "approve" to agree: `,
        ),
      );
      rl.close();
      if (answer.trim().toLowerCase() !== 'approve') {
        console.error('Nothing was approved.');
        return 2;
      }
      approvePolicy(cwd, c);
      console.log(
        'Approved for this project and this app on this computer. Another app or any further loosening has to be approved again.',
      );
      return 0;
    }
    case 'verify': {
      const r = await verifyInstall();
      if (r.ok) console.log('All installed files match the release manifest.');
      else {
        for (const k of ['changed', 'missing', 'added'] as const) for (const f of r[k]) console.log(line(`${k}: ${f}`));
        if (r.toolsChanged) console.log('changed: MCP tool definitions');
      }
      console.log('This is a self-check. SECURITY.md describes how to check where the package came from.');
      return r.ok ? 0 : 1;
    }
    case 'mcp': {
      const { serve } = await import('./mcp.js');
      serve(cwd);
      return new Promise<number>(() => {});
    }
    default:
      console.error(`Unknown command "${cmd}".\n\n${HELP}`);
      return 2;
  }
}

function asEditor(name: string): Editor {
  if ((EDITORS as readonly string[]).includes(name)) return name as Editor;
  throw new ConfigError(`Unknown editor "${name}". Choose one of: ${EDITORS.join(', ')}`);
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    console.error(plain(e instanceof Error ? e.message : String(e)));
    process.exitCode = 2;
  },
);
