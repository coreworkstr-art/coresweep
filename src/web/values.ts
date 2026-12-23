import type { RawField } from './inpage.js';

export const PROBE_ATTR = 'data-coresweep-probe';
/** Harmless markup: an unescaped echo creates an element, nothing executes. */
export const PROBE = `<b ${PROBE_ATTR}="1">sweep</b>`;

type Hint = Pick<RawField, 'type' | 'name' | 'autocomplete' | 'label' | 'min' | 'max' | 'minLength' | 'maxLength' | 'options'> & {
  inputMode?: string;
};

const is = (f: Hint, re: RegExp): boolean => re.test(`${f.autocomplete} ${f.name} ${f.label}`.toLowerCase());

/** A plausible value for a field. Deterministic, and never real personal data. */
export function validValue(f: Hint): string {
  // Passcodes come before passwords, they often hide their digits.
  if (/^(?:text|password)$/.test(f.type) && is(f, /pass-?code|\bpin\b|one-time-code|\b\d.?digits?\b/))
    return clip('135790', f).replace(/x/g, '1');
  switch (f.type) {
    case 'email':
      return 'sweep@example.com';
    case 'url':
      return 'https://example.com/';
    case 'tel':
      return '+12025550123';
    case 'number':
    case 'range': {
      const min = Number.parseFloat(f.min);
      const max = Number.parseFloat(f.max);
      if (Number.isFinite(min)) return String(min);
      return Number.isFinite(max) ? String(Math.min(max, 1)) : '1';
    }
    case 'date':
      return f.min || '2030-01-15';
    case 'datetime-local':
      return f.min || '2030-01-15T10:30';
    case 'month':
      return f.min || '2030-01';
    case 'week':
      return f.min || '2030-W03';
    case 'time':
      return f.min || '10:30';
    case 'color':
      return '#336699';
    case 'password':
      return clip('Sweep-Test-9x!', f);
    case 'select':
      return f.options.find((o) => o !== '') ?? '';
    default:
      break;
  }
  if (is(f, /e-?mail/)) return 'sweep@example.com';
  if (is(f, /phone|\btel\b|mobile/)) return '+12025550123';
  if (is(f, /postal|\bzip/)) return '10001';
  if (is(f, /website|\burl\b/)) return 'https://example.com/';
  if (is(f, /quantity|amount|\bage\b|count/)) return '1';
  if (is(f, /cc-number|card.?number/)) return '4242424242424242';
  if (f.inputMode === 'numeric' || f.inputMode === 'decimal') return clip('12', f).replace(/x/g, '1');
  return clip('Sweep test', f);
}

function clip(value: string, f: Hint): string {
  let v = value;
  if (f.minLength > 0) v = v.padEnd(f.minLength, 'x');
  return f.maxLength >= 0 ? v.slice(0, f.maxLength) : v;
}

/** A value the field must reject, or undefined when it accepts anything. */
export function invalidValue(f: Hint): string | undefined {
  if (f.type === 'email' || (f.type === 'text' && is(f, /e-?mail/))) return 'not-an-email';
  if (f.type === 'url') return 'not a url';
  if (f.type === 'number') {
    if (f.min !== '' && Number.isFinite(Number(f.min))) return String(Number(f.min) - 1);
    if (f.max !== '' && Number.isFinite(Number(f.max))) return String(Number(f.max) + 1);
  }
  if ((f.type === 'text' || f.type === 'password' || f.type === 'textarea') && f.minLength > 1) return 'x'.repeat(f.minLength - 1);
  return undefined;
}

const FREE_TEXT = new Set(['text', 'textarea', 'search']);
export const acceptsText = (f: Pick<RawField, 'type'>): boolean => FREE_TEXT.has(f.type);

/** Long, multi-script input with characters that often break naive handling. */
export function extremeValue(f: Hint): string {
  const v = `O'Brien "quoted" \\ %00 ${'x'.repeat(2000)} مرحبا 你好 👩‍👩‍👧 İıŞş`;
  return f.maxLength >= 0 ? v.slice(0, f.maxLength) : v;
}

export interface FormCase {
  name: 'valid' | 'empty' | 'invalid' | 'markup' | 'extreme' | 'double';
  values: Map<string, string>;
  /** The app is expected to refuse this submission. */
  mustReject: boolean;
}

export function formCases(fields: RawField[]): FormCase[] {
  const valid = new Map(fields.map((f) => [f.selector, validValue(f)]));
  const withText = (make: (f: RawField) => string) =>
    new Map(fields.map((f) => [f.selector, acceptsText(f) && !is(f, /e-?mail/) ? make(f) : validValue(f)]));
  const cases: FormCase[] = [
    { name: 'valid', values: valid, mustReject: false },
    { name: 'double', values: valid, mustReject: false },
  ];
  if (fields.some((f) => f.required)) cases.push({ name: 'empty', values: new Map(), mustReject: true });
  const invalid = fields.map((f) => [f.selector, invalidValue(f)] as const).filter((x): x is [string, string] => x[1] !== undefined);
  if (invalid.length) cases.push({ name: 'invalid', values: new Map([...valid, ...invalid]), mustReject: true });
  if (fields.some(acceptsText)) {
    cases.push({
      name: 'markup',
      values: withText((f) => (f.maxLength >= 0 && f.maxLength < PROBE.length ? validValue(f) : PROBE)),
      mustReject: false,
    });
    cases.push({ name: 'extreme', values: withText(extremeValue), mustReject: false });
  }
  return cases;
}
