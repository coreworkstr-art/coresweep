import type { Report, Step } from './core/schema.js';
import { type Action, actionText, type Expectation, type Scenario, type Target } from './scenario/schema.js';

const q = (s: string): string =>
  JSON.stringify(s)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
const env = (s: string): string => {
  const parts = s.split(/\$\{env\.(CORESWEEP_\w+)\}/);
  return parts.length === 1
    ? q(s)
    : parts
        .map((p, i) => (i % 2 ? `process.env.${p}!` : p && q(p)))
        .filter(Boolean)
        .join(' + ');
};
const comment = (s: string): string => s.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\*\//g, '* /');

const ROLES = 'button link textbox checkbox radio combobox searchbox spinbutton switch tab menuitem option slider heading'.split(' ');

function loc(t: Target): string {
  // Mirrors the lookup of the scenario runner: any role, then label, then text.
  if (typeof t === 'string') return `named(page, ${q(t)})`;
  let l: string;
  if (t.css) l = `page.locator(${q(t.css)})`;
  else if (t.testId) l = `page.getByTestId(${q(t.testId)})`;
  else if (t.role) l = t.name ? `page.getByRole(${q(t.role)}, { name: ${q(t.name)}, exact: true })` : `page.getByRole(${q(t.role)})`;
  else if (t.label) l = `page.getByLabel(${q(t.label)}, { exact: true })`;
  else l = `page.getByText(${q(t.text ?? '')})`;
  return t.nth ? `${l}.nth(${t.nth - 1})` : l;
}

function expectation(e: Expectation): string {
  if ('visible' in e) return `await expect(${loc(e.visible)}).toBeVisible();`;
  if ('hidden' in e) return `await expect(${loc(e.hidden)}).toBeHidden();`;
  if ('enabled' in e) return `await expect(${loc(e.enabled)}).toBeEnabled();`;
  if ('disabled' in e) return `await expect(${loc(e.disabled)}).toBeDisabled();`;
  if ('checked' in e) return `await expect(${loc(e.checked)}).toBeChecked();`;
  if ('unchecked' in e) return `await expect(${loc(e.unchecked)}).not.toBeChecked();`;
  if ('url' in e)
    return `await expect(page).toHaveURL((u) => u.pathname + u.search + u.hash === ${q(e.url)} || u.pathname === ${q(e.url)});`;
  if ('title' in e) return `await expect(page).toHaveTitle(${q(e.title)});`;
  if ('text' in e) return `await expect(${loc(e.text.target)}).toContainText(${q(e.text.contains)});`;
  if ('value' in e) return `await expect(${loc(e.value.target)}).toHaveValue(${env(e.value.is)});`;
  if ('count' in e) return `await expect(${loc(e.count.target)}).toHaveCount(${e.count.is});`;
  if ('request' in e) {
    const { method, path, status } = e.request;
    return `await expect.poll(() => responses.some((r) => r.method === ${q(method.toUpperCase())} && r.path === ${q(path)}${status ? ` && r.status === ${status}` : ''})).toBe(true);`;
  }
  if ('accessible' in e)
    return "expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()).violations).toEqual([]);";
  return 'expect(errors).toEqual([]);';
}

function action(a: Action): string {
  if ('expect' in a) return expectation(a.expect);
  if ('goto' in a) return `await page.goto(${q(a.goto)});`;
  if ('click' in a) return `await ${loc(a.click)}.click();`;
  if ('tap' in a) return `await ${loc(a.tap)}.click();`;
  if ('fill' in a) return `await ${loc(a.fill.target)}.fill(${env(a.fill.value)});`;
  if ('select' in a) return `await ${loc(a.select.target)}.selectOption(${q(a.select.value)});`;
  if ('check' in a) return `await ${loc(a.check)}.check();`;
  if ('uncheck' in a) return `await ${loc(a.uncheck)}.uncheck();`;
  if ('hover' in a) return `await ${loc(a.hover)}.hover();`;
  if ('press' in a) return `await page.keyboard.press(${q(a.press)});`;
  if ('upload' in a)
    return `await ${loc(a.upload.target)}.setInputFiles({ name: ${q(a.upload.name)}, mimeType: 'application/octet-stream', buffer: Buffer.from(${q(a.upload.content)}) });`;
  if ('back' in a) return 'await page.goBack();';
  if ('reload' in a) return 'await page.reload();';
  if ('offline' in a) return `await page.context().setOffline(${a.offline});`;
  if ('mock' in a) {
    const m = a.mock;
    const method = m.method ? `if (route.request().method() !== ${q(m.method.toUpperCase())}) return route.fallback(); ` : '';
    const delay = m.delayMs ? `await new Promise((r) => setTimeout(r, ${m.delayMs})); ` : '';
    return `await page.route((u) => u.pathname === ${q(m.path)}, async (route) => { ${method}${delay}await route.fulfill({ status: ${m.status}, json: ${JSON.stringify(m.json ?? null)} }); });`;
  }
  throw new Error(`"${actionText(a)}" only exists for mobile apps and has no Playwright equivalent`);
}

/** Playwright Test source that repeats a scenario without CoreSweep. */
export function scenarioToPlaywright(s: Scenario): string {
  const body = s.steps.map((a) => `  ${action(a)}`).join('\n');
  const uses = [
    s.viewport ? `viewport: { width: ${s.viewport.width}, height: ${s.viewport.height} }` : '',
    s.colorScheme ? `colorScheme: ${q(s.colorScheme)}` : '',
    s.locale ? `locale: ${q(s.locale)}` : '',
  ].filter(Boolean);
  const named = body.includes('named(page,');
  const responses = body.includes('responses.some');
  const errors = body.includes('expect(errors)');
  return [
    `import { expect, ${named ? 'type Page, ' : ''}test } from '@playwright/test';`,
    body.includes('AxeBuilder') ? "import { AxeBuilder } from '@axe-core/playwright';" : '',
    '',
    `// Generated by CoreSweep. Set use.baseURL in playwright.config.ts to the address of the app.`,
    s.description ? `// ${comment(s.description)}` : '',
    uses.length ? `test.use({ ${uses.join(', ')} });\n` : '',
    named
      ? `/** The control or text that a user would call by this name. */\nfunction named(page: Page, name: string) {\n  const roles = [${ROLES.map(q).join(', ')}] as const;\n  return roles\n    .map((r) => page.getByRole(r, { name, exact: true }))\n    .reduce((a, b) => a.or(b))\n    .or(page.getByLabel(name, { exact: true }))\n    .or(page.getByPlaceholder(name, { exact: true }))\n    .or(page.getByText(name, { exact: true }))\n    .filter({ visible: true })\n    .first();\n}\n`
      : '',
    `test(${q(s.name)}, async ({ page }) => {`,
    responses
      ? "  const responses: { method: string; path: string; status: number }[] = [];\n  page.on('response', (r) => responses.push({ method: r.request().method(), path: new URL(r.url()).pathname, status: r.status() }));"
      : '',
    errors ? "  const errors: string[] = [];\n  page.on('pageerror', (e) => errors.push(e.message));" : '',
    body,
    '});',
    '',
  ]
    .filter((l, i, all) => l !== '' || all[i - 1] !== '')
    .join('\n');
}

const stepLine = (s: Step): string => {
  if (s.action === 'goto') return `  await page.goto(${q(s.value ?? '/')});`;
  const scope = s.frame
    ? s.frame
        .split(' >>> ')
        .map((f) => `.frameLocator(${q(f)})`)
        .join('')
    : '';
  if (s.action === 'press' && !s.locators) return `  await page.keyboard.press(${q(s.value ?? 'Escape')});`;
  const l = `page${scope}.locator(${q(s.locators?.[0] ?? 'body')})`;
  if (s.action === 'hover') return `  await ${l}.hover();`;
  if (s.action === 'press') return `  await ${l}.press(${q(s.value ?? 'Enter')});`;
  if (s.action === 'select') return `  await ${l}.selectOption(${q(s.value ?? '')});`;
  if (s.action === 'check') return `  await ${l}.check();`;
  return s.action === 'fill' ? `  await ${l}.fill(${q(s.value ?? '')});` : `  await ${l}.click();`;
};

/**
 * One smoke test per screen plus a reproduction for every finding that a
 * script can check on its own.
 */
export function reportToPlaywright(r: Report): string {
  const tests = r.screens
    .filter((s) => !r.findings.some((f) => f.screen === s && ['not-found', 'page-unavailable'].includes(f.rule)))
    .map((s) => {
      const url = r.entries.find((e) => e.element.screen === s)?.path[0]?.value ?? s;
      return `test(${q(`${s} opens without errors`)}, async ({ page }) => {\n  const res = await page.goto(${q(url)});\n  expect(res?.status() ?? 200).toBeLessThan(400);\n  await expect(page.locator('body')).not.toBeEmpty();\n  expect(problems(page)).toEqual([]);\n});`;
    });
  for (const f of r.findings.filter((x) => ['uncaught-error', 'server-error'].includes(x.rule) && x.elementId && x.steps.length)) {
    tests.push(
      `// ${comment(f.title)}\ntest(${q(`regression ${f.id}: ${f.rule} on ${f.screen}`)}, async ({ page }) => {\n${f.steps.map(stepLine).join('\n')}\n  await page.waitForLoadState('networkidle');\n  expect(problems(page)).toEqual([]);\n});`,
    );
  }
  return `import { expect, type Page, test } from '@playwright/test';

// Generated by CoreSweep. Set use.baseURL in playwright.config.ts to the address of the app.
const seen = new WeakMap<Page, string[]>();
const problems = (page: Page) => seen.get(page) ?? [];

test.beforeEach(({ page }) => {
  const list: string[] = [];
  seen.set(page, list);
  page.on('pageerror', (e) => list.push(e.message));
  page.on('response', (r) => { if (r.status() >= 500) list.push(\`\${r.status()} \${r.url()}\`); });
});

${tests.join('\n\n')}
`;
}

export interface Comparison {
  newFindings: Report['findings'];
  fixedFindings: Report['findings'];
  lostControls: string[];
  newControls: string[];
}

/** What changed between two runs of the same app. */
export function compare(before: Report, after: Report): Comparison {
  const ids = (r: Report) => new Set(r.findings.map((f) => f.id));
  const controls = (r: Report) =>
    new Map(r.entries.map((e) => [e.element.id, `${e.element.screen} ${e.element.role} "${e.element.name}"`]));
  const [a, b, ca, cb] = [ids(before), ids(after), controls(before), controls(after)];
  return {
    newFindings: after.findings.filter((f) => !a.has(f.id)),
    fixedFindings: before.findings.filter((f) => !b.has(f.id)),
    lostControls: [...ca].filter(([id]) => !cb.has(id)).map(([, l]) => l),
    newControls: [...cb].filter(([id]) => !ca.has(id)).map(([, l]) => l),
  };
}
