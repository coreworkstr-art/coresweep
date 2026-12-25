import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { outside } from './files.js';

const WIN = process.platform === 'win32';

const real = (p: string): string | undefined => {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
};

/** Whether a path leads into the project under test, directly or through a link. */
const inProject = (path: string, project: string): boolean => {
  const root = real(project);
  // Somebody who starts CoreSweep in the home directory or above it has no
  // project there, but all their programs.
  if (root !== undefined && (root === dirname(root) || !outside(root, real(homedir()) ?? homedir()))) return false;
  const found = real(path);
  return root === undefined || found === undefined || !outside(root, found) || !outside(project, path);
};

/**
 * The entries of PATH that the project cannot fill. npm and npx put
 * node_modules/.bin of the project in front, and an empty or relative entry
 * means the working directory.
 */
export function safePath(project = process.cwd(), path = process.env.PATH ?? ''): string[] {
  return path
    .split(delimiter)
    .map((d) => (WIN ? d.replace(/^"(.*)"$/, '$1') : d))
    .filter((d) => isAbsolute(d) && !/[\\/]node_modules[\\/]+\.bin[\\/]*$/i.test(d) && !inProject(d, project));
}

/**
 * Finds an installed program. A bare name must never reach `spawn`: Windows
 * looks for it in the working directory first, and that is the project.
 */
export function program(name: string, project = process.cwd(), path?: string): string | undefined {
  for (const dir of safePath(project, path)) {
    const file = join(dir, WIN ? `${name}.exe` : name);
    try {
      if (statSync(file).isFile() && !inProject(file, project)) return file;
    } catch {
      // Not in this directory.
    }
  }
  return undefined;
}

/** A program starts in its own directory, so it finds no settings of the project. */
export const startIn = (file: string): string => dirname(file);

const PASSED =
  /^(?:PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|USERNAME|USER|LOGNAME|SHELL|LANG|LC_\w+|TZ|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432|COMMONPROGRAMFILES(?:\(X86\))?|NUMBER_OF_PROCESSORS|PROCESSOR_\w+|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_\w+|DEVELOPER_DIR|ANDROID_\w+|JAVA_HOME|HTTPS?_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_(?:FILE|DIR))$/i;

/** Settings of the container engine itself: which one to talk to, and how. */
const ENGINE = /^(?:DOCKER_\w+|BUILDKIT_\w+|BUILDX_\w+|CONTAINER_HOST|CONTAINERS_\w+|SSH_AUTH_SOCK)$/;
export const engineEnv = (more: Record<string, string> = {}): NodeJS.ProcessEnv =>
  helperEnv({ ...Object.fromEntries(Object.entries(process.env).flatMap(([k, v]) => (v && ENGINE.test(k) ? [[k, v]] : []))), ...more });

/**
 * What a helper program gets to see. The rest of the environment can hold
 * secrets for scenarios and CI, or options for Node that a project has set.
 */
export function helperEnv(more: Record<string, string> = {}, project = process.cwd()): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => PASSED.test(k)));
  return { ...env, PATH: safePath(project).join(delimiter), ...(WIN ? { NoDefaultCurrentDirectoryInExePath: '1' } : {}), ...more };
}
