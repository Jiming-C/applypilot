// ApplyPilot review panel. Loaded before content.js in the same isolated world (manifest
// content_scripts). content.js owns all form logic; this file owns everything the user sees.
//
// Isolation. The panel lives in a CLOSED shadow root on a host element with id "applypilot-panel"
// (kept so content.js's inPanel() and the snapshot strip still recognize it). Page CSS can't style
// it, page scripts can't read or click it, and every handler also checks event.isTrusted. Nothing is
// added to a page until ApplyPilot is used there: the host and the page-level mark styles
// (.applypilot-filled, .applypilot-needs, .applypilot-flash) are injected on the first fill, render
// or toast, so a page can't passively detect the extension.
//
// API on globalThis.ApplyPilotPanel (an isolated-world global; page scripts can't see it):
//   render(model, actions)   draw or update the panel (top frame only)
//   toast(message)           short notice, announced to screen readers
//   remove()                 take the panel off the page (the next render brings it back)
//   pageStyles()             inject the field-mark styles in this frame. Idempotent. Also runs on
//                            every { type: 'fill' } runtime message, in every frame.
//   ghost(on)                hide the panel from hit-testing, e.g. around debugger (trusted) clicks
//   alive()                  false once this copy's extension was reloaded or updated (dead runtime)
//   retire()                 take a dead copy off the page for good (a fresh copy calls it on load)
//
// Updates: background.js loads fresh copies of panel.js and content.js into open tabs after an
// extension update. A fresh panel.js takes over from a copy whose alive() is false (older copies
// don't say, so they keep serving), and only one panel host is ever on the page.
//
// model (all optional; unknown fields are ignored):
//   status: 'running'|'done'|'error'   statusText: legacy running text (treated as running)
//   runId          changes on every new fill; resets per-run UI (dismissal, expanded answers, Next, confirm)
//   startedAt      ms epoch, for the elapsed timer while running
//   company, role, doneMs
//   logged         tracker number once logged
//   progress       { done, total, waiting } live counts while running: fields done, fields found,
//                  answers Claude is still writing. Without it the panel shows an indeterminate bar.
//   offline        bool: the local ApplyPilot app can't be reached. Else derived from system errors.
//   noForm         bool: finished and found no form. Else derived: done with no rows and no errors.
//   stale          bool: the page moved to a new step since this fill (offers "Fill this step")
//   submitted      bool: the user clicked the site's Submit on this page (changes the Log question)
//   view: 'log'    post-submit page: show only "Did you submit to {company}?" with Log / Not now
//                  (either name may be missing: the tracker then shows "?", and the panel says so)
//   filled  [{ id, label, value, via: 'rule'|'learned'|'ai', source, ms, local, frame?, replaces? }]
//           replaces: what the box held before ApplyPilot overwrote it (another autofiller's "C",
//           a URL without https://); shown as 'Fixed: was "..."'. Page text: rendered as text only.
//   needs   [{ id, label, why, fix?, source?, local, frame?, done?, hold? }]  fix: value for "Use mine"
//           hold: ApplyPilot leaves this one to the user on purpose (legal agreements, signatures,
//           questions Claude declined): tagged "Yours", never offered a Retry
//   errors  [{ id?, label, value, error, local, frame?, done? }]  label '(ApplyPilot)' or no id is a
//           system error: it becomes a banner, never a row or a count
//   skipped [{ id, label, why }]
//   Rows with local === false came from another frame: reveal, fix and retry can't reach them.
//   One row per field: needs and errors are merged by frame + id (frame falls back to local).
//   done: true marks a row the user already fixed; it stays visible but stops counting.
// actions (all optional; a control only appears when its action exists):
//   rerun()                       start a new fill
//   log() -> Promise<{ ok, num?, duplicate?, error? } | void>   the panel always asks first
//   reveal(id)                    scroll to and focus the field
//   fix(id, value) -> Promise     apply the "Use mine" value
//   retry(id) -> Promise          retry the last planned action for that field
//
// While a fill runs, or a fix or retry is in flight, the panel is click-through, so ApplyPilot's own
// debugger clicks reach the page under it. Keys: Alt+Shift+N goes to the next field that needs you,
// Alt+Shift+M minimizes or restores. In the panel, Up and Down move between rows and Esc minimizes.
// No key ever logs or fills.
(() => {
  const prev = globalThis.ApplyPilotPanel;
  if (prev && !(typeof prev.alive === 'function' && prev.alive() === false)) return;
  try { prev?.retire?.(); } catch {}
  const RT = globalThis.chrome?.runtime; // this copy's runtime: goes dead after an extension reload
  const alive = () => { try { return !!RT?.id; } catch { return false; } };
  let retired = false;
  const HOST_ID = 'applypilot-panel';
  const PAGE_STYLE_ID = 'applypilot-page-style';
  const SIDE_KEY = 'panelSide';
  const SUBMIT_RE = /^(submit|send|apply|next|continue|review|finish|save (and|&) continue)\b|\b(submit|send) (my |your )?application\b/i;
  const OFFLINE_RE = /failed to fetch|unreachable|is it running|econnrefused|could not establish connection|receiving end does not exist|networkerror|load failed/i;

  // ---------- page-level styles: field marks only, injected per frame when ApplyPilot is used ----------
  // Red wins over green (declared later), dashed is a non-color cue, and both step aside while the
  // field has focus so the site's own focus ring shows.
  const PAGE_CSS = `
.applypilot-filled:not(:focus-within){outline:1px solid rgba(22,138,92,.55)!important;outline-offset:1px!important}
.applypilot-needs:not(:focus-within){outline:2px dashed #c4320a!important;outline-offset:2px!important}
.applypilot-flash{animation:applypilot-flash 1.4s cubic-bezier(.16,1,.3,1)!important}
@keyframes applypilot-flash{0%,45%{box-shadow:0 0 0 4px rgba(245,170,0,.85)}100%{box-shadow:0 0 0 4px rgba(245,170,0,0)}}
@media (prefers-reduced-motion:reduce){.applypilot-flash{animation:none!important;box-shadow:0 0 0 4px rgba(245,170,0,.85)!important}}`;
  function sheetFrom(css) { try { const s = new CSSStyleSheet(); s.replaceSync(css); return s; } catch { return null; } }
  function pageStyles() {
    try {
      if (document.getElementById(PAGE_STYLE_ID)) return;
      const st = document.createElement('style'); st.id = PAGE_STYLE_ID; st.textContent = PAGE_CSS;
      (document.head || document.documentElement).appendChild(st);
      const sheet = sheetFrom(PAGE_CSS); // same rules as a constructed sheet, in case a page CSP blocks the inline copy
      if (sheet) document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    } catch {}
  }
  try { chrome.runtime?.onMessage?.addListener((msg) => { if (msg?.type === 'fill') pageStyles(); }); } catch {}

  // ---------- panel styles (inside the shadow root only) ----------
  const PANEL_CSS = `
:host{all:initial}
*,*::before,*::after{box-sizing:border-box}
.ap{
  --bg:oklch(0.995 0.002 255);--bg2:oklch(0.973 0.004 255);--bg3:oklch(0.938 0.006 255);
  --line:oklch(0.905 0.006 255);--line2:oklch(0.83 0.008 255);
  --text:oklch(0.24 0.012 255);--muted:oklch(0.46 0.012 255);--faint:oklch(0.5 0.01 255);
  --ink:oklch(0.27 0.016 255);--on-ink:oklch(0.985 0.003 255);
  --focus:oklch(0.55 0.19 258);--sel:oklch(0.95 0.025 255);
  --red:oklch(0.52 0.19 33);--red-bg:oklch(0.965 0.022 33);
  --violet:oklch(0.5 0.17 295);--violet-bg:oklch(0.965 0.02 295);
  --amber:oklch(0.51 0.11 70);--amber-bg:oklch(0.965 0.035 85);
  --green:oklch(0.5 0.11 155);--green-bg:oklch(0.965 0.025 155);
  --shadow:0 18px 44px -14px oklch(0.25 0.03 255 / .32),0 2px 6px oklch(0.25 0.03 255 / .08);
  color-scheme:light;color:var(--text);
  font:13px/1.45 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
  -webkit-font-smoothing:antialiased;text-align:start;
}
@media (prefers-color-scheme:dark){.ap{
  --bg:oklch(0.225 0.008 255);--bg2:oklch(0.198 0.008 255);--bg3:oklch(0.29 0.01 255);
  --line:oklch(0.33 0.01 255);--line2:oklch(0.42 0.012 255);
  --text:oklch(0.94 0.005 255);--muted:oklch(0.77 0.01 255);--faint:oklch(0.72 0.01 255);
  --ink:oklch(0.93 0.006 255);--on-ink:oklch(0.2 0.01 255);
  --focus:oklch(0.74 0.14 258);--sel:oklch(0.3 0.04 258);
  --red:oklch(0.76 0.14 35);--red-bg:oklch(0.29 0.05 33);
  --violet:oklch(0.79 0.12 295);--violet-bg:oklch(0.29 0.05 295);
  --amber:oklch(0.82 0.11 80);--amber-bg:oklch(0.3 0.045 80);
  --green:oklch(0.79 0.12 155);--green-bg:oklch(0.29 0.045 155);
  --shadow:0 18px 44px -14px oklch(0 0 0 / .6),0 2px 6px oklch(0 0 0 / .3);
  color-scheme:dark;
}}
[hidden]{display:none!important}
button{font:inherit;color:inherit;margin:0}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
svg{display:block;flex:none}

.panel{position:fixed;width:360px;display:flex;flex-direction:column;background:var(--bg);
  border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow);overflow:hidden;
  animation:ap-in .2s cubic-bezier(.25,1,.5,1)}
.panel:focus{outline:none}
@keyframes ap-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}

.head{display:flex;align-items:center;gap:10px;padding:9px 6px 9px 12px;background:var(--bg2);border-bottom:1px solid var(--line)}
.mark{width:24px;height:24px;border-radius:7px;background:var(--ink);color:var(--on-ink);display:grid;place-items:center;flex:none}
.titles{flex:1;min-width:0}
.title{margin:0;font-size:13px;font-weight:650;line-height:1.25;letter-spacing:-.005em}
.job{font-size:12px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.3}
.icon-btn{all:unset;box-sizing:border-box;width:30px;height:30px;display:grid;place-items:center;border-radius:8px;color:var(--muted);cursor:pointer}
.icon-btn:hover{background:var(--bg3);color:var(--text)}
.icon-btn:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}

.summary{padding:12px 14px 11px;border-bottom:1px solid var(--line)}
.headline,.facts{margin:0}
.headline{display:flex;align-items:center;gap:8px;font-size:15px;font-weight:650;line-height:1.3;letter-spacing:-.01em}
.headline.hl-need{color:var(--red)}
.headline.hl-ok{color:var(--green)}
.facts{margin-top:2px;color:var(--muted);font-size:12px;font-variant-numeric:tabular-nums}
.bar{height:3px;border-radius:2px;background:var(--bg3);overflow:hidden;margin-top:10px}
.bar>i{display:block;height:100%;background:var(--ink);transform-origin:left;transform:scaleX(var(--p,0));transition:transform .25s cubic-bezier(.25,1,.5,1)}
.bar.indet>i{width:35%;transform:none;animation:ap-indet 1.3s cubic-bezier(.65,0,.35,1) infinite}
@keyframes ap-indet{from{transform:translateX(-100%)}to{transform:translateX(290%)}}

.banner{margin:10px 12px 2px;padding:10px 12px;border-radius:10px;background:var(--red-bg);display:grid;gap:8px;justify-items:start}
.banner.info{background:var(--sel)}
.banner p{margin:0}
.banner .b-title{font-weight:650;color:var(--red)}
.banner.info .b-title{color:var(--text)}
.banner .b-detail{color:var(--muted);font-size:12px;overflow-wrap:anywhere}

.body{flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain;padding:4px 0 10px}
.sec{padding:10px 8px 2px}
.sec-h{display:flex;align-items:center;gap:8px;margin:0 6px 4px;min-height:26px}
.sec-t{display:flex;align-items:center;gap:8px;margin:0;font-size:12px;font-weight:650;line-height:1.3}
.sec-h .dot{width:8px;height:8px;border-radius:50%;background:currentColor;flex:none}
.sec-h .count{color:var(--muted);font-weight:500;font-variant-numeric:tabular-nums}
.sec-h .grow{flex:1}
.s-need .sec-h{color:var(--red)} .s-ai .sec-h{color:var(--violet)} .s-learned .sec-h{color:var(--amber)} .s-profile .sec-h{color:var(--green)}
.list{list-style:none;margin:0;padding:0}
.row{border-radius:8px}
.row+.row{margin-top:1px}
.row[aria-current="true"]{background:var(--sel)}
.main{all:unset;box-sizing:border-box;display:block;width:100%;padding:6px;border-radius:8px;cursor:pointer}
.main:hover{background:var(--bg2)}
.row[aria-current="true"] .main:hover{background:transparent}
.main:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}
.main.static{cursor:default}
.main.static:hover{background:transparent}
.kv{display:grid;grid-template-columns:minmax(0,44%) minmax(0,1fr);gap:10px;align-items:baseline}
.kv .k{color:var(--muted);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kv .v{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.need{display:grid;grid-template-columns:16px minmax(0,1fr);gap:8px;align-items:start}
.need>svg{margin-top:2px;color:var(--red)}
.need.done>svg{color:var(--green)}
.need .l{font-weight:550;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.need.done .l{color:var(--muted);font-weight:500}
.need .why{margin-top:1px;color:var(--red);font-size:12px;overflow-wrap:anywhere}
.need.done .why{color:var(--muted)}
.need .detail{margin-top:1px;color:var(--muted);font-size:12px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.acts{display:flex;flex-wrap:wrap;gap:6px;padding:0 6px 7px 30px}
.acts.wide{padding-left:6px}
.ans .l{color:var(--muted);font-size:12px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.ans .t{margin-top:3px;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.5}
.ans .t.clamp{display:-webkit-box;-webkit-line-clamp:5;-webkit-box-orient:vertical;overflow:hidden}
.src .tag{margin:0 6px 0 0}
.src{margin-top:1px;color:var(--muted);font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tag{display:inline-block;margin-inline-start:6px;padding:0 6px;border-radius:999px;background:var(--amber-bg);color:var(--amber);font-size:11px;font-weight:600;line-height:18px;vertical-align:1px}
.tag.frame,.tag.own{background:var(--bg3);color:var(--muted)}
details.skipped{margin:8px 14px 0;color:var(--muted);font-size:12px}
details.skipped summary{cursor:pointer;width:max-content;border-radius:6px;padding:2px 0}
details.skipped ul{margin:6px 0 0;padding:0;list-style:none;display:grid;gap:3px}

.empty{padding:12px 14px 10px}
.empty p{margin:0;color:var(--muted);max-width:38ch}
.skel{display:grid;gap:12px;padding:16px 14px}
.skel i{display:block;height:9px;border-radius:5px;background:linear-gradient(90deg,var(--bg3) 0%,var(--bg2) 50%,var(--bg3) 100%);background-size:200% 100%;animation:ap-shimmer 1.4s linear infinite}
.skel i:nth-child(2n){width:72%} .skel i:nth-child(3n){width:54%}
@keyframes ap-shimmer{from{background-position:100% 0}to{background-position:-100% 0}}

.foot{padding:10px 12px 11px;border-top:1px solid var(--line);background:var(--bg2);display:grid;gap:7px}
.btns{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.q{flex:1 1 100%;margin:0;font-weight:550}
.hint{color:var(--faint);font-size:11.5px;margin:0}
.btn{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:30px;padding:0 12px;
  border-radius:8px;border:1px solid var(--line2);background:var(--bg);color:var(--text);font-size:12.5px;font-weight:550;cursor:pointer;white-space:nowrap;
  transition:background-color .15s,border-color .15s}
.btn:hover{background:var(--bg3)}
.btn:active{background:var(--line)}
.btn:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.btn.primary{background:var(--ink);border-color:var(--ink);color:var(--on-ink)}
.btn.primary:hover{background:color-mix(in oklch,var(--ink) 86%,var(--bg))}
.btn.sm{min-height:26px;padding:0 9px;font-size:12px}
.btn.ghost{border-color:transparent;background:transparent;color:var(--muted)}
.btn.ghost:hover{background:var(--bg3);color:var(--text)}
.btn[aria-disabled="true"],.btn:disabled{opacity:.5;cursor:default}
.done-chip{display:inline-flex;align-items:center;gap:6px;min-height:30px;padding:0 10px;border-radius:8px;background:var(--green-bg);color:var(--green);font-weight:600;font-size:12.5px}
.err{color:var(--red);font-size:12px;margin:0;flex:1 1 100%}

.pill-wrap{position:fixed;display:flex;align-items:center;gap:2px;padding:3px;background:var(--bg);border:1px solid var(--line);border-radius:999px;box-shadow:var(--shadow);animation:ap-in .2s cubic-bezier(.25,1,.5,1)}
.pill{all:unset;box-sizing:border-box;display:flex;align-items:center;gap:8px;min-height:30px;padding:0 12px 0 3px;border-radius:999px;cursor:pointer;font-size:12.5px;font-weight:600;white-space:nowrap}
.pill:hover{background:var(--bg2)}
.pill:focus-visible{outline:2px solid var(--focus);outline-offset:1px}
.pill .mark{width:24px;height:24px;border-radius:50%}
.pill .n{color:var(--red)}
.pill-x{width:26px;height:26px;border-radius:50%}

.ap[data-busy] .panel,.ap[data-busy] .pill-wrap{pointer-events:none}
.ap[data-busy] .btn,.ap[data-busy] .icon-btn,.ap[data-busy] .pill-x{opacity:.45}

.toasts{position:fixed;top:16px;left:50%;transform:translateX(-50%);display:grid;gap:8px;justify-items:center;pointer-events:none;width:max-content;max-width:calc(100vw - 32px)}
.toast{background:var(--ink);color:var(--on-ink);padding:8px 14px;border-radius:10px;box-shadow:var(--shadow);font-size:13px;font-weight:500;animation:ap-in .2s cubic-bezier(.25,1,.5,1)}
@media (prefers-reduced-motion:reduce){.ap *,.ap *::before{animation:none!important;transition:none!important}.bar.indet>i{width:100%;opacity:.35}}
`;

  // ---------- tiny DOM helpers (no innerHTML: pages with Trusted Types would reject it) ----------
  function h(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith('on')) n.addEventListener(k.slice(2), (e) => { if (e.isTrusted) v(e); }); // page scripts can't press our controls
      else if (k === 'class') n.className = v;
      else if (k === 'style') n.style.cssText = v; // CSSOM, not a style attribute: strict page CSPs allow it
      else n.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of kids.flat(Infinity)) if (c != null && c !== false && c !== '') n.append(c.nodeType ? c : document.createTextNode(String(c)));
    return n;
  }
  const SVGNS = 'http://www.w3.org/2000/svg';
  const ICONS = {
    plane: ['M4 11.5 20 4l-7.5 16-2.2-6.3L4 11.5Z', 'M10.3 13.7 14 10'],
    swap: ['M7 7.5h11', 'M15 4.5l3 3-3 3', 'M17 16.5H6', 'M9 13.5l-3 3 3 3'],
    min: ['M6 12h12'],
    x: ['M7 7l10 10', 'M17 7 7 17'],
    down: ['M12 5v14', 'M6.5 13.5 12 19l5.5-5.5'],
    check: ['M5 12.5l4.5 4.5L19 7.5'],
    alert: ['M12 3.5 21 19.5H3L12 3.5Z', 'M12 10v4', 'M12 16.8v.2'],
    open: ['M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z'],
    retry: ['M19 12a7 7 0 1 1-2.05-4.95', 'M19 4.5V9h-4.5'],
    copy: ['M9 9h10v10H9z', 'M5 15V5h10'],
  };
  function icon(name, size = 16) {
    const s = document.createElementNS(SVGNS, 'svg');
    for (const [k, v] of Object.entries({ width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.9, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' })) s.setAttribute(k, v);
    for (const d of ICONS[name]) { const p = document.createElementNS(SVGNS, 'path'); p.setAttribute('d', d); s.append(p); }
    return s;
  }
  const arr = (x) => (Array.isArray(x) ? x : []);
  const put = (el, ...kids) => el.replaceChildren(...kids.flat().filter((k) => k != null && k !== false && k !== '')); // replaceChildren(null) would print "null"
  const cap = (s) => { s = String(s ?? '').trim(); return s ? s[0].toUpperCase() + s.slice(1) : ''; };
  const short = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
  const secs = (ms) => `${(ms / 1000).toFixed(1)}s`;

  // ---------- state ----------
  let host = null, root = null, ui = null, model = null, actions = {};
  const st = {
    side: 'right', min: false, dismissed: false, runId: undefined, lastStatus: null, runSeen: 0,
    expanded: new Set(), current: null, confirm: false, logging: false, logged: null, logError: '',
    pending: 0, rowBusy: new Set(), copied: null, said: '', focusKey: null, place: null, prefs: null,
  };
  let rows = { need: [], open: [], ai: [], learned: [], profile: [], skipped: [], sys: [] };

  function loadPrefs() {
    if (st.prefs) return st.prefs;
    st.prefs = (async () => {
      try { const v = (await chrome.storage.local.get(SIDE_KEY))?.[SIDE_KEY]; if (v === 'left' || v === 'right') { st.side = v; if (ui) { paintHead(); place(); } } } catch {}
    })();
    return st.prefs;
  }
  function saveSide() { try { chrome.storage.local.set({ [SIDE_KEY]: st.side })?.catch?.(() => {}); } catch {} }

  // ---------- mount ----------
  function build() {
    host = document.createElement('div');
    host.id = HOST_ID;
    root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style'); style.textContent = PANEL_CSS;
    root.append(style);
    const sheet = sheetFrom(PANEL_CSS);
    if (sheet) try { root.adoptedStyleSheets = [sheet]; } catch {}
    ui = {};
    ui.ap = h('div', { class: 'ap' });
    ui.title = h('h2', { class: 'title', id: 'ap-title' }, 'ApplyPilot');
    ui.job = h('div', { class: 'job' });
    ui.dock = h('button', { class: 'icon-btn', type: 'button', onclick: () => toggleSide() }, icon('swap'));
    ui.minBtn = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Minimize', title: 'Minimize (Alt+Shift+M)', 'aria-keyshortcuts': 'Alt+Shift+M', onclick: () => setMin(true, true) }, icon('min'));
    ui.head = h('header', { class: 'head' }, h('span', { class: 'mark', 'aria-hidden': 'true' }, icon('plane', 14)), h('div', { class: 'titles' }, ui.title, ui.job), ui.dock, ui.minBtn);
    ui.summary = h('div', { class: 'summary' });
    ui.banner = h('div', {});
    ui.body = h('div', { class: 'body' });
    ui.foot = h('footer', { class: 'foot' });
    ui.panel = h('section', { class: 'panel', role: 'region', 'aria-labelledby': 'ap-title', tabindex: '-1', hidden: true }, ui.head, ui.summary, ui.banner, ui.body, ui.foot);
    ui.pillMain = h('button', { class: 'pill', type: 'button', 'aria-expanded': 'false', title: 'Open ApplyPilot (Alt+Shift+M)', 'aria-keyshortcuts': 'Alt+Shift+M', onclick: () => setMin(false, true) });
    ui.pillX = h('button', { class: 'icon-btn pill-x', type: 'button', 'aria-label': 'Hide ApplyPilot. Alt+Shift+M brings it back', title: 'Hide (Alt+Shift+M brings it back)', onclick: () => dismiss() }, icon('x', 14));
    ui.pill = h('div', { class: 'pill-wrap', hidden: true }, ui.pillMain, ui.pillX);
    ui.sr = h('div', { class: 'sr', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
    ui.toasts = h('div', { class: 'toasts', 'aria-live': 'polite', role: 'log' });
    ui.ap.append(ui.panel, ui.pill, ui.sr, ui.toasts);
    ui.ap.addEventListener('keydown', onPanelKey);
    root.append(ui.ap);
  }
  function mount() {
    if (!host) build();
    if (!host.isConnected) {
      // One panel per page: a host left by a dead copy (an update loaded this one) goes.
      for (const old of document.querySelectorAll(`#${HOST_ID}`)) if (old !== host) old.remove();
      // Inline !important beats any page rule aimed at the host. Zero-size host, fixed children.
      const s = host.style;
      s.setProperty('all', 'initial', 'important');
      for (const [k, v] of Object.entries({ position: 'fixed', top: '0', left: '0', width: '0', height: '0', overflow: 'visible', display: 'block', 'z-index': '2147483647', visibility: 'visible', opacity: '1', transform: 'none', 'pointer-events': 'auto' })) s.setProperty(k, v, 'important');
      document.documentElement.appendChild(host);
      listen();
      loadPrefs();
    }
  }
  let listening = false;
  function listen() {
    if (listening) return; listening = true;
    addEventListener('keydown', onGlobalKey, true);
    addEventListener('resize', () => schedulePlace(), { passive: true });
    addEventListener('scroll', () => schedulePlace(120), { passive: true, capture: true });
    document.addEventListener('focusin', (e) => { if (e.isTrusted && host?.isConnected && e.target !== host && overlapsPanel(e.target)) schedulePlace(); }, true);
  }

  // ---------- derive rows from the model ----------
  function derive(m) {
    const isSys = (e) => e.label === '(ApplyPilot)' || e.id == null;
    // One row per field. Every frame numbers its fields f1, f2, ... on its own, so a row from another
    // frame that carries no frame key also keys on its label (errored + empty rows of one field share both).
    const keyOf = (r) => `${r.frame ?? (r.local === false ? `~${r.label ?? ''}` : '')}|${r.id ?? r.label}`;
    const order = (a, b) => (a.local === false) - (b.local === false) || (Number(String(a.id).replace(/\D/g, '')) || 1e9) - (Number(String(b.id).replace(/\D/g, '')) || 1e9);
    const byKey = new Map();
    for (const n of arr(m.needs)) { const k = keyOf(n); byKey.set(k, { ...byKey.get(k), ...n, key: k, kind: byKey.get(k)?.kind || 'need' }); }
    for (const e of arr(m.errors)) {
      if (isSys(e)) continue;
      const k = keyOf(e), prev = byKey.get(k);
      byKey.set(k, { ...prev, ...e, key: k, kind: 'error', why: prev?.why, fix: e.fix ?? prev?.fix, done: e.done ?? prev?.done });
    }
    const need = [...byKey.values()].sort((a, b) => !!a.done - !!b.done || order(a, b));
    const filled = new Map();
    for (const f of arr(m.filled)) filled.set(keyOf(f), { ...f, key: keyOf(f) });
    const fl = [...filled.values()].filter((f) => !byKey.has(f.key) || byKey.get(f.key).done).sort(order);
    rows = {
      need, open: need.filter((r) => !r.done),
      ai: fl.filter((f) => f.via === 'ai'), learned: fl.filter((f) => f.via === 'learned'),
      profile: fl.filter((f) => f.via !== 'ai' && f.via !== 'learned'),
      skipped: arr(m.skipped), sys: arr(m.errors).filter(isSys), filledCount: fl.length,
    };
    const sysMsg = rows.sys.map((e) => String(e.error || '')).find(Boolean) || '';
    const running = m.status === 'running' || (!!m.statusText && m.status !== 'done' && m.status !== 'error');
    const invalidated = /context invalidated/i.test(sysMsg);
    const offline = m.offline ?? (!!rows.sys.length && !invalidated && OFFLINE_RE.test(sysMsg));
    const anyRows = need.length || fl.length;
    const noForm = !running && (m.noForm ?? (!rows.sys.length && !anyRows && !rows.skipped.length));
    return { running, offline, invalidated, sysMsg, noForm, anyRows, busy: running || st.pending > 0 };
  }

  // ---------- paint ----------
  function paint() {
    if (!ui || !model) return;
    const d = derive(model); st.running = d.running;
    const focused = root.activeElement, focusKey = st.focusKey || focused?.dataset?.k || null;
    const scrollTop = st.runChanged ? 0 : ui.body.scrollTop; st.runChanged = false;
    st.focusKey = null;
    if (d.busy) ui.ap.setAttribute('data-busy', ''); else ui.ap.removeAttribute('data-busy');
    paintHead();
    if (model.view === 'log') paintLogPrompt(); else { paintSummary(d); paintBanner(d); paintBody(d); paintFoot(d); }
    paintPill(d);
    ui.panel.hidden = st.min; ui.pill.hidden = !st.min;
    ui.body.scrollTop = scrollTop;
    if (focusKey) {
      const n = root.querySelector(`[data-k="${CSS.escape(focusKey)}"]`);
      if (n && n !== root.activeElement) n.focus({ preventScroll: true });
    }
    announce(d);
    tick(d.running);
    place();
  }
  function paintHead() {
    if (!ui) return;
    const job = [model?.company, model?.role].filter(Boolean).join(' · ');
    ui.job.textContent = job; ui.job.hidden = !job; ui.job.title = job;
    const to = st.side === 'right' ? 'left' : 'right';
    ui.dock.setAttribute('aria-label', `Move panel to the ${to}`); ui.dock.title = `Move to the ${to}`;
  }
  function paintSummary(d) {
    const m = model, need = rows.open.length, n = rows.filledCount;
    let line, cls = '', facts = '', bar = null;
    if (d.running) {
      const p = m.progress || {};
      line = p.total ? `Filling ${Math.min(p.done || 0, p.total)} of ${p.total}` : 'Filling this form';
      ui.elapsed = h('span', {}, secs(Date.now() - startOf(m)));
      facts = [ui.elapsed, p.waiting ? ` · Claude is writing ${p.waiting} ${p.waiting === 1 ? 'answer' : 'answers'}` : n ? ` · ${n} filled so far` : ''];
      const pct = p.total ? Math.max(0.04, Math.min(1, (p.done || 0) / p.total)) : null;
      bar = h('div', { class: pct == null ? 'bar indet' : 'bar', role: 'progressbar', 'aria-label': 'Fill progress', 'aria-valuemin': '0', 'aria-valuemax': p.total || null, 'aria-valuenow': p.total ? p.done || 0 : null }, h('i', { style: pct == null ? null : `--p:${pct}` }));
    } else if (d.offline && !d.anyRows) { line = "ApplyPilot isn't running"; cls = 'hl-need'; facts = 'Run npm start in the ApplyPilot folder on this computer, then try again.'; }
    else if (d.invalidated && !d.anyRows) { line = 'ApplyPilot was updated'; cls = 'hl-need'; facts = 'Reload this page to use the new version.'; }
    else if (rows.sys.length && !d.anyRows) { line = 'The fill stopped'; cls = 'hl-need'; facts = short(d.sysMsg, 160); }
    else if (d.noForm) line = 'No form on this page';
    else if (!n && !need) { line = 'Nothing to fill'; facts = `${rows.skipped.length} skipped`; }
    else if (need) { line = `${need} ${need === 1 ? 'needs' : 'need'} you`; cls = 'hl-need'; facts = `${n} filled${m.doneMs ? ` · ${secs(m.doneMs)}` : ''}`; }
    else { line = 'Ready for your review'; cls = 'hl-ok'; facts = `${n} filled${m.doneMs ? ` · ${secs(m.doneMs)}` : ''}`; }
    put(ui.summary, 
      h('p', { class: `headline ${cls}` }, cls === 'hl-ok' ? icon('check') : null, line),
      facts ? h('p', { class: 'facts' }, facts) : null, bar);
  }
  function startOf(m) { return m.startedAt || (typeof m.runId === 'number' && m.runId > 1e12 ? m.runId : st.runSeen || Date.now()); }
  let timer = 0;
  function tick(on) {
    if (on && !timer) timer = setInterval(() => { if (ui?.elapsed?.isConnected && model) ui.elapsed.textContent = secs(Date.now() - startOf(model)); else if (!model || model.status !== 'running') tick(false); }, 200);
    if (!on && timer) { clearInterval(timer); timer = 0; }
  }
  function paintBanner(d) {
    const b = [];
    // System problems with no rows are the headline itself; with rows they become a banner above the rows.
    if (d.anyRows && d.offline) b.push(banner('Lost the connection to ApplyPilot.', 'Some answers are missing. Start the app, then fill again.'));
    else if (d.anyRows && d.invalidated) b.push(banner('ApplyPilot was updated.', 'Reload this page to use the new version.'));
    else if (d.anyRows && rows.sys.length) b.push(banner("Some answers didn't load.", short(d.sysMsg, 160)));
    if (model.stale && !d.running) b.push(banner('New step on this page.', 'Fill it with your answers.', actions.rerun && ['Fill this step', 'b-step', () => act('rerun')], 'info'));
    const sig = b.map((x) => x.textContent).join('|');
    if (sig !== st.bannerSig) { st.bannerSig = sig; put(ui.banner, ...b); }
  }
  function banner(title, detail, btn, tone = '') {
    return h('div', { class: `banner ${tone}`, role: tone ? null : 'alert' }, h('p', { class: 'b-title' }, title), detail ? h('p', { class: 'b-detail' }, detail) : null,
      btn ? h('button', { class: 'btn sm', type: 'button', 'data-k': btn[1], onclick: btn[2] }, btn[0]) : null);
  }

  function paintBody(d) {
    const kids = [];
    if (d.running && !d.anyRows) kids.push(h('div', { class: 'skel', 'aria-hidden': 'true' }, h('i'), h('i'), h('i'), h('i'), h('i')));
    else if (d.noForm) {
      kids.push(h('div', { class: 'empty' }, h('p', {}, 'Open the application form first. If the page has an Apply button, click it, then try again.')));
    }
    if (rows.need.length) {
      const nextBtn = rows.open.some((r) => r.local !== false) && actions.reveal
        ? h('button', { class: 'btn sm ghost', type: 'button', 'data-k': 'next', title: 'Next field that needs you (Alt+Shift+N)', 'aria-keyshortcuts': 'Alt+Shift+N', onclick: () => next() }, icon('down', 14), 'Next')
        : null;
      kids.push(section('s-need', 'Needs you', rows.open.length, rows.need.map(needRow), nextBtn));
    }
    if (rows.ai.length) kids.push(section('s-ai', 'Written by Claude', rows.ai.length, rows.ai.map(aiRow)));
    if (rows.learned.length) kids.push(section('s-learned', 'Learned from past forms', rows.learned.length, rows.learned.map(kvRow)));
    if (rows.profile.length) kids.push(section('s-profile', 'From your profile', rows.profile.length, rows.profile.map(kvRow)));
    if (rows.skipped.length && !d.running) {
      const det = h('details', { class: 'skipped' }, h('summary', {}, `Skipped ${rows.skipped.length}`),
        h('ul', {}, rows.skipped.map((s) => h('li', { title: s.why || '' }, short(s.label || 'Unlabeled field', 60), s.why ? `: ${short(s.why, 70)}` : ''))));
      if (st.skippedOpen) det.open = true;
      det.addEventListener('toggle', () => { st.skippedOpen = det.open; });
      kids.push(det);
    }
    put(ui.body, ...kids);
    ui.body.hidden = !kids.length;
  }
  function section(cls, title, count, items, extra) {
    const id = `h-${cls}`;
    return h('section', { class: `sec ${cls}`, 'aria-labelledby': id },
      h('div', { class: 'sec-h' }, h('h3', { class: 'sec-t', id }, h('span', { class: 'dot', 'aria-hidden': 'true' }), title, h('span', { class: 'count' }, String(count))), h('span', { class: 'grow' }), extra),
      h('ul', { class: 'list' }, items));
  }
  const canReveal = (r) => r.local !== false && !!actions.reveal && r.id != null;
  function mainBtn(r, kids, label) {
    if (!canReveal(r)) return h('div', { class: 'main static', title: r.local === false ? 'This field is in an embedded frame. Scroll to it on the page.' : null }, kids);
    return h('button', { class: 'main', type: 'button', 'data-k': `r:${r.key}`, 'data-nav': '', 'aria-label': label, title: r.source ? `From ${r.source}` : null, onclick: () => go(r) }, kids);
  }
  function needRow(r) {
    const err = r.kind === 'error';
    const why = r.done ? 'Fixed' : err ? (r.value ? `Couldn't set "${short(r.value, 40)}". Pick it yourself.` : "Couldn't fill this. Do it yourself.") : cap(r.why) || 'Needs your answer.';
    const busy = st.rowBusy.has(r.key);
    const frameTag = r.local === false ? h('span', { class: 'tag frame' }, 'In a frame') : null;
    // hold: left to the user on purpose (a legal agreement, a signature, a question Claude declined).
    // It is theirs to answer: no Retry, which would only replay what ApplyPilot chose not to do.
    const ownTag = r.hold && !r.done ? h('span', { class: 'tag own', title: 'ApplyPilot leaves this one to you on purpose' }, 'Yours') : null;
    const body = h('div', { class: `need${r.done ? ' done' : ''}` },
      icon(r.done ? 'check' : err ? 'alert' : 'open'),
      h('div', {}, h('div', { class: 'l', title: r.label || '' }, r.label || 'Unlabeled field', ownTag, frameTag), h('div', { class: 'why' }, why),
        err && !r.done && r.error && !(r.value && String(r.error).includes(String(r.value))) ? h('div', { class: 'detail', title: r.error }, cap(r.error)) : null));
    const acts = [];
    if (!r.done && r.local !== false) {
      if (r.fix != null && actions.fix) acts.push(h('button', { class: 'btn sm primary', type: 'button', 'data-k': `fix:${r.key}`, 'aria-label': `Use mine: ${short(r.fix, 60)}`, title: `Set it to "${short(r.fix, 80)}"`, 'aria-disabled': busy ? 'true' : null, onclick: () => !busy && rowAct(r, () => actions.fix(r.id, r.fix)) }, busy ? 'Working…' : 'Use mine'));
      if (err && !r.hold && actions.retry) acts.push(h('button', { class: 'btn sm', type: 'button', 'data-k': `retry:${r.key}`, 'aria-label': `Retry ${short(r.label, 60)}`, 'aria-disabled': busy ? 'true' : null, onclick: () => !busy && rowAct(r, () => actions.retry(r.id)) }, icon('retry', 13), busy && r.fix == null ? 'Retrying…' : 'Retry'));
    }
    return h('li', { class: 'row', 'aria-current': st.current === r.key ? 'true' : null, 'data-row': r.key },
      mainBtn(r, body, `${r.label || 'Unlabeled field'}. ${ownTag ? 'Yours to answer. ' : ''}${why}. Show on page`), acts.length ? h('div', { class: 'acts' }, acts) : null);
  }
  function kvRow(r) {
    const other = r.via === 'learned' && /any site|other site|another site/i.test(r.source || '');
    const kids = [h('div', { class: 'kv' }, h('span', { class: 'k', title: r.label || '' }, r.label || 'Unlabeled field'), h('span', { class: 'v', title: String(r.value ?? '') }, String(r.value ?? '')))];
    const host = /^learned \((.+)\)$/i.exec(r.source || '')?.[1];
    if (r.via === 'learned') kids.push(h('div', { class: 'src' }, other ? [h('span', { class: 'tag' }, 'Other site'), 'Check it fits this form.'] : host ? `From ${host}` : cap(r.source)));
    // replaces: the box held something else that ApplyPilot overwrote (page text: a text node only).
    const was = r.replaces != null ? `Fixed: was ${String(r.replaces).trim() ? `"${short(r.replaces, 60)}"` : 'empty'}` : '';
    if (was) kids.push(h('div', { class: 'src', title: `Before ApplyPilot: ${String(r.replaces).slice(0, 200)}` }, was));
    return h('li', { class: 'row', 'aria-current': st.current === r.key ? 'true' : null, 'data-row': r.key }, mainBtn(r, kids, `${r.label || 'Unlabeled field'}: ${short(r.value, 80)}.${was ? ` ${was}.` : ''} Show on page`));
  }
  function aiRow(r) {
    const text = String(r.value ?? ''), open = st.expanded.has(r.key), long = text.length > 260 || text.split('\n').length > 5;
    const acts = [];
    if (long) acts.push(h('button', { class: 'btn sm ghost', type: 'button', 'data-k': `more:${r.key}`, 'aria-expanded': open ? 'true' : 'false', onclick: () => { open ? st.expanded.delete(r.key) : st.expanded.add(r.key); st.focusKey = `more:${r.key}`; paint(); } }, open ? 'Show less' : 'Show all'));
    acts.push(h('button', { class: 'btn sm ghost', type: 'button', 'data-k': `copy:${r.key}`, 'aria-label': `Copy answer: ${short(r.label, 60)}`, onclick: () => copy(r) }, icon(st.copied === r.key ? 'check' : 'copy', 13), st.copied === r.key ? 'Copied' : 'Copy'));
    return h('li', { class: 'row', 'aria-current': st.current === r.key ? 'true' : null, 'data-row': r.key },
      mainBtn(r, h('div', { class: 'ans' }, h('div', { class: 'l', title: r.label || '' }, r.label || 'Unlabeled field'), h('div', { class: `t${long && !open ? ' clamp' : ''}` }, text)), `${r.label}. Written by Claude. Show on page`),
      h('div', { class: 'acts wide' }, acts));
  }

  function paintFoot(d) {
    const kids = [], m = model, logged = m.logged ?? st.logged, canLog = !!actions.log && (!!d.anyRows || logged != null);
    const rerun = actions.rerun && h('button', { class: 'btn', type: 'button', 'data-k': 'rerun', 'aria-disabled': d.running ? 'true' : null, onclick: () => !d.running && act('rerun') }, d.running ? 'Filling…' : d.noForm || (rows.sys.length && !d.anyRows) ? 'Try again' : 'Fill again');
    if (st.confirm && canLog && logged == null) {
      const q = m.submitted === true ? `Log ${m.company || m.role || 'this job'} as applied?` : m.submitted === false ? "You haven't clicked Submit here yet. Log it as applied anyway?" : `Did you submit${m.company ? ` to ${m.company}` : ''}? Log it as applied?`;
      kids.push(h('div', { class: 'btns', role: 'group', 'aria-label': 'Confirm log' }, h('p', { class: 'q' }, q),
        h('button', { class: 'btn primary', type: 'button', 'data-k': 'log-yes', onclick: () => doLog() }, 'Yes, log it'),
        h('button', { class: 'btn', type: 'button', 'data-k': 'log-no', onclick: () => { st.confirm = false; st.focusKey = 'log'; paint(); } }, 'Not yet')));
    } else {
      const logEl = !canLog ? null : logged != null ? h('span', { class: 'done-chip', role: 'status' }, icon('check', 14), `Logged as #${logged}`)
        : h('button', { class: `btn${m.submitted ? ' primary' : ''}`, type: 'button', 'data-k': 'log', 'aria-disabled': d.running || st.logging ? 'true' : null,
          onclick: () => { if (d.running || st.logging) return; st.confirm = true; st.logError = ''; st.focusKey = 'log-no'; paint(); } }, st.logging ? 'Logging…' : 'Log as applied');
      kids.push(h('div', { class: 'btns' }, rerun, logEl, st.logError ? h('p', { class: 'err', role: 'alert' }, `Couldn't log: ${short(st.logError, 120)}`) : null));
    }
    if (d.anyRows) kids.push(h('p', { class: 'hint' }, 'You click Submit. ApplyPilot never does.')); // only where there is a form to submit
    put(ui.foot, ...kids);
  }
  function paintLogPrompt() {
    const m = model, logged = m.logged ?? st.logged;
    // A confirmation page ApplyPilot couldn't fully name (the header shows whatever is known): the
    // tracker row gets "?" for the missing part, so say that before the user logs it.
    const missing = [!m.company && 'company', !m.role && 'role'].filter(Boolean).join(' or ');
    const facts = logged != null ? 'It is in your tracker.' : missing
      ? `If you did, log it. ApplyPilot couldn't tell the ${missing}, so your tracker shows "?" there until you edit it.`
      : 'If you did, log it so your tracker stays right.';
    put(ui.summary, h('p', { class: 'headline' }, logged != null ? `Logged as #${logged}` : `Did you submit${m.company ? ` to ${m.company}` : ' this application'}?`),
      h('p', { class: 'facts' }, facts));
    put(ui.banner, ); st.bannerSig = ''; put(ui.body, ); ui.body.hidden = true;
    put(ui.foot, h('div', { class: 'btns' },
      logged != null || !actions.log ? null : h('button', { class: 'btn primary', type: 'button', 'data-k': 'log-yes', 'aria-disabled': st.logging ? 'true' : null, onclick: () => !st.logging && doLog() }, st.logging ? 'Logging…' : 'Yes, log it'),
      h('button', { class: 'btn', type: 'button', 'data-k': 'log-no', onclick: () => dismiss() }, logged != null ? 'Close' : 'Not now'),
      st.logError ? h('p', { class: 'err', role: 'alert' }, `Couldn't log: ${short(st.logError, 120)}`) : null));
  }
  function paintPill(d) {
    const m = model, need = rows.open.length, logged = m.logged ?? st.logged;
    let text, n = null;
    if (m.view === 'log') text = logged != null ? `Logged #${logged}` : 'Log this application?';
    else if (d.running) text = m.progress?.total ? `Filling ${Math.min(m.progress.done || 0, m.progress.total)}/${m.progress.total}` : 'Filling…';
    else if (d.offline) text = 'Not running';
    else if (rows.sys.length && !d.anyRows) text = 'Fill stopped';
    else if (d.noForm) text = 'No form found';
    else if (need) { n = h('span', { class: 'n' }, String(need)); text = need === 1 ? ' needs you' : ' need you'; }
    else text = logged != null ? `Logged #${logged}` : 'All filled';
    put(ui.pillMain, h('span', { class: 'mark', 'aria-hidden': 'true' }, icon('plane', 13)), h('span', {}, n, text));
    ui.pillMain.setAttribute('aria-label', `Open ApplyPilot. ${n ? need : ''}${text}`.replace(/\s+/g, ' ').trim());
  }

  // ---------- behavior ----------
  function act(name) { try { actions[name]?.(); } catch {} }
  async function rowAct(r, fn) {
    if (st.pending || st.running) return;
    st.pending++; st.rowBusy.add(r.key); st.focusKey = `r:${r.key}`;
    try { paint(); await fn(); } catch {} finally { st.pending--; st.rowBusy.delete(r.key); paint(); }
  }
  async function doLog() {
    st.confirm = false; st.logging = true; st.logError = ''; st.focusKey = 'log';
    let res; try { paint(); res = await actions.log?.(); } catch (e) { res = { ok: false, error: e?.message || 'Log failed' }; }
    st.logging = false;
    if (res && res.num != null && res.ok !== false) { st.logged = res.num; say(res.duplicate ? `Already in your tracker as #${res.num}` : `Logged as #${res.num}`); }
    else if (res && res.ok === false) st.logError = res.error || 'Log failed';
    st.focusKey = st.logError ? 'log' : null;
    paint();
  }
  function go(r) {
    st.current = r.key;
    try { actions.reveal?.(r.id); } catch {}
    paint();
    const n = ui.body.querySelector(`[data-row="${CSS.escape(r.key)}"]`);
    if (n) { const top = n.offsetTop - ui.body.offsetTop, b = ui.body; if (top < b.scrollTop || top + n.offsetHeight > b.scrollTop + b.clientHeight) b.scrollTop = Math.max(0, top - 8); }
  }
  function next() {
    if (!model) return;
    const list = rows.open.filter(canReveal);
    if (!list.length) { say(rows.open.length ? 'The fields left are in an embedded frame.' : 'Nothing needs you.'); return; }
    if (st.min) setMin(false, false);
    const i = (list.findIndex((r) => r.key === st.current) + 1) % list.length;
    go(list[i]);
    say(`${i + 1} of ${list.length}: ${short(list[i].label, 80)}`);
  }
  async function copy(r) {
    const text = String(r.value ?? '');
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch {}
    if (!ok) {
      try {
        const ta = h('textarea', { 'aria-hidden': 'true', style: 'position:fixed;opacity:0;pointer-events:none' }); ta.value = text; ui.ap.append(ta); ta.select();
        ok = document.execCommand('copy'); ta.remove();
      } catch {}
    }
    if (!ok) { toast("Couldn't copy. Select the text and copy it yourself."); return; }
    st.copied = r.key; st.focusKey = `copy:${r.key}`; say('Copied'); paint();
    setTimeout(() => { if (st.copied === r.key) { st.copied = null; if (ui?.panel && !ui.panel.hidden) paint(); } }, 1600);
  }
  function setMin(min, moveFocus) {
    if (!ui) return;
    st.min = min;
    const hadFocus = root.activeElement != null;
    paint();
    if (moveFocus || hadFocus) (min ? ui.pillMain : ui.panel).focus({ preventScroll: true });
  }
  function toggleSide() {
    st.side = st.side === 'right' ? 'left' : 'right'; saveSide(); st.place = null;
    paintHead(); place(); say(`Panel moved to the ${st.side}`);
  }
  function dismiss() { st.dismissed = true; st.confirm = false; host?.remove(); }
  function say(text) { if (!ui || !text) return; st.said = text; ui.sr.textContent = text; }
  function announce(d) {
    if (!model) return;
    const need = rows.open.length, n = rows.filledCount;
    const text = model.view === 'log' ? '' : d.running ? 'Filling the form.' : d.offline ? "ApplyPilot isn't running. Start the app, then try again."
      : rows.sys.length && !d.anyRows ? 'The fill stopped.' : d.noForm ? 'No application form on this page.'
      : need ? `Done. ${need} ${need === 1 ? 'needs' : 'need'} you. ${n} filled.` : `Done. ${n} filled. Review, then submit.`;
    if (text && text !== st.lastAnnounce) { st.lastAnnounce = text; say(text); }
  }
  function onGlobalKey(e) {
    if (retired || !e.isTrusted || !e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey || !model) return;
    if (e.code === 'KeyN') { e.preventDefault(); if (st.dismissed) undismiss(); next(); }
    else if (e.code === 'KeyM') { e.preventDefault(); if (st.dismissed) { undismiss(); setMin(false, true); } else setMin(!st.min, true); }
  }
  function undismiss() { st.dismissed = false; pageStyles(); mount(); paint(); }
  function onPanelKey(e) {
    if (!e.isTrusted) return;
    if (e.key === 'Escape' && !st.min) { e.preventDefault(); e.stopPropagation(); setMin(true, true); return; }
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !e.altKey && !e.metaKey && !e.ctrlKey) {
      const items = [...root.querySelectorAll('[data-nav]')]; if (!items.length) return;
      const i = items.indexOf(root.activeElement);
      const j = i < 0 ? 0 : Math.max(0, Math.min(items.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)));
      e.preventDefault(); items[j].focus(); items[j].scrollIntoView({ block: 'nearest' });
    }
  }

  // ---------- placement: never cover the site's Submit button or bottom bar ----------
  let placeTimer = 0, placeAt = 0;
  function schedulePlace(throttle = 0) {
    if (placeTimer) return;
    const wait = Math.max(0, throttle - (Date.now() - placeAt));
    placeTimer = setTimeout(() => requestAnimationFrame(() => { placeTimer = 0; placeAt = Date.now(); place(); }), wait);
  }
  function viewport() { return { w: document.documentElement.clientWidth || innerWidth, h: innerHeight }; }
  function obstacles() {
    const { w: vw, h: vh } = viewport(), out = [], seen = new Set();
    const add = (el) => {
      if (!el || seen.has(el) || el === host) return; seen.add(el);
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2 || r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) return;
      out.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
    };
    // Fixed or sticky bars along the bottom and top edges (a Submit bar, cookie bars).
    for (const y of [vh - 3, 3]) for (const fx of [0.06, 0.3, 0.5, 0.7, 0.94]) {
      for (const el of document.elementsFromPoint(fx * vw, y)) {
        if (el === host || el === document.documentElement || el === document.body) continue;
        const pos = getComputedStyle(el).position;
        if (pos === 'fixed' || pos === 'sticky') { if (el.getBoundingClientRect().height < vh * 0.45) add(el); break; }
      }
    }
    // Submit-like buttons in view, wherever they are.
    const btns = document.querySelectorAll('button, input[type=submit], input[type=button], [role=button]');
    for (let i = 0; i < btns.length && i < 800; i++) {
      const b = btns[i], t = String(b.value && b.tagName === 'INPUT' ? b.value : b.textContent || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      if (t && t.length <= 40 && SUBMIT_RE.test(t)) add(b);
    }
    // The field the user is typing in.
    const a = document.activeElement;
    if (a && a !== host && a !== document.body && a.matches?.('input, select, textarea, [contenteditable=""], [contenteditable="true"], [role=combobox], [role=textbox]')) add(a);
    return out;
  }
  function overlapsPanel(el) {
    const t = st.min ? ui?.pill : ui?.panel; if (!t || t.hidden || !el?.getBoundingClientRect) return false;
    const a = t.getBoundingClientRect(), b = el.getBoundingClientRect();
    return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  }
  function naturalHeight(t) {
    if (t === ui.pill) return t.offsetHeight || 38;
    let sum = 2;
    for (const c of t.children) if (!c.hidden) sum += c === ui.body ? c.scrollHeight : c.offsetHeight;
    return sum;
  }
  function place() {
    if (!ui || !host?.isConnected) return;
    const t = st.min ? ui.pill : ui.panel; if (t.hidden) return;
    const { w: vw, h: vh } = viewport(), narrow = vw <= 480 && !st.min, gap = vw <= 480 ? 8 : 16;
    const s = t.style;
    s.width = narrow ? 'auto' : st.min ? '' : `${Math.min(360, vw - 2 * gap)}px`;
    if (narrow) { s.left = `${gap}px`; s.right = `${gap}px`; }
    const w = narrow ? vw - 2 * gap : t.offsetWidth || 360;
    const want = Math.min(naturalHeight(t), st.min ? 60 : Math.round(vh * (narrow ? 0.6 : 0.75)));
    const minH = Math.min(want, st.min ? 30 : 150);
    const obs = obstacles();
    // Your side first (bottom, then top), then the other side. Within your side a shorter panel
    // beats switching sides; the other side is used only when yours has no usable room.
    const pref = narrow ? 'both' : st.side, other = st.side === 'right' ? 'left' : 'right';
    const cands = (narrow ? ['both'] : [pref, other]).flatMap((side) => [{ side, v: 'bottom' }, { side, v: 'top' }]);
    const scored = cands.map((c) => {
      const x0 = c.side === 'left' || c.side === 'both' ? gap : vw - gap - w, x1 = c.side === 'right' || c.side === 'both' ? vw - gap : gap + w;
      const rel = obs.filter((o) => o.right > x0 && o.left < x1);
      let edge, limit, avail;
      if (c.v === 'bottom') {
        edge = vh - gap;
        for (let moved = true, n = 0; moved && n < 20; n++) { moved = false; for (const o of rel) if (o.top < edge && o.bottom > edge - minH) { edge = o.top - 8; moved = true; } }
        limit = gap; for (const o of rel) if (o.bottom <= edge) limit = Math.max(limit, o.bottom + 8);
        avail = edge - limit;
      } else {
        edge = gap;
        for (let moved = true, n = 0; moved && n < 20; n++) { moved = false; for (const o of rel) if (o.bottom > edge && o.top < edge + minH) { edge = o.bottom + 8; moved = true; } }
        limit = vh - gap; for (const o of rel) if (o.top >= edge) limit = Math.min(limit, o.top - 8);
        avail = limit - edge;
      }
      return { ...c, edge, avail, fits: avail >= want };
    });
    const usable = Math.min(want, st.min ? 30 : 260);
    const pick = scored.find((c) => c.fits && c.side === pref)
      || scored.filter((c) => c.side === pref && c.avail >= usable).sort((a, b) => b.avail - a.avail)[0]
      || scored.find((c) => c.fits)
      || [...scored].sort((a, b) => b.avail - a.avail)[0];
    const key = (c) => `${c.side}|${c.v}`;
    st.place = key(pick);
    s.left = s.right = s.top = s.bottom = '';
    if (pick.side === 'both') { s.left = `${gap}px`; s.right = `${gap}px`; } else s[pick.side] = `${gap}px`;
    if (pick.v === 'bottom') s.bottom = `${Math.max(gap, vh - pick.edge)}px`; else s.top = `${Math.max(gap, pick.edge)}px`;
    if (!st.min) s.maxHeight = `${Math.max(minH, Math.min(want, pick.avail))}px`;
  }

  // ---------- public API ----------
  function render(m, a) {
    if (retired) return;
    model = m || {}; actions = a || {};
    const running = model.status === 'running' || (!!model.statusText && model.status !== 'done' && model.status !== 'error');
    const newRun = model.runId != null ? model.runId !== st.runId : running && st.lastStatus != null && st.lastStatus !== 'running';
    if (newRun || st.lastStatus == null) {
      st.runId = model.runId; st.dismissed = false; st.min = false; st.expanded.clear(); st.current = null;
      st.confirm = false; st.logged = null; st.logError = ''; st.lastAnnounce = ''; st.skippedOpen = false;
      st.runChanged = true;
      if (running) st.runSeen = Date.now();
    }
    st.lastStatus = running ? 'running' : model.status || 'done';
    if (st.dismissed) return;
    pageStyles(); mount(); paint();
  }
  function toast(msg) {
    if (!msg || retired) return;
    if (!ui) { build(); ui.panel.hidden = ui.pill.hidden = true; }
    if (st.dismissed) ui.panel.hidden = ui.pill.hidden = true;
    mount();
    const t = h('div', { class: 'toast' }, String(msg));
    ui.toasts.append(t);
    while (ui.toasts.children.length > 3) ui.toasts.firstChild.remove();
    setTimeout(() => t.remove(), 5000);
  }
  function remove() { host?.remove(); }
  function ghost(on) { host?.style.setProperty('visibility', on ? 'hidden' : 'visible', 'important'); }
  // A dead copy steps aside for good: no host, no timer, and its key and render paths go quiet.
  function retire() { retired = true; tick(false); host?.remove(); }
  // _shadow is for tests driving the real extension (isolated world only; pages can't reach it).
  globalThis.ApplyPilotPanel = Object.freeze({ render, toast, remove, pageStyles, ghost, alive, retire, _shadow: () => root });
})();
