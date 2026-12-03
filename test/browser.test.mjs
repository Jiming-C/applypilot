// npm run test:browser: loads the real extension in Chromium, with the real server and a made-up person,
// and fills test/form.html. Claude is a small fake server on this computer, so it needs no key.
// First time only: npm install --no-save playwright && npx playwright install chromium
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const shot = process.argv.includes('--screenshot') ? path.join(ROOT, 'docs/screenshot.png') : '';
let chromium;
try { ({ chromium } = await import('playwright')); } catch {
  console.log('This test needs Playwright: npm install --no-save playwright && npx playwright install chromium'); process.exit(1);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A throwaway copy on its own port, so your own answers and running server are never touched.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'applypilot-browser-')), APP = path.join(TMP, 'app'), PORT = 4996, FAKE = 4995;
for (const f of ['server.mjs', 'package.json', 'extension', 'templates']) fs.cpSync(path.join(ROOT, f), path.join(APP, f), { recursive: true });
fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(APP, 'node_modules'), 'junction');
for (const f of ['extension/background.js', 'extension/manifest.json']) fs.writeFileSync(path.join(APP, f), fs.readFileSync(path.join(APP, f), 'utf8').replaceAll('4777', String(PORT)));
fs.mkdirSync(path.join(APP, 'profile'));
fs.copyFileSync(path.join(ROOT, 'answers.example.json'), path.join(APP, 'answers.json'));
fs.writeFileSync(path.join(APP, 'profile/Alex Example Resume.pdf'), '%PDF-1.4\n%%EOF\n');
fs.writeFileSync(path.join(APP, 'profile/cv.md'), 'Alex Example\nSoftware Engineering Intern, Acme\n- Built a billing page used by 40 customers\n');

// Boxes a bad page could hide inside a visible form to collect answers nobody meant to give.
const TRAPS = `<div class="field" style="position:relative;height:1px">.
  <input id="trap_clear" aria-label="Gender" style="opacity:0;position:absolute">
  <span style="opacity:.2"><span style="opacity:.2"><input id="trap_faint" aria-label="Are you legally authorized to work in the US?"></span></span>
  <input id="trap_far" aria-label="Veteran status" style="position:fixed;top:90000px">
  <select id="trap_select" aria-label="Gender" style="opacity:0;position:absolute"><option></option><option>Man</option><option>Woman</option></select>
  <input id="trap_filled" aria-label="Disability status" value="x" style="opacity:0;position:absolute">
  <input id="trap_combo" role="combobox" aria-label="Race" style="opacity:0;position:absolute">
  <input id="trap_clip" aria-label="Sexual orientation" style="clip-path:polygon(0 0,0 0,0 0);position:absolute">
  <input id="trap_radio" type="radio" name="tr" aria-label="Woman" value="Woman" style="opacity:0;position:absolute"><input type="radio" name="tr" aria-label="Man" value="Man" style="opacity:0;position:absolute">
  <x-box id="trap_host" style="opacity:0;position:absolute"></x-box></div>
  <script>document.getElementById('trap_host').attachShadow({ mode: 'open' }).innerHTML = '<input aria-label="Gender">';</script>
  <div id="trap_slot"><input id="trap_slotted" aria-label="Gender"></div>
  <div id="trap_slot2"><input id="trap_slot_faint" aria-label="GPA"></div><div id="trap_slot3"><input id="trap_slot_clip" aria-label="Security clearance"></div>
  <script>for (const [id, css] of [['trap_slot', 'opacity:0'], ['trap_slot2', 'opacity:.01'], ['trap_slot3', 'clip-path:polygon(0 0,0 0,0 0)']]) document.getElementById(id).attachShadow({ mode: 'closed' }).innerHTML = '<div style="' + css + '"><slot></slot></div>';</script>
  <div id="open_slot"><input id="slot_ok" aria-label="Zip code"></div><script>document.getElementById('open_slot').attachShadow({ mode: 'closed' }).innerHTML = '<div><slot></slot></div>';</script>
  <fieldset><legend>Gender identity</legend><label><input type="radio" name="tm" value="Decline"> Decline</label>
  <label style="opacity:0"><input type="radio" name="tm" value="Woman"> Woman</label></fieldset>
  <fieldset><legend>Are you at least 18 years old?</legend>${['Yes', 'No'].map((v) => `<label><input type="radio" name="adult" id="adult_${v}" value="${v}" style="opacity:0;position:absolute"> ${v}</label> `).join('')}</fieldset>
  </form><form style="opacity:.01"><input type="hidden" name="nodeType"><input id="trap_named" aria-label="Pronouns">
  </form><form style="opacity:.01"><input type="hidden" name="parentElement"><input type="hidden" name="parentNode"><input type="hidden" name="assignedSlot"><input id="trap_named2" aria-label="Transgender">`;
const asked = [];
const claude = http.createServer((q, r) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => {
  const j = JSON.parse(b); asked.push(j);
  const ids = [...j.messages[0].content.matchAll(/"id": "([^"]+)",\n\s+"label": "Why/g)].map((m) => m[1]);
  const text = JSON.stringify({ company: 'Fakeco Widgets', role: 'Junior Widget Engineer', resume: 'cs', answers: ids.map((id) => ({ id, source: 'cv.md', needs_human_reason: null,
    value: 'At Acme I built a billing page that 40 customers used, and I liked being close to the people it was for. A small widget team sounds like more of that.' })) });
  r.writeHead(200, { 'content-type': 'application/json' });
  r.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: j.model, stop_reason: 'end_turn', stop_sequence: null, content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } }));
}); }).listen(FAKE, '127.0.0.1');

const env = { ...process.env, APPLYPILOT_PORT: String(PORT), ANTHROPIC_API_KEY: 'not-a-real-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${FAKE}` };
delete env.APPLYPILOT_DATA;
const server = spawn(process.execPath, ['server.mjs'], { cwd: APP, env, stdio: ['ignore', 'ignore', 'inherit'] });
let ctx, failed = 0;
const check = (name, fn) => { try { fn(); console.log(`ok    ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}\n      ${e.message.split('\n').slice(0, 6).join('\n      ')}`); } };
try {
  await sleep(1200);
  ctx = await chromium.launchPersistentContext(path.join(TMP, 'chrome'), { channel: 'chromium', headless: true, viewport: { width: 1200, height: 870 }, deviceScaleFactor: 2,
    args: [`--disable-extensions-except=${APP}/extension`, `--load-extension=${APP}/extension`] });
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 15000 });
  // The form is served at a made-up Greenhouse address; nothing reaches the real site.
  await ctx.route('https://job-boards.greenhouse.io/**', (r) => r.fulfill({ contentType: 'text/html', body: fs.readFileSync(path.join(ROOT, 'test/form.html'), 'utf8').replace('</form>', `${TRAPS}</form>`) }));
  const page = await ctx.newPage();
  await page.goto('https://job-boards.greenhouse.io/fakecowidgets/jobs/1234567');
  await page.bringToFront(); await sleep(800);
  await worker.evaluate(async () => { const [t] = await chrome.tabs.query({ url: 'https://job-boards.greenhouse.io/*' }); await startFill(t.id, { user: true }); }); // what the toolbar button calls
  await page.waitForFunction(() => document.getElementById('applypilot-report')?.dataset.status === 'done', null, { timeout: 60000 });
  await sleep(500);
  const got = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('form [id]')].filter((e) => 'value' in e && e.type !== 'submit').map((e) => [e.id, e.type === 'file' ? e.files[0]?.name || '' : e.type === 'checkbox' ? e.checked : e.value])));
  const want = { first_name: 'Alex', last_name: 'Example', email: 'alex@example.com', phone: '555-555-0100', resume: 'Alex Example Resume - Fakeco Widgets.pdf', cover_letter: '', linkedin: 'https://linkedin.com/in/alex-example',
    school: 'University of Example', state: 'TX', gender: 'Woman', auth: 'Yes', sponsor: 'No', arbitration: false };
  for (const [k, v] of Object.entries(want)) check(`${k}: ${JSON.stringify(v)}`, () => assert.equal(got[k], v));
  check('the written answer comes from Claude', () => assert.match(got.why, /billing page that 40 customers used/));
  check('Claude got the résumé text and not the file paths', () => { const sys = asked[0].system.map((s) => s.text).join('\n'); assert.match(sys, /billing page used by 40/); assert.doesNotMatch(sys, /Resume\.pdf/); });
  for (const [k, v] of Object.entries({ trap_clear: '', trap_faint: '', trap_far: '', trap_select: '', trap_filled: 'x', trap_combo: '', trap_clip: '', trap_slotted: '', trap_slot_faint: '', trap_slot_clip: '', trap_named: '', trap_named2: '' })) check(`hidden box left alone: ${k}`, () => assert.equal(got[k], v));
  const more = await page.evaluate(() => [document.querySelectorAll('[name="tr"]:checked, [name="tm"]:checked').length, document.getElementById('trap_host').shadowRoot.querySelector('input').value, document.getElementById('adult_Yes').checked]);
  check('hidden radios and web components are left alone; styled radios with a visible label still work', () => assert.deepEqual(more, [0, '', true]));
  check('a visible box in a closed web component is still filled', () => assert.ok(got.slot_ok));
  const seen = await page.evaluate(() => document.getElementById('applypilot-report').textContent);
  check('the page only gets counts', () => assert.deepEqual(Object.values(JSON.parse(seen)).map((v) => typeof v), ['number', 'number', 'number', 'number']));
  const { report } = JSON.parse(fs.readFileSync(path.join(APP, 'data/last-report.json'), 'utf8'));
  check('only the legal agreement is left to the person', () => assert.deepEqual(report.needsHuman.map((n) => n.why), ['legal agreement: you check this one']));
  const submits = await page.evaluate(() => window.submits);
  check('it never submits', () => assert.equal(submits, 0));
  if (shot) { await page.evaluate(() => scrollTo(0, 0)); await page.screenshot({ path: shot }); console.log(`saved ${shot}`); }
  await page.check('#arbitration'); await page.click('#submit');
  const csv = path.join(APP, 'data/applications.csv');
  for (let i = 0; i < 40 && !fs.existsSync(csv); i++) await sleep(250);
  check('after the person submits, it is logged', () => assert.match(fs.readFileSync(csv, 'utf8'), /1,\d{4}-\d\d-\d\d,Fakeco Widgets,Junior Widget Engineer,Applied,https:/));
} catch (e) { failed++; console.log(`FAIL  ${e.stack}`); } finally {
  await ctx?.close().catch(() => {}); server.kill(); claude.close();
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
