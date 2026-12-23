import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Config, configSchema } from '../../src/core/schema.js';

export function workspace(): { dir: string; dispose: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'coresweep-test-'));
  return { dir, dispose: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) };
}

export const configFor = (dir: string, over: Record<string, unknown> = {}): Config =>
  configSchema.parse({ output: join(dir, 'out'), scenarios: join(dir, 'scenarios'), workers: 3, budget: { maxMinutes: 3 }, ...over });

export { score } from '../../fixtures/web/orchard.mjs';
