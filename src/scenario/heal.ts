import { z } from 'zod';
import { stableName } from '../core/identity.js';

/** What is remembered about a control after a step succeeded. */
const fingerprint = z.object({
  role: z.string(),
  name: z.string(),
  hook: z.string(),
  landmark: z.string(),
  context: z.string(),
  path: z.string(),
});
export type Fingerprint = z.infer<typeof fingerprint>;
export const memorySchema = z.record(z.string(), fingerprint);

const words = (s: string): Set<string> =>
  new Set(
    stableName(s)
      .toLowerCase()
      .split(/[^\p{L}\p{N}#]+/u)
      .filter(Boolean),
  );

function overlap(a: string, b: string): number {
  const [x, y] = [words(a), words(b)];
  if (!x.size && !y.size) return 0;
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / (x.size + y.size - shared);
}

/** 0 (unrelated) to 1 (identical). */
export function similarity(a: Fingerprint, b: Fingerprint): number {
  if (a.role !== b.role && !(['button', 'link'].includes(a.role) && ['button', 'link'].includes(b.role))) return 0;
  let score = a.role === b.role ? 0.15 : 0.05;
  if (a.hook && a.hook === b.hook) score += 0.45;
  score += 0.4 * overlap(a.name, b.name);
  if (a.landmark === b.landmark) score += 0.15;
  score += 0.15 * overlap(a.context, b.context);
  if (a.path === b.path) score += 0.15;
  return Math.min(1, score);
}

const THRESHOLD = 0.45;
const MARGIN = 0.12;

/**
 * Picks the control a moved or renamed step most likely meant. Declines when
 * nothing is close enough or when two candidates are about equally good:
 * a failing test is better than one that silently clicks the wrong thing.
 */
export function heal<T extends { print: Fingerprint }>(wanted: Fingerprint, candidates: T[]): { match: T; score: number } | undefined {
  const ranked = candidates.map((c) => ({ match: c, score: similarity(wanted, c.print) })).sort((a, b) => b.score - a.score);
  const [best, second] = ranked;
  if (!best || best.score < THRESHOLD) return undefined;
  if (second && best.score - second.score < MARGIN) return undefined;
  return best;
}
