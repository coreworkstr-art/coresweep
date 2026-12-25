import { createHash } from 'node:crypto';
import { type Finding, type LedgerEntry, type Report, SEVERITIES, STATUSES, type Status } from '../core/schema.js';
import { elementLabel, esc } from './formats.js';

const CSS = `
:root{--ink:#14213d;--mute:#5b667a;--line:#d9dee7;--paper:#fff;--ground:#f3f5f9;--verified:#0a6e69;--exercised:#5fb8ae;--failed:#c8284f;--blocked:#e09b2d;--unreachable:#7d889b;--skipped:#c3cad6;--pending:#14213d;--accent:#2348c5;color-scheme:light dark}
@media(prefers-color-scheme:dark){:root{--ink:#e8ecf4;--mute:#9aa6ba;--line:#2b3750;--paper:#141d31;--ground:#0c1322;--verified:#2bb5aa;--exercised:#2f7d77;--failed:#f0557b;--blocked:#e6a740;--unreachable:#8c98ad;--skipped:#46526a;--pending:#fff;--accent:#8fa8ff}}
*{box-sizing:border-box}
body{margin:0;background:var(--ground);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1120px;margin:0 auto;padding:32px 20px 64px}
h1{font-size:30px;line-height:1.15;margin:0;letter-spacing:-.02em;text-wrap:balance}
h2{font-size:18px;margin:40px 0 12px}
.meta{color:var(--mute);margin:8px 0 0;overflow-wrap:anywhere}
.strip{display:flex;flex-wrap:wrap;gap:3px;margin:28px 0 14px}
.strip a{width:14px;height:22px;border-radius:2px;background:var(--c)}
.strip a:hover{outline:2px solid var(--ink);outline-offset:1px}
:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.s-verified{--c:var(--verified)}.s-exercised{--c:var(--exercised)}.s-failed{--c:var(--failed)}.s-blocked{--c:var(--blocked)}.s-unreachable{--c:var(--unreachable)}.s-skipped{--c:var(--skipped)}.s-pending{--c:var(--pending)}
.keys{display:flex;flex-wrap:wrap;gap:8px}
.keys button{display:flex;align-items:center;gap:8px;font:inherit;color:inherit;background:var(--paper);border:1px solid var(--line);border-radius:6px;padding:6px 12px;cursor:pointer}
.keys button::before{content:"";width:10px;height:16px;border-radius:2px;background:var(--c,var(--ink))}
.keys button[aria-pressed=true]{border-color:var(--ink);box-shadow:inset 0 0 0 1px var(--ink)}
.keys b{font-variant-numeric:tabular-nums}
details,.panel{background:var(--paper);border:1px solid var(--line);border-radius:8px}
details{margin:8px 0}
summary{cursor:pointer;padding:12px 16px;display:grid;grid-template-columns:76px 1fr;gap:4px 14px;list-style:none}
summary::-webkit-details-marker{display:none}
summary small{grid-column:2;color:var(--mute);overflow-wrap:anywhere}
.sev{font-weight:650}.sev-critical,.sev-high{color:var(--failed)}.sev-medium{color:var(--blocked)}.sev-low,.sev-info{color:var(--mute)}
@media(prefers-color-scheme:light){.sev-medium{color:#8a5a00}}
.body{padding:0 16px 16px 106px;overflow-wrap:anywhere}.body pre{white-space:pre-wrap;font:13px/1.5 ui-monospace,Consolas,monospace;margin:0 0 12px}
.body img{max-width:100%;border:1px solid var(--line);border-radius:4px}.body ol{margin:0 0 12px;padding-left:20px}
.panel{overflow-x:auto}
table{border-collapse:collapse;width:100%}
th,td{text-align:left;padding:8px 14px;border-top:1px solid var(--line);vertical-align:top}
thead th{border:0;color:var(--mute);font-weight:500}
td:first-child{white-space:nowrap}td:first-child::before{content:"";display:inline-block;width:8px;height:14px;border-radius:2px;background:var(--c);margin-right:8px;vertical-align:-2px}
tr:target td{background:color-mix(in srgb,var(--accent) 14%,transparent)}
td{overflow-wrap:anywhere}td.muted{color:var(--mute)}
a{color:var(--accent)}code{font:13px ui-monospace,Consolas,monospace;overflow-wrap:anywhere}
input[type=search]{font:inherit;color:inherit;background:var(--paper);border:1px solid var(--line);border-radius:6px;padding:8px 12px;width:min(340px,100%);margin:12px 0}
@media(max-width:640px){.body{padding-left:16px}summary{grid-template-columns:1fr}summary small{grid-column:1}}
@media print{.keys,input[type=search]{display:none}details{break-inside:avoid}}
`;

const JS = `
const rows=[...document.querySelectorAll('tr[data-s]')],keys=[...document.querySelectorAll('.keys button')],q=document.querySelector('input[type=search]'),n=document.getElementById('shown');
let on='';
const draw=()=>{let c=0;const t=q.value.toLowerCase();for(const r of rows){const v=(!on||r.dataset.s===on)&&r.textContent.toLowerCase().includes(t);r.hidden=!v;c+=v}n.textContent=c+' of '+rows.length+' controls'};
for(const k of keys)k.onclick=()=>{on=on===k.dataset.s?'':k.dataset.s;for(const x of keys)x.setAttribute('aria-pressed',x.dataset.s===on);draw()};
q.oninput=draw;draw();
`;

const HEADLINE = {
  pass: (r: Report) =>
    r.completeness === 'sampled' ? 'Passed, with look-alike controls sampled' : 'Passed. Every control is accounted for',
  fail: (r: Report) => {
    const n = r.findings.filter((f) => f.severity === 'critical' || f.severity === 'high').length;
    const s = r.scenarios.filter((x) => x.status === 'failed').length;
    const parts = [n ? `${n} serious finding${n === 1 ? '' : 's'}` : '', s ? `${s} failed scenario${s === 1 ? '' : 's'}` : ''].filter(
      Boolean,
    );
    return `Failed${parts.length ? `: ${parts.join(' and ')}` : ''}`;
  },
  incomplete: (r: Report) => {
    const n = (r.counts.skipped ?? 0) + (r.counts.pending ?? 0);
    const parts = [
      ...(n || !r.gaps.length ? [`${n} control${n === 1 ? ' was' : 's were'} not tested`] : []),
      ...(r.gaps.length ? [`${r.gaps.length} screen${r.gaps.length === 1 ? ' or scenario was' : 's or scenarios were'} left out`] : []),
    ];
    return `Incomplete: ${parts.join(' and ')}`;
  },
};

const finding = (r: Report, f: Finding): string => `
<details id="f-${esc(f.id)}"><summary><span class="sev sev-${f.severity}">${f.severity}</span><span>${esc(f.title)}</span><small>${esc([f.rule, f.screen, elementLabel(r, f)].filter(Boolean).join('  ·  '))}${f.occurrences > 1 ? `  ·  seen ${f.occurrences} times` : ''}</small></summary>
<div class="body"><pre>${esc(f.detail)}</pre>${f.steps.length ? `<ol>${f.steps.map((s) => `<li>${esc(s.label)}</li>`).join('')}</ol>` : ''}${f.evidence
  .filter((e) => /^evidence\/[\w.-]+\.png$/.test(e))
  .map((e) => `<img src="${esc(e)}" alt="Screenshot taken when the problem was found" loading="lazy">`)
  .join(
    '',
  )}${f.help && /^https:\/\//.test(f.help) ? `<p><a href="${esc(f.help)}" rel="noreferrer noopener">Background and guidance</a></p>` : ''}</div></details>`;

const row = (e: LedgerEntry): string => `
<tr id="e-${esc(e.element.id)}" data-s="${e.status}" class="s-${e.status}"><td>${e.status}</td><td>${esc(e.element.screen)}</td><td>${esc(e.element.role)}</td><td>${esc(e.element.name || '(no label)')}</td><td class="muted">${esc(e.reason || e.effects.join(', '))}${e.findings.map((f) => ` <a href="#f-${esc(f)}">finding</a>`).join('')}</td></tr>`;

export function toHtml(r: Report): string {
  const hash = createHash('sha256').update(JS).digest('base64');
  const order: Status[] = ['failed', 'blocked', 'unreachable', 'pending', 'skipped', 'exercised', 'verified'];
  const entries = [...r.entries].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
  const findings = [...r.findings].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'">
<title>CoreSweep report: ${esc(r.target)}</title><style>${CSS}</style></head><body><main>
<h1>${esc(HEADLINE[r.verdict](r))}</h1>
<p class="meta">${esc(r.target)} · ${esc([r.platform, r.browser].filter(Boolean).join(', '))} · isolation: ${r.isolation} · ${esc(r.startedAt.replace('T', ' ').slice(0, 16))} UTC · ${Math.round(r.durationMs / 1000)} s</p>
<div class="strip" role="navigation" aria-label="All controls">${r.entries.map((e) => `<a class="s-${e.status}" href="#e-${esc(e.element.id)}" title="${esc(`${e.status}: ${e.element.role} "${e.element.name}" on ${e.element.screen}`)}" aria-label="${esc(`${e.status}: ${e.element.role} ${e.element.name}`)}"></a>`).join('')}</div>
<div class="keys">${STATUSES.filter((s) => r.counts[s])
    .map((s) => `<button type="button" class="s-${s}" data-s="${s}" aria-pressed="false">${s} <b>${r.counts[s]}</b></button>`)
    .join('')}</div>
<h2>Findings</h2>${findings.length ? findings.map((f) => finding(r, f)).join('') : '<p class="meta">No problems were found.</p>'}
${r.scenarios.length ? `<h2>Scenarios</h2><div class="panel"><table><thead><tr><th>Result</th><th>Scenario</th><th>Detail</th></tr></thead><tbody>${r.scenarios.map((s) => `<tr class="s-${s.status === 'passed' ? 'verified' : 'failed'}"><td>${s.status}</td><td>${esc(s.name)}</td><td class="muted">${esc([s.error ?? `${(s.durationMs / 1000).toFixed(1)} s`, ...s.healed.map((h) => `Healed: ${h}`)].join('. '))}</td></tr>`).join('')}</tbody></table></div>` : ''}
${r.gaps.length ? `<h2>Not tested</h2><ul>${r.gaps.map((g) => `<li>${esc(g)}</li>`).join('')}</ul>` : ''}
<h2>Coverage ledger</h2><label>Filter controls <input type="search" autocomplete="off"></label> <span id="shown" class="meta" role="status"></span>
<div class="panel"><table><thead><tr><th>Status</th><th>Screen</th><th>Role</th><th>Label</th><th>Outcome</th></tr></thead><tbody>${entries.map(row).join('')}</tbody></table></div>
${r.blockedRequests.length ? `<h2>Requests stopped by the safety policy</h2><div class="panel"><table><thead><tr><th>Method</th><th>Address</th><th>Reason</th></tr></thead><tbody>${r.blockedRequests.map((b) => `<tr class="s-blocked"><td>${esc(b.method)}</td><td>${esc(b.url)}</td><td class="muted">${esc(b.reason)}</td></tr>`).join('')}</tbody></table></div>` : ''}
${r.notes.length ? `<h2>Notes</h2><ul>${r.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
<p class="meta">CoreSweep ${esc(r.tool.version)} · evidence chain <code>${esc(r.chain)}</code></p>
</main><script>${JS}</script></body></html>
`;
}
