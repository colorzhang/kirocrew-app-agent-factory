// The pictures the guide draws itself: the title, the pipeline, the set-up, the result and the closing card — pages
// in the control room's own look (web/src/theme/tokens.css), played on the stage like any other scene — and the caption
// layer that is put over the finished picture.
//
// A card takes its words (`t`) and their language from the storyboard; strings may hold markup. Elements with
// `data-at="n"` come in when the director calls `window.step(n)`.

const LOGO = '<svg viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#0f1115"/><rect x="6.5" y="6.5" width="19" height="19" fill="none" stroke="#ff8a4c" stroke-width="2"/><rect x="12" y="12" width="8" height="8" fill="#ff8a4c"/></svg>';

// Chinese headings take the control room's serifs in its own order, Songti first: the Latin among the Chinese is then
// drawn in the same face and weight. English ones are Georgia's.

const BASE = `
:root{--bg:#0f1115;--bg-2:#14171d;--surface:#181c23;--surface-2:#1f242d;--line:#2a303b;--line-2:#3a4250;--ink:#ece8df;--ink-2:#c9c4b8;--muted:#8e897e;--faint:#5d6068;
--accent:#ff8a4c;--accent-2:#4dc4d8;--ok:#69db7c;--warn:#ffa94d;--bad:#ff6b6b;--violet:#b197fc;--blue:#74a9ff;--grid:rgba(236,232,223,.035);
--sans:system-ui,-apple-system,sans-serif;--serif:ui-serif,Georgia,serif;--mono:ui-monospace,"SF Mono",Menlo,monospace}
:root:lang(zh){--serif:ui-serif,"Songti SC","Noto Serif CJK SC","Source Han Serif SC",Georgia,serif}
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:1440px;height:810px;overflow:hidden;background:var(--bg);color:var(--ink);font:16px/1.5 var(--sans);-webkit-font-smoothing:antialiased}
body::before{content:"";position:absolute;inset:0;background-image:linear-gradient(var(--grid) 1px,transparent 1px),linear-gradient(90deg,var(--grid) 1px,transparent 1px);background-size:32px 32px}
body::after{content:"";position:absolute;inset:0;background:radial-gradient(900px 520px at 80% 16%,rgba(255,138,76,.10),transparent 70%),radial-gradient(820px 600px at 6% 104%,rgba(77,196,216,.07),transparent 70%)}
.wrap{position:absolute;inset:0;z-index:1;padding:56px 72px}
.brand{display:flex;align-items:center;gap:14px;font:600 15px var(--sans);letter-spacing:.32em}
.brand svg{width:30px;height:30px}
.brand i{font:400 16px var(--serif);font-style:normal;letter-spacing:0;color:var(--muted);border-left:1px solid var(--line-2);padding-left:14px}
.eyebrow{font:500 14px var(--mono);letter-spacing:.2em;color:var(--accent);text-transform:uppercase}
h1{font:700 72px/1.1 var(--serif);letter-spacing:-.01em}
h2{font:700 44px/1.15 var(--serif);margin-top:12px}
code,em.m{font:600 .84em var(--mono);font-style:normal;color:var(--ok);background:rgba(105,219,124,.1);border:1px solid rgba(105,219,124,.35);border-radius:10px;padding:1px 14px 3px}
[data-at]{opacity:0;transform:translateY(14px);transition:opacity .55s ease,transform .55s cubic-bezier(.2,.7,.2,1)}
[data-at].in{opacity:1;transform:none}
`;

const STEP = `window.step=(n)=>document.querySelectorAll('[data-at]').forEach((e)=>{if(+e.dataset.at<=n)e.classList.add('in')});`;

// the document language as the control room sets it: it picks the glyphs Chinese is drawn with
const htmlLang = (lang) => (lang === 'zh' ? 'zh-CN' : lang);

const page = (lang, css, body, script = '') =>
  `<!doctype html><html lang="${htmlLang(lang)}"><head><meta charset="utf-8"><style>${BASE}${css}</style></head><body>${body}<script>${STEP}${script}</script></body></html>`;

const brand = (t, at) => `<div class="brand" data-at="${at}">${LOGO}<span>AGENT FACTORY</span><i>${t.brand}</i></div>`;

// what an agent is doing — think, edit, build, git, sql — in the dashboard's activity colors
const ACTS = ['--violet', '--accent', '--accent-2', '--ok', '--blue'];
const act = (i) => (i * 7 + 3) % ACTS.length;

/** t: brand, eyebrow, headline, sub, foot, acts (the five activities' names, in the order of ACTS) */
export function titleCard(t, lang) {
  const tiles = Array.from({ length: 16 }, (_, i) => {
    const k = act(i);
    return `<div class="tile${i ? '' : ' lead'}" style="--c:var(${ACTS[k]});--d:${2.2 + ((i * 5) % 7) * 0.25}s;--o:-${((i * 11) % 9) * 0.3}s"><b>${i ? `h${String(i).padStart(2, '0')}` : 'LEAD'}</b><small>${t.acts[k]}</small></div>`;
  }).join('');
  return page(lang, `
.hero{position:absolute;left:72px;top:226px;width:800px}
.hero .eyebrow{margin-bottom:24px}
.sub{margin-top:30px;font:400 22px/1.5 var(--sans);color:var(--ink-2)}
.tiles{position:absolute;right:72px;top:170px;display:grid;grid-template-columns:repeat(4,104px);gap:12px}
.tile{position:relative;height:104px;border:1px solid var(--line-2);border-radius:6px;background:var(--surface);overflow:hidden}
.tile.lead{border-color:var(--ink-2)}
.tile::before{content:"";position:absolute;inset:0;background:var(--c);animation:work var(--d) ease-in-out var(--o) infinite}
.tile b{position:absolute;left:11px;top:9px;font:600 14px var(--mono);color:var(--ink)}
.tile small{position:absolute;left:11px;bottom:9px;font:400 12px var(--sans);color:var(--ink-2)}
@keyframes work{0%,100%{opacity:.07}45%,60%{opacity:.62}}
.foot{position:absolute;left:72px;top:640px;font:500 14px var(--mono);color:var(--muted);letter-spacing:.03em}
.foot b{color:var(--accent);letter-spacing:.2em;margin-right:16px}
`, `<div class="wrap">${brand(t, 0)}
<div class="hero"><div class="eyebrow" data-at="1">${t.eyebrow}</div><h1 data-at="1">${t.headline}</h1><p class="sub" data-at="2">${t.sub}</p></div>
<div class="tiles" data-at="1">${tiles}</div>
<div class="foot" data-at="2">${t.foot}</div></div>`);
}

/** t: eyebrow, headline, stations: [{ name, text, extra? }] (seven, the fifth is the team), belt */
export function howCard(t, lang) {
  const colors = ['--ink-2', '--violet', '--bad', '--accent', '--accent-2', '--blue', '--ok'];
  const dots = Array.from({ length: 16 }, (_, i) => `<i style="--c:var(${ACTS[act(i)]});--d:${1.8 + ((i * 5) % 7) * 0.2}s;--o:-${((i * 11) % 9) * 0.25}s"></i>`).join('');
  const stations = t.stations.map((s, i) => `${i ? `<s data-at="${i + 1}">›</s>` : ''}
<div class="st" data-at="${i + 1}" style="--c:var(${colors[i]})"><u>0${i + 1}</u><b>${s.name}</b><p>${s.text}</p>${s.extra ? `<q>${s.extra}</q>` : ''}${i === 4 ? `<div class="dots">${dots}</div>` : ''}</div>`).join('');
  return page(lang, `
.line{position:absolute;left:72px;right:72px;top:252px;display:flex;align-items:stretch;justify-content:space-between}
.st{width:164px;height:262px;padding:16px 15px;background:var(--surface);border:1px solid var(--line);border-top:3px solid var(--c);border-radius:6px}
.st.in{animation:lit 1.3s ease-out}
@keyframes lit{0%{box-shadow:0 0 0 1px var(--c),0 0 44px -4px var(--c)}100%{box-shadow:0 0 0 0 transparent}}
.st u{display:block;text-decoration:none;font:500 12px var(--mono);color:var(--c);letter-spacing:.1em}
.st b{display:block;margin-top:8px;font:700 25px/1.15 var(--serif)}
.st p{margin-top:12px;font:400 14.5px/1.42 var(--sans);color:var(--ink-2)}
.st q{display:block;margin-top:14px;padding:8px 10px;border-left:2px solid var(--line-2);font:400 13px/1.4 var(--serif);font-style:italic;color:var(--muted);quotes:none}
:lang(zh) .st q{font-style:normal}
.line s{align-self:center;text-decoration:none;font:300 30px var(--sans);color:var(--faint)}
.dots{margin-top:16px;display:grid;grid-template-columns:repeat(8,11px);gap:5px}
.dots i{width:11px;height:11px;border-radius:50%;background:var(--c);animation:work var(--d) ease-in-out var(--o) infinite}
.dots i:first-child{outline:1.5px solid var(--ink);outline-offset:1.5px}
@keyframes work{0%,100%{opacity:.25}50%{opacity:1}}
.belt{position:absolute;left:72px;right:72px;top:556px;height:62px;display:flex;align-items:center;justify-content:center;gap:14px;border:1px dashed var(--line-2);border-radius:31px;font:500 16px var(--sans);color:var(--ink-2);background:rgba(24,28,35,.6)}
.belt b{font:600 13px var(--mono);letter-spacing:.14em;color:var(--accent)}
`, `<div class="wrap"><div class="eyebrow" data-at="0">${t.eyebrow}</div><h2 data-at="0">${t.headline}</h2>
<div class="line">${stations}</div><div class="belt" data-at="8">${t.belt}</div></div>`);
}

/** t: eyebrow, headline, shell, where, crumb, modes: [{ name, tag?, text }] (demo, factory).
 *  The terminal is typed into with window.type(text) (a command) and window.note(text) (a comment line). */
export function installCard(t, lang) {
  const modes = t.modes.map((m, i) => `<div class="mode" data-at="${i + 2}"><u>${m.name}</u>${m.tag ? `<i>${m.tag}</i>` : ''}<p>${m.text}</p></div>`).join('');
  return page(lang, `
.cols{position:absolute;left:72px;right:72px;top:200px;display:flex;gap:28px}
.term{flex:1;height:410px;background:#0a0c0f;border:1px solid var(--line-2);border-radius:10px;box-shadow:0 24px 60px rgba(0,0,0,.45);overflow:hidden}
.bar{height:38px;display:flex;align-items:center;gap:8px;padding:0 14px;background:var(--surface-2);border-bottom:1px solid var(--line)}
.bar i{width:11px;height:11px;border-radius:50%;background:var(--line-2)}
.bar span{margin-left:10px;font:500 12.5px var(--mono);color:var(--muted)}
#tty{padding:24px 26px;font:500 19px/1.55 var(--mono);color:var(--ink);white-space:pre-wrap;word-break:break-all}
#tty div{margin-bottom:8px}
#tty .cmd::before{content:"$ ";color:var(--accent)}
#tty .cmd.live::after{content:"";display:inline-block;width:9px;height:19px;margin-left:2px;vertical-align:-3px;background:var(--ink-2)}
#tty .note{color:var(--muted);font-weight:400;font-size:16.5px;margin-bottom:24px}
.side{width:440px;display:flex;flex-direction:column;gap:14px}
.crumb,.mode{background:var(--surface);border:1px solid var(--line);border-radius:6px;padding:17px 20px}
.crumb small{display:block;font:500 12px var(--mono);letter-spacing:.16em;color:var(--muted);margin-bottom:10px}
.crumb div{font:500 17px var(--sans);color:var(--ink-2);display:flex;align-items:center;gap:9px;flex-wrap:wrap}
.crumb s{text-decoration:none;color:var(--faint)}
.crumb b{color:var(--ink)}
.crumb em{font:600 13px var(--sans);font-style:normal;color:#14110e;background:var(--accent);border-radius:5px;padding:4px 11px}
.mode{border-left:3px solid var(--accent-2)}
.mode+.mode{border-left-color:var(--accent)}
.mode u{text-decoration:none;font:600 21px var(--mono);color:var(--ink)}
.mode i{margin-left:10px;font:500 11.5px var(--mono);font-style:normal;letter-spacing:.1em;text-transform:uppercase;color:var(--accent-2);border:1px solid currentColor;border-radius:999px;padding:2px 9px;vertical-align:2px}
.mode p{margin-top:8px;font:400 16.5px/1.45 var(--sans);color:var(--ink-2)}
`, `<div class="wrap"><div class="eyebrow" data-at="0">${t.eyebrow}</div><h2 data-at="0">${t.headline}</h2>
<div class="cols"><div class="term" data-at="0"><div class="bar"><i></i><i></i><i></i><span>${t.shell}</span></div><div id="tty"></div></div>
<div class="side"><div class="crumb" data-at="1"><small>${t.where}</small><div>${t.crumb}</div></div>${modes}</div></div></div>`, `
const tty=document.getElementById('tty');
window.type=(text,cps=42)=>new Promise((done)=>{
  tty.querySelector('.live')?.classList.remove('live');
  const line=tty.appendChild(document.createElement('div'));line.className='cmd live';
  const t0=performance.now();
  (function tick(){const n=Math.min(text.length,Math.floor((performance.now()-t0)/1000*cps));line.textContent=text.slice(0,n);n<text.length?requestAnimationFrame(tick):done()})();
});
window.note=(text)=>{tty.querySelector('.live')?.classList.remove('live');const line=tty.appendChild(document.createElement('div'));line.className='note';line.textContent=text};`);
}

/** t: eyebrow, headline, shots: [{ src, name }] (three), facts: [[value, label]] */
export function resultCard(t, lang) {
  return page(lang, `
.shots{position:absolute;left:72px;right:72px;top:190px;height:360px}
figure{position:absolute;top:0;width:560px;border:1px solid var(--line-2);border-radius:10px;overflow:hidden;background:#fff;box-shadow:0 26px 70px rgba(0,0,0,.6)}
figure:nth-child(1){left:0}figure:nth-child(2){left:368px;top:20px}figure:nth-child(3){left:736px;top:40px}
figure img{display:block;width:100%}
figcaption{position:absolute;left:10px;bottom:10px;font:600 12.5px var(--mono);letter-spacing:.06em;color:var(--ink);background:rgba(15,17,21,.9);border-radius:5px;padding:5px 10px}
.facts{position:absolute;left:72px;right:72px;top:582px;display:flex;border:1px solid var(--line);border-radius:6px;background:var(--surface)}
.facts div{flex:1;padding:10px 20px 12px;border-left:1px solid var(--line)}
.facts div:first-child{border-left:0}
.facts b{display:block;font:600 27px var(--mono);font-variant-numeric:tabular-nums}
.facts small{font:500 11.5px var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--muted)}
`, `<div class="wrap"><div class="eyebrow" data-at="0">${t.eyebrow}</div><h2 data-at="0">${t.headline}</h2>
<div class="shots">${t.shots.map((s, i) => `<figure data-at="${i + 1}"><img src="${s.src}"><figcaption>${s.name}</figcaption></figure>`).join('')}</div>
<div class="facts" data-at="1">${t.facts.map(([v, l]) => `<div><b>${v}</b><small>${l}</small></div>`).join('')}</div></div>`);
}

/** t: brand, headline, command, docs */
export function endCard(t, lang) {
  return page(lang, `
.hero{position:absolute;left:72px;top:250px}
.cmd{display:inline-block;margin-top:40px;padding:14px 22px;background:#0a0c0f;border:1px solid var(--line-2);border-radius:8px;font:500 20px var(--mono)}
.cmd::before{content:"$ ";color:var(--accent)}
.docs{position:absolute;left:72px;top:640px;font:500 14px var(--mono);color:var(--muted);letter-spacing:.03em}
.docs b{color:var(--accent);letter-spacing:.2em;margin-right:16px}
`, `<div class="wrap">${brand(t, 0)}<div class="hero"><h1 data-at="0">${t.headline}</h1><div class="cmd" data-at="1">${t.command}</div></div>
<div class="docs" data-at="1">${t.docs}</div></div>`);
}

/** The caption layer, 1920x1080 on nothing: window.show({ text, tag, top }) sets what it reads. Chinese has no spaces
 *  to break a line at: there a line breaks after a punctuation mark, never inside a phrase. */
export const captions = (lang) => `<!doctype html><html lang="${htmlLang(lang)}"><head><meta charset="utf-8"><style>
html,body{margin:0;width:1920px;height:1080px;overflow:hidden;background:transparent}
#cap{position:absolute;left:0;right:0;bottom:46px;display:flex;flex-direction:column;align-items:center;gap:12px}
#cap.top{bottom:auto;top:46px;flex-direction:column-reverse}
#tag{padding:8px 16px 7px;border-radius:999px;background:#ff8a4c;color:#14110e;font:700 17px/1 ui-monospace,"SF Mono",Menlo,monospace;letter-spacing:.14em;text-transform:uppercase;box-shadow:0 6px 20px rgba(0,0,0,.5)}
#box{max-width:1500px;padding:13px 30px 16px;border-radius:14px;background:rgba(9,10,13,.9);border:1px solid rgba(236,232,223,.16);box-shadow:0 10px 36px rgba(0,0,0,.55);font:500 37px/1.28 system-ui,-apple-system,sans-serif;color:#f6f3ec;text-align:center;text-wrap:balance;-webkit-font-smoothing:antialiased}
#tag:empty,#box:empty{display:none}
:lang(zh) #box{max-width:1320px}
:lang(zh) #box span{white-space:nowrap}
</style></head><body><div id="cap"><div id="tag"></div><div id="box"></div></div><script>
window.show=({text='',tag='',top=false})=>{
  document.getElementById('box').replaceChildren(...text.split(/(?<=[，。：；！？、])/).filter(Boolean).map((phrase)=>Object.assign(document.createElement('span'),{textContent:phrase})));
  document.getElementById('tag').textContent=tag;document.getElementById('cap').className=top?'top':'';
};
</script></body></html>`;
