import { isIP } from 'node:net';
import type { ElementRecord, PolicyConfig, Risk } from './schema.js';

/** Letters that Unicode does not take apart into a base letter and a mark. */
const LETTERS: Record<string, string> = { ı: 'i', ß: 'ss', ł: 'l', ø: 'o', đ: 'd', ð: 'd', æ: 'ae', œ: 'oe', þ: 'th' };

const fold = (s: string): string =>
  s
    // Full-width and styled letters become plain ones, soft hyphens disappear.
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    // camelCase and snake_case identifiers become separate words
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .toLowerCase()
    .replace(/[ıßłøđðæœþ]/g, (c) => LETTERS[c] ?? c)
    .normalize('NFD')
    // In Thai and Devanagari the marks are vowels and tones: another mark, another word.
    .replace(/(?![\p{Script=Thai}\p{Script=Devanagari}])\p{M}/gu, '')
    .normalize('NFC')
    .replace(/[_./+]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Scripts whose words are not reliably separated from their neighbours. */
const isRunTogether = (w: string): boolean =>
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Thai}]/u.test(w);

/** A letter of a script in which the word lists contain nothing. */
const UNREAD =
  /(?![\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Georgian}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Devanagari}\p{Script=Thai}\p{Script=Common}\p{Script=Inherited}])\p{L}/u;

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Matches whole labels, after folding. */
const labels = (list: string): RegExp =>
  new RegExp(
    `^(?:${list
      .split('|')
      .map((w) => esc(fold(w)))
      .join('|')})$`,
    'u',
  );

/**
 * Word stems per risk. Matching happens on case-folded, accent-stripped text.
 * Entries ending in `*` match as a prefix, the others match whole words.
 */
const LEXICON: Record<Exclude<Risk, 'external' | 'unknown'>, string> = {
  delete:
    'delete* remove* destroy* erase* wipe* purge* trash* discard* uninstall* terminate* drop revoke* reset* truncate* ' +
    'sil siler silin* kaldir* temizle* sifirla* ' +
    'losch* loesch* entfern* zuruecksetz* supprim* efface* retirer reinitialis* elimin* borrar* quitar restablec* cancella cancellare cancellato cancellazione rimuov* apagar* exclui* remov* ' +
    'verwijder* usun* удал* стереть очист* 删除 刪除 移除 清空 削除 消去 삭제 제거 حذف إزالة ' +
    // Nordic, Finnish, Czech, Slovak, Polish, Croatian, Ukrainian, Bulgarian, Romanian, Hungarian
    'radera* kassera* slet slett* fjern* poista* tuhoa* tyhjenna* smaz* odstran* vymaz* skasuj* wyczysc* obrisi* izbrisi* ' +
    'видал* стерти изтри* sterge* goleste* torles* torol* torl* eltavolit* ' +
    // Vietnamese, Indonesian, Malay, Greek, Hebrew, Hindi, Thai, Persian, Georgian
    'xoa hapus* padam* διαγραφ* αφαιρ* מחק מחיק הסר हटा* मिटा* डिलीट* ลบ ล้าง پاک წაშლ*',
  payment:
    'pay* paying payment* buy buys buying buyer* purchase* checkout order subscribe* donate* transfer* withdraw* refund* upgrade* billing invoice* ' +
    'ode odeme* satin siparis* havale* abone* iade* ' +
    'bezahl* kauf* bestell* ueberweis* payer paiement* achet* commander commande pagar* pago* comprar* pagamento* acquist* ordina* ' +
    'betal* zaplac* kup оплат* купит* 支付 付款 购买 購入 支払* 注文 결제 구매 دفع شراء ' +
    'kop kob kjop* bestill* maksa* osta tilaa platba platit zaplat* koupit objedn* zamow* plati kupi ' +
    'сплат* купув* придба* замов* плати поръч* plateste* cumpara* comanda fizet* vasarl* megrendel* ' +
    'mua bayar* beli pesan πληρωμ* πληρων* πληρωσ* αγορα* παραγγελ* תשלום שלם קנה קני רכיש הזמן भुगतान* खरीद* ख़रीद* ชำระ จ่าย ซื้อ پرداخت خرید გადახდ* ყიდვ*',
  send:
    'send* sent publish* post share* invite* email* notify* broadcast* tweet* reply* message* deploy* release* ' +
    'gonder* yayinla* paylas* davet* ' +
    'send* absend* senden veroffentlich* teilen envoy* publier partag* enviar* publicar* compartir* invia* pubblica* condivid* ' +
    'verstuur* wyslij* отправ* опубликов* 发送 發送 发布 送信 投稿 公開 보내기 게시 إرسال نشر ' +
    'skicka* publicera* publiser* dela udgiv* laheta* julkaise* odesl* odesil* posla* odosl* sdilet zdiel* zverejn* opublikuj* udostepnij* posalji* ' +
    'надісл* надсил* відправ* опублік* поділи* изпрат* trimit* publica distribui* kuld* elkuld* megoszt* kozzetet* ' +
    'kirim* bagikan* terbitkan* hantar* αποστολ* στειλ* δημοσιευ* κοινοπ* שלח שליח פרסם שתף भेज* साझा प्रकाशित ส่ง แชร์ เผยแพร่ ارسال انتشار اشتراک გაგზავნ*',
  session:
    'logout logoff signout signoff log-out sign-out ' +
    'cikis* oturumu ' +
    'abmeld* ausloggen deconnex* deconnect* desconect* salir esci disconnett* sair uitlog* wylog* выйти выход 退出 登出 ログアウト 로그아웃 خروج ' +
    'odhlas* odjav* deconect* kijelentkez* keluar вийти изход αποσυνδ* התנתק लॉगआउट* ออกจากระบบ გასვლ*',
  account:
    'deactivate* suspend* ban block* password* permission* grant* ' +
    'hesabi* parola* sifre* askiya engelle* ' +
    'passwort* sperr* motdepasse contrasena* bloquear* senha* парол* 密码 パスワード 비밀번호',
};

/** Multi-word expressions that the word lists cannot express. */
const PHRASES: [RegExp, Risk][] = [
  [/\b(?:log|sign)[\s_-]*(?:me[\s_-]*)?(?:out|off)\b/, 'session'],
  [/\boturumu? kapat/, 'session'],
  [/\bcerrar sesion\b|\bse deconnecter\b/, 'session'],
  [/\b(?:close|cancel) (?:my |your |the )?(?:account|subscription|membership|plan)\b/, 'account'],
  [/\blogga? ut\b|\blog ud\b|\bkirjaudu ulos\b|\bdang xuat\b|लॉग आउट/, 'session'],
  [/\bta bort\b|\bgo bo\b/, 'delete'],
  [/\bthanh toan\b|\bdat hang\b/, 'payment'],
  [/\bchia se\b/, 'send'],
  [/\bplace (?:the |your |my )?order\b/, 'payment'],
  [/\bsatin al\b/, 'payment'],
  // Turkish "share" starts like "pay".
  [/\bpaylas/, 'send'],
  [/\bempty (?:the |your )?(?:cart|trash|bin)\b/, 'delete'],
];

/** Vietnamese "send". Without its accents it is the English "GUI". */
const GUI = /(?<!\p{L})gửi(?!\p{L})/iu;

/** Labels that say nothing about what the control does, icon-only controls included. */
const VAGUE = labels(
  'ok|okay|yes|confirm|proceed|accept|agree|evet|tamam|onayla|ja|bestätigen|oui|confirmer|si|confirmar|aceptar|conferma|sim|да|подтвердить|确定|确认|確認|はい|확인|نعم|تأكيد|' +
    'bekräfta|bekræft|bekreft|kyllä|vahvista|ano|potvrdit|potvrdiť|potvrdi|tak|potwierdź|так|підтвердити|потвърди|confirmă|igen|megerősítés|bevestigen|bevestig|' +
    'xác nhận|đồng ý|ya|konfirmasi|sahkan|ναι|επιβεβαίωση|כן|אישור|हाँ|हां|पुष्टि करें|ใช่|ตกลง|ยืนยัน|بله|تأیید|დიახ|დადასტურება',
);
const NO_LETTERS = /^[^\p{L}]*$/u;

/** Ordinary form verbs: harmless unless the text around them says otherwise. */
const NEUTRAL = labels(
  'submit|save|apply|done|next|continue|finish|go|kaydet|uygula|devam|devam et|ileri|bitir|speichern|weiter|fertig|enregistrer|continuer|suivant|guardar|continuar|siguiente|salva|avanti|salvar|сохранить|продолжить|далее|保存|继续|下一步|次へ|저장|다음|계속|حفظ|التالي',
);

/** "Show password" and "View invoice" reveal something, they do not act on it. */
const VIEW_ONLY =
  /^(?:show|hide|view|see|toggle|filter|sort|search|expand|collapse|goster|gizle|goruntule|filtrele|sirala|ara|anzeigen|afficher|masquer|voir|mostrar|ocultar|ver|mostra|nascondi)\b/;

/** "Drop" as a gesture or a menu, which removes nothing. */
const DRAG =
  /\bdrag(?:[ -]?(?:and|&|n)[ -]?|[ -]?)drop\b|\bdrop[ -]?down\b|\b(?:click|tap|browse|paste) or drop\b|\bdrop (?:an? |your )(?:image|photo|picture|file)s?\b|\bdrop (?:image|photo|picture|file)s? here\b/g;

/** "Dismiss message" puts a message away, it does not send one. */
const PUTS_AWAY = /^(?:dismiss|close|hide)\b/;

const compile = (words: string[]): RegExp =>
  new RegExp(
    words
      .map((raw) => {
        const prefix = raw.endsWith('*');
        const w = esc(fold(prefix ? raw.slice(0, -1) : raw));
        // Scripts without word separators can only be matched as substrings.
        if (isRunTogether(w)) return w;
        return `(?<![\\p{L}\\p{N}])${w}${prefix ? '\\p{L}*' : ''}(?![\\p{L}\\p{N}])`;
      })
      .join('|'),
    'u',
  );

const MATCHERS = Object.entries(LEXICON).map(([risk, words]) => [risk as Risk, compile(words.split(' ').filter(Boolean))] as const);

/** What the built-in lists say about a folded text. */
function builtIn(text: string, t: string): Risk | undefined {
  if (GUI.test(text.normalize('NFC'))) return 'send';
  for (const [re, risk] of PHRASES) if (re.test(t)) return risk;
  return MATCHERS.find(([, re]) => re.test(t))?.[0];
}

/**
 * The risks a piece of text points to: "delete" for a word of the project
 * itself, and what the built-in lists say. A control needs permission for both,
 * so an own word can only ever add protection.
 */
export function risksOf(text: string, dangerWords: readonly string[] = []): Risk[] {
  const t = fold(text).replace(DRAG, ' ');
  if (!t.trim()) return [];
  const own: Risk[] = dangerWords.length && compile([...dangerWords]).test(t) ? ['delete'] : [];
  const known = builtIn(text, t);
  return known && !own.includes(known) ? [...own, known] : own;
}

/** Returns the first risk a piece of text points to, or undefined when it is benign. */
export const riskOfText = (text: string, dangerWords: readonly string[] = []): Risk | undefined => risksOf(text, dangerWords)[0];

/** The first risk that the configuration does not permit. */
export const barred = (risks: readonly Risk[], policy: Pick<PolicyConfig, 'allow'>): Risk | undefined =>
  risks.find((r) => !policy.allow.includes(r));

/** Topics that a form offers, and sentences that a person agrees to. They name things and order nothing. */
const TOPIC = /\b(?:billing|(?:order|invoice|payment) (?:status|numbers?|history|questions?|problems?|issues?|tracking))\b/gi;
const CONSENT = /^(?:yes )?(?:i|we) (?:have read|agree|accept|consent|understand|acknowledge|confirm)\b/;
/** To be contacted is a consent. To send something to others is an act. */
const TO_OTHERS =
  /\b(?:publish\w*|post(?:ed)?|broadcast\w*|sent (?!to (?:me|my|us)\b)|everyone|everybody|all (?:\w+ )?(?:customers|users|members|subscribers|contacts|recipients))\b/;

/** Like {@link barredText}, for the label of a choice in a form. */
export function barredChoice(text: string, policy: PolicyConfig): Risk | undefined {
  // Some words are only told apart by their accents, so the text itself is judged.
  const risks = risksOf(text.replace(/,/g, '').replace(TOPIC, ' '), policy.dangerWords);
  const t = fold(text).replace(/,/g, '');
  return barred(CONSENT.test(t) && !TO_OTHERS.test(t) ? risks.filter((r) => r !== 'send') : risks, policy);
}

/** Like {@link riskOfText}, but only for risks that the configuration does not permit. */
export const barredText = (text: string, policy: PolicyConfig): Risk | undefined => barred(risksOf(text, policy.dangerWords), policy);

export interface Decision {
  /**
   * act:     operate the control, destructive requests are still intercepted.
   * guarded: operate the control, every state-changing request is aborted.
   * block:   do not touch the control.
   */
  verdict: 'act' | 'guarded' | 'block';
  risk?: Risk;
  reason: string;
  /** "Save" or "Next": harmless only while requests can be judged one by one. */
  neutral?: boolean;
}

const RANK = { act: 0, guarded: 1, block: 2 } as const;
/** The more careful of several decisions. */
export const strictest = (first: Decision, ...rest: Decision[]): Decision =>
  rest.reduce((a, b) => (RANK[b.verdict] > RANK[a.verdict] ? b : a), first);

const FOREIGN = 'label is in a script that the word lists do not cover';
const INERT_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'file']);

export type Judged = Pick<ElementRecord, 'role' | 'name' | 'href' | 'context' | 'locators' | 'inputType'>;

/** Decides whether a control may be operated. Pure: same input, same answer. */
export function decide(el: Judged, policy: PolicyConfig): Decision {
  const risksIn = (text: string) => risksOf(text, policy.dangerWords);
  const block = (risks: Risk[], reason: (r: Risk) => string): Decision => {
    const risk = barred(risks, policy);
    if (risk) return { verdict: 'block', risk, reason: reason(risk) };
    return { verdict: 'act', risk: risks[0] ?? 'unknown', reason: `${risks.join(', ')} is allowed by configuration` };
  };

  const unknown = (reason: string): Decision =>
    policy.allow.includes('unknown')
      ? { verdict: 'act', risk: 'unknown', reason: 'unknown is allowed by configuration' }
      : { verdict: 'guarded', risk: 'unknown', reason };

  if (el.href && /^(?:mailto|tel|sms|intent|market|itms[\w-]*):/i.test(el.href.trim())) {
    return block(['external'], () => `opens another application (${el.href?.split(':')[0]}:)`);
  }
  // Typing into a field changes nothing until something is submitted, and the
  // network guard judges the submission.
  const label = risksIn(el.name);
  const [first] = label;
  const open = barred(label, policy);
  // <input type="button" role="combobox"> is still a button.
  if (INERT_ROLES.has(el.role) && !/^(?:button|submit|reset|image)$/.test(el.inputType ?? '')) {
    // Toggles often save immediately, and an element that only looks like a
    // field is clicked. In both cases a risky label keeps the guard up.
    const clicked = !el.inputType || ['checkbox', 'switch', 'radio'].includes(el.role);
    if (clicked && open) return { verdict: 'guarded', risk: open, reason: `the label of this ${el.role} suggests: ${open}` };
    return clicked && UNREAD.test(el.name) ? unknown(FOREIGN) : { verdict: 'act', reason: 'input control' };
  }

  // Following a link is a GET. "Orders" and "Messages" are pages, whereas
  // GET /logout and GET /items/3/delete are as effective as a POST.
  if (el.href && !/^(?:#|javascript:)/i.test(el.href.trim())) {
    const hard = [...label, ...risksIn(pathOf(el.href))].filter((r) => r === 'delete' || r === 'session');
    if (barred(hard, policy)) return block(hard, (r) => `link suggests: ${r}`);
    // A script can turn "Pay now" into a request. The navigation itself still works.
    if (open) return { verdict: 'guarded', risk: open, reason: `link label suggests: ${open}, state changes stay blocked` };
    return hard.length ? block(hard, String) : { verdict: 'act', reason: 'navigation' };
  }

  const name = fold(el.name);
  if (first) {
    if (VIEW_ONLY.test(name) || (label.every((r) => r === 'send') && PUTS_AWAY.test(name)))
      return { verdict: 'guarded', risk: first, reason: 'label describes viewing, state changes stay blocked' };
    return block(label, (r) => `label "${el.name}" suggests: ${r}`);
  }

  const vague = NO_LETTERS.test(name) || VAGUE.test(name);
  if (vague || NEUTRAL.test(name)) {
    const around = risksIn(el.context);
    if (around.length) return block(around, (r) => `label "${el.name}" is ambiguous and its surroundings suggest: ${r}`);
    if (!vague) return { verdict: 'act', reason: 'ordinary form control', neutral: true };
    return unknown('label does not say what the control does');
  }

  const hook = risksIn(el.locators.map((l) => HOOK.exec(l)?.slice(1).find(Boolean) ?? '').join(' '));
  if (hook.length) return block(hook, (r) => `identifier suggests: ${r}`);
  if (UNREAD.test(el.name)) return unknown(FOREIGN);
  return { verdict: 'act', reason: 'no risk indicators' };
}

/** Developer-given identifiers inside a selector; structural paths do not count. */
const HOOK = /^css=\[data-[\w-]+="([^"]+)"\]$|^css=#(\S+)$|^(?:data-testid|id|resource)=(.+)$/;

const pathOf = (href: string): string => {
  try {
    const u = new URL(href, 'http://x');
    return decodeURIComponent(`${u.pathname} ${u.search} ${u.hash}`).replace(/[-?&=#]/g, ' ');
  } catch {
    return href;
  }
};

/** Longer addresses and bodies are not read, so nobody can judge them. */
const MAX_URL = 16_000;
const MAX_BODY = 1_000_000;
const MAX_MUTATIONS = 50;

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface RequestInfo {
  method: string;
  url: string;
  body?: string | null | undefined;
  isNavigation?: boolean;
  headers?: Record<string, string>;
  /** What the browser wants it for, in the words of Playwright. */
  kind?: string;
  /** There may be a body that nobody can read. */
  unreadable?: boolean;
}

/** Headers with which some servers let a request stand for another method. */
const OVERRIDES = ['x-http-method-override', 'x-http-method', 'x-method-override'];

/** What a page is made of. The names of such files say what they show: trash.svg, delete-dialog.js. */
const PARTS = new Set(['script', 'stylesheet', 'font', 'media', 'manifest', 'texttrack', 'image']);
const FILE = /\.(?!(?:php\d?|phtml|do|action|as[chmp]x?|axd|jspx?|jsf|cf[cm]|cgi|p[ly]|rb|exe|dll)$)\w{1,12}$/i;
const ASSET = /\.(?:svg|png|jpe?g|gif|webp|avif|ico|bmp|css|map|woff2?|ttf|otf|wasm|mp[34]|webm|ogg|wav|vtt)$/i;
/** With several words, a data file is named after what it holds: delete-dialog.json. */
const DATA = /[-_. ].*\.(?:m?js|json|html?|xml|txt|ya?ml|csv|md)$/i;
/** Parameters that only ask for a fresh copy of a file. */
const VERSION = /^(?:v|ver|version|_|t|ts|h|hash|cb|rev)$/i;
/** Parameters whose value is looked for or shown. */
const SOUGHT = /^(?:q|query|search|term|s|filter|keywords?|text|sort|order(?:_?by)?|status|state|tab|view|label|name|title|lang|locale)$/i;
/** "?deleted=true" and "/removed-items" describe what is asked for, "delete" is an order. */
const STATE =
  /(?<![\p{L}\p{N}])(?:(?:deleted|removed|trashed|erased|discarded|purged|revoked|terminated|uninstalled|wiped)|(?<=\p{L} )remover|drop (?:locations?|points?|zones?|offs?|shadows?|box(?:es)?))(?![\p{L}\p{N}])/gu;

/** The parts of an address that can order something, for a request that is no navigation. */
function ordersIn(u: URL, kind = ''): string {
  let path = u.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // Read as it is.
  }
  const steps = path.split('/').filter(Boolean);
  const last = steps.at(-1) ?? '';
  const plain = [...u.searchParams.keys()].every((k) => VERSION.test(k));
  if (ASSET.test(last) || (plain && DATA.test(last)) || (PARTS.has(kind) && FILE.test(last))) steps.pop();
  // "/api/trash" is a place. "/items/3/trash" may put something there.
  const places = steps.filter((s, i) => !(/^(?:trash|bin)$/i.test(s) && !/\d/.test((steps[i - 1] ?? '').replace(/^v\d+$/, ''))));
  const asked = [...u.searchParams].flatMap(([k, v]) => (!SOUGHT.test(k) ? [k, v] : /^stat(?:e|us)$/i.test(k) ? [v] : []));
  return [...places, ...asked].join(' ').replace(/[-?&=#]/g, ' ');
}

/** Risks of an address that is only read. Some apps delete with a GET. */
function risksOfRead(u: URL, req: RequestInfo, policy: PolicyConfig): Risk[] {
  const path = req.isNavigation ? pathOf(u.href) : ordersIn(u, req.kind);
  const known = req.isNavigation ? risksOf(path) : risksOf(fold(path).replace(STATE, ' '));
  return [...risksOf(path, policy.dangerWords).slice(0, policy.dangerWords.length ? 1 : 0), ...known].filter(
    (r) => r === 'delete' || r === 'session',
  );
}

/**
 * Second line of defence: judges what the page actually tries to send. Runs
 * outside the page and outside the language model.
 */
export function judgeRequest(
  req: RequestInfo,
  origin: string,
  policy: PolicyConfig,
  guarded: boolean,
): { ok: true } | { ok: false; risk: Risk; reason: string } {
  const deny = (risks: Risk | Risk[], reason: string) => {
    const risk = barred([risks].flat(), policy);
    return risk ? ({ ok: false, risk, reason: `${reason}${Array.isArray(risks) ? risk : ''}` } as const) : ({ ok: true } as const);
  };
  let u: URL;
  try {
    u = new URL(req.url);
  } catch {
    return { ok: false, risk: 'unknown', reason: 'malformed URL' };
  }
  if (['data:', 'blob:', 'about:'].includes(u.protocol)) return { ok: true };
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol))
    return { ok: false, risk: 'external', reason: `scheme ${u.protocol} is not allowed` };

  const method = req.method.toUpperCase();
  // The server may follow such a header or ignore it, so both methods have to be fine.
  for (const [name, value] of Object.entries(req.headers ?? {})) {
    if (!OVERRIDES.includes(name.toLowerCase())) continue;
    // A header that is sent twice arrives as one, with a comma.
    for (const as of new Set(value.split(',').map((x) => x.trim().toUpperCase()))) {
      if (!as || as === method) continue;
      const other = judgeRequest({ ...req, method: as, headers: {} }, origin, policy, guarded);
      if (!other.ok) return other;
    }
  }
  // Some servers run a GraphQL mutation that comes in the address.
  for (const query of SAFE_METHODS.has(method) ? u.searchParams.values() : []) {
    if (!/\b(?:mutation|subscription)\b[^{}]*\{/.test(query)) continue;
    const post = { ...req, method: 'POST', url: u.origin + u.pathname, body: JSON.stringify({ query }), unreadable: false };
    const change = judgeRequest(post, origin, policy, guarded);
    if (!change.ok) return change;
  }
  if ((req.isNavigation || !SAFE_METHODS.has(method)) && (u.href.length > MAX_URL || (req.body?.length ?? 0) > MAX_BODY))
    return deny('unknown', `${method} request is too large to be judged`);
  const httpOrigin = u.origin.replace(/^ws/, 'http');
  const trusted = httpOrigin === origin || policy.allowOrigins.some((o) => new URL(o).origin === httpOrigin);
  if (!trusted) {
    if (policy.thirdParty === 'block') return { ok: false, risk: 'external', reason: 'third-party origin' };
    if (!SAFE_METHODS.has(method)) return { ok: false, risk: 'external', reason: 'state change on a third-party origin' };
    if (req.isNavigation) return { ok: false, risk: 'external', reason: 'navigation to a third-party origin' };
  }

  if (SAFE_METHODS.has(method)) {
    // Other origins are only read, and what they do with a read is up to them.
    const risks = trusted || req.isNavigation ? risksOfRead(u, req, policy) : [];
    return deny(risks, `${req.isNavigation ? 'navigation' : method} target suggests: `);
  }
  const target = risksOf(pathOf(u.href), policy.dangerWords);
  // GraphQL queries travel over POST but do not change state. The address is
  // judged first: a body that looks like a query must not excuse /delete.
  if (method === 'POST' && !target.length && req.body && isGraphqlQuery(req.body)) return { ok: true };
  if (policy.mode === 'strict') return { ok: false, risk: 'unknown', reason: 'strict mode aborts every state-changing request' };
  if (method === 'DELETE') return deny('delete', 'DELETE request');
  const { names, opaque } = operationsOf(req.body);
  const verdict = deny([...target, ...risksOf(names, policy.dangerWords)], `${method} target suggests: `);
  if (!verdict.ok) return verdict;
  if (req.unreadable) return deny('unknown', `the body of this ${method} request cannot be read`);
  if (opaque) return deny('unknown', `the operation of this ${method} request cannot be read`);
  return guarded ? deny('unknown', `${method} request from a control whose effect cannot be judged`) : { ok: true };
}

const GRAPHQL_KEYS = new Set(['query', 'variables', 'operationName', 'extensions', 'id']);

/** A body with other keys can be meant for something else, which ignores the query. */
function isGraphqlQuery(body: string): boolean {
  try {
    const parsed: unknown = JSON.parse(body);
    const ops = Array.isArray(parsed) ? parsed : [parsed];
    return (
      ops.length > 0 &&
      ops.every((o) => {
        const q = (o as { query?: unknown } | null)?.query;
        if (!Object.keys(o ?? {}).every((k) => GRAPHQL_KEYS.has(k))) return false;
        return typeof q === 'string' && /^\s*(?:query\b|\{|fragment\b)/.test(q) && !/\b(?:mutation|subscription)\b/.test(q);
      })
    );
  } catch {
    return false;
  }
}

/** Strings and comments of a GraphQL document. Braces in them mean nothing. */
const QUOTED = /"""[\s\S]*?"""|"(?:[^"\\\n\r]|\\.)*"|#[^\n\r]*/g;
const MAX_MUTATION = 20_000;

/**
 * Every operation a GraphQL selection calls, without the fields it reads back.
 * Undefined if its end is out of sight. Fragments at the top count as well.
 */
function rootFields(text: string, fragments: Map<string, string>, depth = 0): string[] | undefined {
  const names: string[] = [];
  const top: boolean[] = [];
  let parens = 0;
  let spread = '';
  for (const [token] of text.matchAll(/\.{3}|[{}()@]|\w+(?:\s*:)?/g)) {
    if (token === '(') parens += 1;
    else if (token === ')') parens -= 1;
    else if (parens > 0) continue;
    else if (token === '{') {
      top.push(!top.length || (spread !== '' && top.at(-1) === true));
      spread = '';
    } else if (token === '}') {
      top.pop();
      if (!top.length) return names;
    } else if (top.at(-1) !== true) continue;
    else if (token === '...') spread = '...';
    else if (token === '@') spread ||= '@';
    else if (spread === '...' && token !== 'on') {
      const body = depth < 5 ? fragments.get(token) : undefined;
      const inner = body === undefined ? undefined : rootFields(body, fragments, depth + 1);
      if (!inner) return undefined;
      names.push(...inner);
      spread = '';
    } else if (spread === '...') spread = 'on';
    else if (spread === 'on') spread = 'type';
    else if (spread === '@') spread = '';
    else if (spread !== 'type') names.push(token);
  }
  return undefined;
}

/** What a body asks for. `opaque`: it asks for something, and nobody can tell what. */
interface Operations {
  names: string;
  opaque: boolean;
}

const JSON_KEYS = new Set(['method', 'action', 'operation', 'operationname', 'op', '_method', 'cmd', 'command', 'type']);
const FORM_KEYS = new Set(['_method', 'action', 'operation', 'op', 'cmd', 'command']);
const DOCUMENT = /^[\s,\uFEFF]*(?:mutation|query|subscription|fragment)\b|^[\s,\uFEFF]*\{\s*\w/;

/** Names the operations in RPC-style bodies, ignoring ordinary field values. */
function operationsOf(body: string | null | undefined): Operations {
  const names: string[] = [];
  let opaque = false;
  if (!body) return { names: '', opaque };

  /** Reads the mutations of a GraphQL document, or of a text that contains one. */
  const graphql = (raw: string): void => {
    if (!/\bmutation\b/.test(raw)) return;
    const text = raw.replace(QUOTED, ' ');
    const mutations = [...text.matchAll(/\bmutation\b/g)];
    // No app needs that many. "delete" is the careful answer to an unreadable body.
    if (mutations.length > MAX_MUTATIONS) {
      names.push('delete');
      return;
    }
    const fragments = new Map(
      [...text.matchAll(/\bfragment\s+(\w+)\s+on\s+\w+/g)]
        .slice(0, MAX_MUTATIONS)
        .map((m) => [m[1] ?? '', text.slice(m.index + m[0].length, m.index + MAX_MUTATION)]),
    );
    for (const m of mutations) {
      const found = rootFields(text.slice(m.index, m.index + MAX_MUTATION), fragments);
      names.push(...(found ?? []));
      if (!found?.length && DOCUMENT.test(text)) opaque = true;
    }
  };

  /** Follows nested values without recursion, so that depth is no problem. */
  const json = (value: unknown): void => {
    const open: [string, unknown][] = [['', value]];
    for (let next = open.pop(); next; next = open.pop()) {
      const [key, v] = next;
      if (typeof v === 'string') {
        if (JSON_KEYS.has(key.toLowerCase())) names.push(v.slice(0, 200));
        graphql(v);
      } else if (Array.isArray(v)) for (const x of v) open.push([key, x]);
      else if (v && typeof v === 'object') open.push(...Object.entries(v));
    }
  };
  const parsed = (text: string): boolean => {
    if (!/^[\s\uFEFF]*[[{]/.test(text)) return false;
    try {
      json(JSON.parse(text.replace(/^\uFEFF/, '')));
      return true;
    } catch {
      return false;
    }
  };
  const field = (key: string, value: string): void => {
    if (FORM_KEYS.has(key.replace(/^.*\[(\w+)\]$/, '$1').toLowerCase())) names.push(value.slice(0, 200));
    if (!parsed(value)) graphql(value);
  };

  // A key can be there twice, and a parser keeps one of them.
  for (const m of body.matchAll(/"(?:method|action|operation|operationName|op|_method|cmd|command|type)"\s*:\s*"([^"]{1,80})"/g))
    names.push(m[1] ?? '');
  if (parsed(body)) return { names: names.join(' '), opaque };

  const limit = /^\s*(--[^\r\n]{1,200})\r?\n/.exec(body)?.[1];
  if (limit) {
    for (const part of body.split(limit)) {
      const [, head = '', value = ''] = /^([\s\S]*?)\r?\n\r?\n([\s\S]*)$/.exec(part) ?? [];
      const name = /\bname\s*=\s*(?:"([^"]*)"|([^\s;]+))/i.exec(head);
      if (name && !/\bfilename\*?\s*=/i.test(head)) field(name[1] ?? name[2] ?? '', value.replace(/\r?\n(?:--)?$/, ''));
    }
    return { names: names.join(' '), opaque };
  }
  graphql(body);
  if (/^[^\s{}<>"]{1,200}=/.test(body)) for (const [key, value] of new URLSearchParams(body)) field(key, value);
  return { names: names.join(' '), opaque };
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export function isLoopback(host: string): boolean {
  const h = host.toLowerCase();
  if (LOOPBACK.has(h) || h.endsWith('.localhost')) return true;
  return isIP(h) === 4 && h.startsWith('127.');
}

/**
 * Loopback targets are always fine. Anything else must have been authorised by
 * the user beforehand, with an exact host match.
 */
export function checkTarget(url: string, authorized: readonly string[]): { ok: true } | { ok: false; host: string; reason: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { ok: false, host: '', reason: 'not a valid URL' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:')
    return { ok: false, host: u.hostname, reason: 'only http and https are supported' };
  if (u.username || u.password) return { ok: false, host: u.hostname, reason: 'credentials in the URL are not accepted' };
  if (isLoopback(u.hostname) || authorized.includes(u.hostname.toLowerCase())) return { ok: true };
  return {
    ok: false,
    host: u.hostname,
    reason: `${u.hostname} is not authorised. Ask the person who owns it to run: coresweep authorize ${u.hostname}`,
  };
}
