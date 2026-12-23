// A small app without known problems. Each entry of FAULTS breaks one thing, so a
// run can be judged from both sides: silent on the clean app, loud on the broken one.
import { createServer } from 'node:http';

const CSS =
  'body{font:16px/1.5 sans-serif;margin:16px;color:#111;background:#fff}a{color:#00419e}button,input,select{font:inherit;color:#111;background:#fff;border:1px solid #555;padding:6px 10px;margin:4px;max-width:100%}:focus-visible{outline:3px solid #00419e}.bar{display:flex;flex-wrap:wrap;gap:8px}';

const page = (title, body) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><link rel="icon" href="data:,"><style>${CSS}</style></head><body><nav aria-label="Main"><a href="/">Pantry</a> <a href="/orders">Ideas</a> <a href="/contact">Contact</a></nav><main>${body}</main></body></html>`;

const HOME = page(
  'Pantry',
  `<h1>Pantry</h1>
<img src="/jar.svg" alt="A jar" width="40" height="40">
<p><label>New item <input id="new"></label></p><ul id="items"></ul>
<div class="bar"><button id="count">Count items</button><button id="load">Load recipes</button></div>
<p id="out" role="status">Ready</p>
<script>
const $ = (id) => document.getElementById(id), say = (t) => { $('out').textContent = t; };
$('new').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || !e.target.value) return;
  const li = document.createElement('li'), b = document.createElement('button');
  li.textContent = e.target.value; b.textContent = 'Mark used'; e.target.value = '';
  b.onclick = () => { li.style.textDecoration = 'line-through'; say('Used'); };
  li.append(b); $('items').append(li);
});
$('count').onclick = () => { say('Items: ' + $('items').children.length); };
$('load').onclick = async () => { const r = await fetch('/api/recipes'); say(r.ok ? (await r.json()).length + ' recipes' : 'Not available'); };
</script>`,
);
const IDEAS = page(
  'Ideas',
  '<h1>Ideas</h1><p><label>Season <select id="s"><option>Spring</option><option>Winter</option></select></label></p><details><summary>Tips</summary><p>Keep it dry.</p></details>',
);
const CONTACT = page(
  'Contact',
  `<h1>Contact</h1><form id="f" novalidate><p><label>Name <input name="name" required></label></p><p><label>Email <input name="email" type="email" required></label></p><button>Save</button></form><p id="out" role="status">Ready</p>
<script>
const f = document.getElementById('f'), out = document.getElementById('out'); let busy = false;
f.onsubmit = async (e) => {
  e.preventDefault(); if (busy) return; busy = true;
  const r = await fetch('/api/contact', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(f))) });
  const a = await r.json(); out.textContent = r.ok ? 'Thanks, ' + a.name : 'Please check the form';
};
</script>`,
);

const swap = (path, from, to) => (pages) => {
  if (!pages[path].includes(from)) throw new Error(`Fault does not fit the page any more: ${from}`);
  pages[path] = pages[path].replace(from, () => to);
};

/** name, expected rule, change to the pages or the server */
export const FAULTS = [
  ['dead button', 'dead-control', swap('/', "$('count').onclick = ", "$('count').title = '';const unused = ")],
  ['exception on click', 'uncaught-error', swap('/', "say('Items: ' + ", "say(missing.value + 'Items: ' + ")],
  ['server error', 'server-error', (_, api) => Object.assign(api, { recipes: 500 })],
  ['broken image', 'broken-image', swap('/', '/jar.svg', '/jug.svg')],
  ['dead link', 'not-found', swap('/', '<a href="/orders">', '<a href="/ordres">')],
  [
    'button under an invisible layer',
    'covered-control',
    swap(
      '/',
      '<div class="bar">',
      '<div class="bar" style="position:relative"><i style="position:absolute;left:0;top:0;width:140px;height:100%"></i>',
    ),
  ],
  [
    'field without a label',
    'a11y/label',
    swap('/contact', '<label>Name <input name="name" required></label>', 'Name <input name="name" required>'),
  ],
  ['page without a title', 'missing-title', swap('/orders', '<title>Ideas</title>', '<title></title>')],
  ['raw value in the text', 'leaked-placeholder', swap('/orders', 'Keep it dry.', 'Keep it {{ state }}.</p></details><p>Hello {{ user }}')],
  ['too wide for a phone', 'horizontal-overflow', swap('/orders', '<h1>', '<div style="width:700px">Wide</div><h1>')],
  [
    'field that forgets',
    'input-ignored',
    swap('/', "$('count').onclick", "$('new').onblur = (e) => { e.target.value = ''; }; $('count').onclick"),
  ],
  ['empty form accepted', 'form-required', (_, api) => Object.assign(api, { lax: true })],
  ['input shown as HTML', 'markup-injection', swap('/contact', "out.textContent = r.ok ? 'Thanks, '", "out.innerHTML = r.ok ? 'Thanks, '")],
  ['double submission', 'double-submit', swap('/contact', 'busy = true;', '')],
  ['keyboard focus hidden', 'focus-not-visible', swap('/orders', ':focus-visible{outline:3px solid #00419e}', '*:focus{outline:none}')],
];

export async function startPantry({ fault, port = 0 } = {}) {
  const pages = { '/': HOME, '/orders': IDEAS, '/contact': CONTACT };
  const api = { recipes: 200, lax: false };
  if (fault) {
    const f = FAULTS.find(([name]) => name === fault);
    if (!f) throw new Error(`Unknown fault: ${fault}`);
    f[2](pages, api);
  }
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    const send = (status, type, body) =>
      res
        .writeHead(status, {
          'content-type': type,
          'x-content-type-options': 'nosniff',
          'x-frame-options': 'SAMEORIGIN',
          'content-security-policy': "default-src 'self' 'unsafe-inline' data:",
        })
        .end(body);
    const json = (status, body) => send(status, 'application/json', JSON.stringify(body));
    if (pages[pathname]) return send(200, 'text/html; charset=utf-8', pages[pathname]);
    if (pathname === '/jar.svg')
      return send(
        200,
        'image/svg+xml',
        '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40"/></svg>',
      );
    if (pathname === '/api/recipes') return json(api.recipes, [1, 2]);
    if (pathname === '/api/contact' && req.method === 'POST') {
      let body = '';
      for await (const c of req) body += c;
      const v = JSON.parse(body);
      const ok = api.lax || (v.name?.trim() && /^\S+@\S+\.\S+$/.test(v.email ?? ''));
      return json(ok ? 201 : 422, { name: v.name });
    }
    return send(404, 'text/html; charset=utf-8', page('Not found', '<h1>Not found</h1>'));
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(r);
      }),
  };
}

if (process.argv[1]?.endsWith('pantry.mjs')) {
  const app = await startPantry({ port: Number(process.env.PORT ?? 4700), fault: process.argv[2] });
  console.log(`Pantry is running at ${app.url}`);
}
