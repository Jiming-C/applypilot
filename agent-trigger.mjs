#!/usr/bin/env node
// Prints the one line of JS an agent runs in a job page to start a fill (or force a tracker log).
// The page never sees the agent token: it gets a one-time message signed with it.
//
//   mac = hex HMAC-SHA256(key = data/agent-token, message = `${action}|${origin}|${nonce}|${ts}`)
//
// The extension (background.js) checks the mac against the tab's own origin, the age (2 minutes at
// most) and that the nonce was never used. So a message copied by the page is useless on another
// site, after 2 minutes, or a second time.
//
//   node agent-trigger.mjs fill https://job-boards.greenhouse.io
//   node agent-trigger.mjs log  https://job-boards.greenhouse.io/acme/jobs/123   (any URL works; only its origin is signed)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ACTIONS = ['fill', 'log'];
export const TOKEN_FILE = path.join(HERE, 'data/agent-token');

export function readToken(file = TOKEN_FILE) { return fs.readFileSync(file, 'utf8').trim(); }

// The tab's origin, from an origin or any URL on the page. Only http(s) pages run ApplyPilot.
export function toOrigin(s) {
  const u = new URL(String(s));
  if (!/^https?:$/.test(u.protocol)) throw new Error(`not a web page origin: ${s}`);
  return u.origin;
}

export function signTrigger(action, origin, { token = readToken(), ts = Date.now(), nonce = crypto.randomBytes(16).toString('hex') } = {}) {
  if (!ACTIONS.includes(action)) throw new Error(`action must be one of: ${ACTIONS.join(', ')}`);
  const o = toOrigin(origin);
  const mac = crypto.createHmac('sha256', token).update(`${action}|${o}|${nonce}|${ts}`).digest('hex');
  return { applypilot: action, nonce, ts, mac };
}

// One line for the page. It posts the signed message at once, then again every 1.5s for up to 10s
// until ApplyPilot answers in #applypilot-report (a node written at or after the first post, so an
// old report from an earlier fill doesn't count). That covers a page whose content script isn't
// listening yet (still loading, or just reloaded by an update). Re-posts are the same message, and
// content.js drops a nonce it has seen, so they can never start a second fill.
export const RETRY_MS = 1500, RETRY_FOR_MS = 10000;
export const triggerJs = (msg) => `(()=>{const m=${JSON.stringify(msg)},t=Date.now(),post=()=>window.postMessage(m,'*');post();const i=setInterval(()=>{const n=document.getElementById('applypilot-report');if((n&&+(n.dataset.at||0)>=t)||Date.now()-t>=${RETRY_FOR_MS})return clearInterval(i);post()},${RETRY_MS})})()`;

const IS_MAIN = (() => { try { return !!process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1])); } catch { return false; } })();
if (IS_MAIN) {
  const [action, origin] = process.argv.slice(2);
  if (!ACTIONS.includes(action) || !origin) {
    console.error('usage: node agent-trigger.mjs <fill|log> <origin or page URL>');
    process.exit(2);
  }
  try {
    console.log(triggerJs(signTrigger(action, origin)));
  } catch (e) {
    console.error(e.code === 'ENOENT' ? `no agent token at ${TOKEN_FILE}: start the ApplyPilot server once to create it` : e.message);
    process.exit(1);
  }
}
