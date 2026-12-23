import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { sha256 } from './core/identity.js';
import { canonical } from './core/ledger.js';
import { isLoopback } from './core/policy.js';
import { type Config, configSchema, hostnameSchema } from './core/schema.js';
import { ConfigError, inside } from './files.js';

export { ConfigError, inside };

export const CONFIG_FILE = 'coresweep.config.json';

/** Reads the project configuration. Unknown keys are errors, not surprises. */
export function loadConfig(cwd: string, overrides: Record<string, unknown> = {}): Config {
  const file = inside(cwd, CONFIG_FILE, CONFIG_FILE);
  let raw: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch (e) {
      throw new ConfigError(`${CONFIG_FILE} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const r = configSchema.safeParse({ ...raw, ...overrides });
  if (!r.success)
    throw new ConfigError(
      `${CONFIG_FILE} is not valid:\n${r.error.issues.map((i) => `  - ${i.path.join('.') || 'config'}: ${i.message}`).join('\n')}`,
    );
  const c = r.data;
  for (const key of ['output', 'scenarios'] as const) c[key] = inside(cwd, c[key], key);
  // Visual baselines are stored next to this directory, which would be outside the project.
  if (c.scenarios === resolve(cwd)) throw new ConfigError('scenarios needs a directory of its own inside the project');
  if (c.storageState) c.storageState = inside(cwd, c.storageState, 'storageState');
  return c;
}

const home = (): string => process.env.CORESWEEP_HOME ?? join(homedir(), '.coresweep');
const fromEnv = (name: string): string[] =>
  (process.env[name] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

function readStore(name: string): unknown {
  try {
    return JSON.parse(readFileSync(join(home(), name), 'utf8'));
  } catch {
    // Nothing has been stored yet.
    return undefined;
  }
}

function writeStore(name: string, value: unknown): void {
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  writeFileSync(join(home(), name), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

const HOSTS = 'authorized-hosts.json';

/**
 * Hosts a person confirmed they may test. Stored outside the project, so a
 * cloned repository cannot bring its own permission along.
 */
export function authorizedHosts(): string[] {
  const stored = readStore(HOSTS);
  return [...fromEnv('CORESWEEP_AUTHORIZED_HOSTS'), ...(Array.isArray(stored) ? stored : [])].flatMap((h) => {
    const r = hostnameSchema.safeParse(h);
    return r.success ? [r.data] : [];
  });
}

export function authorizeHost(host: string): string {
  const h = hostnameSchema.parse(host);
  const stored = readStore(HOSTS);
  writeStore(HOSTS, [...new Set([...(Array.isArray(stored) ? stored : []), h])]);
  return h;
}

// -------------------------------------------------- loosened policies

const POLICIES = 'approved-policies.json';
const APPROVED = 'CORESWEEP_APPROVED_POLICY';

export class ApprovalError extends ConfigError {}

/** The settings of a project that take protection away, in words. */
export function loosened(c: Config): string[] {
  const allow = [...new Set(c.policy.allow)].sort();
  // Another port on this computer is as close as the app itself.
  const origins = [...new Set(c.policy.allowOrigins.map((o) => new URL(o)))]
    .filter((u) => !isLoopback(u.hostname))
    .map((u) => u.origin)
    .sort();
  return [
    ...(allow.length ? [`policy.allow: ${allow.join(', ')}`] : []),
    ...(origins.length ? [`policy.allowOrigins: ${[...new Set(origins)].join(', ')}`] : []),
    ...(c.mobile?.network === 'on' ? ['mobile.network: on'] : []),
  ];
}

/** Names exactly these settings: any further loosening has another hash. */
export const policyHash = (c: Config): string => sha256(canonical(loosened(c))).slice(0, 32);

const projectKey = (cwd: string): string => realpathSync(cwd);

export function isApproved(cwd: string, c: Config): boolean {
  if (!loosened(c).length) return true;
  const hash = policyHash(c);
  if (fromEnv(APPROVED).includes(hash)) return true;
  const stored = readStore(POLICIES);
  return Boolean(stored && typeof stored === 'object' && (stored as Record<string, unknown>)[projectKey(cwd)] === hash);
}

/**
 * The configuration file comes with the project, so a cloned repository or a
 * pull request could switch the protection off. A person has to agree first,
 * and the agreement is stored outside the project.
 */
export function requireApproval(cwd: string, c: Config): void {
  if (isApproved(cwd, c)) return;
  throw new ApprovalError(
    [
      `${CONFIG_FILE} loosens the safety policy:`,
      ...loosened(c).map((l) => `  - ${l}`),
      'A person has to agree to this once. Run in a terminal: npx coresweep approve',
      `In CI, set the variable ${APPROVED}=${policyHash(c)} outside the repository.`,
    ].join('\n'),
  );
}

export function approvePolicy(cwd: string, c: Config): void {
  const stored = readStore(POLICIES);
  writeStore(POLICIES, { ...(stored && typeof stored === 'object' ? stored : {}), [projectKey(cwd)]: policyHash(c) });
}
