import type { Finding, Report } from '../core/schema.js';
import { STATUSES } from '../core/schema.js';

/** Escapes text for XML and HTML and drops characters XML forbids. */
export const esc = (s: unknown): string =>
  String(s)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: these are exactly the characters XML 1.0 forbids
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Page text must not be able to add markup, links or mentions to a comment. */
const md = (s: string): string =>
  s
    .replace(/[\r\n]+/g, ' ')
    .replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`)
    .replace(/([\\`*_{}[\]()#|~!])/g, '\\$1')
    .replace(/@/g, '@\u200b')
    .replace(/(https?):\/\//gi, '$1:\u200b//')
    .replace(/\bwww\./gi, 'www\u200b.');

export const elementLabel = (r: Report, f: Finding): string => {
  const e = f.elementId && r.entries.find((x) => x.element.id === f.elementId)?.element;
  return e ? `${e.role} "${e.name}"` : '';
};

export function toMarkdown(r: Report): string {
  const verdict = { pass: 'passed', fail: 'failed', incomplete: 'is incomplete' }[r.verdict];
  const lines = [
    `## CoreSweep ${verdict}`,
    '',
    `${r.entries.length} controls on ${r.screens.length} screens, coverage: **${r.completeness}**. Target: ${md(r.target)}`,
    '',
    `| ${STATUSES.join(' | ')} |`,
    `|${STATUSES.map(() => '---:').join('|')}|`,
    `| ${STATUSES.map((s) => r.counts[s] ?? 0).join(' | ')} |`,
    '',
  ];
  if (r.findings.length) {
    lines.push(`### Findings (${r.findings.length})`, '', '| Severity | Rule | Finding | Where |', '|---|---|---|---|');
    for (const f of r.findings.slice(0, 50))
      lines.push(`| ${f.severity} | ${md(f.rule)} | ${md(f.title)} | ${md([f.screen, elementLabel(r, f)].filter(Boolean).join(' · '))} |`);
    if (r.findings.length > 50) lines.push('', `${r.findings.length - 50} more in the full report.`);
    lines.push('');
  }
  if (r.scenarios.length) {
    lines.push('### Scenarios', '');
    for (const s of r.scenarios) {
      lines.push(`- ${s.status === 'passed' ? 'passed' : '**failed**'}: ${md(s.name)}${s.error ? `. ${md(s.error)}` : ''}`);
      for (const h of s.healed) lines.push(`  - healed: ${md(h)}`);
    }
    lines.push('');
  }
  if (r.gaps.length) {
    lines.push('### Not tested', '', ...r.gaps.slice(0, 20).map((g) => `- ${md(g)}`));
    if (r.gaps.length > 20) lines.push(`- ${r.gaps.length - 20} more in the full report`);
    lines.push('');
  }
  if (r.notes.length) lines.push('### Notes', '', ...r.notes.map((n) => `- ${md(n)}`), '');
  lines.push(`Evidence chain: \`${r.chain}\``, '');
  return lines.join('\n');
}

export function toJunit(r: Report): string {
  const byId = new Map(r.findings.map((f) => [f.id, f]));
  const cases: string[] = [];
  let failures = 0;
  let skipped = 0;
  for (const e of r.entries) {
    const head = `<testcase classname="${esc(e.element.screen)}" name="${esc(`${e.element.role} "${e.element.name}" [${e.element.id}]`)}"`;
    if (e.status === 'failed') {
      failures += 1;
      const text = e.findings
        .map((id) => byId.get(id))
        .filter((f) => f !== undefined)
        .map((f) => `${f.severity} ${f.rule}: ${f.title}\n${f.detail}`)
        .join('\n\n');
      cases.push(`${head}><failure message="${esc(text.split('\n')[0] ?? '')}">${esc(text)}</failure></testcase>`);
    } else if (['blocked', 'unreachable', 'skipped', 'pending'].includes(e.status)) {
      skipped += 1;
      cases.push(`${head}><skipped message="${esc(`${e.status}: ${e.reason}`)}"/></testcase>`);
    } else cases.push(`${head}/>`);
  }
  for (const f of r.findings.filter((x) => !x.elementId)) {
    failures += 1;
    cases.push(
      `<testcase classname="${esc(f.screen)}" name="${esc(f.rule)} [${f.id}]"><failure message="${esc(f.title)}">${esc(f.detail)}</failure></testcase>`,
    );
  }
  for (const s of r.scenarios) {
    if (s.error) failures += 1;
    cases.push(
      `<testcase classname="scenarios" name="${esc(s.name)}" time="${(s.durationMs / 1000).toFixed(3)}"${s.error ? `><failure message="${esc(s.error)}"/></testcase>` : '/>'}`,
    );
  }
  for (const g of r.gaps) {
    skipped += 1;
    cases.push(`<testcase classname="gaps" name="${esc(g)}"><skipped message="${esc(g)}"/></testcase>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites><testsuite name="CoreSweep" tests="${cases.length}" failures="${failures}" skipped="${skipped}" time="${(r.durationMs / 1000).toFixed(3)}" timestamp="${esc(r.startedAt)}">\n${cases.join('\n')}\n</testsuite></testsuites>\n`;
}

const LEVEL = { critical: 'error', high: 'error', medium: 'warning', low: 'note', info: 'note' } as const;

export function toSarif(r: Report): object {
  const rules = [...new Map(r.findings.map((f) => [f.rule, f])).values()];
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'CoreSweep',
            version: r.tool.version,
            rules: rules.map((f) => ({ id: f.rule, shortDescription: { text: f.rule }, ...(f.help ? { helpUri: f.help } : {}) })),
          },
        },
        results: r.findings.map((f) => ({
          ruleId: f.rule,
          level: LEVEL[f.severity],
          message: { text: [f.title, elementLabel(r, f), f.detail].filter(Boolean).join('\n') },
          // Code scanning needs a file; the route is the closest equivalent.
          locations: [
            {
              physicalLocation: { artifactLocation: { uri: `screens${f.screen === '/' ? '/index' : encodeURI(f.screen)}` } },
              logicalLocations: [{ fullyQualifiedName: f.screen }],
            },
          ],
          partialFingerprints: { coresweep: f.id },
        })),
      },
    ],
  };
}
