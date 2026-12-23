/**
 * Draws the images of the README from a real sweep of the fixture app:
 *   npm run build && node scripts/assets.mjs
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { configSchema } from '../dist/core/schema.js';
import { runWeb } from '../dist/run.js';
import { startOrchard } from '../fixtures/web/orchard.mjs';
import { encodeGif } from './gif.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = join(root, 'docs', 'assets');
mkdirSync(out, { recursive: true });

const THEMES = {
  light: {
    bg: '#f6f8f5',
    panel: '#ffffff',
    line: '#d5dcd6',
    ink: '#16211b',
    dim: '#5a6a61',
    verified: '#0b5f6b',
    exercised: '#2c8a57',
    failed: '#cf3d27',
    blocked: '#c98a08',
    skipped: '#a9b5ad',
  },
  dark: {
    bg: '#0e1411',
    panel: '#151d19',
    line: '#2a352f',
    ink: '#e9f0eb',
    dim: '#93a39a',
    verified: '#3fb2c2',
    exercised: '#4cbf82',
    failed: '#ff6a52',
    blocked: '#f0b53a',
    skipped: '#56645c',
  },
};
const xml = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const LABEL = { verified: 'verified', exercised: 'exercised', failed: 'failed', blocked: 'blocked by policy', skipped: 'sampled out' };

/** One cell per control of the run: the ledger is the picture. */
function cover(report, theme, width, height, { cols, cell, gap, gridX, gridY }) {
  const t = THEMES[theme];
  const colour = (s) => t[s] ?? t.skipped;
  const cells = report.entries
    .map((e, i) => {
      const [x, y] = [gridX + (i % cols) * (cell + gap), gridY + Math.floor(i / cols) * (cell + gap)];
      const outline = ['blocked', 'skipped', 'unreachable'].includes(e.status);
      return `<rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="3" ${outline ? `fill="none" stroke="${colour(e.status)}" stroke-width="2.5"` : `fill="${colour(e.status)}"`}/>`;
    })
    .join('');
  const rows = Math.ceil(report.entries.length / cols);
  const legend = Object.keys(LABEL)
    .filter((s) => report.counts[s])
    .map(
      (s, i) =>
        `<g transform="translate(${gridX + (i % 2) * 210} ${gridY + rows * (cell + gap) + 30 + Math.floor(i / 2) * 30})"><rect width="13" height="13" y="-11" rx="2.5" fill="${colour(s)}"/><text x="21" font-size="16" fill="${t.dim}">${report.counts[s]} ${LABEL[s]}</text></g>`,
    )
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="'Segoe UI', system-ui, -apple-system, 'Helvetica Neue', Arial, sans-serif" role="img" aria-label="CoreSweep. Test every control. Know what was missed.">
<rect width="${width}" height="${height}" rx="14" fill="${t.bg}"/>
<text x="64" y="${height * 0.36}" font-size="76" font-weight="700" letter-spacing="-2.5" fill="${t.ink}">CoreSweep</text>
<text x="66" y="${height * 0.36 + 58}" font-size="27" fill="${t.ink}">Test every control.</text>
<text x="66" y="${height * 0.36 + 94}" font-size="27" fill="${t.ink}">Know what was missed.</text>
<text x="66" y="${height * 0.36 + 150}" font-size="18" fill="${t.dim}">Web, Android and iOS, from the command line</text>
<text x="66" y="${height * 0.36 + 176}" font-size="18" fill="${t.dim}">or your AI coding assistant</text>
${cells}${legend}
</svg>\n`;
}

const PROMPT = '$ npx coresweep run http://localhost:4600';
const SHADES = [
  [/^(exercised|verified)/, 'exercised'],
  [/^failed/, 'failed'],
  [/^(blocked|unreachable)/, 'blocked'],
  [/^(skipped|screen)/, 'dim'],
  [/^FAIL|^\s+(critical|high)/, 'failed'],
  [/^\s+(medium|low)/, 'blocked'],
];

function terminal(lines, typed) {
  const t = THEMES.dark;
  const shown = lines.slice(-21).map((l) => {
    const c = t[SHADES.find(([re]) => re.test(l))?.[1]] ?? t.ink;
    const m = /^(\s*\S+)(.*)$/.exec(l) ?? ['', l, ''];
    return `<div><b style="color:${c}">${xml(m[1])}</b>${xml(m[2])}</div>`;
  });
  return `<body style="margin:0;background:${t.panel};color:${t.ink};font:14px/20px Consolas,Menlo,monospace;padding:18px 22px;width:836px;height:444px;box-sizing:content-box;overflow:hidden;white-space:pre"><div style="color:${t.exercised}">${xml(typed)}</div>${shown.join('')}</body>`;
}

const app = await startOrchard({ port: 4600 });
const dir = mkdtempSync(join(tmpdir(), 'coresweep-assets-'));
const log = [];
try {
  const { report, dir: runDir } = await runWeb(configSchema.parse({ url: app.url, output: dir, scenarios: join(dir, 'none') }), {
    log: (l) => log.push(l.slice(0, 104)),
  });
  for (const theme of ['light', 'dark'])
    writeFileSync(join(out, `cover-${theme}.svg`), cover(report, theme, 1200, 420, { cols: 14, cell: 24, gap: 8, gridX: 690, gridY: 48 }));

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 640 } });
  const social = cover(report, 'dark', 1280, 640, { cols: 13, cell: 31, gap: 10, gridX: 700, gridY: 76 }).replace('rx="14"', 'rx="0"');
  await page.setContent(`<body style="margin:0">${social}</body>`);
  await page.screenshot({ path: join(out, 'social-preview.png') });

  await page.setViewportSize({ width: 512, height: 512 });
  const t = THEMES.dark;
  const mark = [t.exercised, t.exercised, t.verified, t.exercised, t.failed, t.exercised, t.blocked, t.exercised, t.exercised];
  await page.setContent(
    `<body style="margin:0"><svg width="512" height="512"><rect width="512" height="512" fill="${t.bg}"/>${mark.map((c, i) => `<rect x="${92 + (i % 3) * 116}" y="${92 + Math.floor(i / 3) * 116}" width="96" height="96" rx="12" ${c === t.blocked ? `fill="none" stroke="${c}" stroke-width="10"` : `fill="${c}"`}/>`).join('')}</svg></body>`,
  );
  await page.screenshot({ path: join(root, '.claude-plugin', 'icon.png') });

  // Terminal recording: the real output of this sweep.
  await page.setViewportSize({ width: 880, height: 480 });
  const summary = [
    '',
    `${report.verdict.toUpperCase()}  ${report.entries.length} controls on ${report.screens.length} screens, coverage ${report.completeness}, ${(report.durationMs / 1000).toFixed(1)} s`,
    Object.entries(report.counts)
      .filter(([, n]) => n)
      .map(([s, n]) => `${s} ${n}`)
      .join('  '),
    ...report.findings.slice(0, 13).map((f) => `  ${f.severity.padEnd(8)} ${f.rule.padEnd(20)} ${f.screen}  ${f.title}`.slice(0, 104)),
  ];
  const frames = [];
  const shoot = async (html, delay) => {
    await page.setContent(html);
    frames.push({ data: PNG.sync.read(await page.screenshot()).data, delay });
  };
  for (let i = 2; i <= PROMPT.length; i += 5) await shoot(terminal([], `${PROMPT.slice(0, i)}_`), 90);
  await shoot(terminal([], PROMPT), 500);
  for (let i = 1; i <= log.length; i += 4) await shoot(terminal(log.slice(0, i), PROMPT), 130);
  await shoot(terminal(log, PROMPT), 900);
  await shoot(terminal(summary, PROMPT), 6000);
  writeFileSync(join(out, 'demo.gif'), encodeGif(880, 480, frames));

  await page.setViewportSize({ width: 1200, height: 760 });
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    await page.goto(pathToFileURL(join(runDir, 'report.html')).href);
    await page.screenshot({ path: join(out, `report-${colorScheme}.png`) });
  }
  await browser.close();
  console.log(
    `${report.entries.length} controls, ${frames.length} frames, GIF ${(readFileSync(join(out, 'demo.gif')).length / 1024).toFixed(0)} kB, social preview ${(readFileSync(join(out, 'social-preview.png')).length / 1024).toFixed(0)} kB`,
  );
} finally {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
}
