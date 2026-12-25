import { elementId, groupKey, squash } from '../core/identity.js';
import type { ElementRecord } from '../core/schema.js';

export interface UiNode {
  type: string;
  attrs: Record<string, string>;
  children: UiNode[];
  parent?: UiNode | undefined;
}

const ENTITY: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s: string): string =>
  s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w+));/gi, (m, hex?: string, dec?: string, name?: string) => {
    if (name) return ENTITY[name] ?? m;
    const code = hex ? Number.parseInt(hex, 16) : Number(dec);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });

/**
 * Parses the element-and-attribute XML that Appium returns. Doctypes and
 * entity declarations are ignored on purpose, which rules out XXE and
 * entity-expansion attacks.
 */
export function parseSource(xml: string): UiNode {
  const root: UiNode = { type: 'root', attrs: {}, children: [] };
  let top: UiNode = root;
  const TAG = /<(\/?)([A-Za-z_][\w.$:-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  for (const m of xml.matchAll(TAG)) {
    const [, close, type = '', rawAttrs = '', selfClose] = m;
    if (close) {
      if (top.parent) top = top.parent;
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const a of rawAttrs.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1] as string] = decode(a[2] ?? a[3] ?? '');
    const node: UiNode = { type, attrs, children: [], parent: top };
    top.children.push(node);
    if (!selfClose) top = node;
  }
  return root;
}

export const walk = (n: UiNode): UiNode[] => [n, ...n.children.flatMap(walk)];

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function boxOf(n: UiNode): Box | undefined {
  const b = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(n.attrs.bounds ?? '');
  if (b) {
    const [x1, y1, x2, y2] = b.slice(1).map(Number) as [number, number, number, number];
    return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  }
  const { x, y, width, height } = n.attrs;
  if (x === undefined || width === undefined) return undefined;
  return { x: Number(x), y: Number(y), width: Number(width), height: Number(height) };
}

type Platform = 'android' | 'ios';

const ANDROID_ROLES: [RegExp, string][] = [
  [/EditText|AutoCompleteTextView/, 'textbox'],
  [/CheckBox|CheckedTextView/, 'checkbox'],
  [/RadioButton/, 'radio'],
  [/Switch|ToggleButton/, 'switch'],
  [/SeekBar|Slider/, 'slider'],
  [/Spinner/, 'combobox'],
];
const IOS_ROLES: Record<string, string> = {
  Button: 'button',
  Link: 'link',
  TextField: 'textbox',
  SecureTextField: 'textbox',
  TextView: 'textbox',
  SearchField: 'searchbox',
  Switch: 'switch',
  Toggle: 'switch',
  Slider: 'slider',
  Stepper: 'spinbutton',
  Cell: 'button',
  PickerWheel: 'combobox',
  MenuItem: 'menuitem',
  Tab: 'tab',
};

/** Where the screen shows something that a person or a test typed. */
export const fieldBoxes = (root: UiNode, platform: Platform): Box[] =>
  walk(root)
    .filter((n) => ['textbox', 'searchbox'].includes(roleOf(n, platform)) || n.attrs.password === 'true')
    .map(boxOf)
    .filter((b): b is Box => b !== undefined);

function roleOf(n: UiNode, platform: Platform): string {
  if (platform === 'ios') return IOS_ROLES[n.type.replace('XCUIElementType', '')] ?? '';
  for (const [re, role] of ANDROID_ROLES) if (re.test(n.type)) return role;
  if (n.attrs.checkable === 'true' && n.attrs.clickable === 'true') return 'checkbox';
  return n.attrs.clickable === 'true' || /(?:^|\.)(?:Image)?Button$/.test(n.type) ? 'button' : '';
}

const ownText = (n: UiNode): string => n.attrs.text || n.attrs['content-desc'] || n.attrs.label || n.attrs.value || (n.attrs.name ?? '');

/** Own label, or the text inside that does not belong to a nested control. */
function nameOf(n: UiNode, platform: Platform): string {
  const own =
    platform === 'android'
      ? n.attrs['content-desc'] || n.attrs.text || n.attrs.hint || ''
      : n.attrs.label || n.attrs.name || n.attrs.value || '';
  return own.trim() ? squash(own) : textIn(n, platform);
}

/** The text inside a control that does not belong to a nested one. */
function textIn(n: UiNode, platform: Platform): string {
  const parts: string[] = [];
  const visit = (c: UiNode) => {
    if (roleOf(c, platform)) return;
    const t = ownText(c).trim();
    if (t) parts.push(t);
    c.children.forEach(visit);
  };
  n.children.forEach(visit);
  return squash([...new Set(parts)].join(' '));
}

/**
 * Text a user reads next to a control: the closest ancestor that contains any,
 * without the labels of other controls. In a dialog that is the question which
 * "OK" answers.
 */
function surroundings(n: UiNode, platform: Platform): string {
  const texts = (c: UiNode): string[] =>
    c === n || roleOf(c, platform) ? [] : [ownText(c), ...c.children.flatMap(texts)].filter((t) => t.trim());
  for (let p = n.parent; p; p = p.parent) {
    const found = p.children.flatMap(texts);
    if (found.length) return found.join(' ');
  }
  return '';
}

export const xpathText = (s: string): string =>
  s.includes("'") ? (s.includes('"') ? `concat('${s.replaceAll("'", `',"'",'`)}')` : `"${s}"`) : `'${s}'`;

function indexPath(n: UiNode): string {
  const parts: string[] = [];
  for (let c: UiNode | undefined = n; c?.parent; c = c.parent) {
    const me = c;
    const same = c.parent.children.filter((s) => s.type === me.type);
    parts.unshift(`${c.type}[${same.indexOf(c) + 1}]`);
  }
  return `xpath=/${parts.join('/')}`;
}

/** What the app shows so far: something to touch, only text, or nothing yet. */
export function hasContent(root: UiNode, appId: string): 'controls' | 'text' | '' {
  const own = walk(root).filter((n) => n.attrs.package === appId);
  if (own.some((n) => roleOf(n, 'android'))) return 'controls';
  return own.some((n) => ownText(n).trim()) ? 'text' : '';
}

export interface MobileControl {
  element: ElementRecord;
  node: UiNode;
  /** Everything a person or a screen reader is told about it. These can differ. */
  labels: string[];
  /** Other controls in its middle, where a tap goes. */
  under: MobileControl[];
  box: Box | undefined;
  /** Current state, used to notice whether an action had an effect. */
  checked: boolean;
  /** The chosen tab or filter. Tapping it again has nothing to do. */
  selected: boolean;
}

const SYSTEM = /^(?:com\.android\.systemui|com\.google\.android\.inputmethod|com\.android\.inputmethod)/;

/** Whether something on the screen belongs to another app, such as a permission dialog. iOS does not say. */
export const isForeign = (n: UiNode, appId: string): boolean => Boolean(appId && n.attrs.package && n.attrs.package !== appId);

/** Whether a box covers the middle of another. Without positions nobody can say no. */
const overMiddle = (box: Box | undefined, of: Box | undefined): boolean => {
  if (!box || !of) return true;
  const [x, y] = [of.x + of.width / 2, of.y + of.height / 2];
  return x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height;
};

/** Interactive controls of the app on the current screen. */
export function controlsOf(root: UiNode, platform: Platform, screen: string, appId = ''): MobileControl[] {
  const known = new Map<string, number>();
  const out: MobileControl[] = [];
  for (const n of walk(root)) {
    const role = roleOf(n, platform);
    if (!role || SYSTEM.test(n.attrs.package ?? '') || isForeign(n, appId)) continue;
    if (n.attrs.displayed === 'false' || n.attrs.visible === 'false') continue;
    const box = boxOf(n);
    if (box && (box.width <= 1 || box.height <= 1)) continue;
    // Android appends the state to the label of a switch.
    const name = role === 'switch' ? nameOf(n, platform).replace(/\s+(?:ON|OFF)$/, '') : nameOf(n, platform);
    const isField = role === 'textbox' || role === 'searchbox';
    // A field's text is its content; only the hint or description names it.
    const label =
      isField && platform === 'android'
        ? squash(n.attrs.hint || n.attrs['content-desc'] || n.attrs['resource-id']?.split('/').pop() || '')
        : name;
    const id = n.attrs['resource-id'] ?? '';
    const hook = platform === 'android' ? id : n.attrs.name && n.attrs.name !== n.attrs.label ? n.attrs.name : '';
    const locators: string[] = [];
    if (id) locators.push(`id=${id}`);
    const acc = platform === 'android' ? n.attrs['content-desc'] : n.attrs.name;
    if (acc) locators.push(`accessibility id=${acc}`);
    if (platform === 'android' && n.attrs.text && !isField && role !== 'switch')
      locators.push(`xpath=//${n.type}[@text=${xpathText(n.attrs.text)}]`);
    if (platform === 'ios' && n.attrs.label) locators.push(`xpath=//${n.type}[@label=${xpathText(n.attrs.label)}]`);
    locators.push(indexPath(n));

    const group = groupKey({ platform, screen, frame: '', role, name: label, hook: hook || undefined, landmark: '' });
    const ordinal = known.get(group) ?? 0;
    known.set(group, ordinal + 1);
    const around = surroundings(n, platform);
    const { text = '', hint = '', label: spoken = '' } = n.attrs;
    out.push({
      node: n,
      under: [],
      // The text of a field is what somebody typed.
      labels: [...new Set([label, n.attrs['content-desc'] ?? '', hint, spoken, ...(isField ? [] : [text, textIn(n, platform)])])].filter(
        (l) => l.trim(),
      ),
      box,
      selected: n.attrs.selected === 'true',
      checked: n.attrs.checked === 'true' || (platform === 'ios' && role === 'switch' && n.attrs.value === '1'),
      element: {
        id: elementId(group, ordinal),
        platform,
        screen,
        role,
        name: label,
        locators,
        frame: '',
        context: squash(around, 300),
        group,
        disabled: n.attrs.enabled === 'false',
        ...(isField ? { inputType: n.attrs.password === 'true' || /Secure/.test(n.type) ? 'password' : 'text' } : {}),
      },
    });
  }
  for (const c of out) {
    const inner = new Set(walk(c.node));
    c.under = out.filter((o) => o !== c && inner.has(o.node) && overMiddle(o.box, c.box));
  }
  return out;
}

/** Names a screen by activity and heading: single-activity apps have many. */
export function screenName(root: UiNode, platform: Platform, activity: string): string {
  // Text inside a control names the control, not the screen.
  const inControl = (n: UiNode): boolean => Boolean(n.parent && (roleOf(n.parent, platform) || inControl(n.parent)));
  const texts = walk(root).filter(
    (n) =>
      !inControl(n) &&
      !SYSTEM.test(n.attrs.package ?? '') &&
      !roleOf(n, platform) &&
      ownText(n).trim() &&
      /Text|View$|NavigationBar|Heading/.test(n.type) &&
      n.attrs.displayed !== 'false',
  );
  const bar = walk(root).find((n) => n.type === 'XCUIElementTypeNavigationBar');
  const first = bar ?? texts.map((n) => ({ n, y: boxOf(n)?.y ?? 0 })).sort((a, b) => a.y - b.y)[0]?.n;
  const title = first
    ? squash(ownText(first), 40)
        .toLowerCase()
        // The lower case of "İ" is an "i" with a loose dot.
        .replace(/i\u0307/g, 'i')
        .replace(/\d+/g, '#')
        .replace(/[^\p{L}\p{N}#]+/gu, '-')
        .replace(/^-|-$/g, '')
    : '';
  return `/${activity.split('.').pop() || 'app'}${title ? `/${title}` : ''}`;
}

/** Share of the lines of one snapshot that are still present in another, 0 to 1. */
export function overlap(before: UiNode, after: UiNode): number {
  const lines = signature(before).split('\n');
  const now = new Set(signature(after).split('\n'));
  return lines.filter((l) => now.has(l)).length / lines.length;
}

/** The main scrollable area. Small ones, as in dialogs, are left alone. */
export function scrollArea(root: UiNode, screenHeight: number): Box | undefined {
  return walk(root)
    .filter((n) => n.attrs.scrollable === 'true' || /ScrollView|Table$|CollectionView/.test(n.type))
    .map(boxOf)
    .filter((b): b is Box => b !== undefined && b.height >= screenHeight * 0.4)
    .sort((a, b) => b.width * b.height - a.width * a.height)[0];
}

/** Text form of a screen without positions, for before/after comparison. */
export const signature = (root: UiNode): string =>
  walk(root)
    .filter((n) => !SYSTEM.test(n.attrs.package ?? ''))
    .map((n) =>
      [
        n.type,
        n.attrs.text,
        n.attrs['content-desc'],
        n.attrs.checked,
        n.attrs.selected,
        n.attrs.label,
        n.attrs.value,
        n.attrs.enabled,
      ].join('|'),
    )
    .join('\n');
