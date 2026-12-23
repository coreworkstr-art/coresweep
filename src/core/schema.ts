import { z } from 'zod';

export const PLATFORMS = ['web', 'android', 'ios'] as const;
export const BROWSERS = ['chromium', 'firefox', 'webkit'] as const;

/**
 * Terminal states of a ledger entry. `pending` is the only non-terminal one:
 * a run that ends with a pending entry is never reported as successful.
 */
export const STATUSES = ['pending', 'verified', 'exercised', 'failed', 'blocked', 'unreachable', 'skipped'] as const;
export type Status = (typeof STATUSES)[number];

export const RISKS = ['delete', 'payment', 'send', 'session', 'account', 'external', 'unknown'] as const;
export type Risk = (typeof RISKS)[number];

export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;
export type Severity = (typeof SEVERITIES)[number];

export const elementSchema = z.object({
  id: z.string(),
  platform: z.enum(PLATFORMS),
  /** Normalised route (web) or screen/activity (mobile). */
  screen: z.string(),
  role: z.string(),
  name: z.string(),
  /** Selector candidates, most resilient first. */
  locators: z.array(z.string()).min(1),
  frame: z.string().default(''),
  inputType: z.string().optional(),
  href: z.string().optional(),
  /** Text of the closest dialog, form or section; feeds the safety policy. */
  context: z.string().default(''),
  /** Groups repeated controls such as the Edit button of every table row. */
  group: z.string(),
  disabled: z.boolean().default(false),
});
export type ElementRecord = z.infer<typeof elementSchema>;

export const stepSchema = z.object({
  action: z.enum(['goto', 'click', 'fill', 'select', 'check', 'press', 'hover', 'upload', 'back', 'swipe', 'launch']),
  locators: z.array(z.string()).optional(),
  frame: z.string().optional(),
  /** Name of the control, to recognise it again. */
  name: z.string().optional(),
  value: z.string().optional(),
  /** State-changing requests stay blocked while this step is repeated. */
  guarded: z.boolean().optional(),
  label: z.string(),
});
export type Step = z.infer<typeof stepSchema>;

export const findingSchema = z.object({
  id: z.string(),
  rule: z.string(),
  severity: z.enum(SEVERITIES),
  title: z.string(),
  detail: z.string(),
  screen: z.string(),
  elementId: z.string().optional(),
  steps: z.array(stepSchema).default([]),
  evidence: z.array(z.string()).default([]),
  help: z.string().optional(),
  occurrences: z.number().int().positive().default(1),
});
export type Finding = z.infer<typeof findingSchema>;

export const ledgerEntrySchema = z.object({
  element: elementSchema,
  status: z.enum(STATUSES),
  reason: z.string().default(''),
  risk: z.enum(RISKS).optional(),
  path: z.array(stepSchema).default([]),
  findings: z.array(z.string()).default([]),
  effects: z.array(z.string()).default([]),
});
export type LedgerEntry = z.infer<typeof ledgerEntrySchema>;

export const scenarioResultSchema = z.object({
  name: z.string(),
  file: z.string(),
  status: z.enum(['passed', 'failed']),
  durationMs: z.number(),
  healed: z.array(z.string()).default([]),
  error: z.string().optional(),
  evidence: z.array(z.string()).default([]),
});
export type ScenarioResult = z.infer<typeof scenarioResultSchema>;

export const reportSchema = z.object({
  schemaVersion: z.literal(1),
  tool: z.object({ name: z.literal('coresweep'), version: z.string() }),
  target: z.string(),
  platform: z.enum(PLATFORMS),
  browser: z.string().optional(),
  isolation: z.enum(['container', 'emulator', 'simulator', 'local']),
  startedAt: z.string(),
  durationMs: z.number(),
  verdict: z.enum(['pass', 'fail', 'incomplete']),
  completeness: z.enum(['complete', 'sampled', 'incomplete']),
  counts: z.record(z.enum(STATUSES), z.number()),
  screens: z.array(z.string()),
  entries: z.array(ledgerEntrySchema),
  findings: z.array(findingSchema),
  scenarios: z.array(scenarioResultSchema),
  blockedRequests: z.array(z.object({ method: z.string(), url: z.string(), reason: z.string() })),
  notes: z.array(z.string()),
  /** Head of the SHA-256 chain over entries, findings and scenarios. */
  chain: z.string(),
});
export type Report = z.infer<typeof reportSchema>;

const hostname = z
  .string()
  .regex(/^[a-z0-9.-]+$/i, 'expected a bare host name without scheme, port or wildcard')
  .transform((h) => h.toLowerCase());

export const policySchema = z
  .object({
    /**
     * strict: aborts every state-changing request.
     * safe:   aborts state changes that look destructive or that cannot be judged.
     */
    mode: z.enum(['strict', 'safe']).default('safe'),
    /** Risk categories the owner of a disposable test account has opted in to. */
    allow: z.array(z.enum(RISKS)).default([]),
    /** Extra origins the app may send state-changing requests to, e.g. its API. */
    allowOrigins: z.array(z.url()).default([]),
    /** read: other origins may serve GET resources. block: same origin only. */
    thirdParty: z.enum(['read', 'block']).default('read'),
    /** Extra words that mark a control as destructive in this app. */
    dangerWords: z.array(z.string().min(2)).default([]),
  })
  .strict();
export type PolicyConfig = z.infer<typeof policySchema>;

export const configSchema = z
  .object({
    $schema: z.string().optional(),
    url: z.url({ protocol: /^https?$/ }).optional(),
    browser: z.enum(BROWSERS).default('chromium'),
    policy: policySchema.prefault({}),
    budget: z
      .object({
        maxScreens: z.number().int().positive().default(50),
        maxElements: z.number().int().positive().default(1000),
        maxMinutes: z.number().positive().default(20),
        /** How many look-alike controls (table rows, cards) to exercise per group. */
        maxSimilar: z.number().int().positive().default(3),
      })
      .strict()
      .prefault({}),
    workers: z.number().int().min(1).max(16).default(4),
    checks: z
      .object({
        accessibility: z.boolean().default(true),
        responsive: z.boolean().default(true),
        keyboard: z.boolean().default(true),
        security: z.boolean().default(true),
        performance: z.boolean().default(true),
        content: z.boolean().default(true),
        forms: z.boolean().default(true),
        offline: z.boolean().default(true),
        visual: z.boolean().default(false),
      })
      .strict()
      .prefault({}),
    viewports: z.array(z.object({ width: z.number().int().min(240), height: z.number().int().min(240) }).strict()).default([
      { width: 320, height: 640 },
      { width: 768, height: 1024 },
      { width: 1440, height: 900 },
    ]),
    /** Playwright storage state file that holds a signed-in test session. */
    storageState: z.string().optional(),
    /** Routes to visit in addition to the ones discovered by following links. */
    routes: z.array(z.string().startsWith('/')).default([]),
    exclude: z.array(z.string()).default([]),
    scenarios: z.string().default('coresweep/scenarios'),
    output: z.string().default('.coresweep'),
    failOn: z.enum(SEVERITIES).default('high'),
    mobile: z
      .object({
        platform: z.enum(['android', 'ios']),
        app: z.string(),
        /** Appium server. Loopback only. */
        server: z
          .url()
          .refine((u) => ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(u).hostname), 'Appium must run on this machine')
          .default('http://127.0.0.1:4723'),
        device: z.string().optional(),
        /**
         * off: the device has no connection, so nothing can leave it.
         * on:  for apps that already talk to a disposable test backend.
         */
        network: z.enum(['off', 'on']).default('off'),
        activity: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type Config = z.infer<typeof configSchema>;

export { hostname as hostnameSchema };
