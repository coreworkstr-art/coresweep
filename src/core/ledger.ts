import { sha256 } from './identity.js';
import {
  type ElementRecord,
  type Finding,
  type LedgerEntry,
  type Report,
  type Risk,
  type ScenarioResult,
  SEVERITIES,
  type Severity,
  STATUSES,
  type Status,
  type Step,
} from './schema.js';

/** Reason prefix for look-alike controls that were deliberately sampled. */
export const SAMPLED = 'sampled:';

const NEEDS_REASON: ReadonlySet<Status> = new Set(['blocked', 'unreachable', 'skipped']);

export class Ledger {
  readonly #entries = new Map<string, LedgerEntry>();
  readonly #findings = new Map<string, Finding>();

  /** Registers an element. Returns false when it is already known. */
  add(element: ElementRecord, path: Step[] = []): boolean {
    if (this.#entries.has(element.id)) return false;
    this.#entries.set(element.id, {
      element,
      status: 'pending',
      reason: '',
      path,
      findings: [],
      effects: [],
    });
    return true;
  }

  get(id: string): LedgerEntry | undefined {
    return this.#entries.get(id);
  }

  /**
   * Closes an entry. An entry can only be closed once, with one exception: a
   * scenario assertion may upgrade a harmless result to `verified`.
   */
  close(id: string, status: Exclude<Status, 'pending'>, reason = '', extra: { risk?: Risk; effects?: string[] } = {}): void {
    const e = this.#entries.get(id);
    if (!e) throw new Error(`Unknown element ${id}`);
    if (NEEDS_REASON.has(status) && !reason.trim()) throw new Error(`Status "${status}" needs a reason`);
    const upgrade = ['exercised', 'skipped', 'unreachable'].includes(e.status) && status === 'verified';
    if (e.status !== 'pending' && !upgrade) throw new Error(`Element ${id} is already ${e.status}`);
    e.status = status;
    e.reason = reason;
    if (extra.risk) e.risk = extra.risk;
    if (extra.effects) e.effects = extra.effects;
  }

  /** Records a finding, merging repeats of the same rule at the same place. */
  report(input: Omit<Finding, 'id' | 'occurrences'>): Finding {
    const id = sha256(JSON.stringify([input.rule, input.screen, input.elementId ?? '', input.title])).slice(0, 12);
    const known = this.#findings.get(id);
    if (known) {
      known.occurrences += 1;
      return known;
    }
    const finding: Finding = { ...input, id, occurrences: 1 };
    this.#findings.set(id, finding);
    if (input.elementId) this.#entries.get(input.elementId)?.findings.push(id);
    return finding;
  }

  entries(): LedgerEntry[] {
    return [...this.#entries.values()];
  }

  pending(): LedgerEntry[] {
    return this.entries().filter((e) => e.status === 'pending');
  }

  findings(): Finding[] {
    return [...this.#findings.values()].sort(
      (a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || a.id.localeCompare(b.id),
    );
  }
}

export const atLeast = (s: Severity, threshold: Severity): boolean => SEVERITIES.indexOf(s) <= SEVERITIES.indexOf(threshold);

export function countStatuses(entries: LedgerEntry[]): Record<Status, number> {
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<Status, number>;
  for (const e of entries) counts[e.status] += 1;
  return counts;
}

/** The tool failed at a control. That is a gap in the run, not a result about the app. */
export const NOT_OPERATED = 'could not be operated';
/** The way to a control could not be repeated, so nobody knows how it behaves. */
export const NOT_REPEATED = 'could not repeat step';
const isGap = (e: LedgerEntry): boolean =>
  e.status === 'unreachable' && [NOT_OPERATED, NOT_REPEATED].some((reason) => e.reason.startsWith(reason));

/** `cut`: a sign-in page kept the sweep out of the app, or known screens or scenarios were left out. */
export function completenessOf(entries: LedgerEntry[], cut = false): Report['completeness'] {
  if (entries.length === 0 || cut) return 'incomplete';
  const open = entries.filter((e) => e.status === 'pending' || e.status === 'skipped' || isGap(e));
  if (open.length === 0) return 'complete';
  return open.every((e) => e.status === 'skipped' && e.reason.startsWith(SAMPLED)) ? 'sampled' : 'incomplete';
}

export function verdictOf(
  entries: LedgerEntry[],
  findings: Finding[],
  scenarios: ScenarioResult[],
  failOn: Severity,
  cut = false,
): Report['verdict'] {
  if (findings.some((f) => atLeast(f.severity, failOn)) || scenarios.some((s) => s.status === 'failed')) return 'fail';
  return completenessOf(entries, cut) === 'incomplete' ? 'incomplete' : 'pass';
}

/**
 * Hash chain over every record. Changing, dropping or reordering one record
 * changes the head. The owner of the machine can recompute a whole chain, so
 * the head only becomes strong evidence once CI signs it.
 */
export function chainOf(
  report: Pick<Report, 'target' | 'startedAt' | 'verdict' | 'entries' | 'findings' | 'scenarios'> & { gaps?: string[] },
): string {
  let head = sha256(JSON.stringify([report.target, report.startedAt, report.verdict]));
  for (const [kind, list] of [
    ['entry', report.entries],
    ['finding', report.findings],
    ['scenario', report.scenarios],
    ['gap', report.gaps ?? []],
  ] as const) {
    for (const item of list) head = sha256(`${head}\n${kind}\n${canonical(item)}`);
  }
  return head;
}

/** JSON with sorted keys, so that re-serialising a report keeps its hash. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}
