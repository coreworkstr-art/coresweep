import { parse } from 'yaml';
import { z } from 'zod';

const roleTarget = z
  .object({
    role: z.string().optional(),
    name: z.string().optional(),
    testId: z.string().optional(),
    label: z.string().optional(),
    text: z.string().optional(),
    css: z.string().optional(),
    /** 1-based position when several controls match on purpose. */
    nth: z.number().int().positive().optional(),
  })
  .strict()
  .refine((t) => Boolean(t.role ?? t.testId ?? t.label ?? t.text ?? t.css), 'needs role, testId, label, text or css');

/** A plain string means "the control or text a user would call this". */
export const targetSchema = z.union([z.string().min(1), roleTarget]);
export type Target = z.infer<typeof targetSchema>;

const one = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();

export const expectSchema = z.union([
  one({ visible: targetSchema }),
  one({ hidden: targetSchema }),
  one({ enabled: targetSchema }),
  one({ disabled: targetSchema }),
  one({ checked: targetSchema }),
  one({ unchecked: targetSchema }),
  one({ url: z.string() }),
  one({ title: z.string() }),
  one({ text: one({ target: targetSchema, contains: z.string() }) }),
  one({ value: one({ target: targetSchema, is: z.string() }) }),
  one({ count: one({ target: targetSchema, is: z.number().int().min(0) }) }),
  one({ request: one({ method: z.string().default('POST'), path: z.string(), status: z.number().int().optional() }) }),
  one({ noErrors: z.literal(true) }),
  one({ accessible: z.literal(true) }),
]);
export type Expectation = z.infer<typeof expectSchema>;

export const actionSchema = z.union([
  one({ goto: z.string().startsWith('/') }),
  one({ click: targetSchema }),
  one({ tap: targetSchema }),
  one({ fill: one({ target: targetSchema, value: z.string() }) }),
  one({ select: one({ target: targetSchema, value: z.string() }) }),
  one({ check: targetSchema }),
  one({ uncheck: targetSchema }),
  one({ hover: targetSchema }),
  one({ press: z.string() }),
  one({ upload: one({ target: targetSchema, name: z.string(), content: z.string().max(100_000) }) }),
  one({ back: z.literal(true) }),
  one({ reload: z.literal(true) }),
  one({ swipe: z.enum(['up', 'down', 'left', 'right']) }),
  one({ rotate: z.enum(['portrait', 'landscape']) }),
  one({ offline: z.boolean() }),
  one({
    mock: one({
      path: z.string().startsWith('/'),
      method: z.string().optional(),
      status: z.number().int().min(100).max(599).default(200),
      json: z.json().optional(),
      delayMs: z.number().int().min(0).max(30_000).default(0),
    }),
  }),
  one({ expect: expectSchema }),
]);
export type Action = z.infer<typeof actionSchema>;

export const scenarioSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    tags: z.array(z.string()).default([]),
    viewport: z.object({ width: z.number().int(), height: z.number().int() }).strict().optional(),
    colorScheme: z.enum(['light', 'dark']).optional(),
    locale: z.string().optional(),
    steps: z.array(actionSchema).min(1),
  })
  .strict();
export type Scenario = z.infer<typeof scenarioSchema>;

export function parseScenario(text: string, file = 'scenario'): Scenario {
  if (text.length > 200_000) throw new Error(`${file}: scenario file is larger than 200 kB`);
  let raw: unknown;
  try {
    raw = parse(text, { maxAliasCount: 20 });
  } catch (e) {
    throw new Error(`${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const r = scenarioSchema.safeParse(raw);
  if (r.success) return r.data;
  const lines = r.error.issues.map((i) => {
    const step = i.path[0] === 'steps' && typeof i.path[1] === 'number' ? ` (step ${i.path[1] + 1})` : '';
    return `  - ${i.path.join('.') || 'scenario'}${step}: ${i.code === 'invalid_union' ? 'unknown action or wrong shape' : i.message}`;
  });
  throw new Error(`${file} is not a valid scenario:\n${lines.join('\n')}`);
}

const ENV_PREFIX = 'CORESWEEP_';

/**
 * Expands ${env.CORESWEEP_X}. Other variables are refused: a scenario from an
 * untrusted pull request must not be able to type CI secrets into a page.
 */
export function expand(value: string, env: Record<string, string | undefined>, secrets: Set<string>): string {
  return value.replace(/\$\{env\.(\w+)\}/g, (_, name: string) => {
    if (!name.startsWith(ENV_PREFIX)) throw new Error(`Scenarios may only read variables that start with ${ENV_PREFIX}, not ${name}`);
    const v = env[name];
    if (v === undefined) throw new Error(`Environment variable ${name} is not set`);
    if (v.length >= 4) secrets.add(v);
    return v;
  });
}

export const targetText = (t: Target): string =>
  typeof t === 'string'
    ? `"${t}"`
    : Object.entries(t)
        .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
        .join(' ');

/** Human-readable form of a step, used in logs, errors and reports. */
export function actionText(a: Action): string {
  const [key, v] = Object.entries(a)[0] as [string, unknown];
  if (key === 'expect') {
    const [k, x] = Object.entries(v as object)[0] as [string, unknown];
    const isTarget = targetSchema.safeParse(x).success && !['url', 'title'].includes(k);
    return `expect ${k} ${isTarget ? targetText(x as Target) : JSON.stringify(x)}`;
  }
  if (v && typeof v === 'object' && 'target' in v) return `${key} ${targetText(v.target as Target)}`;
  return targetSchema.safeParse(v).success ? `${key} ${targetText(v as Target)}` : `${key} ${JSON.stringify(v)}`;
}
