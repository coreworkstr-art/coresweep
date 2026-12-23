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
    'losch* loesch* entfern* zuruecksetz* supprim* efface* retirer reinitialis* elimin* borrar* quitar restablec* cancell* rimuov* apagar* exclui* remov* ' +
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

/** Returns the risk a piece of text points to, or undefined when it is benign. */
export function riskOfText(text: string, dangerWords: readonly string[] = []): Risk | undefined {
  const t = fold(text).replace(DRAG, ' ');
  if (!t.trim()) return undefined;
  if (dangerWords.length && compile([...dangerWords]).test(t)) return 'delete';
  if (GUI.test(text.normalize('NFC'))) return 'send';
  for (const [re, risk] of PHRASES) if (re.test(t)) return risk;
  return MATCHERS.find(([, re]) => re.test(t))?.[0];
}

export interface Decision {
  /**
   * act:     operate the control, destructive requests are still intercepted.
   * guarded: operate the control, every state-changing request is aborted.
   * block:   do not touch the control.
   */
  verdict: 'act' | 'guarded' | 'block';
  risk?: Risk;
  reason: string;
}

const FOREIGN = 'label is in a script that the word lists do not cover';
const INERT_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'file']);

/** Decides whether a control may be operated. Pure: same input, same answer. */
export function decide(el: Pick<ElementRecord, 'role' | 'name' | 'href' | 'context' | 'locators'>, policy: PolicyConfig): Decision {
  const allowed = (r: Risk) => policy.allow.includes(r);
  const block = (risk: Risk, reason: string): Decision =>
    allowed(risk) ? { verdict: 'act', risk, reason: `${risk} is allowed by configuration` } : { verdict: 'block', risk, reason };

  const unknown = (reason: string): Decision =>
    allowed('unknown')
      ? { verdict: 'act', risk: 'unknown', reason: 'unknown is allowed by configuration' }
      : { verdict: 'guarded', risk: 'unknown', reason };

  if (el.href && /^(?:mailto|tel|sms|intent|market|itms[\w-]*):/i.test(el.href.trim())) {
    return block('external', `opens another application (${el.href.split(':')[0]}:)`);
  }
  // Typing into a field changes nothing until something is submitted, and the
  // network guard judges the submission.
  const label = riskOfText(el.name, policy.dangerWords);
  if (INERT_ROLES.has(el.role)) {
    // Toggles often save immediately, so a risky label keeps the guard up.
    const toggle = el.role === 'checkbox' || el.role === 'switch' || el.role === 'radio';
    if (toggle && label && !allowed(label)) return { verdict: 'guarded', risk: label, reason: `toggle label suggests: ${label}` };
    return toggle && UNREAD.test(el.name) ? unknown(FOREIGN) : { verdict: 'act', reason: 'input control' };
  }

  // Following a link is a GET. "Orders" and "Messages" are pages, whereas
  // GET /logout and GET /items/3/delete are as effective as a POST.
  if (el.href && !/^(?:#|javascript:)/i.test(el.href.trim())) {
    const target = riskOfText(pathOf(el.href), policy.dangerWords);
    const risk = [label, target].find((r) => r === 'delete' || r === 'session');
    return risk ? block(risk, `link suggests: ${risk}`) : { verdict: 'act', reason: 'navigation' };
  }

  const name = fold(el.name);
  if (label) {
    if (VIEW_ONLY.test(name) || (label === 'send' && PUTS_AWAY.test(name)))
      return { verdict: 'guarded', risk: label, reason: 'label describes viewing, state changes stay blocked' };
    return block(label, `label "${el.name}" suggests: ${label}`);
  }

  const vague = NO_LETTERS.test(name) || VAGUE.test(name);
  if (vague || NEUTRAL.test(name)) {
    const around = riskOfText(el.context, policy.dangerWords);
    if (around) return block(around, `label "${el.name}" is ambiguous and its surroundings suggest: ${around}`);
    if (!vague) return { verdict: 'act', reason: 'ordinary form control' };
    return unknown('label does not say what the control does');
  }

  const hook = riskOfText(el.locators.map((l) => HOOK.exec(l)?.slice(1).find(Boolean) ?? '').join(' '), policy.dangerWords);
  if (hook) return block(hook, `identifier suggests: ${hook}`);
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
  const deny = (risk: Risk, reason: string) =>
    policy.allow.includes(risk) ? ({ ok: true } as const) : ({ ok: false, risk, reason } as const);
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
    const risk = req.isNavigation ? riskOfText(pathOf(u.href)) : undefined;
    return risk === 'delete' || risk === 'session' ? deny(risk, `navigation target suggests: ${risk}`) : { ok: true };
  }
  const target = riskOfText(pathOf(u.href), policy.dangerWords);
  // GraphQL queries travel over POST but do not change state. The address is
  // judged first: a body that looks like a query must not excuse /delete.
  if (method === 'POST' && !target && req.body && isGraphqlQuery(req.body)) return { ok: true };
  if (policy.mode === 'strict') return { ok: false, risk: 'unknown', reason: 'strict mode aborts every state-changing request' };
  if (method === 'DELETE') return deny('delete', 'DELETE request');
  const risk = target ?? riskOfText(operationOf(req.body), policy.dangerWords);
  if (risk) return deny(risk, `${method} target suggests: ${risk}`);
  return guarded ? deny('unknown', `${method} request from a control whose effect cannot be judged`) : { ok: true };
}

function isGraphqlQuery(body: string): boolean {
  try {
    const parsed: unknown = JSON.parse(body);
    const ops = Array.isArray(parsed) ? parsed : [parsed];
    return (
      ops.length > 0 &&
      ops.every((o) => {
        const q = (o as { query?: unknown } | null)?.query;
        return typeof q === 'string' && /^\s*(?:query\b|\{|fragment\b)/.test(q) && !/\b(?:mutation|subscription)\b/.test(q);
      })
    );
  } catch {
    return false;
  }
}

/** Every operation a GraphQL mutation calls, without the fields it reads back. */
function rootFields(text: string): string[] {
  const names: string[] = [];
  let braces = 0;
  let parens = 0;
  for (const [token] of text.matchAll(/[{}()]|\w+(?:\s*:)?/g)) {
    if (token === '(') parens += 1;
    else if (token === ')') parens -= 1;
    else if (parens > 0) continue;
    else if (token === '{') braces += 1;
    else if (token === '}') {
      braces -= 1;
      if (braces <= 0) break;
    } else if (braces === 1) names.push(token);
  }
  return names;
}

/** Names the operation in RPC-style bodies, ignoring ordinary field values. */
function operationOf(body: string | null | undefined): string {
  if (!body) return '';
  const names: string[] = [];
  for (const m of body.matchAll(/"(?:method|action|operation|operationName|op|_method|cmd|command|type)"\s*:\s*"([^"]{1,80})"/g))
    names.push(m[1] ?? '');
  for (const m of body.matchAll(/(?:^|&)(?:_method|action|op|cmd)=([^&]{1,80})/g)) names.push(m[1] ?? '');
  const mutations = [...body.matchAll(/\bmutation\b/g)];
  // No app needs that many. "delete" is the careful answer to an unreadable body.
  if (mutations.length > MAX_MUTATIONS) return 'delete';
  for (const m of mutations) names.push(...rootFields(body.slice(m.index, m.index + 20_000)));
  return names.join(' ');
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
