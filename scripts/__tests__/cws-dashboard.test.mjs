// Runs cws-dashboard.mjs against a stand-in for Chrome and the Web Store dashboard, so it works without
// macOS, Chrome or an account. `osascript` on PATH is a stub that runs each script in this process, on tabs made
// of jsdom. The pages copy what the real dashboard was seen to do; they can't show that it still does.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

const TOOL = fileURLToPath(new URL("../../skills/cws-ship/scripts/cws-dashboard.mjs", import.meta.url));
const CONSOLE = "https://chrome.google.com/webstore/devconsole";
const PUBLISHER = "00000000-0000-0000-0000-000000000000";
const ITEM = "a".repeat(32);
const HOME = `${CONSOLE}/${PUBLISHER}`;
const EDIT = `${HOME}/${ITEM}/edit`;

// ── The dashboard ───────────────────────────────────────────────────────────

let store, tabs, chromeRuns;
beforeEach(() => {
  store = { signedIn: true, status: "Published - public", versions: ["0.1.0"], description: "Old text", obeys: true, uploads: [] };
  tabs = [];
  chromeRuns = true;
});

const inReview = () => store.status === "Pending review";
const off = (condition) => (condition ? "disabled" : "");

function visit(address) {
  if (!store.signedIn) {
    // As Google sends it: the page that was asked for is readable in the address.
    return page(`https://accounts.google.com/v3/signin/confirmidentifier?continue=${address}`, "<h1>Verify it's you</h1>");
  }
  if (store.broken) return page(address, `<h1>${store.broken}</h1>`);
  if (address === CONSOLE) address = HOME;
  if (address === HOME) {
    const home = page(address, "<button><i>add</i><p>New item</p></button>");
    home.on("New item", () => home.dialog("Add new item <input type=file>", { change: () => home.reconfigure({ url: EDIT }) }));
    return home;
  }
  const status = store.nextStatus?.shift() ?? store.status;
  if (address.endsWith("/edit/package")) {
    const pack = page(address, `<div>Status: ${status}</div><button ${off(inReview())}><i>upload</i><p>Upload new package</p></button>
      ${store.versions.map((v) => `<p>Version ${v}</p>`).join("")}`);
    pack.on("Upload new package", () => pack.dialog("Upload new package <input type=file><p id=said></p>", {
      change: ({ target }) => {
        store.uploads.push(target.files[0].size);
        if (store.obeys) store.versions = ["0.1.1", "0.1.0"];
        else pack.window.document.querySelector("#said").textContent = "Invalid version number in manifest";
      },
    }));
    return pack;
  }
  const edit = page(address, `<div>Status: ${status}</div><textarea ${off(inReview())}>${store.description}</textarea>
    <button>Save draft</button><button ${off(inReview())}>Submit for review</button><button>more_vert</button>`);
  // None of these change the open page, as with an update of a published item.
  edit.on("Save draft", () => { store.description = edit.window.document.querySelector("textarea").value; });
  const submitted = () => { store.status = "Pending review"; edit.dialog("Your extension was submitted for review <button>OK</button>", {}); };
  edit.on("Submit for review", () => edit.dialog("Submit for review? <input type=checkbox checked><button>Submit for review</button>", {
    click: ({ target }) => {
      if (target.tagName !== "BUTTON") return;
      target.parentElement.hidden = true;
      if (store.asks) edit.dialog(`${store.asks} <button>Edit item</button><button>Submit for review</button>`, { click: submitted });
      else if (store.obeys) submitted();
    },
  }));
  edit.on("more_vert", () => edit.dialog("<li role=menuitem>Cancel review</li>", {
    click: () => edit.dialog("Do you want to cancel the review? <button>Cancel review</button>", {
      click: () => { if (store.obeys) store.status = "Published - public"; },
    }),
  }));
  return edit;
}

function page(url, body) {
  const dom = new JSDOM(body, { url, runScripts: "outside-only" });
  const { document, HTMLElement } = dom.window;
  // jsdom has no layout, so no innerText and no boxes, and no DataTransfer.
  const text = (n) => (n.nodeType === 3 ? n.data.trim() : `${[...n.childNodes].map(text).join("")}\n`);
  Object.defineProperty(HTMLElement.prototype, "innerText", { get() { return text(this).replace(/\n+/g, "\n").trim(); } });
  HTMLElement.prototype.getClientRects = function () { return this.closest("[hidden]") ? [] : [{}]; };
  dom.window.DataTransfer = class { files = []; items = { add: (file) => this.files.push(file) }; };
  dom.on = (label, onClick) => [...document.querySelectorAll("button")].find((b) => b.innerText.endsWith(label)).addEventListener("click", onClick);
  dom.dialog = (html, handlers) => {
    const box = document.createElement("div");
    box.setAttribute("role", "dialog");
    box.innerHTML = html;
    for (const input of box.querySelectorAll("[type=file]")) Object.defineProperty(input, "files", { writable: true });
    for (const [event, handler] of Object.entries(handlers)) box.addEventListener(event, handler);
    document.body.append(box);
  };
  return dom;
}

// ── Chrome, as Apple Events show it ─────────────────────────────────────────

let lastId = 0;
class Tab {
  #id = String(++lastId);
  #page = page("about:blank", "");
  #next = null;
  #wait = 0;
  constructor({ url }) { this.url = url; }
  id() { return this.#id; }
  get url() { return () => this.#next ?? this.#page.window.location.href; }
  set url(address) { this.#next = address; this.#wait = 3; }
  // A new page takes a few looks to arrive. Until then the old one answers.
  loading() {
    if (this.#next && this.#wait-- === 0) { this.#page = visit(this.#next); this.#next = null; }
    return !!this.#next;
  }
  execute({ javascript }) {
    this.loading();
    const { location, eval: run } = this.#page.window;
    if (location.hostname === "accounts.google.com") throw Error("JavaScript can hang here");
    try { return run(javascript); } catch { return null; }
  }
  close() { tabs = tabs.filter((t) => t !== this); }
}
const openTab = (url) => { const t = new Tab({ url }); while (t.loading()); tabs.push(t); return t; };

let active = 1;
const view = {
  get activeTabIndex() { return () => active; },
  set activeTabIndex(n) { active = n; },
  tabs: {
    push: (t) => tabs.push(t),
    whose: ({ id, url }) => {
      const found = () => tabs.filter((t) => (id ? t.id() === id : t.url().includes(url._contains)));
      return Object.assign(() => found(), { url: () => found().map((t) => t.url()) });
    },
  },
};
const chrome = { windows: Object.assign(() => [view], { 0: view }), Tab: (properties) => new Tab(properties) };
Object.defineProperty(chrome.windows, "length", { value: 1 });

const server = createServer(async (req, res) => {
  let body = "";
  for await (const part of req) body += part;
  if (req.url === "/ps") return res.end(chromeRuns ? "42 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n" : "");
  const sent = new URLSearchParams(body);
  try {
    res.end(String(new Function("Application", "args", `${sent.get("script")}; return run(args);`)(() => chrome, sent.getAll("arg"))));
  } catch (e) {
    res.writeHead(500).end(e.stack);
  }
});
await new Promise((ready) => server.listen(0, "127.0.0.1", ready));

// ── Running the tool ────────────────────────────────────────────────────────

const dir = mkdtempSync(join(tmpdir(), "cws-dashboard-"));
after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });

const ADDRESS = `http://127.0.0.1:${server.address().port}`;
const stub = (name, code) => { writeFileSync(join(dir, name), `#!/bin/sh\n${code}\n`); chmodSync(join(dir, name), 0o755); };
stub("ps", `exec curl -s ${ADDRESS}/ps`);
stub("osascript", `shift 3 # -l JavaScript -
for a; do set -- "$@" --data-urlencode "arg=$a"; shift; done
said=$(curl -s --fail-with-body --data-urlencode script@- "$@" ${ADDRESS}) || { echo "$said" >&2; exit 1; }
printf %s "$said"`);
// The tool runs on macOS only, and waits a lot.
writeFileSync(join(dir, "hurry.mjs"), `if (process.argv[1].endsWith("cws-dashboard.mjs")) {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const real = setTimeout; globalThis.setTimeout = (f) => real(f, 1);
}`);

writeFileSync(join(dir, "manifest.json"), JSON.stringify({ version: "0.1.1" }));
const ZIP = join(dir, "new.zip");
execFileSync("zip", ["-qj", ZIP, join(dir, "manifest.json")]);
const file = (name, text) => { writeFileSync(join(dir, name), text); return join(dir, name); };

const env = { ...process.env, PATH: dir + delimiter + process.env.PATH, NODE_OPTIONS: `--import ${join(dir, "hurry.mjs")}` };
async function run(...args) {
  const [code, stdout, stderr] = await new Promise((done) => execFile(process.execPath, [TOOL, ...args], { env }, (e, ...said) => done([e?.code ?? 0, ...said])));
  assert.match(stdout, /^\{/, stderr);
  return { code, ...JSON.parse(stdout), lines: stderr.trim().split("\n") };
}

// ── Tests ───────────────────────────────────────────────────────────────────

test("status reads the page that arrives, not the one that is leaving", async () => {
  openTab(EDIT);
  store.status = "Pending review";
  const r = await run("status", ITEM);
  assert.equal(r.status, "Pending review");
  assert.deepEqual(r.versions, ["0.1.0"]);
  assert.equal(tabs.length, 1);
});

test("submit and cancel-review ask the store, since the open page keeps its old status", async () => {
  const submitted = await run("submit", ITEM);
  assert.deepEqual([submitted.ok, submitted.status, submitted.autoPublish], [true, "Pending review", true]);
  const cancelled = await run("cancel-review", ITEM);
  assert.deepEqual([cancelled.ok, cancelled.status], [true, "Published - public"]);
});

test("submit and cancel-review fail when the store did not follow", async () => {
  store.obeys = false;
  const submitted = await run("submit", ITEM);
  assert.deepEqual([submitted.code, submitted.error], [1, "status-did-not-change"]);
  store.status = "Pending review";
  const cancelled = await run("cancel-review", ITEM);
  assert.deepEqual([cancelled.code, cancelled.error], [1, "status-did-not-change"]);
});

test("submit changes the visibility only when told to", async () => {
  store.asks = "Published visibility changing. Your item's visibility will change after the submission is live. It will become public.";
  assert.match((await run("submit", ITEM, "--dry-run")).note, /--change-visibility/);
  const stopped = await run("submit", ITEM);
  assert.deepEqual([stopped.code, stopped.error, store.status], [1, "visibility-would-change", "Published - public"]);
  assert.match(stopped.hint, /It will become public\..*--change-visibility/s);
  const r = await run("submit", ITEM, "--change-visibility");
  assert.deepEqual([r.ok, r.status, r.autoPublish], [true, "Pending review", true]);
});

test("submit leaves a dialog it does not know alone, and quotes it", async () => {
  store.asks = "Your account needs attention.";
  const r = await run("submit", ITEM, "--change-visibility");
  assert.deepEqual([r.code, r.error, store.status], [1, "status-did-not-change", "Published - public"]);
  assert.match(r.hint, /A dialog said: "Your account needs attention\./);
  assert.doesNotMatch(r.hint, /for review\?/); // the first dialog, closed by then
});

test("upload replaces the package and reads the version back", async () => {
  const dry = await run("upload", ITEM, ZIP, "--dry-run");
  assert.deepEqual([dry.ok, dry.from, dry.to, store.uploads], [true, "0.1.0", "0.1.1", []]);
  const r = await run("upload", ITEM, ZIP);
  assert.deepEqual([r.ok, r.from, r.to], [true, "0.1.0", "0.1.1"]);
  assert.deepEqual(store.uploads, [readFileSync(ZIP).length]);
  assert.equal((await run("upload", ITEM, ZIP)).error, "version-already-there");
  assert.equal(store.uploads.length, 1);
});

test("upload fails with the store's own words, and says when a review is in the way", async () => {
  store.obeys = false;
  const refused = await run("upload", ITEM, ZIP);
  assert.equal(refused.error, "upload-did-not-finish");
  assert.match(refused.hint, /Invalid version number/);
  store.status = "Pending review";
  assert.match((await run("upload", ITEM, ZIP)).error, /disabled/);
});

test("doctor opens the dashboard and tidies up", async () => {
  openTab(EDIT);
  const r = await run("doctor");
  assert.deepEqual([r.ok, r.publisher, tabs.length], [true, PUBLISHER, 1]);
});

test("a sign-in is reported as one, whatever tab is open", async () => {
  openTab(EDIT);
  store.signedIn = false;
  assert.equal((await run("doctor")).error, "not-signed-in");
  assert.equal((await run("status", ITEM)).error, "not-signed-in");
  tabs = [];
  assert.equal((await run("doctor")).error, "not-signed-in");
  assert.equal((await run("status", ITEM)).error, "not-signed-in"); // the only tab is the sign-in page of the last run
});

test("a page that does not load is quoted", async () => {
  openTab(EDIT);
  store.broken = "Something went wrong";
  const r = await run("status", ITEM);
  assert.equal(r.error, "dashboard-did-not-load");
  assert.equal(r.hint, `${EDIT} shows: Something went wrong`);
});

test("watch ends with the review", async () => {
  store.nextStatus = ["Pending review", "Pending review", "Pending review", "Pending review"]; // two pages for each check
  const r = await run("watch", ITEM);
  assert.deepEqual([r.code, r.status, r.lines.length], [0, "Published - public", 3]);
});

test("watch stops at a first check that fails, at a sign-in, and after 24 failures in a row", async () => {
  assert.deepEqual(await run("watch", "nonsense").then((r) => [r.code, r.error, r.lines.length]), [1, "bad-item-id", 1]);

  store.status = "Pending review";
  const signIn = run("watch", ITEM);
  while (!tabs.length) await new Promise((r) => setTimeout(r, 5));
  store.signedIn = false;
  assert.equal((await signIn).error, "not-signed-in");

  store.signedIn = true;
  tabs = [];
  store.nextStatus = { shift() { chromeRuns = ++this.pages < 2; return "Pending review"; }, pages: 0 }; // Chrome quits after one check
  const r = await run("watch", ITEM);
  assert.deepEqual([r.code, r.error], [1, "chrome-not-running"]);
  assert.equal(r.lines.filter((l) => l.endsWith("chrome-not-running")).length, 24);
});

test("set, then save: the form is not loaded again in between", async () => {
  assert.equal((await run("set", ITEM, "--description-file", file("new.txt", "New text\n"))).ok, true);
  const r = await run("save", ITEM);
  assert.deepEqual([r.ok, r.descriptionLength, store.description], [true, 8, "New text"]);
  store.signedIn = false;
  await run("status", ITEM);
  assert.equal((await run("save", ITEM)).error, "no-form-open");
});

test("js prints what the snippet returns, and fails when it does not run", async () => {
  const js = (code) => run("js", ITEM, "edit", file("snippet.js", code));
  assert.deepEqual((await js("return { status: $status(), n: 1 }")).result, { status: "Published - public", n: 1 });
  assert.equal((await js("return 'text' // done")).result, "text");
  assert.equal((await js("document.title = 'x'")).result, null);
  assert.match((await js("return nothing.here")).hint, /ReferenceError/);
  assert.equal((await js("return (")).error, "bad-js-result");
});

test("create makes an item, and a dry run leaves nothing open", async () => {
  assert.equal((await run("create", ZIP, "--dry-run")).ok, true);
  assert.deepEqual(tabs.map((t) => t.url()), [HOME]); // the one that told us the publisher
  assert.equal((await run("create", ZIP)).itemId, ITEM);
});
