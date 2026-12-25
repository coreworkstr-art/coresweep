import { createHash } from 'node:crypto';

export const sha256 = (s: string | Uint8Array): string => createHash('sha256').update(s).digest('hex');

/** Collapses whitespace so that formatting changes never alter an identity. */
export const squash = (s: string, max = 160): string => s.replace(/\s+/g, ' ').trim().slice(0, max);

const VOLATILE_SEGMENT = /^(\d+|[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{16,}|[0-9A-HJKMNP-TV-Z]{26})$/i;

/**
 * Turns a URL into a route key: record ids become `:id` and query values are
 * dropped, so /orders/17?tab=a and /orders/18?tab=b are the same screen.
 * Hash routes (#/path) count as routes; plain anchors do not.
 */
export function routeKey(raw: string): string {
  const u = new URL(raw);
  const generalise = (p: string) =>
    p
      .split('/')
      .map((s) => (VOLATILE_SEGMENT.test(s) ? ':id' : s))
      .join('/');
  const path = generalise(u.pathname).replace(/(.)\/+$/, '$1');
  // Decoded, a name could contain line breaks and forge lines in a log.
  const keys = [...new Set(u.searchParams.keys())].sort().map(encodeURIComponent);
  const hash = /^#!?\//.test(u.hash) ? generalise(u.hash.split('?')[0] ?? '') : '';
  return path + (keys.length ? `?${keys.join('&')}` : '') + hash;
}

/** Numbers inside labels ("Inbox (3)") change between runs; the control does not. */
export const stableName = (name: string): string => squash(name).replace(/\d+/g, '#');

export interface IdentityParts {
  platform: string;
  screen: string;
  frame: string;
  role: string;
  name: string;
  /** Explicit hook such as data-testid or a resource id. Wins over the label. */
  hook?: string | undefined;
  landmark: string;
}

/** Key shared by look-alike controls; the ordinal then separates them. */
export function groupKey(p: IdentityParts): string {
  const label = p.hook ? `hook:${p.hook}` : `name:${stableName(p.name)}`;
  return sha256(JSON.stringify([p.platform, p.screen, p.frame, p.role, label, p.hook ? '' : p.landmark])).slice(0, 16);
}

/**
 * Whether texts found on a control can belong to the control of that name.
 * Numbers may change, and the end of a long name may be cut off.
 */
export function sameName(name: string, found: string): boolean {
  const parts = (s: string) =>
    s
      .toLowerCase()
      .split(/[^\p{L}]+/u)
      .filter(Boolean);
  const now = parts(found);
  const wanted = parts(name);
  const last = wanted.at(-1);
  if (!last) return true;
  // Text that a page splits over several elements may lack the spaces.
  if (now.join('').includes(wanted.join(''))) return true;
  return wanted.slice(0, -1).every((w) => now.includes(w)) && now.some((w) => w.startsWith(last));
}

export const elementId = (group: string, ordinal: number): string => sha256(`${group}#${ordinal}`).slice(0, 12);
