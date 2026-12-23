import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Report } from '../../src/core/schema.js';
import { runWeb } from '../../src/run.js';
import { configFor, workspace } from './helpers.js';

// Each case is the smallest page that reproduces a problem CoreSweep had with
// an independent open source app: TodoMVC, Juice Shop, The Internet, Sauce Demo.

type Page = string | { status?: number; delay?: number; type?: string; headers?: Record<string, string>; body: string };

const html = (body: string, title = 'Case') =>
  `<!doctype html><html lang="en"><head><title>${title}</title></head><body><main>${body}</main></body></html>`;

async function sweep(
  pages: Record<string, Page | ((visit: number) => Page)>,
  over: Record<string, unknown> = {},
): Promise<{ r: Report; writes: string[] }> {
  const ws = workspace();
  const writes: string[] = [];
  let visits = 0;
  const server: Server = createServer((q: IncomingMessage, s) => {
    const path = (q.url ?? '/').split('?')[0] ?? '/';
    if (q.method !== 'GET') writes.push(`${q.method} ${path}`);
    const page = pages[path];
    const p = typeof page === 'function' ? page(visits++) : page;
    const { status = 200, delay = 0, type = 'text/html', headers = {}, body } = typeof p === 'object' ? p : { body: p ?? '' };
    setTimeout(() => s.writeHead(p === undefined ? 404 : status, { 'content-type': type, ...headers }).end(body), delay);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const checks = { accessibility: false, responsive: false, keyboard: false, security: false, performance: false, offline: false };
    const { r } = { r: (await runWeb(configFor(ws.dir, { url, checks, scenarios: join(ws.dir, 'none'), ...over }))).report };
    return { r, writes };
  } finally {
    server.closeAllConnections();
    server.close();
    ws.dispose();
  }
}

const rules = (r: Report) => r.findings.map((f) => `${f.rule} ${f.title}`);
const entry = (r: Report, name: string) => r.entries.find((e) => e.element.name === name);

describe('lessons from independent apps', () => {
  const list = (add: string) =>
    html(`<h1>Tasks</h1><input id="new" aria-label="New task"><ul id="list"></ul><script>
      const box = document.getElementById('new'), list = document.getElementById('list');
      const add = () => { if (!box.value) return; const li = document.createElement('li');
        li.innerHTML = '<span></span><button>Mark finished</button>'; li.firstChild.textContent = box.value; box.value = '';
        li.lastChild.onclick = () => { li.className = 'done'; li.lastChild.textContent = 'Reopen'; }; list.append(li); };
      ${add}</script>`);

  it('presses Enter in a field that has no button and tests what appears', async () => {
    const { r } = await sweep({ '/': list("box.onkeydown = (e) => { if (e.key === 'Enter') add(); };") });
    expect(entry(r, 'Mark finished')).toMatchObject({ status: 'exercised' });
    expect(entry(r, 'Mark finished')?.path.map((s) => s.action)).toEqual(['goto', 'fill', 'press']);
    expect(rules(r)).toEqual([]);
  });

  it('tells an input that is committed on blur from one that loses its value', async () => {
    const { r } = await sweep({ '/': list('box.onchange = add;') });
    expect(rules(r)).toEqual([]);
    expect(entry(r, 'Mark finished')).toMatchObject({ status: 'exercised' });
    const lossy = await sweep({
      '/': html(`<input aria-label="Nickname" onblur="this.value = ''; this.className = 'touched'"><p>Profile</p>`),
    });
    expect(rules(lossy.r).join()).toMatch(/input-ignored/);
  });

  it('does not press Enter where that would send something', async () => {
    const { r, writes } = await sweep({
      '/': html(`<input aria-label="Send a message" onkeydown="if (event.key === 'Enter') fetch('/chat', { method: 'POST' })">`),
    });
    expect(writes).toEqual([]);
    expect(entry(r, 'Send a message')?.effects.join()).toMatch(/Enter not pressed.*send/);
  });

  it('keeps the guard up when it repeats a vague control', async () => {
    const { r, writes } = await sweep({
      '/': html(`<button onclick="fetch('/hook', { method: 'POST' }); document.querySelector('p').innerHTML = '<button onclick=&quot;this.append(1)&quot;>Open details</button>'">OK</button>
        <p>Welcome</p>`),
    });
    expect(entry(r, 'OK')).toMatchObject({ status: 'blocked', risk: 'unknown' });
    expect(writes).toEqual([]);
    expect(entry(r, 'Open details')?.status).toBe('exercised');
    const later = r.entries.flatMap((e) => e.path).filter((s) => s.name === 'OK');
    expect(later.every((s) => s.guarded)).toBe(true);
  });

  it('submits a form with an email field, not one that emails people', async () => {
    const form = (text: string) =>
      html(`<form onsubmit="event.preventDefault(); fetch('/people', { method: 'POST' })">${text}<button>Save</button></form>`);
    const ok = await sweep({ '/': form('<label>Email <input type="email" name="email"></label>'), '/people': '' });
    expect(entry(ok.r, 'Save')?.effects.join()).toMatch(/form scenarios/);
    expect(ok.writes.length).toBeGreaterThan(0);
    for (const text of ['<p>Email all customers</p>', '<label>Message <input name="m"></label>']) {
      const risky = await sweep({ '/': form(text), '/people': '' });
      expect(entry(risky.r, 'Save'), text).toMatchObject({ status: 'blocked', risk: 'send' });
      expect(risky.writes).toEqual([]);
    }
  });

  it('waits for the answer of a slow server before it judges a form', async () => {
    const { r } = await sweep({
      '/': html(`<form novalidate onsubmit="event.preventDefault(); fetch('/people', { method: 'POST', body: 'x' })">
        <label>Name <input name="n" required></label><button>Save</button></form>`),
      '/people': { delay: 4000, body: '' },
    });
    expect(rules(r).join()).toMatch(/form-required/);
    expect(entry(r, 'Save')?.effects.join()).not.toMatch(/could not run/);
  });

  it('gets past a set-up screen that keeps its address, and does not call it a wall', async () => {
    const { r } = await sweep({
      '/': html(`<form id="f" novalidate><label>Shop name <input name="s" required></label>
        <label>Password <input type="password" name="p" required></label><label>Repeat password <input type="password" name="q" required></label>
        <label>Quick passcode (optional) <input type="password" name="c"></label><p id="e" role="alert"></p><button>Create workspace</button></form>
        <script>f.onsubmit = async (ev) => { ev.preventDefault(); const v = new FormData(f);
          if (!v.get('s') || v.get('p').length < 10 || v.get('p') !== v.get('q') || !/^(\\d{6})?$/.test(v.get('c'))) { e.textContent = 'Check your input'; return; }
          const b = f.querySelector('button'); b.disabled = true; b.textContent = 'Creating…';
          await new Promise((r) => setTimeout(r, 1500)); // derives a key
          f.outerHTML = '<h1>Key</h1><label><input type="checkbox" id="k" onchange="go.disabled = !k.checked"> I have saved the key</label><button id="go" disabled onclick="open_()">Open the app</button>'; };
          function open_() { document.querySelector('main').innerHTML = '<h1>Jobs</h1><button onclick="this.after(1)">Count</button><button>Broken</button>'; }</script>`),
    });
    expect(entry(r, 'Open the app')?.status).toBe('exercised');
    expect(entry(r, 'Count')).toMatchObject({ status: 'exercised' });
    expect(entry(r, 'Count')?.path.map((s) => s.action)).toEqual(['goto', 'fill', 'fill', 'fill', 'fill', 'click', 'check', 'click']);
    expect(rules(r)).toEqual(['dead-control button "Broken" does nothing']);
    expect(r.completeness).toBe('complete');
  });

  it('follows a wizard whose pages share one button', async () => {
    const { r } = await sweep({
      '/': html(`<div id="s"></div><footer><button id="next" onclick="if (n === 3 && !k.checked) { e.textContent = 'Please confirm ' + Date.now(); return; } n += 1; show()">Continue</button></footer><script>
        let n = 0; const pages = [
          '<label>Language <select id="l"><option>English</option><option>Deutsch</option></select></label>',
          '<label><input type="radio" name="k" onchange="next.disabled = false"> Salon</label><label><input type="radio" name="k" onchange="next.disabled = false"> Clinic</label>',
          '<label>Business name <input id="b" oninput="next.disabled = !b.value"></label>',
          '<label>Passphrase <input type="password" id="p"></label><label><input type="checkbox" id="k"> I understand</label><p id="e"></p>',
          '<h1>Ready</h1><button onclick="this.after(1)">Take a tour</button>'];
        // The last page turns the same button into another one, twice.
        const make = () => { next.disabled = true; setTimeout(() => { next.disabled = false; next.textContent = 'Open shop'; s.innerHTML = '<button onclick="this.after(1)">Back up</button>';
          next.onclick = () => { document.querySelector('main').innerHTML = '<h1>Shop</h1><button onclick="this.after(1)">Count</button>'; }; }, 900); };
        const draw = () => { s.innerHTML = pages[n]; next.disabled = n === 1 || n === 2; if (n === 4) { next.textContent = 'Create shop'; next.onclick = make; } };
        const show = () => { if (n < 4) return draw(); next.className = 'busy'; setTimeout(draw, 1500); }; show();</script>`),
    });
    for (const n of ['Take a tour', 'Create shop', 'Back up', 'Open shop', 'Count']) expect(entry(r, n)?.status, n).toBe('exercised');
    expect(r.entries.filter((e) => e.element.name === 'Continue').map((e) => e.status)).toEqual(Array(4).fill('exercised'));
    expect(rules(r)).toEqual([]);
    expect(r.completeness).toBe('complete');
  });

  it('does not blame a dialog for covering the page behind it', async () => {
    const { r } = await sweep({
      '/': html(`<button onclick="d.showModal(); if (!window.x) { x = 1; this.after(Object.assign(document.createElement('button'), { textContent: 'Behind' })); }">Details</button>
        <dialog id="d" aria-label="Info"><button onclick="d.close()">Close</button></dialog>`),
    });
    expect(rules(r)).toEqual([]);
    expect(entry(r, 'Behind')).toMatchObject({ status: 'unreachable', reason: 'covered by "Info"' });
  });

  it('says so when a wizard does not go on after its password page', async () => {
    const { r } = await sweep({
      '/': html(`<div id="s"><label>Name <input></label></div><button onclick="next_()">Continue</button><p id="e"></p><script>
        let n = 0; const next_ = () => { if (n++) { e.textContent = 'Not strong enough ' + n; return; }
          s.innerHTML = '<label>Passphrase <input type="password"></label>'; };</script>`),
    });
    expect(r.completeness).toBe('incomplete');
    expect(r.notes.join()).toMatch(/did not go on after a password/);
  });

  it('does not repeat a form that sends data for every control behind it', async () => {
    const buttons = Array.from({ length: 9 }, (_, i) => `<button onclick="this.after(1)">Tool ${'ABCDEFGHI'[i]}</button>`).join('');
    const { r, writes } = await sweep({
      '/': html(`<form id="f"><label>Name <input name="n" required></label><button>Continue</button></form><script>
        f.onsubmit = async (ev) => { ev.preventDefault(); await fetch('/people', { method: 'POST', body: 'x' }); f.outerHTML = ${JSON.stringify(buttons)}; };</script>`),
      '/people': '',
    });
    const tools = r.entries.filter((e) => e.element.name.startsWith('Tool'));
    expect(tools.map((e) => e.status).sort()).toEqual([...Array(5).fill('exercised'), ...Array(4).fill('skipped')]);
    expect(r.completeness).toBe('incomplete');
    expect(writes.length).toBeLessThan(20);
  });

  it('judges a button without a form with its fields filled, and still finds a dead one', async () => {
    const { r } = await sweep({
      '/': html(`<div><label>Title <input id="t"></label><button onclick="if (t.value) this.after('Added')">Add</button></div>
        <div><label>Other <input></label><button>Broken</button></div><div><button disabled>Never</button></div>`),
    });
    expect(rules(r)).toEqual(['dead-control button "Broken" does nothing']);
    expect(entry(r, 'Add')?.effects.join()).toMatch(/once the fields around it are filled/);
    expect(entry(r, 'Never')).toMatchObject({ status: 'exercised', reason: expect.stringMatching(/^disabled in this state/) });
  });

  it('knows the open tab without ARIA, and still finds a dead button beside a menu', async () => {
    const { r } = await sweep({
      '/': html(`<nav><button class="tab on" onclick="go(this)">Directory</button><button class="tab" onclick="go(this)">Chart</button></nav><p id="o">Directory</p>
        <div><button>Broken</button><button onclick="m.hidden = !m.hidden; event.stopPropagation()">Menu</button><p id="m" hidden>Entries</p></div>
        <script>const go = (b) => { if (b.classList.contains('on')) return; document.querySelector('.on').classList.remove('on'); b.classList.add('on'); o.textContent = b.textContent; };
          document.onclick = () => { m.hidden = true; };</script>`),
    });
    expect(rules(r)).toEqual(['dead-control button "Broken" does nothing']);
    expect(entry(r, 'Directory')?.effects).toEqual(['chosen already']);
  });

  it('waits for a page that is drawn in parts and for a choice that is saved first', async () => {
    const { r } = await sweep({
      // Fast the first time, later slower than the wait for a quiet page.
      '/n': (visit) => String(visit),
      '/': html(`<button onclick="open_()">Open</button><div id="a"></div><div id="b"></div><div id="c"></div><script>
        const row = (id, act) => { document.getElementById(id).innerHTML = '<button onclick="' + act + '">New booking</button>'; };
        const show = (i) => { document.getElementById('c').innerHTML = '<button onclick="this.after(1)">Details ' + 'xAB'[i] + '</button>'; };
        const open_ = async () => { const n = await (await fetch('/n')).text(); row('a', 'show(1)'); setTimeout(() => { row('b', 'show(2)'); }, n === '0' ? 20 : 400); };
        let v = 'x'; const save = (s) => { const n = s.value; s.value = v; setTimeout(() => { v = n; s.value = n; }, 500); };</script>
        <label>Currency <select onchange="save(this)"><option>x</option><option>y</option></select></label>
        <label>Stuck <select onchange="this.value = 'x'"><option>x</option><option>y</option></select></label>`),
    });
    expect(rules(r)).toEqual(['input-ignored combobox "Stuck" does not keep its value']);
    expect(r.entries.filter((e) => e.status !== 'exercised' && e.element.name !== 'Stuck')).toEqual([]);
    // Only the second button leads there.
    expect(entry(r, 'Details B')?.status).toBe('exercised');
  });

  it('knows the open tab when the policy forbids the one beside it', async () => {
    const { r } = await sweep({
      '/': html('<div><button class="tab active">Passcode</button><button class="tab">Password</button></div><p>Unlock</p>'),
    });
    expect(entry(r, 'Password')?.status).toBe('blocked');
    expect(rules(r)).toEqual([]);
  });

  it('keeps testing a language menu that translates its own label', async () => {
    const { r } = await sweep({
      '/': html(`<label><span id="w">Language</span> <select onchange="w.textContent = this.value === 'de' ? 'Sprache' : 'Language'">
        <option value="en">English</option><option value="de">Deutsch</option></select></label>`),
    });
    expect(r.entries.map((e) => [e.element.name, e.status])).toEqual([
      ['Language', 'exercised'],
      ['Sprache', 'exercised'],
    ]);
  });

  it('reports a dialog once, however many buttons it has', async () => {
    const { r } = await sweep(
      {
        '/': html(`<button onclick="d.hidden = false">Details</button><button onclick="d.hidden = false">More details</button>
          <div id="d" role="dialog" aria-modal="true" aria-label="Info" hidden><button onclick="this.after(1)">One</button><button onclick="this.after(2)">Two</button></div>`),
      },
      { checks: { accessibility: false, responsive: false, keyboard: true, security: false, performance: false, offline: false } },
    );
    expect(rules(r).filter((x) => x.startsWith('dialog-'))).toHaveLength(2);
  });

  it('operates a hidden checkbox through its label', async () => {
    const { r } = await sweep({
      '/': html(`<input id="all" type="checkbox" style="position:absolute;opacity:0;width:1px;height:1px;right:100%">
        <label for="all">Mark all</label>`),
    });
    expect(entry(r, 'Mark all')).toMatchObject({ status: 'exercised', effects: ['checked: false to true'] });
  });

  it('accepts a "select all" that empties its own list, not one that ignores the click', async () => {
    const good = await sweep({
      '/': html(
        `<label><input type="checkbox" onclick="document.querySelector('p').textContent = 'Nothing left'; setTimeout(() => { this.checked = false; })">All</label><p>Milk</p>`,
      ),
    });
    expect(rules(good.r)).toEqual([]);
    const bad = await sweep({
      '/': html(`<label><input type="checkbox" onclick="setTimeout(() => { this.checked = false; })">All</label>`),
    });
    expect(rules(bad.r).join()).toMatch(/input-ignored/);
  });

  it('finds row actions that only show under the mouse, and errors in them', async () => {
    const { r } = await sweep({
      '/': html(`<style>li button{display:none}li:hover button{display:inline}</style>
        <ul><li>Milk <button onclick="throw new Error('no such row')">Archive</button></li></ul>`),
    });
    expect(entry(r, 'Archive')).toMatchObject({ status: 'failed' });
    expect(entry(r, 'Archive')?.path.map((s) => s.action)).toEqual(['goto', 'hover']);
    expect(rules(r)).toEqual(['uncaught-error Error: no such row']);
  });

  it('understands date fields, flip cards and menus that open under the mouse', async () => {
    const { r } = await sweep(
      {
        '/': html(`<style>#m a{display:none}#m:hover a{display:inline}.c{position:relative;display:block;width:200px;height:60px}.c i{position:absolute;inset:0}</style>
          <label>From <input type="datetime-local"></label><label>To <input type="date"></label>
          <a class="c" href="/two"><button>Second page</button><i></i></a>
          <div id="m"><button>Menu</button><a href="/three">Third page</a></div>`),
        '/two': html('<p>Two</p>'),
        '/three': html('<p>Three</p>'),
      },
      { checks: { accessibility: false, responsive: false, security: false, performance: false, offline: false } },
    );
    expect(rules(r).filter((x) => !x.startsWith('focus-not-visible'))).toEqual([]);
    expect(entry(r, 'Menu')?.effects).toEqual(['opens a menu under the mouse']);
    expect(r.screens).toEqual(expect.arrayContaining(['/two', '/three']));
  });

  it('tests what a checkbox brings up', async () => {
    const { r } = await sweep({
      '/': html(`<label><input type="checkbox" onchange="document.querySelector('p').hidden = !this.checked">Pick</label>
        <p hidden><button onclick="void 0">Archive picked</button></p>`),
    });
    expect(rules(r)).toEqual(['dead-control button "Archive picked" does nothing']);
  });

  it('does not take the loss of focus for an effect', async () => {
    const { r } = await sweep({
      '/': html(`<h1>Tags</h1><input aria-label="Tag" onkeydown="if (event.key === 'Enter') document.querySelector('p').hidden = false">
        <p hidden><button onclick="void 0">Apply tag</button><button onclick="document.querySelector('input').focus()">Edit tag</button></p>`),
    });
    expect(rules(r)).toEqual(['dead-control button "Apply tag" does nothing']);
  });

  it('reports a link that does not lead anywhere, not a link to the same page', async () => {
    const { r } = await sweep({
      '/': html(`<a href="/">Start</a><a href="/two">Second page</a><a href="/two" onclick="event.preventDefault()">More</a>
        <a href="#part">Jump</a><h2 id="part">Part</h2>`),
      '/two': html('<p>Two</p>'),
    });
    expect(rules(r)).toEqual(['dead-control link "More" does nothing']);
  });

  it('knows a double click from a dead control', async () => {
    const { r } = await sweep({
      '/': html(`<button ondblclick="this.append('!')">Rename</button><button onclick="void 0">Broken</button>`),
    });
    expect(entry(r, 'Rename')).toMatchObject({ status: 'exercised', effects: ['reacts to a double click'] });
    expect(rules(r)).toEqual(['dead-control button "Broken" does nothing']);
  });

  it('still reports errors when a tracking call to another origin was stopped', async () => {
    const { r } = await sweep({
      '/': html(
        `<button onclick="fetch('http://tracker.invalid/t', { method: 'POST' }); document.title = 'x'; throw new Error('cart is empty')">Totals</button>`,
      ),
    });
    expect(rules(r).filter((x) => x.startsWith('uncaught-error'))).toEqual(['uncaught-error Error: cart is empty']);
    expect(entry(r, 'Totals')?.status).toBe('failed');
  });

  it('does not call a sign-in page a tested app', async () => {
    const login = html(
      '<form action="/in" method="post"><label>User<input name="u" required></label><label>Password<input type="password" name="p" required></label><button>Continue</button></form>',
    );
    const { r } = await sweep({ '/': login, '/in': { status: 401, body: login } });
    expect(r).toMatchObject({ completeness: 'incomplete' });
    expect(r.verdict).not.toBe('pass');
    expect(r.notes.join()).toMatch(/storageState/);
  });

  it('does not take a sign-in box on a public page for a wall', async () => {
    const box =
      '<form action="/in" method="post"><label>Password <input type="password" name="p" required></label><button>Continue</button></form>';
    const { r } = await sweep({
      '/': html(`${box}<a href="/two">Second page</a>`),
      '/two': html('<p>Two</p>'),
      '/in': { status: 401, body: html('<p>Wrong password</p>') },
    });
    expect(r.completeness).toBe('complete');
    expect(r.notes.join()).toMatch(/storageState/);
    const recovery = await sweep({
      '/': html(`${box}<a href="/forgot">Forgot it?</a>`),
      '/forgot': html('<p>Ask us</p>'),
      '/in': { status: 401, body: '' },
    });
    expect(recovery.r.completeness).toBe('incomplete');
  });

  const page =
    '<a href="/two">Second page</a><button onclick="this.append(\'!\')">Count</button><button onclick="this.append(\'!\')">Zoom</button>';
  const cover = (inner: string) =>
    `<div id="o" style="position:fixed;inset:0;background:#fff"><div role="dialog" aria-label="Welcome">${inner}</div></div>`;

  it('closes a dialog that covers the page and tests both sides of it', async () => {
    const bar = `<div style="position:fixed;bottom:0;left:0;right:0;background:#eee">We use cookies <button aria-label="dismiss cookie message" onclick="this.parentNode.remove()">Me want it</button></div>`;
    const { r } = await sweep({
      '/': html(`${page}${bar}${cover(`<button onclick="this.append('?')">Tour</button><button onclick="o.remove()">Close</button>`)}`),
      '/two': html('<p>Two</p>'),
    });
    expect(rules(r)).toEqual([]);
    for (const n of ['Second page', 'Count', 'Zoom', 'Tour', 'Close']) expect(entry(r, n), n).toMatchObject({ status: 'exercised' });
    expect(entry(r, 'dismiss cookie message')?.status).toBe('exercised');
    expect(entry(r, 'Tour')?.path).toHaveLength(1);
    expect(entry(r, 'Count')?.path.length).toBeGreaterThan(1);
    expect(r.screens).toContain('/two');
  });

  it('waits for a banner that fades, and ignores shades and collapsed panels', async () => {
    const { r } = await sweep({
      '/': html(`${page}<div style="width:0;overflow:hidden"><button style="width:40px" onclick="void 0">Collapsed</button></div>
        <div id="bar" style="position:fixed;bottom:0;left:0;right:0;transition:opacity 1s;background:#eee">We use cookies
        <button onclick="bar.style.opacity = 0; setTimeout(() => bar.remove(), 1000)">Got it</button></div>
        <div id="o"><div style="position:fixed;inset:0;background:#0008" onclick="o.remove()"></div>
        <div role="dialog" aria-label="Welcome" style="position:fixed;inset:20%;background:#fff"><button onclick="o.remove()">Close</button></div></div>`),
      '/two': html('<p>Two</p>'),
    });
    expect(rules(r)).toEqual([]);
    expect(r.entries.map((e) => e.element.name).sort()).toEqual(['Close', 'Count', 'Got it', 'Second page', 'Zoom']);
    expect(entry(r, 'Count')?.path).toHaveLength(3);
  });

  it('says so once when an overlay cannot be closed', async () => {
    const { r } = await sweep({ '/': html(`${page}${cover('<p>Please wait</p>')}`), '/two': html('<p>Two</p>') });
    expect(rules(r).filter((x) => x.startsWith('covered-control'))).toEqual([]);
    expect(entry(r, 'Count')).toMatchObject({ status: 'unreachable', reason: 'covered by "Please wait"' });
    expect(r.completeness).toBe('incomplete');
    expect(r.notes.filter((n) => /could not be closed/.test(n))).toHaveLength(1);
  });

  it('understands downloads, refused pages, framesets and new windows', async () => {
    const { r } = await sweep({
      '/': html(`<a href="/file">Price list</a><a href="/staff">Staff</a><a href="/old">Archive</a>
        <a href="/two" target="_blank">New window</a><a href="/drag_and_drop">Drag and Drop</a>`),
      '/file': { headers: { 'content-disposition': 'attachment; filename="p.txt"' }, type: 'text/plain', body: 'x' },
      '/staff': { status: 401, body: '' },
      '/old':
        '<!doctype html><html lang="en"><head><title>Old</title></head><frameset cols="*"><frame name="f" src="/inner"></frameset></html>',
      '/inner': html('<button onclick="this.append(\'!\')">Inside</button>'),
      '/two': html('<p>Two</p>'),
      '/drag_and_drop': html('<p>Drag</p>'),
    });
    expect(rules(r)).toEqual(['page-refused /staff returned 401']);
    expect(r.notes.join()).toMatch(/\/file is a file download/);
    expect(entry(r, 'Drag and Drop')).toMatchObject({ status: 'exercised' });
    expect(entry(r, 'New window')).toMatchObject({ status: 'exercised' });
    expect(entry(r, 'Inside')).toMatchObject({ status: 'exercised' });
  });

  it('names the missing host when a page depends on a script from elsewhere', async () => {
    const { r } = await sweep({
      '/': html('<p>Editor</p><script src="http://cdn.invalid/editor.js"></script><script>editor.init()</script>'),
    });
    expect(r.findings.map((f) => [f.rule, f.severity])).toEqual([['third-party-script', 'low']]);
    expect(r.findings[0]?.title).toMatch(/cdn\.invalid/);
  });
});
