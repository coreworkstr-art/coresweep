import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Report } from '../core/schema.js';
import { toJunit, toMarkdown, toSarif } from './formats.js';
import { toHtml } from './html.js';

export function writeReports(report: Report, dir: string): void {
  const files: Record<string, string> = {
    'report.json': `${JSON.stringify(report, null, 2)}\n`,
    'report.html': toHtml(report),
    'report.md': toMarkdown(report),
    'junit.xml': toJunit(report),
    'results.sarif': `${JSON.stringify(toSarif(report), null, 2)}\n`,
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
}

export { toHtml, toJunit, toMarkdown, toSarif };
