const MASK = '[redacted]';

const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK],
  [/(?<![\w-])eyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]*/g, MASK],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{20,}|npm_[A-Za-z0-9]{20,})/g, MASK],
  [/\b(?:sk|pk|rk)[-_](?:live|test|ant|proj)[-_][\w-]{10,}/g, MASK],
  [/\bxox[abeoprs]-[\w-]{10,}/g, MASK],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, MASK],
  [/\bAIza[\w-]{30,}/g, MASK],
  [/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, `$1 ${MASK}`],
  [/(\/\/[^/\s:@]+:)[^@\s/]+@/g, `$1${MASK}@`],
  [
    /((?:["']?)\b(?:pass(?:word|wd)?|secret|token|api[-_]?key|access[-_]?key|auth(?:orization)?|session(?:[-_]?id)?|cookie|otp|pin|cvv|cvc)(?:["']?)\s*[=:]\s*)(["']?)(?!\[redacted\])[^\s"'&,;}<]+\2/gi,
    `$1$2${MASK}$2`,
  ],
  // Unbounded, this pattern needs quadratic time for a long text without "@".
  [/\b[\w.%+-]{1,64}@(?!example\.(?:com|org|net)\b)[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/gi, '[email]'],
];

const luhn = (digits: string): boolean => {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
};

/** Variables that steer CoreSweep. The others hold values for scenarios. */
const CONTROL = /^CORESWEEP_(?:HOME|AUTHORIZED_HOSTS|APPROVED_POLICY|ISOLATION|PROJECT|TEST_\w+)$/;

/** Values that must not appear in any output. */
export const secretsIn = (env: Record<string, string | undefined>): string[] =>
  Object.entries(env).flatMap(([k, v]) => (v && k.startsWith('CORESWEEP_') && !CONTROL.test(k) ? [v] : []));

/** Removes credentials, card numbers and e-mail addresses from free text. */
export function redact(text: string, known: readonly string[] = []): string {
  let out = text;
  // Longest first, so a secret that contains another one is removed whole.
  for (const s of [...known].filter((k) => k.length >= 4).sort((a, b) => b.length - a.length)) {
    out = out.replaceAll(s, MASK);
    const encoded = encodeURIComponent(s);
    if (encoded !== s) out = out.replaceAll(encoded, MASK);
  }
  for (const [re, to] of PATTERNS) out = out.replace(re, to);
  return out.replace(/\b\d(?:[ -]?\d){12,18}\b/g, (m) => (luhn(m.replace(/\D/g, '')) ? '[card]' : m));
}

/** Fields that CoreSweep fills from fixed lists. Masking part of a word in them would break the report. */
const FIXED = new Set(['id', 'group', 'elementId', 'platform', 'browser', 'isolation', 'status', 'risk', 'severity', 'rule', 'action']);

/** Applies {@link redact} to every string in a JSON-like value. */
export function redactDeep<T>(value: T, known: readonly string[] = []): T {
  if (typeof value === 'string') return redact(value, known) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, known)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, FIXED.has(k) && typeof v === 'string' ? v : redactDeep(v, known)]),
    ) as T;
  }
  return value;
}
