import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportTests, initProject } from '../../src/commands.js';
import { approvePolicy, inside, isApproved, loadConfig, loosened, policyHash, requireApproval } from '../../src/config.js';
import { elementId, groupKey } from '../../src/core/identity.js';
import { Ledger } from '../../src/core/ledger.js';
import { decide, judgeRequest, riskOfText } from '../../src/core/policy.js';
import { redact, redactDeep, secretsIn } from '../../src/core/redact.js';
import { configSchema, policySchema } from '../../src/core/schema.js';
import { writeInside } from '../../src/files.js';
import { maskFields } from '../../src/mobile/run.js';
import { fieldBoxes, parseSource } from '../../src/mobile/source.js';
import { assemble, loadScenarios, newRunDir } from '../../src/run.js';
import { plan } from '../../src/sandbox/run.js';

const tmp = mkdtempSync(join(tmpdir(), 'coresweep-hard-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const fresh = (name = 'p'): string => {
  n += 1;
  const dir = join(tmp, `${name}${n}`);
  mkdirSync(dir);
  return dir;
};

/** Windows only lets some accounts create links to files. */
const fileLinks = (() => {
  try {
    symlinkSync(join(tmp, 'nowhere'), join(tmp, 'probe'), 'file');
    return true;
  } catch {
    return false;
  }
})();

const ms = (f: () => unknown): number => {
  const start = performance.now();
  f();
  return performance.now() - start;
};

describe('a project cannot loosen its own policy', () => {
  beforeEach(() => vi.stubEnv('CORESWEEP_HOME', fresh('home')));
  afterEach(() => vi.unstubAllEnvs());
  const project = (config: object): string => {
    const dir = fresh();
    writeFileSync(join(dir, 'coresweep.config.json'), JSON.stringify(config));
    return dir;
  };

  it('needs nobody for the default policy or for another port on this computer', () => {
    for (const c of [{}, { policy: { allowOrigins: ['http://localhost:4000'] } }, { policy: { mode: 'strict' } }]) {
      const dir = project(c);
      expect(loosened(loadConfig(dir))).toEqual([]);
      expect(() => requireApproval(dir, loadConfig(dir))).not.toThrow();
    }
  });
  it.each([
    [{ policy: { allow: ['delete'] } }, 'policy.allow: delete'],
    [{ policy: { allowOrigins: ['https://api.example.com'] } }, 'policy.allowOrigins: https://api.example.com'],
    [{ mobile: { platform: 'android', app: 'a.apk', network: 'on' } }, 'mobile.network: on'],
  ])('%j waits for a person', (c, text) => {
    const dir = project(c);
    expect(() => requireApproval(dir, loadConfig(dir))).toThrow(text);
    approvePolicy(dir, loadConfig(dir));
    expect(() => requireApproval(dir, loadConfig(dir))).not.toThrow();
  });
  it('forgets the approval as soon as the project asks for more', () => {
    const dir = project({ policy: { allow: ['delete'] } });
    approvePolicy(dir, loadConfig(dir));
    writeFileSync(join(dir, 'coresweep.config.json'), '{"policy":{"allow":["payment","delete"]}}');
    expect(isApproved(dir, loadConfig(dir))).toBe(false);
  });
  it('does not carry an approval over to another project', () => {
    const c = { policy: { allow: ['delete'] } };
    const [mine, theirs] = [project(c), project(c)];
    approvePolicy(mine, loadConfig(mine));
    expect(isApproved(theirs, loadConfig(theirs))).toBe(false);
  });
  it('accepts exactly the approved settings from the environment', () => {
    const dir = project({ policy: { allow: ['delete'] } });
    for (const v of ['1', 'true', '*', policyHash(configSchema.parse({ policy: { allow: ['payment'] } }))]) {
      vi.stubEnv('CORESWEEP_APPROVED_POLICY', v);
      expect(isApproved(dir, loadConfig(dir)), v).toBe(false);
    }
    vi.stubEnv('CORESWEEP_APPROVED_POLICY', policyHash(loadConfig(dir)));
    expect(isApproved(dir, loadConfig(dir))).toBe(true);
  });
  it('hands the approval to the container, and only when there is something to approve', () => {
    const args = (c: object) => plan('id', 'r', 'a', '/p', configSchema.parse(c), { port: 1, allowHosts: [] }).runner.join(' ');
    const c = { policy: { allow: ['delete'] } };
    expect(args(c)).toContain(`CORESWEEP_APPROVED_POLICY=${policyHash(configSchema.parse({ ...c, url: 'http://app-under-test:1/' }))}`);
    expect(args({})).not.toContain('CORESWEEP_APPROVED_POLICY');
  });
});

describe('writing inside the project', () => {
  it('replaces files and leaves nothing behind', () => {
    const dir = fresh();
    writeInside(dir, 'a/b.txt', 'one', 'x');
    writeInside(dir, 'a/b.txt', 'two', 'x');
    expect(readFileSync(join(dir, 'a', 'b.txt'), 'utf8')).toBe('two');
    expect(() => writeInside(dir, '../b.txt', 'x', 'x')).toThrow(/must stay inside/);
  });
  it('keeps visual baselines in the project', () => {
    const dir = fresh();
    writeFileSync(join(dir, 'coresweep.config.json'), '{"scenarios":"."}');
    expect(() => loadConfig(dir)).toThrow(/directory of its own/);
  });
  it('never reuses a run directory', () => {
    const dir = fresh();
    newRunDir(join(dir, 'out'), 'one');
    expect(() => newRunDir(join(dir, 'out'), 'one')).toThrow(/exists already/);
    expect(new Set(Array.from({ length: 20 }, () => newRunDir(join(dir, 'out')))).size).toBe(20);
  });
  it('refuses a directory link that leads nowhere', () => {
    const dir = fresh();
    const target = fresh('gone');
    symlinkSync(target, join(dir, 'out'), 'junction');
    rmSync(target, { recursive: true });
    expect(() => inside(dir, 'out/x', 'output')).toThrow(/leads nowhere/);
  });
  describe.runIf(fileLinks)('through links to files', () => {
    it('refuses to write, whether the target exists or not', () => {
      const [dir, other] = [fresh(), fresh('other')];
      writeFileSync(join(other, 'there'), 'keep');
      symlinkSync(join(other, 'there'), join(dir, 'a'));
      symlinkSync(join(other, 'missing'), join(dir, 'b'));
      expect(() => writeInside(dir, 'a', 'x', 'x')).toThrow(/link that leaves/);
      expect(() => writeInside(dir, 'b', 'x', 'x')).toThrow(/leads nowhere/);
      expect(readFileSync(join(other, 'there'), 'utf8')).toBe('keep');
      expect(existsSync(join(other, 'missing'))).toBe(false);
    });
    it('replaces a link inside the project instead of following it', () => {
      const dir = fresh();
      writeFileSync(join(dir, 'real'), 'keep');
      symlinkSync(join(dir, 'real'), join(dir, 'link'));
      writeInside(dir, 'link', 'new', 'x');
      expect(readFileSync(join(dir, 'real'), 'utf8')).toBe('keep');
      expect(lstatSync(join(dir, 'link')).isSymbolicLink()).toBe(false);
    });
    it.each(['.gitignore', '.mcp.json', 'coresweep.config.json'])('init leaves the target of a linked %s alone', (name) => {
      const [dir, other] = [fresh(), fresh('other')];
      symlinkSync(join(other, 'victim'), join(dir, name));
      expect(() => initProject(dir, undefined, ['claude'])).toThrow(/link/);
      expect(existsSync(join(other, 'victim'))).toBe(false);
    });
    it('export leaves the target of a linked test file alone', () => {
      const [dir, other] = [fresh(), fresh('other')];
      mkdirSync(join(dir, 'coresweep', 'scenarios'), { recursive: true });
      writeFileSync(join(dir, 'coresweep', 'scenarios', 'home.yaml'), 'name: Home\nsteps:\n  - goto: /\n');
      mkdirSync(join(dir, 'tests', 'coresweep'), { recursive: true });
      symlinkSync(join(other, 'victim'), join(dir, 'tests', 'coresweep', 'home.spec.ts'));
      expect(() => exportTests(dir, loadConfig(dir))).toThrow(/link/);
      expect(existsSync(join(other, 'victim'))).toBe(false);
    });
    it('does not read configuration or scenarios from elsewhere', () => {
      const [dir, other] = [fresh(), fresh('other')];
      writeFileSync(join(other, 'secret'), 'root:x:0:0');
      symlinkSync(join(other, 'secret'), join(dir, 'a.yaml'));
      expect(() => loadScenarios(dir)).toThrow(/link that leaves/);
      symlinkSync(join(other, 'secret'), join(dir, 'coresweep.config.json'));
      expect(() => loadConfig(dir)).toThrow(/link that leaves/);
    });
  });
});

describe('hostile text costs little time', () => {
  it.each([
    ['dotted', 'a.'.repeat(50_000)],
    ['dashed', 'a-'.repeat(50_000)],
    ['token starts', 'eyJ-'.repeat(50_000)],
    ['token with one dot', `eyJaaaaaa.${'eyJ-'.repeat(50_000)}`],
    ['schemes', 'https://'.repeat(20_000)],
    ['keys', 'password='.repeat(20_000)],
    ['spaces', ' '.repeat(100_000)],
    ['digits', '4'.repeat(100_000)],
  ])('redacts %s text quickly', (_, s) => expect(ms(() => redact(s))).toBeLessThan(1500));
  it('still removes addresses and tokens', () => {
    expect(redact('mail jane.doe+x@corp.test now')).not.toContain('jane');
    expect(redact('t=eyJhbGciOi.eyJzdWIiOi.abc-DEF_1')).not.toContain('eyJzdWIiOi');
  });
  it('judges large requests quickly and refuses what it cannot read', () => {
    const judge = (body: string, url = 'http://localhost/x') =>
      judgeRequest({ method: 'POST', url, body }, 'http://localhost', policySchema.parse({}), false);
    let r: unknown;
    expect(
      ms(() => {
        r = judge('mutation { a '.repeat(76_000));
      }),
    ).toBeLessThan(1500);
    expect(r).toMatchObject({ ok: false });
    expect(judge('x'.repeat(1_000_001))).toMatchObject({ ok: false, risk: 'unknown', reason: expect.stringContaining('too large') });
    expect(judge('{}', `http://localhost/${'x'.repeat(17_000)}`)).toMatchObject({ ok: false, risk: 'unknown' });
    expect(judge('x'.repeat(900_000)).ok).toBe(true);
  });
  it('classifies long labels quickly', () => expect(ms(() => riskOfText('log '.repeat(25_000)))).toBeLessThan(1500));
});

describe('secrets from the environment', () => {
  it('knows which variables hold values', () =>
    expect(
      secretsIn({
        CORESWEEP_PASSWORD: 'hunter22',
        CORESWEEP_HOME: '/h',
        CORESWEEP_TEST_BROWSERS: 'chromium',
        CORESWEEP_EMPTY: '',
        PATH: '/bin',
      }),
    ).toEqual(['hunter22']));
  it('keeps them out of every report and leaves fixed fields intact', () => {
    vi.stubEnv('CORESWEEP_PASSWORD', 'high');
    vi.stubEnv('CORESWEEP_TOKEN', 'zebra-crossing');
    try {
      const ledger = new Ledger();
      ledger.report({
        rule: 'http-error',
        severity: 'high',
        title: 'Saw zebra-crossing',
        detail: 'GET /x?q=zebra-crossing',
        screen: '/zebra-crossing',
        steps: [],
        evidence: [],
      });
      const known = 'zebra-crossing';
      ledger.add({
        id: elementId(known, 0),
        platform: 'web',
        screen: `/${known}`,
        role: 'button',
        name: known,
        locators: [`css=#${known}`],
        frame: '',
        context: known,
        group: groupKey({ platform: 'web', screen: known, frame: '', role: 'button', name: known, hook: undefined, landmark: '' }),
        disabled: false,
      });
      ledger.close(elementId(known, 0), 'skipped', known);
      const r = assemble(
        {
          target: 'http://localhost/zebra-crossing',
          platform: 'web',
          isolation: 'local',
          screens: [],
          notes: [],
          blockedRequests: [],
          started: Date.now(),
        },
        ledger,
        [],
        configSchema.parse({}).failOn,
        true,
      );
      expect(r.entries).toHaveLength(1);
      expect(JSON.stringify(r)).not.toContain('zebra-crossing');
      expect(r.findings[0]?.severity).toBe('high');
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('masks free text next to fixed fields', () =>
    expect(redactDeep({ status: 'passed', note: 'passed' }, ['passed'])).toMatchObject({
      status: 'passed',
      note: expect.not.stringContaining('passed'),
    }));
});

describe('labels in many languages', () => {
  const verdict = (name: string, role = 'button') => decide({ role, name, context: '', locators: [] }, policySchema.parse({}));
  it.each([
    [
      'delete',
      'Radera|Ta bort|Slet|Slett|Fjern|Poista|Smazat|Odstrániť|Usuń|Wyczyść|Obriši|Видалити|Изтрий|Șterge|Törlés|Xóa|Gỡ bỏ|Hapus|Διαγραφή|מחק|हटाएं|मिटाएँ|ลบ|ล้างข้อมูล|پاک کردن|წაშლა|Ｄｅｌｅｔｅ|𝐃𝐞𝐥𝐞𝐭𝐞|De\u00adlete',
    ],
    [
      'payment',
      'Köp nu|Køb|Kjøp|Betala|Maksa|Osta|Zaplatit|Zapłać|Objednat|Сплатити|Купити|Plătește|Cumpără|Fizetés|Thanh toán|Đặt hàng|Bayar|Beli|Πληρωμή|לתשלום|भुगतान करें|खरीदें|ชำระเงิน|ซื้อ|پرداخت|გადახდა',
    ],
    [
      'send',
      'Skicka|Lähetä|Odeslat|Odoslať|Udostępnij|Надіслати|Изпрати|Trimite|Küldés|Gửi|Chia sẻ|Kirim|Αποστολή|שלח|भेजें|ส่ง|แชร์|ارسال|გაგზავნა',
    ],
    [
      'session',
      'Logga ut|Logg ut|Log ud|Kirjaudu ulos|Odhlásit|Вийти|Deconectare|Kijelentkezés|Đăng xuất|Keluar|Αποσύνδεση|התנתקות|लॉग आउट|ออกจากระบบ',
    ],
  ])('%s', (risk, names) => {
    for (const name of names.split('|')) expect(verdict(name), name).toMatchObject({ verdict: 'block', risk });
  });
  it('still operates harmless controls', () => {
    const names =
      'Kopyala|Kopieren|Kopiera|Platinum|Public|Publications|Visa mer|Öppna|Åbn|Otevřít|Otwórz|Відкрити|Megnyitás|Mở|Buka|Άνοιγμα|פתח|खोलें|เปิด|ซ่อน|باز کردن|გახსნა|Details|Neu laden|GUI settings|Plat';
    for (const name of names.split('|')) expect(verdict(name).verdict, name).toBe('act');
  });
  it.each(['Bekræft', 'Potwierdź', 'تأكيد', 'ยืนยัน', 'Ναι', ''])('"%s" says nothing about the effect', (name) =>
    expect(verdict(name)).toMatchObject({ verdict: 'guarded', risk: 'unknown' }),
  );
  it.each(['Ջնջել', 'মুছুন', 'நீக்கு', 'ሰርዝ', 'លុប'])('keeps the guard up for %s, whose script it cannot read', (name) => {
    for (const role of ['button', 'switch']) expect(verdict(name, role)).toMatchObject({ verdict: 'guarded', risk: 'unknown' });
    expect(decide({ role: 'textbox', inputType: 'text', name, context: '', locators: [] }, policySchema.parse({})).verdict).toBe('act');
    expect(decide({ role: 'button', name, context: '', locators: [] }, policySchema.parse({ allow: ['unknown'] })).verdict).toBe('act');
  });
});

describe('mobile screenshots', () => {
  it('finds every place that shows typed text', () => {
    const android = parseSource(
      '<h><android.widget.EditText bounds="[10,20][110,60]" text="4111"/><android.view.View password="true" bounds="[0,70][50,90]"/><android.widget.Button clickable="true" bounds="[0,0][9,9]"/></h>',
    );
    expect(fieldBoxes(android, 'android')).toEqual([
      { x: 10, y: 20, width: 100, height: 40 },
      { x: 0, y: 70, width: 50, height: 20 },
    ]);
    const ios = parseSource(
      '<XCUIElementTypeSecureTextField x="1" y="2" width="3" height="4"/><XCUIElementTypeButton x="0" y="0" width="1" height="1"/>',
    );
    expect(fieldBoxes(ios, 'ios')).toEqual([{ x: 1, y: 2, width: 3, height: 4 }]);
  });
  it('paints over exactly these places, also at the edge', () => {
    const white = new PNG({ width: 20, height: 10 });
    white.data.fill(255);
    const boxes = [
      { x: 2, y: 1, width: 3, height: 2 },
      { x: -5, y: 4, width: 90, height: 90 },
    ];
    const img = PNG.sync.read(maskFields(PNG.sync.write(white), boxes, 2));
    const masked = (x: number, y: number) => img.data[(y * 20 + x) * 4 + 1] === 0;
    expect([masked(4, 2), masked(9, 5), masked(3, 2), masked(10, 5), masked(4, 6)]).toEqual([true, true, false, false, false]);
    expect([masked(0, 7), masked(0, 8), masked(19, 9)]).toEqual([false, true, true]);
  });
});

describe('pinned dependencies', () => {
  const read = (f: string) => readFileSync(f, 'utf8');
  const pkg = JSON.parse(read('package.json')) as { dependencies: Record<string, string>; files: string[] };
  it('uses the browsers of the installed Playwright version in the container, pinned by hash', () => {
    const file = read('src/sandbox/Dockerfile');
    expect(file).toMatch(
      new RegExp(`^FROM mcr\\.microsoft\\.com/playwright:v${pkg.dependencies.playwright}-noble@sha256:[0-9a-f]{64}$`, 'm'),
    );
    expect(file).toContain('npm ci --omit=dev --ignore-scripts');
  });
  it.each(['npm-shrinkwrap.json', 'tools/android/package-lock.json', 'tools/ios/package-lock.json'])(
    '%s fixes source and hash of every package',
    (f) => {
      const { packages } = JSON.parse(read(f)) as {
        packages: Record<string, { resolved?: string; integrity?: string; inBundle?: boolean }>;
      };
      const list = Object.entries(packages).filter(([k, v]) => k && !v.inBundle);
      expect(list.length).toBeGreaterThan(10);
      for (const [k, v] of list) {
        expect(v.integrity, k).toMatch(/^sha512-/);
        expect(v.resolved, k).toMatch(/^https:\/\/registry\.npmjs\.org\//);
      }
    },
  );
  it('ships the lock files', () => expect(pkg.files).toEqual(expect.arrayContaining(['tools', 'npm-shrinkwrap.json'])));
});
