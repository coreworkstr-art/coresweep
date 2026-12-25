import type { APIResponse } from 'playwright';

/**
 * Playwright sees the requests of a dedicated worker, but not its WebSockets,
 * nothing of a shared worker, and in some browsers nothing of a worker inside a
 * worker. What cannot be judged must not exist, so it is taken away before the
 * first line of the app runs.
 */

/** Added to the address of a worker script, and removed before it is requested. */
const MARK = '__coresweep_worker';
/** Printed by the page when it starts a worker. */
export const WORKER_STARTED = `${MARK} started`;
/** Served by the route, never by the app. */
export const PRELUDE_PATH = '/.well-known/coresweep-worker.js';

const PRELUDE =
  'for(const k of ["WebSocket","WebSocketStream","WebTransport","Worker","SharedWorker"])' +
  'try{Object.defineProperty(self,k,{value:undefined,writable:false,configurable:false})}catch{delete self[k]}' +
  ';';

export const WORKER_NOTE =
  'The app uses web workers. In them CoreSweep withholds WebSocket and further workers, because their traffic could not be judged. Features that need these will look broken.';
export const SHARED_NOTE =
  'The app wants a shared worker, or a worker whose script CoreSweep cannot check. These are withheld, because their traffic could not be judged. Features that need them were not tested.';
/** An error of the app that only exists because of the restriction above. */
export const isWithheld = (error: string): boolean =>
  /\b(?:SharedWorker|WebTransport|WebSocketStream|fetchLater)\b.{0,20}(?:is not defined|is not a constructor|is not a function)|Can't find variable: (?:SharedWorker|WebTransport|WebSocketStream|fetchLater)|CoreSweep cannot check the script/.test(
    error,
  );

export const withholdArgs = { mark: MARK, started: WORKER_STARTED, prelude: PRELUDE, path: PRELUDE_PATH };

/** Runs in every frame before any page script. It is serialised, so it must be self-contained. */
export function withhold({ mark, started, prelude, path }: typeof withholdArgs): void {
  const w = window as unknown as Record<string, unknown> & { Worker?: typeof Worker };
  // fetchLater sends when the page is gone.
  for (const k of ['SharedWorker', 'WebTransport', 'WebSocketStream', 'fetchLater']) delete w[k];
  const Native = w.Worker;
  if (!Native) return;
  // The page can replace what it finds, so these are taken before it runs.
  const { construct } = Reflect;

  // With Trusted Types only a policy of the page can name a script. The changed
  // address goes through that policy, but not through its rules a second time.
  type Rules = { createScriptURL?: (s: string, ...rest: unknown[]) => string };
  type Factory = { createPolicy(name: string, rules?: Rules): { createScriptURL(s: string): unknown } };
  let own = false;
  const tag = new RegExp(`[?&]${mark}=(module|classic)`);
  let trust: ((s: string) => unknown) | undefined;
  const tagged = (u: URL, type: string): string => {
    u.search += `${u.search ? '&' : '?'}${mark}=${type}`;
    return u.href;
  };
  const factory = w.trustedTypes ? (Object.getPrototypeOf(w.trustedTypes) as Factory) : undefined;
  if (factory) {
    const { createPolicy } = factory;
    factory.createPolicy = function (name, rules) {
      const make = rules?.createScriptURL;
      if (!rules || !make) return createPolicy.call(this, name, rules);
      const mine = (s: string, ...rest: unknown[]) => {
        if (own) return s;
        // The browser asks a default policy itself, with the changed address.
        const type = tag.exec(s)?.[1];
        if (!type) return make(s, ...rest);
        const out: string | null | undefined = make(s.replace(tag, ''), ...rest);
        return out == null ? (out as unknown as string) : tagged(new URL(out, document.baseURI), type);
      };
      const policy = createPolicy.call(this, name, Object.create(rules, { createScriptURL: { value: mine } }) as Rules);
      trust ??= (s) => {
        own = true;
        try {
          return policy.createScriptURL(s);
        } finally {
          own = false;
        }
      };
      return policy;
    };
  }
  const blobs = new Map<string, Blob>();
  const { createObjectURL, revokeObjectURL } = URL;
  URL.createObjectURL = (o: Blob | MediaSource) => {
    const url = createObjectURL.call(URL, o);
    if (typeof (o as Blob)?.slice === 'function') blobs.set(url, o as Blob);
    return url;
  };
  URL.revokeObjectURL = (url: string) => {
    blobs.delete(String(url));
    revokeObjectURL.call(URL, url);
  };

  /** A blob that another frame has made. */
  const elsewhere = (url: string): Blob => {
    try {
      const x = new XMLHttpRequest();
      x.open('GET', url, false);
      x.send();
      return new Blob([x.responseText], { type: 'text/javascript' });
    } catch {
      throw new DOMException('CoreSweep cannot check the script of this worker', 'SecurityError');
    }
  };

  const checked = (script: string | URL, type: string): string => {
    const u = new URL(String(script), document.baseURI);
    // Imports of a module run before its first line, so the restriction has to be the first import.
    const head = type === 'module' ? `import ${JSON.stringify(new URL(path, document.baseURI).href)};` : prelude;
    if (/^https?:$/.test(u.protocol)) return tagged(u, type);
    if (u.protocol === 'blob:') {
      const plain = u.href.split('#')[0] ?? '';
      const code = blobs.get(plain) ?? elsewhere(plain);
      return createObjectURL.call(URL, new Blob([head, code], { type: code.type || 'text/javascript' }));
    }
    if (u.protocol === 'data:') {
      const [, kind = '', data = ''] = /^data:([^,]*),([\s\S]*)$/.exec(u.href) ?? [];
      const code = /;\s*base64\s*$/i.test(kind)
        ? new TextDecoder().decode(Uint8Array.from(atob(decodeURIComponent(data)), (c) => c.charCodeAt(0)))
        : decodeURIComponent(data);
      return `data:text/javascript;charset=utf-8,${encodeURIComponent(head + code)}`;
    }
    throw new DOMException('CoreSweep cannot check the script of this worker', 'SecurityError');
  };

  const guarded = new Proxy(Native, {
    construct(target, args: [string | URL, WorkerOptions?], self) {
      if (!args.length) return construct(target, args, self) as object;
      console.debug(started);
      const [script, given] = args;
      // Read once: a getter could give another answer the second time.
      const type = given?.type === 'module' ? 'module' : 'classic';
      const url = checked(script, type);
      const trusted = trust && typeof script === 'object' && !(script instanceof URL) ? trust(url) : url;
      return construct(target, [trusted, { type, name: given?.name, credentials: given?.credentials }], self) as object;
    },
  });
  Native.prototype.constructor = guarded;
  Object.defineProperty(w, 'Worker', { value: guarded, writable: true, configurable: true, enumerable: false });
}

/** Printed by a page when the one before it wanted to send something at its end. */
export const EXIT_SEEN = '__coresweep_exit';
export const CLOSE_NOTE =
  'The app sends data when a page is closed. CoreSweep stopped such requests when it closed its own pages, so they were not tested.';
export const EXIT_NOTE =
  'The app sends data when a page is closed. Chromium does not show such requests to CoreSweep, so they could not be judged and were not sent. Firefox and WebKit show them.';

/**
 * Chromium hides the last requests of a page from Playwright. So a page may
 * load nothing any more once it is being closed. What it saves on the computer
 * still works. Runs before any page script, so this listener is the first one.
 * Nothing that a closing page says arrives either, so the next page says it.
 */
export function sealExit(seen: string): void {
  try {
    if (sessionStorage.getItem(seen)) {
      sessionStorage.removeItem(seen);
      console.debug(seen);
    }
  } catch {
    // A page without an address has no storage.
  }
  const doc = document;
  const { createElement, createElementNS } = Document.prototype;
  const { appendChild } = Node.prototype;
  const { setAttribute } = Element.prototype;
  const head = Object.getOwnPropertyDescriptor(Document.prototype, 'head')?.get;
  addEventListener(
    'pagehide',
    (e) => {
      if (!e.isTrusted) return;
      const meta = createElementNS.call(doc, 'http://www.w3.org/1999/xhtml', 'meta');
      setAttribute.call(meta, 'http-equiv', 'Content-Security-Policy');
      setAttribute.call(meta, 'content', "default-src 'none'");
      let place = head?.call(doc) as Node | null | undefined;
      if (!place && doc.documentElement) place = appendChild.call(doc.documentElement, createElement.call(doc, 'head'));
      if (place) appendChild.call(place, meta);
      const tell = () => {
        try {
          sessionStorage.setItem(seen, '1');
        } catch {
          // Without storage the report lacks a note. The request is stopped all the same.
        }
      };
      navigator.sendBeacon = () => {
        tell();
        return false;
      };
      window.fetch = () => {
        tell();
        return new Promise(() => {});
      };
    },
    { capture: true },
  );
}

const MARKED = new RegExp(`[?&]${MARK}=(module|classic)`);
/** The address that the app asked for. */
export const plainUrl = (url: string): string => url.replace(MARKED, '');
export const workerType = (url: string): string | undefined => MARKED.exec(url)?.[1];

interface Answer {
  status: number;
  headers: Record<string, string>;
  body: string;
}

const SCRIPT = { 'content-type': 'text/javascript; charset=utf-8' };

/** The answer to the first import of a checked module worker. */
export const preludeFor = (url: string): Answer | undefined =>
  URL.parse(url)?.pathname === PRELUDE_PATH
    ? { status: 200, headers: { ...SCRIPT, 'access-control-allow-origin': '*' }, body: PRELUDE }
    : undefined;

/** The script of a worker with the restriction in front of it, on the same line. */
export async function restrict(res: APIResponse, type: string): Promise<Answer> {
  const text = await res.text();
  const strict = /^(?:\s|\/\/[^\n]*\n|\/\*[^*]*\*\/)*(["'])use strict\1/.test(text.slice(0, 2000)) ? '"use strict";' : '';
  const head = type === 'module' ? `import ${JSON.stringify(PRELUDE_PATH)};` : strict + PRELUDE;
  const headers = Object.fromEntries(
    Object.entries(res.headers()).filter(([k]) => !/^(?:content-(?:encoding|length|type)|transfer-encoding|etag)$/i.test(k)),
  );
  return { status: res.status(), headers: { ...headers, ...SCRIPT }, body: res.ok() ? head + text : text };
}
