import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { sha256 } from './identity.js';
import { canonical } from './ledger.js';

/** Shipped paths covered by the manifest. */
export const COVERED = ['dist', 'skills', 'schemas', 'tools', 'npm-shrinkwrap.json', 'package.json'];

export interface Manifest {
  algorithm: 'sha256';
  files: Record<string, string>;
  /** Hash over the MCP tool names, descriptions and schemas. */
  tools: string;
}

export function hashTree(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (path: string) => {
    if (!existsSync(path)) return;
    if (statSync(path).isDirectory()) {
      for (const n of readdirSync(path).sort()) walk(join(path, n));
      return;
    }
    const name = relative(root, path).split(sep).join('/');
    const bytes = readFileSync(path);
    // npm rewrites package.json formatting on install; compare its content.
    files[name] = name === 'package.json' ? sha256(canonical(shipped(JSON.parse(bytes.toString('utf8'))))) : sha256(bytes);
  };
  for (const c of COVERED) walk(join(root, c));
  return files;
}

/** The parts of package.json that decide what is executed. */
function shipped(pkg: Record<string, unknown>): Record<string, unknown> {
  const { name, version, type, bin, exports, dependencies, engines } = pkg;
  return { name, version, type, bin, exports, dependencies, engines };
}

export interface Verification {
  ok: boolean;
  changed: string[];
  missing: string[];
  added: string[];
  toolsChanged: boolean;
}

export function verifyTree(root: string, manifest: Manifest, tools: string): Verification {
  const actual = hashTree(root);
  const changed = Object.keys(manifest.files).filter((f) => actual[f] !== undefined && actual[f] !== manifest.files[f]);
  const missing = Object.keys(manifest.files).filter((f) => actual[f] === undefined);
  const added = Object.keys(actual).filter((f) => manifest.files[f] === undefined);
  const toolsChanged = tools !== manifest.tools;
  return { ok: !changed.length && !missing.length && !added.length && !toolsChanged, changed, missing, added, toolsChanged };
}
