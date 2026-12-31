#!/usr/bin/env node
// Drive the Chrome Web Store developer dashboard in the user's own, signed-in
// Chrome. No API credentials needed. Covers what the CWS API cannot (creating an
// item, the listing and its pictures, the Privacy tab, visibility, testers,
// review status, cancelling a review) and what it can: new versions, submitting.
//
// Why Apple Events: browser-automation extensions (Claude in Chrome included)
// are blocked from chrome.google.com/webstore by Chrome itself. Chrome's
// "Allow JavaScript from Apple Events" is not. macOS only.
//
// Usage (every command prints one JSON object):
//   node cws-dashboard.mjs doctor
//   node cws-dashboard.mjs create        <zip>                      a new item; prints its itemId
//   node cws-dashboard.mjs upload        <itemId> <zip>             a new version of an item, as its draft
//   node cws-dashboard.mjs fill          <itemId> [listing.json]    every field and picture of all tabs, saved and read back
//   node cws-dashboard.mjs add-me-as-tester                         private items are visible only to the account's testers
//   node cws-dashboard.mjs status        <itemId>
//   node cws-dashboard.mjs watch         <itemId>                   status every 30 minutes, until the review is over
//   node cws-dashboard.mjs get           <itemId>
//   node cws-dashboard.mjs set           <itemId> [--description-file f] [--homepage url] [--support url] [--cancel-review]
//   node cws-dashboard.mjs cancel-review <itemId>
//   node cws-dashboard.mjs save          <itemId>
//   node cws-dashboard.mjs submit        <itemId> [--no-auto-publish] [--change-visibility]
//   node cws-dashboard.mjs js            <itemId> <tab> <file|->     tab: edit | package | privacy | distribution
//
// `set` only fills the form. Follow it with `save`, then `submit` when the
// change should go live. `submit` needs --change-visibility when the item becomes
// public, unlisted or private with it.
//
// Read-only: doctor, status, watch, get. The rest change things (js runs arbitrary
// code, so assume it does). Add --dry-run (or CWS_DRY_RUN=1) to read the page
// and report what a command would do, without filling or clicking.

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";

const DEVCONSOLE = "https://chrome.google.com/webstore/devconsole";
const DRY_RUN = process.argv.includes("--dry-run") || /^(1|true|yes)$/i.test(process.env.CWS_DRY_RUN || "");
const [, , cmd, itemId = "", ...rest] = process.argv.filter((a) => a !== "--dry-run");

function out(obj, code = 0) {
  process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
  process.exit(code);
}

function fail(error, hint) {
  out({ ok: false, error, ...(hint ? { hint } : {}) }, 1);
}

function flag(name) {
  const i = rest.indexOf(name);
  return i === -1 ? undefined : rest[i + 1];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Apple Events plumbing ────────────────────────────────────────────────────

// The Chrome the user signed in to, by process number. "Google Chrome" by name can also be a test browser that
// another program started; macOS then sends commands to whichever it likes.
let chrome = null;
function userChrome() {
  if (chrome) return chrome;
  const pids = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", maxBuffer: 1 << 26 }).split("\n")
    .filter((l) => /\/Google Chrome\.app\/Contents\/MacOS\/Google Chrome( |$)/.test(l) && !/--(headless|user-data-dir)/.test(l))
    .map((l) => parseInt(l, 10));
  if (pids.length !== 1) fail(pids.length ? "several-chromes" : "chrome-not-running", "Open Google Chrome and sign in to the CWS dashboard.");
  return (chrome = pids[0]);
}

// Run JXA with `chrome` and `args` in scope. It returns a string.
function osa(body, ...args) {
  try {
    return execFileSync("osascript", ["-l", "JavaScript", "-", ...args], {
      input: `function run(args) { const chrome = Application(${userChrome()}); ${body} }`,
      encoding: "utf8", timeout: 60_000, stdio: ["pipe", "pipe", "pipe"],
    }).trim();
  } catch (e) {
    const msg = String(e.stderr || e.message);
    if (/JavaScript.*(turned off|Apple Events)|-1723|not allowed/i.test(msg)) {
      fail("chrome-js-from-apple-events-off",
        "In Chrome: View > Developer > Allow JavaScript from Apple Events. Then re-run.");
    }
    if (/not authorized|-1743/i.test(msg)) {
      fail("automation-not-authorized",
        "macOS blocked this terminal from controlling Chrome. System Settings > Privacy & Security > Automation: allow it for Google Chrome.");
    }
    fail("osascript-failed", msg.slice(0, 400));
  }
}

// A tab is named by its id ("tab:123") or by part of its address. `whose` asks each window once;
// asking tab by tab takes seconds with many tabs open.
const TAB = "tab:";
const FIND = `const find = (name) => {
  const own = name.startsWith("${TAB}");
  for (const w of chrome.windows()) {
    const t = w.tabs.whose(own ? { id: name.slice(${TAB.length}) } : { url: { _contains: name } })();
    if (t.length) return t[0];
  }
};`;
const OPEN = `const open = (url) => {
  if (!chrome.windows.length) chrome.Window().make();
  const w = chrome.windows[0], active = w.activeTabIndex(), t = chrome.Tab({ url });
  w.tabs.push(t);
  w.activeTabIndex = active;
  return t;
};`;

// Show `url` in the tab whose address contains `match`, or in a new one, and return the tab's name.
const openTab = (url, match) => TAB + osa(`${FIND} ${OPEN} let t = find(args[1]); if (t) t.url = args[0]; else t = open(args[0]); return String(t.id());`, url, match);
// A tab of our own, for pages that have no item in their address. Close it when done.
const ownTab = (url) => TAB + osa(`${OPEN} return String(open(args[0]).id());`, url);
const closeTab = (tab) => osa(`${FIND} find(args[0])?.close();`, tab);

// Ask a tab something. `question` sees it as `t`.
function ask(match, question, ...more) {
  const res = osa(`${FIND} const t = find(args[0]); return t ? String(${question}) : "__NO_TAB__";`, match, ...more);
  if (res === "__NO_TAB__") fail("dashboard-tab-missing", "The dashboard tab was closed, or never opened.");
  return res;
}
// Empty while the tab is loading: until the new page arrives, the old one still answers.
const addressOf = (match) => ask(match, `t.loading() ? "" : t.url()`);
// Run synchronous JS in a tab. The braces give each call its own scope: all calls share one page,
// and declaring the same `const` twice there fails without an error.
const js = (match, code) => ask(match, "t.execute({ javascript: args[1] })", `{${code}\n}`);

// Run a function body in a tab and return what it returns. Chrome says nothing about errors in the page, so catch them there.
function jsJSON(match, code) {
  const raw = js(match, `try { JSON.stringify({ value: (function(){${code}\n})() ?? null }) } catch (e) { JSON.stringify({ threw: String(e) }) }`);
  if (!raw.startsWith("{")) fail("bad-js-result", "The code did not run. Is there a syntax error in it?");
  const { value, threw } = JSON.parse(raw);
  if (threw) fail("bad-js-result", threw);
  return value;
}

// Give a file to an <input type=file> in the page. `find` is an expression for the input.
// Sent in pieces, because one osascript argument can't hold a large file.
const MIME = { zip: "application/zip", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg" };
function giveFile(match, find, path) {
  const type = MIME[path.split(".").pop().toLowerCase()];
  if (!type) fail("bad-file-type", path);
  const b64 = readFileSync(path).toString("base64");
  js(match, "window.__cws = ''");
  for (let i = 0; i < b64.length; i += 400_000) js(match, `window.__cws += ${JSON.stringify(b64.slice(i, i + 400_000))}; ""`);
  const r = jsJSON(match, `${H}
    const input = ${find}; if (!input) return { error: 'no file input on the page' };
    const bytes = Uint8Array.from(atob(window.__cws), (c) => c.charCodeAt(0)); delete window.__cws;
    const box = new DataTransfer(); box.items.add(new File([bytes], ${JSON.stringify(basename(path))}, { type: ${JSON.stringify(type)} }));
    input.files = box.files; input.dispatchEvent(new Event('change', { bubbles: true }));
    return { bytes: bytes.length };`);
  if (r.error) fail(r.error, path);
  return r.bytes;
}

// ── Dashboard model ─────────────────────────────────────────────────────────

// Wait until `ready`, an expression, holds in a tab that was just sent to a dashboard page. Returns the page's address.
// Goes by the address before running anything: JS can hang in a sign-in page.
async function loaded(tab, ready) {
  let address, onDashboard;
  for (let i = 0; i < 40; i++) {
    await sleep(750);
    address = addressOf(tab);
    onDashboard = address.startsWith(DEVCONSOLE);
    if (onDashboard && js(tab, `${H} document.body && (${ready}) ? "1" : "0"`) === "1") return address;
  }
  // Not sooner: a signed-in user can pass through this address on the way.
  if (address.startsWith("https://accounts.google.com/")) {
    fail("not-signed-in", "Google wants the user to sign in again, in the dashboard tab that is open in Chrome. Ask them to, then re-run.");
  }
  fail("dashboard-did-not-load", onDashboard ? `${address} shows: ${js(tab, "document.body?.innerText.slice(0, 300)")}` : address || "The page is still loading.");
}

// From the start of the address: a sign-in page has the dashboard's address inside its own.
const PUBLISHER = new RegExp(`(?:^| )${DEVCONSOLE}/([0-9a-f-]{36})`);
let publisher = null;

async function ensurePublisher() {
  if (publisher) return publisher;
  const open = osa(`return chrome.windows().flatMap((w) => w.tabs.whose({ url: { _contains: "/webstore/devconsole/" } }).url()).join(" ");`);
  publisher = open.match(PUBLISHER)?.[1] ?? null;
  if (publisher) return publisher; // without taking over a tab that someone is using
  const address = await loaded(openTab(DEVCONSOLE, DEVCONSOLE), `${PUBLISHER}.test(location.href)`);
  return (publisher = address.match(PUBLISHER)[1]);
}

// The list of items, in a tab of our own.
async function openHome() {
  const tab = ownTab(`${DEVCONSOLE}/${await ensurePublisher()}`);
  await loaded(tab, "$iconBtn('New item')");
  return tab;
}

const TABS = { edit: "edit", package: "edit/package", privacy: "edit/privacy", distribution: "edit/distribution" };

// The item's tab: by address at first, then by id, so that a sign-in or a redirect can't lose it.
let page = null;
function MATCH() {
  if (!/^[a-p]{32}$/.test(itemId)) fail("bad-item-id", "Pass the 32-letter extension ID.");
  return page ?? `${itemId}/edit`;
}

async function gotoItem(section = "edit") {
  const match = MATCH(), path = TABS[section];
  if (!path) fail("bad-tab", Object.keys(TABS).join(" | "));
  page = openTab(`${DEVCONSOLE}/${await ensurePublisher()}/${itemId}/${path}`, match);
  await loaded(page, `$status() && location.pathname.endsWith(${JSON.stringify(path)})`);
}

// Shared in-page helpers, injected before each snippet.
const H = `
const $btn = (t) => [...document.querySelectorAll('button')].find(b => b.innerText.trim() === t);
const $iconBtn = (t) => [...document.querySelectorAll('button')].find(b => b.innerText.trim().endsWith(t)); // the icon's name is text too
const $field = (label) => [...document.querySelectorAll('input[type=text],input[type=url],textarea')].find(e => {
  let n = e; for (let k = 0; k < 7 && n; k++) { n = n.parentElement; const t = (n && n.innerText || '').trim();
    if (t && t.length < 300 && t.split('\\n')[0].trim().toLowerCase() === label.toLowerCase()) return true; }
  return false; });
const $set = (el, v) => { const p = Object.getPrototypeOf(el);
  Object.getOwnPropertyDescriptor(p, 'value').set.call(el, v);
  for (const ev of ['input', 'change', 'blur']) el.dispatchEvent(new Event(ev, { bubbles: true })); };
const $named = (type, name) => [...document.querySelectorAll('input[type=' + type + ']')].find(e => {
  const by = document.getElementById((e.getAttribute('aria-labelledby') || '').split(' ')[0]);
  return [e.ariaLabel, by && by.innerText.split('\\n')[0]].some(t => t && t.trim() === name); });
const $options = (label) => [...document.querySelectorAll('[role=listbox]')].find(e => e.ariaLabel === label);
const $chosen = (label) => $options(label)?.querySelector('[aria-selected=true]')?.innerText.trim();
const $status = () => ((document.body.innerText.match(/Status:\\s*([^\\n]+)/) || [])[1] || '').trim();
const $section = (title) => { // the smallest block that starts with this title and has a file input
  const input = [...document.querySelectorAll('input[type=file]')].find(e => { let n = e;
    while ((n = n.parentElement)) { const t = n.innerText.trim(); if (t.startsWith(title)) return true; if (t.length > 400) return false; } });
  let n = input; while (n && !n.innerText?.trim().startsWith(title)) n = n.parentElement;
  return n && { input, pictures: n.querySelectorAll('img[src^="https:"]').length, remove: [...n.querySelectorAll('[aria-label^="Remove image"]')].filter(b => b.offsetWidth) }; };
const $dialog = (needle) => [...document.querySelectorAll('[role=dialog],[role=alertdialog]')].find(d => d.innerText.includes(needle));
`;

function readListing() {
  return jsJSON(MATCH(), `${H}
    const ta = document.querySelector('textarea');
    const val = (l) => { const f = $field(l); return f ? f.value : null; };
    return {
      status: $status(),
      locked: ta ? ta.disabled : null,
      description: ta ? ta.value : null,
      homepage: val('Homepage URL'),
      support: val('Support URL'),
      promoVideo: val('Global promo video'),
      // Real errors only; field help text ("At least one is required") is always on the page.
      blockers: [...new Set(document.body.innerText.split('\\n').map(t => t.trim())
        .filter(t => t && t.length < 200 && /may not edit|unable to publish|is invalid|please (fix|provide|add)|must (be|have|add)/i.test(t)))].slice(0, 8),
    };`);
}

// Newest first: the draft, then what is published. Needs the package tab.
const versions = () => jsJSON(MATCH(), `return [...document.body.innerText.matchAll(/Version\\s+(\\d+(?:\\.\\d+){0,3})/g)].map(m => m[1]);`);

// What the open dialogs say. A closed one can stay in the page, but is not drawn.
const dialogs = () => jsJSON(MATCH(), `return [...document.querySelectorAll('[role=dialog],[role=alertdialog]')]
  .filter(d => d.getClientRects().length).map(d => d.innerText.trim()).join('\\n');`);

// The same, once it matches, or else after 15 seconds.
async function dialogsSaying(expected) {
  let said = "";
  for (let i = 0; i < 15 && !expected.test(said); i++) {
    await sleep(1000);
    said = dialogs();
  }
  return said;
}

// The status after a click that should change it. An open page can keep showing the old one, so load it again.
async function newStatus(changed) {
  await sleep(5000);
  const said = dialogs(); // loading the page closes them
  for (let i = 0; ; i++) {
    await gotoItem("edit");
    const status = js(MATCH(), `${H} $status()`);
    if (changed(status)) return status;
    if (i === 4) fail("status-did-not-change", `Still "${status}". ${said && `A dialog said: "${said}" `}Check it with status before trying again.`);
    await sleep(5000);
  }
}

// ── Commands ────────────────────────────────────────────────────────────────

async function main() {
  if (process.platform !== "darwin") fail("macos-only", "Hand dashboard steps to the user on this platform.");

  switch (cmd) {
    case "doctor": {
      closeTab(await openHome());
      out({ ok: true, publisher, note: "Chrome accepts JavaScript from Apple Events and the dashboard loads." });
    }

    case "create": {
      const zip = itemId;
      if (!zip?.endsWith(".zip")) fail("usage", "create <zip>");
      const home = await openHome();
      if (DRY_RUN) {
        closeTab(home);
        out({ ok: true, dryRun: true, would: `upload ${zip} as a new item` });
      }
      js(home, `${H} $iconBtn('New item').click(); ""`);
      await sleep(1500);
      const bytes = giveFile(home, `$dialog('Add new item')?.querySelector('input[type=file]')`, zip);
      for (let i = 0; i < 60; i++) {
        await sleep(1000);
        const id = js(home, "location.pathname").match(/\/([a-p]{32})\//)?.[1];
        if (id) out({ ok: true, itemId: id, bytes });
      }
      fail("upload-did-not-finish", js(home, `${H} $dialog('Add new item')?.innerText || document.body.innerText.slice(0, 400)`));
    }

    case "upload": {
      const [zip] = rest;
      if (!zip?.endsWith(".zip")) fail("usage", "upload <itemId> <zip>");
      const { version } = JSON.parse(execFileSync("unzip", ["-p", zip, "manifest.json"], { encoding: "utf8" }));
      await gotoItem("package");
      const [from] = versions();
      if (from === version) fail("version-already-there", `The store already has ${version}. Bump the version and build again.`);
      const r = jsJSON(MATCH(), `${H}
        const b = $iconBtn('Upload new package'); if (!b) return { error: 'no Upload new package button' };
        if (b.disabled) return { error: 'Upload new package is disabled, as it is while in review' };
        ${DRY_RUN ? "" : "b.click();"} return {};`);
      if (r.error) fail(r.error, "See status. cancel-review ends a review.");
      if (DRY_RUN) out({ ok: true, dryRun: true, itemId, from, to: version, would: `upload ${zip}` });
      await sleep(1500);
      giveFile(MATCH(), `$dialog('Upload new package')?.querySelector('input[type=file]')`, zip);
      let said = "";
      for (let i = 0; i < 60 && versions()[0] !== version; i++) {
        await sleep(1000);
        said = js(MATCH(), `${H} $dialog('Upload new package')?.innerText ?? ""`) || said;
      }
      // Reload and read back, so "uploaded" means the server has it.
      await gotoItem("package");
      if (versions()[0] !== version) fail("upload-did-not-finish", said.slice(0, 400));
      out({ ok: true, itemId, from, to: version });
    }

    case "fill": {
      out({ ok: true, itemId, ...(await fill(rest[0] || "store/listing.json")) });
    }

    case "add-me-as-tester": {
      // The testers of private items belong to the publisher account, not to an item.
      const url = `${DEVCONSOLE}/${await ensurePublisher()}/settings`;
      const tab = ownTab(url);
      const ME = `[...document.querySelectorAll('[aria-label^="Google Account:"]')].map(e => e.ariaLabel.match(/\\(([^)]+@[^)]+)\\)/)?.[1]).find(Boolean)`;
      const read = async () => {
        await loaded(tab, `$field('Trusted tester accounts') && ${ME}`);
        return jsJSON(tab, `${H} return { me: ${ME}, testers: $field('Trusted tester accounts').value.split(/[\\s,]+/).filter(Boolean) };`);
      };
      const before = await read();
      const done = (r) => { closeTab(tab); out(r); };
      if (before.testers.includes(before.me)) done({ ok: true, changed: false, testers: before.testers.length });
      if (DRY_RUN) done({ ok: true, dryRun: true, would: "add the signed-in account to the testers" });
      js(tab, `${H} $set($field('Trusted tester accounts'), ${JSON.stringify([...before.testers, before.me].join(", "))}); ""`);
      await sleep(1000);
      const saved = js(tab, `${H} (() => { const b = $btn('Save changes'); if (!b || b.disabled) return "0"; b.click(); return "1"; })()`);
      if (saved !== "1") fail("save-disabled", "settings");
      await sleep(4000);
      openTab(url, tab);
      const after = await read();
      done({ ok: after.testers.includes(after.me), changed: true, testers: after.testers.length });
    }

    case "status": {
      await gotoItem("edit");
      const l = readListing();
      await gotoItem("package");
      out({ ok: true, itemId, status: l.status, locked: l.locked, versions: versions(), blockers: l.blockers });
    }

    case "watch": {
      // Each check runs on its own, so a page that did not load, or a restarted Chrome, costs one check.
      // Stop at once on what waiting can't mend (a first check that fails, a sign-in), and after 12 hours without a reading.
      for (let first = true, unread = 0; ; first = false) {
        const s = JSON.parse(spawnSync(process.execPath, [process.argv[1], "status", itemId], { encoding: "utf8" }).stdout);
        console.error(new Date().toISOString(), s.status ?? s.error);
        unread = s.ok ? 0 : unread + 1;
        if (s.ok ? !/pending/i.test(s.status) : first || unread === 24 || s.error === "not-signed-in") out(s, s.ok ? 0 : 1);
        await sleep(30 * 60_000);
      }
    }

    case "get": {
      await gotoItem("edit");
      out({ ok: true, itemId, ...readListing() });
    }

    case "set": {
      const descFile = flag("--description-file");
      const homepage = flag("--homepage");
      const support = flag("--support");
      if (!descFile && !homepage && !support) fail("nothing-to-set", "--description-file, --homepage or --support");
      const description = descFile ? readFileSync(descFile, "utf8").replace(/\s+$/, "") : null;
      if (description && description.length > 16000) fail("description-too-long", `${description.length} > 16000`);

      await gotoItem("edit");
      let l = readListing();
      if (DRY_RUN) {
        if (l.locked && !rest.includes("--cancel-review")) {
          fail("listing-locked", `Status "${l.status}": a real run would stop here. Add --cancel-review to cancel the review first.`);
        }
        const change = (from, to) => (to === null || to === undefined ? undefined : { from, to, changes: from !== to });
        out({
          ok: true, dryRun: true, itemId, status: l.status,
          wouldCancelReview: !!l.locked,
          changes: {
            description: description === null ? undefined
              : { fromLength: (l.description || "").length, toLength: description.length, changes: (l.description || "") !== description },
            homepage: change(l.homepage, homepage),
            support: change(l.support, support),
          },
          note: "Nothing was filled or clicked.",
        });
      }
      if (l.locked) {
        if (!rest.includes("--cancel-review")) {
          fail("listing-locked", `Status "${l.status}": the listing can't be edited while in review. Re-run with --cancel-review (the uploaded package stays in the draft), then save and submit again.`);
        }
        await cancelReview();
        l = readListing();
        if (l.locked) fail("still-locked", l.status);
      }
      const res = jsJSON(MATCH(), `${H}
        const r = {};
        const d = ${JSON.stringify(description)}, h = ${JSON.stringify(homepage ?? null)}, s = ${JSON.stringify(support ?? null)};
        if (d !== null) { const ta = document.querySelector('textarea'); $set(ta, d); r.description = ta.value.length; }
        if (h !== null) { const f = $field('Homepage URL'); if (!f) return { error: 'no Homepage URL field' }; $set(f, h); r.homepage = f.value; }
        if (s !== null) { const f = $field('Support URL'); if (!f) return { error: 'no Support URL field' }; $set(f, s); r.support = f.value; }
        const b = $btn('Save draft'); r.saveEnabled = !!b && !b.disabled;
        return r;`);
      if (res.error) fail(res.error);
      out({ ok: true, itemId, filled: res, next: "Run `save`, then `submit` to send it for review." });
    }

    case "cancel-review": {
      await gotoItem("edit");
      if (DRY_RUN) {
        const l = readListing();
        out({ ok: true, dryRun: true, itemId, status: l.status, inReview: !!l.locked,
          would: l.locked ? "cancel the review (the uploaded package stays in the draft)" : "nothing: the item is not in review" });
      }
      out({ ok: true, itemId, status: await cancelReview() });
    }

    case "save": {
      // On the page as it stands: loading it again would drop what `set` filled in.
      const hint = "save works on the form that `set` just filled in. Run set again.";
      if (!addressOf(MATCH()).startsWith(DEVCONSOLE)) fail("no-form-open", hint);
      if (DRY_RUN) {
        const s = jsJSON(MATCH(), `${H}
          const b = $btn('Save draft'); return { status: $status(), saveEnabled: !!b && !b.disabled };`);
        out({ ok: true, dryRun: true, itemId, ...s,
          would: s.saveEnabled ? "click Save draft" : "fail: Save draft is disabled (nothing changed, or the item is in review)" });
      }
      const r = jsJSON(MATCH(), `${H}
        const b = $btn('Save draft'); if (!b) return { error: 'no Save draft button' };
        if (b.disabled) return { error: 'Save draft is disabled (nothing changed, or the item is in review)' };
        b.click(); return { clicked: true };`);
      if (r.error) fail(r.error, hint);
      await sleep(4000);
      // Reload and read back, so "saved" means the server has it.
      await gotoItem("edit");
      const l = readListing();
      out({ ok: true, itemId, status: l.status, descriptionLength: (l.description || "").length, homepage: l.homepage, support: l.support });
    }

    case "submit": {
      await gotoItem("edit");
      const auto = !rest.includes("--no-auto-publish");
      if (DRY_RUN) {
        const s = jsJSON(MATCH(), `${H}
          const b = $btn('Submit for review');
          return { status: $status(), submitEnabled: !!b && !b.disabled,
            blockers: b && b.disabled ? [...document.body.innerText.matchAll(/[^\\n]*(?:required|must|missing|may not)[^\\n]*/gi)].map(m=>m[0]).slice(0,6) : [] };`);
        out({ ok: s.submitEnabled, dryRun: true, itemId, autoPublish: auto, ...s,
          would: s.submitEnabled ? "click Submit for review and confirm the dialog" : "fail: Submit for review is disabled",
          note: "A dry run can't see whether the item's visibility would change. If it would, submit stops unless it has --change-visibility." }, s.submitEnabled ? 0 : 1);
      }
      const r = jsJSON(MATCH(), `${H}
        const b = $btn('Submit for review'); if (!b) return { error: 'no Submit for review button' };
        if (b.disabled) return { error: 'Submit for review is disabled', blockers: [...document.body.innerText.matchAll(/[^\\n]*(?:required|must|missing|may not)[^\\n]*/gi)].map(m=>m[0]).slice(0,6) };
        b.click(); return { clicked: true };`);
      if (r.error) fail(r.error, r.blockers);
      await sleep(2500);
      const confirm = (dialog) => {
        const c = jsJSON(MATCH(), `${H}
          const d = $dialog(${JSON.stringify(dialog)}); if (!d) return { error: 'no confirmation dialog' };
          const go = [...d.querySelectorAll('button')].find(b => /^submit for review$/i.test(b.innerText.trim()));
          if (!go) return { error: 'no confirm button' };
          go.click(); return {};`);
        if (c.error) fail(c.error, dialogs());
      };
      const autoPublish = jsJSON(MATCH(), `${H}
        const cb = $dialog('for review?')?.querySelector('input[type=checkbox]');
        if (cb && cb.checked !== ${auto}) cb.click();
        return cb?.checked;`);
      confirm("for review?");
      // If the visibility changes too, the store asks once more.
      const said = await dialogsSaying(/visibility will change|was submitted for review/i);
      if (/visibility will change/i.test(said)) {
        if (!rest.includes("--change-visibility")) {
          fail("visibility-would-change", `Nothing was submitted. The store says: "${said}" If that is what the user wants, run submit with --change-visibility.`);
        }
        await sleep(2500);
        confirm("visibility will change");
        await dialogsSaying(/was submitted for review/i);
      }
      out({ ok: true, itemId, status: await newStatus((s) => /pending/i.test(s)), autoPublish });
    }

    case "js": {
      const [section, file] = rest;
      if (!section || !file) fail("usage", "js <itemId> <edit|package|privacy|distribution> <file|->");
      if (DRY_RUN) {
        out({ ok: true, dryRun: true, itemId, would: `run ${file === "-" ? "stdin" : file} on the ${section} tab`,
          note: "js runs arbitrary code, so --dry-run does not execute it, not even reads." });
      }
      await gotoItem(section);
      const code = readFileSync(file === "-" ? 0 : file, "utf8");
      out({ ok: true, itemId, result: jsJSON(MATCH(), `${H} return (function(){${code}\n})();`) });
    }

    default:
      fail("usage", "doctor | create | upload | fill | add-me-as-tester | status | watch | get | set | cancel-review | save | submit | js   (see header of this file)");
  }
}

// Fill every tab of a listing from one JSON file, then read back what the server kept.
async function fill(file) {
  const L = JSON.parse(readFileSync(file, "utf8"));
  const description = readFileSync(L.description, "utf8").trim();
  const pictures = [["Store icon", [L.icon]], ["Screenshots", L.screenshots], ["Small promo tile", [L.smallTile]], ["Marquee promo tile", [L.marquee]]];
  for (const path of pictures.flatMap(([, paths]) => paths)) readFileSync(path);

  const fields = (values) => {
    const r = jsJSON(MATCH(), `${H} for (const [label, value] of ${JSON.stringify(Object.entries(values))}) {
      const f = $field(label); if (!f) return { error: 'no field: ' + label }; $set(f, value); } return {};`);
    if (r.error) fail(r.error);
  };
  const tick = (type, name, on) => {
    const r = jsJSON(MATCH(), `${H} const e = $named(${JSON.stringify(type)}, ${JSON.stringify(name)});
      if (!e) return { error: 'no ${type}: ' + ${JSON.stringify(name)} }; if (e.checked !== ${on}) e.click(); return { on: e.checked };`);
    if (r.error) fail(r.error);
    if (r.on !== on) fail("did-not-change", name);
  };
  const choose = async (label, option) => {
    const r = jsJSON(MATCH(), `${H} const list = $options(${JSON.stringify(label)});
      const o = list && [...list.querySelectorAll('[role=option]')].find(o => o.innerText.trim() === ${JSON.stringify(option)});
      if (!o) return { error: 'no such option', options: list && [...list.querySelectorAll('[role=option]')].map(o => o.innerText.trim()) };
      list.closest('[jscontroller]').querySelector('[role=combobox]')?.click(); o.click(); return {};`);
    if (r.error) fail(`${label}: ${r.error}`, r.options);
    await sleep(500);
  };
  const save = async (section, read) => {
    for (let i = 0; ; i++) { // it is off for a moment after an upload
      const on = js(MATCH(), `${H} (() => { const b = $btn('Save draft'); if (!b || b.disabled) return "0"; b.click(); return "1"; })()`);
      if (on === "1") break;
      if (i === 20) fail("save-disabled", section);
      await sleep(700);
    }
    await sleep(5000);
    await gotoItem(section);
    await sleep(1500);
    return jsJSON(MATCH(), `${H} ${read}`);
  };

  await gotoItem("edit");
  await sleep(1500);
  const { status, locked } = readListing();
  if (locked) fail("listing-locked", `Status "${status}": run cancel-review first.`);
  if (DRY_RUN) return { dryRun: true, status, would: "replace every field and picture with these", listing: { ...L, description } };
  fields({ Description: description, "Homepage URL": L.homepage, "Support URL": L.support });
  await choose("Category", L.category);
  await choose("Language", L.language);
  const count = (title) => jsJSON(MATCH(), `${H} return $section(${JSON.stringify(title)})?.pictures ?? -1;`);
  // A dialog ignores clicks until it has opened, which is slow in a background tab: `nudge` runs on every look.
  const settle = async (title, n, nudge = "") => {
    for (let i = 0; i < 40; i++) {
      await sleep(700);
      if (count(title) === n) return;
      if (nudge) js(MATCH(), `${H} ${nudge} ""`);
    }
    fail("pictures-did-not-settle", `${title}: expected ${n}`);
  };
  for (const [title, paths] of pictures) {
    for (let n = count(title); n > 0; n--) { // replace what is there
      js(MATCH(), `${H} $section(${JSON.stringify(title)}).remove[0].click(); ""`);
      await settle(title, n - 1, `[...$dialog('Remove Image')?.querySelectorAll('button') ?? []].find(b => b.innerText.trim() === 'Remove')?.click();`);
    }
    for (const [i, path] of paths.entries()) {
      giveFile(MATCH(), `$section(${JSON.stringify(title)})?.input`, path);
      await settle(title, i + 1);
    }
  }
  const listing = await save("edit", `return { description: document.querySelector('textarea').value.length, category: $chosen('Category'), language: $chosen('Language'),
    homepage: $field('Homepage URL').value, support: $field('Support URL').value,
    pictures: ${JSON.stringify(pictures.map(([t]) => t))}.map(t => [t, $section(t)?.pictures ?? null]) };`);

  await gotoItem("privacy");
  await sleep(1500);
  fields({ "Single purpose description": L.singlePurpose, ...L.justifications, "Privacy policy URL": L.privacyPolicy });
  const boxes = jsJSON(MATCH(), `${H} return [...document.querySelectorAll('input[type=checkbox]')].map(e => (e.ariaLabel || '').trim());`);
  const certificates = boxes.filter((b) => b.startsWith("I do not "));
  const kinds = boxes.filter((b) => b && !certificates.includes(b));
  for (const kind of L.dataCollected) if (!kinds.includes(kind)) fail(`no such data type: ${kind}`, kinds);
  for (const kind of kinds) tick("checkbox", kind, L.dataCollected.includes(kind));
  for (const c of certificates) tick("checkbox", c, L.certifyLimitedUse === true);
  const privacy = await save("privacy", `return { ticked: [...document.querySelectorAll('input[type=checkbox]:checked')].map(e => e.ariaLabel.trim()),
    singlePurpose: $field('Single purpose description').value, policy: $field('Privacy policy URL').value };`);

  await gotoItem("distribution");
  await sleep(1500);
  tick("radio", L.visibility, true);
  const distribution = await save("distribution", `return { visibility: ['Public', 'Unlisted', 'Private'].find(v => $named('radio', v)?.checked) };`);
  return { listing, privacy, distribution };
}

async function cancelReview() {
  const r = jsJSON(MATCH(), `${H}
    const more = $btn('more_vert'); if (!more) return { error: 'no item menu' };
    more.click();
    const item = [...document.querySelectorAll('[role=menuitem],button,li,span')].find(e => (e.innerText || '').trim() === 'Cancel review');
    if (!item) return { error: 'no Cancel review in the menu (not in review?)' };
    item.click(); return { opened: true };`);
  if (r.error) fail(r.error);
  await sleep(1500);
  const c = jsJSON(MATCH(), `${H}
    const d = $dialog('cancel the review'); if (!d) return { error: 'no confirmation dialog' };
    [...d.querySelectorAll('button')].find(b => b.innerText.trim() === 'Cancel review').click(); return { confirmed: true };`);
  if (c.error) fail(c.error);
  return newStatus((s) => !/pending/i.test(s));
}

main().catch((e) => fail("unexpected", String(e && e.stack || e)));
