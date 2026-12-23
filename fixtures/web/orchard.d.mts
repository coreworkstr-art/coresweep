export const FAKE_SECRETS: string[];
export const CONTROLS: string[][];
export const BUGS: string[][];
export function score(r: import('../../src/core/schema.js').Report): { missing: string[]; missedBugs: string[][]; falseAlarms: string[] };
export function startOrchard(o?: { port?: number }): Promise<{ url: string; traps: string[]; foreignHits: string[]; close: () => Promise<unknown> }>;
