#!/usr/bin/env node
// Drive the Chrome Web Store developer dashboard in the user's own, signed-in
// Chrome. Covers what the CWS API cannot: creating an item, the listing and its
// pictures, the Privacy tab, visibility, testers, review status, cancelling a
// review, saving and submitting.
//
// Why Apple Events: browser-automation extensions (Claude in Chrome included)
// are blocked from chrome.google.com/webstore by Chrome itself. Chrome's
// "Allow JavaScript from Apple Events" is not. macOS only.
//
// Usage (every command prints one JSON object):
//   node cws-dashboard.mjs doctor
//   node cws-dashboard.mjs create        <zip>                      a new item; prints its itemId
//   node cws-dashboard.mjs fill          <itemId> [listing.json]    every field and picture of all tabs, saved and read back
//   node cws-dashboard.mjs add-me-as-tester                         private items are visible only to the account's testers
//   node cws-dashboard.mjs status        <itemId>
//   node cws-dashboard.mjs get           <itemId>
//   node cws-dashboard.mjs set           <itemId> [--description-file f] [--homepage url] [--support url] [--cancel-review]
//   node cws-dashboard.mjs cancel-review <itemId>
//   node cws-dashboard.mjs save          <itemId>
//   node cws-dashboard.mjs submit        <itemId> [--no-auto-publish]
//   node cws-dashboard.mjs js            <itemId> <tab> <file|->     tab: edit | package | privacy | distribution
//
// `set` only fills the form. Follow it with `save`, then `submit` when the
// change should go live. New versions of an existing item go through the CWS API.
//
// Read-only: doctor, status, get. The rest change things (js runs arbitrary
// code, so assume it does). Add --dry-run (or CWS_DRY_RUN=1) to read the page
// and report what a command would do, without filling or clicking.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";

const DEVCONSOLE = "https://chrome.google.com/webstore/devconsole";
const DRY_RUN = process.argv.includes("--dry-run") || /^(1|true|yes)$/i.test(process.env.CWS_DRY_RUN || "");
const [, , cmd, itemId, ...rest] = process.argv.filter((a) => a !== "--dry-run");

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

// Show `url` in the tab whose address contains `match`, or in a new one.
const openTab = (url, match) => osa(`${FIND} ${OPEN} const t = find(args[1]); if (t) t.url = args[0]; else open(args[0]);`, url, match);
// A tab of our own, for pages that have no item in their address. Close it when done.
const ownTab = (url) => TAB + osa(`${OPEN} return String(open(args[0]).id());`, url);
const closeTab = (tab) => osa(`${FIND} find(args[0])?.close();`, tab);

// Run synchronous JS in a tab. The braces give each call its own scope: all calls share one page,
// and declaring the same `const` twice there fails without an error.
function js(match, code) {
  const res = osa(`${FIND} const t = find(args[0]); return t ? String(t.execute({ javascript: args[1] })) : "__NO_TAB__";`, match, `{${code}\n}`);
  if (res === "__NO_TAB__") fail("dashboard-tab-missing");
  return res;
}

function jsJSON(match, code) {
  const raw = js(match, `JSON.stringify((function(){${code}})())`);
  try { return JSON.parse(raw); } catch { fail("bad-js-result", raw.slice(0, 300)); }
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

let publisher = null;

async function ensurePublisher() {
  if (publisher) return publisher;
  const open = osa(`return chrome.windows().flatMap((w) => w.tabs.whose({ url: { _contains: "/webstore/devconsole/" } }).url()).join(" ");`);
  publisher = open.match(/\/devconsole\/([0-9a-f-]{36})/)?.[1] ?? null;
  if (publisher) return publisher; // without taking over a tab that someone is using
  openTab(DEVCONSOLE, "/webstore/devconsole");
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    const loc = js("/webstore/devconsole", "location.href");
    const m = loc.match(/\/devconsole\/([0-9a-f-]{36})/);
    if (m) return (publisher = m[1]);
  }
  const loc = osa(`return chrome.windows[0].activeTab.url();`);
  if (/accounts\.google\.com/.test(loc)) fail("not-signed-in", "Sign in to the Chrome Web Store dashboard in Chrome, then re-run.");
  fail("publisher-not-found", loc);
}

const TABS = { edit: "edit", package: "edit/package", privacy: "edit/privacy", distribution: "edit/distribution" };

async function gotoItem(section = "edit") {
  if (!itemId || !/^[a-p]{32}$/.test(itemId)) fail("bad-item-id", "Pass the 32-letter extension ID.");
  const pub = await ensurePublisher();
  const path = TABS[section];
  if (!path) fail("bad-tab", Object.keys(TABS).join(" | "));
  openTab(`${DEVCONSOLE}/${pub}/${itemId}/${path}`, `${itemId}/edit`);
  // Wait for the item header (status line) and, on edit, the form.
  for (let i = 0; i < 40; i++) {
    await sleep(750);
    const ready = js(`${itemId}/edit`,
      `(document.body && /Status:/.test(document.body.innerText) && location.pathname.endsWith(${JSON.stringify(path)})) ? "1" : "0"`);
    if (ready === "1") return;
  }
  fail("dashboard-did-not-load");
}

const MATCH = () => `${itemId}/edit`;

// Shared in-page helpers, injected before each snippet.
const H = `
const $btn = (t) => [...document.querySelectorAll('button')].find(b => b.innerText.trim() === t);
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

async function waitStatus(pred, ms = 20000) {
  for (let t = 0; t < ms; t += 1000) {
    await sleep(1000);
    const s = js(MATCH(), `${H} $status()`);
    if (pred(s)) return s;
  }
  return js(MATCH(), `${H} $status()`);
}

// ── Commands ────────────────────────────────────────────────────────────────

async function main() {
  if (process.platform !== "darwin") fail("macos-only", "Hand dashboard steps to the user on this platform.");

  switch (cmd) {
    case "doctor": {
      const pub = await ensurePublisher();
      out({ ok: true, publisher: pub, note: "Chrome accepts JavaScript from Apple Events and the dashboard is signed in." });
    }

    case "create": {
      const zip = itemId;
      if (!zip?.endsWith(".zip")) fail("usage", "create <zip>");
      const home = ownTab(`${DEVCONSOLE}/${await ensurePublisher()}`);
      let open;
      for (let i = 0; i < 20 && !open; i++) {
        await sleep(500);
        open = js(home, `${H} (() => { const b = [...document.querySelectorAll('button')].find(b => /New item$/.test(b.innerText.trim())); if (b) b.click(); return b ? "1" : ""; })()`);
      }
      if (!open) fail("no-new-item-button");
      await sleep(1500);
      if (DRY_RUN) {
        closeTab(home);
        out({ ok: true, dryRun: true, would: `upload ${zip} as a new item` });
      }
      const bytes = giveFile(home, `$dialog('Add new item')?.querySelector('input[type=file]')`, zip);
      for (let i = 0; i < 60; i++) {
        await sleep(1000);
        const id = js(home, "location.pathname").match(/\/([a-p]{32})\//)?.[1];
        if (id) out({ ok: true, itemId: id, bytes });
      }
      fail("upload-did-not-finish", js(home, `${H} $dialog('Add new item')?.innerText || document.body.innerText.slice(0, 400)`));
    }

    case "fill": {
      out({ ok: true, itemId, ...(await fill(rest[0] || "store/listing.json")) });
    }

    case "add-me-as-tester": {
      // The testers of private items belong to the publisher account, not to an item.
      const url = `${DEVCONSOLE}/${await ensurePublisher()}/settings`;
      const tab = ownTab(url);
      const read = () => jsJSON(tab, `${H} const f = $field('Trusted tester accounts');
        const me = [...document.querySelectorAll('[aria-label^="Google Account:"]')].map(e => e.ariaLabel.match(/\\(([^)]+@[^)]+)\\)/)?.[1]).find(Boolean);
        return { ready: !!f && !!me && location.pathname.endsWith('/settings'), me, testers: f ? f.value.split(/[\\s,]+/).filter(Boolean) : [] };`);
      const load = async () => {
        for (let i = 0; i < 30; i++) { await sleep(700); const r = read(); if (r.ready) return r; }
        fail("settings-did-not-load");
      };
      const before = await load();
      const done = (r) => { closeTab(tab); out(r); };
      if (before.testers.includes(before.me)) done({ ok: true, changed: false, testers: before.testers.length });
      if (DRY_RUN) done({ ok: true, dryRun: true, would: "add the signed-in account to the testers" });
      js(tab, `${H} $set($field('Trusted tester accounts'), ${JSON.stringify([...before.testers, before.me].join(", "))}); ""`);
      await sleep(1000);
      const saved = js(tab, `${H} (() => { const b = $btn('Save changes'); if (!b || b.disabled) return "0"; b.click(); return "1"; })()`);
      if (saved !== "1") fail("save-disabled", "settings");
      await sleep(4000);
      js(tab, `location.reload(); ""`);
      await sleep(2000);
      const after = await load();
      done({ ok: after.testers.includes(after.me), changed: true, testers: after.testers.length });
    }

    case "status": {
      await gotoItem("edit");
      const l = readListing();
      await gotoItem("package");
      const versions = jsJSON(MATCH(), `${H}
        return [...document.body.innerText.matchAll(/Version\\s+(\\d+(?:\\.\\d+){0,3})/g)].map(m => m[1]);`);
      out({ ok: true, itemId, status: l.status, locked: l.locked, versions, blockers: l.blockers });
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
        await gotoItem("edit");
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
      await gotoItem("edit");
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
      if (r.error) fail(r.error);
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
          would: s.submitEnabled ? "click Submit for review and confirm the dialog" : "fail: Submit for review is disabled" }, s.submitEnabled ? 0 : 1);
      }
      const r = jsJSON(MATCH(), `${H}
        const b = $btn('Submit for review'); if (!b) return { error: 'no Submit for review button' };
        if (b.disabled) return { error: 'Submit for review is disabled', blockers: [...document.body.innerText.matchAll(/[^\\n]*(?:required|must|missing|may not)[^\\n]*/gi)].map(m=>m[0]).slice(0,6) };
        b.click(); return { clicked: true };`);
      if (r.error) fail(r.error, r.blockers);
      await sleep(2500);
      const c = jsJSON(MATCH(), `${H}
        const d = $dialog('for review?'); if (!d) return { error: 'no confirmation dialog' };
        const cb = d.querySelector('input[type=checkbox]');
        if (cb && cb.checked !== ${auto}) cb.click();
        const go = [...d.querySelectorAll('button')].find(b => /^submit for review$/i.test(b.innerText.trim()));
        if (!go) return { error: 'no confirm button' };
        go.click(); return { autoPublish: cb ? cb.checked : null };`);
      if (c.error) fail(c.error);
      const status = await waitStatus((s) => /pending/i.test(s));
      out({ ok: /pending/i.test(status), itemId, status, autoPublish: c.autoPublish });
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
      out({ ok: true, itemId, result: js(MATCH(), `${H}\n(function(){${code}\n})()`) });
    }

    default:
      fail("usage", "doctor | status | get | set | cancel-review | save | submit | js   (see header of this file)");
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
  return waitStatus((s) => !/pending/i.test(s));
}

main().catch((e) => fail("unexpected", String(e && e.stack || e)));
