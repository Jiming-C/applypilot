// ApplyPilot service worker: relays content-script requests to the local server
// (pages can't reach 127.0.0.1 directly), fans "fill" out to the frames of a tab, verifies
// page-side (agent) triggers, and keeps the "pending application" state per tab where page
// scripts can't read or forge it.
//
// Trust rules (all enforced here, not in content.js):
// - Agent triggers are signed: { applypilot, nonce, ts, mac }, mac = hex HMAC-SHA256(agent token,
//   `${action}|${origin}|${nonce}|${ts}`). The token itself never enters the page (agent-trigger.mjs).
// - Only the top frame may set or log the pending application, send the final report, or use the
//   debugger. Logging also needs the tab to still be on the site of the pending application.
// - A pending application with an unknown company or role ('' or '?') is never logged automatically
//   or by a signed agent "log": only the panel's own Log button (manual) may log it.
// - Other frames get answers and are counted in the run only when they are on the top frame's origin
//   or on a known job-application host (ATS_SUFFIXES), and only up to MAX_FRAMES per fill.
const SERVER = 'http://127.0.0.1:4777';

function toBase64(buf) {
  let s = ''; const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// The key the server made on this computer (extension/local-key.txt). Read each time: the server may
// have made it after the extension loaded. Web pages and other extensions can't read this file.
const localKey = () => fetch(chrome.runtime.getURL('local-key.txt'), { cache: 'no-store' }).then((r) => (r.ok ? r.text() : ''), () => '').then((s) => s.trim());

async function api({ path, body }) {
  // Always POST: Chrome only attaches the Origin header (which the server requires) to non-GET requests.
  const res = await fetch(SERVER + path, {
    method: 'POST',
    headers: { 'x-applypilot-key': await localKey(), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (path.startsWith('/file/')) {
    if (!res.ok) throw new Error(`file ${path}: HTTP ${res.status}`);
    return { name: decodeURIComponent(res.headers.get('x-filename') || 'resume.pdf'), base64: toBase64(await res.arrayBuffer()) };
  }
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

// ---------- origins and sites ----------
const originOf = (u) => { try { const o = new URL(u).origin; return o === 'null' ? '' : o; } catch { return ''; } };
// The tab's top-level origin. sender.tab.url first; for a top-frame sender its own origin is the same thing.
function topOrigin(sender) {
  return originOf(sender?.tab?.url) || (sender?.frameId === 0 ? originOf(sender.origin) || originOf(sender.url) : '');
}
const frameOrigin = (sender) => originOf(sender?.origin) || originOf(sender?.url);
const tabUrl = (sender) => sender?.tab?.url || (sender?.frameId === 0 ? sender.url : '') || '';

// Job-application hosts that are often embedded in a company's careers page. Matched on the host
// suffix (so greenhouse.evil.com does not count), https only.
const ATS_SUFFIXES = ['greenhouse.io', 'lever.co', 'ashbyhq.com', 'myworkdayjobs.com', 'myworkday.com', 'workday.com',
  'icims.com', 'smartrecruiters.com', 'jobvite.com', 'eightfold.ai', 'successfactors.com', 'successfactors.eu',
  'sapsf.com', 'sapsf.eu', 'taleo.net', 'bamboohr.com', 'workable.com', 'rippling.com', 'rippling-ats.com', 'recruitee.com'];
const hostIn = (h, list) => list.some((s) => h === s || h.endsWith(`.${s}`));
// oraclecloud.com also serves anyone's object storage: only Oracle's recruiting (Fusion "fa") hosts count.
const isAtsHost = (h) => hostIn(h, ATS_SUFFIXES) || /\.fa(\.[a-z0-9-]+)*\.oraclecloud\.com$/.test(h);
function trustedFrameOrigin(own, top) {
  if (!own) return false;
  if (top && own === top) return true;
  try { const u = new URL(own); return u.protocol === 'https:' && isAtsHost(u.hostname.toLowerCase()); } catch { return false; }
}

// Registrable-ish site: last two labels, three for two-letter country second levels (co.uk, com.au).
function siteOf(host) {
  host = String(host || '').toLowerCase();
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.includes(':')) return host;
  const p = host.split('.');
  const n = p.length > 2 && p[p.length - 1].length === 2 && /^(co|com|org|net|ac|gov|edu|ne|or)$/.test(p[p.length - 2]) ? 3 : 2;
  return p.slice(-n).join('.');
}
// Same site. With strict (automatic logs only), shared ATS hosts must also match the employer: same
// host, and on hosts that put the employer in the path, the same first path segment (or embed "for=").
// Manual logs (panel button, signed agent "log") use plain same-site, so a wrong guess about a
// site's URL shape can never leave the user without a way to log.
const SHARED_ATS = [...ATS_SUFFIXES, 'oraclecloud.com'];
const PATH_TENANT = ['greenhouse.io', 'lever.co', 'ashbyhq.com', 'smartrecruiters.com', 'jobvite.com', 'workable.com', 'rippling.com'];
function tenantOf(u) {
  const seg = u.pathname.split('/').filter(Boolean)[0] || '';
  return (seg === 'embed' && u.searchParams.get('for')) || seg.toLowerCase();
}
function sameApplicationSite(a, b, strict = true) {
  let A, B; try { A = new URL(a); B = new URL(b); } catch { return false; }
  const ha = A.hostname.toLowerCase(), hb = B.hostname.toLowerCase();
  if (siteOf(ha) !== siteOf(hb)) return false;
  if (!strict || !hostIn(ha, SHARED_ATS)) return true;
  if (ha !== hb) return false;
  return hostIn(ha, PATH_TENANT) ? tenantOf(A) === tenantOf(B) : true;
}

// ---------- agent token and signed triggers ----------
let tokenCache = null; // { promise, at }
function agentToken(fresh = false) {
  if (fresh || !tokenCache) {
    const promise = api({ path: '/token' }).then((r) => {
      if (typeof r.token !== 'string' || r.token.length < 20) throw new Error('no agent token');
      return r.token;
    });
    tokenCache = { promise, at: Date.now() };
    promise.catch(() => { if (tokenCache?.promise === promise) tokenCache = null; });
  }
  return tokenCache.promise;
}
const enc = new TextEncoder();
const hexBytes = (hex) => new Uint8Array(hex.match(/../g).map((b) => parseInt(b, 16)));
// crypto.subtle.verify compares the mac in constant time.
async function macOk(token, data, mac) {
  const key = await crypto.subtle.importKey('raw', enc.encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  return crypto.subtle.verify('HMAC', key, hexBytes(mac), enc.encode(data));
}

const TRIGGER_MAX_AGE = 120000, NONCE_TTL = 10 * 60e3;
const usedNonces = new Map(); // nonce -> expiry; mirrored to session storage so a worker restart can't reopen a nonce
let noncesLoaded = null;
function loadNonces() {
  noncesLoaded ??= chrome.storage.session.get('usedNonces').then((r) => {
    for (const [n, exp] of Object.entries(r.usedNonces || {})) if (exp > Date.now() && !usedNonces.has(n)) usedNonces.set(n, exp);
  }).catch(() => {});
  return noncesLoaded;
}
// Synchronous check-and-claim: two copies of one message can't both pass.
function claimNonce(nonce) {
  const now = Date.now();
  for (const [n, exp] of usedNonces) if (exp <= now) usedNonces.delete(n);
  if (usedNonces.has(nonce)) return false;
  usedNonces.set(nonce, now + NONCE_TTL);
  chrome.storage.session.set({ usedNonces: Object.fromEntries(usedNonces) }).catch(() => {});
  return true;
}

// Returns '' when the trigger is genuine, else a short reason for the page's report node.
async function checkTrigger(msg, sender) {
  if (sender.frameId !== 0) return 'Triggers only work in the top frame.';
  const action = msg.action;
  if (action !== 'fill' && action !== 'log') return 'Unknown trigger.';
  const a = msg.auth && typeof msg.auth === 'object' ? msg.auth : {};
  if (typeof a.mac !== 'string') return 'Unsigned trigger. Make one with: node agent-trigger.mjs ' + action + ' <page origin>';
  if (!/^[0-9a-f]{64}$/i.test(a.mac) || typeof a.nonce !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(a.nonce) || !Number.isSafeInteger(a.ts)) return 'Malformed trigger.';
  if (Math.abs(Date.now() - a.ts) > TRIGGER_MAX_AGE) return 'Trigger expired. Make a new one.';
  const origin = topOrigin(sender);
  if (!origin) return 'Unknown page origin.';
  const data = `${action}|${origin}|${a.nonce}|${a.ts}`;
  let ok = false;
  try {
    ok = await macOk(await agentToken(), data, a.mac);
    // The token may have been rotated since it was cached: re-read it once (at most every 30s).
    if (!ok && Date.now() - tokenCache.at > 30000) ok = await macOk(await agentToken(true), data, a.mac);
  } catch { return 'ApplyPilot server unreachable (is it running?)'; }
  if (!ok) return 'Bad trigger signature (wrong token or wrong page origin).';
  await loadNonces();
  if (!claimNonce(a.nonce)) return 'Trigger already used. Make a new one.';
  return '';
}

// ---------- pending application (per tab) ----------
const pendingKey = (tabId) => `pending:${tabId}`;
async function getPending(tabId) { return (await chrome.storage.session.get(pendingKey(tabId)))[pendingKey(tabId)] || null; }
async function setPending(tabId, p) { await chrome.storage.session.set({ [pendingKey(tabId)]: p }); }

// The server writes '?' for a missing company or role; neither may reach the tracker unasked.
const knownName = (v) => { const t = String(v ?? '').trim(); return !!t && t !== '?'; };
// manual: the panel's Log button or a signed agent "log" (plain same-site check). agent: the signed
// agent "log", which, like the automatic log, needs a known company and role. Only the panel's own
// button (manual, not agent) may log an application ApplyPilot couldn't name.
async function logPending(tabId, manual, sender, { agent = false } = {}) {
  if (sender?.frameId !== 0) return { ok: false, error: 'Only the main page can log an application.' };
  const p = await getPending(tabId);
  if (!p) return { ok: false, error: 'Nothing to log: run a fill on this page first.' };
  if (p.logged) return { ok: true, num: p.logged, duplicate: true };
  const byUser = manual && !agent;
  if (!byUser && (!knownName(p.company) || !knownName(p.role))) return { ok: false, error: 'company or role unknown: log it from the panel' };
  if (!p.url || !sameApplicationSite(p.url, tabUrl(sender), !manual)) return { ok: false, error: 'Nothing to log here: the last fill in this tab was on another site.' };
  const r = await api({ path: '/log', body: { ...p, notes: `Filled by ApplyPilot${manual ? '' : '; confirmation page detected'}.`, ...(byUser ? { manual: true } : {}) } });
  await setPending(tabId, { ...p, logged: r.num });
  return { ok: true, ...r };
}

// ---------- frames in a fill ----------
// Non-top frames are admitted per fill: trusted origin only, at most MAX_FRAMES. A run starts with
// each fill fan-out and lapses after 10 minutes (so a later Submit can still reach /learn).
const MAX_FRAMES = 6, RUN_TTL = 10 * 60e3;
const frameRuns = new Map(); // tabId -> { started, ids: Set<frameId> }
function frameRun(tabId, reset = false) {
  let r = frameRuns.get(tabId);
  if (reset || !r || Date.now() - r.started > RUN_TTL) { r = { started: Date.now(), ids: new Set() }; frameRuns.set(tabId, r); }
  return r;
}
function admitFrame(sender) {
  if (sender.frameId === 0) return '';
  if (!trustedFrameOrigin(frameOrigin(sender), topOrigin(sender))) return 'ApplyPilot only fills the page and its job-application frames.';
  const run = frameRun(sender.tab?.id);
  if (!run.ids.has(sender.frameId)) {
    if (run.ids.size >= MAX_FRAMES) return 'Too many frames on this page.';
    run.ids.add(sender.frameId);
  }
  return '';
}
const frameKey = (sender) => `frame#${sender.frameId}`; // stable and unspoofable, unlike a frame's own location.href

chrome.tabs.onRemoved.addListener((tabId) => { chrome.storage.session.remove(pendingKey(tabId)); frameRuns.delete(tabId); fillBy.delete(tabId); });

// ---------- self-update ----------
// An unpacked extension re-reads its files on chrome.runtime.reload(). The version that was loaded
// is kept in storage (the service worker restarts often, so memory won't do); when the files on
// disk differ, reload before filling. Tabs that were already open keep the old content scripts,
// which die with the reload, so an update loads fresh copies into them (no page refresh needed).
const diskVersion = async () => (await api({ path: '/version' })).version;
// Fresh panel.js + content.js, in manifest order, into every http(s) frame of every open tab (the
// manifest's content_scripts matches: http(s) only, all frames, no about:blank). Both files let a
// fresh copy take over from a dead one and step aside for a live one, so injecting twice is harmless.
// A tab that can't be scripted (discarded, an error page, the Web Store) is skipped. Returns the
// number of frames injected.
const CONTENT_FILES = ['panel.js', 'content.js'];
async function reinjectTabs() {
  let tabs = [];
  try { tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] }); } catch { return 0; }
  const counts = await Promise.all(tabs.filter((t) => t.id != null && !t.discarded).map(async (t) => {
    try {
      const probe = await chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, func: () => /^https?:$/.test(location.protocol) });
      const frameIds = (probe || []).filter((r) => r?.result === true).map((r) => r.frameId);
      if (!frameIds.length) return 0;
      await chrome.scripting.executeScript({ target: { tabId: t.id, frameIds }, files: CONTENT_FILES });
      return frameIds.length;
    } catch { return 0; }
  }));
  return counts.reduce((a, b) => a + b, 0);
}
chrome.runtime.onInstalled.addListener(async (details) => {
  // Not gated on the server: the tabs need live scripts even when the app isn't running.
  const injected = details?.reason === 'update' ? reinjectTabs() : null;
  try { await chrome.storage.local.set({ extVersion: await diskVersion() }); } catch {}
  await injected;
});
async function updateIfChanged() {
  try {
    const v = await diskVersion();
    const { extVersion } = await chrome.storage.local.get('extVersion');
    if (!extVersion) { await chrome.storage.local.set({ extVersion: v }); return false; }
    if (v !== extVersion) { await chrome.storage.local.set({ extVersion: v }); setTimeout(() => chrome.runtime.reload(), 100); return true; }
  } catch {}
  return false;
}

// user: the user's own click started this fill (toolbar, Alt+Shift+F, the panel's Fill again), so it
// may bring its tab to the front for real clicks (ensureFront). An agent's fill never takes focus.
async function startFill(tabId, { checkUpdate = true, user = false } = {}) {
  if (tabId == null) return;
  if (checkUpdate && await updateIfChanged()) { chrome.tabs.reload(tabId); return; } // new code: reload page, run again
  frameRun(tabId, true);
  fillBy.set(tabId, { user, at: Date.now() });
  chrome.tabs.sendMessage(tabId, { type: 'fill', opts: {} }).catch(() => {});
}

// ---------- trusted input (debugger) ----------
// Real (trusted) input via the Chrome debugger protocol, for widgets that ignore scripted events
// (e.g. Greenhouse's non-searchable dropdowns). Attached only during a fill, detached right after.
const attached = new Set();
async function cdp(tabId, method, params) {
  const target = { tabId };
  if (!attached.has(tabId)) { await chrome.debugger.attach(target, '1.3'); attached.add(tabId); }
  return chrome.debugger.sendCommand(target, method, params);
}
chrome.debugger.onDetach.addListener((src) => { attached.delete(src.tabId); worlds.delete(src.tabId); });
// No Enter: in a form, a real Enter submits it, and ApplyPilot never submits.
const KEYS = { Escape: 27, ArrowDown: 40, ArrowUp: 38, Tab: 9 };

// Runs in an isolated world (page scripts can't patch it) on the node a real click would hit.
// Returns '' when the click is safe, else what is in the way.
const HIT_CHECK = `function () {
  let n = this.nodeType === 1 ? this : this.parentElement;
  if (!n) return 'nothing';
  if (n.ownerDocument.defaultView !== n.ownerDocument.defaultView.top) return 'a frame';
  const up = (e) => e.parentElement || (e.getRootNode && e.getRootNode().host) || null;
  let button = null;
  for (let e = n; e; e = up(e)) {
    const tag = e.tagName, type = (e.getAttribute('type') || '').toLowerCase();
    if (/^applypilot-/i.test(e.id || '') || (e.classList && e.classList.contains('applypilot-toast'))) return 'the ApplyPilot panel';
    if ((tag === 'A' || tag === 'AREA') && e.hasAttribute('href')) return 'a link';
    if (tag === 'IFRAME' || tag === 'FRAME' || tag === 'OBJECT' || tag === 'EMBED') return 'an embedded frame';
    if (tag === 'INPUT' && /^(submit|image|reset|file)$/.test(type)) return 'a ' + type + ' button';
    if (tag === 'BUTTON' && /^(submit|reset)$/.test(type)) return 'a submit button';
    if (tag === 'LABEL' && e.control && e.control.tagName === 'INPUT' && /^(submit|image|reset|file)$/.test(e.control.type)) return 'a ' + e.control.type + ' button';
    if (!button && (tag === 'BUTTON' || e.getAttribute('role') === 'button' || (tag === 'INPUT' && type === 'button'))) button = e;
  }
  const text = button ? (button.value || button.textContent || button.getAttribute('aria-label') || '').trim().slice(0, 80) : '';
  if (/\\b(submit|apply|send|continue|next|save|review|finish)\\b/i.test(text)) return 'a "' + text.slice(0, 30) + '" button';
  return '';
}`;

// One isolated world per page load (keyed by the top frame's loader), reused across clicks.
const worlds = new Map(); // tabId -> { key, id }
async function isolatedWorld(tabId, frame, fresh) {
  const key = `${frame.id}|${frame.loaderId}`, w = worlds.get(tabId);
  if (!fresh && w?.key === key) return w.id;
  const { executionContextId } = await cdp(tabId, 'Page.createIsolatedWorld', { frameId: frame.id, worldName: 'applypilot-hit-check' });
  worlds.set(tabId, { key, id: executionContextId });
  return executionContextId;
}
async function hitCheck(tabId, x, y, sender) {
  const { frameTree } = await cdp(tabId, 'Page.getFrameTree');
  if (originOf(frameTree.frame.url) !== frameOrigin(sender)) return 'the page changed';
  const hit = await cdp(tabId, 'DOM.getNodeForLocation', { x, y, includeUserAgentShadowDOM: false });
  if (!hit?.backendNodeId) return 'nothing';
  if (hit.frameId && hit.frameId !== frameTree.frame.id) return 'a frame';
  const resolve = async (fresh) => cdp(tabId, 'DOM.resolveNode', { backendNodeId: hit.backendNodeId, executionContextId: await isolatedWorld(tabId, frameTree.frame, fresh) });
  const { object } = await resolve(false).catch(() => resolve(true)); // a cached world can be gone after a re-attach
  try {
    const { result, exceptionDetails } = await cdp(tabId, 'Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: HIT_CHECK, returnByValue: true });
    if (exceptionDetails) return 'something unreadable';
    return String(result?.value ?? 'something unreadable');
  } finally { cdp(tabId, 'Runtime.releaseObject', { objectId: object.objectId }).catch(() => {}); }
}

// ---------- background tabs ----------
// Real input (debugger clicks, the hit test above, the page's own point check) only works on the tab in
// front: a background tab isn't drawn, so every dropdown came back "something else is on top of it"
// when several tabs were filled at once. A fill the user started may bring its tab to
// the front. An agent's fill never takes focus: it gets one clear error instead, which content.js
// reports once for the whole fill, not once per field.
const BACKGROUND_TAB = "This tab was in the background, where real clicks don't work: bring this tab to the front and fill again.";
const fillBy = new Map(); // tabId -> { user, at }: who started the tab's last fill
// '' when the tab is in front (or was just brought there), else the error for the page.
async function ensureFront(tabId) {
  let tab = null; try { tab = await chrome.tabs.get(tabId); } catch {}
  if (!tab) return ''; // can't tell: the click's own checks decide
  let minimized = false; try { minimized = (await chrome.windows.get(tab.windowId))?.state === 'minimized'; } catch {}
  if (tab.active && !minimized) return '';
  const by = fillBy.get(tabId);
  if (!by?.user || Date.now() - by.at > RUN_TTL) return BACKGROUND_TAB;
  try {
    if (!tab.active) await chrome.tabs.update(tabId, { active: true });
    if (minimized) await chrome.windows.update(tab.windowId, { state: 'normal' });
  } catch { return BACKGROUND_TAB; }
  await new Promise((r) => setTimeout(r, 300)); // let it draw before anything is hit-tested
  return '';
}

async function trusted(tabId, msg, sender) {
  if (msg.action === 'detach') { if (attached.has(tabId)) await chrome.debugger.detach({ tabId }).catch(() => {}); attached.delete(tabId); worlds.delete(tabId); return { ok: true }; }
  // Every real input needs the tab in front; 'front' only asks for that.
  if (['front', 'click', 'type', 'key'].includes(msg.action)) {
    const away = await ensureFront(tabId);
    if (away) return { ok: false, background: true, error: away };
    if (msg.action === 'front') return { ok: true };
  }
  if (msg.action === 'click') {
    const { x, y } = msg;
    if (![x, y].every((v) => Number.isFinite(v) && v >= 0 && v < 20000)) return { ok: false, error: 'bad click point' };
    // Hover first (a hover can change what is under the pointer), then hit-test right before the
    // press: never click a link, a frame, a submit button or our own panel.
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    let what;
    try { what = await hitCheck(tabId, x, y, sender); } catch (e) { what = 'something unreadable'; }
    if (what) return { ok: false, error: `Something else is on top of this control (${what}). Set it by hand.` };
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    return { ok: true };
  }
  if (msg.action === 'type') { await cdp(tabId, 'Input.insertText', { text: String(msg.text || '').slice(0, 10000) }); return { ok: true }; }
  if (msg.action === 'key') {
    const code = KEYS[msg.key]; if (!code) return { ok: false, error: 'unknown key' };
    for (const type of ['rawKeyDown', 'keyUp']) await cdp(tabId, 'Input.dispatchKeyEvent', { type, key: msg.key, code: msg.key, windowsVirtualKeyCode: code });
    return { ok: true };
  }
  return { ok: false, error: 'unknown action' };
}

// ---------- entry points ----------
// Only the user's own click or shortcut starts a fill here. ApplyPilot never types passwords.
chrome.action.onClicked.addListener((tab) => startFill(tab?.id, { user: true }));
chrome.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== 'fill') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  startFill(tab?.id, { user: true });
});

const REPORT_MAX = 9e5; // leaves room for the { tabUrl } wrapper under the server's 1 MB body cap

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender.tab?.id;
  if (!msg || typeof msg !== 'object' || tabId == null) return false;
  const reply = (p) => { p.then(sendResponse, (e) => sendResponse({ ok: false, error: e.message })); return true; };
  if (msg.type === 'api') {
    // Content scripts may only reach the endpoints they need, and only from frames we fill.
    if (!/^\/(plan|learn|snapshot|file\/(cs|pm|transcript))(\?|$)/.test(msg.path || '')) { sendResponse({ ok: false, error: 'blocked path' }); return false; }
    const refused = admitFrame(sender);
    if (refused) { sendResponse({ ok: false, error: refused }); return false; }
    return reply(api(msg).then((data) => ({ ok: true, data })));
  }
  if (msg.type === 'agentTrigger') {
    return reply(checkTrigger(msg, sender).then(async (bad) => {
      if (bad) return { ok: false, error: bad };
      if (msg.action === 'fill') {
        // No page reload: it would wipe this error from #applypilot-report and the agent would see
        // silence. The update loads fresh content scripts into open tabs (reinjectTabs), so a new
        // trigger works on this same page.
        if (await updateIfChanged()) return { ok: false, error: 'ApplyPilot updated itself. Make a new trigger and run it again in a few seconds.' };
        await startFill(tabId, { checkUpdate: false }); // page-supplied opts are not signed, so they are dropped
        return { ok: true };
      }
      return logPending(tabId, true, sender, { agent: true });
    }));
  }
  if (msg.type === 'rerun') {
    // The panel's "Fill again" / "Fill this step": every frame of the tab, as a toolbar click would,
    // but never a self-update or a page reload in the middle of the user's form.
    if (sender.frameId !== 0) { sendResponse({ ok: false, error: 'top frame only' }); return false; }
    startFill(tabId, { checkUpdate: false, user: true }); // new frame run, then "fill" to every frame (the panel takes only real clicks)
    sendResponse({ ok: true }); return false;
  }
  if (msg.type === 'submitted') {
    // The user clicked the site's own Submit after a fill (top frame). Stored only; nothing requires it yet.
    if (sender.frameId !== 0) { sendResponse({ ok: false, error: 'top frame only' }); return false; }
    return reply(getPending(tabId).then(async (p) => {
      if (!p) return { ok: false, error: 'nothing pending' };
      await setPending(tabId, { ...p, submittedAt: Date.now() });
      return { ok: true };
    }));
  }
  if (msg.type === 'trusted') {
    if (sender.frameId !== 0) { sendResponse({ ok: false, error: 'top frame only' }); return false; }
    return reply(trusted(tabId, msg, sender));
  }
  if (msg.type === 'setPending') {
    if (sender.frameId !== 0) { sendResponse({ ok: false, error: 'top frame only' }); return false; }
    // The tab's own URL (keep the query: some sites put the job id there; drop only the fragment).
    const p = msg.pending && typeof msg.pending === 'object' ? msg.pending : {};
    const s = (v, n) => String(v ?? '').slice(0, n);
    return reply(setPending(tabId, { company: s(p.company, 200), role: s(p.role, 300), ts: Number.isFinite(p.ts) ? p.ts : Date.now(), url: tabUrl(sender).replace(/#.*$/, '') }).then(() => ({ ok: true })));
  }
  if (msg.type === 'getPending') return reply(getPending(tabId).then((p) => ({ ok: true, pending: p })));
  if (msg.type === 'logPending') return reply(logPending(tabId, !!msg.manual, sender));
  if (msg.type === 'reportDone') {
    // The final merged report goes to the server, out of the page's reach: the copy in the page's
    // DOM can be rewritten by the page, so agents should read the server's copy.
    if (sender.frameId !== 0) { sendResponse({ ok: false, error: 'top frame only' }); return false; }
    const report = msg.report && typeof msg.report === 'object' ? msg.report : null;
    // Bytes, not characters: the server caps request bodies at 1 MB.
    let size = Infinity; try { size = enc.encode(JSON.stringify(report)).length; } catch {}
    if (!report || size > REPORT_MAX) { sendResponse({ ok: false, error: 'bad or oversized report' }); return false; }
    return reply(api({ path: '/report', body: { tabUrl: tabUrl(sender), report } }).then(() => ({ ok: true })));
  }
  if (msg.type === 'frameStart' || msg.type === 'frameReport') {
    if (sender.frameId === 0) { sendResponse({ ok: true }); return false; }
    if (msg.type === 'frameStart') {
      const refused = admitFrame(sender);
      if (refused) { sendResponse({ ok: false, error: refused }); return false; }
      chrome.tabs.sendMessage(tabId, { type: 'frameStart', frame: frameKey(sender) }, { frameId: 0 }).catch(() => {});
      sendResponse({ ok: true }); return false;
    }
    // Reports only from frames that were admitted to this fill.
    if (!frameRuns.get(tabId)?.ids.has(sender.frameId)) { sendResponse({ ok: false, error: 'frame not in this fill' }); return false; }
    const r = msg.report && typeof msg.report === 'object' ? msg.report : msg;
    chrome.tabs.sendMessage(tabId, { type: 'frameReport', report: { ...r, type: undefined, report: undefined, frame: frameKey(sender) } }, { frameId: 0 }).catch(() => {});
    sendResponse({ ok: true }); return false;
  }
  return false;
});
