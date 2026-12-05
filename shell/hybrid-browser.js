/* HybridFox layer, loaded into every Firefox browser window (normal and
 * private) by hybrid.cfg.
 *
 * Each tab runs on one engine: Gecko (Firefox's own), Blink (Chromium) or
 * WebKit. A non-Gecko tab is an ordinary Firefox tab whose Gecko browser
 * holds a blank placeholder page while the engine's view covers its content
 * area. This script maps the tab strip, address bar, navigation, zoom,
 * titles, icons, dialogs, history, site rules and session restore onto the
 * engines, and runs the extension bridge: the placeholder page takes on the
 * identity of the site the engine shows, and re-asks each of the engine's
 * requests from there, so Firefox's request-filtering extensions see them.
 */
(function hybridBrowser(window) {
  "use strict";

  const { HybridHost, ENGINES } = ChromeUtils.importESModule("resource://hybrid/HybridHost.sys.mjs");
  const { PlacesUtils } = ChromeUtils.importESModule("resource://gre/modules/PlacesUtils.sys.mjs");
  const { PrivateBrowsingUtils } = ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
  const { document, gBrowser, gURLBar } = window;
  const env = Cc["@mozilla.org/process/environment;1"].getService(Ci.nsIEnvironment);
  const DEBUG = !!env.get("HYBRID_DEBUG");
  const log = (...a) => console.log("[hybrid]", ...a);
  const debug = (...a) => DEBUG && console.log("[hybrid]", ...a);
  const systemPrincipal = Services.scriptSecurityManager.getSystemPrincipal();

  const isPrivate = PrivateBrowsingUtils.isWindowPrivate(window);
  const JAR = isPrivate ? "private" : "normal";
  const SESSION_KEY = "hybrid-engine-tab";
  const RULES_PREF = "hybrid.siteRules";
  const ENGINE_ORDER = ["gecko", "blink", "webkit"];
  const LABEL = { gecko: "Gecko", blink: "Blink", webkit: "WebKit" };
  const MENU_LABEL = {
    gecko: "Firefox engine (Gecko)",
    blink: "Chromium engine (Blink)",
    webkit: "WebKit engine (Safari’s)",
  };
  // Added to the engine button's tooltip when the engine says its sandbox
  // is off (the button's label then ends in "no sandbox").
  const NO_SANDBOX_TIP = {
    blink:
      " Chromium’s sandbox is off, so a page that takes over Chromium isn’t contained: " +
      "see “Sandboxes” in docs/details.md to turn it on.",
    webkit:
      " WebKit’s sandbox is off, so a page that takes over WebKit isn’t contained: " +
      "bubblewrap (bwrap) can’t create one on this system, see “Sandboxes” in docs/details.md.",
  };
  // The bar shown before the first tab that would run without its sandbox.
  const NO_SANDBOX_ASK = {
    blink:
      "Chromium’s sandbox is off on this system, so a page that takes over Chromium isn’t contained. " +
      "See “Sandboxes” in docs/details.md to turn it on.",
    webkit:
      "WebKit’s sandbox is off on this system (bubblewrap can’t create one), " +
      "so a page that takes over WebKit isn’t contained.",
  };

  let winId = null; // assigned when this window registers, at the end
  let overlayOpen = false;
  const engineFailures = {};
  const tabsById = new Map();
  const send = (engine, obj) => HybridHost.send(engine, obj);
  const usedEngines = new Set(); // engines this window has opened tabs with

  // -------------------------------------------------------- host events --

  function onHostEvent(ev) {
    const tab = tabsById.get(ev.id);
    const h = tab?._hybrid;
    switch (ev.event) {
      case "error":
        log("tab error", ev.id, ev.msg);
        break;
      case "title":
        if (!h) break;
        h.title = ev.title || h.url;
        setTabLabel(tab, h.title);
        break;
      case "url":
        if (!h) break;
        // Answers given for one site don't carry over to the next.
        if (originOf(ev.url) !== originOf(h.url)) forgetPermissions(tab);
        const moved = ev.url !== h.url;
        h.url = ev.url;
        persist(tab);
        mirrorIdentity(tab);
        refreshSoon(tab);
        if (moved) leadOncePerLoad(tab, h);
        break;
      case "favicon":
        if (h) setEngineIcon(tab, ev.url);
        break;
      case "blocked":
        if (!h) break;
        h.blocked++;
        // The last few, for debugging and tests.
        h.blockedLog.push({ url: ev.url, kind: ev.kind, reason: ev.reason });
        if (h.blockedLog.length > 50) h.blockedLog.shift();
        debug("blocked", ev.reason, ev.url);
        if (tab.selected) updateChrome();
        break;
      case "unsafe":
        // Safe Browsing flagged the page. Show it in Gecko, where Firefox's
        // own warning page explains the danger and offers a way back.
        if (h) {
          log("Safe Browsing blocked a", ev.reason, "page; showing Firefox's warning");
          toGecko(tab, ev.url);
        }
        break;
      case "loading":
        if (!h) break;
        const started = ev.loading && !h.loading;
        if (started) {
          h.blocked = 0;
          h.blockedLog = [];
          h.problems = [];
          // redirect() has already led this load, if it asked for it.
          h.ledThisLoad = !!h.ledPending;
        }
        if (!ev.loading) {
          recordHistory(h);
          h.loadedUrl = h.url;
          restoreScroll(tab);
        }
        h.ledPending = false;
        if (!ev.loading && h.loading) h.loads++;
        h.loading = ev.loading;
        if (started) leadOncePerLoad(tab, h);
        h.canGoBack = ev.canGoBack;
        h.canGoForward = ev.canGoForward;
        tab.toggleAttribute("busy", ev.loading);
        if (tab.selected) updateChrome();
        break;
      case "popup": {
        // The engine already created the popup (it keeps window.opener,
        // which sign-in popups use to report back). Give it a tab.
        const opener = tabsById.get(ev.opener);
        const newTab = gBrowser.addTrustedTab("about:blank", {
          inBackground: !!ev.background,
          relatedToCurrent: true,
          ownerTab: opener,
          // A container tab's popup stays in its container.
          userContextId: opener?.userContextId || 0,
        });
        // Popups share their opener's profile in the engine.
        // The address is whatever the page asked to open. Only a web
        // address is taken as the tab's (the engine refuses the others).
        adopt(newTab, ev.engine, ev.id, isWeb(ev.url) ? ev.url : "about:blank", opener?._hybrid?.jar);
        break;
      }
      case "closed":
        // Closed because the tab is leaving this engine (askToLeave): the
        // tab stays, and leaveEngine carries on.
        if (h?.leaving) {
          h.leaving.closed();
          break;
        }
        // The page closed itself (window.close(), e.g. a finished sign-in
        // popup). Tabs Firefox closed are already unmapped.
        if (tab) {
          closeFind(tab);
          tabsById.delete(ev.id);
          delete tab._hybrid;
          gBrowser.removeTab(tab);
        }
        HybridHost.releaseTab(ev.id);
        break;
      case "dialog":
        showDialog(tab, ev);
        break;
      case "permission":
        askPermission(tab, ev);
        break;
      case "problem":
        if (h) addProblem(tab, ev);
        break;
      case "download":
        onDownload(tab, ev);
        break;
      case "eval-result": {
        const done = evalWaiters.get(ev.req);
        if (done) done(ev);
        break;
      }
      case "find":
        if (h) onFindResult(tab, ev);
        break;
      case "printed":
        onPrinted(tab, ev);
        break;
      case "auth":
        askAuth(tab, ev);
        break;
      case "media":
        if (!h) break;
        h.media = { camera: !!ev.camera, microphone: !!ev.microphone };
        markSharing(tab);
        if (tab.selected) updateChrome();
        break;
      case "shortcut":
        handleShortcut(ev.key);
        break;
    }
  }

  function onEngineFail(engine, msg) {
    engineFailures[engine] = msg;
    for (const tab of tabsById.values()) {
      if (tab._hybrid.engine === engine) tab.setAttribute("hybrid-dead", "true");
    }
    updateChrome();
  }

  // The engine's process crashed and HybridHost is starting a new one.
  // Reopen this window's tabs on it where they were, with the same tab
  // ids, so nothing else needs to know. Page state (form input, scroll
  // position) is lost, as after a reload.
  function onEngineRestart(engine) {
    for (const tab of tabsById.values()) {
      const h = tab._hybrid;
      if (h.engine !== engine) continue;
      log(`reopening ${LABEL[engine]} tab`, h.id, "at", h.url);
      h.loading = true;
      h.dialogs = 0;
      // The old process's requests died with it, and the new one numbers
      // its own from 1 again: an old bar must not answer a new request.
      forgetPermissions(tab);
      h.media = null;
      markSharing(tab);
      h.visible = tab.selected && !overlayOpen;
      h.rect = contentRect();
      send(engine, { cmd: "create", id: h.id, win: winId, jar: h.jar, url: h.url, visible: h.visible, ...h.rect });
      if (h.zoom !== 1) send(engine, { cmd: "zoom", id: h.id, level: Math.log(h.zoom) / Math.log(1.2) });
      if (tab.selected) send(engine, { cmd: "focus", id: h.id });
    }
    HybridHost.use(engine, winId);
    updateChrome();
  }

  // ------------------------------------------------------- tab plumbing --

  function contentRect() {
    const r = gBrowser.selectedBrowser.getBoundingClientRect();
    const dpr = window.devicePixelRatio;
    return {
      x: Math.round(r.left * dpr),
      y: Math.round(r.top * dpr),
      w: Math.max(1, Math.round(r.width * dpr)),
      h: Math.max(1, Math.round(r.height * dpr)),
    };
  }

  // Engine switches replace the current history entry so Firefox's back
  // button never lands on the blank placeholder page.
  function geckoLoad(browser, spec) {
    const opts = {
      triggeringPrincipal: systemPrincipal,
      loadFlags: Ci.nsIWebNavigation.LOAD_FLAGS_REPLACE_HISTORY,
    };
    if (browser.fixupAndLoadURIString) browser.fixupAndLoadURIString(spec, opts);
    else browser.loadURI(Services.io.newURI(spec), opts);
  }

  function webURL(spec) {
    return /^(https?|file|data):/i.test(spec) ? spec : "about:blank";
  }

  // Other engines can't show Firefox's own pages (new tab, home, about:*).
  // A tab switched away from one opens this small page instead of a blank
  // one, and switching back to Gecko returns to Firefox's new tab page.
  const START_PAGE = (() => {
    try {
      const f = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
      f.initWithPath(env.get("HYBRID_ROOT"));
      f.append("shell");
      f.append("start.html");
      return Services.io.newFileURI(f).spec;
    } catch (e) {
      return "about:blank";
    }
  })();
  const isStartPage = spec => !!spec && (spec === "about:blank" || spec.split("?")[0] === START_PAGE);
  const startPageFor = engine => (START_PAGE === "about:blank" ? START_PAGE : `${START_PAGE}?engine=${engine}`);

  function setTabLabel(tab, label) {
    try {
      gBrowser._setTabLabel(tab, label, { isContentTitle: true });
    } catch (e) {
      tab.setAttribute("label", label);
    }
  }

  // Firefox resets a tab's label and address bar when we cancel its own
  // loads; re-apply what the engine last reported once it settles.
  function refreshTab(tab) {
    const h = tab._hybrid;
    if (!h) return;
    if (h.title) setTabLabel(tab, h.title);
    if (tab.selected) updateChrome();
  }
  function refreshSoon(tab) {
    for (const ms of [0, 150, 500, 1200]) window.setTimeout(() => refreshTab(tab), ms);
  }

  // Firefox only accepts local icon URLs for tabs, so fetch the site's icon
  // and hand it over as a data: URL.
  const iconCache = new Map();
  async function setEngineIcon(tab, url) {
    try {
      // The address is the page's choice, and it is fetched here with the
      // browser's own authority: only from the web, never one of the
      // user's files or Firefox's own pages. An inline icon must be an
      // image, of a size an icon could be.
      if (typeof url !== "string") return;
      const inline = /^data:image\//i.test(url);
      if (inline ? url.length > 700 * 1024 : !/^https?:/i.test(url)) return;
      let dataURL = iconCache.get(url);
      if (!dataURL) {
        if (inline) {
          dataURL = url;
        } else {
          const res = await window.fetch(url, { credentials: "omit" });
          if (!res.ok) return;
          const blob = await res.blob();
          if (blob.size > 512 * 1024 || !/^image\//.test(blob.type || "image/")) return;
          dataURL = await new Promise((resolve, reject) => {
            const r = new window.FileReader();
            r.onload = () => resolve(r.result);
            r.onerror = reject;
            r.readAsDataURL(blob);
          });
        }
        if (!isPrivate) iconCache.set(url, dataURL);
      }
      if (tab._hybrid) gBrowser.setIcon(tab, dataURL);
    } catch (e) {
      debug("icon failed", e);
    }
  }

  function newState(engine, id, url, title, visible) {
    return {
      engine, id, url, title, visible,
      loading: true, canGoBack: false, canGoForward: false,
      dialogs: 0, zoom: 1, blocked: 0, blockedLog: [], loads: 0,
      // Camera and microphone: what the page is using now ({camera,
      // microphone}), what was allowed for this visit (origin -> Set of
      // kinds) and the bars still waiting for an answer (value -> entry).
      media: null, allowed: new Map(), permissionBars: new Map(),
      problems: [], // what went wrong on the page (see "page problems")
      loadedUrl: url, // the address of the page last loaded (see leadOncePerLoad)
      // The site whose rule put this tab on this engine, if one did: a tab
      // that is here for a site goes back to Gecko when it leaves the site.
      ruleSite: ruleFor(siteOf(url)) === engine ? siteOf(url) : null,
      leaving: null, // set while the page is asked whether it may be left
    };
  }

  function markTab(tab) {
    const e = tab._hybrid.engine;
    tab.setAttribute("hybrid-engine", e);
    tab.setAttribute(
      "tooltiptext",
      MENU_LABEL[e] + (isPrivate ? ", private" : "") + (isSeparateJar(tab._hybrid.jar) ? ", separate sign-ins" : "")
    );
  }

  function unmarkTab(tab) {
    for (const a of ["hybrid-engine", "hybrid-dead", "busy", "tooltiptext", "sharing"]) tab.removeAttribute(a);
  }

  function engineLabel(h) {
    let label = LABEL[h.engine];
    if (h.engine === "blink" && HybridHost.status().stale) label += " · outdated";
    if (engineFailures[h.engine]) return `${label} · stopped`;
    if (h.zoom !== 1) label += ` ${Math.round(h.zoom * 100)}%`;
    if (isSeparateJar(h.jar)) label += " · separate";
    if (h.blocked) label += ` · ${h.blocked} blocked`;
    const using = [h.media?.camera && "camera", h.media?.microphone && "mic"].filter(Boolean);
    if (using.length) label += ` · ${using.join(" + ")} on`;
    label += problemsSuffix(h.problems);
    if (HybridHost.sandboxOf(h.engine) === false) label += " · no sandbox";
    return label;
  }

  // Visits in engine tabs go into Firefox's history (never in private
  // windows), so history and "forget about this site" cover every engine.
  function recordHistory(h) {
    if (isPrivate || !/^https?:/i.test(h.url) || h.url === h.historyURL) return;
    h.historyURL = h.url;
    PlacesUtils.history
      .insert({
        url: h.url,
        title: h.title && h.title !== h.url ? h.title : undefined,
        visits: [{ transition: PlacesUtils.history.TRANSITIONS.LINK, date: new Date() }],
      })
      .catch(e => debug("history insert failed", e));
  }

  // ---- per-site engine rules ("always open example.com in WebKit")
  function siteOf(spec) {
    try {
      const uri = Services.io.newURI(spec);
      if (!/^https?$/.test(uri.scheme)) return "";
      try {
        return Services.eTLD.getBaseDomain(uri);
      } catch (e) {
        return uri.host;
      }
    } catch (e) {
      return "";
    }
  }
  function getRules() {
    try {
      return JSON.parse(Services.prefs.getStringPref(RULES_PREF, "{}")) || {};
    } catch (e) {
      return {};
    }
  }
  function ruleFor(site) {
    const r = site ? getRules()[site] : null;
    return r === "chromium" ? "blink" : r && ENGINES[r] ? r : null; // older rules said "chromium"
  }
  function setRule(site, engine) {
    // Never record sites from private windows.
    if (!site || isPrivate) return;
    const rules = getRules();
    if (engine) rules[site] = engine;
    else delete rules[site];
    Services.prefs.setStringPref(RULES_PREF, JSON.stringify(rules));
  }

  // ---- separate sites ("keep example.com's sign-ins separate"): its engine
  // tabs use a jar of their own and its cookies are never mirrored with
  // Firefox's (see HybridHost).
  // |tab| decides too: a container tab keeps to its container's jar.
  function jarFor(url, tab) {
    return HybridHost.jarFor(siteOf(url), isPrivate, tab?.userContextId || 0);
  }
  function isSeparateJar(jar) {
    return !!jar && jar !== JAR;
  }
  function setSeparate(site, on) {
    // Never record sites from private windows.
    if (!site || isPrivate) return;
    HybridHost.setSeparate(site, on);
  }

  // ------------------------------------------------- the placeholder page --
  // While an engine shows a page, the Gecko browser underneath holds a blank
  // document carrying that site's identity (and, where allowed, its
  // address). Requests made from it look to extensions like the site's own.

  const FRAME_SCRIPT = `
    const { NetUtil } = ChromeUtils.importESModule("resource://gre/modules/NetUtil.sys.mjs");
    const NOT_CACHED = 0x804b0046;
    addMessageListener("hybrid:address", ({ data }) => {
      try {
        content.history.replaceState(null, "", data.url);
        sendAsyncMessage("hybrid:address-done", { ok: true });
      } catch (e) {
        sendAsyncMessage("hybrid:address-done", { ok: false, error: String(e) });
      }
    });
    addMessageListener("hybrid:probe", ({ data }) => {
      const reply = r => sendAsyncMessage("hybrid:probe-done", { req: data.req, ...r });
      let ch;
      try {
        if (data.policyType === Ci.nsIContentPolicy.TYPE_DOCUMENT) {
          // A page load has no loading document (HYBRID_PROBE_NAVIGATIONS).
          ch = Services.io.newChannelFromURI(
            Services.io.newURI(data.url), null, null, content.document.nodePrincipal,
            Ci.nsILoadInfo.SEC_ALLOW_CROSS_ORIGIN_SEC_CONTEXT_IS_NULL, data.policyType
          );
        } else {
          ch = NetUtil.newChannel({
            uri: data.url,
            loadingNode: content.document,
            securityFlags: Ci.nsILoadInfo.SEC_ALLOW_CROSS_ORIGIN_SEC_CONTEXT_IS_NULL,
            contentPolicyType: data.policyType,
          });
        }
        // Decision only: extensions decide before the cache is consulted;
        // allowed requests then stop at "not cached" without any network.
        ch.loadFlags |= Ci.nsIRequest.LOAD_FROM_CACHE | Ci.nsICachingChannel.LOAD_ONLY_FROM_CACHE;
      } catch (e) {
        reply({ noVerdict: true, note: "no channel: " + e });
        return;
      }
      let finalURL = "";
      let mime = "";
      let body = "";
      try {
        ch.asyncOpen({
          onStartRequest(r) {
            try {
              const c = r.QueryInterface(Ci.nsIChannel);
              finalURL = c.URI.spec;
              mime = c.contentType || "";
            } catch (e) {}
          },
          onDataAvailable(r, s, o, n) {
            const chunk = NetUtil.readInputStreamToString(s, n);
            if (body.length < 4 * 1024 * 1024) body += chunk;
          },
          onStopRequest(r, status) {
            // Privacy signals the request ended up carrying: Firefox's own
            // (by the user's settings) or an extension's. Extensions set
            // headers before the cache is asked, so they are on the request
            // although it was never sent.
            const headers = {};
            try {
              const http = r.QueryInterface(Ci.nsIHttpChannel);
              for (const name of ["DNT", "Sec-GPC"]) {
                try {
                  headers[name] = http.getRequestHeader(name);
                } catch (e) {}
              }
            } catch (e) {}
            if (finalURL.startsWith("moz-extension:")) reply({ redirectBody: body, redirectMime: mime });
            else if (status === Cr.NS_ERROR_ABORT) reply({ block: true });
            else if (finalURL && finalURL !== data.url && /^https?:/.test(finalURL)) reply({ redirectURL: finalURL, headers });
            else reply({ allow: true, headers });
          },
        });
      } catch (e) {
        reply({ noVerdict: true, note: "open failed: " + e });
      }
    });`;

  // CEF resource types -> Firefox content policy types, so extension rules
  // that match on type ($script, $image, ...) apply.
  const POLICY_TYPE = {
    1: Ci.nsIContentPolicy.TYPE_SUBDOCUMENT,
    2: Ci.nsIContentPolicy.TYPE_STYLESHEET,
    3: Ci.nsIContentPolicy.TYPE_SCRIPT,
    4: Ci.nsIContentPolicy.TYPE_IMAGE,
    5: Ci.nsIContentPolicy.TYPE_FONT,
    7: Ci.nsIContentPolicy.TYPE_OBJECT,
    8: Ci.nsIContentPolicy.TYPE_MEDIA,
    9: Ci.nsIContentPolicy.TYPE_SCRIPT,
    10: Ci.nsIContentPolicy.TYPE_SCRIPT,
    12: Ci.nsIContentPolicy.TYPE_IMAGE,
    13: Ci.nsIContentPolicy.TYPE_XMLHTTPREQUEST,
    14: Ci.nsIContentPolicy.TYPE_PING,
    15: Ci.nsIContentPolicy.TYPE_SCRIPT,
    16: Ci.nsIContentPolicy.TYPE_CSP_REPORT,
  };

  const probeWaiters = new Map();
  let nextProbe = 1;

  function ensureFrameScript(browser) {
    if (browser._hybridFrameScript) return;
    browser._hybridFrameScript = true;
    const mm = browser.messageManager;
    mm.addMessageListener("hybrid:probe-done", m => {
      const done = probeWaiters.get(m.data.req);
      probeWaiters.delete(m.data.req);
      if (done) done(m.data);
    });
    mm.addMessageListener("hybrid:address-done", m => {
      if (!m.data.ok) debug("address mirroring unavailable:", m.data.error);
    });
    mm.loadFrameScript("data:application/javascript," + encodeURIComponent(FRAME_SCRIPT), true);
  }

  // Give the placeholder the identity of the page the engine shows.
  function mirrorIdentity(tab) {
    const h = tab._hybrid;
    if (!h || !/^https?:/.test(h.url)) return;
    let uri;
    try {
      uri = Services.io.newURI(h.url);
    } catch (e) {
      return;
    }
    const browser = tab.linkedBrowser;
    ensureFrameScript(browser);
    if (h.identityOrigin !== uri.prePath) {
      try {
        // The tab's own kind of identity: private, or its container's.
        const attrs = isPrivate ? { privateBrowsingId: 1 } : {};
        if (tab.userContextId) attrs.userContextId = tab.userContextId;
        const principal = Services.scriptSecurityManager.createContentPrincipal(uri, attrs);
        h.mirrorGuard = Date.now();
        browser.createAboutBlankDocumentViewer(principal, principal);
        h.identityOrigin = uri.prePath;
      } catch (e) {
        debug("could not set placeholder identity", e);
        return;
      }
    }
    // Show the real address to extensions too (same-site address change).
    h.mirroredURL = h.url;
    browser.messageManager.sendAsyncMessage("hybrid:address", { url: h.url });
  }

  // The placeholder's own about:blank load, started when the tab switched
  // engines, can finish after the identity above was applied and replace
  // that document with a plain one; extension checks would then run without
  // the site's identity. So when the placeholder reports about:blank, apply
  // the identity again unless it's already in place. The document
  // createAboutBlankDocumentViewer makes carries the identity itself, so
  // re-applying can't loop; the cap is a second guard.
  const MAX_REAPPLY = 3;
  function identityInPlace(tab) {
    try {
      return tab.linkedBrowser.contentPrincipal?.originNoSuffix === tab._hybrid.identityOrigin;
    } catch (e) {
      return false;
    }
  }
  function reapplyIdentity(tab) {
    const h = tab._hybrid;
    if (!h?.identityOrigin || identityInPlace(tab)) return;
    h.reapplied = (h.reapplied || 0) + 1;
    if (h.reapplied > MAX_REAPPLY) {
      debug("placeholder identity keeps getting replaced; giving up for", h.identityOrigin);
      return;
    }
    debug("placeholder lost its identity; re-applying", h.identityOrigin);
    h.identityOrigin = null;
    mirrorIdentity(tab);
  }

  // Asked by HybridHost for each engine request while request-filtering
  // extensions are installed. Anything short of an answer from the
  // extensions (tab gone, no channel, no reply in time) is "no verdict",
  // which HybridHost turns into a block for subresources.
  const PROBE_TIMEOUT_MS = 1000;
  function probe(ev) {
    const tab = tabsById.get(ev.id);
    const h = tab?._hybrid;
    if (!h) return Promise.resolve({ noVerdict: true, note: "tab gone" });
    if (ev.top && ev.top !== h.url && /^https?:/.test(ev.top)) {
      try {
        if (Services.io.newURI(ev.top).prePath !== h.identityOrigin) {
          h.url = ev.top;
          mirrorIdentity(tab);
        }
      } catch (e) {}
    }
    if (!h.identityOrigin) mirrorIdentity(tab);
    return new Promise(resolve => {
      const req = nextProbe++;
      const timer = window.setTimeout(() => {
        probeWaiters.delete(req);
        resolve({ noVerdict: true, note: "timed out" });
      }, PROBE_TIMEOUT_MS);
      probeWaiters.set(req, r => {
        window.clearTimeout(timer);
        if (r.redirectBody !== undefined) r.redirectBody = window.btoa(r.redirectBody);
        resolve(r);
      });
      tab.linkedBrowser.messageManager.sendAsyncMessage("hybrid:probe", {
        req,
        url: ev.url,
        policyType: ev.kind === "navigation"
          ? Ci.nsIContentPolicy.TYPE_DOCUMENT
          : POLICY_TYPE[ev.type] ?? Ci.nsIContentPolicy.TYPE_OTHER,
      });
    });
  }

  // ---------------------------------------------------- engine switching --

  // A popup the engine already created: give it this tab.
  function adopt(tab, engine, id, url, jar) {
    usedEngines.add(engine);
    tab._hybrid = newState(engine, id, webURL(url || "about:blank"), url, false);
    tab._hybrid.jar = jar || JAR;
    tabsById.set(id, tab);
    markTab(tab);
    geckoLoad(tab.linkedBrowser, "about:blank");
    persist(tab);
    syncVisibility();
    if (tab.selected) {
      updateChrome();
      send(engine, { cmd: "focus", id });
    }
  }

  function openInEngine(tab, engine, url) {
    if (!url) url = tab.linkedBrowser.currentURI?.spec || "about:blank";
    url = webURL(url);
    if (isStartPage(url)) url = startPageFor(engine);
    HybridHost.use(engine, winId);
    usedEngines.add(engine);
    const id = HybridHost.allocTabId(winId, engine);
    const visible = tab.selected && !overlayOpen;
    const jar = jarFor(url, tab);
    tab._hybrid = newState(engine, id, url, tab.label, visible);
    tab._hybrid.jar = jar;
    tab._hybrid.givenUrl = url; // see toGecko
    tabsById.set(id, tab);
    markTab(tab);
    geckoLoad(tab.linkedBrowser, "about:blank");
    send(engine, { cmd: "create", id, win: winId, jar, url, visible, ...contentRect() });
    persist(tab);
    maybeSayStale(tab, engine);
    if (tab.selected) {
      updateChrome();
      // On the start page the next step is typing an address.
      if (isStartPage(url)) window.setTimeout(() => gURLBar.focus(), 0);
      else send(engine, { cmd: "focus", id });
    }
  }

  // Leave the current engine, pulling its latest cookies into Firefox first
  // (a separate site's jar is never mirrored, so there is nothing to pull).
  // |ask|: let the page object first, as it may when it would lose unsaved
  // work ("leave this page?"). Resolves to null if the user stays.
  async function leaveEngine(tab, ask = false) {
    const h = tab._hybrid;
    h.switching = true;
    if (h.jar === JAR) await HybridHost.flushCookies(h.engine, JAR);
    if (tab._hybrid !== h) return null;
    let closed = false;
    if (ask) {
      const answer = await askToLeave(h);
      if (tab._hybrid !== h) return null;
      if (answer === "stay") {
        h.switching = false;
        return null;
      }
      closed = answer === "closed";
    }
    forgetPermissions(tab);
    closeFind(tab);
    if (!closed) send(h.engine, { cmd: "close", id: h.id });
    tabsById.delete(h.id);
    HybridHost.releaseTab(h.id);
    delete tab._hybrid;
    unmarkTab(tab);
    return h;
  }

  // Close the view the way a person closes a page: the engine runs the
  // page's "before unload" check, and the page's question (if it has one)
  // comes back as a dialog (showDialog). "closed": it is gone; "stay": the
  // user chose to; "silent": nothing was heard, so it is closed the plain way.
  const LEAVE_WAIT_MS = 1500;
  function askToLeave(h) {
    return new Promise(resolve => {
      const done = answer => {
        window.clearTimeout(timer);
        h.leaving = null;
        resolve(answer);
      };
      let timer = window.setTimeout(() => done("silent"), LEAVE_WAIT_MS);
      h.leaving = {
        closed: () => done("closed"),
        asked: () => window.clearTimeout(timer), // the user is deciding: no hurry
        stayed: () => done("stay"),
      };
      send(h.engine, { cmd: "close", id: h.id, ask: true });
    });
  }

  async function toGecko(tab, urlOverride, ask = false) {
    const h = tab?._hybrid;
    if (!h || h.switching) return;
    if (!(await leaveEngine(tab, ask))) return;
    tab.linkedBrowser.userTypedValue = null;
    try {
      SessionStore.deleteCustomTabValue(tab, SESSION_KEY);
    } catch (e) {}
    // The address comes from the engine, which got it from a page, and
    // Gecko loads it here on the browser's own authority: only ever a page
    // address (as openInEngine takes), never one of Firefox's own.
    // A file or inline page only when Firefox itself gave the tab that
    // address (the address bar, a bookmark, the tab it was switched from),
    // not because an engine reported it.
    const asked = urlOverride || h.url;
    const target = isWeb(asked) || asked === h.givenUrl ? webURL(asked) : "about:blank";
    // The user chose Gecko for this site in this tab: don't bounce it back
    // because of a site rule.
    tab._hybridManualGecko = siteOf(target);
    geckoLoad(tab.linkedBrowser, isStartPage(target) ? "about:newtab" : target);
    if (tab.selected) {
      updateChrome();
      tab.linkedBrowser.focus();
    }
  }

  // Reopen an engine tab in the same engine, in the jar its address calls
  // for (a site became separate or shared, or the address bar went from a
  // separate site to another one).
  async function reopenInJar(tab, url) {
    const h = tab?._hybrid;
    if (!h || h.switching) return;
    const old = await leaveEngine(tab);
    if (!old) return;
    log(`reopening ${LABEL[old.engine]} tab`, old.id, "in jar", jarFor(url || old.url, tab));
    openInEngine(tab, old.engine, url || old.url);
  }

  // Sites became separate or shared again: reopen tabs whose jar changed.
  async function onSeparateChanged() {
    const moves = [];
    for (const tab of [...tabsById.values()]) {
      const h = tab._hybrid;
      if (h && !h.switching && h.jar !== jarFor(h.url, tab)) moves.push(reopenInJar(tab));
    }
    await Promise.all(moves);
    updateChrome();
  }

  // |manual|: the user chose this engine for this tab (a menu, the button,
  // Ctrl+Alt+E), as opposed to a rule, a restored session or a comparison.
  async function switchEngine(tab, engine, url, { manual = false } = {}) {
    if (!tab) return;
    const current = tab._hybrid?.engine || "gecko";
    if (current === engine) return;
    if (manual) {
      await rememberScroll(tab);
      if (tab.closing || !tab.linkedBrowser || (tab._hybrid?.engine || "gecko") !== current) return;
      if (current === "gecko" && engine !== "gecko") noteManualSwitch(tab, engine, url);
    }
    if (engine === "gecko") return toGecko(tab, url, true);
    if (engineFailures[engine] || HybridHost.failureOf(engine)) {
      log(MENU_LABEL[engine], "unavailable:", engineFailures[engine] || HybridHost.failureOf(engine));
      return;
    }
    // Asked before leaving the current engine, so a tab isn't torn down
    // while the user decides.
    if (!(await sandboxAllows(tab, engine, url))) return;
    // The tab may have closed or changed engine while the engine started.
    if (tab.closing || !tab.linkedBrowser || (tab._hybrid?.engine || "gecko") !== current) return;
    if (tab._hybrid) {
      if (tab._hybrid.switching) return;
      const h = await leaveEngine(tab, true);
      if (!h) return;
      url = url || h.url;
      // Closed while the old engine handed over its cookies: opening now
      // would give a dead tab an engine view and an id nothing releases.
      if (tab.closing || !tab.linkedBrowser) return;
    }
    openInEngine(tab, engine, url);
  }

  // Ctrl+Alt+E goes between Gecko and Chromium: the engine a site may need.
  // WebKit is for comparing, and is chosen from the menu.
  function cycleEngine(tab) {
    const current = tab._hybrid?.engine || "gecko";
    const next = current === "gecko" && !HybridHost.failureOf("blink") ? "blink" : "gecko";
    return switchEngine(tab, next, undefined, { manual: true });
  }

  function persist(tab) {
    // Private windows are never saved by Firefox's session store anyway.
    if (isPrivate || !tab._hybrid) return;
    try {
      const { engine, url, title } = tab._hybrid;
      SessionStore.setCustomTabValue(tab, SESSION_KEY, JSON.stringify({ engine, url, title: String(title || "").slice(0, 200) }));
    } catch (e) {}
  }

  function restoreSession(tabs = gBrowser.tabs) {
    if (isPrivate) return;
    for (const tab of tabs) {
      if (tab._hybrid) continue;
      let saved = null;
      try {
        saved = SessionStore.getCustomTabValue(tab, SESSION_KEY);
        if (!saved) {
          const old = SessionStore.getCustomTabValue(tab, "hybrid-chromium-url"); // earlier versions
          if (old) saved = JSON.stringify({ engine: "blink", url: old });
        }
      } catch (e) {}
      if (!saved) continue;
      try {
        const { engine, url, title } = JSON.parse(saved);
        if (!ENGINES[engine]) continue;
        // A tab Firefox hasn't loaded yet (it restores tabs when they are
        // first looked at) waits too: its engine isn't started, nor its
        // page loaded, for a tab nobody may open. SSTabRestored brings it
        // back here when Firefox restores it.
        if (tab.hasAttribute("pending") && !tab.selected) {
          if (title) setTabLabel(tab, title);
          continue;
        }
        switchEngine(tab, engine, url);
      } catch (e) {}
    }
  }

  // Show only the selected tab's engine view; hide the rest.
  function syncVisibility() {
    const selected = gBrowser.selectedTab;
    for (const tab of tabsById.values()) {
      const h = tab._hybrid;
      const want = tab === selected && !overlayOpen && !dialogOverlay && !(h.dialogs > 0);
      if (want && !h.visible) {
        h.visible = true;
        h.rect = contentRect();
        send(h.engine, { cmd: "show", id: h.id, ...h.rect });
      } else if (!want && h.visible) {
        h.visible = false;
        send(h.engine, { cmd: "hide", id: h.id });
      }
    }
  }

  function syncGeometry() {
    const h = gBrowser.selectedTab._hybrid;
    if (!h || !h.visible) return;
    const r = contentRect();
    if (h.rect && r.x === h.rect.x && r.y === h.rect.y && r.w === h.rect.w && r.h === h.rect.h) return;
    h.rect = r;
    send(h.engine, { cmd: "bounds", id: h.id, ...r });
  }

  // ---------------------------------------------------------------- zoom --
  // Firefox's zoom steps, applied in the engine instead of the placeholder.
  // Engines take a Chromium-style level: log base 1.2 of the factor.
  const ZOOM_STEPS = (() => {
    try {
      return Services.prefs.getCharPref("toolkit.zoomManager.zoomValues").split(",").map(Number)
        .filter(n => n > 0).sort((a, b) => a - b);
    } catch (e) {
      return [0.3, 0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.2, 1.33, 1.5, 1.7, 2, 2.4, 3, 4, 5];
    }
  })();

  function zoomEngine(h, direction) {
    let next = 1;
    if (direction > 0) next = ZOOM_STEPS.find(z => z > h.zoom + 1e-6) ?? h.zoom;
    else if (direction < 0) next = [...ZOOM_STEPS].reverse().find(z => z < h.zoom - 1e-6) ?? h.zoom;
    h.zoom = next;
    send(h.engine, { cmd: "zoom", id: h.id, level: Math.log(next) / Math.log(1.2) });
    updateChrome();
  }

  const FZ = window.FullZoom;
  if (FZ) {
    for (const [name, dir] of [["enlarge", 1], ["reduce", -1], ["reset", 0]]) {
      const orig = FZ[name];
      if (typeof orig !== "function") continue;
      FZ[name] = function (...args) {
        const h = gBrowser.selectedTab._hybrid;
        if (h) return zoomEngine(h, dir);
        return orig.apply(this, args);
      };
    }
  }

  // ------------------------------------------------------- browser chrome --

  function setDisabled(id, disabled) {
    const el = document.getElementById(id);
    if (!el) return;
    if (disabled) el.setAttribute("disabled", "true");
    else el.removeAttribute("disabled");
  }

  function updateChrome() {
    const tab = gBrowser.selectedTab;
    const h = tab._hybrid;
    engineButton.setAttribute("engine", h ? h.engine : "gecko");
    engineButton.setAttribute(
      "label",
      h ? engineLabel(h) : "Gecko" + (isAsChrome(tab) ? " · as Chrome" : "") + problemsSuffix(problemsOf(tab))
    );
    engineButton.toggleAttribute("failed", !!(h && engineFailures[h.engine]));
    engineButton.setAttribute(
      "tooltiptext",
      h && engineFailures[h.engine]
        ? engineFailures[h.engine]
        : h
        ? `This tab runs on the ${MENU_LABEL[h.engine]}, with Firefox’s tracking protection and Safe Browsing` +
            (h.blocked ? ` (${h.blocked} blocked on this page)` : "") +
            (isSeparateJar(h.jar) ? ", and sign-ins kept separate from Firefox’s" : "") +
            ". Click to choose an engine (Ctrl+Alt+E cycles)." +
            (HybridHost.sandboxOf(h.engine) === false ? NO_SANDBOX_TIP[h.engine] : "")
        : "This tab runs on Firefox’s engine. Click to choose an engine (Ctrl+Alt+E cycles)."
    );
    if (!h) return;
    tab.linkedBrowser.userTypedValue = isStartPage(h.url) ? "" : h.url;
    if (!gURLBar.focused) gURLBar.value = tab.linkedBrowser.userTypedValue;
    // Firefox recomputes these from the placeholder; overwrite after it.
    const apply = () => {
      if (gBrowser.selectedTab !== tab || !tab._hybrid) return;
      setDisabled("Browser:Back", !h.canGoBack);
      setDisabled("Browser:BackOrBackDuplicate", !h.canGoBack);
      setDisabled("Browser:Forward", !h.canGoForward);
      setDisabled("Browser:ForwardOrForwardDuplicate", !h.canGoForward);
      setDisabled("Browser:Reload", false);
      setDisabled("Browser:ReloadOrDuplicate", false);
      setDisabled("Browser:ReloadSkipCache", false);
    };
    apply();
    window.setTimeout(apply, 0);
    window.setTimeout(apply, 100);
  }

  // Route Firefox's navigation commands to the engine for engine tabs.
  function wrapCommand(obj, name, cmd, extra = {}) {
    const orig = obj?.[name];
    if (typeof orig !== "function") return;
    obj[name] = function (...args) {
      if (cmd === "reload") reloadFollowers(gBrowser.selectedTab);
      const h = gBrowser.selectedTab._hybrid;
      if (h) {
        send(h.engine, { cmd, id: h.id, ...extra });
        return undefined;
      }
      return orig.apply(this, args);
    };
  }
  const BC = window.BrowserCommands;
  if (BC) {
    wrapCommand(BC, "back", "back");
    wrapCommand(BC, "forward", "forward");
    wrapCommand(BC, "reload", "reload");
    wrapCommand(BC, "reloadOrDuplicate", "reload");
    wrapCommand(BC, "reloadSkipCache", "reload", { skipCache: true });
    wrapCommand(BC, "reloadWithFlags", "reload");
    wrapCommand(BC, "stop", "stop");
  } else {
    wrapCommand(window, "BrowserBack", "back");
    wrapCommand(window, "BrowserForward", "forward");
    wrapCommand(window, "BrowserReload", "reload");
    wrapCommand(window, "BrowserReloadOrDuplicate", "reload");
    wrapCommand(window, "BrowserReloadSkipCache", "reload", { skipCache: true });
    wrapCommand(window, "BrowserStop", "stop");
  }

  // Loads aimed at an engine tab's placeholder (address bar, bookmarks,
  // history, search) go to the engine instead; site rules send Gecko tabs to
  // their engine.
  const STATE_START = Ci.nsIWebProgressListener.STATE_START;
  const STATE_STOP = Ci.nsIWebProgressListener.STATE_STOP;
  const STATE_IS_DOCUMENT = Ci.nsIWebProgressListener.STATE_IS_DOCUMENT;
  const STATE_IS_WINDOW = Ci.nsIWebProgressListener.STATE_IS_WINDOW;
  const SAME_DOCUMENT = Ci.nsIWebProgressListener.LOCATION_CHANGE_SAME_DOCUMENT;

  function redirect(tab, spec) {
    const h = tab._hybrid;
    const now = Date.now();
    if (h.lastRedirect === spec && now - h.lastRedirectAt < 2000) return;
    h.lastRedirect = spec;
    h.lastRedirectAt = now;
    const url = webURL(spec);
    // ...and to the engine their site calls for: a site with a rule for
    // another engine goes there, and a tab that is on this engine because
    // of a site's rule goes back to Gecko when it is sent somewhere else.
    // (Compared tabs stay put: each shows the page in its own engine.)
    if (!groupOf(tab)) {
      const site = siteOf(url);
      const rule = ruleFor(site);
      if (rule && rule !== h.engine && !HybridHost.failureOf(rule)) {
        debug("site rule sends", url, "to", rule);
        switchEngine(tab, rule, url);
        return;
      }
      if (!rule && site && h.ruleSite && site !== h.ruleSite) {
        debug("leaving", h.ruleSite, "(here by its rule): back to Gecko for", url);
        switchEngine(tab, "gecko", url);
        return;
      }
    }
    // Typed addresses, bookmarks and history go to the jar their site calls
    // for. (Links followed inside the page stay in the tab's jar, so sign-in
    // redirects through other sites keep working.)
    if (url !== "about:blank" && jarFor(url, tab) !== h.jar) {
      reopenInJar(tab, url);
      return;
    }
    h.url = h.givenUrl = url;
    send(h.engine, { cmd: "navigate", id: h.id, url: h.url });
    refreshSoon(tab);
    // Lead with the address asked for, and not again with wherever this
    // load's redirects end up (cleared when it finishes), so each engine
    // follows its own redirects.
    if (tab.selected && groupOf(tab)) {
      h.ledThisLoad = h.ledPending = true;
      lead(tab, url);
    }
  }

  gBrowser.addTabsProgressListener({
    onStateChange(browser, webProgress, request, flags) {
      if (!webProgress?.isTopLevel) return;
      const tab = gBrowser.getTabForBrowser(browser);
      if (!tab) return;
      if ((flags & STATE_STOP) && (flags & STATE_IS_WINDOW) && !tab._hybrid) {
        // Give script-rendered pages a moment to show a refusal.
        window.setTimeout(() => checkRefusal(browser), 1500);
        restoreScroll(tab);
      }
      if (!(flags & STATE_START) || !(flags & STATE_IS_DOCUMENT)) return;
      let spec = "";
      try {
        spec = request.QueryInterface(Ci.nsIChannel).originalURI.spec;
      } catch (e) {}
      if (!tab._hybrid) {
        tab._problems = []; // a new page: its problems start afresh
        if (tab.selected) updateChrome();
        // Gecko tab: a site rule may send this page to an engine.
        const site = siteOf(spec);
        if (site && tab._hybridManualGecko && tab._hybridManualGecko !== site) tab._hybridManualGecko = null;
        const engine = ruleFor(site);
        if (engine && tab._hybridManualGecko !== site && !HybridHost.failureOf(engine)) {
          try {
            request.cancel(Cr.NS_BINDING_ABORTED);
          } catch (e) {}
          debug("site rule sends", spec, "to", engine);
          window.setTimeout(() => switchEngine(tab, engine, spec), 0);
          return;
        }
        // Gecko calls itself Chrome on the sites asked for (and only
        // there). The request under way was made under the other name, so
        // it is started again.
        try {
          const bc = browser.browsingContext;
          const want = asChrome(tab, site) ? chromeUA() : "";
          if (bc && (bc.customUserAgent || "") !== want) {
            bc.customUserAgent = want;
            if (tab.selected) updateChrome();
            if (/^https?:/i.test(spec)) {
              request.cancel(Cr.NS_BINDING_ABORTED);
              window.setTimeout(() => plainLoad(browser, spec), 0);
              return;
            }
          }
        } catch (e) {
          debug("could not set the tab's user agent", e);
        }
        // Led with the address asked for, before any redirect, so each
        // engine follows its own redirects. A reload asks for the address
        // the tab is already on: reloadFollowers handles that.
        if (spec !== browser.currentURI?.spec) lead(tab, spec);
        return;
      }
      if (!spec || spec === "about:blank") return;
      try {
        request.cancel(Cr.NS_BINDING_ABORTED);
      } catch (e) {}
      redirect(tab, spec);
    },
    onLocationChange(browser, webProgress, request, location, flags) {
      if (!webProgress?.isTopLevel) return;
      const tab = gBrowser.getTabForBrowser(browser);
      const h = tab?._hybrid;
      if (!h) {
        // Gecko tabs lead when a load starts (onStateChange). A page
        // changing its own address (history.pushState, #anchors) doesn't
        // lead: see leadOncePerLoad.
        return;
      }
      if (location.spec === "about:blank") {
        window.setTimeout(() => tab._hybrid === h && reapplyIdentity(tab), 0);
        return;
      }
      // Our own address mirroring of the placeholder: not a navigation.
      if ((flags & SAME_DOCUMENT) && location.spec === h.mirroredURL) return;
      if (location.spec === h.mirroredURL && Date.now() - (h.mirrorGuard || 0) < 3000) return;
      redirect(tab, location.spec);
      h.identityOrigin = null;
      geckoLoad(browser, "about:blank");
    },
  });

  // ---------------------------------------------------------- JS dialogs --
  // alert/confirm/prompt and "leave page?" from engine pages, shown with
  // Firefox's own tab prompts. The engine view hides while one is open.
  async function showDialog(tab, ev) {
    const h = tab?._hybrid;
    // The engine process that asked. If it crashes while the prompt is
    // open, its tabs reopen in a new process that numbers its dialogs from
    // 1 again: this answer isn't for any of them.
    const generation = HybridHost.generationOf(ev.engine);
    const sameProcess = () => HybridHost.generationOf(ev.engine) === generation;
    const reply = (ok, text = "") => {
      if (sameProcess()) send(ev.engine, { cmd: "dialog-reply", req: ev.req, ok: !!ok, text: String(text ?? "") });
    };
    if (!h) {
      reply(false);
      return;
    }
    if (!tab.selected) gBrowser.selectedTab = tab;
    h.dialogs++;
    syncVisibility();
    // The page's answer to being left for another engine (askToLeave).
    const leaving = ev.type === "beforeunload" ? h.leaving : null;
    leaving?.asked();
    let title = "";
    try {
      title = new URL(ev.origin).host;
    } catch (e) {}
    const bc = tab.linkedBrowser.browsingContext;
    const TAB = Ci.nsIPrompt.MODAL_TYPE_TAB;
    let ok = false;
    let text = "";
    try {
      if (ev.type === "alert") {
        await Services.prompt.asyncAlert(bc, TAB, title, ev.message);
        ok = true;
      } else if (ev.type === "confirm") {
        ok = (await Services.prompt.asyncConfirm(bc, TAB, title, ev.message)).getProperty("ok");
      } else if (ev.type === "prompt") {
        const r = await Services.prompt.asyncPrompt(bc, TAB, title, ev.message, ev.defaultText ?? "", null, false);
        ok = r.getProperty("ok");
        text = r.getProperty("value");
      } else if (ev.type === "beforeunload") {
        ok = (await Services.prompt.asyncConfirm(
          bc, TAB, title,
          "This page is asking you to confirm that you want to leave. Information you’ve entered may not be saved."
        )).getProperty("ok");
      }
    } catch (e) {
      log("dialog failed", e);
    }
    // onEngineRestart has already set the count back to 0 for a new process.
    if (sameProcess()) h.dialogs = Math.max(0, h.dialogs - 1);
    syncVisibility();
    reply(ok, text);
    if (leaving && !ok && h.leaving === leaving) leaving.stayed();
  }

  // ------------------------------------------------ camera and microphone --
  // A page in an engine tab asked for the camera or microphone, and the
  // engine passed the question on. Firefox answers: from its saved
  // permissions for the site when there are any (the ones its own prompt
  // and Settings > Privacy & Security > Permissions keep), otherwise by
  // asking in a bar on the tab. "Allow" holds for that site until the tab
  // leaves it, changes engine or closes; "Always Allow" saves the answer in
  // Firefox, for Gecko tabs too. "Block" refuses this one request. Nothing
  // is saved from a private window.
  //
  // Other permissions (location, notifications, screen capture) aren't
  // asked about: the engines refuse them.
  const PERMISSION_KINDS = ["camera", "microphone"];

  function originOf(spec) {
    try {
      const url = new URL(spec);
      return /^https?:$/.test(url.protocol) ? url.origin : "";
    } catch (e) {
      return "";
    }
  }

  // true or false when Firefox already has an answer, null when it would ask.
  function savedPermission(principal, kind) {
    const saved = Services.perms.testExactPermissionFromPrincipal(principal, kind);
    if (saved === Services.perms.ALLOW_ACTION) return true;
    if (saved === Services.perms.DENY_ACTION) return false;
    // Settings > Permissions > "Block new requests asking to access your ...".
    if (Services.prefs.getIntPref(`permissions.default.${kind}`, 0) === Services.perms.DENY_ACTION) return false;
    return null;
  }

  async function askPermission(tab, ev) {
    const h = tab?._hybrid;
    const reply = allow => send(ev.engine, { cmd: "permission-reply", req: ev.req, allow: !!allow });
    const kinds = Array.isArray(ev.kinds) ? ev.kinds : [];
    const origin = originOf(ev.origin || "");
    if (!h || !origin || !kinds.length || !kinds.every(k => PERMISSION_KINDS.includes(k))) {
      reply(false);
      return;
    }
    const principal = Services.scriptSecurityManager.createContentPrincipalFromOrigin(origin);
    const known = kinds.map(k => (h.allowed.get(origin)?.has(k) ? true : savedPermission(principal, k)));
    if (known.includes(false) || known.every(v => v === true)) {
      debug("permission", origin, kinds, known.includes(false) ? "refused" : "allowed", "without asking");
      reply(!known.includes(false));
      return;
    }

    const box = gBrowser.getNotificationBox(tab.linkedBrowser);
    const value = `hybrid-permission-${ev.engine}-${ev.req}`;
    const entry = { origin, kinds, answered: false, bar: null };
    // Answers once. |remember| saves "allow" in Firefox's permissions.
    entry.answer = (allow, remember = false) => {
      if (entry.answered) return;
      entry.answered = true;
      h.permissionBars.delete(value);
      if (tab._hybrid !== h) return; // the tab moved on; its request is gone
      if (allow) {
        if (!h.allowed.has(origin)) h.allowed.set(origin, new Set());
        for (const k of kinds) h.allowed.get(origin).add(k);
        if (remember && !isPrivate) {
          for (const k of kinds) Services.perms.addFromPrincipal(principal, k, Services.perms.ALLOW_ACTION);
        }
      }
      debug("permission", origin, kinds, allow ? "allowed" : "refused", remember ? "(saved)" : "");
      reply(allow);
    };
    // Takes the bar down without answering the page (forgetPermissions).
    entry.drop = () => {
      entry.answered = true;
      h.permissionBars.delete(value);
      entry.close();
    };
    entry.close = () => {
      try {
        if (entry.bar?.parentNode) box.removeNotification(entry.bar);
      } catch (e) {}
    };
    h.permissionBars.set(value, entry);

    const what = kinds.length > 1 ? "camera and microphone" : kinds[0];
    const buttons = [{ label: "Allow", accessKey: "A", callback: () => entry.answer(true) }];
    if (!isPrivate) {
      buttons.push({ label: "Always Allow", accessKey: "w", callback: () => entry.answer(true, true) });
    }
    buttons.push({ label: "Block", accessKey: "B", callback: () => entry.answer(false) });
    try {
      entry.bar = await box.appendNotification(
        value,
        {
          label: `${new URL(origin).host} wants to use your ${what} in this ${LABEL[h.engine]} tab.`,
          priority: box.PRIORITY_WARNING_MEDIUM,
          // Closed without choosing: that is a "no".
          eventCallback: why => {
            if (why === "dismissed" || why === "removed") entry.answer(false);
          },
        },
        buttons
      );
    } catch (e) {
      log("could not ask about", what, e);
      entry.answer(false);
      return;
    }
    if (entry.answered) entry.close(); // answered or dropped while the bar was being made
  }

  // The tab left the site (or its engine): what was allowed there, and any
  // bars still waiting, go with it.
  function forgetPermissions(tab) {
    const h = tab._hybrid;
    if (!h) return;
    h.allowed.clear();
    for (const entry of [...h.permissionBars.values()]) entry.drop();
  }

  // ----------------------------------------------------------------- eval --
  // Run a script in a tab's page, whatever its engine, and get its value
  // back (through JSON, so only plain data). The same script gives
  // comparable answers in all three: that is what layout comparison, the
  // scroll position kept across an engine switch and filling a saved login
  // are built on. What comes back is the page's to shape: treat it as such.
  const evalWaiters = new Map();
  let nextEval = 1;
  const MAX_EVAL_JSON = 2 * 1024 * 1024;
  const EVAL_FRAME_SCRIPT = `
    addMessageListener("hybrid:eval", ({ data }) => {
      const reply = (ok, json) =>
        sendAsyncMessage("hybrid:eval-done", { req: data.req, ok: !!ok, json: ok ? String(json) : "" });
      try {
        // Only web pages, and with the page's own rights (never Firefox's).
        if (!/^(https?|file):/.test(content.location.href)) throw new Error("not a web page");
        const sandbox = Cu.Sandbox(content, { sandboxPrototype: content, wantXrays: false });
        Cu.exportFunction(reply, sandbox, { defineAs: "__hybridReply" });
        Cu.evalInSandbox(
          "(async () => { try { __hybridReply(true, JSON.stringify(await (" + data.code +
            ")) ?? 'null'); } catch (e) { __hybridReply(false, ''); } })()",
          sandbox
        );
      } catch (e) {
        reply(false, "");
      }
    });`;
  try {
    window.messageManager.addMessageListener("hybrid:eval-done", m => evalWaiters.get(m.data?.req)?.(m.data));
    window.messageManager.loadFrameScript("data:application/javascript," + encodeURIComponent(EVAL_FRAME_SCRIPT), true);
  } catch (e) {
    log("scripts can't be run in Gecko tabs", e);
  }

  // Resolves to the value, or undefined (no answer in time, an error in the
  // script, a page that isn't a web page).
  // |gesture| (Chromium only): as if the user had just acted in the page.
  function evalIn(tab, code, timeoutMs = 3000, gesture = false) {
    return new Promise(resolve => {
      const req = nextEval++;
      const finish = value => {
        window.clearTimeout(timer);
        evalWaiters.delete(req);
        resolve(value);
      };
      const timer = window.setTimeout(() => finish(undefined), timeoutMs);
      evalWaiters.set(req, r => {
        let value;
        if (r?.ok && typeof r.json === "string" && r.json.length <= MAX_EVAL_JSON) {
          try {
            value = JSON.parse(r.json);
          } catch (e) {}
        }
        finish(value);
      });
      try {
        const h = tab._hybrid;
        if (h) send(h.engine, { cmd: "eval", id: h.id, req, code, gesture });
        else tab.linkedBrowser.messageManager.sendAsyncMessage("hybrid:eval", { req, code });
      } catch (e) {
        finish(undefined);
      }
    });
  }

  // ---- the scroll position, kept across an engine switch the user asked
  // for: how far down the page they were, as a share of what can scroll.
  const SCROLL_GET = `(() => {
    const max = (document.scrollingElement || document.documentElement).scrollHeight - window.innerHeight;
    return max > 0 ? window.scrollY / max : 0;
  })()`;
  const scrollSet = share => `(() => {
    const max = (document.scrollingElement || document.documentElement).scrollHeight - window.innerHeight;
    window.scrollTo(window.scrollX, Math.round(Math.max(0, max) * ${Number(share)}));
    return true;
  })()`;
  async function rememberScroll(tab) {
    tab._hybridScroll = null;
    if (!isWeb(addressOf(tab))) return;
    const share = await evalIn(tab, SCROLL_GET, 400);
    if (typeof share === "number" && share > 0.001 && share <= 1) tab._hybridScroll = { share, at: Date.now() };
  }
  // Called when a page has finished loading in the tab.
  function restoreScroll(tab) {
    const saved = tab._hybridScroll;
    if (!saved) return;
    tab._hybridScroll = null;
    if (Date.now() - saved.at > 20000) return; // that switch is long over
    window.setTimeout(() => {
      if (!tab.closing && tab.linkedBrowser) evalIn(tab, scrollSet(saved.share), 2000);
    }, 250);
  }

  // ---- sites the user keeps opening with Chromium by hand: after the
  // second time, offer the rule. (Counts are kept per site, in a pref, and
  // never for private windows.)
  const SWITCH_PREF = "hybrid.switchCounts";
  function switchCounts() {
    try {
      const c = JSON.parse(Services.prefs.getStringPref(SWITCH_PREF, "{}"));
      return c && typeof c === "object" ? c : {};
    } catch (e) {
      return {};
    }
  }
  function setSwitchCount(site, n) {
    const counts = switchCounts();
    delete counts[site];
    counts[site] = n; // newest last
    const sites = Object.keys(counts);
    if (sites.length > 50) delete counts[sites[0]];
    Services.prefs.setStringPref(SWITCH_PREF, JSON.stringify(counts));
  }
  function noteManualSwitch(tab, engine, url) {
    if (isPrivate || engine !== "blink") return;
    const site = siteOf(url || tab.linkedBrowser.currentURI?.spec || "");
    if (!site || ruleFor(site)) return;
    const before = switchCounts()[site];
    if (before === -1) return; // "don't ask for this site"
    const n = (Number.isInteger(before) ? before : 0) + 1;
    setSwitchCount(site, n);
    if (n >= 2) window.setTimeout(() => offerRule(tab, site, engine), 1500);
  }
  async function offerRule(tab, site, engine) {
    if (tab.closing || !tab.linkedBrowser || ruleFor(site)) return;
    const box = gBrowser.getNotificationBox(tab.linkedBrowser);
    if (box.getNotificationWithValue("hybrid-learn")) return;
    try {
      const bar = await box.appendNotification(
        "hybrid-learn",
        {
          label: `You’ve opened ${site} with the ${MENU_LABEL[engine]} more than once. Always open it that way?`,
          priority: box.PRIORITY_INFO_MEDIUM,
        },
        [
          {
            label: "Always",
            accessKey: "A",
            callback: () => {
              setRule(site, engine);
              if (tab._hybrid?.engine === engine) tab._hybrid.ruleSite = site;
            },
          },
          { label: "Don’t Ask for This Site", accessKey: "D", callback: () => setSwitchCount(site, -1) },
        ]
      );
      if (bar) bar.timeout = Date.now() + 60000; // outlives the placeholder's address changes
    } catch (e) {
      log("could not offer a site rule", e);
    }
  }

  // ---------------------------------------------------------- find in page --
  // Firefox's find bar would search the blank placeholder. An engine tab
  // gets a small bar of its own under the page; the engine does the finding
  // and says how many matches there are.
  function openFind(tab) {
    const h = tab?._hybrid;
    if (!h) return false;
    let f = tab._hybridFind;
    if (!f) {
      const html = (name, text, style) => {
        const node = document.createElementNS(HTML_NS, name);
        if (text) node.textContent = text;
        if (style) node.setAttribute("style", style);
        return node;
      };
      const bar = document.createXULElement("hbox");
      bar.className = "hybrid-findbar";
      bar.setAttribute("align", "center");
      bar.setAttribute("style", "padding: 4px 8px; gap: 6px; border-top: 1px solid ThreeDShadow; font: message-box;");
      const input = html("input", "", "width: 18em;");
      input.setAttribute("placeholder", `Find in page (${LABEL[h.engine]})`);
      const label = html("span", "", "min-width: 7em; opacity: 0.8;");
      const button = (text, title, action) => {
        const b = html("button", text);
        b.setAttribute("title", title);
        b.addEventListener("click", action);
        return b;
      };
      f = { bar, input, label, text: "" };
      input.addEventListener("input", () => findIn(tab, false, true));
      input.addEventListener("keydown", e => {
        if (e.key === "Enter") findIn(tab, true, !e.shiftKey);
        else if (e.key === "Escape") closeFind(tab, true);
        else return;
        e.preventDefault();
        e.stopPropagation();
      });
      bar.append(
        input,
        button("‹", "Previous match (Shift+Enter)", () => findIn(tab, true, false)),
        button("›", "Next match (Enter)", () => findIn(tab, true, true)),
        label,
        button("✕", "Close (Esc)", () => closeFind(tab, true))
      );
      gBrowser.getBrowserContainer(tab.linkedBrowser).append(bar);
      tab._hybridFind = f;
    }
    // The keyboard is with the engine's view: take it back for the field.
    send(h.engine, { cmd: "unfocus", win: winId });
    window.setTimeout(() => {
      f.input.focus();
      f.input.select();
    }, 0);
    return true;
  }
  function findIn(tab, next, forward) {
    const h = tab._hybrid;
    const f = tab._hybridFind;
    if (!h || !f) return;
    const text = f.input.value;
    if (!text) f.label.textContent = "";
    send(h.engine, { cmd: "find", id: h.id, text, forward, next: next && text === f.text, matchCase: false });
    f.text = text;
  }
  function onFindResult(tab, ev) {
    const f = tab._hybridFind;
    if (!f || !f.text || ev.final === false) return;
    const n = Number.isInteger(ev.count) && ev.count > 0 ? ev.count : 0;
    f.count = n;
    f.label.textContent = !n ? "No matches" : ev.active > 0 ? `${ev.active} of ${n}` : `${n} match${n === 1 ? "" : "es"}`;
  }
  function closeFind(tab, refocus = false) {
    const f = tab?._hybridFind;
    if (!f) return;
    f.bar.remove();
    delete tab._hybridFind;
    const h = tab._hybrid;
    if (!h) return;
    send(h.engine, { cmd: "find-stop", id: h.id });
    if (refocus && tab.selected) send(h.engine, { cmd: "focus", id: h.id });
  }

  // -------------------------------------------------------------- printing --
  // The engine writes the page out as a PDF; Firefox opens that in a tab
  // and prints it, with its own dialog and printers. The file is temporary
  // and goes when that tab closes.
  const printJobs = new Set();
  function printEngineTab(tab) {
    const h = tab?._hybrid;
    if (!h) return false;
    const path = PathUtils.join(
      PathUtils.tempDir,
      `hybridfox-print-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.pdf`
    );
    printJobs.add(path);
    send(h.engine, { cmd: "print", id: h.id, path });
    return true;
  }
  async function onPrinted(tab, ev) {
    if (typeof ev.path !== "string" || !printJobs.delete(ev.path)) return; // not one we asked for
    if (!ev.ok) {
      log("the engine couldn't write the page as a PDF", ev.path);
      try {
        const box = gBrowser.getNotificationBox(tab?.linkedBrowser || gBrowser.selectedBrowser);
        const bar = await box.appendNotification(
          "hybrid-print-failed",
          { label: "This page couldn’t be prepared for printing.", priority: box.PRIORITY_WARNING_MEDIUM },
          []
        );
        if (bar) bar.timeout = Date.now() + 15000;
      } catch (e) {}
      return;
    }
    const uri = PathUtils.toFileURI(ev.path);
    const pdfTab = gBrowser.addTrustedTab(uri, { inBackground: false, relatedToCurrent: true });
    pdfTab._hybridPrintFile = ev.path;
    // Once Firefox has the PDF open, its print dialog.
    for (let i = 0; i < 50; i++) {
      await new Promise(r => window.setTimeout(r, 200));
      if (pdfTab.closing || !pdfTab.linkedBrowser) return;
      const b = pdfTab.linkedBrowser;
      if (!b.webProgress?.isLoadingDocument && b.currentURI?.spec === uri) break;
    }
    await new Promise(r => window.setTimeout(r, 600));
    try {
      if (!pdfTab.closing && pdfTab.selected) window.PrintUtils.startPrintWindow(pdfTab.linkedBrowser.browsingContext, {});
    } catch (e) {
      log("could not open the print dialog; print the PDF tab with Ctrl+P", e);
    }
  }

  // ---------------------------------------------------------- HTTP sign-in --
  // A site (or a proxy) asking for a name and password in an engine tab:
  // asked with Firefox's own prompt on the tab. What the site says about
  // itself is the site's; it is shown as text, and cut short.
  async function askAuth(tab, ev) {
    const h = tab?._hybrid;
    const generation = HybridHost.generationOf(ev.engine);
    const sameProcess = () => HybridHost.generationOf(ev.engine) === generation;
    const reply = (ok, user = "", password = "") => {
      if (sameProcess()) send(ev.engine, { cmd: "auth-reply", req: ev.req, ok: !!ok, user, password });
    };
    if (!h) {
      reply(false);
      return;
    }
    if (!tab.selected) gBrowser.selectedTab = tab;
    h.dialogs++;
    syncVisibility();
    const host = String(ev.host || "").slice(0, 200) + (ev.port ? `:${ev.port}` : "");
    const realm = String(ev.realm || "").slice(0, 150);
    const text =
      (ev.proxy ? `The proxy ${host} is asking for a user name and password.` : `${host} is asking for your user name and password.`) +
      (realm ? ` The site says: “${realm}”` : "");
    let ok = false;
    let user = "";
    let password = "";
    try {
      const r = await Services.prompt.asyncPromptUsernameAndPassword(
        tab.linkedBrowser.browsingContext, Ci.nsIPrompt.MODAL_TYPE_TAB, "Sign in", text, "", "", null, false
      );
      const get = (...names) => {
        for (const n of names) {
          try {
            const v = r.getProperty(n);
            if (v !== undefined && v !== null) return v;
          } catch (e) {}
        }
        return "";
      };
      ok = !!get("ok");
      user = String(get("user", "username"));
      password = String(get("pass", "password"));
    } catch (e) {
      log("sign-in prompt failed", e);
    }
    if (sameProcess()) h.dialogs = Math.max(0, h.dialogs - 1);
    syncVisibility();
    reply(ok, user, password);
  }

  // ------------------------------------------------- identifying as Chrome --
  // Many sites that refuse Firefox only look at what the browser calls
  // itself. For those, Gecko can call itself Chrome on that site: the page
  // stays in Firefox's engine, with everything Firefox has (extensions,
  // containers, saved logins), which a switch to Chromium gives up. Sites
  // are kept in a pref; never recorded from private windows, where the
  // choice lasts for the tab.
  const UA_PREF = "hybrid.chromeUASites";
  function uaSites() {
    try {
      const list = JSON.parse(Services.prefs.getStringPref(UA_PREF, "[]"));
      return new Set(Array.isArray(list) ? list.filter(x => typeof x === "string" && x) : []);
    } catch (e) {
      return new Set();
    }
  }
  function setUASite(site, on) {
    if (!site || isPrivate) return;
    const sites = uaSites();
    if (on) sites.add(site);
    else sites.delete(site);
    Services.prefs.setStringPref(UA_PREF, JSON.stringify([...sites].sort()));
  }
  function chromeUA() {
    // The Chromium this install has, if it has said; else a recent one.
    const major = /chromium-(\d+)/.exec(HybridHost.versionOf("blink"))?.[1] || /^(\d+)\./.exec(HybridHost.status().pins.cef)?.[1] || "140";
    return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  }
  function asChrome(tab, site) {
    return !!site && (tab._hybridUASite === site || uaSites().has(site));
  }
  function isAsChrome(tab) {
    try {
      return !tab._hybrid && !!tab.linkedBrowser.browsingContext?.customUserAgent;
    } catch (e) {
      return false;
    }
  }
  function plainLoad(browser, spec) {
    const opts = { triggeringPrincipal: systemPrincipal };
    if (browser.fixupAndLoadURIString) browser.fixupAndLoadURIString(spec, opts);
    else browser.loadURI(Services.io.newURI(spec), opts);
  }
  function identifyAsChrome(tab, site, on) {
    if (!site || tab._hybrid) return;
    if (isPrivate) tab._hybridUASite = on ? site : null;
    else setUASite(site, on);
    if (!on && tab._hybridUASite === site) tab._hybridUASite = null;
    log(on ? "identifying as Chrome on" : "no longer identifying as Chrome on", site);
    const spec = tab.linkedBrowser.currentURI?.spec || "";
    if (isWeb(spec) && siteOf(spec) === site) plainLoad(tab.linkedBrowser, spec);
  }

  // ---- "this page needs something only Chromium has"
  // An error nobody caught that names one of these is a page trying to use
  // it. Firefox's engine doesn't have them and calling itself Chrome won't
  // add them, so the offer is Chromium's engine.
  const CHROMIUM_ONLY =
    /\b(navigator\.(usb|serial|hid|bluetooth)|show(Open|Save)FilePicker|showDirectoryPicker|EyeDropper|documentPictureInPicture|queryLocalFonts)\b/;
  const MISSING = /\b(undefined|not a function|not defined|null)\b/;
  function maybeSuggestForError(tab, text) {
    if (tab._hybrid || typeof text !== "string" || !MISSING.test(text)) return;
    const m = CHROMIUM_ONLY.exec(text);
    if (m) suggestEngine(tab.linkedBrowser, m[0], "feature");
  }

  // ------------------------------------------------------------ downloads --
  // A download in an engine tab is the engine's to fetch: it has the page's
  // cookies and, for a form's answer, the request. It saves into the folder
  // Firefox downloads to (HybridHost tells it which). Here it is shown: a
  // bar on the tab while it runs and when it ends, and an entry among
  // Firefox's own downloads once the file is there. Names and addresses
  // come from a site and are only ever shown as text.
  const DOWNLOAD_STATES = new Set(["started", "done", "failed", "canceled"]);
  const DOWNLOAD_BAR_SECONDS = 15;
  const downloads = new Map(); // "engine:number" -> entry, while it runs
  const downloadLog = []; // the last few events, for tests

  function clearDownloadBar(entry) {
    try {
      if (entry.bar?.parentNode) entry.box.removeNotification(entry.bar);
    } catch (e) {}
    entry.bar = null;
  }

  // One bar per download: a new one replaces the last. |seconds|: how long
  // it stays (0: until the download ends).
  async function showDownloadBar(entry, label, priority, buttons, seconds) {
    clearDownloadBar(entry);
    const state = entry.state;
    try {
      const bar = await entry.box.appendNotification(
        `${entry.value}-${state}`,
        { label, priority: entry.box[priority] },
        buttons
      );
      if (entry.state !== state) {
        // The download moved on while the bar was being made.
        if (bar?.parentNode) entry.box.removeNotification(bar);
        return;
      }
      entry.bar = bar;
      // Firefox takes bars down when the tab's address changes, which the
      // placeholder's does behind an engine page; these stay their time.
      const ms = (seconds || 24 * 3600) * 1000;
      bar.timeout = Date.now() + ms;
      if (seconds) window.setTimeout(() => entry.bar === bar && clearDownloadBar(entry), ms);
    } catch (e) {
      log("could not show the download bar", e);
    }
  }

  // The finished file, among Firefox's downloads (the toolbar panel, the
  // Library): made as Firefox makes the entries it loads from a session.
  async function listDownload(entry) {
    try {
      const { Downloads } = ChromeUtils.importESModule("resource://gre/modules/Downloads.sys.mjs");
      const list = await Downloads.getList(isPrivate ? Downloads.PRIVATE : Downloads.PUBLIC);
      const from = [entry.url, entry.page].find(u => /^https?:/i.test(u)) || "about:blank";
      const properties = {
        source: { url: from, isPrivate },
        target: { path: entry.path },
        startTime: new Date(entry.started),
        succeeded: true,
      };
      if (entry.mime) properties.contentType = entry.mime;
      const download = await Downloads.createDownload(properties);
      await download.refresh(); // the file's size, and that it exists
      await list.add(download);
      entry.listed = true;
    } catch (e) {
      log("could not list the download among Firefox’s", e);
    }
  }

  function revealFile(path) {
    try {
      const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
      file.initWithPath(path);
      file.reveal();
    } catch (e) {
      log("could not show the downloaded file", e);
    }
  }

  function onDownload(tab, ev) {
    if (!DOWNLOAD_STATES.has(ev.state) || !Number.isInteger(ev.dl)) return;
    const text = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
    const key = `${ev.engine}:${ev.dl}`;
    let entry = downloads.get(key);
    if (!entry) {
      if (ev.state !== "started") return;
      entry = {
        value: `hybrid-download-${ev.engine}-${ev.dl}`,
        // On the tab that started it, or the one being looked at.
        box: gBrowser.getNotificationBox(tab?.linkedBrowser || gBrowser.selectedBrowser),
        started: Date.now(),
        page: tab?._hybrid?.url || "",
        bar: null,
      };
      downloads.set(key, entry);
    }
    entry.state = ev.state;
    entry.name = text(ev.name, 200) || entry.name || "file";
    entry.path = text(ev.path, 4096) || entry.path || "";
    entry.url = text(ev.url, 2000) || entry.url || "";
    entry.mime = text(ev.mime, 100) || entry.mime || "";
    downloadLog.push({ engine: ev.engine, dl: ev.dl, state: ev.state, name: entry.name, path: entry.path, url: entry.url });
    if (downloadLog.length > 50) downloadLog.shift();
    debug("download", ev.state, entry.name, entry.path);

    if (ev.state === "started") {
      showDownloadBar(entry, `Downloading ${entry.name} in this ${LABEL[ev.engine]} tab…`, "PRIORITY_INFO_MEDIUM", [
        { label: "Cancel", accessKey: "C", callback: () => send(ev.engine, { cmd: "download-cancel", dl: ev.dl }) },
      ], 0);
      return;
    }
    downloads.delete(key);
    if (ev.state === "done") {
      listDownload(entry);
      showDownloadBar(entry, `Downloaded ${entry.name}.`, "PRIORITY_INFO_MEDIUM", [
        { label: "Show in Folder", accessKey: "S", callback: () => revealFile(entry.path) },
      ], DOWNLOAD_BAR_SECONDS);
    } else if (ev.state === "failed") {
      showDownloadBar(entry, `${entry.name} couldn’t be downloaded.`, "PRIORITY_WARNING_MEDIUM", [], DOWNLOAD_BAR_SECONDS);
    } else {
      clearDownloadBar(entry);
    }
  }

  // ------------------------------------------------------------- DevTools --
  // Firefox's tools would inspect the blank placeholder. An engine page is
  // inspected with its engine's own, in a window the engine opens.
  const DEVTOOLS_LABEL = { blink: "Open Chromium DevTools", webkit: "Open WebKit Inspector" };
  function openDevTools(tab) {
    const h = tab?._hybrid;
    if (h) send(h.engine, { cmd: "devtools", id: h.id });
    return !!h;
  }

  // -------------------------------------------------------- page problems --
  // What went wrong on each tab's page: errors nobody caught (kind "error")
  // and requests that failed or came back with an error status (kind
  // "request"). Engine tabs get them from their host ("problem" events);
  // Gecko tabs from Firefox's console and its record of finished requests,
  // so a compared page has a column for every engine. Requests Firefox's
  // protections blocked aren't problems. The list belongs to the page: it
  // empties when the tab starts loading another.
  //
  // Everything in an entry comes from the page. It is only ever shown as
  // text (textContent, labels), never parsed as markup.
  const MAX_PROBLEMS = 200;
  const HTML_NS = "http://www.w3.org/1999/xhtml";

  function problemsOf(tab) {
    return (tab._hybrid ? tab._hybrid.problems : tab._problems) || [];
  }

  function problemsSuffix(list) {
    const n = list?.length || 0;
    return n ? ` · ${n} problem${n === 1 ? "" : "s"}` : "";
  }

  function addProblem(tab, p) {
    const list = tab._hybrid ? tab._hybrid.problems : (tab._problems = tab._problems || []);
    if (list.length >= MAX_PROBLEMS) return;
    const text = v => (typeof v === "string" ? v.slice(0, 1000) : "");
    const entry = {
      kind: p.kind === "request" ? "request" : "error",
      text: text(p.text),
      source: text(p.source),
      line: Number.isInteger(p.line) ? p.line : 0,
      url: text(p.url),
      status: Number.isInteger(p.status) ? p.status : 0,
    };
    // One entry per failed address: an engine may ask twice (a retry, a
    // second look for the cache) or report one failure by two routes.
    if (entry.kind === "request" && list.some(q => q.kind === "request" && q.url === entry.url)) return;
    list.push(entry);
    if (tab.selected) updateProblemCount();
  }

  // A noisy page reports problems by the hundred. The count on the engine
  // button is refreshed at once for the first, then at most every 250 ms.
  let problemCountTimer = null;
  let problemCountDirty = false;
  function updateProblemCount() {
    if (problemCountTimer) {
      problemCountDirty = true;
      return;
    }
    updateChrome();
    problemCountTimer = window.setTimeout(() => {
      problemCountTimer = null;
      if (problemCountDirty) {
        problemCountDirty = false;
        updateProblemCount();
      }
    }, 250);
  }

  // A Gecko tab of this window, from a browsing context anywhere in its page.
  function geckoTabOf(browsingContext) {
    try {
      const browser = browsingContext?.top?.embedderElement;
      const tab = browser && gBrowser.getTabForBrowser(browser);
      return tab && !tab._hybrid ? tab : null;
    } catch (e) {
      return null;
    }
  }

  // A Gecko page's errors are only visible in the process running the
  // page, so a small frame script there listens for them (uncaught errors
  // through the console service, console.error through its notification)
  // and sends them here. It runs in every tab of this window; each copy
  // reports only its own tab's page.
  const problemFrameScript = function () {
    /* eslint-env mozilla/frame-script */
    const mine = id => {
      try {
        return WindowGlobalChild.getByInnerWindowId(id)?.browsingContext?.top === docShell.browsingContext;
      } catch (e) {
        return false;
      }
    };
    const report = p => {
      try {
        sendAsyncMessage("hybrid:problem", p);
      } catch (e) {}
    };
    const errors = {
      observe(msg) {
        try {
          if (!(msg instanceof Ci.nsIScriptError) || !msg.innerWindowID || !mine(msg.innerWindowID)) return;
          if (msg.flags & (Ci.nsIScriptError.warningFlag | Ci.nsIScriptError.infoFlag)) return;
          report({
            kind: "error",
            text: String(msg.errorMessage),
            source: String(msg.sourceName || ""),
            line: msg.lineNumber | 0,
          });
        } catch (e) {}
      },
    };
    // console.error calls. Firefox hands these to listeners on its console
    // storage (the "console-api-log-event" notification is no longer sent).
    const calls = {
      observe(subject) {
        try {
          const m = subject?.wrappedJSObject || subject;
          if (!m || m.level !== "error" || !mine(Number(m.innerID))) return;
          const words = Array.prototype.map.call(m.arguments || [], a => {
            try {
              return String(a);
            } catch (e) {
              return "?";
            }
          });
          report({ kind: "error", text: words.join(" "), source: String(m.filename || ""), line: m.lineNumber | 0 });
        } catch (e) {}
      },
    };
    Services.console.registerListener(errors);
    const onCall = message => calls.observe(message);
    let storage = null;
    try {
      storage = Cc["@mozilla.org/consoleAPI-storage;1"].getService(Ci.nsIConsoleAPIStorage);
      storage.addLogEventListener(onCall, Cc["@mozilla.org/systemprincipal;1"].createInstance(Ci.nsIPrincipal));
    } catch (e) {
      storage = null;
      Services.obs.addObserver(calls, "console-api-log-event"); // older Firefox
    }
    addEventListener("unload", () => {
      try {
        Services.console.unregisterListener(errors);
        if (storage) storage.removeLogEventListener(onCall);
        else Services.obs.removeObserver(calls, "console-api-log-event");
      } catch (e) {}
    });
  };
  const problemFrameScriptURL =
    "data:application/javascript;charset=utf-8," + encodeURIComponent(`(${problemFrameScript})();`);
  const onProblemMessage = msg => {
    const tab = gBrowser.getTabForBrowser(msg.target);
    if (tab && !tab._hybrid && msg.data?.kind === "error") {
      addProblem(tab, msg.data);
      maybeSuggestForError(tab, msg.data.text);
    }
  };
  try {
    window.messageManager.addMessageListener("hybrid:problem", onProblemMessage);
    window.messageManager.loadFrameScript(problemFrameScriptURL, true); // true: tabs opened later too
  } catch (e) {
    log("page errors in Gecko tabs won't be listed", e);
  }

  const requestObserver = {
    observe(subject) {
      try {
        const channel = subject.QueryInterface(Ci.nsIHttpChannel);
        // Blocked by tracking protection, an extension or the page's own
        // policy: counted elsewhere, or not a failure.
        if (channel.loadInfo.requestBlockingReason) return;
        const tab = geckoTabOf(channel.loadInfo.browsingContext);
        if (!tab) return;
        let http = 0;
        try {
          http = channel.responseStatus;
        } catch (e) {} // no response at all
        if (http >= 400) {
          addProblem(tab, { kind: "request", text: `HTTP ${http}`, url: channel.URI.spec, status: http });
        } else if (!Components.isSuccessCode(channel.status) && channel.status !== Cr.NS_BINDING_ABORTED) {
          addProblem(tab, {
            kind: "request",
            text: "network error 0x" + (channel.status >>> 0).toString(16),
            url: channel.URI.spec,
          });
        }
      } catch (e) {}
    },
  };
  Services.obs.addObserver(requestObserver, "http-on-stop-request");

  window.addEventListener("unload", () => {
    try {
      Services.obs.removeObserver(requestObserver, "http-on-stop-request");
      window.messageManager.removeMessageListener("hybrid:problem", onProblemMessage);
      window.messageManager.removeDelayedFrameScript(problemFrameScriptURL);
    } catch (e) {}
  });

  // The panel: the tab's problems, or every member's when it is compared.
  let problemsPanel = null;

  function fillProblems(tab) {
    if (!problemsPanel) {
      problemsPanel = document.createXULElement("panel");
      problemsPanel.id = "hybrid-problems-panel";
      problemsPanel.setAttribute("type", "arrow");
      (document.getElementById("mainPopupSet") || document.documentElement).append(problemsPanel);
    }
    const el = (name, text, style) => {
      const node = document.createElementNS(HTML_NS, name);
      if (text !== undefined) node.textContent = text;
      if (style) node.setAttribute("style", style);
      return node;
    };
    const box = el("div", undefined, "width: 560px; max-height: 420px; overflow: auto; padding: 10px; font: message-box;");
    const group = groupOf(tab);
    const order = t => ENGINE_ORDER.indexOf(t._hybrid?.engine || "gecko");
    const tabs = group ? [...group.tabs].sort((a, b) => order(a) - order(b)) : [tab];
    for (const t of tabs) {
      const engine = t._hybrid?.engine || "gecko";
      const list = problemsOf(t);
      const errors = list.filter(p => p.kind === "error").length;
      const requests = list.length - errors;
      const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
      const section = el("div", undefined, "margin-bottom: 10px;");
      section.setAttribute("engine", engine);
      section.append(
        el(
          "div",
          `${LABEL[engine]}: ` + (list.length ? `${count(errors, "error")}, ${count(requests, "failed request")}` : "no problems"),
          "font-weight: bold; margin-bottom: 4px;"
        )
      );
      for (const p of list.slice(0, 50)) {
        const where = p.kind === "request" ? p.url : p.source ? `${p.source}${p.line ? ":" + p.line : ""}` : "";
        const entry = el("div", undefined, "margin: 0 0 4px 8px; overflow-wrap: anywhere;");
        entry.className = "hybrid-problem";
        entry.append(el("div", p.text, "font-family: monospace;"));
        if (where) entry.append(el("div", where, "opacity: 0.7; font-size: 90%;"));
        section.append(entry);
      }
      if (list.length > 50) section.append(el("div", `and ${list.length - 50} more`, "margin-left: 8px; opacity: 0.7;"));
      box.append(section);
    }
    problemsPanel.replaceChildren(box);
    return problemsPanel;
  }

  function showProblems(tab) {
    fillProblems(tab).openPopup(engineButton, "bottomright topright", 0, 0, false, false);
  }

  // --------------------------------------------------------- saved logins --
  // Firefox's password manager fills Gecko pages; it can't reach an engine's.
  // Here a login Firefox has saved for exactly the page's origin is filled
  // in when the user asks for it (the engine button's menu), into the page
  // itself, never a frame. The script checks the origin again where it
  // runs: the page may have moved on since the menu was opened.
  function loginOrigin(tab) {
    const origin = originOf(tab?._hybrid?.url || "");
    return /^https?:\/\//.test(origin) ? origin : "";
  }
  async function savedLogins(tab) {
    const origin = loginOrigin(tab);
    if (!origin) return [];
    try {
      return (await Services.logins.searchLoginsAsync({ origin })).filter(l => l.origin === origin);
    } catch (e) {
      debug("saved logins not available", e);
      return [];
    }
  }
  const fillScript = (origin, username, password) => `(() => {
    if (window.top !== window || window.location.origin !== ${JSON.stringify(origin)}) return { filled: 0, why: "another page" };
    const usable = el => !el.disabled && !el.readOnly && el.getClientRects().length > 0;
    const set = (el, value) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    };
    const texts = root => [...root.querySelectorAll("input")].filter(
      el => usable(el) && /^(text|email|tel|)$/.test((el.getAttribute("type") || "").toLowerCase()));
    const pass = [...document.querySelectorAll("input[type=password]")].find(usable);
    let user = null;
    if (pass) {
      // The field before the password, in the same form.
      const before = texts(pass.form || document).filter(
        el => el.compareDocumentPosition(pass) & Node.DOCUMENT_POSITION_FOLLOWING);
      user = before[before.length - 1] || null;
    } else {
      // A sign-in that asks for the name first.
      const all = texts(document);
      user = all.find(el => /user|email|login/i.test((el.autocomplete || "") + el.name + el.id)) || (all.length === 1 ? all[0] : null);
    }
    const name = ${JSON.stringify(username)};
    if (user && name) set(user, name);
    if (pass) set(pass, ${JSON.stringify(password)});
    return { filled: (user && name ? 1 : 0) + (pass ? 1 : 0), password: !!pass };
  })()`;
  async function fillLogin(tab, login) {
    const origin = loginOrigin(tab);
    if (!origin || !login || login.origin !== origin) return { filled: 0, why: "no login for this page" };
    const result = await evalIn(tab, fillScript(origin, login.username || "", login.password || ""), 3000);
    return result && typeof result === "object" ? result : { filled: 0, why: "no answer from the page" };
  }

  // -------------------------------------------------------- layout, compared --
  // For a compared page: the same script measures every element's box in
  // each engine, and the boxes are set side by side. An element is named by
  // a selector that finds it again (so it can be pointed out in each tab).
  // Sizes are compared, since a box that grows pushes everything after it
  // down the page: that would list the whole page as different.
  const MEASURE = `(() => {
    const out = [];
    const name = el => {
      const parts = [];
      for (let e = el; e && e.nodeType === 1 && e !== document.documentElement; e = e.parentElement) {
        if (e.id && /^[A-Za-z][\\w-]*$/.test(e.id) && document.querySelectorAll("#" + e.id).length === 1) {
          parts.unshift("#" + e.id);
          break;
        }
        let n = 1;
        for (let p = e.previousElementSibling; p; p = p.previousElementSibling) if (p.localName === e.localName) n++;
        parts.unshift(e.localName + ":nth-of-type(" + n + ")");
      }
      return parts.join(" > ") || "html";
    };
    const skip = /^(script|style|link|meta|noscript|template|br|wbr|option|source|track|head|title)$/;
    const sx = window.scrollX, sy = window.scrollY;
    const all = document.body ? document.body.querySelectorAll("*") : [];
    let skipped = 0;
    for (const el of all) {
      if (skip.test(el.localName)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      if (out.length >= 1500) { skipped++; continue; }
      out.push([name(el), Math.round(r.left + sx), Math.round(r.top + sy), Math.round(r.width), Math.round(r.height)]);
    }
    return {
      url: location.href,
      width: document.documentElement.clientWidth,
      height: document.documentElement.scrollHeight,
      items: out,
      skipped,
    };
  })()`;
  const LAYOUT_TOLERANCE = 3; // CSS pixels
  const LAYOUT_LIST = 40;

  function engineOf(tab) {
    return tab._hybrid?.engine || "gecko";
  }
  function membersOf(tab) {
    const group = groupOf(tab);
    const order = t => ENGINE_ORDER.indexOf(engineOf(t));
    return group ? [...group.tabs].sort((a, b) => order(a) - order(b)) : [tab];
  }

  async function layoutDiff(tab) {
    const members = membersOf(tab);
    const measured = await Promise.all(members.map(t => evalIn(t, MEASURE, 8000)));
    const engines = {};
    const boxes = {}; // engine -> Map(selector -> [x, y, w, h])
    members.forEach((t, i) => {
      const m = measured[i];
      const ok = m && Array.isArray(m.items);
      const engine = engineOf(t);
      engines[engine] = ok
        ? { url: String(m.url || "").slice(0, 2000), width: m.width | 0, height: m.height | 0, elements: m.items.length, skipped: m.skipped | 0 }
        : { failed: true };
      if (!ok) return;
      boxes[engine] = new Map();
      for (const it of m.items) {
        if (Array.isArray(it) && typeof it[0] === "string" && it.length === 5 && it.slice(1).every(Number.isFinite)) {
          boxes[engine].set(it[0].slice(0, 500), it.slice(1));
        }
      }
    });
    const names = Object.keys(boxes);
    const result = { engines, sizes: [], missing: [], moved: 0, compared: names };
    if (names.length < 2) return result;
    const all = new Set();
    for (const e of names) for (const k of boxes[e].keys()) all.add(k);
    for (const selector of all) {
      const per = Object.fromEntries(names.map(e => [e, boxes[e].get(selector) || null]));
      const have = names.filter(e => per[e]);
      if (have.length < names.length) {
        result.missing.push({ selector, boxes: per });
        continue;
      }
      const span = i => Math.max(...have.map(e => per[e][i])) - Math.min(...have.map(e => per[e][i]));
      // Widths: engines' scrollbars take different amounts of the window,
      // so an element as wide as its page is a few pixels wider in one
      // engine than another. That isn't the page being laid out
      // differently: a width counts as the same if it is the same number,
      // or the same distance from the page's own width.
      const gaps = have.map(e => per[e][2] - engines[e].width);
      const width = Math.min(span(2), Math.max(...gaps) - Math.min(...gaps));
      const size = Math.max(width, span(3));
      if (size > LAYOUT_TOLERANCE) result.sizes.push({ selector, boxes: per, by: size });
      else if (Math.max(span(0), span(1)) > LAYOUT_TOLERANCE) result.moved++;
    }
    result.sizes.sort((a, b) => b.by - a.by);
    result.sizeCount = result.sizes.length;
    result.missingCount = result.missing.length;
    result.sizes = result.sizes.slice(0, LAYOUT_LIST);
    result.missing = result.missing.slice(0, LAYOUT_LIST);
    return result;
  }

  // Scroll to an element in every compared tab and outline it for a moment.
  function pointOut(tab, selector) {
    const code = `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.scrollIntoView({ block: "center" });
      const was = el.style.outline;
      el.style.outline = "3px solid #e0218a";
      setTimeout(() => { el.style.outline = was; }, 3000);
      return true;
    })()`;
    return Promise.all(membersOf(tab).map(t => evalIn(t, code, 3000)));
  }

  let layoutPanel = null;
  const boxText = b => (b ? `${b[2]}×${b[3]} at ${b[0]},${b[1]}` : "not there");
  function fillLayout(tab, diff) {
    if (!layoutPanel) {
      layoutPanel = document.createXULElement("panel");
      layoutPanel.id = "hybrid-layout-panel";
      layoutPanel.setAttribute("type", "arrow");
      (document.getElementById("mainPopupSet") || document.documentElement).append(layoutPanel);
    }
    const el = (name, text, style) => {
      const node = document.createElementNS(HTML_NS, name);
      if (text !== undefined) node.textContent = text;
      if (style) node.setAttribute("style", style);
      return node;
    };
    const box = el("div", undefined, "width: 620px; max-height: 460px; overflow: auto; padding: 10px; font: message-box;");
    const head = el("div", undefined, "margin-bottom: 8px;");
    for (const [engine, info] of Object.entries(diff.engines)) {
      head.append(el("div", info.failed
        ? `${LABEL[engine]}: couldn’t be measured`
        : `${LABEL[engine]}: ${info.elements} elements, page ${info.width}×${info.height}` +
          (info.skipped ? ` (${info.skipped} more not measured)` : "")));
    }
    box.append(head);
    const section = (title, list, total) => {
      const s = el("div", undefined, "margin-bottom: 10px;");
      s.append(el("div", title, "font-weight: bold; margin-bottom: 4px;"));
      for (const d of list) {
        const row = el("div", undefined, "margin: 0 0 6px 8px; overflow-wrap: anywhere;");
        row.className = "hybrid-layout-diff";
        const show = el("button", "Show", "float: right; margin-left: 8px;");
        show.addEventListener("click", () => pointOut(tab, d.selector));
        row.append(show, el("div", d.selector, "font-family: monospace;"));
        for (const [engine, b] of Object.entries(d.boxes)) row.append(el("div", `${LABEL[engine]}: ${boxText(b)}`, "opacity: 0.8; font-size: 90%;"));
        s.append(row);
      }
      if (total > list.length) s.append(el("div", `and ${total - list.length} more`, "margin-left: 8px; opacity: 0.7;"));
      box.append(s);
    };
    if (diff.compared.length < 2) {
      box.append(el("div", "Compare the page in more than one engine first (Compare in All Engines)."));
    } else if (!diff.sizeCount && !diff.missingCount) {
      box.append(el("div", diff.moved
        ? `Every element is the same size in each engine; ${diff.moved} sit in a different place.`
        : "Every element has the same box in each engine.", "font-weight: bold;"));
    } else {
      if (diff.sizeCount) section(`Different size (${diff.sizeCount})`, diff.sizes, diff.sizeCount);
      if (diff.missingCount) section(`Not in every engine (${diff.missingCount})`, diff.missing, diff.missingCount);
      if (diff.moved) box.append(el("div", `${diff.moved} more are the same size but in a different place.`, "opacity: 0.8;"));
    }
    layoutPanel.replaceChildren(box);
    return layoutPanel;
  }
  async function showLayout(tab) {
    const diff = await layoutDiff(tab);
    fillLayout(tab, diff).openPopup(engineButton, "bottomright topright", 0, 0, false, false);
    return diff;
  }

  // ---- compared tabs scrolled together: the one being looked at leads.
  let scrollTimer = null;
  function setScrollTogether(tab, on) {
    const group = groupOf(tab);
    if (!group) return false;
    group.scrollTogether = !!on;
    group.lastShare = -1;
    if (on && !scrollTimer) scrollTimer = window.setInterval(scrollTick, 400);
    return group.scrollTogether;
  }
  let scrollBusy = false;
  async function scrollTick() {
    const leader = gBrowser.selectedTab;
    const group = groupOf(leader);
    if (!group?.scrollTogether || scrollBusy) return;
    scrollBusy = true;
    try {
      const share = await evalIn(leader, SCROLL_GET, 1000);
      if (typeof share !== "number" || !(share >= 0 && share <= 1)) return;
      if (Math.abs(share - group.lastShare) < 0.002) return;
      group.lastShare = share;
      for (const t of group.tabs) if (t !== leader && !t.closing) evalIn(t, scrollSet(share), 1000);
    } finally {
      scrollBusy = false;
    }
  }

  // ---- a compared page, written down: what each engine is, what went
  // wrong in each, and where their layouts differ. Saved as JSON beside
  // Firefox's downloads, to attach to a bug report.
  async function saveReport(tab) {
    const members = membersOf(tab);
    const status = HybridHost.status();
    const report = {
      generated: new Date().toISOString(),
      by: "HybridFox",
      page: addressOf(tab),
      engines: {},
      layout: await layoutDiff(tab),
    };
    for (const t of members) {
      const engine = engineOf(t);
      report.engines[engine] = {
        version: engine === "gecko" ? `Firefox ${Services.appinfo.version}` : status.engines[engine]?.version || "",
        address: addressOf(t),
        problems: problemsOf(t).slice(0, MAX_PROBLEMS),
      };
    }
    const { Downloads } = ChromeUtils.importESModule("resource://gre/modules/Downloads.sys.mjs");
    const dir = await Downloads.getPreferredDownloadsDirectory();
    let host = "page";
    try {
      host = new URL(report.page).host.replace(/[^\w.-]/g, "_") || host;
    } catch (e) {}
    const stamp = report.generated.replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
    const path = PathUtils.join(dir, `hybridfox-compare-${host}-${stamp}.json`);
    await IOUtils.makeDirectory(dir, { ignoreExisting: true });
    await IOUtils.writeUTF8(path, JSON.stringify(report, null, 2));
    log("comparison report saved:", path);
    const entry = {
      value: `hybrid-report-${Date.now()}`,
      box: gBrowser.getNotificationBox(tab.linkedBrowser),
      state: "done",
      bar: null,
    };
    showDownloadBar(entry, "Comparison report saved.", "PRIORITY_INFO_MEDIUM", [
      { label: "Show in Folder", accessKey: "S", callback: () => revealFile(path) },
    ], DOWNLOAD_BAR_SECONDS);
    return path;
  }

  // ------------------------------------------------- engines and site rules --
  // One place to see what this install is running and what it has been told
  // about sites: the engines (version, sandbox), how old the pinned builds
  // are, and the lists that are otherwise only reachable a tab at a time.
  let statusPanel = null;
  function fillStatus() {
    if (!statusPanel) {
      statusPanel = document.createXULElement("panel");
      statusPanel.id = "hybrid-status-panel";
      statusPanel.setAttribute("type", "arrow");
      (document.getElementById("mainPopupSet") || document.documentElement).append(statusPanel);
    }
    const el = (name, text, style) => {
      const node = document.createElementNS(HTML_NS, name);
      if (text !== undefined) node.textContent = text;
      if (style) node.setAttribute("style", style);
      return node;
    };
    const st = HybridHost.status();
    const box = el("div", undefined, "width: 560px; max-height: 480px; overflow: auto; padding: 10px; font: message-box;");
    const heading = text => box.append(el("div", text, "font-weight: bold; margin: 8px 0 4px;"));
    const line = (text, style) => {
      const node = el("div", text, "margin-left: 8px; overflow-wrap: anywhere;" + (style || ""));
      box.append(node);
      return node;
    };

    heading("Engines");
    line(`Gecko: Firefox ${Services.appinfo.version}`).className = "hybrid-status-engine";
    for (const [name, e] of Object.entries(st.engines)) {
      const state = !e.installed ? "not installed" : e.failure ? "stopped" : e.running ? "running" : "not running";
      const parts = [state];
      if (e.version) parts.push(e.version);
      if (e.sandbox === false) parts.push("no sandbox");
      if (e.sandbox === true) parts.push("sandboxed");
      if (e.persistent) parts.push("site storage kept between sessions");
      line(`${e.label}: ${parts.join(" · ")}`).className = "hybrid-status-engine";
    }
    if (st.pins.pinned) {
      line(
        `Set up with Firefox ${st.pins.firefox} and Chromium (CEF) ${st.pins.cef.split("+")[0]}, pinned ${st.pins.ageDays} days ago (${st.pins.pinned}).`,
        "margin-top: 4px;"
      );
    }
    if (st.stale) {
      line(
        "Chromium’s engine here is missing the security fixes released since then. Update with ./setup.sh --update.",
        "color: #b3261e; font-weight: bold;"
      ).className = "hybrid-status-stale";
    }
    const keep = el("label", undefined, "display: block; margin: 6px 0 0 8px;");
    const check = el("input");
    check.type = "checkbox";
    check.id = "hybrid-keep-data";
    check.checked = st.keepEngineData;
    check.disabled = st.keepEngineDataOverridden;
    check.addEventListener("change", () => HybridHost.setKeepEngineData(check.checked));
    keep.append(
      check,
      " Keep Chromium’s site storage between sessions (from the next time it starts)" +
        (st.keepEngineDataOverridden ? " — off while Firefox clears site data when it closes" : "")
    );
    box.append(keep);

    const list = (title, items, describe, remove) => {
      heading(title);
      if (!items.length) {
        line("None", "opacity: 0.7;");
        return;
      }
      for (const item of items) {
        const row = line(undefined);
        row.className = "hybrid-status-row";
        const button = el("button", "Remove", "float: right;");
        button.disabled = isPrivate;
        button.addEventListener("click", () => {
          remove(item);
          fillStatus();
        });
        row.append(button, el("span", describe(item)));
      }
    };
    const rules = getRules();
    list("Sites opened with another engine", Object.keys(rules).sort(),
      site => `${site} → ${MENU_LABEL[ruleFor(site)] || rules[site]}`, site => setRule(site, null));
    list("Sign-ins kept separate from Firefox", HybridHost.separateSites(), site => site, site => setSeparate(site, false));
    list("Sites where Firefox identifies as Chrome", [...uaSites()].sort(), site => site, site => setUASite(site, false));
    statusPanel.replaceChildren(box);
    return statusPanel;
  }
  function showStatus() {
    fillStatus().openPopup(engineButton, "bottomright topright", 0, 0, false, false);
  }

  // A pinned Chromium that has gone without updates for long: said once
  // per window, on the first Chromium tab, and always in the status panel.
  let staleSaid = false;
  function maybeSayStale(tab, engine) {
    if (staleSaid || engine !== "blink") return;
    const st = HybridHost.status();
    if (!st.stale) return;
    staleSaid = true;
    window.setTimeout(async () => {
      if (tab.closing || !tab.linkedBrowser) return;
      try {
        const box = gBrowser.getNotificationBox(tab.linkedBrowser);
        const bar = await box.appendNotification(
          "hybrid-stale",
          {
            label:
              `Chromium’s engine in this install was pinned ${st.pins.ageDays} days ago and is missing the ` +
              "security fixes released since. Update with ./setup.sh --update.",
            priority: box.PRIORITY_WARNING_MEDIUM,
          },
          [{ label: "Details", accessKey: "D", callback: () => showStatus() }]
        );
        if (bar) bar.timeout = Date.now() + 120000;
      } catch (e) {
        log("could not show the update notice", e);
      }
    }, 2000);
  }

  // ---------------------------------------------------- comparing engines --
  // "Compare in All Engines" opens the tab's page in every other engine, in
  // tabs beside it, linked as a group. The selected member leads: when it
  // goes to a new address or reloads, the others follow. Members that
  // aren't selected never lead, so a page that redirects differently per
  // engine, or changes its own address, stays in its tab instead of
  // bouncing between engines. Groups live only in memory: not saved, not
  // restored.

  function isWeb(spec) {
    return /^https?:/i.test(spec || "");
  }

  function addressOf(tab) {
    return tab._hybrid ? tab._hybrid.url : tab.linkedBrowser?.currentURI?.spec || "";
  }

  function groupOf(tab) {
    return tab?._compare || null;
  }

  function compareTab(tab) {
    if (groupOf(tab)) return [...groupOf(tab).tabs];
    const url = addressOf(tab);
    if (!isWeb(url)) return [];
    const group = { tabs: new Set([tab]) };
    tab._compare = group;
    tab.setAttribute("hybrid-compare", "true");
    const current = tab._hybrid?.engine || "gecko";
    let index = tab._tPos + 1;
    for (const engine of ENGINE_ORDER) {
      if (engine === current) continue;
      if (engine !== "gecko" && (engineFailures[engine] || HybridHost.failureOf(engine))) continue;
      const member = gBrowser.addTrustedTab(engine === "gecko" ? url : "about:blank", {
        inBackground: true,
        index: index++,
        // Compared with the same sign-ins: a container tab's stay in it.
        userContextId: tab.userContextId || 0,
      });
      member._compare = group;
      member.setAttribute("hybrid-compare", "true");
      group.tabs.add(member);
      if (engine !== "gecko") switchEngine(member, engine, url);
    }
    log("comparing", url, "in", group.tabs.size, "engines");
    return [...group.tabs];
  }

  function stopComparing(tab) {
    const group = groupOf(tab);
    if (!group) return;
    for (const member of group.tabs) {
      delete member._compare;
      member.removeAttribute("hybrid-compare");
    }
    group.tabs.clear();
  }

  function leaveGroup(tab) {
    const group = groupOf(tab);
    if (!group) return;
    group.tabs.delete(tab);
    delete tab._compare;
    tab.removeAttribute("hybrid-compare");
    if (group.tabs.size < 2) stopComparing([...group.tabs][0]);
  }

  // An engine tab's address changed, or it started loading. Lead with it
  // only when that is a new page being loaded, and only once per load.
  // Pages change their own address all the time without loading anything
  // (history.pushState while scrolling or playing, #anchors), and a load
  // may pass through several addresses; following each of those would
  // reload the page in every other engine again and again.
  function leadOncePerLoad(tab, h) {
    if (h.ledThisLoad || !h.loading || h.url === h.loadedUrl) return;
    h.ledThisLoad = true;
    lead(tab, h.url);
  }

  // The selected member went to |url|: take the others there.
  function lead(tab, url) {
    const group = groupOf(tab);
    if (!group || !tab.selected || !isWeb(url)) return;
    for (const member of group.tabs) {
      if (member === tab || addressOf(member) === url) continue;
      const waiting = waitingForSandbox.get(member);
      if (waiting) {
        waiting.url = url;
      } else if (member._hybrid) {
        redirect(member, url);
      } else {
        // A normal load, kept in the member's history (geckoLoad replaces it).
        const opts = { triggeringPrincipal: systemPrincipal };
        const browser = member.linkedBrowser;
        if (browser.fixupAndLoadURIString) browser.fixupAndLoadURIString(url, opts);
        else browser.loadURI(Services.io.newURI(url), opts);
      }
    }
  }

  function reloadFollowers(tab) {
    const group = groupOf(tab);
    if (!group || !tab.selected) return;
    for (const member of group.tabs) {
      if (member === tab) continue;
      if (member._hybrid) send(member._hybrid.engine, { cmd: "reload", id: member._hybrid.id });
      else member.linkedBrowser.reload();
    }
  }

  // ------------------------------------------------------ sandbox consent --
  // Where an engine can't sandbox its pages, the first tab that would move
  // to it waits behind a bar until the user agrees, once per browser run
  // (HybridHost keeps the answer for all windows). Closing the bar leaves
  // the tab where it was. Tabs already in the engine (reopened in another
  // jar, popups) aren't asked about: openInEngine isn't gated, only
  // switchEngine.
  const waitingForSandbox = new Map(); // tab -> { engine, url, value }

  async function sandboxAllows(tab, engine, url) {
    const state = await HybridHost.sandboxState(engine, winId);
    if (state !== false || HybridHost.noSandboxAccepted(engine)) return true;
    askNoSandbox(tab, engine, url);
    return false;
  }

  async function askNoSandbox(tab, engine, url, reshown = 0) {
    const waiting = waitingForSandbox.get(tab);
    if (waiting?.engine === engine) {
      waiting.url = url; // asked again, maybe for another address
      return;
    }
    if (waiting) dropSandboxBar(tab);
    const value = `hybrid-no-sandbox-${engine}`;
    const entry = { engine, url, value, dismissed: false };
    waitingForSandbox.set(tab, entry);
    log("asking before opening a", LABEL[engine], "tab without its sandbox");
    const box = gBrowser.getNotificationBox(tab.linkedBrowser);
    try {
      await box.appendNotification(
        value,
        {
          label: NO_SANDBOX_ASK[engine],
          priority: box.PRIORITY_WARNING_HIGH,
          eventCallback: why => {
            log("missing-sandbox bar:", why);
            if (why === "dismissed") entry.dismissed = true;
            if (why !== "removed" || waitingForSandbox.get(tab) !== entry) return;
            waitingForSandbox.delete(tab);
            // Closed by the user: the tab stays where it is. Otherwise
            // Firefox took the bar down because the tab's address changed
            // (a site rule asks right after cancelling the tab's load, and
            // a new tab's blank page may still be arriving): the question
            // is still open, so put it back. Twice at most, in case the tab
            // really is going somewhere else.
            if (!entry.dismissed && reshown < 2 && !tab.closing && tab.linkedBrowser && !tab._hybrid) {
              window.setTimeout(() => askNoSandbox(tab, engine, entry.url, reshown + 1), 0);
            }
          },
        },
        [{ label: "Open Anyway", accessKey: "O", callback: () => openAnyway(engine) }]
      );
    } catch (e) {
      log("could not ask about the missing sandbox", e);
      if (waitingForSandbox.get(tab) === entry) waitingForSandbox.delete(tab);
    }
  }

  function dropSandboxBar(tab) {
    const entry = waitingForSandbox.get(tab);
    if (!entry) return;
    waitingForSandbox.delete(tab);
    try {
      const box = gBrowser.getNotificationBox(tab.linkedBrowser);
      const bar = box.getNotificationWithValue(entry.value);
      if (bar) box.removeNotification(bar);
    } catch (e) {}
  }

  function openAnyway(engine) {
    HybridHost.acceptNoSandbox(engine);
    log(`opening ${LABEL[engine]} tabs without the engine's sandbox, as agreed`);
    for (const [tab, entry] of [...waitingForSandbox]) {
      if (entry.engine !== engine) continue;
      dropSandboxBar(tab);
      switchEngine(tab, engine, entry.url);
    }
  }

  // Firefox's own "this tab is using the camera" mark on the tab.
  function markSharing(tab) {
    const m = tab._hybrid?.media;
    if (m?.camera) tab.setAttribute("sharing", "camera");
    else if (m?.microphone) tab.setAttribute("sharing", "microphone");
    else tab.removeAttribute("sharing");
  }

  // ------------------------------------------------------------------ UI --

  const css = `
    .tabbrowser-tab[hybrid-engine="blink"] .tab-background { box-shadow: inset 0 -3px 0 #1f9ec4 !important; }
    .tabbrowser-tab[hybrid-engine="webkit"] .tab-background { box-shadow: inset 0 -3px 0 #8e44ad !important; }
    .tabbrowser-tab[hybrid-compare] .tab-background { border-top: 2px dotted #e8590c !important; }
    .tabbrowser-tab[hybrid-dead] .tab-label { text-decoration: line-through; }
    #hybrid-engine-button .toolbarbutton-icon { display: none !important; }
    #hybrid-engine-button .toolbarbutton-text {
      display: flex !important; min-width: 4.5em; justify-content: center;
      padding-inline: 8px !important; font-weight: 600; border-radius: 6px;
    }
    #hybrid-engine-button[engine="gecko"] .toolbarbutton-text { color: #e8590c; }
    #hybrid-engine-button[engine="blink"] .toolbarbutton-text { color: #fff; background: #1f9ec4; }
    #hybrid-engine-button[engine="webkit"] .toolbarbutton-text { color: #fff; background: #8e44ad; }
    #hybrid-engine-button[failed] .toolbarbutton-text { text-decoration: line-through; }
  `;
  window.windowUtils.loadSheetUsingURIString("data:text/css," + encodeURIComponent(css), window.windowUtils.AUTHOR_SHEET);

  // An engine chooser menu: Gecko / Blink / WebKit for the given tab.
  function fillEngineMenu(popup, getTab) {
    popup.addEventListener("popupshowing", e => {
      if (e.target !== popup) return;
      const tab = getTab();
      const current = tab._hybrid?.engine || "gecko";
      const compareItem = popup.querySelector(".hybrid-compare-item");
      if (compareItem) {
        const inGroup = !!groupOf(tab);
        compareItem.setAttribute("label", inGroup ? "Stop Comparing" : "Compare in All Engines");
        compareItem.toggleAttribute("disabled", !inGroup && !isWeb(addressOf(tab)));
      }
      for (const item of popup.children) {
        const engine = item.getAttribute("engine");
        if (!engine) continue;
        item.toggleAttribute("checked", engine === current);
        item.toggleAttribute("disabled", engine !== "gecko" && !!(engineFailures[engine] || HybridHost.failureOf(engine)));
      }
    });
    for (const engine of ENGINE_ORDER) {
      const item = document.createXULElement("menuitem");
      item.setAttribute("type", "radio");
      item.setAttribute("engine", engine);
      item.setAttribute("label", MENU_LABEL[engine]);
      item.addEventListener("command", () => switchEngine(getTab(), engine, undefined, { manual: true }));
      popup.append(item);
    }
    popup.append(document.createXULElement("menuseparator"));
    const compareItem = document.createXULElement("menuitem");
    compareItem.className = "hybrid-compare-item";
    compareItem.setAttribute("label", "Compare in All Engines");
    compareItem.addEventListener("command", () => {
      const tab = getTab();
      if (groupOf(tab)) stopComparing(tab);
      else compareTab(tab);
    });
    popup.append(compareItem);
  }

  const engineButton = document.createXULElement("toolbarbutton");
  engineButton.id = "hybrid-engine-button";
  engineButton.className = "toolbarbutton-1 chromeclass-toolbar-additional";
  engineButton.setAttribute("type", "menu");
  engineButton.setAttribute("label", "Gecko");
  engineButton.setAttribute("engine", "gecko");
  const buttonMenu = document.createXULElement("menupopup");
  buttonMenu.id = "hybrid-engine-menu";
  fillEngineMenu(buttonMenu, () => gBrowser.selectedTab);
  const problemsItem = document.createXULElement("menuitem");
  problemsItem.id = "hybrid-problems-item";
  problemsItem.setAttribute("label", "Page Problems…");
  problemsItem.addEventListener("command", () => showProblems(gBrowser.selectedTab));
  buttonMenu.append(problemsItem);
  const devtoolsItem = document.createXULElement("menuitem");
  devtoolsItem.id = "hybrid-devtools-item";
  devtoolsItem.addEventListener("command", () => openDevTools(gBrowser.selectedTab));
  buttonMenu.append(devtoolsItem);
  const menuItem = (id, label, action, type) => {
    const item = document.createXULElement("menuitem");
    item.id = id;
    item.setAttribute("label", label);
    if (type) item.setAttribute("type", type);
    item.addEventListener("command", action);
    buttonMenu.append(item);
    return item;
  };
  const findItem = menuItem("hybrid-find-item", "Find in Page…", () => openFind(gBrowser.selectedTab));
  const printItem = menuItem("hybrid-print-item", "Print…", () => printEngineTab(gBrowser.selectedTab));
  const fillMenu = document.createXULElement("menu");
  fillMenu.id = "hybrid-fill-login";
  fillMenu.setAttribute("label", "Fill Saved Login");
  const fillPopup = document.createXULElement("menupopup");
  fillMenu.append(fillPopup);
  buttonMenu.append(fillMenu);
  buttonMenu.append(document.createXULElement("menuseparator"));
  const layoutItem = menuItem("hybrid-layout-item", "Compare Layout…", () => showLayout(gBrowser.selectedTab));
  const scrollItem = menuItem(
    "hybrid-scroll-item",
    "Scroll Compared Tabs Together",
    () => setScrollTogether(gBrowser.selectedTab, !groupOf(gBrowser.selectedTab)?.scrollTogether),
    "checkbox"
  );
  const reportItem = menuItem("hybrid-report-item", "Save Comparison Report", () =>
    saveReport(gBrowser.selectedTab).catch(e => log("could not save the comparison report", e))
  );
  buttonMenu.append(document.createXULElement("menuseparator"));
  menuItem("hybrid-status-item", "Engines and Site Rules…", () => showStatus());
  buttonMenu.addEventListener("popupshowing", e => {
    if (e.target !== buttonMenu) return;
    const tab = gBrowser.selectedTab;
    const engine = tab._hybrid?.engine;
    const group = groupOf(tab);
    devtoolsItem.hidden = findItem.hidden = printItem.hidden = !engine;
    if (engine) devtoolsItem.setAttribute("label", DEVTOOLS_LABEL[engine]);
    layoutItem.hidden = scrollItem.hidden = reportItem.hidden = !group;
    scrollItem.toggleAttribute("checked", !!group?.scrollTogether);
    // Logins Firefox has saved for this page's origin, looked up as the
    // menu opens.
    fillMenu.hidden = true;
    if (engine && loginOrigin(tab)) {
      savedLogins(tab).then(logins => {
        if (!logins.length || gBrowser.selectedTab !== tab) return;
        fillPopup.replaceChildren();
        for (const login of logins.slice(0, 20)) {
          const item = document.createXULElement("menuitem");
          item.setAttribute("label", login.username || "(no user name)");
          item.addEventListener("command", () => fillLogin(tab, login));
          fillPopup.append(item);
        }
        fillMenu.hidden = false;
      });
    }
  });
  engineButton.append(buttonMenu);
  (document.getElementById("urlbar-container") || gURLBar.textbox).after(engineButton);

  // Tab context menu: engine submenu and site rule.
  const tabMenu = document.getElementById("tabContextMenu");
  const contextTab = () => window.TabContextMenu?.contextTab || gBrowser.selectedTab;
  if (tabMenu) {
    const menu = document.createXULElement("menu");
    menu.id = "hybrid-tab-engine";
    menu.setAttribute("label", "Tab Engine");
    const popup = document.createXULElement("menupopup");
    fillEngineMenu(popup, contextTab);
    menu.append(popup);
    const ruleItem = document.createXULElement("menuitem");
    ruleItem.id = "hybrid-site-rule";
    ruleItem.setAttribute("type", "checkbox");
    const separateItem = document.createXULElement("menuitem");
    separateItem.id = "hybrid-separate-site";
    separateItem.setAttribute("type", "checkbox");
    separateItem.setAttribute(
      "tooltiptext",
      "Engine tabs for this site get their own sign-ins: Firefox’s cookies for it aren’t shared with " +
        "other engines, and theirs don’t come back. They last until the browser closes."
    );
    const uaItem = document.createXULElement("menuitem");
    uaItem.id = "hybrid-ua-site";
    uaItem.setAttribute("type", "checkbox");
    uaItem.setAttribute(
      "tooltiptext",
      "Firefox tells this site it is Chrome. For sites that turn Firefox away by name; the page stays in Firefox’s engine."
    );
    uaItem.addEventListener("command", () => {
      const tab = contextTab();
      const site = siteOf(tab.linkedBrowser.currentURI?.spec || "");
      identifyAsChrome(tab, site, !asChrome(tab, site));
    });
    const sep = document.createXULElement("menuseparator");
    tabMenu.prepend(menu, ruleItem, separateItem, uaItem, sep);

    const tabSite = tab => siteOf(tab._hybrid ? tab._hybrid.url : tab.linkedBrowser.currentURI?.spec || "");
    // The rule offered: the tab's own engine, or Chromium's for Gecko tabs.
    const ruleEngine = tab => tab._hybrid?.engine || "blink";
    tabMenu.addEventListener("popupshowing", e => {
      if (e.target !== tabMenu) return;
      const tab = contextTab();
      const site = tabSite(tab);
      const engine = ruleEngine(tab);
      ruleItem.hidden = !site || isPrivate || !!HybridHost.failureOf(engine);
      ruleItem.setAttribute("label", `Always Open ${site} with ${MENU_LABEL[engine]}`);
      ruleItem.toggleAttribute("checked", ruleFor(site) === engine);
      separateItem.hidden = !site || isPrivate;
      uaItem.hidden = !site || !!tab._hybrid;
      uaItem.setAttribute("label", `Identify as Chrome on ${site}`);
      uaItem.toggleAttribute("checked", asChrome(tab, site));
      separateItem.setAttribute("label", `Keep ${site} Sign-ins Separate from Firefox`);
      separateItem.toggleAttribute("checked", HybridHost.isSeparate(site));
    });
    separateItem.addEventListener("command", () => {
      const site = tabSite(contextTab());
      const on = !HybridHost.isSeparate(site);
      setSeparate(site, on);
      log(on ? "separate site added:" : "separate site removed:", site);
    });
    ruleItem.addEventListener("command", () => {
      const tab = contextTab();
      const site = tabSite(tab);
      const engine = ruleEngine(tab);
      const on = ruleFor(site) !== engine;
      setRule(site, on ? engine : null);
      if (on && !tab._hybrid) switchEngine(tab, engine);
      log(on ? "rule added:" : "rule removed:", site, on ? engine : "");
    });
  }

  // Page context menu: open a link with another engine.
  const pageMenu = document.getElementById("contentAreaContextMenu");
  if (pageMenu) {
    const anchor = document.getElementById("context-openlinkintab");
    const items = ["blink", "webkit"].map(engine => {
      const item = document.createXULElement("menuitem");
      item.id = `hybrid-open-link-${engine}`;
      item.setAttribute("label", `Open Link in New ${ENGINES[engine].label} Tab`);
      item.addEventListener("command", () => {
        const url = window.gContextMenu?.linkURL;
        if (!url) return;
        const tab = gBrowser.addTrustedTab("about:blank", { inBackground: true, relatedToCurrent: true });
        switchEngine(tab, engine, url);
      });
      return item;
    });
    anchor ? anchor.after(...items) : pageMenu.prepend(...items);
    pageMenu.addEventListener("popupshowing", e => {
      if (e.target !== pageMenu) return;
      for (const item of items) {
        const engine = item.id.replace("hybrid-open-link-", "");
        item.hidden = !window.gContextMenu?.onLink || !!HybridHost.failureOf(engine);
      }
    });
  }

  function focusAddressBar(engine) {
    send(engine, { cmd: "unfocus", win: winId });
    window.setTimeout(() => {
      gURLBar.focus();
      gURLBar.select();
    }, 0);
  }

  function handleShortcut(key) {
    const h = gBrowser.selectedTab._hybrid;
    const engine = h?.engine || "blink";
    const unfocus = () => send(engine, { cmd: "unfocus", win: winId });
    switch (key) {
      case "ctrl+t":
        unfocus();
        BC?.openTab ? BC.openTab() : window.BrowserOpenTab?.();
        break;
      case "ctrl+shift+t":
        unfocus();
        if (window.undoCloseTab) window.undoCloseTab();
        else window.SessionStore?.undoCloseTab(window, 0);
        break;
      case "ctrl+w":
        gBrowser.removeTab(gBrowser.selectedTab, { animate: true });
        break;
      case "ctrl+n":
        unfocus();
        window.OpenBrowserWindow();
        break;
      case "ctrl+shift+p":
        unfocus();
        window.OpenBrowserWindow({ private: true });
        break;
      case "ctrl+l":
      case "f6":
        focusAddressBar(engine);
        break;
      case "ctrl+tab":
      case "ctrl+pagedown":
        gBrowser.tabContainer.advanceSelectedTab(1, true);
        break;
      case "ctrl+shift+tab":
      case "ctrl+pageup":
        gBrowser.tabContainer.advanceSelectedTab(-1, true);
        break;
      case "f5":
      case "ctrl+r":
        reloadFollowers(gBrowser.selectedTab);
        if (h) send(h.engine, { cmd: "reload", id: h.id });
        break;
      case "shift+f5":
      case "ctrl+shift+r":
        reloadFollowers(gBrowser.selectedTab);
        if (h) send(h.engine, { cmd: "reload", id: h.id, skipCache: true });
        break;
      case "zoom-in":
        if (h) zoomEngine(h, 1);
        break;
      case "zoom-out":
        if (h) zoomEngine(h, -1);
        break;
      case "zoom-reset":
        if (h) zoomEngine(h, 0);
        break;
      case "ctrl+alt+e":
        cycleEngine(gBrowser.selectedTab);
        break;
      case "devtools":
        openDevTools(gBrowser.selectedTab);
        break;
      case "find":
        openFind(gBrowser.selectedTab);
        break;
      case "find-next":
      case "find-previous": {
        const tab = gBrowser.selectedTab;
        if (tab._hybridFind?.text) findIn(tab, true, key === "find-next");
        else openFind(tab);
        break;
      }
      case "print":
        printEngineTab(gBrowser.selectedTab);
        break;
    }
  }

  window.addEventListener(
    "keydown",
    e => {
      if (e.ctrlKey && e.altKey && !e.shiftKey && e.code === "KeyE") {
        e.preventDefault();
        e.stopPropagation();
        cycleEngine(gBrowser.selectedTab);
        return;
      }
      // F12 / Ctrl+Shift+I on an engine tab: the engine's tools, not
      // Firefox's (which would open on the placeholder).
      const tab = gBrowser.selectedTab;
      if (!tab._hybrid) return;
      const ctrl = e.ctrlKey && !e.altKey && !e.metaKey;
      let action = null;
      if (e.key === "F12" || (ctrl && e.shiftKey && e.code === "KeyI")) action = () => openDevTools(tab);
      else if (ctrl && !e.shiftKey && e.code === "KeyF") action = () => openFind(tab);
      else if (e.key === "F3" || (ctrl && e.code === "KeyG")) {
        action = () => (tab._hybridFind?.text ? findIn(tab, true, !e.shiftKey) : openFind(tab));
      } else if (ctrl && !e.shiftKey && e.code === "KeyP") action = () => printEngineTab(tab);
      // Firefox's own would act on the placeholder (its tools, its find
      // bar, a print of a blank page).
      if (action) {
        e.preventDefault();
        e.stopPropagation();
        action();
      }
    },
    true
  );

  // ---- "this site refuses Firefox" detection
  // After a Gecko page loads, read its visible text with Firefox's own
  // PageExtractor and look for the usual refusals. Nothing leaves the browser.
  const REFUSALS = [
    /\b(your|this) browser (is|isn['’]t|is not) (not )?(fully )?supported\b/i,
    /\bunsupported browser\b/i,
    /\bbrowser (is )?not supported\b/i,
    /\b(please )?(use|switch to|download|open (this|it) in) (the latest (version of )?)?(google )?chrome\b/i,
    /\bworks best (in|with|on) (google )?chrome\b/i,
    /\bchrome (or|and) (microsoft )?edge (are|is) (required|supported)\b/i,
  ];

  async function checkRefusal(browser) {
    const tab = gBrowser.getTabForBrowser(browser);
    if (!tab || tab._hybrid || HybridHost.failureOf("blink")) return;
    if (!/^https?:|^file:/.test(browser.currentURI?.spec || "")) return;
    let text = "";
    try {
      const actor = browser.browsingContext?.currentWindowGlobal?.getActor("PageExtractor");
      const result = await actor?.getText({});
      text = (result?.text || "").slice(0, 20000);
    } catch (e) {
      debug("page text unavailable", e);
      return;
    }
    const m = REFUSALS.map(re => text.match(re)).find(Boolean);
    if (m) suggestEngine(browser, m[0]);
  }

  // |why|: "refusal" (the page says it wants another browser) or "feature"
  // (it tried to use something only Chromium has; |phrase| names it).
  async function suggestEngine(browser, phrase, why = "refusal") {
    const tab = gBrowser.getTabForBrowser(browser);
    if (!tab || tab._hybrid) return;
    const site = siteOf(browser.currentURI?.spec || "");
    if (!site || tab._hybridManualGecko === site) return;
    const box = gBrowser.getNotificationBox(browser);
    if (box.getNotificationWithValue("hybrid-compat")) return;
    log("site may not support Gecko:", site, "- page says:", phrase);
    const buttons = [];
    // A page that only dislikes the browser's name may be content with
    // another name: tried first, since the page then stays in Firefox.
    if (why === "refusal" && !isAsChrome(tab)) {
      buttons.push({ label: "Identify as Chrome", accessKey: "I", callback: () => identifyAsChrome(tab, site, true) });
    }
    buttons.push({ label: "Open in Chromium", accessKey: "O", callback: () => switchEngine(tab, "blink") });
    if (!isPrivate) {
      buttons.push({
        label: `Always for ${site}`,
        accessKey: "A",
        callback: () => {
          setRule(site, "blink");
          switchEngine(tab, "blink");
        },
      });
    }
    try {
      await box.appendNotification(
        "hybrid-compat",
        {
          label:
            why === "feature"
              ? `${site} uses something Firefox’s engine doesn’t have (${phrase}). Open it with Chromium’s engine instead?`
              : isAsChrome(tab)
              ? `${site} still may not support Firefox’s engine. Open it with Chromium’s engine instead?`
              : `${site} may not support Firefox. Have Firefox identify as Chrome there, or open it with Chromium’s engine?`,
          priority: box.PRIORITY_INFO_HIGH,
        },
        buttons
      );
    } catch (e) {
      log("could not show the switch suggestion", e);
    }
  }

  // Another window adopting one of our engine tabs (tab dragged out, or
  // "Move to New Window") reopens it with the same engine there.
  window.hybridAdoptEngineTab = (tab, engine, url) => switchEngine(tab, engine, url);

  // ------------------------------------------------------------- events --

  gBrowser.tabContainer.addEventListener("TabSelect", () => {
    syncVisibility();
    const h = gBrowser.selectedTab._hybrid;
    for (const engine of usedEngines) {
      if (h?.engine === engine) send(engine, { cmd: "focus", id: h.id });
      else send(engine, { cmd: "unfocus", win: winId });
    }
    updateChrome();
  });

  gBrowser.tabContainer.addEventListener("TabClose", e => {
    const tab = e.target;
    waitingForSandbox.delete(tab);
    leaveGroup(tab);
    if (tab._hybridPrintFile) IOUtils.remove(tab._hybridPrintFile).catch(() => {});
    const h = tab._hybrid;
    if (!h) return;
    send(h.engine, { cmd: "close", id: h.id });
    tabsById.delete(h.id);
    HybridHost.releaseTab(h.id);
    const adopter = e.detail?.adoptedBy;
    if (adopter) {
      const { engine, url } = h;
      window.setTimeout(() => adopter.ownerGlobal?.hybridAdoptEngineTab?.(adopter, engine, url), 0);
    }
  });

  gBrowser.tabContainer.addEventListener("SSTabRestored", e => restoreSession([e.target]));

  // Firefox UI that draws inside the window over the content area (the
  // address bar's results) would be hidden behind an engine view.
  const urlbarEl = gURLBar.textbox || document.getElementById("urlbar");
  new window.MutationObserver(() => {
    const open = urlbarEl.hasAttribute("open");
    if (open !== overlayOpen) {
      overlayOpen = open;
      syncVisibility();
    }
  }).observe(urlbarEl, { attributes: true, attributeFilter: ["open"] });

  // ------------------------------------------------------------ test hook --
  // For tests/test_browser.py, driven through Marionette. Only present when
  // the browser was started with HYBRID_TEST set; nothing else uses it.
  if (env.get("HYBRID_TEST")) {
    const barButtonsOf = bar => {
      const roots = [bar.buttonContainer, bar, bar.shadowRoot].filter(Boolean);
      for (const root of roots) {
        const found = [...root.querySelectorAll("button, moz-button")].filter(b => !b.classList.contains("close-icon"));
        const labelled = found.filter(b => buttonLabel(b) && !/^close$/i.test(buttonLabel(b)));
        if (labelled.length) return labelled;
      }
      return [];
    };
    const buttonLabel = b => (b.label || b.getAttribute("label") || b.textContent || "").trim();
    const tabIndex = tab => gBrowser.tabs.indexOf(tab);
    const tabAt = i => (i === undefined || i === null ? gBrowser.selectedTab : gBrowser.tabs[i]);
    window.HybridTest = {
      isPrivate,
      winId: () => winId,
      switchEngine: (engine, url, index) => switchEngine(tabAt(index), engine, url),
      // |container|: a userContextId, for a container tab.
      openTab(url, engine, container) {
        const tab = gBrowser.addTrustedTab(engine ? "about:blank" : url, {
          inBackground: false,
          userContextId: container || 0,
        });
        if (engine) switchEngine(tab, engine, url);
        return tabIndex(tab);
      },
      selectTab(index) {
        gBrowser.selectedTab = gBrowser.tabs[index];
      },
      tabs() {
        return gBrowser.tabs.map(tab => {
          const h = tab._hybrid;
          let identity = null;
          try {
            identity = tab.linkedBrowser.contentPrincipal?.originNoSuffix ?? null;
          } catch (e) {}
          return {
            index: tabIndex(tab),
            selected: tab.selected,
            engine: h ? h.engine : "gecko",
            id: h?.id ?? null,
            jar: h?.jar ?? null,
            ruleSite: h?.ruleSite ?? null,
            asChrome: isAsChrome(tab),
            pending: tab.hasAttribute("pending"),
            url: h ? h.url : tab.linkedBrowser.currentURI?.spec,
            title: h ? h.title : tab.label,
            loading: h ? h.loading : tab.hasAttribute("busy"),
            dead: tab.hasAttribute("hybrid-dead"),
            visible: h?.visible ?? null, // the engine's view is shown
            problems: problemsOf(tab),
            compare: tab._compare ? [...tab._compare.tabs].map(tabIndex).sort((a, b) => a - b) : null,
            blocked: h?.blocked ?? 0,
            blockedLog: h?.blockedLog ?? [],
            media: h?.media ?? null,
            // Camera/microphone questions waiting in a bar on this tab.
            permissionBars: h
              ? [...h.permissionBars].map(([value, e]) => ({
                  value,
                  origin: e.origin,
                  kinds: e.kinds,
                  shown: !!gBrowser.getNotificationBox(tab.linkedBrowser).getNotificationWithValue(value),
                }))
              : [],
            loads: h?.loads ?? null, // finished page loads in this engine
            identity,
            identityOrigin: h?.identityOrigin ?? null,
            reapplied: h?.reapplied ?? 0,
          };
        });
      },
      engineButton: () => ({
        label: engineButton.getAttribute("label"),
        failed: engineButton.hasAttribute("failed"),
        tooltip: engineButton.getAttribute("tooltiptext"),
      }),
      host: () => HybridHost.debugState(),
      // Hand the window an engine event, as HybridHost would: for testing
      // what it does with values a page chose.
      hostEvent: ev => onHostEvent(ev),
      icon: index => gBrowser.getIcon(tabAt(index)) || "",
      // Answer a camera/microphone bar as its buttons do.
      // Tabs waiting behind the missing-sandbox bar.
      noSandboxBars() {
        return [...waitingForSandbox].map(([tab, w]) => ({
          index: tabIndex(tab),
          engine: w.engine,
          shown: !!gBrowser.getNotificationBox(tab.linkedBrowser).getNotificationWithValue(w.value),
        }));
      },
      openAnyway: engine => openAnyway(engine),
      compare: index => compareTab(tabAt(index)).map(tabIndex).sort((a, b) => a - b),
      stopComparing: index => stopComparing(tabAt(index)),
      // The problems panel for a tab, read back from its DOM.
      problemsPanel(index) {
        const panel = fillProblems(tabAt(index));
        return {
          markup: panel.querySelectorAll("img, script, iframe").length,
          sections: [...panel.querySelectorAll("div[engine]")].map(s => ({
            engine: s.getAttribute("engine"),
            heading: s.firstElementChild.textContent,
            entries: [...s.querySelectorAll(".hybrid-problem")].map(e => e.textContent),
          })),
        };
      },
      // The buttons of the bar |value| on a tab, as a person sees them:
      // {labels}, plus the bar's markup when none are found (Firefox's
      // notification markup changes between versions).
      barButtons(index, value) {
        const bar = gBrowser.getNotificationBox(tabAt(index).linkedBrowser).getNotificationWithValue(value);
        if (!bar) return null;
        const labels = barButtonsOf(bar).map(buttonLabel);
        return { labels, html: labels.length ? null : bar.outerHTML + (bar.shadowRoot?.innerHTML ?? "") };
      },
      // Click the button labelled |label| on the bar |value|.
      clickBarButton(index, value, label) {
        const bar = gBrowser.getNotificationBox(tabAt(index).linkedBrowser).getNotificationWithValue(value);
        const button = bar && barButtonsOf(bar).find(b => buttonLabel(b) === label);
        if (!button) return false;
        button.click();
        return true;
      },
      answerPermission(index, value, allow, remember) {
        const entry = tabAt(index)._hybrid?.permissionBars.get(value);
        if (!entry) return false;
        entry.answer(allow, remember);
        entry.close();
        return true;
      },
      // Navigate or reload a tab as the address bar and reload button do.
      navigate(index, url) {
        const tab = tabAt(index);
        if (tab._hybrid) redirect(tab, url);
        else geckoLoad(tab.linkedBrowser, url);
      },
      reload(index) {
        const tab = tabAt(index);
        reloadFollowers(tab); // as the reload button does
        if (tab._hybrid) send(tab._hybrid.engine, { cmd: "reload", id: tab._hybrid.id });
        else tab.linkedBrowser.reload();
      },
      setRule: (site, engine) => setRule(site, engine),
      rules: () => getRules(),
      setSeparate: (site, on) => setSeparate(site, on),
      separateSites: () => HybridHost.separateSites(),
      probe: (url, type) => probe({ id: gBrowser.selectedTab._hybrid?.id, url, type }),
      // As the engine menu and Ctrl+Alt+E do it.
      manualSwitch: (engine, index) => switchEngine(tabAt(index), engine, undefined, { manual: true }),
      cycle: index => cycleEngine(tabAt(index)),
      bars(index) {
        const box = gBrowser.getNotificationBox(tabAt(index).linkedBrowser);
        return box.allNotifications.map(n => n.getAttribute("value") || "");
      },
      eval: (index, code, gesture) => evalIn(tabAt(index), code, 5000, !!gesture),
      // The find bar under an engine tab.
      find(index, text, next, forward = true) {
        const tab = tabAt(index);
        if (!openFind(tab)) return false;
        tab._hybridFind.input.value = text;
        findIn(tab, !!next, forward);
        return true;
      },
      findState(index) {
        const f = tabAt(index)._hybridFind;
        return f ? { text: f.text, label: f.label.textContent, count: f.count ?? null } : null;
      },
      closeFind: index => closeFind(tabAt(index), true),
      print: index => printEngineTab(tabAt(index)),
      layoutDiff: index => layoutDiff(tabAt(index)),
      layoutPanel: async index => {
        const tab = tabAt(index);
        const panel = fillLayout(tab, await layoutDiff(tab));
        return [...panel.querySelectorAll(".hybrid-layout-diff")].map(r => r.textContent);
      },
      pointOut: (index, selector) => pointOut(tabAt(index), selector),
      scrollTogether: (index, on) => setScrollTogether(tabAt(index), on),
      saveReport: index => saveReport(tabAt(index)),
      status: () => HybridHost.status(),
      statusPanel() {
        const panel = fillStatus();
        return {
          engines: [...panel.querySelectorAll(".hybrid-status-engine")].map(e => e.textContent),
          rows: [...panel.querySelectorAll(".hybrid-status-row")].map(r => r.querySelector("span").textContent),
          stale: !!panel.querySelector(".hybrid-status-stale"),
        };
      },
      removeInStatusPanel(text) {
        const row = [...fillStatus().querySelectorAll(".hybrid-status-row")].find(r => r.querySelector("span").textContent === text);
        if (!row) return false;
        row.querySelector("button").click();
        return true;
      },
      logins: async index => (await savedLogins(tabAt(index))).map(l => l.username),
      fillLogin: async (index, username) => {
        const tab = tabAt(index);
        const login = (await savedLogins(tab)).find(l => l.username === username);
        return fillLogin(tab, login);
      },
      identifyAsChrome(index, on) {
        const tab = tabAt(index);
        identifyAsChrome(tab, siteOf(tab.linkedBrowser.currentURI?.spec || ""), on);
      },
      uaSites: () => [...uaSites()].sort(),
      switchCounts: () => switchCounts(),
      insideDialogOpen: () => insideDialogOpen(),
      // Downloads engines reported (the last 50 events), and the bars shown.
      downloads: () => downloadLog.slice(),
      downloadBars(index) {
        const box = gBrowser.getNotificationBox(tabAt(index).linkedBrowser);
        return box.allNotifications.map(n => n.getAttribute("value") || n.value || "").filter(v => v.startsWith("hybrid-download-"));
      },
      devtools: index => openDevTools(tabAt(index)),
      // Hand an engine's event reader a line, as if its process wrote it.
      engineLine: (engine, line) => HybridHost.testLine(engine, line),
      // What Firefox's protections say about a request (HybridPrivacy).
      classify: async request => {
        const { HybridPrivacy } = ChromeUtils.importESModule("resource://hybrid/HybridPrivacy.sys.mjs");
        return HybridPrivacy.classify(request);
      },
    };
  }

  // Firefox dialogs drawn inside the window (a tab's own prompts, a dialog
  // over the whole window) would be behind the engine view, which is a
  // window of its own on top of the content area. Looked for on the same
  // tick as the geometry; the view hides while one is open.
  function insideDialogOpen() {
    try {
      if (document.getElementById("window-modal-dialog")?.open) return true;
      const container = gBrowser.getBrowserContainer(gBrowser.selectedBrowser);
      for (const stack of container.querySelectorAll(".dialogStack")) {
        if (!stack.hidden && stack.getBoundingClientRect().height > 0) return true;
      }
    } catch (e) {}
    return false;
  }
  let dialogOverlay = false;
  function tick() {
    const open = insideDialogOpen();
    if (open !== dialogOverlay) {
      dialogOverlay = open;
      syncVisibility();
    }
    syncGeometry();
  }
  window.addEventListener("resize", syncGeometry);
  window.setInterval(tick, 150);
  window.addEventListener("unload", () => HybridHost.unregisterWindow(winId));

  winId = HybridHost.registerWindow(
    window,
    { onEvent: onHostEvent, onEngineFail, onEngineRestart, onSeparateChanged, probe },
    isPrivate
  );
  updateChrome();
  restoreSession();
  log("hybrid layer loaded", isPrivate ? "(private window)" : "");
})(window);
