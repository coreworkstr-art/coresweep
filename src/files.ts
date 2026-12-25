import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export class ConfigError extends Error {}

export const outside = (root: string, path: string): boolean => {
  const r = relative(root, path);
  return r === '..' || r.startsWith(`..${sep}`) || isAbsolute(r);
};

/**
 * Resolves a path and refuses it when it leaves `root`. A cloned repository can
 * contain links that lead elsewhere, also links whose target does not exist yet.
 */
export function inside(root: string, path: string, what: string): string {
  const full = resolve(root, path);
  if (outside(resolve(root), full)) throw new ConfigError(`${what} must stay inside the project directory: ${path}`);
  let real = full;
  while (!existsSync(real)) {
    if (lstatSync(real, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new ConfigError(`${what} must stay inside the project directory, but ${path} is a link that leads nowhere`);
    real = dirname(real);
  }
  if (existsSync(root) && outside(realpathSync(root), realpathSync(real)))
    throw new ConfigError(`${what} must stay inside the project directory, but ${path} is a link that leaves it`);
  return full;
}

/**
 * Writes a file below `root`. The content goes to a new file that then takes
 * the name, so a link at that name is never followed and a crash leaves no
 * half-written file.
 */
export function writeInside(root: string, path: string, data: string | Uint8Array, what: string): string {
  const file = inside(root, path, what);
  mkdirSync(dirname(file), { recursive: true });
  const part = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(part, data, { flag: 'wx' });
    renameSync(part, file);
  } catch (e) {
    rmSync(part, { force: true });
    throw e;
  }
  return file;
}
