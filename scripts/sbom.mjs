// Writes a CycloneDX list of everything a user installs with CoreSweep.
//   node scripts/sbom.mjs coresweep.cdx.json
// "npm sbom --omit dev" leaves out packages that development tools use as well,
// so npm gets a copy of the lock file without the development tools.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const [target] = process.argv.slice(2);
if (!target) throw new Error('Usage: node scripts/sbom.mjs <file>');
const root = resolve(import.meta.dirname, '..');
const read = (name) => JSON.parse(readFileSync(join(root, name), 'utf8'));
const npm = [
  process.env.npm_execpath,
  join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
].find((p) => p && /npm-cli\.js$/.test(p) && existsSync(p));
if (!npm) throw new Error('npm was not found');

const { devDependencies: _, ...pkg } = read('package.json');
const lock = read('npm-shrinkwrap.json');
delete lock.packages[''].devDependencies;
for (const [path, p] of Object.entries(lock.packages)) if (p.dev) delete lock.packages[path];
const expected = Object.keys(lock.packages).filter((path) => path && !lock.packages[path].optional).length;

const work = mkdtempSync(join(tmpdir(), 'coresweep-sbom-'));
try {
  // npm names the described package after its directory.
  const dir = join(work, pkg.name);
  mkdirSync(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock));
  const text = execFileSync(process.execPath, [npm, 'sbom', '--package-lock-only', '--sbom-format', 'cyclonedx'], {
    cwd: dir,
    encoding: 'utf8',
  });
  const { components, metadata } = JSON.parse(text);
  if (metadata.component.name !== pkg.name || components.length < expected)
    throw new Error(`The list is incomplete: ${components.length} of at least ${expected} packages`);
  writeFileSync(target, text);
  console.log(`${target}: ${components.map((c) => `${c.name}@${c.version}`).join(', ')}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
