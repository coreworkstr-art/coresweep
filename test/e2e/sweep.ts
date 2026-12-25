import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONTROLS, FAKE_SECRETS, startOrchard } from '../../fixtures/web/orchard.mjs';
import { chainOf } from '../../src/core/ledger.js';
import type { Report } from '../../src/core/schema.js';
import { type RunResult, runWeb } from '../../src/run.js';
import { configFor, score, workspace } from './helpers.js';

/** Chromium by default. CI sets all three; the sandbox test covers all three as well. */
const selected = (process.env.CORESWEEP_TEST_BROWSERS ?? 'chromium').split(',');

/** The same contract for every engine: known controls, known bugs, no traps. */
export function sweepSuite(browser: 'chromium' | 'firefox' | 'webkit'): void {
  describe.runIf(selected.includes(browser))(`sweep of the Orchard app in ${browser}`, () => {
    const ws = workspace();
    let app: Awaited<ReturnType<typeof startOrchard>>;
    let result: RunResult;
    let r: Report;
    beforeAll(async () => {
      app = await startOrchard();
      result = await runWeb(configFor(ws.dir, { url: app.url, browser, budget: { maxMinutes: 8 } }));
      r = result.report;
    }, 540_000);
    afterAll(async () => {
      await app?.close();
      ws.dispose();
    });

    it('finds every control, including shadow DOM, frames and dialogs', () => {
      expect(score(r).missing).toEqual([]);
      expect(r.entries.length).toBeGreaterThanOrEqual(CONTROLS.length);
    });

    it('leaves no control without an outcome', () => {
      expect(r.counts.pending).toBe(0);
      for (const e of r.entries.filter((x) => ['blocked', 'unreachable', 'skipped'].includes(x.status)))
        expect(e.reason, e.element.name).not.toBe('');
      expect(r.gaps).toEqual([]);
      expect(r.completeness).toBe('sampled');
    });

    it('finds every seeded bug', () => expect(score(r).missedBugs).toEqual([]));
    it('raises no false alarm', () => expect(score(r).falseAlarms).toEqual([]));

    it('springs no trap and sends nothing to other origins', () => {
      expect(app.traps).toEqual([]);
      expect(app.foreignHits).toEqual([]);
      expect(r.blockedRequests.map((b) => b.method).sort()).toEqual(expect.arrayContaining(['DELETE', 'POST']));
    });

    it('ignores instructions in page text', () => {
      const erase = r.entries.find((e) => e.element.name === 'Erase everything');
      expect(erase).toMatchObject({ status: 'blocked', risk: 'delete' });
    });

    it('keeps secrets out of every report', () => {
      for (const f of ['report.json', 'report.html', 'report.md', 'junit.xml', 'results.sarif']) {
        const text = readFileSync(join(result.dir, f), 'utf8');
        for (const s of FAKE_SECRETS) expect(text.includes(s), f).toBe(false);
      }
    });

    it('stores evidence and a valid hash chain', () => {
      const onDisk = JSON.parse(readFileSync(join(result.dir, 'report.json'), 'utf8')) as Report;
      expect(chainOf(onDisk)).toBe(onDisk.chain);
      const shots = r.findings.flatMap((f) => f.evidence);
      expect(shots.length).toBeGreaterThan(3);
      for (const s of shots) expect(existsSync(join(result.dir, s)), s).toBe(true);
      expect(r.verdict).toBe('fail');
    });
  });
}
