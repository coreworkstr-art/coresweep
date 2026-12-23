/**
 * Functions in this file run inside the tested page. They are serialised, so
 * each one must be self-contained. Everything they return is untrusted input.
 */

export interface RawElement {
  role: string;
  name: string;
  hook: string;
  landmark: string;
  context: string;
  locators: string[];
  inputType: string;
  href: string;
  disabled: boolean;
  /** Reacts to clicks but offers no keyboard or screen reader semantics. */
  mouseOnly: boolean;
  /** Path of the owning form when this control submits it. */
  submits: string;
  /** Marked by the scenario runner as the control it is about to use. */
  hit?: boolean;
}

export interface RawField {
  selector: string;
  type: string;
  name: string;
  autocomplete: string;
  label: string;
  required: boolean;
  min: string;
  max: string;
  minLength: number;
  maxLength: number;
  pattern: string;
  inputMode: string;
  options: string[];
  /** Structural path, to find the field again on a fresh page. */
  path: string;
  /** Value or choice the field holds already. */
  filled: boolean;
  /** Radio buttons that belong together. */
  group: string;
}

/** Installed before any page script: records click handlers and DOM activity. */
export function recorder(): void {
  const w = window as unknown as { __cs?: unknown };
  if (w.__cs) return;
  const clickable = new WeakSet<EventTarget>();
  const state = { clickable, mutations: 0, cls: 0, lcp: 0, watched: document as Node, watch: (_: Node): void => {} };
  Object.defineProperty(w, '__cs', { value: state, enumerable: false });

  const add = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (this: EventTarget, type: string, ...rest: unknown[]) {
    if (/^(?:click|mousedown|mouseup|pointerdown|pointerup|touchstart|touchend)$/.test(type) && this instanceof Element)
      clickable.add(this);
    return (add as (...a: unknown[]) => void).call(this, type, ...rest);
  } as typeof add;

  const watch = (root: Node) =>
    new MutationObserver((list) => {
      // Writing the value that is there already changes nothing.
      state.mutations += list.filter(
        (m) => !m.attributeName || (m.target as Element).getAttributeNS(m.attributeNamespace, m.attributeName) !== m.oldValue,
      ).length;
    }).observe(root, { subtree: true, childList: true, attributes: true, attributeOldValue: true, characterData: true });
  watch(document);
  // Firefox keeps the window but swaps the document of srcdoc frames.
  state.watch = (root) => {
    state.watched = root;
    watch(root);
  };
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (this: Element, init: ShadowRootInit) {
    // Closed roots would hide their controls from every testing tool.
    const root = attach.call(this, { ...init, mode: 'open' });
    watch(root);
    return root;
  };

  const observe = (type: string, cb: (e: PerformanceEntry) => void) => {
    try {
      new PerformanceObserver((l) => l.getEntries().forEach(cb)).observe({ type, buffered: true });
    } catch {
      /* metric not supported by this browser */
    }
  };
  observe('layout-shift', (e) => {
    const s = e as PerformanceEntry & { value: number; hadRecentInput: boolean };
    if (!s.hadRecentInput) state.cls += s.value;
  });
  observe('largest-contentful-paint', (e) => {
    state.lcp = e.startTime;
  });
}

export function collect(): RawElement[] {
  const HOOKS = ['data-testid', 'data-test', 'data-test-id', 'data-qa', 'data-cy'];
  const ROLES = new Set(
    'button link checkbox radio switch textbox searchbox combobox listbox option menuitem menuitemcheckbox menuitemradio tab slider spinbutton treeitem'.split(
      ' ',
    ),
  );
  const cs = (window as unknown as { __cs?: { clickable: WeakSet<EventTarget> } }).__cs;
  const clean = (s: string | null | undefined, n = 160) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

  const all: Element[] = [];
  const walk = (root: Document | ShadowRoot) => {
    for (const e of root.querySelectorAll('*')) {
      all.push(e);
      if (e.shadowRoot) walk(e.shadowRoot);
    }
  };
  walk(document);

  const parentOf = (e: Element): Element | null => e.parentElement ?? ((e.getRootNode() as ShadowRoot).host || null);
  const closest = (e: Element, sel: string): Element | null => {
    for (let c: Element | null = e; c; c = parentOf(c)) if (c.matches(sel)) return c;
    return null;
  };
  const visible = (e: Element): boolean => {
    if (!e.checkVisibility({ visibilityProperty: true })) return false;
    const r = e.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    if (e instanceof HTMLInputElement) return true;
    // Collapsed panels keep their controls, clipped to nothing.
    for (let c = parentOf(e); c; c = parentOf(c)) {
      const b = c.getBoundingClientRect();
      if ((b.width < 2 || b.height < 2) && /hidden|clip/.test(getComputedStyle(c).overflow)) return false;
    }
    return true;
  };
  /** The shade behind a dialog reacts to clicks but is not a control. */
  const isShade = (e: Element): boolean => {
    const r = e.getBoundingClientRect();
    return !e.textContent?.trim() && !e.getAttribute('aria-label') && r.width >= innerWidth * 0.95 && r.height >= innerHeight * 0.95;
  };
  // The label of an address field is a noun. "Email all customers" is not a label.
  let skipMail = false;
  const labelsMail = (n: Element): boolean => {
    const c = n instanceof HTMLLabelElement ? n.control : null;
    return c instanceof HTMLInputElement && (c.type === 'email' || /^e-?mail(?:[-_ ]?address)?$/i.test(c.name));
  };
  /** Text as a user sees it, with image alternatives and without hidden parts. */
  const textOf = (n: Node, depth = 0): string => {
    if (n.nodeType === Node.TEXT_NODE) return n.nodeValue ?? '';
    if (!(n instanceof Element) || depth > 12 || (skipMail && labelsMail(n))) return '';
    if (/^(?:SCRIPT|STYLE|TEMPLATE|NOSCRIPT)$/.test(n.tagName) || n.getAttribute('aria-hidden') === 'true') return '';
    if (depth > 0 && n instanceof HTMLElement && !n.checkVisibility({ visibilityProperty: true })) return '';
    const label = depth > 0 ? n.getAttribute('aria-label') : null;
    if (label) return ` ${label} `;
    if (n instanceof HTMLImageElement) return ` ${n.alt} `;
    if (n.tagName === 'svg') return ` ${n.querySelector('title')?.textContent ?? ''} `;
    let out = '';
    for (const c of n.childNodes) out += textOf(c, depth + 1);
    const display = getComputedStyle(n).display;
    return /^(?:inline|contents)$/.test(display) ? out : ` ${out} `;
  };

  const roleOf = (e: Element): string => {
    const explicit = clean(e.getAttribute('role')).split(' ')[0] ?? '';
    if (ROLES.has(explicit)) return explicit;
    if (e instanceof HTMLAnchorElement) return e.hasAttribute('href') ? 'link' : '';
    if (e instanceof HTMLButtonElement || e.tagName === 'SUMMARY') return 'button';
    if (e instanceof HTMLSelectElement) return e.multiple || e.size > 1 ? 'listbox' : 'combobox';
    if (e instanceof HTMLTextAreaElement) return 'textbox';
    if (e instanceof HTMLInputElement) {
      if (e.type === 'hidden') return '';
      const map: Record<string, string> = {
        button: 'button',
        submit: 'button',
        reset: 'button',
        image: 'button',
        checkbox: 'checkbox',
        radio: 'radio',
        range: 'slider',
        number: 'spinbutton',
        search: 'searchbox',
        file: 'file',
      };
      return map[e.type] ?? 'textbox';
    }
    if (e instanceof HTMLElement && e.isContentEditable && !e.parentElement?.isContentEditable) return 'textbox';
    return '';
  };

  const nameOf = (e: Element, role: string): string => {
    const by = clean(e.getAttribute('aria-labelledby'));
    if (by) {
      const root = e.getRootNode() as Document | ShadowRoot;
      const t = clean(
        by
          .split(' ')
          .map((i) => {
            const x = root.getElementById(i);
            return x ? textOf(x) : '';
          })
          .join(' '),
      );
      if (t) return t;
    }
    const aria = clean(e.getAttribute('aria-label'));
    if (aria) return aria;
    if (e instanceof HTMLInputElement && /^(?:button|submit|reset)$/.test(e.type))
      return clean(e.value) || (e.type === 'button' ? '' : e.type === 'submit' ? 'Submit' : 'Reset');
    if (e instanceof HTMLInputElement && e.type === 'image') return clean(e.alt) || 'Submit';
    if (e instanceof HTMLInputElement || e instanceof HTMLSelectElement || e instanceof HTMLTextAreaElement) {
      const labels = [...(e.labels ?? [])].map((l) => {
        const copy = [...l.childNodes].filter((c) => c !== e && !(c instanceof Element && c.contains(e)));
        return copy.map((c) => textOf(c, 1)).join(' ');
      });
      return clean(labels.join(' ')) || clean(e.title) || clean(e.getAttribute('placeholder')) || clean(e.name);
    }
    if (role === 'textbox') return clean(e.getAttribute('title')) || clean(e.getAttribute('data-placeholder'));
    return clean(textOf(e)) || clean(e.getAttribute('title'));
  };

  /** Structural path. ` >> ` steps into a shadow root. */
  const pathOf = (e: Element): string => {
    const parts: string[] = [];
    let c: Element | null = e;
    while (c) {
      const parent: Element | null = c.parentElement;
      const siblings: HTMLCollection = parent ? parent.children : (c.getRootNode() as ShadowRoot | Document).children;
      const same = [...siblings].filter((x) => x.tagName === c?.tagName);
      const tag = CSS.escape(c.tagName.toLowerCase());
      parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(c) + 1})` : tag);
      if (parent) {
        c = parent;
        continue;
      }
      const host = (c.getRootNode() as ShadowRoot).host;
      return host ? `${pathOf(host)} >> css=${parts.join(' > ')}` : `css=${parts.join(' > ')}`;
    }
    return parts.join(' > ');
  };

  /** Click handlers set as property, through a listener, React or Vue. */
  const handlesClick = (e: Element): boolean => {
    if (cs?.clickable.has(e) || e.hasAttribute('onclick') || typeof (e as HTMLElement).onclick === 'function') return true;
    for (const k of Object.keys(e)) {
      if (k.startsWith('__reactProps$')) return typeof (e as unknown as Record<string, { onClick?: unknown }>)[k]?.onClick === 'function';
      if (k === '_vei') return 'onClick' in ((e as unknown as Record<string, object>)[k] ?? {});
    }
    return false;
  };

  const found: { e: Element; role: string; mouseOnly: boolean }[] = [];
  const native = new Set<Element>();
  for (const e of all) {
    const role = roleOf(e);
    if (!role) continue;
    // Hidden file inputs are normally driven by a styled label.
    if (!visible(e) && role !== 'file') continue;
    native.add(e);
    found.push({ e, role, mouseOnly: false });
  }
  for (const e of all) {
    if (
      native.has(e) ||
      !(e instanceof HTMLElement) ||
      /^(?:HTML|BODY|LABEL|MAIN|FORM)$/.test(e.tagName) ||
      !visible(e) ||
      !handlesClick(e)
    )
      continue;
    // A container that merely listens for bubbling clicks is not a control.
    if ([...native].some((n) => e.contains(n) || n.contains(e))) continue;
    if (closest(e, 'label') || isShade(e)) continue;
    found.push({ e, role: 'button', mouseOnly: e.tabIndex < 0 || !e.hasAttribute('role') });
  }

  return found.map(({ e, role, mouseOnly }) => {
    const name = nameOf(e, role);
    const hookAttr = HOOKS.find((h) => e.getAttribute(h));
    const hookValue = hookAttr ? (e.getAttribute(hookAttr) ?? '') : '';
    const id = e.id && !/\d{3,}|^:|radix|headlessui|mui-|react-aria/i.test(e.id) ? e.id : '';
    const locators: string[] = [];
    if (hookAttr) locators.push(`css=[${hookAttr}=${JSON.stringify(hookValue)}]`);
    if (name && ROLES.has(role) && !mouseOnly) locators.push(`role=${role}[name=${JSON.stringify(name)}]`);
    if (id) locators.push(`css=#${CSS.escape(id)}`);
    locators.push(pathOf(e));

    const mark = closest(
      e,
      'dialog,[role=dialog],[role=alertdialog],form,nav,header,footer,aside,main,[role=menu],[role=tabpanel],section[aria-label],section[id]',
    );
    const around = closest(e, 'dialog,[role=dialog],[role=alertdialog],[popover],form,fieldset,li,tr,article');
    skipMail = true;
    const context = clean(around && around !== e ? textOf(around) : textOf(parentOf(e) ?? e), 300);
    skipMail = false;
    const form = (e as HTMLButtonElement).form ?? null;
    const isSubmit =
      (e instanceof HTMLButtonElement && e.type === 'submit') || (e instanceof HTMLInputElement && /^(?:submit|image)$/.test(e.type));
    return {
      role,
      name,
      hook: hookValue || id,
      landmark: mark
        ? `${mark.tagName.toLowerCase()}#${mark.id && !/\d{3,}|^:/.test(mark.id) ? mark.id : clean(mark.getAttribute('aria-label'), 40)}`
        : '',
      context,
      locators,
      inputType: e instanceof HTMLInputElement ? e.type : e instanceof HTMLSelectElement ? 'select' : role === 'textbox' ? 'text' : '',
      href: e instanceof HTMLAnchorElement ? (e.getAttribute('href') ?? '').trim() : '',
      disabled: (e as HTMLButtonElement).disabled === true || e.getAttribute('aria-disabled') === 'true',
      mouseOnly,
      submits: isSubmit && form ? pathOf(form) : '',
      hit: e.hasAttribute('data-coresweep-hit'),
    };
  });
}

/** Visible places that hold a hidden control, which may appear under the mouse. */
export function hoverable(limit: number): string[] {
  const places = new Set<Element>();
  for (const e of document.querySelectorAll('button,a[href],[role=button],[role=menuitem]')) {
    if (e.checkVisibility({ visibilityProperty: true })) continue;
    let p = e.parentElement;
    while (p && !(p.checkVisibility({ visibilityProperty: true }) && p.getBoundingClientRect().height > 0)) p = p.parentElement;
    if (p && !/^(?:HTML|BODY|MAIN)$/.test(p.tagName)) places.add(p);
  }
  return [...places].slice(0, limit).map((place) => {
    const parts: string[] = [];
    for (let c: Element | null = place; c; c = c.parentElement) {
      const same = [...(c.parentElement?.children ?? [])].filter((x) => x.tagName === c?.tagName);
      const tag = CSS.escape(c.tagName.toLowerCase());
      parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(c) + 1})` : tag);
    }
    return `css=${parts.join(' > ')}`;
  });
}

export interface Overlay {
  label: string;
  covered: number;
  /** A control that closes it was found and marked with data-coresweep-hit. */
  dismiss: boolean;
}

/** Something that keeps the user from the page: a dialog, a consent banner. */
export function overlay(): Overlay | null {
  const SEL = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link]';
  const deep = (root: ParentNode, sel: string): HTMLElement[] =>
    [...root.querySelectorAll<HTMLElement>('*')].flatMap((e) => [
      ...(e.matches(sel) ? [e] : []),
      ...(e.shadowRoot ? deep(e.shadowRoot, sel) : []),
    ]);
  const seen = (e: Element) =>
    e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && e.getBoundingClientRect().width > 0;
  const text = (e: Element) => ((e as HTMLElement).innerText || (e.shadowRoot?.textContent ?? '')).replace(/\s+/g, ' ').trim();
  for (const e of deep(document, '[data-coresweep-hit]')) e.removeAttribute('data-coresweep-hit');

  const covers = new Map<Element, number>();
  let total = 0;
  const controls = [...document.querySelectorAll<HTMLElement>(SEL)].filter(seen);
  for (const c of controls) {
    const r = c.getBoundingClientRect();
    const [x, y] = [r.x + r.width / 2, r.y + r.height / 2];
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
    total += 1;
    const hit = document.elementFromPoint(x, y);
    if (!hit || c.contains(hit) || hit.contains(c) || hit.closest('label')?.control === c) continue;
    let top = hit;
    while (top.parentElement && top.parentElement !== document.body && !top.parentElement.contains(c)) top = top.parentElement;
    covers.set(top, (covers.get(top) ?? 0) + 1);
  }
  const DIALOG = 'dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]';
  const [most, covered = 0] = [...covers].sort((a, b) => b[1] - a[1])[0] ?? [];
  const inside = most ? controls.filter((c) => most.contains(c)).length : 0;
  const blocks = most && covered >= (total - inside) / 2 && (covered > 1 || most.matches(DIALOG) || most.querySelector(DIALOG));
  const CONSENT = /cookie|consent|gdpr|\u00e7erez|datenschutz|t\u00e9moins/i;
  const banner = () =>
    [...document.querySelectorAll<HTMLElement>('body *')].find(
      (e) =>
        getComputedStyle(e).position === 'fixed' && seen(e) && text(e).length < 3000 && CONSENT.test(text(e)) && !e.querySelector('main'),
    );
  const found = blocks ? most : banner();
  if (!found) return null;

  // Declining comes first. Accepting is the last resort, for consent only.
  const WAYS = [
    /^(?:reject|decline|refuse|deny|disagree|necessary only|only necessary|essential only|reddet|ablehnen|refuser|rechazar|rifiuta|recusar)/i,
    /^(?:close|dismiss|got it|no,? thanks|not now|maybe later|later|skip|hide|understood|continue without|[x\u00d7\u2715\u2716]$|kapat|anlad\u0131m|daha sonra|schlie\u00dfen|verstanden|fermer|cerrar|chiudi|fechar)/i,
    /^(?:ok|okay|tamam)$/i,
  ];
  if (CONSENT.test(text(found))) WAYS.push(/^(?:accept|agree|allow|i agree|kabul|akzeptieren|accepter|aceptar|accetta|aceitar)/i);
  const buttons = deep(found.shadowRoot ?? found, 'button,a,[role=button],input[type=button],input[type=submit]').filter(seen);
  const names = (e: HTMLElement) => [e.getAttribute('aria-label') ?? '', text(e), e.title, (e as HTMLInputElement).value ?? ''];
  const way = WAYS.map((w) => buttons.find((b) => names(b).some((n) => w.test(n.trim())))).find(Boolean);
  way?.setAttribute('data-coresweep-hit', '');
  const heading = found.querySelector('h1,h2,h3');
  return {
    label: (found.getAttribute('aria-label') || (heading && text(heading)) || text(found) || found.tagName.toLowerCase()).slice(0, 60),
    covered,
    dismiss: Boolean(way),
  };
}

/** Everything a control may take its name from. */
export function textsOf(e: Element): string {
  const root = e.getRootNode() as Document | ShadowRoot;
  const by = (e.getAttribute('aria-labelledby') ?? '').split(' ').map((i) => (i && root.getElementById(i)?.textContent) || '');
  const labels = [...((e as HTMLInputElement).labels ?? [])].map((l) => l.textContent ?? '');
  const own = [e, ...e.querySelectorAll('*')].flatMap((x) =>
    ['aria-label', 'title', 'alt', 'placeholder', 'data-placeholder'].map((a) => x.getAttribute(a) ?? ''),
  );
  const text: string[] = [];
  const nodes = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
  while (nodes.nextNode()) text.push(nodes.currentNode.textContent ?? '');
  const field = e instanceof HTMLInputElement || e instanceof HTMLSelectElement || e instanceof HTMLTextAreaElement;
  const kind = e instanceof HTMLInputElement && /^(?:button|submit|reset|image)$/.test(e.type) ? [e.value, e.type, 'Submit'] : [];
  return [...by, ...labels, ...own, ...text, field ? e.name : '', ...kind].join(' ');
}

/**
 * Fields that belong to a button without a form: those in the nearest part of
 * the page that has any. `reach` limits how far that part may be away.
 */
export function around(button: Element, reach: number): string {
  const SEL = 'input,select,textarea';
  const usable = (e: Element) =>
    e.checkVisibility({ visibilityProperty: true }) &&
    !(e as HTMLInputElement).disabled &&
    !/^(?:hidden|submit|button|reset|image|file|range|color|search)$/.test((e as HTMLInputElement).type);
  let part: Element | null = (button as HTMLButtonElement).form ?? null;
  for (let c = button.parentElement, i = 0; !part && c && i < reach; c = c.parentElement, i += 1)
    if ([...c.querySelectorAll(SEL)].some(usable)) part = c;
  if (!part) return '';
  part.setAttribute('data-coresweep-part', '');
  return 'css=[data-coresweep-part]';
}

/** Buttons of the same kind next to this one, as in a row of tabs. */
export function neighbours(button: Element): { name: string; path: string; mark: string }[] {
  for (let c = button.parentElement, i = 0; c && i < 3; c = c.parentElement, i += 1) {
    const all = [...c.querySelectorAll(button.tagName)].filter(
      (b) => b.checkVisibility({ visibilityProperty: true }) && b.classList[0] === button.classList[0],
    );
    if (all.length < 2) continue;
    const at = all.indexOf(button);
    return [...all.slice(at + 1), ...all.slice(0, at).reverse()]
      .filter((b) => !(b as HTMLButtonElement).disabled)
      .slice(0, 4)
      .map((b) => {
        b.setAttribute('data-coresweep-next', String(all.indexOf(b)));
        return {
          name: (b.getAttribute('aria-label') || b.textContent || '').trim(),
          path: `css=[data-coresweep-next="${all.indexOf(b)}"]`,
          mark: b.className,
        };
      });
  }
  return [];
}

/** How a control is marked, without its content: classes, styles and ARIA states. */
export function markOf(button: Element): string {
  return [button, button.parentElement]
    .flatMap((e) =>
      [...(e?.attributes ?? [])].filter((a) => !a.name.startsWith('data-coresweep')).map((a) => `${a.name}=${a.value.trim()}`),
    )
    .join('\n');
}

export function fieldsOf(form: Element): RawField[] {
  const out: RawField[] = [];
  form.removeAttribute('data-coresweep-part');
  const controls = form instanceof HTMLFormElement ? [...form.elements] : [...form.querySelectorAll('input,select,textarea')];
  const pathOf = (e: Element): string => {
    const parts: string[] = [];
    for (let c: Element | null = e; c; c = c.parentElement) {
      const same = [...(c.parentElement?.children ?? [])].filter((x) => x.tagName === c?.tagName);
      const tag = CSS.escape(c.tagName.toLowerCase());
      parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(c) + 1})` : tag);
    }
    return `css=${parts.join(' > ')}`;
  };
  controls.forEach((c, i) => {
    if (!(c instanceof HTMLInputElement || c instanceof HTMLSelectElement || c instanceof HTMLTextAreaElement)) return;
    const type = c instanceof HTMLInputElement ? c.type : c instanceof HTMLSelectElement ? 'select' : 'textarea';
    if (/^(?:hidden|submit|button|reset|image)$/.test(type) || c.disabled || (c as HTMLInputElement).readOnly) return;
    c.setAttribute('data-coresweep-field', String(i));
    out.push({
      selector: `css=[data-coresweep-field="${i}"]`,
      type,
      name: c.name || c.id,
      autocomplete: c.getAttribute('autocomplete') ?? '',
      label: (c.labels?.[0]?.textContent ?? c.getAttribute('aria-label') ?? c.getAttribute('placeholder') ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80),
      required: c.required || c.getAttribute('aria-required') === 'true',
      min: c.getAttribute('min') ?? '',
      max: c.getAttribute('max') ?? '',
      minLength: 'minLength' in c ? c.minLength : -1,
      maxLength: 'maxLength' in c ? c.maxLength : -1,
      pattern: c.getAttribute('pattern') ?? '',
      inputMode: c.getAttribute('inputmode') ?? '',
      path: pathOf(c),
      filled: c instanceof HTMLInputElement && /^(?:checkbox|radio)$/.test(c.type) ? c.checked : c.value !== '',
      group: c instanceof HTMLInputElement && c.type === 'radio' ? c.name : '',
      options: c instanceof HTMLSelectElement ? [...c.options].filter((o) => !o.disabled).map((o) => o.value) : [],
    });
  });
  return out;
}

export interface PageFacts {
  brokenImages: string[];
  duplicateIds: string[];
  leaks: string[];
  title: string;
  lang: string;
  textLength: number;
  lcp: number;
  cls: number;
}

export function facts(): PageFacts {
  const ids = new Map<string, number>();
  for (const e of document.querySelectorAll('[id]')) ids.set(e.id, (ids.get(e.id) ?? 0) + 1);
  const leaks: string[] = [];
  const LEAK = /\[object \w+\]|\bundefined\b|\bNaN\b|\{\{[^}]{0,60}\}\}|\$\{[^}]{0,60}\}|\blorem ipsum\b/i;
  const it = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT);
  for (let n = it.nextNode(); n && leaks.length < 10; n = it.nextNode()) {
    const p = n.parentElement;
    if (!p || p.closest('script,style,code,pre,template,textarea,noscript') || !p.checkVisibility()) continue;
    const m = LEAK.exec(n.nodeValue ?? '');
    if (m) leaks.push((n.nodeValue ?? '').replace(/\s+/g, ' ').trim().slice(0, 120));
  }
  const s = (window as unknown as { __cs?: { lcp: number; cls: number } }).__cs;
  return {
    brokenImages: [...document.images]
      .filter((i) => i.complete && i.naturalWidth === 0 && i.currentSrc && !/\.svg(?:$|\?)|^data:image\/svg/.test(i.currentSrc))
      .map((i) => i.currentSrc.slice(0, 300)),
    duplicateIds: [...ids].filter(([k, n]) => k && n > 1).map(([k]) => k),
    leaks,
    title: document.title,
    lang: document.documentElement.lang,
    textLength: (document.body?.innerText ?? '').trim().length,
    lcp: s?.lcp ?? 0,
    cls: s?.cls ?? 0,
  };
}
