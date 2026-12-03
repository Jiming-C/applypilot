// ApplyPilot content script. Finds application-form fields, asks the local server what to
// put in them, fills them, and shows a review panel. It never clicks Submit.
//
// Trigger: toolbar button, Alt+Shift+F, or from an agent with a signed one-time message made by
// `node agent-trigger.mjs fill <page URL>` (the background checks it).
// Result: <script id="applypilot-report" type="application/json" data-status="running|done|error">
// with counts only, because the page can read it. The full report is in data/last-report.json.
// Every trigger this page receives ends in that node: a fill report, or status "error" with
// data-error saying why (bad signature, ApplyPilot reloaded since the page opened, no answer).
(() => {
  // An instance whose extension was reloaded or updated is dead (chrome.runtime has no id any more):
  // a fresh copy may load over it. Older copies don't say, so they keep the page.
  if (window.__applypilotLoaded && window.__applypilotAlive?.() !== false) return;
  window.__applypilotLoaded = true;
  const RT = chrome.runtime; // this instance's runtime: goes dead after an extension reload
  const alive = () => { try { return !!RT?.id; } catch { return false; } };
  window.__applypilotAlive = alive;

  const IS_TOP = window === window.top;
  const BUILD = '2'; // bump on edits: shows in the report so agents can tell which code ran
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const stripReq = (s) => clean(String(s || '').replace(/[*✱]/g, ' ').replace(/\(required\)|\(optional\)/gi, ' '));
  const PANEL_ID = 'applypilot-panel';
  const REPORT_ID = 'applypilot-report';

  const api = (path, body, method = body ? 'POST' : 'GET') => new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type: 'api', method, path, body }, (r) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      r?.ok ? resolve(r.data) : reject(new Error(r?.error || 'ApplyPilot server unreachable (is it running?)'));
    });
  });

  const bg = (msg) => new Promise((resolve, reject) => chrome.runtime.sendMessage(msg, (r) => chrome.runtime.lastError ? reject(new Error(chrome.runtime.lastError.message)) : resolve(r)));

  // ---------- DOM helpers ----------
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
    return (r.width > 0 || r.height > 0) && cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  const inPanel = (el) => !!el.closest?.(`#${PANEL_ID}`);
  // Poll until cond() is truthy or ms elapse (replaces fixed sleeps).
  const waitFor = async (cond, ms = 1500, step = 50) => { const end = Date.now() + ms; while (Date.now() < end) { try { const v = cond(); if (v) return v; } catch {} await sleep(step); } return null; };
  const textOf = (el) => clean(el?.innerText || el?.textContent || '');

  // ---------- open shadow roots ----------
  // Some forms are built from web components with OPEN shadow roots (SmartRecruiters' one-click apply
  // keeps every field and the résumé slot in them). Closed roots, ApplyPilot's own panel among them,
  // stay invisible here. Shadow content comes after the light DOM in deepAll's order.
  const rootOf = (el) => { const r = el?.getRootNode?.(); return r && r.nodeType === 11 && r.host ? r : document; };
  // Read through the browser's own getters: a form with a box named "parentElement" or "nodeType" hides the real ones.
  const native = (C, k) => { const g = Object.getOwnPropertyDescriptor(C.prototype, k).get; return (n) => (n ? g.call(n) : null); };
  const parentEl = native(Node, 'parentElement'), parentNode = native(Node, 'parentNode'), nodeType = native(Node, 'nodeType'), slotOf = native(Element, 'assignedSlot');
  const hostUp = (n) => parentEl(n) || (nodeType(parentNode(n)) === 11 ? parentNode(n).host || null : null);
  let ROOTS = [], ROOTS_AT = 0;
  function shadowRoots() {
    if (Date.now() - ROOTS_AT < 250) return ROOTS;
    const out = [];
    const walk = (r) => {
      const tw = document.createTreeWalker(r, NodeFilter.SHOW_ELEMENT);
      for (let n = tw.nextNode(); n; n = tw.nextNode()) if (n.shadowRoot && n.id !== PANEL_ID) { out.push(n.shadowRoot); walk(n.shadowRoot); }
    };
    try { walk(document.documentElement); } catch {}
    ROOTS = out; ROOTS_AT = Date.now(); return out;
  }
  const deepAll = (sel) => { const roots = shadowRoots(); const out = [...document.querySelectorAll(sel)]; for (const r of roots) out.push(...r.querySelectorAll(sel)); return out; };
  const byId = (el, id) => rootOf(el).getElementById?.(id) || document.getElementById(id);
  // The <label> naming a control: its own labels, label[for] in its own tree, or a wrapping label.
  const ownLabelEl = (el) => el.labels?.[0] || (el.id && rootOf(el).querySelector(`label[for="${CSS.escape(el.id)}"]`)) || el.closest?.('label') || null;
  const closestDeep = (el, sel) => { for (let n = el; n; n = rootOf(n).host || null) { const c = n.closest?.(sel); if (c) return c; } return null; };
  const containsDeep = (a, b) => { for (let n = b; n; n = hostUp(n)) if (n === a) return true; return false; };
  // el, or the shadow host holding it that lives in node's tree (to compare positions across trees).
  const inTreeOf = (el, node) => { let a = el; const want = node.getRootNode(); while (a && a.getRootNode() !== want) a = rootOf(a).host || null; return a || el; };
  // Page text for the confirmation check, shadow content included.
  const pageText = () => [document.body?.innerText || '', ...shadowRoots().map((r) => r.textContent || '')].join(' ');

  function setValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    el.focus?.();
    setter ? setter.call(el, value) : (el.value = value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  // Type like a person, one character at a time: async search boxes (React/Greenhouse city lookups)
  // ignore a single bulk value change but react to per-key input events.
  async function typeInto(el, text) {
    setValue(el, '');
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const set = Object.getOwnPropertyDescriptor(proto, 'value').set; let cur = '';
    for (const ch of String(text)) {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true }));
      cur += ch; set.call(el, cur);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: ch, inputType: 'insertText' }));
      el.dispatchEvent(new KeyboardEvent('keyup', { key: ch, bubbles: true }));
      await sleep(15);
    }
  }
  const key = (el, k) => {
    for (const type of ['keydown', 'keyup']) el.dispatchEvent(new KeyboardEvent(type, { key: k, code: k, keyCode: { Enter: 13, Escape: 27, ArrowDown: 40 }[k], bubbles: true }));
  };
  // Never press anything that sends the form: ApplyPilot never submits.
  const SENDS = /\b(submit|apply|send application|send|finish)\b/i;
  const isSubmitCtl = (el) => !!el && ((el.tagName === 'INPUT' && /^(submit|image)$/i.test(el.type)) ||
    (el.tagName === 'BUTTON' && el.type === 'submit' && !!el.form && SENDS.test(el.innerText || el.value || el.getAttribute('aria-label') || '')));
  const press = (el) => {
    if (isSubmitCtl(el)) throw new Error('refusing to press a submit button: set this one by hand');
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
    el.click();
  };

  // A radio/checkbox group's question often sits on its wrapper (<div role="radiogroup" aria-labelledby>,
  // <label for="wrapperId">) rather than on the inputs. Only wrappers holding nothing but this group
  // count, so a section-level label can't relabel every group under it.
  function containerLabel(el) {
    const mine = (c) => c === el || (!!el.name && c.name === el.name && c.type === el.type);
    for (let n = el.parentElement, d = 0; n && d < 6 && n.tagName !== 'FIELDSET' && n !== document.body; n = n.parentElement, d++) {
      if (![...n.querySelectorAll('input, select, textarea')].every(mine)) break;
      const ids = (n.getAttribute('aria-labelledby') || '').split(/\s+/).filter((id) => id && byId(n, id));
      if (ids.length) return ids.map((id) => textOf(byId(n, id))).join(' ');
      if (n.id) { const l = rootOf(n).querySelector(`label[for="${CSS.escape(n.id)}"]`); if (l && !l.contains(el)) return textOf(l); }
    }
    return '';
  }

  // A <label for> that names a group's control by its NAME, where no element carries that id. Ashby
  // titles every question this way: <label for="{uuid}"> over a box whose hidden input is name="{uuid}".
  function nameLabel(el) {
    const ctls = el.matches?.('input, select, textarea') ? [el] : [...(el.querySelectorAll?.('input, select, textarea') || [])];
    for (const c of ctls) {
      const nm = c.getAttribute('name'); if (!nm || byId(c, nm)) continue;
      const l = rootOf(c).querySelector(`label[for="${CSS.escape(nm)}"]`);
      if (l && !l.contains(c) && !inPanel(l)) { const t = textOf(l); if (t) return t; }
    }
    return '';
  }
  // Label text for a control: <label for>, aria, wrapping label, fieldset legend, or nearest preceding question text.
  function labelFor(el, { group = false } = {}) {
    const parts = [];
    if (!group && el.id) { const l = rootOf(el).querySelector(`label[for="${CSS.escape(el.id)}"]`); if (l) parts.push(textOf(l)); }
    const lb = el.getAttribute?.('aria-labelledby');
    if (!parts.length && lb) parts.push(lb.split(/\s+/).map((id) => textOf(byId(el, id))).join(' '));
    if (!parts.length && (!group || el.getAttribute?.('role') === 'radiogroup') && el.getAttribute?.('aria-label')) parts.push(el.getAttribute('aria-label'));
    if (!parts.length && !group) { const wrap = el.closest('label'); if (wrap) parts.push(textOf(wrap)); }
    // A control inside a web component: the component often carries the name (label="First name").
    if (!parts.length && !group) { const host = rootOf(el).host; const t = host && (host.getAttribute('label') || host.getAttribute('aria-label') || host.getAttribute('placeholder')); if (t) parts.push(t); }
    // Groups: the wrapper's own label beats the section-wide fieldset legend (some sites put one sr-only
    // legend, "Job specific questions", over every question in the section).
    if (!parts.length && group && el.matches?.('input[type=radio], input[type=checkbox]')) {
      const t = containerLabel(el); if (t) parts.push(t);
      const al = el.getAttribute('aria-label') || ''; // "Yes, Do you have a Bachelor's degree…?"
      if (!parts.length && /^(yes|no)\s*[,:]\s+\S/i.test(al)) parts.push(al.replace(/^(yes|no)\s*[,:]\s+/i, ''));
    }
    // Read the question's own title before the climb below, which skips any text over 600 characters:
    // a very long sponsorship question used to take the previous field's helper text
    // ("If Other previously selected") as its label, and was never answered.
    if (!parts.length && group) { const t = nameLabel(el); if (t) parts.push(t); }
    if (!parts.length) { const fs = el.closest('fieldset'); const lg = fs?.querySelector('legend'); if (lg) parts.push(textOf(lg)); }
    if (!parts.length) {
      // Climbs out of open shadow roots too (hostUp), comparing positions against the host there.
      let node = hostUp(el);
      for (let depth = 0; node && depth < 7 && !parts.length; depth++, node = hostUp(node)) {
        const at = inTreeOf(el, node);
        const cands = [...node.querySelectorAll('label, legend, [class*="label" i], [class*="question" i], [class*="title" i], [data-automation-id*="formLabel"], [data-automation-id*="richText"], h2, h3, h4, p')]
          .filter((c) => !c.contains(at) && !inPanel(c) && c.compareDocumentPosition(at) & Node.DOCUMENT_POSITION_FOLLOWING)
          .filter((c) => !c.querySelector('input, select, textarea, button') && !(c.tagName === 'LABEL' && c.htmlFor && byId(c, c.htmlFor)?.matches('input[type=radio], input[type=checkbox]')))
          .map(textOf).filter((t) => t.length > 1 && t.length < 600);
        if (cands.length) parts.push(cands[cands.length - 1]);
      }
    }
    if (!parts.length) parts.push(el.getAttribute?.('placeholder') || el.getAttribute?.('name') || '');
    let out = stripReq(parts.join(' ')).slice(0, 500);
    // Greenhouse education blocks say only "Start date month": name the section so rules can tell
    // education dates from employment dates.
    if (/^(start|end) date (month|year)$/i.test(out)) {
      const heads = [...document.querySelectorAll('h2, h3, h4, legend')].filter((h) => !inPanel(h) && h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
      const sec = textOf(heads[heads.length - 1]); const m = sec.length < 60 && sec.match(/education|employment|experience/i);
      if (m) out = `${m[0][0].toUpperCase()}${m[0].slice(1).toLowerCase()} ${out}`;
    }
    return out;
  }
  // Upload slots usually show an "Attach" button; the real name is in the id/name or a nearby heading.
  const FILE_KIND = /resume|\bcv\b|curriculum|cover[ _-]?letter|transcript|writing sample|portfolio/i;
  const FILENAME = /[^\s.,;:('"]\.(pdf|docx?|rtf|txt)\b/i; // "resume.pdf" or "Resume (1).pdf", not "types: .pdf"
  function fileLabel(el) {
    const hint = `${el.id} ${el.name} ${el.getAttribute('aria-describedby') || ''} ${el.getAttribute('data-qa') || ''}`.replace(/[_-]/g, ' ');
    // Generic multi-file adders ("Additional Files & Links") are
    // not the résumé slot, even when "resume" is in the id. No rule answers them, so they stay untouched.
    if (/\b(support(ing)? ?(files?|docs?|documents?)|additional ?(files?|docs?|documents?|attachments?)|other ?(files?|documents?))/i.test(hint)) return 'Additional files';
    if (/cover ?letter/i.test(hint)) return 'Cover Letter';
    if (/transcript/i.test(hint)) return 'Transcript';
    if (/resume|\bcv\b/i.test(hint)) return 'Resume/CV';
    let node = hostUp(el);
    for (let depth = 0; node && depth < 6; depth++, node = hostUp(node)) {
      // A file name already shown next to the slot ("My Resume.pdf") is not its label.
      const heads = [...node.querySelectorAll('label, legend, [class*="label" i], [class*="title" i], [id*="label" i], h3, h4, p, span, div')]
        .filter((c) => c !== node && !c.querySelector('input, button') && c.childElementCount < 3).map(textOf).filter((t) => t.length < 80 && FILE_KIND.test(t) && !FILENAME.test(t));
      if (heads.length) return stripReq(heads[0]);
    }
    return '';
  }
  // A photo slot ("Upload profile image", accept=".png,.jpg"): never the résumé's place. SmartRecruiters
  // took the résumé PDF there (rejected: "format not supported") because the label said "upload".
  const IMAGE_EXT = /^\.(bmp|gif|jfif|jpe?g|png|tiff?|webp|svg|heic|heif|avif|ico)$/;
  const acceptList = (el) => (el.getAttribute('accept') || '').toLowerCase().split(',').map((t) => t.trim()).filter(Boolean);
  const imageOnly = (el) => { const a = acceptList(el); return a.length > 0 && a.every((t) => /^image\//.test(t) || IMAGE_EXT.test(t)); };
  const takesPdf = (el) => { const a = acceptList(el); return !a.length || a.some((t) => t === '.pdf' || t === 'application/pdf' || t === '*/*' || t === 'application/*' || t === '*'); };
  const photoSlot = (el) => imageOnly(el) || (/\b(photo|picture|avatar|headshot|profile (image|pic|picture)|image)\b/i.test(`${el.id} ${el.name} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`.replace(/[_-]/g, ' ')) && !/resume|\bcv\b|cover|transcript/i.test(`${el.id} ${el.name} ${el.getAttribute('aria-label') || ''}`));
  // Legal agreements and typed signatures, told apart by the control's own name or id (such as
  // legal.legalAcknowledgment*, ...ArbitrationAgreement, legal.legalAcknowledgmentName). Sent as
  // legal: true; the server then holds them for the user unless answers.json policy allows them.
  // Never a "legal." prefix alone: sponsorship radios and notice-period selects can carry it too.
  const LEGAL_CTL = /legal[-_.]?acknowledg|arbitration|signature|\be[-_]?sign(ature|ed)?\b/i;
  const legalCtl = (el) => LEGAL_CTL.test(`${el.name || ''} ${el.id || ''}`);
  // A required box the page keeps disabled until a disclosure above it is scrolled to the end (an
  // EEO acknowledgment, say; only a real wheel scroll unlocks it). Returns that scroll box, or null.
  function scrollLock(el) {
    for (let n = el.parentElement, d = 0; n && d < 5 && n !== document.body; n = n.parentElement, d++) {
      for (const b of n.querySelectorAll('div, section, article, p')) {
        if (b.contains(el) || !(b.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
        const cs = getComputedStyle(b);
        if (/(auto|scroll)/.test(cs.overflowY) && b.scrollHeight > b.clientHeight + 8 && b.scrollTop + b.clientHeight < b.scrollHeight - 4) return b;
      }
    }
    return null;
  }
  const REQ = /[*✱]/;
  const isRequired = (el, label, container) => !!(el.required || el.getAttribute?.('aria-required') === 'true' ||
    REQ.test(container ? textOf(container).slice(0, 200) : '') || REQ.test(el.closest?.('label')?.textContent || '') ||
    (el.id && REQ.test(rootOf(el).querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent || '')) ||
    !!rootOf(el).host?.hasAttribute?.('required'));

  // ---------- field collection ----------
  const SITE_CHROME = 'nav, footer, [role="search"], [role="navigation"], [role="banner"], [role="contentinfo"], [role="menu"], #globalheader, #globalfooter, #ac-globalnav, #ac-globalfooter';
  const FILLED_ELS = new Set(); // elements ApplyPilot filled on this page (learning only trusts these + user edits)
  // What ApplyPilot's fill left showing, per element. Learning trusts a filled field only while it still
  // shows that value: a page that swaps it later (e.g. inside the Submit click) doesn't get its value learned.
  const SHOWN = new WeakMap();
  const markOurs = (f, shown) => { for (const e of [f.el, ...(f.group || [])]) { FILLED_ELS.add(e); SHOWN.set(e, String(shown ?? '')); } };
  let FIELDS = new Map(); let seq = 0; let KNOWN = new WeakSet(); let KNOWN_GROUPS = new Set();
  // Can the user see this field? A page can hide extra inputs (opacity 0, clipped, off-page) next to a
  // short visible form. Judged on what the user sees (the input, its label, or its box), since custom
  // radios and react-select keep the real input invisible on purpose. Sent as perceivable:false so the
  // server keeps sensitive answers (EEO, work status, transcript) out of fields nobody can see.
  let STYLE_HIDDEN = new Map();
  const SHOWN_STYLE = { hidden: false, opacity: 1 };
  const styleHidden = (n) => { const s = styleOf(n); return s.hidden || s.opacity < 0.1; }; // n or an ancestor makes it invisible
  // What n is drawn inside: the slot it is placed in, its parent, or the web component holding it.
  // assignedSlot is null for closed components, so their slots are looked up the way only extensions can.
  const shownIn = (n) => {
    if (slotOf(n)) return slotOf(n);
    let root = null; try { root = parentEl(n) && chrome.dom?.openOrClosedShadowRoot(parentEl(n)); } catch {}
    return (root && [...root.querySelectorAll('slot')].find((s) => s.assignedElements().includes(n))) || hostUp(n);
  };
  function styleOf(n) {
    if (!n || n === document.documentElement || n === document.body || nodeType(n) !== 1) return SHOWN_STYLE;
    if (STYLE_HIDDEN.has(n)) return STYLE_HIDDEN.get(n);
    const cs = getComputedStyle(n), up = styleOf(shownIn(n));
    let h = up.hidden || !/^(none|inset\(0(px|%)?( 0(px|%)?)*( round .*)?\))?$/.test(cs.clipPath || '') || /^rect/.test(cs.clip) || /opacity\((0|0?\.0\d*|\d(\.\d+)?%)\)/.test(cs.filter);
    if (!h && (cs.overflowX !== 'visible' || cs.overflowY !== 'visible')) { const r = n.getBoundingClientRect(); h = (cs.overflowX !== 'visible' && r.width < 2) || (cs.overflowY !== 'visible' && r.height < 2); }
    const s = { hidden: h, opacity: up.opacity * parseFloat(cs.opacity || '1') }; // faint boxes inside faint boxes add up
    STYLE_HIDDEN.set(n, s); return s;
  }
  // Past the right or bottom edge of everything the page can scroll to, and not inside a scrolling box.
  function outOfReach(n, r) {
    const d = document.documentElement, b = document.body;
    const clipX = [d, b].some((e) => e && /hidden|clip/.test(getComputedStyle(e).overflowX));
    if (r.left + scrollX < (clipX ? innerWidth : Math.max(innerWidth, d.scrollWidth)) && r.top + scrollY < Math.max(innerHeight, d.scrollHeight, b?.scrollHeight || 0)) return false;
    for (let p = shownIn(n); p && p !== b; p = shownIn(p)) { const cs = getComputedStyle(p); if (/auto|scroll/.test(cs.overflowX + cs.overflowY)) return false; }
    return true;
  }
  const onScreen = (n) => {
    if (!n?.isConnected) return false;
    const r = n.getBoundingClientRect();
    if (r.width < 8 || r.height < 8 || r.right + scrollX <= 0 || r.bottom + scrollY <= 0 || outOfReach(n, r)) return false;
    // checkVisibility also sees through closed web components.
    return getComputedStyle(n).visibility !== 'hidden' && !styleHidden(n) && n.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) !== false;
  };
  const SHELL = '[class*="field" i], [class*="question" i], [class*="upload" i], fieldset, li';
  // The label or box only vouches for the input when nothing between them hides it. Sites restyle radios,
  // checkboxes, dropdowns and upload buttons. A real text box is always visible itself, and a hidden native
  // dropdown has a widget drawn in its place.
  const STAND_IN = '[role="combobox"], [role="button"], [aria-haspopup], [class*="select" i], [class*="dropdown" i], [class*="chosen" i]';
  const standIn = (e) => [...(e.parentElement?.querySelectorAll(STAND_IN) || [])].some((x) => x !== e && !x.contains(e) && onScreen(x));
  const boxShown = (e) => !styleHidden(e.parentElement) && onScreen(e.parentElement?.closest(SHELL) || e.parentElement);
  const vouched = {
    // An option's own label is the text its answer is matched to, so seeing the label is seeing the option.
    radio: (e) => onScreen(ownLabelEl(e)), checkboxes: (e) => onScreen(ownLabelEl(e)), checkbox: (e) => onScreen(ownLabelEl(e)),
    select: (e) => standIn(e) && boxShown(e),
    combobox: (e) => onScreen(e.closest('[class*="select__control"], [class*="select-shell"]')) || (standIn(e) && boxShown(e)),
    file: (e) => onScreen(e.labels?.[0]) || boxShown(e),
  };
  // Every option, not just one: a visible "Prefer not to say" must not vouch for hidden ones.
  const perceivable = (f) => (f.group || [f.el]).every((e) => onScreen(e) || !!vouched[f.type]?.(e));
  function register(f) { f.id = `f${++seq}`; if (!perceivable(f)) f.perceivable = false; FIELDS.set(f.id, f); KNOWN.add(f.el); for (const e of f.group || []) KNOWN.add(e); return f; }
  // A nameless radio's group: the smallest box around it holding other nameless radios.
  function namelessRadios(el) {
    for (let n = el.parentElement, d = 0; n && d < 6; n = n.parentElement, d++) {
      const rs = [...n.querySelectorAll('input[type="radio"]:not([name]), input[type="radio"][name=""]')];
      if (rs.length > 1) return rs;
      if (n.matches('fieldset, [role="radiogroup"], form')) break;
    }
    return [el];
  }
  // A rich-text box (contenteditable) stands in for a textarea; its text is what it shows.
  const fieldText = (f) => (f.rich ? textOf(f.el) : f.el.value || '');

  // Not part of the application: site chrome (global nav search, menus, page footer; a nav or footer
  // INSIDE a form or dialog is, since consent boxes live in form footers), captcha response boxes,
  // and CSS-only menu toggles (a "menustate" checkbox).
  function pageNoise(el, type) {
    const chromeZone = closestDeep(el, `${SITE_CHROME}, header`);
    if (chromeZone && !closestDeep(hostUp(chromeZone), 'main, form, [role="main"], [role="dialog"]')) return true;
    if (/g-recaptcha-response|h-captcha-response|cf-turnstile-response/i.test(`${el.id} ${el.name}`)) return true;
    return type === 'checkbox' && /(^|[-_ ])(menustate|menu-?toggle|nav-?toggle|navtoggle|hamburger|drawer-?toggle)([-_ ]|$)|nav-?menustate/i.test(`${el.id} ${el.name} ${el.className}`);
  }

  // fresh=true starts over; fresh=false returns only fields that weren't there on the last pass
  // (e.g. Greenhouse shows "Race" only after "Hispanic/Latino" is answered).
  function collectFields(fresh = true) {
    if (fresh) { FIELDS = new Map(); seq = 0; KNOWN = new WeakSet(); KNOWN_GROUPS = new Set(); }
    STYLE_HIDDEN = new Map();
    const startSeq = seq;
    const seenGroups = KNOWN_GROUPS;
    for (const el of deepAll('input, select, textarea, button[aria-haspopup="listbox"]')) {
      if (inPanel(el) || KNOWN.has(el)) continue;
      const tag = el.tagName; const type = (el.getAttribute('type') || '').toLowerCase();
      if (tag === 'INPUT' && ['hidden', 'submit', 'button', 'reset', 'image', 'search', 'password'].includes(type)) continue;
      if (el.disabled || el.closest?.('fieldset[disabled]')) {
        // Disabled controls are skipped, except a required, unticked box locked behind a disclosure
        // the user must scroll: it goes to Needs you (never to the server), so it isn't silently missed.
        if (type !== 'checkbox' || !el.disabled || el.checked || !el.required || pageNoise(el, type) || !scrollLock(el)) continue;
        const own = clean(ownLabelEl(el)?.innerText || el.getAttribute('aria-label') || el.value);
        register({ el, type: 'checkbox', label: stripReq(own), required: true, filled: false, locked: true });
        continue;
      }
      if (pageNoise(el, type)) continue;
      // Read-only text boxes (file-name displays, date pickers) can't be typed into. Keep them so a
      // required empty one still shows up under "Needs you"; read-only comboboxes open on click, so they stay normal.
      const readOnlyBox = el.readOnly && type !== 'file' && el.getAttribute('role') !== 'combobox' && !el.getAttribute('aria-haspopup');
      // Login / identity codes are the user's to type. Never touch them.
      if (/pin-?code|\botp\b|one-?time|verif(y|ication)[-_ ]?code/i.test(`${el.id} ${el.name} ${el.className}`)) continue;
      // Some sites set autocomplete="one-time-code" on Address, City and Zip just to block browser
      // autofill. For that attribute alone, the label decides.
      const otcAttr = /one-time-code/i.test(el.getAttribute('autocomplete') || '');
      if (otcAttr) { const lab = labelFor(el); if (!lab || (/\bcode\b|\bpin\b|\botp\b|passcode|verif|one[- ]?time/i.test(lab) && !/postal|zip|area code|country code|dial(ing)? code|phone code/i.test(lab))) continue; }
      // react-select / custom widgets keep a dummy input for validation: aria-hidden, not focusable.
      if (type !== 'file' && (el.getAttribute('aria-hidden') === 'true' || (el.tabIndex === -1 && !el.getAttribute('role') && tag === 'INPUT' && !['radio', 'checkbox'].includes(type)))) continue;
      if (type === 'file') {
        const container = el.closest('[class*="field" i], [class*="upload" i], [data-automation-id*="file" i], li, fieldset, div') || el.parentElement;
        // Files already attached often show only in a disabled input's value or a "Remove x.pdf" button
        // label, in the slot's own group, so look there too. Kept tight: a wider box would see
        // the résumé from the slot next door.
        const slot = el.parentElement?.closest('[role="group"], fieldset, [class*="upload" i], [class*="attachment" i], [data-automation-id*="file" i]') || container;
        const attached = [...slot.querySelectorAll('input:not([type=file])')].map((i) => i.value)
          .concat([...slot.querySelectorAll('[aria-label], [title]')].map((x) => x.getAttribute('aria-label') || x.getAttribute('title')), textOf(slot)).join(' ');
        // Photo slots get their own name, which no server rule fills (it used to read "Upload profile
        // image" and get the résumé). A required one shows under Needs you.
        const photo = photoSlot(el);
        const label = photo ? 'Profile photo' : fileLabel(el) || labelFor(el) || labelFor(container);
        register({ el, type: 'file', label, photo: photo || undefined, required: isRequired(el, label, container),
          filled: el.files?.length > 0 || FILLED_ELS.has(el) || FILENAME.test(textOf(container)) || FILENAME.test(attached) });
        continue;
      }
      if (!visible(el) && !(type === 'radio' || type === 'checkbox')) continue;
      if (tag === 'BUTTON') {
        const label = labelFor(el, { group: true }) || labelFor(el);
        const cur = textOf(el);
        // A phone dial-code picker ("US +1" beside the phone box) is not the phone number: comparing
        // it to the answers raised a false "needs you". It keeps the page's default.
        if (/^([A-Z]{2,3}\s*)?\+\d{1,4}$/.test(cur) || /\b(country code|dial(ing)? code|calling code)\b/i.test(el.getAttribute('aria-label') || '')) continue;
        register({ el, type: 'listbox', label, required: isRequired(el, label, el.closest('[data-automation-id^="formField"]')), filled: !!cur && !/^select( one)?$/i.test(cur), current: cur });
        continue;
      }
      if (type === 'radio' || type === 'checkbox') {
        // The hidden checkbox inside an Ashby yes/no pair holds that pair's answer: it is not a question
        // of its own. Ticking it by script turned "No" into "Yes" on a second fill.
        if (type === 'checkbox' && yesNoPair(el.parentElement)) continue;
        const name = el.name || '';
        // Radios without a name (React forms that track the choice themselves) are grouped by the box
        // holding them; nameless checkboxes stay single (each is its own consent or option).
        const group = name ? [...rootOf(el).querySelectorAll(`input[type="${type}"][name="${CSS.escape(name)}"]`)] : type === 'radio' ? namelessRadios(el) : [el];
        if (name && seenGroups.has(rootOf(el) === document ? type + name : group[0])) continue;
        if (name) seenGroups.add(rootOf(el) === document ? type + name : group[0]);
        const optLabel = (r) => clean(ownLabelEl(r)?.innerText || r.getAttribute('aria-label') || r.value);
        if (!group.some(visible) && !group.some((r) => visible(r.closest('label') || r.parentElement))) continue;
        if (type === 'checkbox' && group.length === 1) {
          const own = optLabel(el); const q = labelFor(el, { group: true });
          register({ el, type: 'checkbox', label: stripReq(q && q !== own ? `${q} ${own}` : own), required: isRequired(el, own), filled: el.checked, legal: legalCtl(el) || undefined });
        } else {
          const label = labelFor(group[0], { group: true });
          // The required mark sits on the question, not on an option's <li> (Lever: "…? ✱"). Use the
          // question's own box when it holds only this group, so another question's * can't leak in.
          const qbox = group[0].closest('[class*="question" i], fieldset, [role="radiogroup"], [role="group"]');
          const ownBox = qbox && [...qbox.querySelectorAll('input, select, textarea')].every((c) => group.includes(c)) ? qbox : null;
          register({ el: group[0], group, type: type === 'radio' ? 'radio' : 'checkboxes', label, options: group.map(optLabel),
            required: group.some((r) => r.required) || isRequired(group[0], label, ownBox || group[0].closest('fieldset, [class*="question" i], li, div')), filled: group.some((r) => r.checked) });
        }
        continue;
      }
      if (tag === 'SELECT') {
        const label = labelFor(el);
        const options = [...el.options].map((o) => clean(o.text)).filter(Boolean);
        register({ el, type: 'select', label, options, required: isRequired(el, label), filled: el.selectedIndex > 0 && !!el.value });
        continue;
      }
      if (el.getAttribute('role') === 'combobox' || el.closest('[class*="select__control"]')) {
        const label = labelFor(el);
        const f = { el, type: 'combobox', label, required: isRequired(el, label), reactSelect: !!el.closest('[class*="select__"]') };
        // A bare dial code ("+1") in a phone block's Country is mirrored there by the phone widget
        // without setting the form's value (Greenhouse: "Country: Select a country" on submit), so it
        // never counts as filled: it is picked for real, which is harmless if it was real.
        f.filled = !!currentValue(f) && !dialOnly(f);
        register(f);
        continue;
      }
      const label = labelFor(el);
      // Add-to-list inputs (skill/tag chips) add entries and must stay empty, so they are never "required
      // and still empty" even when the page marks them required.
      const chipAdder = /^add (a |an |another )?(new )?(skill|tag|keyword|language|certification|interest)s?\b|\b(type|press enter) to add\b/i.test(label);
      register({ el, type: tag === 'TEXTAREA' ? 'textarea' : 'text', label, required: chipAdder ? false : isRequired(el, label), filled: !!el.value?.trim(), maxLength: el.maxLength > 0 ? el.maxLength : undefined,
        // otcAttr here means an autofill blocker (real code boxes were skipped above): don't pass it on as a hint.
        autocomplete: otcAttr ? undefined : el.getAttribute('autocomplete') || undefined, readonly: readOnlyBox || undefined, legal: legalCtl(el) || undefined });
    }
    // ARIA radio groups with no <input> (role="radio" divs or buttons): picked like button pairs.
    for (const r of deepAll('[role="radio"]')) {
      // Wrappers around real radio inputs (already collected above) are not a second question.
      if (r.tagName === 'INPUT' || r.tagName === 'LABEL' || inPanel(r) || KNOWN.has(r) || !visible(r) || r.querySelector('input, select, textarea')) continue;
      const box = r.closest('[role="radiogroup"]') || r.parentElement; if (!box || seenGroups.has(box) || box.querySelector('input[type="radio"], input[type="checkbox"]')) continue;
      const opts = [...box.querySelectorAll('[role="radio"]')].filter((x) => x.tagName !== 'INPUT' && visible(x) && !KNOWN.has(x));
      if (opts.length < 2 || pageNoise(box, '')) continue;
      seenGroups.add(box);
      const label = labelFor(box, { group: true });
      const optTexts = opts.map((o) => textOf(o) || clean(o.getAttribute('aria-label')));
      // Self-rating scales ("Python Skill Proficiency", 1-Beginner..5-Expert) are the
      // user's own judgment: never filled, so not collected.
      if (/\b(proficiency|skill level|self[- ]?rating|rate (your|yourself))\b/i.test(label) || optTexts.filter((t) => /\b(beginner|novice|basic|intermediate|proficient|advanced|expert)\b/i.test(t)).length >= 2) continue;
      register({ el: box, group: opts, type: 'buttons', label, options: optTexts,
        required: box.getAttribute('aria-required') === 'true' || isRequired(box, label, box.parentElement), filled: opts.some(isOnBtn) });
    }
    // Rich-text boxes (contenteditable editors) used as long answers.
    for (const el of deepAll('[contenteditable]:not([contenteditable="false"])')) {
      if (inPanel(el) || KNOWN.has(el) || !el.isContentEditable || !visible(el) || pageNoise(el, '')) continue;
      if (el.parentElement?.closest('[contenteditable]:not([contenteditable="false"])')) continue; // the editor, not its paragraphs
      const label = labelFor(el);
      register({ el, type: 'textarea', rich: true, label, required: el.getAttribute('aria-required') === 'true' || isRequired(el, label), filled: !!textOf(el) });
    }
    // Ashby-style yes/no button pairs. Ashby also keeps the answer in a hidden checkbox in the same box
    // (skipped above as a field): it only backs up the buttons' own state (onButton).
    for (const btn of deepAll('button')) {
      if (inPanel(btn) || KNOWN.has(btn) || !/^yes$/i.test(textOf(btn)) || !visible(btn)) continue;
      const box = btn.parentElement; if (!box || seenGroups.has(box)) continue;
      const btns = yesNoPair(box); if (!btns) continue;
      seenGroups.add(box);
      const label = labelFor(box, { group: true });
      const stateBox = box.querySelector(':scope > input[type="checkbox"]') || undefined;
      register({ el: box, group: btns, type: 'buttons', label, options: btns.map(textOf), required: isRequired(box, label, box.parentElement),
        stateBox, filled: !!onButton(btns, stateBox) });
    }
    markRepeated();
    return [...FIELDS.values()].filter((f) => Number(f.id.slice(1)) > startSeq);
  }

  // Repeated rows (work history, languages, education): fields of one type that share a label get a
  // short `context` naming their row, so the server and AI can tell them apart. The label stays as is,
  // so label rules still match. Repeated fields are never learned: one row's answer is not every row's.
  // Wire contract: `context` = "<inner names, >row name>", always ending with the row name, so a row
  // number comes last ("Start Date, Employment 2", "Education 1"), at most 100 chars, names only (the
  // server reads the section from it). `rowValues` = up to two filled neighbours in that row
  // ("Employer: Acme; Job Title: Founder"), page data for the AI only, never for rules.
  const rowName = (n) => {
    if (n.tagName === 'FIELDSET') return textOf(n.querySelector(':scope > legend'));
    if (!/^(group|region|listitem|radiogroup)$/.test(n.getAttribute('role') || '')) return '';
    return n.getAttribute('aria-label') || (n.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map((id) => textOf(document.getElementById(id))).join(' ');
  };
  const tidyRow = (t) => clean(t).replace(/^(edit|add|update)\s+/i, '');
  function markRepeated() {
    const by = new Map(); const byEl = new Map();
    for (const f of FIELDS.values()) {
      f.repeated = undefined; f.context = undefined; f.rowValues = undefined; byEl.set(f.el, f);
      const k = `${f.type}|${f.label.toLowerCase()}`; if (f.label) (by.get(k) || by.set(k, []).get(k)).push(f);
    }
    for (const twins of by.values()) {
      if (twins.length < 2) continue;
      // One box the person can see plus hidden copies of it: not rows. Only the copies are marked.
      const copies = twins.filter((f) => f.perceivable === false);
      if (copies.length === twins.length - 1) { for (const f of copies) { f.repeated = true; f.context = `${f.label.slice(0, 90)} 2`; } continue; }
      // Nearest box holding every twin: what sits between it and a field tells the rows apart.
      let top = twins[0].el.parentElement; while (top && !twins.every((t) => top.contains(t.el))) top = top.parentElement;
      const rowBox = (f) => { let r = f.el; for (let n = f.el.parentElement; n && n !== top; n = n.parentElement) { if (twins.some((t) => t !== f && n.contains(t.el))) break; r = n; } return r; };
      const rows = twins.map(rowBox); const distinct = [...new Set(rows)]; let section;
      const num = (i) => distinct.indexOf(rows[i]) + 1;
      const info = twins.map((f, i) => {
        f.repeated = true;
        const names = []; let named = null;
        for (let n = f.el.parentElement; n && n !== top && names.length < 3; n = n.parentElement) {
          const t = tidyRow(rowName(n));
          if (t && t.length < 80 && t.toLowerCase() !== f.label.toLowerCase() && !names.includes(t)) { names.push(t); named = n; }
        }
        if (!names.length) { // unlabelled rows: the section's name (group label, else the heading above) + the row number
          const g = top?.closest?.('[role="group"][aria-label], [role="region"][aria-label], fieldset');
          section ??= (g && tidyRow(rowName(g))) || textOf([...document.querySelectorAll('h2, h3, h4, legend')]
            .filter((h) => !inPanel(h) && h.compareDocumentPosition(distinct[0]) & Node.DOCUMENT_POSITION_FOLLOWING).pop()).slice(0, 60) || '';
          names.push(`${section || f.label} ${num(i)}`);
        }
        return { names, named }; // names: innermost first, so the row name (and number) comes last
      });
      // Same name on every row ("Reference", "Reference"): number the rows.
      const count = new Map(); for (const x of info) { const w = x.names.join(', '); count.set(w, (count.get(w) || 0) + 1); }
      twins.forEach((f, i) => {
        const { names, named } = info[i];
        let where = names.join(', ');
        if (count.get(where) > 1 && !/\d$/.test(where)) where = `${where} ${num(i)}`;
        where = where.slice(-100);
        // Up to two filled neighbours in the row (which employer a Job Description belongs to).
        const box = named || rows[i]; const mine = new Set([f.el, ...(f.group || [])]);
        const vals = box === f.el ? [] : [...box.querySelectorAll('input, select, textarea')]
          .filter((x) => !mine.has(x) && byEl.get(x)?.label && !/^(month|year|day|date)$/i.test(byEl.get(x).label) && byEl.get(x).label.toLowerCase() !== f.label.toLowerCase())
          .map((x) => [byEl.get(x).label, x.tagName === 'SELECT' ? (x.selectedIndex > 0 ? x.options[x.selectedIndex]?.text : '') : /^(radio|checkbox|file)$/.test(x.type) ? '' : x.value, x.tagName === 'SELECT'])
          .filter(([, v]) => clean(v)).sort((a, b) => a[2] - b[2]) // typed text ("Employer: Acme") before picked dates
          .slice(0, 2).map(([l, v]) => `${l.slice(0, 30)}: ${clean(v).slice(0, 40)}`);
        f.context = where;
        if (vals.length) f.rowValues = vals.join('; ').slice(0, 100);
      });
    }
  }

  // Only a field's own option list: the one it names (aria-controls/owns), else the list inside its
  // own wrapper (a wrapper holding no other dropdown). A list another field left open never counts.
  const OPT = '[class*="select__option"], [id*="-option-"], [role="option"]';
  function fieldList(el) {
    const ctrl = el.closest('[class*="select__control"]') || el;
    for (const id of `${el.getAttribute('aria-controls') || ''} ${el.getAttribute('aria-owns') || ''}`.split(/\s+/).filter(Boolean)) {
      const l = byId(el, id); if (l && l.querySelector(OPT)) return l;
    }
    for (let n = el.parentElement, d = 0; n && d < 6 && n !== document.body; n = n.parentElement, d++) {
      if ([...n.querySelectorAll('[role="combobox"], [class*="select__control"]')].some((c) => c !== el && c !== ctrl && !ctrl.contains(c))) return null;
      if (n.querySelector(OPT)) return n;
    }
    return null;
  }
  const live = (o) => visible(o) && getComputedStyle(o).pointerEvents !== 'none' && +getComputedStyle(o.closest('[role="listbox"]') || o).opacity > 0.05;

  // Open a react-select / Workday dropdown just long enough to read its options.
  async function readOptions(f) {
    try {
      if (f.type === 'combobox' && f.reactSelect) {
        f.el.focus(); key(f.el, 'ArrowDown');
        const read = () => [...(fieldList(f.el) || document).querySelectorAll('[class*="select__option"], [id*="-option-"]')].filter(live).map(textOf).filter(Boolean);
        await waitFor(() => read().length, 600, 25);
        const opts = read();
        key(f.el, 'Escape'); f.el.blur();
        return [...new Set(opts)];
      }
      if (f.type === 'listbox') {
        press(f.el);
        const read = () => [...document.querySelectorAll('[role="listbox"] [role="option"], [data-automation-id="promptOption"]')].map(textOf).filter(Boolean);
        await waitFor(() => read().length, 800, 30);
        const opts = read();
        key(document.activeElement || f.el, 'Escape'); await sleep(100);
        if (document.querySelector('[role="listbox"] [role="option"]')) press(f.el);
        return [...new Set(opts)];
      }
    } catch { /* fall through */ }
    return [];
  }

  // ---------- per-site method memory ----------
  // Which input method worked for each site + field ("scripted" or "trusted"), so the next fill on
  // that site skips the attempts that fail. Stored in the extension, never on the page.
  // v2: entries are written only after the page itself confirms the value (the v1 store could
  // record a method that merely displayed the value, so it is ignored and dropped).
  let METHODS = {};
  const methodKey = (f) => `${location.hostname}|${f.type}|${f.label.toLowerCase().slice(0, 80)}`;
  async function loadMethods() {
    try { METHODS = (await chrome.storage.local.get('methods2')).methods2 || {}; chrome.storage.local.remove('methods').catch?.(() => {}); } catch { METHODS = {}; }
  }
  function remember(k, how) { if (METHODS[k] === how) return; METHODS[k] = how; chrome.storage.local.set({ methods2: METHODS }).catch?.(() => {}); }

  // ---------- apply ----------
  const fileCache = {};
  let currentCompany = '';
  async function getFile(kind) {
    fileCache[kind] ??= api(`/file/${kind}?company=${encodeURIComponent(currentCompany)}`);
    const { name, base64 } = await fileCache[kind];
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    return new File([bytes], name, { type: 'application/pdf' });
  }
  const matchOpt = (els, value, textFn = textOf) => {
    const v = clean(value).toLowerCase();
    // "United States" must never land on "United States Minor Outlying Islands" / "... Virgin Islands",
    // which sort first in country and dial-code lists.
    const ok = /^united states\b/.test(v) ? (e) => !/minor outlying|virgin islands/.test(clean(textFn(e)).toLowerCase()) : () => true;
    return els.find((e) => clean(textFn(e)).toLowerCase() === v) || els.find((e) => ok(e) && clean(textFn(e)).toLowerCase().startsWith(v)) || els.find((e) => ok(e) && clean(textFn(e)).toLowerCase().includes(v));
  };

  // A value for a native date/month input, in the ISO form the input takes. Never invents a day.
  const MON = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  function toInputDate(v, type) {
    const s = clean(v), p = (n) => String(n).padStart(2, '0'); let m;
    if (type === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    if (type === 'month' && /^\d{4}-\d{2}$/.test(s)) return s;
    if (type === 'month' && (m = s.match(/^(\d{4})-(\d{2})-\d{2}$/))) return `${m[1]}-${m[2]}`;
    if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/))) return type === 'month' ? `${m[3]}-${p(m[1])}` : `${m[3]}-${p(m[1])}-${p(m[2])}`;
    if (type === 'month' && (m = s.match(/^(\d{1,2})\/(\d{4})$/))) return `${m[2]}-${p(m[1])}`;
    if (type === 'month' && (m = s.match(/^([a-z]{3,})\.?,? (\d{4})$/i)) && MON.includes(m[1].slice(0, 3).toLowerCase())) return `${m[2]}-${p(MON.indexOf(m[1].slice(0, 3).toLowerCase()) + 1)}`;
    if (type === 'date' && (m = s.match(/^([a-z]{3,})\.? (\d{1,2}),? (\d{4})$/i)) && MON.includes(m[1].slice(0, 3).toLowerCase())) return `${m[3]}-${p(MON.indexOf(m[1].slice(0, 3).toLowerCase()) + 1)}-${p(m[2])}`;
    return null;
  }

  // Whole class words only: "inactive" or "unselected" must not read as on.
  const isOnBtn = (x) => x.getAttribute('aria-pressed') === 'true' || x.getAttribute('aria-checked') === 'true' || /(?:^|[\s_-])(active|selected|checked)(?:$|[\s_-])/i.test(x.className);
  // A Yes/No button pair: the box's own buttons, when they include a Yes and a No.
  function yesNoPair(box) {
    if (!box?.querySelectorAll) return null;
    const btns = [...box.querySelectorAll(':scope > button')]; const texts = btns.map(textOf);
    return texts.some((t) => /^yes$/i.test(t)) && texts.some((t) => /^no$/i.test(t)) ? btns : null;
  }
  // The button that is on in a group, or null. The buttons decide (aria-pressed, an "active" class).
  // Only when they carry no state at all does a ticked backing checkbox (Ashby's) mean "Yes"; an
  // unticked one can't tell "No" from unanswered, so it never counts.
  function onButton(btns, stateBox) {
    const on = btns.find(isOnBtn); if (on) return on;
    if (!stateBox?.checked || btns.some((b) => b.hasAttribute('aria-pressed'))) return null;
    return btns.find((b) => /^yes$/i.test(textOf(b))) || null;
  }

  // Did the field keep what we typed? Input masks reformat ("555-555-0100" -> "(555) 555-0100",
  // "+1 555…"), and maxlength can cut it, so compare letters and digits only.
  function sameText(shown, wanted, el) {
    const a = String(shown ?? '').toLowerCase().replace(/[^a-z0-9]/g, ''), b = String(wanted ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (a === b) return true;
    if (!a || !b) return false;
    if (el?.maxLength > 0 && String(shown).length >= el.maxLength && b.startsWith(a)) return true;
    return (a.endsWith(b) || b.endsWith(a)) && Math.abs(a.length - b.length) <= 2; // country code added or dropped
  }

  let trustedErr = '';
  // Real input needs the tab in front: a background tab isn't drawn, so the point check below and the
  // debugger's hit test both see the wrong thing (every dropdown came back "something else is on top
  // of it" when several tabs filled at once). The background decides, and brings the
  // tab to the front only for a fill the user started. Once it says no, BG_TAB holds its message and
  // the rest of this fill sends no real input; those fields are reported once, together (fillThisFrame).
  let BG_TAB = '';
  // apActing > 0 while ApplyPilot sends real (isTrusted) input, so the learn/touched listeners don't
  // mistake our own clicks for the user's.
  let apActing = 0;
  const trustedSend = async (msg) => {
    if (BG_TAB && msg.action !== 'detach') { trustedErr = BG_TAB; return { ok: false, error: BG_TAB, background: true }; }
    apActing++;
    try {
      const r = await (IS_TOP ? bg({ type: 'trusted', ...msg }).catch((e) => ({ ok: false, error: e.message })) : Promise.resolve({ ok: false, error: 'not top frame' }));
      if (r?.background && r.error) BG_TAB = String(r.error);
      if (!r?.ok) trustedErr = r?.error || 'failed';
      return r;
    } finally { setTimeout(() => apActing--, 0); }
  };
  // The same while ApplyPilot sets a value by script: el.click() on a radio or checkbox makes the
  // browser fire real (isTrusted) input/change events, which must not count as the user touching it.
  const applyAsUs = async (f, a) => { apActing++; try { return await apply(f, a); } finally { setTimeout(() => apActing--, 0); } };
  // A real click lands on whatever is at the point, so check first that the point shows the intended
  // control (or its label) and nothing that sends the form, follows a link or crosses into a frame.
  // The background repeats the danger check in an isolated world right before the press.
  function clickPointProblem(target, x, y) {
    let hit = document.elementFromPoint(x, y);
    if (!hit) return 'nothing is there';
    if (inPanel(hit)) return 'the ApplyPilot panel covers it';
    // Into open shadow roots: the document only reports the component's host.
    for (let i = 0; i < 8 && hit.shadowRoot; i++) { const inner = hit.shadowRoot.elementFromPoint(x, y); if (!inner || inner === hit) break; hit = inner; }
    const link = closestDeep(hit, 'a[href], area[href]');
    if (link && !/^(#|javascript:)/i.test(link.getAttribute('href') || '')) return 'a link';
    if (closestDeep(hit, 'iframe, frame, object, embed')) return 'an embedded frame';
    const ctl = closestDeep(hit, 'button, input, [role="button"]');
    if (ctl && ctl !== target && (isSubmitCtl(ctl) || (ctl.type === 'submit' && ctl.form) || SENDS.test(ctl.innerText || ctl.value || ''))) return 'a submit button';
    const labels = [...(target.labels || [])];
    const inside = target === hit || containsDeep(target, hit) || labels.some((l) => containsDeep(l, hit)) ||
      (hit !== document.body && hit !== document.documentElement && containsDeep(hit, target) && hit.getBoundingClientRect().width < target.getBoundingClientRect().width * 3 + 40);
    return inside ? '' : 'something else is on top of it';
  }
  // Where the words of a label are (its first text outside a link), for widgets that only take a
  // real click on the option's text (some radios ignore clicks on the circle).
  function textPoint(n) {
    const w = document.createTreeWalker(n, NodeFilter.SHOW_TEXT, { acceptNode: (t) => (t.textContent.trim() && !t.parentElement?.closest('a') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP) });
    const t = w.nextNode(); if (!t) return null;
    const rg = document.createRange(); rg.selectNodeContents(t);
    const rc = [...rg.getClientRects()].find((x) => x.width > 2 && x.height > 2);
    return rc ? { x: Math.round(rc.left + Math.min(rc.width / 2, 24)), y: Math.round(rc.top + rc.height / 2) } : null;
  }
  async function trustedClick(target, pointOf) {
    if (!IS_TOP || !target) return false;
    if (BG_TAB) { trustedErr = BG_TAB; return false; }
    // A hidden page can't be point-checked: ask the background first (it may bring the tab to the front).
    if (document.visibilityState !== 'visible' && !(await trustedSend({ action: 'front' }))?.ok) return false;
    // Instant scroll, then wait until the element stops moving (smooth-scroll pages) before clicking.
    target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    let r = target.getBoundingClientRect();
    for (let i = 0; i < 20; i++) { await sleep(40); const n = target.getBoundingClientRect(); if (Math.abs(n.top - r.top) < 1 && Math.abs(n.left - r.left) < 1) { r = n; break; } r = n; }
    const at = pointOf?.(target);
    const x = at ? at.x : Math.round(r.left + r.width / 2), y = at ? at.y : Math.round(r.top + r.height / 2);
    const bad = clickPointProblem(target, x, y);
    if (bad) { trustedErr = `${bad}: set it by hand`; return false; }
    const res = await trustedSend({ action: 'click', x, y });
    return !!res?.ok;
  }
  // A radio or checkbox that ignored the scripted click: a real click on its label's words first
  // (some React forms register only that), then on the control itself.
  async function realTick(input, target) {
    const lab = ownLabelEl(input);
    if (lab && visible(lab)) { await trustedClick(lab, textPoint); if (await waitFor(() => input.checked, 300, 20)) return true; }
    if (target !== lab || !lab) { await trustedClick(target); await waitFor(() => input.checked, 300, 20); }
    return input.checked;
  }

  async function apply(f, a) {
    const el = f.el;
    trustedErr = ''; // per field: a reason from an earlier field must not show up on this one
    if (a.file) {
      // Never a résumé into a photo slot or a box whose accept list leaves PDFs out.
      if (f.photo || !takesPdf(el)) throw new Error('this upload takes images or other formats, not your résumé: left alone');
      const file = await getFile(a.file);
      // The upload widget's own box, found BEFORE the change: many widgets replace the input on upload.
      const scope = el.closest('[class*="upload" i], [class*="attachment" i], [data-automation-id*="file" i], [class*="field" i], fieldset') || el.parentElement?.parentElement;
      const BUSY = /\b(uploading|scanning|reading|parsing|processing|analy[sz]ing)\b/i;
      const busyBefore = !!scope && BUSY.test(textOf(scope)); // static copy ("by uploading you agree…") proves nothing
      const dt = new DataTransfer(); dt.items.add(file); el.files = dt.files;
      el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
      // Wait out the widget's upload/parse ("Uploading…", "Scanning…") instead of a fixed sleep, so the
      // parser can't overwrite fields filled after it, and a re-rendered slot isn't uploaded again.
      await sleep(150);
      if (scope?.isConnected && !busyBefore) await waitFor(() => !scope.isConnected || !BUSY.test(textOf(scope)), 20000, 200);
      return file.name;
    }
    const value = a.value;
    switch (f.type) {
      case 'text': case 'textarea': {
        if (f.rich) {
          // Editors take typed input: select what is there, insert the answer, then real typing if
          // the editor ignored the scripted insert.
          const put = () => { el.focus(); const sel = getSelection(); sel?.selectAllChildren?.(el); };
          put(); document.execCommand('insertText', false, String(value)); await sleep(60);
          if (!sameText(textOf(el), value) && IS_TOP) { put(); await trustedSend({ action: 'type', text: String(value) }); await sleep(80); }
          el.blur?.(); await sleep(40);
          if (!sameText(textOf(el), value)) throw new Error(`typed the answer but the box shows "${clean(textOf(el)).slice(0, 40)}"`);
          return value;
        }
        // Native date/month inputs only take ISO values; never invent a missing day.
        if (/^(date|month)$/.test(el.type)) {
          const v = toInputDate(value, el.type);
          if (!v) throw new Error(`"${clean(value).slice(0, 40)}" isn't a full ${el.type === 'month' ? 'month and year' : 'date'}: pick it by hand`);
          setValue(el, v); await sleep(30); el.blur?.();
          if (el.value !== v) throw new Error(`date "${clean(value).slice(0, 40)}" not accepted`);
          return v;
        }
        setValue(el, value); await sleep(30);
        // Controlled inputs that ignored the scripted value snap back, at once or when the box loses
        // focus (some React forms): retype it for real, select() first so it replaces.
        let real = false;
        const retype = async () => { real = true; el.focus(); el.select?.(); await trustedSend({ action: 'type', text: String(value) }); await sleep(60); };
        if (!sameText(el.value, value, el) && IS_TOP) await retype();
        el.blur?.(); await sleep(40);
        if (!sameText(el.value, value, el) && IS_TOP && !real) { await retype(); el.blur?.(); await sleep(40); }
        if (!sameText(el.value, value, el)) throw new Error(`typed "${clean(value).slice(0, 40)}" but the field kept "${clean(el.value).slice(0, 40)}"`);
        return value;
      }
      case 'select': {
        const opt = matchOpt([...el.options], value, (o) => o.text); if (!opt) throw new Error(`no option "${value}"`);
        setValue(el, opt.value); await sleep(30); el.blur?.(); await sleep(30); // React forms reset on blur, if at all
        if (el.value !== opt.value) throw new Error(`picked "${opt.text}" but the form reset it: pick it by hand`);
        return opt.text;
      }
      case 'radio': case 'checkboxes': {
        const optLabel = (r) => ownLabelEl(r)?.innerText || r.getAttribute('aria-label') || r.value;
        const r = matchOpt(f.group, value, optLabel); if (!r) throw new Error(`no option "${value}"`);
        const target = r.closest('label') && !visible(r) ? r.closest('label') : r;
        if (!r.checked) target.click();
        if (!(await waitFor(() => r.checked, 120, 20))) await realTick(r, target);
        if (!r.checked) throw new Error(`clicked "${clean(optLabel(r))}" but it didn't stay selected`);
        return clean(optLabel(r));
      }
      case 'checkbox': {
        if (f.locked) throw new Error('locked until you scroll the text above it to the end: tick it yourself');
        const target = visible(el) ? el : el.closest('label') || el;
        if (!el.checked) target.click();
        if (!(await waitFor(() => el.checked, 120, 20))) await realTick(el, target);
        if (!el.checked) throw new Error("couldn't tick the box");
        return 'checked';
      }
      case 'buttons': {
        const b = matchOpt(f.group, value); if (!b) throw new Error(`no button "${value}"`);
        // Yes/No toggles (Ashby) clear the answer when the button that is already on is pressed again.
        // So read the state first and press only when the wanted button is off. The real-click fallback
        // goes only to a group the scripted press left exactly as it was: one that reacted (a slow
        // re-render, a state we can't read) must not get a second press, which could clear it.
        const now = () => onButton(f.group, f.stateBox);
        const holds = () => now() === b && !f.group.some((x) => x !== b && isOnBtn(x));
        const sig = () => f.group.map((x) => `${x.className}|${x.getAttribute('aria-pressed')}|${x.getAttribute('aria-checked')}`).join(';') + (f.stateBox?.checked ? '+' : '-');
        if (!holds()) {
          const before = sig();
          press(b);
          if (!(await waitFor(holds, 400, 16)) && sig() === before) { await trustedClick(b); await waitFor(holds, 400, 16); }
        }
        if (!holds()) throw new Error(`"${value}" didn't stick${now() ? ` (it shows "${textOf(now())}")` : ''}`);
        return textOf(b);
      }
      case 'combobox': {
        // No intl-tel-input shortcut: on Greenhouse the phone's Country is its own react-select, and
        // picking the hidden intl-tel-input list only mirrors "+1" into it without setting the form
        // value ("Country: Select a country" on submit). Every combobox goes through its own widget.
        const ctrl = el.closest('[class*="select__control"]') || el;
        const box = comboBox(el);
        // react-select & co. render the chosen value in their own node: that node is written by the
        // widget, so seeing the value there proves the pick registered.
        const widgetShown = () => comboShown(box);
        // Plain comboboxes (Eightfold, Oracle) use the input itself as the display, so the
        // text we typed proves nothing: a scripted pick showed "Yes" while the form kept
        // "No". So we type only part of the option and require the FULL option text afterwards (only
        // the widget writes that), checked after blur, when widgets drop uncommitted drafts.
        const plain = !f.reactSelect && !box?.querySelector('[class*="single-value"], [class*="singleValue"], [class*="multi-value"]');
        const multi = !!box?.querySelector('[class*="value-container--is-multi"], [class*="multi-value"]');
        // Only this field's own list: the one it names (aria-controls/owns), else the list inside its
        // own wrapper (a wrapper holding no other dropdown). A list another field left open can't be picked.
        const ownList = () => fieldList(el);
        const options = () => [...(ownList() || document).querySelectorAll(OPT)].filter(live);
        const term = clean(String(value).replace(/\s*[+(].*$/, '')) || value; // "United States +1" -> "United States"
        const typed = plain ? (term.length <= 1 ? term : term.length <= 6 ? term.slice(0, term.length - 1) : term.slice(0, Math.ceil(term.length * 0.7))) : term;
        const want = () => (a.match && matchOpt(options(), a.match)) || matchOpt(options(), value) || matchOpt(options(), term);
        // A bare "+1" mirrored by the phone widget looks the same before and after a real pick, so the
        // display alone proves nothing there: it takes a real click on the option, or react-select's
        // own announcement ("option United States +1, selected.").
        const ambiguous = dialOnly(f);
        const liveSaid = (w) => { for (let n = ctrl.parentElement, d = 0; n && d < 4; n = n.parentElement, d++) { const lg = n.querySelector('[role="log"]'); if (lg) { const t = clean(lg.textContent).toLowerCase(); return t.includes(w) && /\bselected\b/.test(t); } } return false; };
        const confirm = async (o, real) => {
          const optText = clean(textOf(o)), w = optText.toLowerCase();
          if (!plain) {
            // The value the widget shows must be the option we clicked (or its tail: "+1" for
            // "United States +1"), never just whatever was there before.
            const shows = () => {
              const vals = widgetShown().toLowerCase().split('; ').map(clean).filter(Boolean);
              return vals.some((s) => s === w || (!multi && (w.endsWith(` ${s}`) || w.startsWith(`${s} `))));
            };
            if (!(await waitFor(shows, 700, 25))) return null;
            if (ambiguous && !real && !liveSaid(w)) return null;
            if (multi) close(); // multi-selects keep their menu open after a pick
            return optText;
          }
          await sleep(80); if (document.activeElement === el) el.blur(); await sleep(150);
          const v = clean(el.value).toLowerCase(), t = clean(typed).toLowerCase();
          const ok = !!v && v !== t && (v === w || v.includes(w) || (w.includes(v) && v.length > t.length)) && el.getAttribute('aria-invalid') !== 'true';
          return ok ? clean(el.value) : null;
        };
        const close = () => { if (el.getAttribute('aria-expanded') === 'true') key(el, 'Escape'); };
        const reset = () => { if (plain) { setValue(el, ''); key(el, 'Escape'); el.blur(); } else close(); };
        const mkey = methodKey(f);
        // Site-wide default for this widget kind: one dropdown needing real clicks means they all do,
        // so later fields on the page skip the scripted attempts (about 1s each) and go straight to real input.
        // Kept per frame: real input exists only in the top frame.
        const hkey = `${location.hostname}|${IS_TOP ? 'top' : 'frame'}|combobox|${plain ? 'plain' : 'widget'}`;
        const known = METHODS[mkey] || METHODS[hkey];
        const canTrust = IS_TOP;
        // 1) Scripted input (fast). Per site+field we remember the method the PAGE confirmed.
        const scripted = known === 'typed' ? ['typed'] : ['scripted', 'typed'];
        const skipScripted = canTrust && (known === 'trusted' || ambiguous);
        const tryScripted = async (list) => {
          for (const how of list) {
            el.focus();
            if (how === 'typed') await typeInto(el, typed); else setValue(el, typed);
            const o = await waitFor(want, how === 'typed' ? 2500 : 600, 25);
            if (o) { press(o); const v = await confirm(o, false); if (v) { remember(mkey, how); remember(hkey, how); return v; } }
            reset(); setValue(el, ''); // clear before the next attempt, or the search text doubles up
            if (o) break; // the option was there and a scripted click didn't take: typing slower won't help, real input will
          }
          return null;
        };
        if (!skipScripted) { const v = await tryScripted(scripted); if (v) return v; }
        // 2) Real clicks and keystrokes through the debugger, for widgets that ignore scripted events.
        const isOpen = () => el.getAttribute('aria-expanded') === 'true';
        let seen = null; // this field's own options, read once its list is open (for a remap on a miss)
        const ownOpts = () => { const l = ownList(); return l ? [...l.querySelectorAll(OPT)].filter(live).map(textOf).filter(Boolean) : []; };
        if (canTrust) {
          for (let attempt = 0; attempt < 2; attempt++) {
            if (!isOpen() && !(await trustedClick(plain ? el : ctrl))) break; // a click on an open menu would close it
            let o = await waitFor(want, 600, 25);
            if (!seen) { const s0 = ownOpts(); if (s0.length) seen = s0; }
            if (!o) { el.select?.(); await trustedSend({ action: 'type', text: typed }); o = await waitFor(want, 2500, 25); } // select() so real typing replaces, never appends
            if (!o) break;
            if (await trustedClick(o)) { const v = await confirm(o, true); if (v) { remember(mkey, 'trusted'); remember(hkey, 'trusted'); return v; } }
          }
          await trustedSend({ action: 'key', key: 'Escape' });
        }
        reset();
        // Real input unavailable (DevTools open, another debugger, the page covered the control): the
        // remembered "trusted" must not lock the field out of the scripted route.
        if (skipScripted && trustedErr) { const v = await tryScripted(scripted); if (v) return v; }
        // The answer isn't one of this field's options as written ("East Asian" vs "Asian"): ask the
        // rules again with the options the widget actually showed.
        if (seen?.length && !a.remapped) {
          const p = await api('/plan', { ...pageContext(), company: currentCompany, instantOnly: true, fields: [{ ...wireField(f), options: seen, optionsPending: false, filled: false, current: undefined }] }).catch(() => null);
          const v = p?.actions?.find((x) => x.id === f.id)?.value;
          if (v && clean(v).toLowerCase() !== clean(value).toLowerCase()) return apply(f, { ...a, value: v, match: undefined, remapped: true });
        }
        if (ambiguous) throw new Error(`Country shows only "${widgetShown()}", which the form may not count: pick "${clean(String(value))}" by hand${trustedErr ? ` (real-click: ${trustedErr})` : ''}`);
        throw new Error(`picked "${value}" but the form didn't accept it: choose it by hand${trustedErr ? ` (real-click: ${trustedErr})` : ''}`);
      }
      case 'listbox': {
        const options = () => [...document.querySelectorAll('[role="listbox"] [role="option"], [data-automation-id="promptOption"]')].filter(visible);
        press(el);
        if (!(await waitFor(() => options().length, 450, 16))) { await trustedClick(el); await waitFor(() => options().length, 500, 16); }
        const o = matchOpt(options(), value); if (!o) { key(document.activeElement || el, 'Escape'); throw new Error(`no option "${value}"`); }
        const picked = () => !/^select( one)?$/i.test(textOf(el)) && !!textOf(el);
        press(o);
        if (!(await waitFor(picked, 400, 16))) { await trustedClick(o); await waitFor(picked, 400, 16); }
        if (!picked()) throw new Error(`couldn't select "${value}"`);
        return textOf(el) || textOf(o);
      }
    }
    throw new Error(`unsupported field type ${f.type}`);
  }

  // One field as /plan reads it (server.mjs plan() + cleanField). Every /plan call uses this.
  const needsOpts = (f) => ((f.type === 'combobox' && f.reactSelect) || f.type === 'listbox') && !f.filled && !f.options?.length;
  const wireField = (f) => ({ id: f.id, type: f.type, label: f.label, required: f.required, options: f.options, filled: f.filled, maxLength: f.maxLength,
    autocomplete: f.autocomplete, readonly: f.readonly, optionsPending: needsOpts(f), context: f.context, rowValues: f.rowValues, perceivable: f.perceivable,
    legal: f.legal || undefined, current: f.filled && f.type !== 'file' ? String(currentValue(f) || '').slice(0, 200) : undefined });
  function pageContext() {
    const main = document.querySelector('main, [role="main"], #content, .content, body');
    return { url: location.href, title: document.title, text: clean(main?.innerText || '').slice(0, 15000) };
  }

  // Wait until the DOM stops changing (résumé parsing, conditional questions) instead of a fixed sleep.
  function settle(quiet = 400, max = 4000) {
    return new Promise((resolve) => {
      let t = setTimeout(done, quiet); const stop = setTimeout(done, max);
      const mo = new MutationObserver(() => { clearTimeout(t); t = setTimeout(done, quiet); });
      mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'aria-expanded', 'value'] });
      function done() { mo.disconnect(); clearTimeout(t); clearTimeout(stop); resolve(); }
    });
  }

  // Save a value-stripped copy of the form to the local server (applypilot/data/snapshots/) so new
  // ATS layouts can be studied and given site-specific handling. Deduped server-side by content hash.
  // The smallest box holding every form control. Same noise rules as collectFields: a header search box
  // or a captcha box would otherwise stretch the copy to the whole <body> (a lot of site
  // chrome instead of one form).
  function snapshotRoot() {
    const ctrls = deepAll('input, select, textarea')
      .filter((e) => !inPanel(e) && e.type !== 'search' && !pageNoise(e, (e.getAttribute('type') || '').toLowerCase()));
    if (!ctrls.length) return null;
    let root = inTreeOf(ctrls[0], document.documentElement).parentElement;
    while (root && root !== document.body && !ctrls.every((c) => containsDeep(root, c))) root = root.parentElement;
    return root || document.body;
  }
  // A form inside open shadow roots: serialize them as declarative shadow DOM (<template
  // shadowrootmode>), with values, editor text and scripts stripped like the plain copy.
  function deepCopy(root) {
    const roots = shadowRoots().filter((r) => containsDeep(root, r.host));
    if (!roots.length || !root.getHTML || !Element.prototype.setHTMLUnsafe) return null;
    const box = document.implementation.createHTMLDocument('').createElement('div'); // inert: nothing loads or runs
    box.setHTMLUnsafe(root.getHTML({ shadowRoots: roots }));
    const all = [box]; for (let i = 0; i < all.length; i++) for (const n of all[i].querySelectorAll('*')) if (n.shadowRoot) all.push(n.shadowRoot);
    for (const r of all) {
      r.querySelectorAll(`script, style, link, svg, img, picture, video, iframe, noscript, #${PANEL_ID}`).forEach((n) => n.remove());
      r.querySelectorAll('input, textarea').forEach((n) => { n.removeAttribute('value'); if (n.tagName === 'TEXTAREA') n.textContent = ''; });
      r.querySelectorAll('[contenteditable]').forEach((n) => { n.textContent = ''; });
      r.querySelectorAll('[style]').forEach((n) => n.removeAttribute('style'));
    }
    return box.getHTML({ shadowRoots: all.slice(1) });
  }
  function snapshot(stage = 'after') {
    try {
      const root = snapshotRoot();
      if (!root) return;
      let html = null; try { html = deepCopy(root); } catch {}
      if (html == null) {
        const clone = root.cloneNode(true);
        clone.querySelectorAll(`script, style, link, svg, img, picture, video, iframe, noscript, #${PANEL_ID}`).forEach((n) => n.remove());
        clone.querySelectorAll('input, textarea').forEach((n) => { n.removeAttribute('value'); if (n.tagName === 'TEXTAREA') n.textContent = ''; });
        clone.querySelectorAll('[contenteditable]').forEach((n) => { n.textContent = ''; }); // rich-text answers
        clone.querySelectorAll('[style]').forEach((n) => n.removeAttribute('style'));
        html = clone.outerHTML;
      } else html = `<div>${html}</div>`;
      api('/snapshot', { url: location.href.replace(/[?#].*$/, ''), title: document.title, stage, html: html.slice(0, 2_000_000) }).catch(() => {});
    } catch {}
  }

  // ---------- run ----------
  let running = false;
  // One upload per file kind per page: ATS widgets re-render after an upload,
  // and every extra copy restarts the résumé parse, which rewrites fields already filled. The panel's
  // Retry calls apply() directly, so the user can still re-upload on purpose.
  const UPLOADED = new Map(); // kind -> page (URL without the hash)
  const pageKey = () => location.href.replace(/#.*$/, '');
  const fileKind = (k) => (/transcript/i.test(k) ? 'transcript' : /cover/i.test(k) ? 'cover' : 'resume');

  // Frames fill only on the top page's origin or a known job-application host. The background
  // refuses the rest anyway; skipping here keeps ads and widgets from being read or snapshotted.
  const ATS_SUFFIXES = ['greenhouse.io', 'lever.co', 'ashbyhq.com', 'myworkdayjobs.com', 'myworkday.com', 'workday.com',
    'icims.com', 'smartrecruiters.com', 'jobvite.com', 'eightfold.ai', 'successfactors.com', 'successfactors.eu',
    'sapsf.com', 'sapsf.eu', 'taleo.net', 'bamboohr.com', 'workable.com', 'rippling.com', 'rippling-ats.com', 'recruitee.com'];
  function frameAllowed() {
    if (IS_TOP) return true;
    let top = '';
    const anc = location.ancestorOrigins;
    if (anc?.length) top = anc[anc.length - 1];
    else { try { top = window.top.location.origin; } catch {} }
    if (top && top === location.origin) return true;
    const h = location.hostname.toLowerCase();
    return location.protocol === 'https:' && (ATS_SUFFIXES.some((x) => h === x || h.endsWith(`.${x}`)) || /\.fa(\.[a-z0-9-]+)*\.oraclecloud\.com$/.test(h));
  }

  // ---------- redraws ----------
  // A form can draw itself again while ApplyPilot works: Ashby's "Autofill from resume" redraws every
  // question once the résumé is parsed. The fields collected before are then detached copies (filling
  // them does nothing), and the next pass took the new nodes for new questions and asked about them
  // again. rebind() moves each detached field onto the new control with the same type, label and row,
  // keeping its id (the plan's actions and the panel refer to it): the one with the same control name
  // (Ashby's question uuid) when there is one, else the next in page order. Returns how many moved; a
  // field with no counterpart stays detached and is reported as redrawn.
  const fieldLive = (f) => !!f.el?.isConnected && (!f.group || f.group.some((x) => x.isConnected));
  const nameOf = (f) => (f.stateBox || f.el)?.getAttribute?.('name') || f.el?.closest?.('[data-field-path]')?.getAttribute('data-field-path') || '';
  function rebind() {
    const gone = [...FIELDS.values()].filter((f) => !fieldLive(f));
    if (!gone.length) return 0;
    const saved = [FIELDS, seq, KNOWN, KNOWN_GROUPS]; // reading the page must not renumber the fill's fields
    let fresh = [];
    try { fresh = collectFields(true); } catch {} finally { [FIELDS, seq, KNOWN, KNOWN_GROUPS] = saved; }
    const keyOf = (f) => `${f.type}|${clean(f.label).toLowerCase()}|${f.context || ''}`;
    const pool = new Map();
    for (const n of fresh) {
      if (KNOWN.has(n.el)) continue; // a control that never went away
      const k = keyOf(n); if (!pool.has(k)) pool.set(k, []); pool.get(k).push(n);
    }
    let moved = 0;
    for (const f of gone) {
      // Never from a box the person could see onto one they can't.
      const list = pool.get(keyOf(f))?.filter((n) => f.perceivable === false || n.perceivable !== false); if (!list?.length) continue;
      const nm = nameOf(f), named = nm ? list.findIndex((c) => nameOf(c) === nm) : -1;
      const n = list[named >= 0 ? named : 0], all = pool.get(keyOf(f));
      all.splice(all.indexOf(n), 1);
      const keep = { id: f.id, options: f.options?.length ? f.options : n.options, uploadedHere: f.uploadedHere };
      for (const k of Object.keys(f)) delete f[k];
      Object.assign(f, n, keep);
      KNOWN.add(f.el); for (const e of f.group || []) KNOWN.add(e);
      moved++;
    }
    return moved;
  }

  // Does what the page shows now still match what we reported as filled?
  function stillHolds(f, x) {
    const el = f.el;
    switch (f.type) {
      case 'checkbox': return el.checked;
      case 'select': return sameText(el.options[el.selectedIndex]?.text, x.value); // index 0 can be a real answer
      case 'buttons': { const b = onButton(f.group, f.stateBox); return !!b && sameText(textOf(b), x.value); }
      case 'radio': case 'checkboxes': {
        const lab = (r) => clean(ownLabelEl(r)?.innerText || r.getAttribute('aria-label') || r.value);
        return f.group.some((r) => r.checked && sameText(lab(r), x.value));
      }
      case 'combobox': {
        const now = clean(currentValue(f)).toLowerCase(), w = clean(x.value).toLowerCase();
        if (!now) return f.reactSelect ? null : false; // react-select keeps no readable value on some forms
        return now.split('; ').some((v) => v === w || w.endsWith(` ${v}`) || w.startsWith(`${v} `) || sameText(v, w));
      }
      default: return sameText(currentValue(f), x.value, el);
    }
  }

  async function fillThisFrame(opts) {
    if (running || !frameAllowed()) return null;
    running = true;
    const report = { frame: location.href, company: '', role: '', filled: [], needsHuman: [], errors: [], skipped: [] };
    const blocked = new Map(); // id -> label: needed a real click while the tab was in the background
    BG_TAB = '';
    const t0 = performance.now(); const ms = (report.ms = { instant: 0, ai: 0, apply: 0, total: 0 });
    // One queue for every DOM write, so AI answers arriving mid-way never interleave with other fills.
    let domQ = Promise.resolve();
    const q = (fn) => (domQ = domQ.then(fn, fn));
    let started = false;
    try {
      let fields = collectFields(true);
      if (!fields.length) { running = false; return null; }
      started = true;
      const live = { report, waiting: 0 }; if (IS_TOP) { LIVE = live; liveRender(); } // the panel shows rows and counts as they land
      snapshot('before'); // pre-fill copy: the untouched form, for offline tests of new layouts
      await loadMethods();
      chrome.runtime.sendMessage({ type: 'frameStart', frame: location.href }).catch?.(() => {});
      if (IS_TOP) onFrameStart(location.href);
      const wire = (list, instantOnly) => ({ ...pageContext(), company: report.company, role: report.role, instantOnly, fields: list.map(wireField) });
      const runActions = async (actions) => {
        // Upload files first: Ashby/Greenhouse parse the résumé and overwrite fields (e.g. NAME IN CAPS),
        // so let that settle before filling anything else.
        const files = actions.filter((a) => a.file), rest = actions.filter((a) => !a.file);
        let uploaded = false;
        for (const a of [...files, ...rest]) {
          // A résumé upload can redraw the form once it is parsed (Ashby's "Autofill from resume"): let
          // it settle, then move the fields onto the new nodes before filling them.
          if (a === rest[0] && uploaded) { await settle(); rebind(); }
          const f = FIELDS.get(a.id); if (!f) continue;
          if (!a.file && !fieldLive(f)) {
            await settle(250, 3000); rebind();
            if (!fieldLive(f)) { report.errors.push({ id: a.id, label: f.label, value: a.value, error: 'the form redrew this question before it could be filled: fill again' }); continue; }
          }
          if (a.file && UPLOADED.get(fileKind(a.file)) === pageKey()) { f.uploadedHere = true; report.skipped.push({ id: a.id, label: f.label, why: 'already uploaded on this page' }); continue; }
          // An AI answer that arrives after the page (résumé parser) or the user filled the box loses.
          if (a.via === 'ai' && (f.type === 'text' || f.type === 'textarea') && fieldText(f).trim()) { report.skipped.push({ id: a.id, label: f.label, why: 'filled meanwhile: left as is' }); continue; }
          LAST_ACTION.set(a.id, a);
          const tf = performance.now();
          try {
            const shown = await applyAsUs(f, a);
            if (a.file) { UPLOADED.set(fileKind(a.file), pageKey()); uploaded = true; }
            // replaces: the server overwrote a conflicting prefill (name, email, phone); keep what it was.
            report.filled.push({ id: a.id, label: f.label, value: shown, via: a.via, source: a.source, ms: Math.round(performance.now() - tf), ...(a.replaces != null ? { replaces: String(a.replaces).slice(0, 200) } : {}) });
            markOurs(f, shown);
            markTarget(f).classList?.add('applypilot-filled');
          } catch (e) {
            // It needed a real click while the tab was in the background: one error at the end covers it.
            if (BG_TAB && trustedErr === BG_TAB) { blocked.set(a.id, f.label); report.skipped.push({ id: a.id, label: f.label, why: 'needs a real click, and the tab was in the background' }); }
            else report.errors.push({ id: a.id, label: f.label, value: a.value || a.file, error: e.message, ms: Math.round(performance.now() - tf), ...(a.replaces != null ? { replaces: String(a.replaces).slice(0, 200) } : {}) });
            markNeeds(f);
          }
          liveRender();
        }
        if (uploaded && !rest.length) { await settle(); rebind(); } // an upload with nothing after it in this plan
      };
      // Boxes locked behind a disclosure (see scrollLock) are the user's: Needs you, never the server.
      const takeLocked = (list) => list.filter((f) => {
        if (!f.locked) return true;
        report.needsHuman.push({ id: f.id, label: f.label, why: 'locked until you scroll the text above it to the end: then tick it' });
        return false;
      });
      fields = takeLocked(fields);
      const absorb = (p) => {
        // Company and role are kept separately: a plan that knows only one of them must not blank the other.
        if (!report.company && p.company) { report.company = p.company; currentCompany = p.company; }
        if (!report.role && p.role) report.role = p.role;
        report.needsHuman.push(...(p.needsHuman || [])); report.skipped.push(...(p.skipped || []));
      };
      const applyPlan = (p) => q(async () => { absorb(p); const ta = performance.now(); await runActions(p.actions || []); ms.apply += Math.round(performance.now() - ta); });
      // A failed AI request costs only its own fields; everything already filled stays in the report.
      const aiFailed = (list) => (e) => {
        for (const f of list) (f.required ? report.needsHuman : report.skipped).push({ id: f.id, label: f.label, why: `the AI didn't answer (${clean(e?.message).slice(0, 80)}): run it again or fill it in` });
      };
      const isLong = (f) => f.type === 'textarea' || f.maxLength > 300;
      const askAI = (l) => { live.waiting += l.length; liveRender(); return api('/plan', wire(l, false)).finally(() => { live.waiting -= l.length; }).then(applyPlan, aiFailed(l)); };
      for (let pass = 0; pass < 3 && fields.length; pass++) {
        // Phase 1 (instant): learned answers + profile rules, no AI, no dropdown reads.
        const t1 = performance.now();
        const plan = await api('/plan', wire(fields, true)); absorb(plan);
        const left = (plan.pending || []).map((id) => FIELDS.get(id)).filter(Boolean);
        const text = left.filter((f) => !needsOpts(f)), choice = left.filter(needsOpts);
        // Phase 2 starts now, before the instant fills (résumé upload + parse): short text answers and
        // essays go as separate requests, so a short answer never waits for an essay.
        const waits = [text.filter((f) => !isLong(f)), text.filter(isLong)].filter((l) => l.length)
          .map(askAI);
        await q(() => runActions(plan.actions || []));
        ms.instant += Math.round(performance.now() - t1);
        const t2 = performance.now();
        if (choice.length) {
          // Dropdowns: read their options (DOM queue), fill the ones the rules answer right away, and
          // ask the AI only for the rest, while it works on the text questions.
          await q(async () => { rebind(); for (const f of choice) f.options = await readOptions(f); });
          const quick = await api('/plan', wire(choice, true)).catch(() => null);
          const rest = quick ? (quick.pending || []).map((id) => FIELDS.get(id)).filter(Boolean) : choice;
          if (quick) waits.push(applyPlan(quick));
          if (rest.length) waits.push(askAI(rest));
        }
        await Promise.all(waits); await domQ;
        ms.ai += Math.round(performance.now() - t2);
        await settle(250);
        rebind(); // a redrawn form's new nodes are the same questions, not new ones
        fields = takeLocked(collectFields(false)); // conditional questions that just appeared
      }
    } catch (e) {
      report.errors.push({ label: '(ApplyPilot)', error: e.message });
    }
    try {
      await domQ.catch(() => {});
      if (!started) return null;
      ms.total = Math.round(performance.now() - t0);
      // End-of-run re-check: a later click, a résumé re-parse or a re-render can undo a fill. Only
      // what the page still shows stays under "filled". Read-only: no clicks, no network. A form that
      // was redrawn is read on its new nodes.
      rebind();
      for (const x of [...report.filled]) {
        const f0 = FIELDS.get(x.id); if (!f0 || f0.type === 'file') continue;
        const el2 = f0.el.isConnected ? f0.el : (f0.el.id && document.getElementById(f0.el.id));
        const drop = (error) => { report.filled.splice(report.filled.indexOf(x), 1); report.errors.push({ id: x.id, label: x.label, value: x.value, error }); };
        if (!el2 || (f0.group && !f0.group.some((g) => g.isConnected))) { drop('the form redrew this field after it was filled: check it'); continue; }
        const f = el2 === f0.el ? f0 : { ...f0, el: el2 };
        const ok = stillHolds(f, x);
        if (ok === false) {
          drop(`filled "${clean(x.value).slice(0, 40)}" but it now shows "${clean(currentValue(f)).slice(0, 40) || '(empty)'}": check it`);
          markTarget(f).classList?.remove('applypilot-filled'); markNeeds(f);
        }
      }
      snapshot('after');
      // The fields that needed a real click in a background tab: one error says what to do.
      if (blocked.size) {
        const n = blocked.size, names = [...blocked.values()].map((l) => clean(l).slice(0, 40)).join('; ').slice(0, 300);
        report.errors.push({ label: '(ApplyPilot)', background: true, error: `${BG_TAB} ${n} field${n === 1 ? '' : 's'} left alone: ${names}.` });
      }
      // Anything required and still empty after filling goes to the human list.
      for (const f of FIELDS.values()) {
        if (!f.required || blocked.has(f.id) || report.filled.some((x) => x.id === f.id) || report.needsHuman.some((x) => x.id === f.id)) continue;
        const nowFilled = f.type === 'file' ? f.el.files?.length > 0 || !!f.uploadedHere : f.type === 'radio' || f.type === 'checkboxes' ? f.group.some((r) => r.checked) : f.type === 'checkbox' ? f.el.checked : f.type === 'buttons' || f.type === 'listbox' ? f.filled : f.type === 'combobox' ? !!currentValue(f) && !dialOnly(f) : !!fieldText(f).trim();
        if (!nowFilled && !f.filled) { report.needsHuman.push({ id: f.id, label: f.label, why: 'required and still empty' }); markNeeds(f); }
      }
      for (const n of report.needsHuman) { const f = FIELDS.get(n.id); if (f) markNeeds(f); }
      if (IS_TOP) storePending(report.company, report.role);
      fillCtx = { origin: location.origin, path: location.pathname };
      watchForConfirmation();
    } catch (e) {
      report.errors.push({ label: '(ApplyPilot)', error: e.message });
    } finally { running = false; }
    return report;
  }
  function markNeeds(f) { markTarget(f)?.classList?.add('applypilot-needs'); }
  // What the user sees for a field: the whole question for radio/checkbox groups (not option 1),
  // the react-select control, or the nearest visible box around a hidden or tiny input.
  function markTarget(f) {
    if (f.group) {
      // The question's own group box, not a section-wide fieldset holding other questions too.
      const g = f.group[0].closest('[role="radiogroup"], [role="group"], fieldset');
      if (g && f.group.every((x) => g.contains(x)) && [...g.querySelectorAll('input, select, textarea')].every((x) => f.group.includes(x))) return g;
      let n = f.group[0].parentElement; while (n && !f.group.every((x) => n.contains(x))) n = n.parentElement;
      return n || f.el;
    }
    if (f.type === 'combobox') { const c = f.el.closest('[class*="select__control"]'); if (c) return c; }
    let t = f.el;
    for (let d = 0; t && d < 4 && (!visible(t) || t.getBoundingClientRect().width < 24); d++) t = t.parentElement;
    return t || f.el;
  }

  // ---------- top-frame aggregation, panel, report ----------
  let session = null;
  function onFrameStart(frame) { if (session) session.pending.add(frame); }
  function onFrameReport(r) {
    if (!session) return;
    session.pending.delete(r.frame); session.reports.push(r);
    session.company ||= r.company; session.role ||= r.role;
    render();
  }
  const mergedReport = () => (session ? { company: session.company, role: session.role, url: location.href,
    filled: session.reports.flatMap((r) => r.filled), needsHuman: session.reports.flatMap((r) => r.needsHuman),
    errors: session.reports.flatMap((r) => r.errors), skipped: session.reports.flatMap((r) => r.skipped || []),
    ms: { total: Date.now() - session.started, frames: session.reports.map((r) => r.ms).filter(Boolean) } } : {});
  // Local and test pages (fixtures, dev servers) never send their report to the server's store.
  const LOCAL_PAGE = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)$|\.(localhost|test)$/i;
  function writeReport(status) {
    let node = document.getElementById(REPORT_ID);
    if (!node) { node = document.createElement('script'); node.type = 'application/json'; node.id = REPORT_ID; document.documentElement.appendChild(node); }
    const merged = mergedReport();
    // Counts only: the page can read this node, and the report holds your answers.
    node.textContent = JSON.stringify(Object.fromEntries(['filled', 'needsHuman', 'errors', 'skipped'].map((k) => [k, merged[k]?.length || 0])));
    node.dataset.status = status; node.dataset.build = BUILD; node.dataset.at = String(Date.now()); if (status === 'running') delete node.dataset.error;
    // The full report goes to the server through the background (top frame only): agents read that copy.
    if (status !== 'running' && IS_TOP && session && !LOCAL_PAGE.test(location.hostname)) bg({ type: 'reportDone', report: { ...merged, status, build: BUILD } }).catch(() => {});
  }
  // One fill at a time per page: a second trigger (double Alt+Shift+F, Re-run mid-fill, a repeated
  // agent message) joins the running fill instead of starting a second one over it.
  let inflight = null;
  function startSession(opts) {
    if (inflight) { toast('ApplyPilot is already filling this page'); return inflight; }
    inflight = runSession(opts).catch(() => {}).finally(() => { inflight = null; if (session && !session.doneMs) session.doneMs = Date.now() - session.started; render(); });
    return inflight;
  }
  // A visible form control outside the panel that a fill would look at.
  const collectable = (e) => {
    const t = (e.getAttribute('type') || '').toLowerCase();
    return t !== 'hidden' && !inPanel(e) && !['search', 'submit', 'button', 'reset', 'image', 'password'].includes(t) && !pageNoise(e, t) && visible(e);
  };
  // Resolves when a visible form control (outside the panel) appears, or after ms.
  function waitForInputs(ms) {
    return new Promise((res) => {
      const has = () => deepAll('input:not([type=hidden]), select, textarea').some(collectable);
      if (has()) return res();
      const mo = new MutationObserver(() => { if (has()) done(); });
      const t = setTimeout(done, ms);
      function done() { mo.disconnect(); clearTimeout(t); res(); }
      mo.observe(document.body || document.documentElement, { childList: true, subtree: true });
    });
  }
  async function runSession(opts) {
    const s = session = { pending: new Set(), reports: [], company: '', role: '', started: Date.now() };
    LIVE = null; stepWatch?.disconnect(); stepWatch = null;
    writeReport('running'); render('Filling…');
    let own = await fillThisFrame(opts);
    // Single-page apps (Lever, Workday, Ashby) can still be rendering the form: retry briefly, unless
    // the form lives in a frame that is already filling.
    for (let i = 0; !own && i < 4 && !s.pending.size && !s.reports.length; i++) { await waitForInputs(1500); await sleep(150); own = await fillThisFrame(opts); }
    if (own) onFrameReport(own);
    LIVE = null;
    // Frames get the fill message together with this one and announce themselves within moments, so
    // the grace period runs from the start, not from the end of this frame's fill.
    if (document.querySelector('iframe')) await sleep(Math.max(0, 1500 - (Date.now() - s.started)));
    while (s.pending.size && Date.now() - s.started < 120000) await sleep(50);
    trustedSend({ action: 'detach' });
    s.doneMs = Date.now() - s.started;
    // A form that lives only in a frame (embedded Greenhouse) never stored pending (the background takes
    // it from the top frame only), so "Log as applied" had nothing to log. Store it from the session.
    if (!own && s.reports.some((r) => r.filled.length)) storePending(s.company, s.role);
    writeReport(s.reports.some((r) => r.errors.some((e) => e.label === '(ApplyPilot)')) && !s.reports.some((r) => r.filled.length) ? 'error' : 'done');
    render();
    if (own) watchStep();
  }

  // ---------- panel bridge (UI lives in panel.js) ----------
  const LAST_ACTION = new Map(); // field id -> last planned action, for per-row Retry
  // The panel model (API in panel.js's header). Rows carry their frame key, so rows from two frames
  // with the same field id stay apart. While this frame fills, its live report shows as it grows.
  let LIVE = null; // { report, waiting }: this (top) frame's fill in progress
  let loggedNum = null; // tracker number from the background, never read back from the page
  let LAST_MODEL = null;
  let liveTimer = 0;
  const liveRender = () => { if (IS_TOP && !liveTimer) liveTimer = setTimeout(() => { liveTimer = 0; render(); }, 120); };
  function render(statusText) {
    if (!IS_TOP) return;
    if (!session) {
      // A confirmation page whose application ApplyPilot can't name: only the "Log it?" question.
      if (!LOG_ASK) return; // no fill on this page yet: nothing to show
      LAST_MODEL = { status: 'done', view: 'log', company: LOG_ASK.company || undefined, role: LOG_ASK.role || undefined, submitted: true, logged: loggedNum ?? undefined, filled: [], needs: [], errors: [], skipped: [] };
      globalThis.ApplyPilotPanel?.render(LAST_MODEL, { log: PANEL_ACTIONS.log });
      return;
    }
    const s = session;
    const reps = [...(s?.reports || [])];
    if (LIVE && s && !reps.includes(LIVE.report)) reps.push(LIVE.report);
    const rows = (k) => reps.flatMap((r) => (r[k] || []).map((x) => ({ ...x, frame: r.frame, local: r.frame === location.href })));
    const running = !!statusText || !s?.doneMs;
    let progress;
    if (running && LIVE && s && reps.includes(LIVE.report)) {
      const r = LIVE.report, ids = new Set(['filled', 'errors', 'needsHuman', 'skipped'].flatMap((k) => (r[k] || []).map((x) => x.id)).filter((id) => id != null));
      progress = { done: ids.size, total: FIELDS.size, waiting: LIVE.waiting };
    }
    LAST_MODEL = {
      status: running ? 'running' : 'done', statusText: statusText || '',
      runId: s?.started, startedAt: s?.started, progress,
      company: s?.company, role: s?.role, doneMs: s?.doneMs, logged: loggedNum ?? undefined,
      // submitted: only ever true. A missed Submit (Enter key, an icon button) must not tell the user they didn't.
      stale: !!s?.stale, submitted: s?.submitted ? true : undefined,
      filled: rows('filled'), needs: rows('needsHuman'), errors: rows('errors'), skipped: rows('skipped'),
    };
    globalThis.ApplyPilotPanel?.render(LAST_MODEL, PANEL_ACTIONS);
  }
  // A new step on the same page after the fill (several steps on one URL, a wizard that swaps
  // its form): the panel offers "Fill this step". New labels must appear; a re-render of the same
  // questions or one conditional question doesn't count.
  let stepWatch = null;
  function watchStep() {
    stepWatch?.disconnect(); stepWatch = null;
    const s = session; if (!IS_TOP || !s || !FIELDS.size) return;
    const knownEls = new Set(), knownLabels = new Set();
    for (const f of FIELDS.values()) { for (const e of [f.el, ...(f.group || [])]) knownEls.add(e); knownLabels.add(f.label.toLowerCase()); }
    const check = () => {
      if (session !== s || inflight || s.stale) return;
      if (!deepAll('input, select, textarea').some((e) => !knownEls.has(e) && !inPanel(e))) return;
      // Label the new controls exactly as a fill would (group questions, checkbox text), without
      // renumbering the fill's fields: the panel's Use mine and Retry use their ids.
      const saved = [FIELDS, seq, KNOWN, KNOWN_GROUPS]; let fresh = [];
      try { fresh = collectFields(true).filter((f) => ![f.el, ...(f.group || [])].some((e) => knownEls.has(e))); } catch {} finally { [FIELDS, seq, KNOWN, KNOWN_GROUPS] = saved; }
      const newLabels = new Set(fresh.map((f) => f.label.toLowerCase()).filter((l) => l && !knownLabels.has(l)));
      const gone = [...knownEls].some((e) => !e.isConnected);
      if (newLabels.size && (gone || newLabels.size >= 3)) { s.stale = true; stepWatch?.disconnect(); stepWatch = null; render(); }
    };
    const mo = new MutationObserver(() => { clearTimeout(mo._t); mo._t = setTimeout(check, 500); });
    mo.observe(document.body || document.documentElement, { childList: true, subtree: true });
    stepWatch = mo;
  }
  const ownReport = () => session?.reports.find((r) => r.frame === location.href);
  function revealField(id) {
    const f = FIELDS.get(id); if (!f) return;
    const target = markTarget(f);
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    target.classList.add('applypilot-flash'); setTimeout(() => target.classList.remove('applypilot-flash'), 1400);
    if (f.el.focus && f.type !== 'file') setTimeout(() => f.el.focus({ preventScroll: true }), 350);
  }
  // Apply a value from the panel ("Use mine" on a conflicting prefill, or Retry), then move the row.
  async function applyFromPanel(id, a) {
    if (inflight) { toast('Wait for the fill to finish'); return; }
    const f = FIELDS.get(id); const rep = ownReport(); if (!f || !rep || !a) return;
    BG_TAB = ''; // the user is clicking in this tab, so it is in front
    if (!fieldLive(f)) rebind();
    try {
      const shown = await applyAsUs(f, a);
      rep.needsHuman = rep.needsHuman.filter((x) => x.id !== id); rep.errors = rep.errors.filter((x) => x.id !== id);
      rep.filled = rep.filled.filter((x) => x.id !== id); rep.filled.push({ id, label: f.label, value: shown, via: a.via || 'rule', source: a.source || 'you, from the panel', ...(a.replaces != null ? { replaces: String(a.replaces).slice(0, 200) } : {}) });
      markOurs(f, shown);
      const box = markTarget(f); box.classList?.remove('applypilot-needs'); box.classList?.add('applypilot-filled');
    } catch (e) {
      rep.errors = rep.errors.filter((x) => x.id !== id); rep.errors.push({ id, label: f.label, value: a.value || a.file, error: e.message });
    }
    trustedSend({ action: 'detach' });
    writeReport('done'); render();
  }
  const PANEL_ACTIONS = {
    // Re-run every frame of the tab (an embedded Greenhouse form included) through the background,
    // which sends "fill" to all frames; a background without "rerun" support falls back to this frame.
    rerun: () => { if (inflight) return startSession({}); bg({ type: 'rerun' }).then((r) => { if (!r?.ok) startSession({}); }).catch(() => startSession({})); },
    log: () => logNow(true),
    reveal: revealField,
    fix: (id, value) => applyFromPanel(id, { value: String(value), via: 'rule', source: 'your answers (fixed a prefilled value)' }),
    retry: (id) => applyFromPanel(id, LAST_ACTION.get(id)),
  };

  // react-select & co.: the chosen value(s) the widget itself rendered.
  const comboBox = (el) => (el.closest('[class*="select__control"]') || el).parentElement;
  const comboShown = (box) => textOf(box?.querySelector('[class*="single-value"], [class*="singleValue"]')) ||
    [...(box?.querySelectorAll('[class*="multi-value__label"], [class*="multiValue"] > div:first-child') || [])].map(textOf).filter(Boolean).join('; ');
  const DIAL = /^\+\d{1,4}$/;
  const dialOnly = (f) => {
    if (f.type !== 'combobox' || !DIAL.test(comboShown(comboBox(f.el)))) return false;
    // ...and a phone box sits in the same small block (Greenhouse: fieldset.phone-input).
    for (let n = f.el.parentElement, d = 0; n && d < 12 && n !== document.body && n.tagName !== "FORM"; n = n.parentElement, d++) if (n.querySelector('.iti, input[type="tel"]')) return true;
    return false;
  };

  // ---------- learn on submit ----------
  // Snapshot the final answers when Submit is clicked so the server can reuse them next time.
  function currentValue(f) {
    const el = f.el;
    switch (f.type) {
      case 'text': case 'textarea': return fieldText(f);
      case 'select': return el.selectedIndex > 0 ? el.options[el.selectedIndex].text : '';
      case 'radio': case 'checkboxes': { const r = f.group.filter((x) => x.checked); return r.map((x) => clean(ownLabelEl(x)?.innerText || x.getAttribute('aria-label') || x.value)).join('; '); }
      case 'checkbox': return el.checked ? 'check' : '';
      case 'combobox': return comboShown(comboBox(el)) || (!f.reactSelect ? el.value : '') || '';
      case 'listbox': return /^select( one)?$/i.test(textOf(el)) ? '' : textOf(el);
      case 'buttons': { const b = onButton(f.group, f.stateBox); return b ? textOf(b) : ''; }
    }
    return '';
  }
  // A field is the user's to teach only if ApplyPilot filled it and it still shows that value, or the
  // user touched that very control (its own label, or the react-select shell around it). Never a whole
  // fieldset: one click in a section must not vouch for the page's prefills next to it.
  const SELECT_SHELL = '[class*="select__control"], [class*="select-shell"]';
  const touchedByUser = (f) => [f.el, ...(f.group || [])].some((e) => e && (TOUCHED.has(e) || TOUCHED.has(e.closest?.('label')) ||
    TOUCHED.has(e.closest?.(SELECT_SHELL)) || [...(e.labels || [])].some((l) => TOUCHED.has(l))));
  const stillOurs = (f) => {
    const e = [f.el, ...(f.group || [])].find((x) => SHOWN.has(x));
    return !!e && stillHolds(f, { value: SHOWN.get(e) }) === true;
  };
  let lastLearn = 0, lastLearnBody = '';
  function learnNow() {
    if (!FILLED_ELS.size) return; // ApplyPilot never filled this page: nothing of ours to learn
    // Reading the form must not renumber the fill's fields (the panel's Fix/Retry use their ids).
    const saved = [FIELDS, seq, KNOWN, KNOWN_GROUPS];
    try {
      const fields = collectFields(true).filter((f) => !f.repeated && !dialOnly(f) && (touchedByUser(f) || stillOurs(f)))
        .map((f) => ({ label: f.label, type: f.type, value: currentValue(f) })).filter((x) => x.value && !DIAL.test(clean(x.value)));
      const body = JSON.stringify(fields);
      // Submit fires both a click and a submit event: send the same answers once. A new step (other fields) always goes.
      if (!fields.length || (body === lastLearnBody && Date.now() - lastLearn < 3000)) return;
      lastLearn = Date.now(); lastLearnBody = body;
      api('/learn', { url: location.href, fields }).catch(() => {});
    } catch {} finally { [FIELDS, seq, KNOWN, KNOWN_GROUPS] = saved; }
  }
  // Learn only from real user actions (page scripts can fake events but not isTrusted, and ApplyPilot's
  // own real input is excluded via apActing), only after ApplyPilot filled this page, and only fields
  // ApplyPilot filled or the user touched themselves. Otherwise a page could pre-fill its own values
  // and get them reused on other sites. Multi-step wizards ("Continue", Workday "Save and
  // Continue", "Next") learn on each step, while the step's fields are still mounted.
  const SEND = /submit|send application|apply/i;
  const STEP = /^(continue|next|next step|save (and|&) continue|save (and|&) next|review( (and|&) submit)?)$/i;
  document.addEventListener('submit', (e) => { if (e.isTrusted && !apActing) learnNow(); }, true);
  document.addEventListener('click', (e) => {
    if (!e.isTrusted || apActing) return;
    const b = e.target?.closest?.('button, input[type=submit], input[type=button], [role="button"]');
    if (!b || inPanel(b)) return;
    const t = clean(b.innerText || b.value || b.getAttribute('aria-label') || '').replace(/[^\w&\s]+$/, '').trim();
    if (SEND.test(t) || STEP.test(t)) learnNow();
    // The user pressed the site's own Submit after a fill here: the panel's Log question says so.
    if (SEND.test(t) && !STEP.test(t) && IS_TOP && session?.doneMs && FILLED_ELS.size && !session.submitted) {
      session.submitted = true; render();
      bg({ type: 'submitted' }).catch(() => {}); // lets the background require a real Submit before an automatic log
    }
  }, true);
  const TOUCHED = new WeakSet();
  for (const t of ['input', 'change', 'click']) document.addEventListener(t, (e) => {
    if (!e.isTrusted || apActing || inPanel(e.target)) return;
    const c = e.target?.closest?.('input, select, textarea, [role="option"], [role="combobox"], button, label');
    if (c) { TOUCHED.add(c); const box = c.closest(SELECT_SHELL); if (box) TOUCHED.add(box); }
  }, true);

  // ---------- auto-log on confirmation ----------
  // Success text alone isn't enough: application pages often say "thank you for your interest".
  // Require a success phrase AND one of: a confirmation URL, the app moved off the filled form's path on
  // the same site (/apply/<id> -> /profile/info), or the form gone (no
  // visible submit button). Some say "Your information has been submitted for <role> role".
  // Seen live: Greenhouse "Thank you for applying" (/confirmation), Jobvite "Application Sent!"
  // (/applyConfirmation), SmartRecruiters "Application submitted!" (/success), Gem "Your application
  // for <Role> has been received!" and Ashby "Your application was successfully submitted" (same URL).
  const CONFIRM = /thank you for applying|thanks for applying|application (has been |was )?(successfully )?(submitted|received|sent)\b|we('ve| have) received your application|successfully submitted|application submitted|your (information|application|submission) (has been|was) (successfully )?(submitted|received|sent)|your application for .{1,160}? (has been|was) (successfully )?(submitted|received|sent)/i;
  let fillCtx = null; // { origin, path } of the form ApplyPilot filled (this frame), or of the tab's pending fill
  const confirmed = () => CONFIRM.test(pageText()) &&
    (/confirmation|thanks|thank-you|submitted|success/i.test(location.pathname) ||
     (!!fillCtx && location.origin === fillCtx.origin && location.pathname !== fillCtx.path) ||
     !deepAll('button, input[type=submit]').some((b) => !inPanel(b) && visible(b) && /submit|apply/i.test(b.innerText || b.value || '')));
  let watcher = null;
  // Returns { ok, num?, duplicate?, error? } for the panel, which shows the result itself; the
  // automatic log (confirmation page) says it with a toast.
  const setLogged = (num) => { loggedNum = num; const node = document.getElementById(REPORT_ID); if (node) node.dataset.logged = String(num); render(); };
  async function logNow(manual = false) {
    let r;
    try { r = await bg({ type: 'logPending', manual }); } catch (e) { r = { ok: false, error: e.message }; }
    if (!r?.ok) { if (!manual && r?.error) toast(`Log failed: ${r.error}`); return { ok: false, error: r?.error || 'Log failed' }; }
    if (!manual) toast(r.duplicate ? `Already in tracker (#${r.num})` : `Logged to tracker as #${r.num}`);
    setLogged(r.num);
    return { ok: true, num: r.num, duplicate: !!r.duplicate };
  }
  // A company or role ApplyPilot doesn't know ("", or the server's "?") never reaches the tracker by
  // itself: the confirmation page asks the user instead ("Log as applied" in the panel).
  const known = (v) => { const t = clean(v); return !!t && t !== '?'; };
  let LOG_ASK = null; // { company, role }: a confirmation page with no fill on it, waiting for the user
  // The pending application lives in the background, per tab. A fill that learned only one of company
  // and role (or neither) keeps what an earlier fill of the same form in this tab knew.
  async function storePending(company, role) {
    if (!known(company) || !known(role)) {
      let prev = null; try { prev = (await bg({ type: 'getPending' }))?.pending; } catch {}
      let same = false; try { const u = new URL(prev?.url); same = u.origin === location.origin && u.pathname === location.pathname; } catch {}
      if (same && !prev.logged && Date.now() - prev.ts < 6 * 3600e3) { if (!known(company)) company = prev.company; if (!known(role)) role = prev.role; }
    }
    return bg({ type: 'setPending', pending: { company: known(company) ? clean(company) : '', role: known(role) ? clean(role) : '', ts: Date.now() } }).catch(() => {});
  }
  async function onConfirmed() {
    let p = null; try { p = (await bg({ type: 'getPending' }))?.pending; } catch {}
    if (!p) return;
    if (p.logged || (known(p.company) && known(p.role))) { logNow(false); return; }
    // Unknown company or role: ask, don't log.
    if (!IS_TOP) return;
    if (session) { session.submitted = true; render(); } else { LOG_ASK = { company: known(p.company) ? p.company : '', role: known(p.role) ? p.role : '' }; render(); }
    toast("Submitted? ApplyPilot didn't log it because it doesn't know the company or role. Log it from the panel.");
  }
  function watchForConfirmation() {
    // Single-page apps keep one document across applications: once the last confirmation is gone (a
    // new form is showing), re-arm. While it is still on screen, stay latched so it never logs twice.
    if (watcher === 'done' && !confirmed()) watcher = null;
    if (watcher) return;
    const stop = () => { watcher?.disconnect?.(); clearInterval(watcher?._i); };
    const check = () => { if (watcher && watcher !== 'done' && confirmed()) { stop(); watcher = 'done'; onConfirmed(); } };
    watcher = new MutationObserver(() => { clearTimeout(watcher._t); watcher._t = setTimeout(check, 800); });
    watcher.observe(document.documentElement, { childList: true, subtree: true });
    // Changes inside open shadow roots never reach that observer: poll while such a form is open.
    if (shadowRoots().length) { const until = Date.now() + 30 * 60e3; watcher._i = setInterval(() => (Date.now() > until ? stop() : check()), 1500); }
    check();
  }
  const toast = (msg) => globalThis.ApplyPilotPanel?.toast(msg);
  // Confirmation pages that load fresh (e.g. Greenhouse /confirmation): check on load.
  // Pending state lives in the extension (per tab), so a page can't forge it.
  // Only frames that may fill at all watch (no ad or tracker iframes), and only the top frame takes the
  // filled form's path from the pending URL (that URL is the tab's, not a subframe's).
  if (frameAllowed()) bg({ type: 'getPending' }).then((r) => {
    const p = r?.pending; if (!p || p.logged || !(Date.now() - p.ts < 6 * 3600e3)) return;
    if (IS_TOP && !fillCtx) { try { const u = new URL(p.url); fillCtx = { origin: u.origin, path: u.pathname }; } catch {} }
    watchForConfirmation();
  }).catch(() => {});

  // ---------- wiring ----------
  let fillMsgAt = 0; // when the background last told this page to fill (the trigger watchdog reads it)
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'fill') {
      if (IS_TOP) { fillMsgAt = Date.now(); startSession(msg.opts || {}); }
      else fillThisFrame(msg.opts || {}).then((r) => r && chrome.runtime.sendMessage({ type: 'frameReport', ...r, report: r }));
    }
    if (IS_TOP && msg.type === 'frameStart') onFrameStart(msg.frame);
    if (IS_TOP && msg.type === 'frameReport') onFrameReport(msg.report || msg);
  });
  // Page-side trigger for agents: window.postMessage({ applypilot: 'fill'|'log', nonce, ts, mac }) from
  // `node agent-trigger.mjs`. The background checks the signature (HMAC over action, this tab's origin,
  // nonce and time), so ordinary web pages can't start a fill. Only those three auth fields are passed
  // on: no token, no page-supplied options. Whatever happens, the trigger ends in #applypilot-report:
  // the fill's report, or status "error" with the reason in data-error. Never silence.
  const RELOADED = 'ApplyPilot was updated or reloaded after this page opened. Reload the page, then trigger again.';
  const TRIGGER_WAIT = (globalThis.__APPLYPILOT_TEST__ === true && globalThis.__apTriggerWait) || 20000; // ms for the background to answer
  const START_WAIT = (globalThis.__APPLYPILOT_TEST__ === true && globalThis.__apStartWait) || 8000; // ms for an accepted fill to start
  const seenNonces = new Set();
  function reportNode() {
    let node = document.getElementById(REPORT_ID);
    if (!node) { node = document.createElement('script'); node.type = 'application/json'; node.id = REPORT_ID; node.textContent = '{}'; document.documentElement.appendChild(node); }
    return node;
  }
  function triggerState(status, error) {
    const node = reportNode();
    node.dataset.status = status; node.dataset.build = BUILD; node.dataset.at = String(Date.now());
    if (error) node.dataset.error = String(error).slice(0, 300); else delete node.dataset.error;
  }
  // Only failures a page can't cause on its own are toasted (a page can post junk triggers, and the
  // panel must not appear for those); the reloaded notice at most once per page.
  let toldReloaded = false;
  function triggerFailed(error, { say = false } = {}) {
    if (say && (error !== RELOADED || !toldReloaded)) { if (error === RELOADED) toldReloaded = true; toast(error); }
    if (inflight) return; // a fill is running: its own report must not turn into an error
    triggerState('error', error);
  }
  async function onTrigger(d) {
    const action = d?.applypilot;
    if (action !== 'fill' && action !== 'log') return;
    const str = (x) => (typeof x === 'string' ? x.slice(0, 200) : undefined);
    const auth = { nonce: str(d.nonce), ts: typeof d.ts === 'number' ? d.ts : undefined, mac: str(d.mac) };
    if (auth.nonce) { if (seenNonces.has(auth.nonce)) return; seenNonces.add(auth.nonce); } // one message posted twice
    // The signed shape (the background checks the rest). Anything else still goes to the background,
    // which names what is wrong in the report, but gets no "running" mark and no toast.
    const shaped = /^[0-9a-f]{64}$/i.test(auth.mac || '') && /^[A-Za-z0-9_-]{16,128}$/.test(auth.nonce || '') && Number.isSafeInteger(auth.ts);
    const at = Date.now();
    if (!alive()) {
      // This copy outlived an extension reload. A fresh copy on the page answers instead, if there is one.
      await sleep(1500);
      if (+(document.getElementById(REPORT_ID)?.dataset.at || 0) > at) return;
      return triggerFailed(RELOADED, { say: shaped });
    }
    if (shaped && action === 'fill' && !inflight) triggerState('running'); // received; the fill's own report follows
    let r;
    try {
      r = await Promise.race([bg({ type: 'agentTrigger', action, auth }),
        // A log runs the tracker merge on the server, so it gets longer.
        sleep(action === 'log' ? Math.max(TRIGGER_WAIT, 120000) : TRIGGER_WAIT).then(() => ({ ok: false, error: "ApplyPilot didn't answer the trigger. Reload the page, then trigger again.", say: true }))]);
    } catch (e) {
      r = !alive() || /context invalidated/i.test(e?.message || '') ? { ok: false, error: RELOADED, say: shaped } : { ok: false, error: e?.message || 'trigger failed' };
    }
    if (!r?.ok) return triggerFailed(r?.error || 'Trigger rejected.', { say: !!r?.say });
    if (action === 'log') { setLogged(r.num); return; }
    // Accepted: the background sends "fill" to this page. If none arrives, say so. (A fill already
    // running when the trigger came is joined instead, and that counts.)
    await sleep(START_WAIT);
    if (fillMsgAt < at && !inflight) triggerFailed('The fill never started on this page. Reload the page, then trigger again.', { say: true });
  }
  if (IS_TOP) window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || typeof ev.data !== 'object') return;
    onTrigger(ev.data).catch((e) => triggerFailed(e?.message || 'trigger failed'));
  });

  // Offline test hook. In the real extension this script runs in Chrome's
  // isolated world, where a page can't set this global, so pages can never reach these internals.
  if (globalThis.__APPLYPILOT_TEST__ === true) {
    window.__applypilotTest = {
      collect: () => collectFields(true).map((f) => ({ id: f.id, type: f.type, label: f.label, required: f.required, filled: f.filled, options: f.options, maxLength: f.maxLength, autocomplete: f.autocomplete, context: f.context, rowValues: f.rowValues, perceivable: f.perceivable, legal: f.legal, locked: f.locked, rich: f.rich, photo: f.photo })),
      marks: () => [...FIELDS.values()].map((f) => { const t = markTarget(f); return { id: f.id, label: f.label, tag: t.tagName.toLowerCase(), role: t.getAttribute('role') || '', isEl: t === f.el }; }),
      snapshotRoot: () => { const r = snapshotRoot(); return r && { tag: r.tagName.toLowerCase(), id: r.id, len: r.outerHTML.length, bodyLen: document.body.outerHTML.length }; },
      confirmed: () => confirmed(),
      fieldIds: () => [...FIELDS.entries()].map(([id, f]) => `${id}:${f.label}`), // learning must not renumber these
      trustedClickAt: (x, y) => trustedSend({ action: 'click', x, y }), // ApplyPilot's own real click, through the stubbed runtime
      fill: () => fillThisFrame({}), // one frame's fill against the stubbed chrome.runtime
      toInputDate: (v, t) => toInputDate(v, t),
      model: () => LAST_MODEL && JSON.parse(JSON.stringify(LAST_MODEL)), // what the panel was last given
      session: () => startSession({}),
      log: () => PANEL_ACTIONS.log(),
      wire: () => [...FIELDS.values()].map(wireField),
      rebind: () => rebind(), // a redrawn form keeps every field id on its own control
      fieldNames: () => Object.fromEntries([...FIELDS.entries()].map(([id, f]) => [id, { name: nameOf(f), live: fieldLive(f), label: f.label }])),
    };
  }
})();
