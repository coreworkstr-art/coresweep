import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { PACKAGE_ROOT } from '../commands.js';
import { ConfigError, inside, loosened, policyHash } from '../config.js';
import type { Config } from '../core/schema.js';
import { engineEnv, program, startIn } from '../programs.js';
import { VERSION } from '../version.js';

export interface SandboxOptions {
  image?: string | undefined;
  dockerfile?: string | undefined;
  port: number;
  allowHosts: string[];
  minutes?: number | undefined;
  browser?: string | undefined;
}

// Not "app": that is a real top-level domain which browsers force to HTTPS.
const APP_HOST = 'app-under-test';
const LOCKDOWN = ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '512'];

/** Arguments for the three containers. Pure, so the restrictions can be tested. */
export function plan(id: string, runner: string, app: string, cwd: string, config: Config, o: SandboxOptions) {
  // Docker splits mount options at commas. The output path comes from the
  // project, so it could otherwise add options of its own.
  for (const path of [cwd, config.output])
    if (/[,"\r\n]/.test(path)) throw new ConfigError(`The sandbox cannot mount a path that contains commas or quotes: ${path}`);
  const net = `coresweep-${id}`;
  const proxied = o.allowHosts.length > 0;
  // On Linux bind mounts keep their owner, so the runner takes the caller's id.
  const uid = process.platform === 'linux' ? process.getuid?.() || 1001 : 1001;
  const output = `/work/${relative(cwd, resolve(cwd, config.output)).replaceAll('\\', '/')}`;
  const url = `http://${APP_HOST}:${o.port}${config.url ? new URL(config.url).pathname : '/'}`;
  const proxyEnv = proxied
    ? ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'].flatMap((k) => ['-e', `${k}=http://proxy:8080`])
    : [];
  // Values for scenarios. Docker takes them from its own environment, so they stay out of the command line.
  const passed = Object.keys(process.env).filter((k) =>
    /^CORESWEEP_(?!HOME$|AUTHORIZED_HOSTS$|APPROVED_POLICY$|ISOLATION$|PROJECT$|RUN_LIST$|APPIUM_SERVER$)\w+$/.test(k),
  );
  return {
    net,
    passed,
    names: { app: `${net}-app`, ready: `${net}-ready`, proxy: `${net}-proxy`, runner: `${net}-runner` },
    // An internal network has no route to the internet or to the host.
    network: ['network', 'create', '--internal', '--label', 'coresweep=1', net],
    // No --rm: the output of an app that stops at once is still needed.
    app: [
      'run',
      '-d',
      '--name',
      `${net}-app`,
      '--network',
      net,
      '--network-alias',
      APP_HOST,
      ...LOCKDOWN,
      '--cap-add',
      'CHOWN',
      '--cap-add',
      'SETUID',
      '--cap-add',
      'SETGID',
      '--memory',
      '2g',
      '-e',
      `PORT=${o.port}`,
      '-e',
      'HOST=0.0.0.0',
      ...proxyEnv,
      app,
    ],
    proxy: proxied
      ? [
          'run',
          '-d',
          '--rm',
          '--name',
          `${net}-proxy`,
          '--network',
          net,
          '--network-alias',
          'proxy',
          ...LOCKDOWN,
          '--read-only',
          '--memory',
          '256m',
          runner,
          'egress-proxy',
          '--port',
          '8080',
          ...o.allowHosts.flatMap((h) => ['--allow-host', h]),
        ]
      : undefined,
    runner: [
      'run',
      '--rm',
      '--name',
      `${net}-runner`,
      '--network',
      net,
      ...LOCKDOWN,
      '--read-only',
      '--tmpfs',
      '/tmp:rw,nosuid,size=1g',
      '--tmpfs',
      `/home/pwuser:rw,nosuid,size=512m,uid=${uid}`,
      '--user',
      String(uid),
      '--shm-size',
      '1g',
      '--memory',
      '4g',
      '--mount',
      `type=bind,source=${cwd},target=/work,readonly`,
      '--mount',
      `type=bind,source=${resolve(cwd, config.output)},target=${output}`,
      '-w',
      '/work',
      '-e',
      'HOME=/home/pwuser',
      '-e',
      'CORESWEEP_ISOLATION=container',
      '-e',
      `CORESWEEP_AUTHORIZED_HOSTS=${APP_HOST}`,
      '-e',
      'CI=1',
      // The person's approval is stored on the host, where the container cannot see it.
      // It names the address, and in here the app has another one.
      ...(loosened(config).length ? ['-e', `CORESWEEP_APPROVED_POLICY=${policyHash({ ...config, url })}`] : []),
      '-e',
      `CORESWEEP_PROJECT=${cwd}`,
      ...passed.flatMap((k) => ['-e', k]),
      runner,
      'run',
      url,
      ...(o.minutes ? ['--minutes', String(o.minutes)] : []),
      ...(o.browser ? ['--browser', o.browser] : []),
    ],
  };
}

const NO_DOCKER = 'Docker was not found. Install it, or use "coresweep run" with a local browser.';

/** `env`: names of variables that only this one command may see. */
function docker(args: string[], quiet = true, env: string[] = []): Promise<{ code: number; out: string }> {
  return new Promise((done, reject) => {
    const file = program('docker');
    if (!file) throw new ConfigError(NO_DOCKER);
    const p = spawn(file, args, {
      cwd: startIn(file),
      env: engineEnv(Object.fromEntries(env.map((k) => [k, process.env[k] ?? '']))),
      stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      windowsHide: true,
    });
    let out = '';
    p.stdout?.on('data', (d) => {
      out += d;
    });
    p.stderr?.on('data', (d) => {
      out += d;
    });
    p.on('error', () => reject(new ConfigError(NO_DOCKER)));
    p.on('close', (code) => done({ code: code ?? 1, out }));
  });
}

const must = async (args: string[], what: string, quiet = true): Promise<string> => {
  const r = await docker(args, quiet);
  if (r.code) throw new Error(`${what} failed:\n${r.out.trim().split('\n').slice(-15).join('\n')}`);
  return r.out.trim();
};

export async function runSandbox(cwd: string, config: Config, o: SandboxOptions, log: (l: string) => void): Promise<number> {
  if (!o.image && !o.dockerfile && !existsSync(join(cwd, 'Dockerfile')))
    throw new ConfigError('Tell CoreSweep how to start the app: --image <name>, --dockerfile <path>, or a Dockerfile in this directory.');
  for (const h of o.allowHosts) if (!/^[a-z0-9.-]+$/i.test(h)) throw new ConfigError(`--allow-host needs a bare host name, got ${h}`);
  if (o.image?.startsWith('-')) throw new ConfigError('Invalid image name');
  if (!Number.isInteger(o.port) || o.port < 1 || o.port > 65535) throw new ConfigError('--port needs a number between 1 and 65535');
  if ((await docker(['info'])).code)
    throw new ConfigError('The container engine is not running. Start Docker, or use "coresweep run" with a local browser.');
  mkdirSync(resolve(config.output), { recursive: true });

  const id = randomBytes(4).toString('hex');
  const runner = `coresweep-runner:${VERSION}`;
  if ((await docker(['image', 'inspect', runner])).code) {
    log('Building the runner image (first use only)');
    await must(
      ['build', '-t', runner, '-f', join(PACKAGE_ROOT, 'dist', 'sandbox', 'Dockerfile'), PACKAGE_ROOT],
      'Building the runner image',
      false,
    );
  }
  let app = o.image;
  if (!app) {
    app = `coresweep-app:${id}`;
    log('Building the app image');
    await must(['build', '-t', app, '-f', inside(cwd, o.dockerfile ?? 'Dockerfile', '--dockerfile'), cwd], 'Building the app image', false);
  }
  const p = plan(id, runner, app, cwd, config, o);
  try {
    await must(p.network, 'Creating the network');
    if (p.proxy) {
      await must(p.proxy, 'Starting the egress proxy');
      await must(['network', 'connect', 'bridge', p.names.proxy], 'Connecting the egress proxy');
    }
    await must(p.app, 'Starting the app');
    log(
      `App is running on an internal network${o.allowHosts.length ? `, allowed hosts: ${o.allowHosts.join(', ')}` : ' without internet access'}`,
    );
    const probe = `const t=Date.now();const f=()=>fetch('http://${APP_HOST}:${o.port}/').then(()=>process.exit(0),()=>Date.now()-t>60000?process.exit(1):setTimeout(f,300));f()`;
    const answered = docker([
      'run',
      '--rm',
      '--name',
      p.names.ready,
      '--network',
      p.net,
      ...LOCKDOWN,
      '--read-only',
      '--entrypoint',
      'node',
      runner,
      '-e',
      probe,
    ]).then((r) => (r.code ? `did not answer on port ${o.port}` : ''));
    let waiting = true;
    const stopped = (async () => {
      while (waiting) {
        const s = await docker(['inspect', '-f', '{{.State.Running}} {{.State.ExitCode}}', p.names.app]);
        const [running, code] = s.out.trim().split(' ');
        if (s.code || running !== 'true') return `stopped with exit code ${code}`;
        await new Promise((r) => setTimeout(r, 1000));
      }
      return '';
    })();
    const problem = await Promise.race([answered, stopped]);
    waiting = false;
    if (problem) throw new Error(`The app ${problem}. Its last output:\n${(await docker(['logs', '--tail', '20', p.names.app])).out}`);
    return (await docker(p.runner, false, p.passed)).code;
  } finally {
    await docker(['rm', '-f', '-v', p.names.ready, p.names.runner, p.names.app, p.names.proxy]);
    await docker(['network', 'rm', p.net]);
    if (!o.image) await docker(['image', 'rm', app]);
  }
}
