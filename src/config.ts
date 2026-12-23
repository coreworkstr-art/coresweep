import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { type Config, configSchema, hostnameSchema } from './core/schema.js';

export const CONFIG_FILE = 'coresweep.config.json';

export class ConfigError extends Error {}

/** Reads the project configuration. Unknown keys are errors, not surprises. */
export function loadConfig(cwd: string, overrides: Record<string, unknown> = {}): Config {
  const file = join(cwd, CONFIG_FILE);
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
  if (c.storageState) c.storageState = inside(cwd, c.storageState, 'storageState');
  return c;
}

/** Files are only ever written below the project directory. */
export function inside(root: string, path: string, what: string): string {
  const full = resolve(root, path);
  const rel = relative(resolve(root), full);
  const outside = (r: string) => r === '..' || r.startsWith(`..${sep}`) || isAbsolute(r);
  if (outside(rel)) throw new ConfigError(`${what} must stay inside the project directory: ${path}`);
  // A cloned repository can contain links that lead elsewhere.
  let real = full;
  while (!existsSync(real)) real = dirname(real);
  if (existsSync(root) && outside(relative(realpathSync(root), realpathSync(real))))
    throw new ConfigError(`${what} must stay inside the project directory, but ${path} is a link that leaves it`);
  return full;
}

const authFile = (): string => join(process.env.CORESWEEP_HOME ?? join(homedir(), '.coresweep'), 'authorized-hosts.json');

/**
 * Hosts a person confirmed they may test. Stored outside the project, so a
 * cloned repository cannot bring its own permission along.
 */
export function authorizedHosts(): string[] {
  const fromCi = (process.env.CORESWEEP_AUTHORIZED_HOSTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  let stored: unknown = [];
  try {
    stored = JSON.parse(readFileSync(authFile(), 'utf8'));
  } catch {
    /* nothing authorised yet */
  }
  const all = [...fromCi, ...(Array.isArray(stored) ? stored : [])];
  return all.flatMap((h) => {
    const r = hostnameSchema.safeParse(h);
    return r.success ? [r.data] : [];
  });
}

export function authorizeHost(host: string): string {
  const h = hostnameSchema.parse(host);
  mkdirSync(dirname(authFile()), { recursive: true });
  let stored: unknown = [];
  try {
    stored = JSON.parse(readFileSync(authFile(), 'utf8'));
  } catch {
    /* first entry */
  }
  const next = [...new Set([...(Array.isArray(stored) ? stored : []), h])];
  writeFileSync(authFile(), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return h;
}
