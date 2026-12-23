import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
process.chdir(root);

rmSync('dist', { recursive: true, force: true });
execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json'], { stdio: 'inherit' });
copyFileSync('src/sandbox/Dockerfile', 'dist/sandbox/Dockerfile');
chmodSync('dist/cli.js', 0o755);

const { z } = await import('zod');
const { configSchema } = await import('../dist/core/schema.js');
const { scenarioSchema } = await import('../dist/scenario/schema.js');
mkdirSync('schemas', { recursive: true });
for (const [name, schema] of [
  ['config', configSchema],
  ['scenario', scenarioSchema],
]) {
  const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  writeFileSync(`schemas/${name}.schema.json`, `${JSON.stringify(json, null, 2)}\n`);
}

const { hashTree } = await import('../dist/core/integrity.js');
const { toolsHash } = await import('../dist/mcp.js');
writeFileSync('integrity.json', `${JSON.stringify({ algorithm: 'sha256', files: hashTree(root), tools: toolsHash() }, null, 2)}\n`);
console.log('Built dist, schemas and integrity.json');
