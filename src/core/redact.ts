const MASK = '[redacted]';

/** Page text may contain terminal escape sequences. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the purpose
const CONTROLS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
export const plain = (s: string): string => s.replace(CONTROLS, '');
/** For text from the app or the project: it must not start a line of its own. */
export const line = (s: string): string => plain(s.replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' '));

const WORDS =
  'pass(?:word|wd|phrase|code)?|pwd|secrets?|token|(?:api|access|private|secret|signing)[-_]?key|credentials?|auth(?:orization)?|session(?:[-_]?id)?|cookie|otp|pin|cvv|cvc';
const KIN = 'access|refresh|id|client|auth|csrf|xsrf|session|bearer|user|new|old|current';
/** The same words inside a name such as accessToken. */
const HUMPS =
  'Pass(?:word|wd|phrase|code)?|Secrets?|Tokens?|(?:Api|Access|Private|Secret|Signing)Key|Credentials?|Auth(?:orization)?|Session(?:Id|ID)?|Cookie|Otp|OTP|Pin|PIN|Cvv|CVV|Cvc|CVC';
/** "password_confirmation" and "password2" hold the same value as "password". */
const TAIL = '(?:[-_]?(?:confirm(?:ation)?|again|repeat|verify|new|old|current|\\d{1,2}))?';
/**
 * A field with its value. A quoted value ends at its quote, or where the text
 * was cut off, a list at its bracket, and any other value at the first
 * separator. Every part has a limit, because the app controls the text.
 */
const field = (name: string, flags: string): RegExp =>
  new RegExp(
    `((?<![\\w-])${name}${TAIL}\\\\{0,3}["']?\\s{0,20}(?:[=:]|%3[AD])\\s{0,20})(?!["']?\\[redacted\\])(?:"(?:[^"\\\\\\n]|\\\\.){1,4000}"?|'(?:[^'\\\\\\n]|\\\\.){1,4000}'?|\\\\{1,3}"[^"\\\\\\n]{1,4000}(?:\\\\{1,3}")?|\\[[^\\]\\n]{1,4000}\\]?|\\{[^{}\\n]{1,4000}\\}?|\\\\{0,3}["']?[^\\s"'&,;}<]+["']?)`,
    flags,
  );

/** Keeps the quotes around the value, so that a masked JSON text stays JSON. */
const hideValue = (whole: string, name: string): string => {
  if (whole[name.length] === '[') return `${name}["${MASK}"]`;
  if (whole[name.length] === '{') return `${name}"${MASK}"`;
  const [, open = '', close = ''] = /^(\\{0,3}["']?)[\s\S]*?(\\{0,3}["']?)$/.exec(whole.slice(name.length)) ?? [];
  return name + (open && open === close ? open + MASK + close : MASK);
};

const PATTERNS: [RegExp, string | typeof hideValue][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK],
  [/(?<![\w-])eyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]*/g, MASK],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{20,}|npm_[A-Za-z0-9]{20,})/g, MASK],
  [/\b(?:sk|pk|rk)[-_](?:live|test|ant|proj)[-_][\w-]{10,}/g, MASK],
  [/\bxox[abeoprs]-[\w-]{10,}/g, MASK],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, MASK],
  [/\bAIza[\w-]{30,}/g, MASK],
  [/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, `$1 ${MASK}`],
  [/(\/\/[^/\s:@]+:)[^@\s/]+@/g, `$1${MASK}@`],
  // "Authorization: Token ..." has the secret in its second word.
  [
    /((?<![\w-])(?:proxy-)?authorization\\{0,3}["']?\s{0,20}[=:]\s{0,20}\\{0,3}["']?)(?:Token|Api-?Key|Key|SSWS|Digest|OAuth|Negotiate|AWS4-HMAC-SHA256)\s{1,20}[^"'\r\n<]{1,4000}/gi,
    `$1${MASK}`,
  ],
  // Every value of a cookie header can be the session.
  [/((?<![\w-])(?:set-)?cookie\\{0,3}["']?\s{0,20}:\s{0,20}\\{0,3}["']?)[^\s=;"']{1,100}=[^"'\r\n<]{1,4000}/gi, `$1${MASK}`],
  // access_token=..., "x-api-key": "...", and clientSecret: ...
  [field(`(?:[\\w-]{0,40}[-_])?(?:${KIN})?(?:${WORDS})`, 'gi'), hideValue],
  [field(`[a-zA-Z0-9]{0,40}[a-z0-9](?:${HUMPS})`, 'g'), hideValue],
  [/((?<![\w-])tokens\\{0,3}["']?\s{0,20}[=:]\s{0,20})\[[^\]\n]{1,4000}\]?/gi, hideValue],
  // PGPASSWORD=... and DBPassword=...
  [field('[a-z0-9]{1,20}(?:password|passwd|passphrase)', 'gi'), hideValue],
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
const CONTROL =
  /^CORESWEEP_(?:HOME|AUTHORIZED_HOSTS|APPROVED_POLICY|ISOLATION|PROJECT|RUN_LIST|APPIUM_SERVER|TEST_(?:BROWSERS|DOCKER|ANDROID))$/;

/** Values that must not appear in any output. */
export const secretsIn = (env: Record<string, string | undefined>): string[] =>
  Object.entries(env).flatMap(([k, v]) => (v && k.startsWith('CORESWEEP_') && !CONTROL.test(k) ? [v] : []));

/** The ways in which an app writes a value into addresses, bodies and markup. */
function forms(s: string): string[] {
  const query = encodeURIComponent(s);
  const form = new URLSearchParams([['', s]]).toString().slice(1);
  const lower = (x: string) => x.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
  const html = s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const markup = html.replaceAll('"', '&quot;');
  const json = JSON.stringify(s).slice(1, -1);
  return [s, s.replace(/\s+/g, ' ').trim(), json, JSON.stringify(json).slice(1, -1), query, lower(query), form, lower(form)].concat(
    encodeURI(s),
    html,
    markup,
    markup.replaceAll("'", '&#39;'),
  );
}

/** Shortest piece of a value that counts as the value cut off. */
const PIECE = 8;
/** Texts from pages are cut at 120 characters or later, and nothing is cut before the 40th. */
const CUT = 100;
const SHORTEST = 40;
const CLOSES: Record<string, string> = { '"': '"', "'": "'", '`': '`', ')': '(', ']': '[' };

/** Whether a text was possibly cut at this place: it ends there, or a quoted part of it does. */
function cutAt(text: string, start: number, end: number): boolean {
  if (end >= text.length) return end >= SHORTEST;
  if (text[end] === '…' || text.startsWith('...', end)) return true;
  const open = CLOSES[text[end] ?? ''];
  if (!open) return false;
  const before = text.slice(Math.max(0, start - 1000), start).lastIndexOf(open);
  return before >= 0 && end - Math.max(0, start - 1000) - before > SHORTEST;
}

/** Removes the start of known values whose end was cut off. The same word elsewhere is no secret. */
function redactCut(text: string, values: readonly string[]): string {
  const heads = new Map<string, string[]>();
  for (const s of values) if (s.length > PIECE) heads.set(s.slice(0, PIECE), [...(heads.get(s.slice(0, PIECE)) ?? []), s]);
  const holes: [number, number][] = [];
  for (const [head, forms] of heads)
    for (let i = text.indexOf(head); i >= 0; i = text.indexOf(head, i + 1)) {
      // Several forms of a value start alike. The one that fits best says where the piece ends.
      const n = Math.max(
        ...forms.map((s) => {
          let k = PIECE;
          while (k < s.length && text[i + k] === s[k]) k += 1;
          return k;
        }),
      );
      if (cutAt(text, i, i + n)) holes.push([i, i + n]);
    }
  let out = '';
  let from = 0;
  for (const [a, b] of holes.sort((x, y) => x[0] - y[0])) {
    if (a >= from) out += text.slice(from, a) + MASK;
    from = Math.max(from, b);
  }
  out += text.slice(from);
  // At the end of a long text even a few characters are a piece of the value.
  if (out.length >= CUT)
    for (let n = PIECE; n >= 4; n -= 1) if (values.some((s) => s.length > n && out.endsWith(s.slice(0, n)))) return out.slice(0, -n) + MASK;
  return out;
}

/** Removes credentials, card numbers and e-mail addresses from free text. */
export function redact(text: string, known: readonly string[] = []): string {
  let out = text;
  // Longest first, so a secret that contains another one is removed whole.
  const values = [...new Set(known.filter((k) => k.length >= 4).flatMap(forms))].filter((k) => k.length >= 4);
  values.sort((a, b) => b.length - a.length);
  for (const s of values) out = out.replaceAll(s, MASK);
  out = redactCut(out, values);
  for (const [re, to] of PATTERNS) out = typeof to === 'string' ? out.replace(re, to) : out.replace(re, to);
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
