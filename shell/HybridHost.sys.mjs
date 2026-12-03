/* Shared by every browser window in this Firefox session.
 *
 *  - Engines: one helper process per non-Gecko engine (Blink via CEF, WebKit
 *    via WebKitGTK), started the first time a tab needs it. All speak the
 *    same line protocol.
 *  - Windows and tabs: which window and which engine own each tab.
 *  - Cookies: Firefox's jar is the master copy. Every running engine mirrors
 *    it, and changes made in any engine flow back to Firefox and on to the
 *    other engines. "private" jars mirror Firefox's private-browsing cookies
 *    and are discarded when the last private window closes.
 *  - Separate sites (pref hybrid.separateSites): a site's cookies are never
 *    mirrored in either direction, and its engine tabs use a jar of their
 *    own ("site:example.com"; "private-site:..." in private windows) that
 *    starts empty and lives in memory until the browser closes.
 *  - Container tabs: Firefox keeps each container's cookies apart, and so
 *    do the engines. A container tab's engine pages use that container's
 *    own jar ("container:<id>"), which is never mirrored either.
 *  - Protection and extensions: engines ask before loads; Firefox answers
 *    with its own Safe Browsing and tracking protection, and, for Chromium
 *    requests, with the verdict of installed request-filtering extensions
 *    (uBlock Origin, Privacy Badger, ...), obtained through the tab's
 *    placeholder page (see hybrid-browser.js, probe()).
 */
import { Subprocess } from "resource://gre/modules/Subprocess.sys.mjs";
import { setTimeout, clearTimeout, setInterval } from "resource://gre/modules/Timer.sys.mjs";
import { HybridPrivacy } from "resource://hybrid/HybridPrivacy.sys.mjs";

const env = Cc["@mozilla.org/process/environment;1"].getService(Ci.nsIEnvironment);
const DEBUG = !!env.get("HYBRID_DEBUG");
const log = (...a) => console.log("[hybrid]", ...a);
const debug = (...a) => DEBUG && console.log("[hybrid]", ...a);

export const ENGINES = {
  blink: { label: "Blink", product: "Chromium", pathEnv: "HYBRID_HOST" },
  webkit: { label: "WebKit", product: "WebKit", pathEnv: "HYBRID_WEBKIT_HOST" },
};

const COOKIE_CMDS = new Set(["cookies-replace", "cookie-set", "cookie-del", "cookies-flush", "separate-clear"]);
const SEPARATE_PREF = "hybrid.separateSites";
// Commands that never wait behind queued tab commands.
const BYPASS = new Set([
  ...COOKIE_CMDS, "attach", "detach", "quit", "unfocus", "dialog-reply", "permission-reply", "private-end",
  "classified", "protection-reset", "bridge-mode", "downloads", "download-cancel",
  "headers", "auth-reply", "clear-storage",
]);
// Never printed, even with --debug: they can carry a password.
const SECRET_CMDS = new Set(["auth-reply", "eval"]);
const KEEP_DATA_PREF = "hybrid.keepEngineData";

const windows = new Map(); // winId -> { window, handler, isPrivate, marker, markerTimer }
const tabOwner = new Map(); // tabId -> { winId, engine }
const flushWaiters = new Map();
let shuttingDown = false; // Firefox is quitting: engine exits are expected
let nextWinId = 1;
let nextTabId = 1;
let nextReq = 1;

// ---------------------------------------------------------------- engines --

class Engine {
  constructor(name) {
    this.name = name;
    this.info = ENGINES[name];
    this.proc = null;
    this.starting = false;
    this.ready = false;
    this.failure = null;
    this.sandbox = null; // the engine's own sandbox: true, false, or null until it says
    this.version = ""; // what the engine says it is, e.g. "156.0.14+...chromium-156.0.8078.48"
    this.persistent = false; // its shared profile is kept on disk between sessions
    this.pending = [];
    this.attached = new Set();
    this.attaching = new Set();
    this.jars = { normal: { started: false, ready: false }, private: { started: false, ready: false } };
    this.quitting = false; // we asked it to quit
    // Counts this engine's processes. A new process numbers its requests
    // from 1 again, so an answer worked out for an earlier one isn't its.
    this.generation = 0;
    this.crashes = []; // when it exited unexpectedly (ms), for the restart limit
    this.restarts = 0;
    // sandboxState() callers waiting for the first "ready".
    this.readyWaiters = [];
    // Stopping an engine no tab uses (see noteTabs).
    this.idleTimer = null;
    this.idleStopping = false; // we asked it to quit for being idle
    // Jars only this process holds (separate sites', containers'): their
    // sign-ins would go with it, so it is kept running while it has any.
    this.heldJars = new Set();
  }

  get available() {
    return !!env.get(this.info.pathEnv) && !this.failure;
  }

  canSend(obj) {
    // A process told to stop for being idle takes nothing more: what is
    // sent meanwhile waits for the one started in its place (onExit).
    if (!this.proc || !this.ready || this.idleStopping) return false;
    if (BYPASS.has(obj.cmd)) return true;
    if (obj.win !== undefined && !this.attached.has(obj.win)) return false;
    // Separate-site jars aren't mirrored, so there is nothing to wait for.
    if (obj.cmd === "create" && this.jars[obj.jar || "normal"]?.ready === false) return false;
    return true;
  }

  write(obj) {
    if (DEBUG && !COOKIE_CMDS.has(obj.cmd) && obj.cmd !== "classified") {
      debug(`-> ${this.name}`, SECRET_CMDS.has(obj.cmd) ? { cmd: obj.cmd, id: obj.id, req: obj.req } : obj);
    }
    this.proc.stdin.write(JSON.stringify(obj) + "\n").catch(e => log("write failed", e));
  }

  send(obj) {
    if (this.failure) return;
    // Only a new tab starts an engine. Everything else is for a process
    // that is running or starting; with neither, there is nobody to tell
    // (and telling would start one just to hear, say, "unfocus").
    if (obj.cmd === "create") {
      this.start();
      const jar = obj.jar || "normal";
      if (!Object.hasOwn(this.jars, jar)) this.heldJars.add(jar);
    } else if (!this.proc && !this.starting) {
      return;
    }
    // Keep tab commands in order: once one is queued, later ones queue too.
    if (this.canSend(obj) && (BYPASS.has(obj.cmd) || this.pending.length === 0)) {
      this.write(obj);
    } else {
      this.pending.push(obj);
    }
  }

  flush() {
    for (let i = 0; i < this.pending.length; ) {
      const obj = this.pending[i];
      if (this.canSend(obj)) {
        this.pending.splice(i, 1);
        this.write(obj);
      } else if (BYPASS.has(obj.cmd)) {
        i++;
      } else {
        break; // a blocked tab command holds back the ones after it
      }
    }
  }

  async start() {
    if (this.proc || this.starting || this.failure) return;
    const path = env.get(this.info.pathEnv);
    if (!path) {
      this.fail(`The ${this.info.label} engine isn't installed (${this.info.pathEnv} is not set).`);
      return;
    }
    this.starting = true;
    this.quitting = false;
    // Engines render at exactly Firefox's scale, so all tabs match.
    const anyWindow = [...windows.values()][0]?.window;
    const scale = String(Math.round((anyWindow?.devicePixelRatio || 1) * 1000) / 1000);
    try {
      this.proc = await Subprocess.call({
        command: path,
        arguments: [],
        environment: engineEnvironment(this.name, scale),
        environmentAppend: true,
        stderr: "pipe",
      });
    } catch (e) {
      this.starting = false;
      this.fail(`Could not start the ${this.info.label} engine: ${e}`);
      return;
    }
    this.starting = false;
    this.generation++;
    log(`${this.info.label} engine started at scale`, scale);
    const proc = this.proc;
    // Lines still in the pipe when a process has exited belong to tabs and
    // requests that went with it; the next process reuses their numbers.
    readLines(proc.stdout, line => {
      if (this.proc === proc) onEngineLine(this, line);
    });
    readLines(proc.stderr, line => debug(`${this.name}:`, line));
    proc.wait().then(({ exitCode }) => {
      log(`${this.info.label} engine exited with code`, exitCode);
      if (this.proc === proc) this.onExit(exitCode);
    });
  }

  // Forget everything that belonged to the process that just exited.
  reset() {
    this.proc = null;
    this.ready = false;
    this.attached.clear();
    this.attaching.clear();
    // Queued commands were for the old process; windows re-send what the
    // new one needs (onEngineRestart).
    this.pending = [];
    for (const jar of Object.values(this.jars)) {
      jar.started = false;
      jar.ready = false;
    }
    for (const [key, done] of flushWaiters) {
      if (key.startsWith(this.name + ":")) {
        flushWaiters.delete(key);
        done();
      }
    }
    this.idleStopping = false;
    this.heldJars.clear();
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  // Called whenever this engine's tabs change. An engine costs a few
  // hundred MB whether or not a tab uses it, so one that has had no tab for
  // IDLE_MS is stopped, and started again by the next tab that wants it
  // (as on first use: Firefox's cookies are mirrored in afresh).
  noteTabs() {
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (!IDLE_MS || !this.proc || this.quitting || hasTabs(this.name)) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.stopIfIdle();
    }, IDLE_MS);
  }

  stopIfIdle() {
    if (!this.proc || !this.ready || this.quitting || shuttingDown || hasTabs(this.name)) return;
    if (this.heldJars.size) {
      debug(`${this.info.label} engine is idle but holds separate sign-ins (${[...this.heldJars].join(", ")}); kept running`);
      return;
    }
    log(`${this.info.label} engine has had no tabs for ${IDLE_MS / 1000} s; stopping it`);
    this.quitting = true;
    this.idleStopping = true;
    this.write({ cmd: "quit" });
  }

  // The process exited. Expected when we asked it to quit or Firefox is
  // shutting down; otherwise it crashed (or was killed): start a new one
  // and have every window reopen its tabs there, at their last address and
  // with the same tab ids. A crash loop isn't worth chasing: after
  // MAX_CRASHES within CRASH_WINDOW_MS, give up and mark its tabs dead.
  onExit(exitCode) {
    const expected = this.quitting || shuttingDown;
    // Stopped for being idle, and a tab was opened while it was stopping:
    // its commands are in the queue, for the process started now.
    const waiting = this.idleStopping ? this.pending.filter(o => !BYPASS.has(o.cmd)) : [];
    this.reset();
    if (expected || this.failure) {
      if (waiting.some(o => o.cmd === "create") && !shuttingDown && !this.failure && windows.size) {
        this.pending = waiting;
        for (const o of waiting) {
          if (o.cmd === "create" && !Object.hasOwn(this.jars, o.jar || "normal")) this.heldJars.add(o.jar);
        }
        this.start();
      }
      return;
    }
    const now = Date.now();
    this.crashes = this.crashes.filter(t => now - t < CRASH_WINDOW_MS);
    this.crashes.push(now);
    if (this.crashes.length >= MAX_CRASHES) {
      this.fail(`The ${this.info.label} engine stopped unexpectedly ${this.crashes.length} times in ` +
        `${CRASH_WINDOW_MS / 60000} minutes, so it won't be restarted. Restart the browser to use ` +
        `${this.info.label} tabs again.`);
      return;
    }
    this.restarts++;
    log(`${this.info.label} engine stopped unexpectedly (exit code ${exitCode}); restarting it`);
    this.start();
    for (const [winId, w] of windows) {
      try {
        w.handler.onEngineRestart(this.name);
      } catch (e) {
        console.error("[hybrid] reopening tabs failed in window", winId, e);
      }
    }
  }

  fail(msg) {
    this.failure = msg;
    for (const done of this.readyWaiters.splice(0)) done(null);
    console.error("[hybrid]", msg);
    for (const w of windows.values()) {
      try {
        w.handler.onEngineFail(this.name, msg);
      } catch (e) {}
    }
  }

  attach(winId) {
    if (!this.ready || this.attached.has(winId) || this.attaching.has(winId)) return;
    const entry = windows.get(winId);
    if (!entry) return;
    this.attaching.add(winId);
    startMarker(entry, winId);
    this.write({ cmd: "attach", win: winId, marker: entry.marker });
  }
}

const MAX_CRASHES = 3;
const CRASH_WINDOW_MS = 2 * 60 * 1000;

// How long an engine may run without a tab before it is stopped.
// HYBRID_ENGINE_IDLE_SECS sets it; 0 never stops one.
const IDLE_MS = (() => {
  const set = env.get("HYBRID_ENGINE_IDLE_SECS");
  const secs = set === "" ? 300 : Number(set);
  return Number.isFinite(secs) && secs >= 0 ? secs * 1000 : 300 * 1000;
})();

function hasTabs(engineName) {
  for (const owner of tabOwner.values()) if (owner.engine === engineName) return true;
  return false;
}

// The folder Firefox saves downloads to, for the engines to save theirs in.
function downloadsDir() {
  try {
    const where = Services.prefs.getIntPref("browser.download.folderList", 1);
    if (where === 2) {
      try {
        return Services.prefs.getComplexValue("browser.download.dir", Ci.nsIFile).path;
      } catch (e) {
        const dir = Services.prefs.getStringPref("browser.download.dir", "");
        if (dir) return dir;
      }
    }
    return Services.dirsvc.get(where === 0 ? "Desk" : "DfltDwnld", Ci.nsIFile).path;
  } catch (e) {
    return ""; // the engine then uses the user's Downloads folder
  }
}

// What an engine process is started with, besides Firefox's own environment.
function engineEnvironment(name, scale) {
  const vars = { HYBRID_SCALE: scale };
  // Chromium's shared profile on disk between sessions, if the user asked
  // for that (see keepEngineData) and doesn't have Firefox clear site data
  // when it closes: a profile kept here would outlive that.
  if (name === "blink" && Services.prefs.getBoolPref(KEEP_DATA_PREF, false) && !clearsDataOnShutdown()) {
    vars.HYBRID_CHROMIUM_PERSIST = "1";
  }
  return vars;
}

function clearsDataOnShutdown() {
  const p = Services.prefs;
  if (!p.getBoolPref("privacy.sanitize.sanitizeOnShutdown", false)) return false;
  return ["privacy.clearOnShutdown_v2.cookiesAndStorage", "privacy.clearOnShutdown.cookies",
          "privacy.clearOnShutdown.offlineApps"].some(name => p.getBoolPref(name, false));
}

// Headers Firefox adds to every request because the user asked it to. The
// engines' own requests carry them too (Chromium's; WebKitGTK can't).
function privacyHeaders() {
  const p = Services.prefs;
  const headers = {};
  if (p.getBoolPref("privacy.donottrackheader.enabled", false)) headers.DNT = "1";
  if (p.getBoolPref("privacy.globalprivacycontrol.enabled", false) &&
      p.getBoolPref("privacy.globalprivacycontrol.functionality.enabled", true)) {
    headers["Sec-GPC"] = "1";
  }
  return headers;
}

function tellHeaders(engine) {
  if (engine.proc && engine.ready) engine.write({ cmd: "headers", headers: privacyHeaders() });
}

// The builds this install was set up with (versions.json), and when they
// were pinned. A pinned Chromium gets no security fixes until the pin moves,
// so its age is what the browser can honestly say about that.
const pins = { firefox: "", cef: "", pinned: "", loaded: false };
const PIN_MAX_DAYS = (() => {
  const set = env.get("HYBRID_PIN_MAX_DAYS");
  const days = set === "" ? 35 : Number(set);
  return Number.isFinite(days) && days >= 0 ? days : 35;
})();
(async () => {
  try {
    const root = env.get("HYBRID_ROOT");
    if (!root) return;
    const v = await IOUtils.readJSON(PathUtils.join(root, "versions.json"));
    pins.firefox = String(v?.firefox?.version || "");
    pins.cef = String(v?.cef?.version || "");
    pins.pinned = /^\d{4}-\d{2}-\d{2}$/.test(v?.pinned || "") ? v.pinned : "";
  } catch (e) {
    debug("versions.json not read", e);
  }
  pins.loaded = true;
})();

function pinAgeDays() {
  if (!pins.pinned) return null;
  const then = Date.parse(pins.pinned + "T00:00:00Z");
  return Number.isFinite(then) ? Math.max(0, Math.floor((Date.now() - then) / 86400000)) : null;
}

function tellDownloadsDir(engine) {
  const dir = downloadsDir();
  if (dir && engine.proc && engine.ready) engine.write({ cmd: "downloads", dir });
}

const engines = Object.fromEntries(Object.keys(ENGINES).map(n => [n, new Engine(n)]));

Services.obs.addObserver(() => {
  shuttingDown = true;
}, "quit-application-granted");

// An engine's events are short. A "line" that grows past this is a broken
// stream, and keeping it would only use up memory.
const MAX_LINE = 8 * 1024 * 1024;

async function readLines(pipe, onLine) {
  let buf = "";
  for (;;) {
    const chunk = await pipe.readString();
    if (!chunk) break;
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      // One line that can't be handled must not end the reading: every
      // later event from this engine would be lost with it.
      try {
        onLine(line);
      } catch (e) {
        console.error("[hybrid] could not handle an engine line", e);
      }
    }
    if (buf.length > MAX_LINE) {
      log("dropped an engine line longer than", MAX_LINE, "characters");
      buf = "";
    }
  }
}

// --------------------------------------------------------- window markers --
// Engines find a window's X11 window by its title. While any engine is
// attaching, the window's title is a unique marker; Firefox may retitle the
// window meanwhile (a tab's title changed), so it is reapplied until done.

function startMarker(entry, winId) {
  entry.marker = entry.marker || `hybrid-attach-${winId}-${Math.random().toString(36).slice(2)}`;
  const apply = () => {
    try {
      entry.window.document.title = entry.marker;
    } catch (e) {}
  };
  apply();
  if (!entry.markerTimer) entry.markerTimer = entry.window.setInterval(apply, 150);
}

function stopMarkerIfDone(entry, winId) {
  if (Object.values(engines).some(e => e.attaching.has(winId))) return;
  if (entry.markerTimer) {
    entry.window.clearInterval(entry.markerTimer);
    entry.markerTimer = null;
  }
  try {
    entry.window.gBrowser.updateTitlebar();
  } catch (e) {}
}

function deliver(winId, ev) {
  const entry = windows.get(winId);
  if (!entry) return;
  try {
    entry.handler.onEvent(ev);
  } catch (e) {
    console.error("[hybrid] window handler failed", e);
  }
}

// ----------------------------------------------------------------- events --

function onEngineLine(engine, line) {
  if (!line.startsWith("@@")) {
    debug(`${engine.name}:`, line);
    return;
  }
  let ev;
  try {
    ev = JSON.parse(line.slice(2));
  } catch (e) {
    log("bad event", line);
    return;
  }
  if (!ev || typeof ev !== "object" || typeof ev.event !== "string") {
    log("bad event", line);
    return;
  }
  ev.engine = engine.name;
  if (DEBUG && !ev.event.startsWith("cookie") && ev.event !== "classify") debug(`<- ${engine.name}`, ev);

  switch (ev.event) {
    case "ready":
      engine.ready = true;
      engine.sandbox = typeof ev.sandbox === "boolean" ? ev.sandbox : null;
      engine.version = typeof ev.version === "string" ? ev.version.slice(0, 200) : "";
      engine.persistent = ev.persistent === true;
      for (const done of engine.readyWaiters.splice(0)) done(engine.sandbox);
      if (engine.sandbox === false) log(`${engine.info.label} engine is running without its sandbox`);
      CookieSync.start(engine, "normal");
      if ([...windows.values()].some(w => w.isPrivate)) CookieSync.start(engine, "private");
      engine.write({ cmd: "bridge-mode", extensions: Bridge.active });
      tellDownloadsDir(engine);
      tellHeaders(engine);
      for (const winId of windows.keys()) engine.attach(winId);
      engine.flush();
      engine.noteTabs(); // started, and perhaps never given a tab
      return;
    case "attached": {
      engine.attaching.delete(ev.win);
      engine.attached.add(ev.win);
      const entry = windows.get(ev.win);
      if (entry) stopMarkerIfDone(entry, ev.win);
      log(`window ${ev.win} attached to ${engine.info.label}`);
      engine.flush();
      return;
    }
    case "error":
      if (ev.win !== undefined) {
        engine.attaching.delete(ev.win);
        const entry = windows.get(ev.win);
        if (entry) {
          stopMarkerIfDone(entry, ev.win);
          entry.handler.onEngineFail(engine.name, ev.msg);
        }
      } else if (ev.id !== undefined && tabOwner.has(ev.id)) {
        deliver(tabOwner.get(ev.id).winId, ev);
      } else {
        engine.fail(ev.msg);
      }
      return;
    case "log":
      log(`${engine.name}:`, ev.msg);
      return;
    case "cookies-ready":
      // Only the jars Firefox mirrors are tracked here.
      if (!Object.hasOwn(engine.jars, ev.jar)) {
        log(`${engine.info.label}: cookies-ready for a jar that isn't mirrored:`, ev.jar);
        return;
      }
      engine.jars[ev.jar].ready = true;
      log(`${engine.info.label} ${ev.jar} cookie jar ready:`, ev.count, "cookies mirrored");
      engine.flush();
      return;
    case "cookie-set":
    case "cookie-del":
      CookieSync.fromEngine(engine, ev, ev.event === "cookie-del");
      return;
    case "cookies-flushed": {
      const done = flushWaiters.get(`${engine.name}:${ev.req}`);
      flushWaiters.delete(`${engine.name}:${ev.req}`);
      if (done) done();
      return;
    }
    case "classify":
      classify(engine, ev);
      return;
    case "check-timeout":
      // The engine gave up waiting for a verdict (see classify()).
      log(`${engine.info.label}: no verdict in time for ${ev.kind}`, ev.url, ev.allowed ? "(allowed)" : "(blocked)");
      break; // also delivered to the tab's window below
    case "jar-ended":
      log(`${engine.info.label} forgot separate jar`, ev.jar);
      engine.heldJars.delete(ev.jar);
      engine.noteTabs();
      return;
    case "private-ended":
      for (const jar of [...engine.heldJars]) if (jar.startsWith("private-")) engine.heldJars.delete(jar);
      engine.noteTabs();
      return;
    case "focused":
    case "unfocused":
      return;
    case "download": {
      // Shown in the window of the tab that started it; a download whose
      // tab has gone (or never had one) is shown in any window.
      const owner = tabOwner.get(ev.id);
      const winId = owner ? owner.winId : windows.keys().next().value;
      if (winId !== undefined) deliver(winId, ev);
      return;
    }
    case "popup": {
      // A popup belongs to its opener's window.
      const owner = tabOwner.get(ev.opener);
      if (!owner) return;
      tabOwner.set(ev.id, { winId: owner.winId, engine: engine.name });
      engine.noteTabs();
      deliver(owner.winId, ev);
      return;
    }
  }
  if (ev.id !== undefined && tabOwner.has(ev.id)) {
    const owner = tabOwner.get(ev.id);
    deliver(owner.winId, ev);
    if (ev.event === "closed") {
      tabOwner.delete(ev.id);
      engine.noteTabs();
    }
  }
}

// ------------------------------------------- protection + extension bridge --

const Bridge = {
  active: false,
  // Extensions that can block or rewrite requests through webRequest.
  // Firefox's own built-in add-ons are privileged and skipped.
  compute() {
    try {
      return WebExtensionPolicy.getActiveExtensions().some(
        p => !p.isPrivileged && (p.hasPermission("webRequestBlocking") || p.hasPermission("webRequest"))
      );
    } catch (e) {
      return false;
    }
  },
  refresh() {
    const now = this.compute();
    if (now === this.active) return;
    this.active = now;
    log(now ? "request-filtering extensions found: Chromium requests will go through them" : "no request-filtering extensions");
    for (const e of Object.values(engines)) {
      if (e.ready) {
        e.write({ cmd: "bridge-mode", extensions: now });
        e.write({ cmd: "protection-reset" });
      }
    }
  },
};
Bridge.active = Bridge.compute();
setInterval(() => Bridge.refresh(), 3000);

// When a check can't produce an answer, subresources are blocked ("fail
// closed") so a broken check can't silently let trackers through; page loads
// are allowed so browsing never becomes impossible. HYBRID_FAIL_OPEN=1 allows
// both, as earlier versions did.
const FAIL_OPEN = !!env.get("HYBRID_FAIL_OPEN");

// Engines whose missing sandbox the user has agreed to for this run (the
// bar shown before the first such tab). HYBRID_ALLOW_NO_SANDBOX=1 agrees in
// advance.
const acceptedNoSandbox = new Set();
const ALLOW_NO_SANDBOX = env.get("HYBRID_ALLOW_NO_SANDBOX") === "1";
const NO_VERDICT = "no verdict";
// An experiment, off unless asked for: also ask extensions about page loads
// (see docs/extension-bridge.md, "Page loads aren't asked").
const PROBE_NAVIGATIONS = !!env.get("HYBRID_PROBE_NAVIGATIONS");
const noVerdictFor = ev => (ev.kind === "resource" && !FAIL_OPEN ? NO_VERDICT : "");

// What engines asked about, by engine/kind/scheme (debugState, docs).
const classifyStats = {};

async function classify(engine, ev) {
  // The process that asked. If it crashes while Firefox works out the
  // answer, the new process numbers its requests from 1 again, and this
  // verdict would answer a request it was never made for.
  const proc = engine.proc;
  const scheme = /^([a-z]+):/i.exec(ev.url || "")?.[1] || "?";
  const statKey = `${engine.name}/${ev.kind}/${scheme}`;
  classifyStats[statKey] = (classifyStats[statKey] || 0) + 1;
  let reason = "";
  let reply = {};
  // Firefox's own verdicts depend only on the sites involved, so the engine
  // may reuse them; extension verdicts depend on the exact request.
  let cache = true;
  try {
    reason = await HybridPrivacy.classify(ev);
  } catch (e) {
    log("privacy check failed for", ev.url, e);
    reason = noVerdictFor(ev);
    cache = false;
  }
  const bridged = ev.kind === "resource" || (PROBE_NAVIGATIONS && ev.kind === "navigation");
  if (!reason && bridged && Bridge.active && tabOwner.has(ev.id)) {
    cache = false;
    const owner = tabOwner.get(ev.id);
    const entry = windows.get(owner.winId);
    try {
      const r = await entry?.handler.probe(ev);
      if (!r || r.noVerdict) {
        log("extension check gave no verdict for", ev.url, r?.note || "");
        reason = noVerdictFor(ev);
      } else if (r.block) reason = "extension";
      else if (r.redirectBody !== undefined) reply = { redirectBody: r.redirectBody, redirectMime: r.redirectMime || "" };
      else if (r.redirectURL) reply = { redirectURL: r.redirectURL };
      // Headers an extension set on the request (Do Not Track and the like).
      if (!reason && r?.headers && Object.keys(r.headers).length) reply.headers = r.headers;
    } catch (e) {
      log("extension check failed for", ev.url, e);
      reason = noVerdictFor(ev);
    }
  }
  if (reason) debug("blocking", ev.kind, ev.url, `(${reason})`);
  if (!engine.proc || engine.proc !== proc) {
    debug("verdict for a process that has gone; dropped", ev.url);
    return;
  }
  engine.write({ cmd: "classified", req: ev.req, reason, cache, ...reply });
}

HybridPrivacy.watch(() => {
  for (const e of Object.values(engines)) if (e.ready) e.write({ cmd: "protection-reset" });
});

// ------------------------------------------------- cookies across engines --

// --------------------------------------------------------- separate sites --
// Sites whose sign-ins are kept apart from Firefox's: their cookies are
// never mirrored, and their engine tabs get a jar of their own. A site is
// a registrable domain ("example.com", "example.co.uk"), as for site rules.

const Separate = {
  sites: new Set(),

  load() {
    let list = [];
    try {
      list = JSON.parse(Services.prefs.getStringPref(SEPARATE_PREF, "[]"));
    } catch (e) {}
    this.sites = new Set(Array.isArray(list) ? list.filter(x => typeof x === "string" && x) : []);
  },

  // A cookie host (".www.example.com", "example.com") -> its site.
  siteOfHost(host) {
    host = String(host || "").replace(/^\./, "").toLowerCase();
    if (!host) return "";
    try {
      return Services.eTLD.getBaseDomainFromHost(host);
    } catch (e) {
      return host; // an IP address, localhost or a bare public suffix
    }
  },

  hasHost(host) {
    return this.sites.size > 0 && this.sites.has(this.siteOfHost(host));
  },
};
Separate.load();

const CookieSync = (() => {
  const N = Ci.nsICookieNotification;
  const SS = {
    none: Ci.nsICookie.SAMESITE_NONE,
    lax: Ci.nsICookie.SAMESITE_LAX,
    strict: Ci.nsICookie.SAMESITE_STRICT,
    unset: Ci.nsICookie.SAMESITE_UNSET ?? Ci.nsICookie.SAMESITE_NONE,
  };
  const SS_NAME = new Map(Object.entries(SS).map(([k, v]) => [v, k]));
  const FAR_FUTURE = 2 ** 31 - 1; // seconds; the expiry slot for session cookies
  // jar + key -> { value, t, source } for changes that came from an engine
  const recent = new Map();
  let expiryInMs = null;
  let observing = false;

  const OA = jar => (jar === "private" ? { privateBrowsingId: 1 } : {});
  const keyOf = (jar, c) => jar + "\t" + c.domain + "\t" + c.path + "\t" + c.name;

  // Which shared jar a Firefox cookie belongs to; null for container,
  // partitioned (third-party) and first-party-isolated cookies.
  function jarOf(c) {
    const oa = c.originAttributes || {};
    if (oa.userContextId || oa.partitionKey || oa.firstPartyDomain) return null;
    return oa.privateBrowsingId ? "private" : "normal";
  }

  // Firefox's cookies for |jar|, without separate sites' (never mirrored).
  function allCookies(jar) {
    return jarCookies(jar).filter(c => !Separate.hasHost(c.host));
  }

  function jarCookies(jar) {
    const pattern = JSON.stringify({ privateBrowsingId: jar === "private" ? 1 : 0 });
    return Services.cookies.getCookiesWithOriginAttributes(pattern).filter(c => jarOf(c) === jar);
  }

  // Firefox has moved cookie expiry from seconds to milliseconds over time.
  function detectUnits() {
    if (expiryInMs !== null) return;
    const probe = allCookies("normal").find(c => !c.isSession);
    if (probe) {
      expiryInMs = probe.expiry > 1e11;
    } else {
      const soon = Math.floor(Date.now() / 1000) + 3600;
      try {
        expiryInMs = false;
        addRaw("normal", "hybrid-probe.invalid", "/", "hybrid-probe", "1", false, false, false, soon, SS.lax);
        const back = allCookies("normal").find(c => c.name === "hybrid-probe");
        expiryInMs = back ? back.expiry > 1e11 : true;
        Services.cookies.remove("hybrid-probe.invalid", "hybrid-probe", "/", {});
      } catch (e) {
        expiryInMs = true;
      }
    }
    log("cookie expiry units:", expiryInMs ? "milliseconds" : "seconds");
  }

  function addRaw(jar, host, path, name, value, secure, httpOnly, session, expirySecs, sameSite) {
    const exp = expiryInMs ? Math.round(expirySecs * 1000) : Math.round(expirySecs);
    const schemes = secure ? Ci.nsICookie.SCHEME_HTTPS : Ci.nsICookie.SCHEME_HTTP | Ci.nsICookie.SCHEME_HTTPS;
    return Services.cookies.add(host, path, name, value, secure, httpOnly, session, exp, OA(jar), sameSite, schemes, false);
  }

  function toWire(c) {
    let exp = c.expiry;
    if (exp > 1e11) exp /= 1000;
    return {
      domain: c.host,
      path: c.path,
      name: c.name,
      value: c.value,
      secure: c.isSecure,
      httpOnly: c.isHttpOnly,
      session: c.isSession,
      expires: c.isSession ? 0 : exp,
      sameSite: SS_NAME.get(c.sameSite) || "unset",
    };
  }

  function start(engine, jar) {
    if (engine.jars[jar].started) return;
    engine.jars[jar].started = true;
    engine.jars[jar].ready = false;
    detectUnits();
    observe();
    engine.write({ cmd: "cookies-replace", jar, cookies: allCookies(jar).map(toWire) });
  }

  // Did this change come from |engine| itself (so it shouldn't go back)?
  function isEchoFor(engineName, jar, w, deleted) {
    const r = recent.get(keyOf(jar, w));
    return (
      r && r.source === engineName && Date.now() - r.t < 3000 &&
      (deleted ? r.value === null : r.value === w.value)
    );
  }

  const observer = {
    observe(subject, topic) {
      const topicJar = topic === "private-cookie-changed" ? "private" : "normal";
      let n;
      try {
        n = subject.QueryInterface(N);
      } catch (e) {
        return;
      }
      const one = (c, deleted) => {
        if (!c || jarOf(c) !== topicJar || Separate.hasHost(c.host)) return;
        const w = toWire(c);
        for (const engine of Object.values(engines)) {
          if (!engine.ready || !engine.jars[topicJar].started) continue;
          if (isEchoFor(engine.name, topicJar, w, deleted)) continue;
          engine.send({ cmd: deleted ? "cookie-del" : "cookie-set", jar: topicJar, ...w });
        }
      };
      switch (n.action) {
        case N.COOKIE_ADDED:
        case N.COOKIE_CHANGED:
          one(n.cookie, false);
          break;
        case N.COOKIE_DELETED:
          one(n.cookie, true);
          break;
        case N.COOKIES_BATCH_DELETED:
          try {
            for (const c of n.batchDeletedCookies || []) one(c.QueryInterface(Ci.nsICookie), true);
          } catch (e) {
            log("batch delete not mirrored", e);
          }
          break;
        case N.ALL_COOKIES_CLEARED:
          for (const engine of Object.values(engines)) {
            if (engine.ready && engine.jars[topicJar].started) {
              engine.send({ cmd: "cookies-replace", jar: topicJar, cookies: [] });
            }
            // The separate sites' jars too (they keep their tabs).
            if (engine.ready) engine.send({ cmd: "separate-clear", private: topicJar === "private" });
            // "Clear cookies and site data": what the engines stored for
            // sites goes with Firefox's.
            if (engine.ready) engine.send({ cmd: "clear-storage" });
          }
          break;
      }
    },
  };

  function observe() {
    if (observing) return;
    observing = true;
    Services.obs.addObserver(observer, "cookie-changed");
    Services.obs.addObserver(observer, "private-cookie-changed");
  }

  // A change made inside an engine: apply it to Firefox. Firefox's
  // notification then relays it to the other engines, but not back.
  function fromEngine(engine, ev, deleted) {
    const jar = ev.jar || "normal";
    if (!engine.jars[jar]?.started) return;
    // A separate site's cookie set in a shared engine jar (an embed, a
    // link followed in another tab) stays in that engine.
    if (Separate.hasHost(ev.domain)) return;
    recent.set(keyOf(jar, ev), { value: deleted ? null : ev.value, t: Date.now(), source: engine.name });
    try {
      if (deleted) {
        Services.cookies.remove(ev.domain, ev.name, ev.path, OA(jar));
      } else {
        addRaw(
          jar, ev.domain, ev.path, ev.name, ev.value, ev.secure, ev.httpOnly, ev.session,
          ev.session ? FAR_FUTURE : ev.expires, SS[ev.sameSite] ?? SS.unset
        );
      }
    } catch (e) {
      log("could not mirror cookie", ev.name, "for", ev.domain, e);
    }
    if (recent.size > 4000) {
      const cutoff = Date.now() - 10000;
      for (const [k, v] of recent) if (v.t < cutoff) recent.delete(k);
    }
  }

  function endPrivate() {
    for (const engine of Object.values(engines)) {
      engine.jars.private.started = false;
      engine.jars.private.ready = false;
    }
    for (const k of recent.keys()) if (k.startsWith("private\t")) recent.delete(k);
  }

  // Sites became separate (|added|) or shared again (|removed|): take the
  // newly separate sites' cookies out of the engines' shared jars, and put
  // the shared-again sites' cookies (Firefox's) back in.
  function separateChanged(added, removed) {
    const touched = sites => c => sites.has(Separate.siteOfHost(c.host));
    for (const engine of Object.values(engines)) {
      if (!engine.ready) continue;
      for (const jar of ["normal", "private"]) {
        if (!engine.jars[jar].started) continue;
        const mine = jarCookies(jar);
        for (const c of mine.filter(touched(added))) engine.send({ cmd: "cookie-del", jar, ...toWire(c) });
        for (const c of mine.filter(touched(removed))) engine.send({ cmd: "cookie-set", jar, ...toWire(c) });
      }
    }
  }

  return { start, fromEngine, endPrivate, separateChanged };
})();

// ------------------------------------------------------------ public API --

export const HybridHost = {
  engines: ENGINES,

  failureOf(name) {
    return engines[name]?.failure || (engines[name]?.available ? null : `The ${ENGINES[name].label} engine isn't installed.`);
  },

  // Whether |name|'s own sandbox is on, as the engine reported when it
  // started: true, false, or null if it hasn't started (or didn't say).
  sandboxOf(name) {
    return engines[name]?.sandbox ?? null;
  },

  // Like sandboxOf(), but starts the engine for |winId| and waits for it to
  // say. null if it can't start.
  async sandboxState(name, winId) {
    const engine = engines[name];
    if (!engine || engine.failure) return null;
    this.use(name, winId);
    if (engine.failure) return null;
    if (engine.ready) return engine.sandbox;
    return new Promise(resolve => engine.readyWaiters.push(resolve));
  },

  noSandboxAccepted(name) {
    return ALLOW_NO_SANDBOX || acceptedNoSandbox.has(name);
  },

  acceptNoSandbox(name) {
    acceptedNoSandbox.add(name);
  },

  // A browser window joins. |handler| receives onEvent(event),
  // onEngineFail(engine, message), onEngineRestart(engine) (the engine
  // crashed and a new process is starting: reopen its tabs) and
  // probe(request) -> verdict.
  registerWindow(window, handler, isPrivate) {
    const winId = nextWinId++;
    windows.set(winId, { window, handler, isPrivate });
    for (const engine of Object.values(engines)) {
      if (!engine.ready) continue;
      if (isPrivate) CookieSync.start(engine, "private");
      engine.attach(winId);
    }
    return winId;
  },

  unregisterWindow(winId) {
    const entry = windows.get(winId);
    if (!entry) return;
    try {
      if (entry.markerTimer) entry.window.clearInterval(entry.markerTimer);
    } catch (e) {}
    windows.delete(winId);
    // The window's tabs went with it (the engines close theirs on "detach").
    for (const [id, owner] of tabOwner) if (owner.winId === winId) tabOwner.delete(id);
    for (const engine of Object.values(engines)) {
      engine.noteTabs();
      engine.pending = engine.pending.filter(o => o.win !== winId);
      engine.attached.delete(winId);
      engine.attaching.delete(winId);
      if (engine.proc) engine.write({ cmd: "detach", win: winId });
    }
    if (entry.isPrivate && ![...windows.values()].some(w => w.isPrivate)) {
      // Last private window: the private session is over everywhere.
      CookieSync.endPrivate();
      for (const engine of Object.values(engines)) if (engine.proc) engine.write({ cmd: "private-end" });
      log("private session ended; private engine profiles discarded");
    }
    if (windows.size === 0) {
      for (const engine of Object.values(engines)) {
        if (!engine.proc) continue;
        engine.quitting = true;
        engine.write({ cmd: "quit" });
      }
    }
  },

  // Make sure |name| is running and attached to this window (and has the
  // private jar if this window is private).
  use(name, winId) {
    const engine = engines[name];
    if (!engine || engine.failure) return;
    engine.start();
    const entry = windows.get(winId);
    if (engine.ready) {
      if (entry?.isPrivate) CookieSync.start(engine, "private");
      engine.attach(winId);
    }
  },

  allocTabId(winId, engine) {
    const id = nextTabId++;
    tabOwner.set(id, { winId, engine });
    engines[engine]?.noteTabs();
    return id;
  },

  releaseTab(id) {
    const owner = tabOwner.get(id);
    tabOwner.delete(id);
    if (owner) engines[owner.engine]?.noteTabs();
  },

  // ---- separate sites
  separateSites() {
    return [...Separate.sites].sort();
  },

  isSeparate(site) {
    return !!site && Separate.sites.has(site);
  },

  // The jar an engine tab showing |site| uses. A tab in a container
  // (|container| is its userContextId) uses that container's own jar for
  // every site: Firefox doesn't mirror container cookies, and the shared
  // jar holds the sign-ins the container exists to keep away from it.
  jarFor(site, isPrivate, container = 0) {
    if (container && !isPrivate) return "container:" + container;
    if (this.isSeparate(site)) return (isPrivate ? "private-site:" : "site:") + site;
    return isPrivate ? "private" : "normal";
  },

  // Keep |site|'s sign-ins separate from Firefox's, or stop. Callers never
  // do this from private windows (it would record a site visited there).
  setSeparate(site, on) {
    if (!site || on === this.isSeparate(site)) return;
    const list = new Set(Separate.sites);
    if (on) list.add(site);
    else list.delete(site);
    Services.prefs.setStringPref(SEPARATE_PREF, JSON.stringify([...list].sort()));
  },

  send(engine, obj) {
    engines[engine]?.send(obj);
  },

  // What |name| says it is ("" until it has started).
  versionOf(name) {
    return engines[name]?.version || "";
  },

  // Engines and pins, for the status panel and the "outdated" notice.
  status() {
    const age = pinAgeDays();
    return {
      engines: Object.fromEntries(Object.values(engines).map(e => [e.name, {
        label: e.info.label,
        installed: !!env.get(e.info.pathEnv),
        running: !!e.proc,
        version: e.version,
        sandbox: e.sandbox,
        persistent: e.persistent,
        failure: e.failure,
      }])),
      pins: { ...pins, ageDays: age, maxDays: PIN_MAX_DAYS },
      // Chromium is the pinned engine that gets no fixes by itself
      // (WebKitGTK is the distribution's).
      // (Tests run whatever was pinned, however long ago: there the
      // notice only appears when a test sets HYBRID_PIN_MAX_DAYS.)
      stale: age !== null && age > PIN_MAX_DAYS &&
        !(env.get("HYBRID_TEST") && env.get("HYBRID_PIN_MAX_DAYS") === ""),
      keepEngineData: Services.prefs.getBoolPref(KEEP_DATA_PREF, false),
      keepEngineDataOverridden: clearsDataOnShutdown(),
    };
  },

  // Keep Chromium's site storage between sessions (next time it starts).
  setKeepEngineData(on) {
    Services.prefs.setBoolPref(KEEP_DATA_PREF, !!on);
  },

  // Which of |name|'s processes is running: goes up each time one starts.
  // Something that waits for the user (a dialog) compares it before
  // answering, so an answer never reaches a process that didn't ask.
  generationOf(name) {
    return engines[name]?.generation ?? 0;
  },

  // For tests (HYBRID_TEST only): handle |line| as if |name|'s process had
  // written it.
  testLine(name, line) {
    if (!env.get("HYBRID_TEST")) throw new Error("only for tests");
    onEngineLine(engines[name], line);
  },

  // A snapshot of the session, for tests and debugging.
  debugState() {
    return {
      failOpen: FAIL_OPEN,
      classified: { ...classifyStats },
      bridgeActive: Bridge.active,
      windows: [...windows.entries()].map(([id, w]) => ({ id, isPrivate: !!w.isPrivate })),
      tabs: [...tabOwner.entries()].map(([id, o]) => ({ id, ...o })),
      engines: Object.fromEntries(Object.values(engines).map(e => [e.name, {
        running: !!e.proc,
        pid: e.proc?.pid ?? null,
        crashes: e.crashes.length,
        restarts: e.restarts,
        ready: e.ready,
        failure: e.failure,
        sandbox: e.sandbox,
        noSandboxAccepted: ALLOW_NO_SANDBOX || acceptedNoSandbox.has(e.name),
        attached: [...e.attached],
        heldJars: [...e.heldJars],
        idleSecs: IDLE_MS / 1000,
        pending: e.pending.length,
        jars: e.jars,
      }])),
    };
  },

  // Ask an engine for its latest cookies and wait until Firefox has them.
  flushCookies(name, jar = "normal", timeoutMs = 2000) {
    const engine = engines[name];
    if (!engine?.proc || !engine.ready || !engine.jars[jar]?.ready) return Promise.resolve();
    return new Promise(resolve => {
      const req = nextReq++;
      const key = `${name}:${req}`;
      const timer = setTimeout(() => {
        flushWaiters.delete(key);
        resolve();
      }, timeoutMs);
      flushWaiters.set(key, () => {
        clearTimeout(timer);
        resolve();
      });
      engine.send({ cmd: "cookies-flush", jar, req });
    });
  },
};

Services.obs.addObserver(
  {
    observe() {
      // Belt and braces: Firefox says the last private context is gone.
      if (Object.values(engines).some(e => e.jars.private.started)) {
        CookieSync.endPrivate();
        for (const engine of Object.values(engines)) if (engine.proc) engine.write({ cmd: "private-end" });
      }
    },
  },
  "last-pb-context-exited"
);

// The list changed (here, or through about:config / a policy): re-mirror the
// affected cookies, have every window reopen engine tabs whose jar no longer
// matches, then forget the profiles of sites that are shared again.
Services.prefs.addObserver(SEPARATE_PREF, async () => {
  const before = Separate.sites;
  Separate.load();
  const added = new Set([...Separate.sites].filter(x => !before.has(x)));
  const removed = new Set([...before].filter(x => !Separate.sites.has(x)));
  if (!added.size && !removed.size) return;
  log("separate sites:", [...Separate.sites].join(", ") || "(none)");
  CookieSync.separateChanged(added, removed);
  await Promise.all([...windows.values()].map(async w => {
    try {
      await w.handler.onSeparateChanged?.();
    } catch (e) {
      console.error("[hybrid] reopening tabs for separate sites failed", e);
    }
  }));
  for (const site of removed) {
    for (const engine of Object.values(engines)) {
      if (!engine.proc) continue;
      engine.send({ cmd: "jar-end", jar: "site:" + site });
      engine.send({ cmd: "jar-end", jar: "private-site:" + site });
    }
  }
});

// Firefox's download folder changed: the engines save into the new one.
Services.prefs.addObserver("browser.download.", () => {
  for (const engine of Object.values(engines)) tellDownloadsDir(engine);
});

// Do Not Track / Global Privacy Control switched on or off in Firefox.
for (const name of ["privacy.donottrackheader.enabled", "privacy.globalprivacycontrol."]) {
  Services.prefs.addObserver(name, () => {
    for (const engine of Object.values(engines)) tellHeaders(engine);
  });
}
