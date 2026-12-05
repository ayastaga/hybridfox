"""The real browser (./hybridfox), driven through Marionette in the chrome context.

Each test launches HybridFox with a fresh, temporary profile (XDG_DATA_HOME),
HYBRID_TEST=1 (which installs window.HybridTest, see hybrid-browser.js) and
--marionette, then checks behaviour through HybridTest, HybridHost's debug
state and the test site's request log.
"""
import os
import signal
import time

import pytest

from browserlib import FIREFOX, Browser
from hostlib import HOSTS, ROOT

@pytest.fixture
def browser(request, tmp_path, site):
    for path in (FIREFOX, HOSTS["blink"]):
        if not os.access(path, os.X_OK):
            pytest.skip(f"not built: {path}")
    b = Browser(tmp_path, request.node.name)
    site.reset()
    yield b
    b.quit()


def needs_webkit():
    if not os.access(HOSTS["webkit"], os.X_OK):
        pytest.skip("webkit host isn't built")


# ------------------------------------------------- extension-bridge plumbing --

def test_placeholder_takes_site_identity(browser, site):
    """The blank page under an engine tab carries the site's identity, even
    when its own about:blank load finishes after the identity was applied."""
    i = browser.m.js("return HybridTest.openTab(arguments[0])", site.url("/"))
    browser.wait_tab(i, lambda t: t["url"].startswith(site.base) and not t["loading"], what="Gecko load")
    browser.m.js("HybridTest.switchEngine('blink')")
    browser.wait_tab(i, lambda t: t["engine"] == "blink" and t["identity"] == site.base, what="identity")
    # The race: the placeholder's own about:blank load lands after the
    # identity was applied. Timing decides whether it happens on its own, so
    # make it happen: load a plain about:blank into the placeholder now.
    browser.m.js("""
      const b = gBrowser.tabs[arguments[0]].linkedBrowser;
      b.loadURI(Services.io.newURI('about:blank'), {
        triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
      });""", i)
    time.sleep(2)  # the blank load lands, then the identity must be back
    t = browser.tab(i)
    assert t["identity"] == site.base, f"placeholder lost the site's identity: {t}"
    assert t["reapplied"] == 1, f"re-applied {t['reapplied']} times (looping?)"


def test_failed_probe_is_no_verdict(browser, site):
    i = browser.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/"))
    browser.wait_tab(i, lambda t: t["identity"] == site.base, what="Blink tab with identity")
    # A URL no channel can be made for: the probe must not answer "allow".
    r = browser.m.js_async("HybridTest.probe('http://[::1', 4).then(resolve)")
    assert r.get("noVerdict") is True and not r.get("allow"), r


# ----------------------------------------------------------------- cookies --

ADD_COOKIE = """
const [host, name, value, oa] = arguments;
const ms = Date.now() + 3600 * 1000;  // Firefox 159 stores expiry in ms
Services.cookies.add(host, '/', name, value, false, true, false, ms, oa,
  Ci.nsICookie.SAMESITE_LAX, Ci.nsICookie.SCHEME_HTTP, false);
"""


def test_isolated_cookies_stay_in_firefox(browser, site):
    """Container and partitioned cookies are deliberately not mirrored."""
    browser.m.js(ADD_COOKIE, "127.0.0.1", "session", "container", {"userContextId": 1})
    browser.m.js(ADD_COOKIE, "127.0.0.1", "session", "partitioned",
                 {"partitionKey": "(http,example.org)"})
    browser.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/"))
    view = site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "blink", what="Blink page view")
    assert view["user"] is None, view
    # Control: the same cookie in Firefox's plain jar does reach the engine.
    browser.m.js(ADD_COOKIE, "127.0.0.1", "session", "plain", {})
    time.sleep(1)
    site.reset()
    browser.m.js("BrowserCommands.reload()")
    view = site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "blink", what="reloaded view")
    assert view["user"] == "plain", view


COOKIE_VALUES = """
return Services.cookies.getCookiesFromHost(arguments[0], arguments[1])
  .filter(c => c.name === 'session').map(c => c.value).sort();
"""


def test_container_tab_keeps_to_its_container_in_engines(browser, site):
    """A container tab is another identity. Its engine pages must not get
    the shared jar (they would show the page as whoever is signed in
    outside the container), and what they set stays out of both the shared
    jar and Firefox's."""
    browser.m.js(ADD_COOKIE, "127.0.0.1", "session", "plain", {})
    browser.m.js(ADD_COOKIE, "127.0.0.1", "session", "work", {"userContextId": 1})
    # Control: a tab outside any container gets the shared jar.
    a = browser.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/"))
    view = site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "blink", what="plain Blink view")
    print("plain tab: jar", browser.tab(a)["jar"], "- page saw", view["user"])
    assert browser.tab(a)["jar"] == "normal" and view["user"] == "plain", view

    site.reset()
    b = browser.m.js("return HybridTest.openTab(arguments[0], 'blink', 1)", site.url("/"))
    view = site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "blink", what="container Blink view")
    container = browser.m.js("return gBrowser.tabs[arguments[0]].userContextId", b)
    print("container tab: userContextId", container, "jar", browser.tab(b)["jar"], "- page saw", view["user"])
    assert container == 1, "the test's tab isn't in a container"
    assert browser.tab(b)["jar"] == "container:1", browser.tab(b)
    assert view["user"] is None, f"the container tab's page was given another identity's sign-in: {view}"

    # A sign-in made there stays there.
    browser.m.js("HybridTest.navigate(arguments[0], arguments[1])", b, site.url("/login?u=carol"))
    site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "blink" and e["user"] == "carol",
                  what="sign-in inside the container tab")
    time.sleep(2.5)  # more than two cookie polls
    shared = browser.m.js(COOKIE_VALUES, "127.0.0.1", {})
    in_container = browser.m.js(COOKIE_VALUES, "127.0.0.1", {"userContextId": 1})
    print("Firefox's shared jar:", shared, "- Firefox's container jar:", in_container)
    assert shared == ["plain"] and in_container == ["work"]
    # ...and the plain tab is still who it was.
    site.reset()
    browser.m.js("HybridTest.reload(arguments[0])", a)
    view = site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "blink", what="plain tab reloaded")
    assert view["user"] == "plain", view
    # Typing another address in the container tab keeps it in its jar.
    browser.m.js("HybridTest.navigate(arguments[0], arguments[1])", b, "http://" + site.other + "/")
    time.sleep(1)
    assert browser.tab(b)["jar"] == "container:1", browser.tab(b)


# ------------------------------------------------------- the event reader --

def test_unusable_engine_events_are_dropped(browser, site):
    """An event the shell can't make sense of is dropped, not thrown out of
    the reader: an exception there ends the reading, and with it every
    later event from that engine."""
    i = browser.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/"))
    browser.wait_tab(i, lambda t: t["engine"] == "blink" and not t["loading"], what="Blink tab")
    lines = [
        "@@null", "@@[]", "@@7", '@@"ready"', "@@{}", '@@{"event":7}', '@@{"event":null,"id":1}',
        '@@{"event":"cookies-ready"}', '@@{"event":"cookies-ready","jar":"nope","count":3}',
        '@@{"event":"cookies-ready","jar":"__proto__"}', '@@{"event":"cookies-ready","jar":"constructor"}',
        '@@{"event":"cookies-flushed"}', '@@{"event":"popup"}', '@@{"event":"popup","opener":424242}',
        '@@{"event":"title","id":"x"}', '@@{"event":"closed","id":424242}', "@@{not json",
    ]
    for line in lines:
        # Raises if the handler throws.
        browser.m.js("HybridTest.engineLine('blink', arguments[0])", line)
    st = blink_state(browser)
    print("after", len(lines), "unusable events: failure", st["failure"], "- jars", sorted(st["jars"]))
    assert st["failure"] is None and st["ready"], st
    assert sorted(st["jars"]) == ["normal", "private"], st["jars"]
    assert not browser.m.js("return 'ready' in Object.prototype")
    # The real stream is still read: the tab follows a navigation.
    site.reset()
    browser.m.js("HybridTest.navigate(arguments[0], arguments[1])", i, site.url("/?after=bad-events"))
    site.wait_for(lambda e: e["engine"] == "blink" and e["query"] == "after=bad-events", what="Blink loading a page")
    browser.wait_tab(i, lambda t: "after=bad-events" in t["url"] and not t["loading"], what="tab following it")


# ---------------------------------------------------------------- downloads --

FIREFOX_DOWNLOADS = """
const { Downloads } = ChromeUtils.importESModule('resource://gre/modules/Downloads.sys.mjs');
Downloads.getList(Downloads.PUBLIC).then(list => list.getAll()).then(all => resolve(all.map(d => ({
  path: d.target.path, succeeded: d.succeeded, exists: d.target.exists, size: d.target.size, from: d.source.url,
}))));
"""


def test_engine_download_lands_in_firefoxs_folder_and_list(request, tmp_path, site):
    """A download in a Blink tab is saved where Firefox saves its own, shown
    on the tab, and listed among Firefox's downloads."""
    for path in (FIREFOX, HOSTS["blink"]):
        if not os.access(path, os.X_OK):
            pytest.skip(f"not built: {path}")
    folder = tmp_path / "saved"
    b = Browser(tmp_path, request.node.name,
                prefs=f'user_pref("browser.download.folderList", 2);\nuser_pref("browser.download.dir", "{folder}");\n')
    site.reset()
    try:
        i = b.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/"))
        b.wait_tab(i, lambda t: t["engine"] == "blink" and not t["loading"], what="Blink tab")
        b.m.js("HybridTest.navigate(arguments[0], arguments[1])", i, site.url("/download?name=notes.txt"))
        started = b.m.wait("return HybridTest.downloads().find(d => d.state === 'started')", what="the download to start")
        done = b.m.wait("return HybridTest.downloads().find(d => d.state !== 'started')", what="the download to end")
        print("download:", done, "- bars on the tab:", b.m.js("return HybridTest.downloadBars(arguments[0])", i))
        assert done["state"] == "done" and done["dl"] == started["dl"], done
        assert done["path"] == str(folder / "notes.txt"), done
        assert (folder / "notes.txt").read_text() == "downloaded by blink\n"
        deadline = time.time() + 15
        while True:
            listed = [d for d in b.m.js_async(FIREFOX_DOWNLOADS) if d["path"] == done["path"]]
            if listed or time.time() > deadline:
                break
            time.sleep(0.5)
        print("among Firefox's downloads:", listed)
        assert listed and listed[0]["succeeded"], "the file isn't among Firefox's downloads"
        assert listed[0]["from"] == site.url("/download?name=notes.txt"), listed
        bars = b.m.js("return HybridTest.downloadBars(arguments[0])", i)
        assert bars == [f"hybrid-download-blink-{done['dl']}-done"], bars
    finally:
        b.quit()


# ------------------------------------------------------------- idle engines --

def wait_blink_running(b, running, timeout=25, what=""):
    deadline = time.time() + timeout
    while time.time() < deadline:
        st = blink_state(b)
        if bool(st["running"]) == running and (not running or st["ready"]):
            return st
        time.sleep(0.25)
    raise AssertionError(f"Blink host still {'stopped' if running else 'running'} {what}: {blink_state(b)}")


def test_idle_engine_is_stopped_and_starts_again(request, tmp_path, site):
    """An engine no tab uses is stopped after a while (2 s here, 5 minutes
    otherwise) and started by the next tab that wants it, signed in as
    before. Looking at other tabs doesn't start it, and it isn't stopped
    while it alone holds a separate site's sign-ins."""
    b = start_browser(request, tmp_path, site, {"HYBRID_ENGINE_IDLE_SECS": "2"})
    try:
        b.m.js(ADD_COOKIE, "127.0.0.1", "session", "alice", {})
        i = b.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/"))
        assert site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "blink")["user"] == "alice"
        first = wait_blink_running(b, True)
        assert first["idleSecs"] == 2, first

        # Its only tab leaves: stopped, and not as a crash.
        b.m.js("HybridTest.switchEngine('gecko', null, arguments[0])", i)
        st = wait_blink_running(b, False, what="after its last tab left")
        print("stopped for being idle:", {k: st[k] for k in ("running", "failure", "restarts", "crashes")})
        assert st["failure"] is None and st["restarts"] == 0 and st["crashes"] == 0, st

        # Opening and selecting other tabs leaves it stopped.
        j = b.m.js("return HybridTest.openTab(arguments[0])", site.url("/?gecko=1"))
        b.m.js("HybridTest.selectTab(arguments[0])", i)
        b.m.js("HybridTest.selectTab(arguments[0])", j)
        time.sleep(1.5)
        assert not blink_state(b)["running"], "selecting a tab started the engine"

        # The next Blink tab starts it again, with Firefox's sign-ins.
        site.reset()
        k = b.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/?again=1"))
        view = site.wait_for(lambda e: e["engine"] == "blink" and e["query"] == "again=1", what="Blink tab after the restart")
        second = wait_blink_running(b, True)
        print("started again: pid", first["pid"], "->", second["pid"], "- page saw", view["user"])
        assert view["user"] == "alice" and second["pid"] != first["pid"] and second["restarts"] == 0, (view, second)

        # While it alone holds a separate site's sign-ins, it stays.
        b.m.js("HybridTest.setSeparate('localhost', true)")
        s = b.m.js("return HybridTest.openTab(arguments[0], 'blink')", "http://" + site.other + "/")
        b.wait_tab(s, lambda t: t["jar"] == "site:localhost" and not t["loading"], what="separate site's tab")
        b.m.js("HybridTest.switchEngine('gecko', null, arguments[0])", s)
        b.m.js("HybridTest.switchEngine('gecko', null, arguments[0])", k)
        time.sleep(5)
        st = blink_state(b)
        print("no tabs, but holding:", st["heldJars"], "- running:", st["running"])
        assert st["running"] and st["heldJars"] == ["site:localhost"], st
        # The site is shared again: nothing to hold, so it stops.
        b.m.js("HybridTest.setSeparate('localhost', false)")
        wait_blink_running(b, False, what="after the separate site was shared again")
    finally:
        b.quit()


# --------------------------------------------------------- crash recovery --

def blink_state(browser):
    return browser.host()["engines"]["blink"]


def kill_blink(browser):
    """Kill the Blink host like a crash would; return its pid."""
    pid = blink_state(browser)["pid"]
    assert pid
    os.kill(pid, signal.SIGKILL)
    return pid


def wait_new_blink(browser, old_pid, timeout=30):
    deadline = time.time() + timeout
    while time.time() < deadline:
        st = blink_state(browser)
        if st["ready"] and st["pid"] and st["pid"] != old_pid:
            return st
        time.sleep(0.25)
    raise AssertionError(f"Blink host wasn't restarted: {blink_state(browser)}")


def test_engine_crash_reopens_tabs(browser, site):
    # Signed in inside the engine before the crash.
    i = browser.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/login?u=alice"))
    site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "blink" and e["user"] == "alice")
    before = browser.wait_tab(i, lambda t: t["engine"] == "blink" and not t["loading"], what="Blink tab")
    time.sleep(1.5)  # the engine reports its cookies to Firefox once a second
    site.reset()
    old = kill_blink(browser)
    st = wait_new_blink(browser, old)
    assert st["restarts"] == 1 and st["failure"] is None
    # Reopened in the new process: same tab id, same address, loaded again.
    # ...and still signed in: the new process got Firefox's cookie jar.
    view = site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "blink", what="tab reloaded after the crash")
    assert view["user"] == "alice", view
    after = browser.wait_tab(i, lambda t: not t["loading"], what="reopened tab")
    assert after["engine"] == "blink" and after["id"] == before["id"] and after["url"] == before["url"]
    assert not after["dead"]
    assert "stopped" not in browser.m.js("return HybridTest.engineButton().label")


def test_engine_gives_up_after_three_crashes(browser, site):
    i = browser.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/"))
    browser.wait_tab(i, lambda t: t["engine"] == "blink" and not t["loading"], what="Blink tab")
    pid = kill_blink(browser)
    pid = wait_new_blink(browser, pid)["pid"]
    os.kill(pid, signal.SIGKILL)
    pid = wait_new_blink(browser, pid)["pid"]
    os.kill(pid, signal.SIGKILL)  # third crash within two minutes
    deadline = time.time() + 15
    while time.time() < deadline and not blink_state(browser)["failure"]:
        time.sleep(0.25)
    st = blink_state(browser)
    assert st["failure"] and "3 times" in st["failure"], st
    time.sleep(2)
    assert not blink_state(browser)["running"]  # not restarted again
    assert browser.tab(i)["dead"]
    button = browser.m.js("return HybridTest.engineButton()")
    assert button["failed"] and button["label"] == "Blink · stopped", button


# ------------------------------------------------- sign-ins across engines --

def views(site, engine):
    return [e for e in site.log() if e["path"] == "/" and e["engine"] == engine]


def test_one_tab_through_three_engines_stays_signed_in(browser, site):
    needs_webkit()
    i = browser.m.js("return HybridTest.openTab(arguments[0])", site.url("/login?u=alice"))
    for engine in ("gecko", "blink", "webkit"):
        if engine != "gecko":
            site.reset()
            browser.m.js("HybridTest.switchEngine(arguments[0], null, arguments[1])", engine, i)
        view = site.wait_for(lambda e: e["path"] == "/" and e["engine"] == engine, what=f"{engine} view")
        assert view["user"] == "alice", (engine, view)
        browser.wait_tab(i, lambda t: t["engine"] == engine and not t["loading"], what=f"{engine} tab")


def test_webkit_sign_in_reaches_new_blink_tab(browser, site):
    needs_webkit()
    browser.m.js("return HybridTest.openTab(arguments[0], 'webkit')", site.url("/login?u=wendy"))
    site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "webkit" and e["user"] == "wendy")
    # WebKit -> Firefox: polled once a second.
    browser.m.wait("""return Services.cookies.getCookiesFromHost('127.0.0.1', {})
                        .some(c => c.name === 'session' && c.value === 'wendy')""", what="cookie in Firefox")
    browser.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/"))
    view = site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "blink", what="Blink view")
    assert view["user"] == "wendy"


def test_live_sign_out_relays_from_blink_to_webkit(browser, site):
    needs_webkit()
    browser.m.js(ADD_COOKIE, "127.0.0.1", "session", "alice", {})
    b = browser.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/"))
    w = browser.m.js("return HybridTest.openTab(arguments[0], 'webkit')", site.url("/"))
    site.wait_for(lambda e: e["engine"] == "blink" and e["user"] == "alice", what="Blink signed in")
    site.wait_for(lambda e: e["engine"] == "webkit" and e["user"] == "alice", what="WebKit signed in")
    # Sign out inside the Blink tab while the WebKit tab stays open.
    browser.m.js("HybridTest.navigate(arguments[0], arguments[1])", b, site.url("/logout"))
    browser.m.wait("""return !Services.cookies.getCookiesFromHost('127.0.0.1', {})
                        .some(c => c.name === 'session')""", what="cookie gone from Firefox")
    time.sleep(1)  # Firefox -> WebKit is pushed at once; allow for delivery
    site.reset()
    browser.m.js("HybridTest.reload(arguments[0])", w)
    view = site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "webkit", what="WebKit reload")
    assert view["user"] is None, view


def test_engine_cookie_expiry_units(browser, site):
    """Firefox 159 stores expiry in milliseconds; a cookie from an engine
    (Max-Age=3600) must land about an hour from now, not in 1970 or 50000."""
    browser.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/login?u=alice"))
    expiry = browser.m.wait("""const c = Services.cookies.getCookiesFromHost('127.0.0.1', {})
                                 .find(c => c.name === 'session' && c.value === 'alice');
                               return c && c.expiry""", what="engine cookie in Firefox")
    secs = expiry / 1000 if expiry > 1e11 else expiry
    assert abs(secs - (time.time() + 3600)) < 300, expiry


# ------------------------------------------------------------ private windows --

OPEN_PRIVATE = """
window._hybridPrivate = OpenBrowserWindow({ private: true });
"""
IN_PRIVATE = "const P = window._hybridPrivate; "


def test_private_window_isolation_and_discard(browser, site):
    browser.m.js(ADD_COOKIE, "127.0.0.1", "session", "alice", {})
    browser.m.js(OPEN_PRIVATE)
    browser.m.wait(IN_PRIVATE + "return P.HybridTest && P.HybridTest.isPrivate", what="private window layer")
    browser.m.js(IN_PRIVATE + "P.HybridTest.openTab(arguments[0], 'blink')", site.url("/"))
    view = site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "blink", what="private Blink view")
    assert view["user"] is None  # normal sign-ins don't reach private windows
    # Sign in privately; it must not leak into normal tabs.
    browser.m.js(IN_PRIVATE + "P.HybridTest.navigate(null, arguments[0])", site.url("/login?u=pat"))
    site.wait_for(lambda e: e["path"] == "/" and e["user"] == "pat", what="private sign-in")
    assert browser.m.js("return HybridTest.rules()") == {}
    browser.m.js(IN_PRIVATE + "P.HybridTest.setRule('127.0.0.1', 'blink')")
    assert browser.m.js("return HybridTest.rules()") == {}  # no rules from private windows
    site.reset()
    browser.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/"))
    assert site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "blink")["user"] == "alice"
    # Last private window closes: the private session ends everywhere.
    browser.m.js(IN_PRIVATE + "P.close()")
    browser.m.wait("return !HybridTest.host().engines.blink.jars.private.started", what="private jar ended")
    assert "private session ended" in browser.log_text()
    # A new private window starts empty.
    browser.m.js(OPEN_PRIVATE)
    browser.m.wait(IN_PRIVATE + "return P.HybridTest && P.HybridTest.isPrivate", what="second private window")
    site.reset()
    browser.m.js(IN_PRIVATE + "P.HybridTest.openTab(arguments[0], 'blink')", site.url("/"))
    view = site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "blink", what="new private view")
    assert view["user"] is None, view  # "pat" was discarded with the session


# ---------------------------------------------------------------- site rules --

def test_site_rule_opens_site_in_its_engine(browser, site):
    needs_webkit()
    browser.m.js("HybridTest.setRule('127.0.0.1', 'webkit')")
    assert browser.m.js("return HybridTest.rules()") == {"127.0.0.1": "webkit"}
    i = browser.m.js("return HybridTest.openTab(arguments[0])", site.url("/"))  # a Gecko load
    browser.wait_tab(i, lambda t: t["engine"] == "webkit", what="rule switching the tab to WebKit")
    view = site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "webkit", what="WebKit view")
    assert view
    # Choosing Gecko for the site in this tab sticks (no bounce back).
    browser.m.js("HybridTest.switchEngine('gecko', null, arguments[0])", i)
    browser.wait_tab(i, lambda t: t["engine"] == "gecko" and not t["loading"], what="back to Gecko")
    time.sleep(1.5)
    assert browser.tab(i)["engine"] == "gecko"
    browser.m.js("HybridTest.setRule('127.0.0.1', null)")
    assert browser.m.js("return HybridTest.rules()") == {}


# ------------------------------------------------------------ separate sites --

def session_in_firefox(browser, host):
    return browser.m.js("""return Services.cookies.getCookiesFromHost(arguments[0], {})
                             .filter(c => c.name === 'session').map(c => c.value)""", host)


def test_separate_site_keeps_sign_ins_apart(browser, site):
    """127.0.0.1 is kept separate; localhost (same server, another site) is the control."""
    other = "http://" + site.other + "/"
    browser.m.js(ADD_COOKIE, "127.0.0.1", "session", "alice", {})
    browser.m.js(ADD_COOKIE, "localhost", "session", "lou", {})
    shared = browser.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/"))
    assert site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "blink")["user"] == "alice"

    # Turning it on reopens the open tab in a jar of its own, signed out.
    site.reset()
    browser.m.js("HybridTest.setSeparate('127.0.0.1', true)")
    assert browser.m.js("return HybridTest.separateSites()") == ["127.0.0.1"]
    browser.wait_tab(shared, lambda t: t["jar"] == "site:127.0.0.1", what="tab in the site's own jar")
    view = site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "blink", what="reopened view")
    assert view["user"] is None, view

    # A sign-in there stays there: Firefox keeps alice.
    browser.m.js("HybridTest.navigate(arguments[0], arguments[1])", shared, site.url("/login?u=sam"))
    site.wait_for(lambda e: e["path"] == "/" and e["user"] == "sam", what="separate sign-in")
    time.sleep(2.5)  # more than two cookie polls
    assert session_in_firefox(browser, "127.0.0.1") == ["alice"]

    # Firefox's change to that site doesn't reach the engine either.
    browser.m.js(ADD_COOKIE, "127.0.0.1", "session", "mallory", {})
    time.sleep(1)
    site.reset()
    second = browser.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/"))
    assert browser.tab(second)["jar"] == "site:127.0.0.1"
    assert site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "blink")["user"] == "sam"

    # Other sites are still shared, in the same window.
    o = browser.m.js("return HybridTest.openTab(arguments[0], 'blink')", other)
    assert browser.tab(o)["jar"] == "normal"
    view = site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "blink" and e["user"] == "lou",
                         what="control site signed in")
    assert view

    # Typing a shared site's address in a separate tab moves it to the shared jar.
    browser.m.js("HybridTest.navigate(arguments[0], arguments[1])", second, other)
    browser.wait_tab(second, lambda t: t["jar"] == "normal", what="tab back in the shared jar")

    # Turning it off: tabs reopen shared, with Firefox's sign-in, and the
    # site's own jar is forgotten.
    site.reset()
    browser.m.js("HybridTest.setSeparate('127.0.0.1', false)")
    browser.wait_tab(shared, lambda t: t["jar"] == "normal", what="tab back in the shared jar")
    view = site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "blink" and e["user"] is not None
                         and e["host"].startswith("127.0.0.1"), what="shared view")
    assert view["user"] == "mallory", view
    deadline = time.time() + 10
    # The console quotes each argument: "Blink forgot separate jar" "site:127.0.0.1"
    while 'forgot separate jar" "site:127.0.0.1"' not in browser.log_text():
        assert time.time() < deadline, "the site's own jar was never ended"
        time.sleep(0.25)


def test_separate_site_setting_is_not_recorded_from_private_windows(browser, site):
    browser.m.js(OPEN_PRIVATE)
    browser.m.wait(IN_PRIVATE + "return P.HybridTest && P.HybridTest.isPrivate", what="private window layer")
    browser.m.js(IN_PRIVATE + "P.HybridTest.setSeparate('127.0.0.1', true)")
    assert browser.m.js("return HybridTest.separateSites()") == []
    # A site made separate elsewhere is separate in private windows too, in
    # a private jar of its own.
    browser.m.js("HybridTest.setSeparate('127.0.0.1', true)")
    i = browser.m.js(IN_PRIVATE + "return P.HybridTest.openTab(arguments[0], 'blink')", site.url("/"))
    browser.m.wait(IN_PRIVATE + "return P.HybridTest.tabs()[arguments[0]].jar === 'private-site:127.0.0.1'",
                   i, what="private separate jar")


# ------------------------------------------------------------ uBlock Origin --

UBLOCK = os.path.join(ROOT, "third_party/test-addons/ublock-origin.xpi")


def test_ublock_origin_filters_blink_tab(browser, site):
    """uBlock Origin, a real Firefox extension, decides a Blink tab's
    requests through the extension bridge: its stand-in for the ad script
    is served, and DoubleClick is blocked."""
    if not os.path.exists(UBLOCK):
        pytest.skip("run: scripts/deps.py fetch-test-addons")
    browser.m.install_addon(UBLOCK)
    browser.m.wait("return HybridTest.host().bridgeActive", what="bridge to notice the extension")
    i = browser.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/"))
    browser.wait_tab(i, lambda t: t["identity"] == site.base, what="Blink tab with identity")
    # uBlock Origin loads its filter lists after installing; until then it
    # lets everything through. Ask through the bridge until it blocks.
    deadline = time.time() + 60
    verdict = None
    while time.time() < deadline:
        verdict = browser.m.js_async(
            "HybridTest.probe('https://ad.doubleclick.net/ddm/ad/probe;sz=1x1', 4).then(resolve)")
        if verdict.get("block"):
            break
        time.sleep(0.5)
    assert verdict and verdict.get("block"), f"uBlock Origin never blocked through the bridge: {verdict}"
    browser.m.js("HybridTest.navigate(arguments[0], arguments[1])", i, site.url("/ads-test"))
    standin = site.report("standin", timeout=40)
    assert standin == "true", "uBlock Origin's stand-in for adsbygoogle.js wasn't served"
    t = browser.wait_tab(i, lambda t: any("doubleclick.net" in b["url"] for b in t["blockedLog"]),
                         what="DoubleClick blocked")
    dc = [b for b in t["blockedLog"] if "doubleclick.net" in b["url"]]
    assert dc[0]["reason"] == "extension", t["blockedLog"]
    # The real adsbygoogle.js would also define adsbygoogle.loaded, so check
    # the engine served a body uBlock Origin substituted, not the real file.
    ads = [b for b in t["blockedLog"] if "adsbygoogle.js" in b["url"]]
    assert ads and ads[0]["reason"] == "replaced by an extension", t["blockedLog"]


# ------------------------------------------------------------------- naming --

def test_old_profile_folder_is_migrated(tmp_path, site):
    """Earlier versions kept the profile in hybrid-browser/; the launcher
    moves it to hybridfox/ before Firefox starts."""
    from browserlib import Browser as B
    b = B(tmp_path, "test_old_profile_folder_is_migrated", profile_dirname="hybrid-browser")
    try:
        assert (b.data / "hybridfox" / "firefox-profile" / "user.js").exists()
        assert not (b.data / "hybrid-browser").exists()
        assert "moved your profile" in b.log_text()
    finally:
        b.quit()


# ------------------------------------------- Firefox's protections in engines --
# Firefox ships local test lists ("moztest-*") with these entries, so no
# network is needed for the verdicts.

def test_safe_browsing_sends_unsafe_page_to_gecko(browser, site):
    # Marionette's "recommended preferences" turn Safe Browsing off in any
    # browser it drives; HybridFox follows Firefox's settings, so turn it on.
    browser.m.js("""for (const n of ['phishing', 'malware'])
                      Services.prefs.setBoolPref(`browser.safebrowsing.${n}.enabled`, true);""")
    i = browser.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/"))
    browser.wait_tab(i, lambda t: t["engine"] == "blink" and not t["loading"], what="Blink tab")
    browser.m.js("HybridTest.navigate(arguments[0], 'http://itisatrap.org/firefox/its-a-trap.html')", i)
    # Firefox's own warning page explains the danger, so the tab moves to Gecko.
    browser.wait_tab(i, lambda t: t["engine"] == "gecko" and "its-a-trap" in (t["url"] or ""),
                     what="tab moved to Gecko, on the flagged page")
    assert "Safe Browsing blocked" in browser.log_text()


def test_tracking_protection_blocks_trackers_in_blink(browser, site):
    browser.m.js("Services.prefs.setBoolPref('privacy.trackingprotection.enabled', true)")
    i = browser.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/tracker-test"))
    t = browser.wait_tab(i, lambda t: any("itisatracker.org" in b["url"] for b in t["blockedLog"]),
                         what="test tracker blocked")
    hit = next(b for b in t["blockedLog"] if "itisatracker.org" in b["url"])
    assert hit["reason"] == "tracking", hit
    assert not any("example.org" in b["url"] for b in t["blockedLog"])  # not a tracker
    assert " blocked" in browser.m.js("return HybridTest.engineButton().label")


def test_private_jars_follow_the_private_window_setting(browser):
    """Firefox has a tracking-protection setting of its own for private
    windows. Every jar of a private window follows it: the private jar, and
    the separate sites' private jars ("private-site:...")."""
    browser.m.js("""Services.prefs.setBoolPref('privacy.trackingprotection.enabled', false);
                    Services.prefs.setBoolPref('privacy.trackingprotection.pbmode.enabled', true);""")
    ask = """HybridTest.classify({kind: 'resource', url: 'https://itisatracker.org/pixel.gif',
                                  top: 'https://example.com/', jar: arguments[0]}).then(resolve)"""
    jars = ["normal", "site:example.com", "container:1", "private", "private-site:example.com"]
    # Firefox loads its test lists a moment after it starts.
    deadline = time.time() + 20
    while True:
        got = {jar: browser.m.js_async(ask, jar) for jar in jars}
        if got["private"] or time.time() > deadline:
            break
        time.sleep(0.5)
    print("verdicts with tracking protection on in private windows only:", got)
    assert got["private"] == "tracking", got
    assert got["private-site:example.com"] == "tracking", got
    assert got["normal"] == "" and got["site:example.com"] == "" and got["container:1"] == "", got


# ----------------------------------------------------------------- browser UI --

def test_refusal_bar_offers_chromium(browser, site):
    i = browser.m.js("return HybridTest.openTab(arguments[0])", site.url("/unsupported"))
    browser.m.wait("""const b = gBrowser.tabs[arguments[0]].linkedBrowser;
                      return !!gBrowser.getNotificationBox(b).getNotificationWithValue('hybrid-compat')""", i,
                   what="'may not support Firefox' bar")


def test_engine_zoom_uses_firefox_steps(browser, site):
    i = browser.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/red"))
    browser.wait_tab(i, lambda t: t["engine"] == "blink" and not t["loading"], what="Blink tab")
    # The tests run Chromium without its sandbox, and the button says so.
    browser.m.js("FullZoom.enlarge()")
    assert browser.m.js("return HybridTest.engineButton().label") == "Blink 110% · no sandbox"
    browser.m.js("FullZoom.reset()")
    assert browser.m.js("return HybridTest.engineButton().label") == "Blink · no sandbox"


@pytest.mark.parametrize("engine", ["blink", "webkit"])
def test_engine_button_says_sandbox_is_off(browser, site, engine):
    """The launcher's warning about Chromium's sandbox only reaches a
    terminal; the engine button repeats what the engine itself reported.
    (browserlib.py starts the browser with HYBRID_NO_SANDBOX=1 and
    HYBRID_WEBKIT_SANDBOX=0.)"""
    if engine == "webkit":
        needs_webkit()
    i = browser.m.js("return HybridTest.openTab(arguments[0], arguments[1])", site.url("/"), engine)
    browser.wait_tab(i, lambda t: t["engine"] == engine and not t["loading"], what=f"{engine} tab")
    assert browser.host()["engines"][engine]["sandbox"] is False
    button = browser.m.js("return HybridTest.engineButton()")
    label = {"blink": "Blink", "webkit": "WebKit"}[engine]
    assert button["label"] == f"{label} · no sandbox", button
    assert "sandbox is off" in button["tooltip"], button
    # A Gecko tab's button doesn't mention it.
    browser.m.js("HybridTest.openTab(arguments[0])", site.url("/"))
    assert browser.m.js("return HybridTest.engineButton().label") == "Gecko"


# ---------------------------------------------------------- comparing engines --

def views(site, query, path="/"):
    """{engine: how often it asked for path?query}."""
    seen = {}
    for e in site.log():
        if e["path"] == path and e["query"] == query:
            seen[e["engine"]] = seen.get(e["engine"], 0) + 1
    return seen


def wait_views(site, query, engines, at_least=1, path="/", timeout=30):
    deadline = time.time() + timeout
    while time.time() < deadline:
        seen = views(site, query, path)
        if all(seen.get(e, 0) >= at_least for e in engines):
            return seen
        time.sleep(0.1)
    raise AssertionError(f"not every engine loaded {path}?{query} {at_least}x: {views(site, query, path)}")


def start_compare(browser, site, query="n=1"):
    """A Gecko tab on /?query, compared: returns {engine: tab index}."""
    i = browser.m.js("return HybridTest.openTab(arguments[0])", site.url("/?" + query))
    browser.wait_tab(i, lambda t: t["url"] == site.url("/?" + query) and not t["loading"], what="Gecko tab")
    members = browser.m.js("return HybridTest.compare(arguments[0])", i)
    engines = engines_built()
    assert len(members) == len(engines), (members, engines)
    wait_views(site, query, engines)
    by_engine = {}
    for k in members:
        t = browser.wait_tab(k, lambda t: not t["loading"] and t["url"] == site.url("/?" + query),
                             what=f"member {k} settled")
        by_engine[t["engine"]] = k
    assert sorted(by_engine) == sorted(engines), by_engine
    return by_engine


def test_compare_opens_the_page_in_every_engine(browser, site):
    tabs = start_compare(browser, site)
    members = sorted(tabs.values())
    for k in members:
        assert browser.tab(k)["compare"] == members
    assert browser.tab(tabs["gecko"])["selected"]  # the others open in the background


def test_selected_compare_tab_leads_the_others(browser, site):
    tabs = start_compare(browser, site)
    engines = engines_built()
    browser.m.js("HybridTest.navigate(arguments[0], arguments[1])", tabs["gecko"], site.url("/?n=2"))
    wait_views(site, "n=2", engines)
    browser.m.js("HybridTest.selectTab(arguments[0])", tabs["blink"])
    browser.m.js("HybridTest.navigate(arguments[0], arguments[1])", tabs["blink"], site.url("/?n=3"))
    wait_views(site, "n=3", engines)
    for k in tabs.values():
        browser.wait_tab(k, lambda t: t["url"] == site.url("/?n=3"), what=f"tab {k} on n=3")


def test_background_compare_tab_does_not_lead(browser, site):
    tabs = start_compare(browser, site)
    browser.m.js("HybridTest.navigate(arguments[0], arguments[1])", tabs["blink"], site.url("/?n=4"))
    wait_views(site, "n=4", ["blink"])
    time.sleep(2)
    assert set(views(site, "n=4")) == {"blink"}, views(site, "n=4")


def test_reload_in_a_compare_tab_reloads_the_others(browser, site):
    tabs = start_compare(browser, site)
    engines = engines_built()
    before = views(site, "n=1")
    browser.m.js("HybridTest.reload(arguments[0])", tabs["gecko"])

    def reloaded_everywhere():
        now = views(site, "n=1")
        assert all(now.get(e, 0) > before[e] for e in engines), f"not reloaded everywhere: {before} -> {now}"
    eventually(reloaded_everywhere, timeout=30)
    time.sleep(1)  # and only once
    after = views(site, "n=1")
    assert all(after[e] == before[e] + 1 for e in engines), (before, after)


def test_engines_redirected_apart_do_not_chase_each_other(browser, site):
    """Each engine lands on its own page (/?e=engine). Only the selected tab
    leads, so the others stay where their redirect took them instead of
    sending each other back and forth."""
    tabs = start_compare(browser, site)
    engines = engines_built()
    browser.m.js("HybridTest.navigate(arguments[0], arguments[1])", tabs["gecko"], site.url("/by-engine"))
    wait_views(site, "", engines, path="/by-engine")
    time.sleep(3)
    seen = views(site, "", "/by-engine")
    assert all(n == 1 for n in seen.values()), seen
    for e, k in tabs.items():
        if e != "gecko":
            browser.wait_tab(k, lambda t: t["url"] == site.url(f"/?e={e}") and not t["loading"],
                             what=f"{e} tab on its own page")


def test_closing_compare_tabs_dissolves_the_group(browser, site):
    tabs = start_compare(browser, site)
    members = sorted(tabs.values())
    if len(members) == 3:
        browser.m.js("gBrowser.removeTab(gBrowser.tabs[arguments[0]])", members[2])
        members = members[:2]
        assert browser.tab(members[0])["compare"] == members
    browser.m.js("gBrowser.removeTab(gBrowser.tabs[arguments[0]])", members[1])
    assert browser.tab(members[0])["compare"] is None


def test_stop_comparing_unlinks_the_tabs(browser, site):
    tabs = start_compare(browser, site)
    browser.m.js("HybridTest.stopComparing(arguments[0])", tabs["gecko"])
    assert all(browser.tab(k)["compare"] is None for k in tabs.values())
    browser.m.js("HybridTest.navigate(arguments[0], arguments[1])", tabs["gecko"], site.url("/?n=5"))
    wait_views(site, "n=5", ["gecko"])
    time.sleep(2)
    assert set(views(site, "n=5")) == {"gecko"}, views(site, "n=5")


# --------------------------------------------------------------- page problems --

def has_problem(t, kind, **want):
    return any(p["kind"] == kind and all((v in p[k]) if isinstance(v, str) else p[k] == v for k, v in want.items())
               for p in t["problems"])


def page_problems_listed(t):
    return (has_problem(t, "error", text="boom-uncaught")
            and has_problem(t, "error", text="boom-console")
            and has_problem(t, "request", url="/missing.png", status=404)
            and has_problem(t, "request", url="/missing.json", status=404))


def test_gecko_tab_collects_page_problems(browser, site):
    """Gecko tabs list their page's problems too (from Firefox's console and
    finished requests), so a compared page has a column per engine."""
    i = browser.m.js("return HybridTest.openTab(arguments[0])", site.url("/problems"))
    t = browser.wait_tab(i, page_problems_listed, what="the page's problems in the Gecko tab")
    print(f"gecko problems: {t['problems']}")  # shown with pytest -rP
    urls = [p["url"] for p in t["problems"] if p["kind"] == "request"]
    assert len(urls) == len(set(urls)), f"a failed address listed twice: {urls}"
    assert "problem" in browser.m.js("return HybridTest.engineButton().label")


@pytest.mark.parametrize("engine", ["gecko", "blink"])
def test_problems_clear_on_navigation(browser, site, engine):
    i = browser.m.js("return HybridTest.openTab(arguments[0], arguments[1])", site.url("/problems"),
                     None if engine == "gecko" else engine)
    browser.wait_tab(i, page_problems_listed, what="the page's problems")
    browser.m.js("HybridTest.navigate(arguments[0], arguments[1])", i, site.url("/red"))
    browser.wait_tab(i, lambda t: t["url"] == site.url("/red") and not t["loading"] and not t["problems"],
                     what="problems gone with the page")
    assert "problem" not in browser.m.js("return HybridTest.engineButton().label")


def test_compare_group_shows_problems_by_engine(browser, site):
    i = browser.m.js("return HybridTest.openTab(arguments[0])", site.url("/problems"))
    browser.wait_tab(i, lambda t: t["url"] == site.url("/problems") and not t["loading"], what="Gecko tab")
    members = browser.m.js("return HybridTest.compare(arguments[0])", i)
    engines = engines_built()
    assert len(members) == len(engines)
    for k in members:
        browser.wait_tab(k, page_problems_listed, what=f"problems in member {k}")
    panel = browser.m.js("return HybridTest.problemsPanel(arguments[0])", i)
    assert [s["engine"] for s in panel["sections"]] == engines, panel
    for s in panel["sections"]:
        assert any("boom-uncaught" in e for e in s["entries"]), s
        assert any("/missing.png" in e for e in s["entries"]), s
        assert "failed request" in s["heading"], s


def test_problem_text_is_never_markup(browser, site):
    """An error message is the page's to choose. It is shown as text."""
    i = browser.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/problems-markup"))
    browser.wait_tab(i, lambda t: has_problem(t, "error", text="<img src=x"), what="the error")
    panel = browser.m.js("return HybridTest.problemsPanel(arguments[0])", i)
    assert panel["markup"] == 0, panel
    assert any("<img src=x onerror=alert(1)>" in e for e in panel["sections"][0]["entries"]), panel


# ------------------------------------------- addresses a page chooses --
# A page decides its icon's address, what a popup opens and (through the
# engine) what address the tab reports. Firefox's side acts on those with
# its own authority, so it must only ever take web addresses from them.
# The tests hand the window engine events directly (HybridTest.hostEvent).

LOCAL_FILE = "file:///etc/hostname"


def blink_tab(browser, site, path="/red"):
    i = browser.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url(path))
    return i, browser.wait_tab(i, lambda t: t["engine"] == "blink" and not t["loading"], what="Blink tab")


def test_page_cannot_make_firefox_fetch_a_local_file_as_its_icon(browser, site):
    i, t = blink_tab(browser, site)
    time.sleep(1)  # the page's real icon, if any, is in
    before = browser.m.js("return HybridTest.icon(arguments[0])", i)
    for url in (LOCAL_FILE, "chrome://branding/content/icon64.png", "data:text/html,<b>x</b>"):
        browser.m.js("HybridTest.hostEvent({event: 'favicon', engine: 'blink', id: arguments[0], url: arguments[1]})",
                     t["id"], url)
    time.sleep(1.5)
    assert browser.m.js("return HybridTest.icon(arguments[0])", i) == before


def test_popup_asking_for_a_local_file_gets_a_blank_tab(browser, site):
    i, t = blink_tab(browser, site)
    count = len(browser.tabs())
    browser.m.js("""HybridTest.hostEvent({event: 'popup', engine: 'blink', id: 990001, opener: arguments[0],
                                          url: arguments[1], background: true})""", t["id"], LOCAL_FILE)
    tabs = browser.tabs()
    assert len(tabs) == count + 1
    popup = next(x for x in tabs if x["id"] == 990001)
    assert popup["url"] == "about:blank", popup


def test_engine_reported_local_file_is_not_opened_in_gecko(browser, site):
    """Switching to Gecko loads the tab's address with Firefox's authority.
    An address the engine reported is only taken if it is a web address."""
    i, t = blink_tab(browser, site)
    browser.m.js("HybridTest.hostEvent({event: 'url', engine: 'blink', id: arguments[0], url: arguments[1]})",
                 t["id"], LOCAL_FILE)
    browser.m.js("HybridTest.switchEngine('gecko', null, arguments[0])", i)
    after = browser.wait_tab(i, lambda t: t["engine"] == "gecko" and not t["loading"], what="tab back in Gecko")
    time.sleep(1)
    assert not browser.tab(i)["url"].startswith("file:"), browser.tab(i)


# ---------------------------------------------------- missing-sandbox bar --

def start_browser(request, tmp_path, site, env):
    for path in (FIREFOX, HOSTS["blink"]):
        if not os.access(path, os.X_OK):
            pytest.skip(f"not built: {path}")
    b = Browser(tmp_path, request.node.name, env=env)
    site.reset()
    return b


@pytest.fixture
def asking_browser(request, tmp_path, site):
    """A browser that asks before the first tab of an engine without its
    sandbox (the tests run Chromium without one)."""
    b = start_browser(request, tmp_path, site, {"HYBRID_ALLOW_NO_SANDBOX": "0"})
    yield b
    b.quit()


def no_sandbox_bar(b, index, engine):
    def shown():
        bars = b.m.js("return HybridTest.noSandboxBars()")
        return next((x for x in bars if x["index"] == index and x["engine"] == engine and x["shown"]), None)
    deadline = time.time() + 30
    while time.time() < deadline:
        bar = shown()
        if bar:
            return bar
        time.sleep(0.2)
    raise AssertionError(f"no missing-sandbox bar for tab {index}: {b.m.js('return HybridTest.noSandboxBars()')}")


def test_first_unsandboxed_tab_asks_once(asking_browser, site):
    b = asking_browser
    i = b.m.js("return HybridTest.openTab(arguments[0])", site.url("/?n=1"))
    b.wait_tab(i, lambda t: t["url"] == site.url("/?n=1") and not t["loading"], what="Gecko tab")
    b.m.js("HybridTest.switchEngine('blink', null, arguments[0])", i)
    no_sandbox_bar(b, i, "blink")
    time.sleep(1)
    assert b.tab(i)["engine"] == "gecko"
    assert not [e for e in site.log() if e["engine"] == "blink"], "Blink loaded the page before the user agreed"
    assert b.host()["engines"]["blink"]["noSandboxAccepted"] is False
    buttons = b.m.js("return HybridTest.barButtons(arguments[0], 'hybrid-no-sandbox-blink')", i)
    assert buttons["labels"] == ["Open Anyway"], buttons
    assert b.m.js("return HybridTest.clickBarButton(arguments[0], 'hybrid-no-sandbox-blink', 'Open Anyway')", i)
    b.wait_tab(i, lambda t: t["engine"] == "blink" and not t["loading"], what="tab moved to Blink")
    site.wait_for(lambda e: e["engine"] == "blink" and e["query"] == "n=1", what="Blink loading the page")
    assert not b.m.js("return HybridTest.noSandboxBars()")
    # Agreed once: the next Blink tab opens without asking.
    j = b.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/?n=2"))
    site.wait_for(lambda e: e["engine"] == "blink" and e["query"] == "n=2", what="second Blink tab")
    assert not b.m.js("return HybridTest.noSandboxBars()")
    assert b.tab(j)["engine"] == "blink"


def test_site_rule_waits_for_the_sandbox_answer(asking_browser, site):
    b = asking_browser
    b.m.js("HybridTest.setRule('127.0.0.1', 'blink')")
    i = b.m.js("return HybridTest.openTab('about:blank')")
    b.m.js("HybridTest.navigate(arguments[0], arguments[1])", i, site.url("/?n=3"))
    no_sandbox_bar(b, i, "blink")
    assert b.tab(i)["engine"] == "gecko"
    b.m.js("HybridTest.openAnyway('blink')")
    b.wait_tab(i, lambda t: t["engine"] == "blink" and not t["loading"], what="tab moved to Blink")
    site.wait_for(lambda e: e["engine"] == "blink" and e["query"] == "n=3", what="Blink loading the page")


def test_sandboxed_webkit_tab_opens_without_asking(request, tmp_path, site):
    """Where bubblewrap can sandbox WebKit, there is nothing to ask, and the
    engine button has no "no sandbox" in it."""
    needs_webkit()
    b = start_browser(request, tmp_path, site, {"HYBRID_ALLOW_NO_SANDBOX": "0", "HYBRID_WEBKIT_SANDBOX": "auto"})
    try:
        i = b.m.js("return HybridTest.openTab(arguments[0], 'webkit')", site.url("/?n=4"))
        deadline = time.time() + 30
        while time.time() < deadline:
            if b.m.js("return HybridTest.noSandboxBars()"):
                pytest.skip("bubblewrap can't make a sandbox on this machine")
            if b.tab(i)["engine"] == "webkit":
                break
            time.sleep(0.2)
        b.wait_tab(i, lambda t: t["engine"] == "webkit" and not t["loading"], what="WebKit tab")
        site.wait_for(lambda e: e["engine"] == "webkit" and e["query"] == "n=4", what="WebKit loading the page")
        assert b.host()["engines"]["webkit"]["sandbox"] is True
        assert b.m.js("return HybridTest.engineButton().label") == "WebKit"
    finally:
        b.quit()


def test_engine_visits_go_to_firefox_history(browser, site):
    url = site.url("/red")
    browser.m.js("return HybridTest.openTab(arguments[0], 'blink')", url)
    browser.m.wait("""const [url] = arguments;
                      window._h = window._h || {};
                      PlacesUtils.history.fetch(url).then(v => { window._h[url] = !!v; });
                      return window._h[url]""", url, what="visit in Firefox's history")


# ------------------------------------------------------------------ stress --

def eventually(check, timeout=15):
    """Retry |check| until it stops raising AssertionError."""
    deadline = time.time() + timeout
    while True:
        try:
            return check()
        except AssertionError:
            if time.time() > deadline:
                raise
            time.sleep(0.2)


def stress_seed():
    """The seed of a random sequence: HYBRID_STRESS_SEED, or a new one each
    run, so the suite doesn't replay one sequence for ever. Printed, so any
    run can be repeated."""
    import random
    seed = int(os.environ.get("HYBRID_STRESS_SEED") or random.SystemRandom().randrange(1, 10 ** 9))
    print(f"stress seed: {seed} (HYBRID_STRESS_SEED={seed} repeats this sequence)")
    return seed


def engines_built():
    return ["gecko", "blink"] + (["webkit"] if os.access(HOSTS["webkit"], os.X_OK) else [])


# Runs a burst of operations in one script, so they start in the same tick
# and overlap. Tabs are named by their position when the burst starts (T),
# looked up again for each operation, since an open can shift positions.
BURST = """
const T = [...gBrowser.tabs];
const at = k => gBrowser.tabs.indexOf(T[k]);
const errors = [];
for (const op of arguments[0]) {
  try {
    if (op.op === "switch") HybridTest.switchEngine(op.engine, null, at(op.k));
    else if (op.op === "navigate") HybridTest.navigate(at(op.k), op.url);
    else if (op.op === "reload") HybridTest.reload(at(op.k));
    else if (op.op === "select") HybridTest.selectTab(at(op.k));
    else if (op.op === "open") HybridTest.openTab(op.url, op.engine === "gecko" ? null : op.engine);
    else if (op.op === "close") gBrowser.removeTab(T[op.k]);
  } catch (e) {
    errors.push(op.op + ": " + e);
  }
}
return errors;
"""


def test_overlapping_tab_operations_leave_the_browser_whole(browser, site):
    """Fires 3 to 5 tab operations at once (switch engine, navigate,
    reload, select, open, close), waits for the browser to settle, and
    checks it is still whole: the right number of tabs, engine tab ids
    unique and exactly the ones HybridHost tracks, nothing dead, failed or
    stuck in a queue, one tab selected, and only its engine view shown.
    Every fifth round, and at the end, each tab must still load a page in
    the engine it says it is on.

    Which engine or address a tab ends on isn't checked: a switch asked for
    while another is under way on the tab is dropped on purpose, and a
    navigation fired mid-switch may be lost. The sequence comes from
    HYBRID_STRESS_SEED (a new one each run, printed, unless set);
    HYBRID_RACE_ROUNDS (default 15) sets its length. A failure names the seed
    and every burst so far."""
    import random
    seed = stress_seed()
    rounds = int(os.environ.get("HYBRID_RACE_ROUNDS", "15"))
    rng = random.Random(seed)
    engines = engines_built()
    m = browser.m
    numbers = iter(range(1, 10 ** 6))
    bursts = []

    def page():
        return site.url(f"/?n={next(numbers)}")

    def snapshot():
        return [(t["engine"], t["id"], t["url"], t["loading"], t["selected"], t["visible"], t["dead"])
                for t in browser.tabs()]

    def settle():
        def quiet():
            first = snapshot()
            time.sleep(0.5)
            second = snapshot()
            assert first == second, "tabs still changing"
            assert not any(t[3] for t in second), f"a tab is still loading: {second}"
            for name in engines[1:]:
                assert browser.host()["engines"][name]["pending"] == 0, f"{name} has queued commands"
        eventually(quiet, timeout=45)

    def whole(expected_count):
        tabs = browser.tabs()
        assert len(tabs) == expected_count, (len(tabs), expected_count)
        assert sum(1 for t in tabs if t["selected"]) == 1, tabs
        engine_tabs = [t for t in tabs if t["engine"] != "gecko"]
        ids = {t["id"]: t["engine"] for t in engine_tabs}
        assert len(ids) == len(engine_tabs), f"engine tab ids repeat: {tabs}"
        assert all(t["id"] is None for t in tabs if t["engine"] == "gecko"), tabs
        host = browser.host()
        assert {t["id"]: t["engine"] for t in host["tabs"]} == ids, (host["tabs"], ids)
        for name in engines[1:]:
            state = host["engines"][name]
            assert state["failure"] is None and state["pending"] == 0, (name, state)
        for t in tabs:
            assert not t["dead"], t
            if t["engine"] != "gecko":
                assert t["visible"] == t["selected"], f"engine view shown for the wrong tab: {t}"

    def alive():
        for i, t in enumerate(browser.tabs()):
            url = page()
            m.js("HybridTest.navigate(arguments[0], arguments[1])", i, url)
            query = url.split("?", 1)[1]
            site.wait_for(lambda e: e["path"] == "/" and e["query"] == query and e["engine"] == t["engine"],
                          what=f"tab {i} loading a page in {t['engine']}")
            browser.wait_tab(i, lambda now: now["url"] == url and not now["loading"], what=f"tab {i} settled")

    try:
        # Four settled tabs on mixed engines (the first is the window's own).
        m.js("HybridTest.navigate(0, arguments[0])", page())
        for engine in [rng.choice(engines) for _ in range(3)]:
            m.js("return HybridTest.openTab(arguments[0], arguments[1])", page(),
                 None if engine == "gecko" else engine)
        settle()
        count = 4
        whole(count)

        for r in range(rounds):
            ops = []
            opened = 0
            for _ in range(rng.randint(3, 5)):
                name = rng.choices(["switch", "navigate", "reload", "select", "open"], weights=[5, 3, 2, 2, 2])[0]
                if name == "open" and count + opened >= 6:
                    name = "switch"
                k = rng.randrange(count)  # a tab that existed when the burst started
                if name == "switch":
                    ops.append({"op": "switch", "k": k, "engine": rng.choice(engines)})
                elif name == "navigate":
                    ops.append({"op": "navigate", "k": k, "url": page()})
                elif name in ("reload", "select"):
                    ops.append({"op": name, "k": k})
                else:
                    ops.append({"op": "open", "url": page(), "engine": rng.choice(engines)})
                    opened += 1
            closed = 0
            if count + opened > 2 and rng.random() < 0.4:
                ops.append({"op": "close", "k": rng.randrange(count)})  # last, so earlier ops see it
                closed = 1
            bursts.append(ops)
            errors = m.js(BURST, ops)
            assert not errors, errors
            count += opened - closed
            settle()
            whole(count)
            if (r + 1) % 5 == 0:
                alive()
                settle()
        alive()
    except AssertionError as e:
        raise AssertionError(f"seed {seed}, bursts {bursts}: {e}") from e



def test_random_tab_operations_keep_the_browser_consistent(browser, site):
    """Opens, closes, selects, navigates, reloads and switches the engine of
    tabs at random, and crashes Blink once along the way. After every step
    the browser's picture must be whole: each tab is on the engine and
    address it should be, the page was really loaded by that engine (the
    test site saw it ask), engine tab ids are unique and are exactly the
    ones HybridHost tracks, no tab is dead and no engine has given up or has
    commands stuck in its queue. At the end a sign-in made in one tab must
    show in all the others.

    Each step waits for the one before, so this finds states that go wrong,
    not races between overlapping operations. The sequence comes from a
    seed, a new one each run (printed) unless HYBRID_STRESS_SEED sets it;
    HYBRID_STRESS_STEPS (default 40) sets its length. A failure names the
    seed and the steps so far."""
    import random
    seed = stress_seed()
    steps = int(os.environ.get("HYBRID_STRESS_STEPS", "40"))
    rng = random.Random(seed)
    engines = ["gecko", "blink"] + (["webkit"] if os.access(HOSTS["webkit"], os.X_OK) else [])
    m = browser.m
    model = []  # one {"engine", "n", "url"} per tab, in tab-strip order
    history = []
    numbers = iter(range(1, 10 ** 6))

    def page():
        n = next(numbers)
        return n, site.url(f"/?n={n}")

    def loads(tab, user=None):
        """How often the tab's engine asked the site for the tab's page."""
        return sum(1 for e in site.log()
                   if e["path"] == "/" and e["query"] == f"n={tab['n']}" and e["engine"] == tab["engine"]
                   and (user is None or e["user"] == user))

    def loaded(i, before, user=None):
        """Tab i asked for its page again (more often than |before|) and
        has settled on it."""
        tab = model[i]

        def asked():
            assert loads(tab, user) > before, f"tab {i} never loaded {tab} (seen {before} times before)"
        eventually(asked, timeout=30)
        browser.wait_tab(i, lambda t: t["engine"] == tab["engine"] and t["url"] == tab["url"] and not t["loading"],
                         what=f"tab {i} settled as {tab}")

    def consistent():
        tabs = browser.tabs()
        assert len(tabs) == len(model), (len(tabs), len(model))
        for t, want in zip(tabs, model):
            assert t["engine"] == want["engine"] and t["url"] == want["url"], (t, want)
            assert not t["dead"], t
            assert (t["id"] is None) == (t["engine"] == "gecko"), t
        assert sum(1 for t in tabs if t["selected"]) == 1, tabs
        ids = {t["id"]: t["engine"] for t in tabs if t["engine"] != "gecko"}
        assert len(ids) == sum(1 for t in tabs if t["engine"] != "gecko"), f"engine tab ids repeat: {tabs}"
        host = browser.host()
        assert {t["id"]: t["engine"] for t in host["tabs"]} == ids, (host["tabs"], ids)
        for name in engines[1:]:
            state = host["engines"][name]
            assert state["failure"] is None and state["pending"] == 0, (name, state)

    def step(name):
        if name == "open":
            n, url = page()
            tab = {"engine": rng.choice(engines), "n": n, "url": url}
            history.append(f"open {tab['engine']} n={n}")
            if tab["engine"] == "gecko":
                i = m.js("return HybridTest.openTab(arguments[0])", url)
            else:
                i = m.js("return HybridTest.openTab(arguments[0], arguments[1])", url, tab["engine"])
            model.insert(i, tab)
            loaded(i, 0)
            return
        i = rng.randrange(len(model))
        tab = model[i]
        if name == "switch":
            tab["engine"] = rng.choice([e for e in engines if e != tab["engine"]])
            history.append(f"switch tab {i} to {tab['engine']}")
            before = loads(tab)
            m.js("HybridTest.switchEngine(arguments[0], null, arguments[1])", tab["engine"], i)
            loaded(i, before)
        elif name == "navigate":
            tab["n"], tab["url"] = page()
            history.append(f"navigate tab {i} ({tab['engine']}) to n={tab['n']}")
            m.js("HybridTest.navigate(arguments[0], arguments[1])", i, tab["url"])
            loaded(i, 0)
        elif name == "reload":
            history.append(f"reload tab {i} ({tab['engine']})")
            before = loads(tab)
            m.js("HybridTest.reload(arguments[0])", i)
            loaded(i, before)
        elif name == "select":
            history.append(f"select tab {i}")
            m.js("HybridTest.selectTab(arguments[0])", i)
        elif name == "close":
            history.append(f"close tab {i} ({tab['engine']})")
            m.js("gBrowser.removeTab(gBrowser.tabs[arguments[0]])", i)
            del model[i]

    def crash_blink():
        blink_tabs = [i for i, tab in enumerate(model) if tab["engine"] == "blink"]
        if not blink_tabs or not blink_state(browser)["pid"]:
            return False
        history.append(f"crash blink (tabs {blink_tabs})")
        before = {i: loads(model[i]) for i in blink_tabs}
        wait_new_blink(browser, kill_blink(browser))
        for i in blink_tabs:
            loaded(i, before[i])
        return True

    try:
        # The window's first tab starts on about:blank; give it a page.
        n, url = page()
        model.append({"engine": "gecko", "n": n, "url": url})
        history.append(f"navigate tab 0 (gecko) to n={n}")
        m.js("HybridTest.navigate(0, arguments[0])", url)
        loaded(0, 0)
        eventually(consistent)

        crashed = False
        for count in range(steps):
            if not crashed and count >= steps // 2:
                crashed = crash_blink()  # once, in the second half, when a Blink tab exists
                if crashed:
                    eventually(consistent)
                    continue
            name = rng.choices(["open", "switch", "navigate", "reload", "select", "close"],
                               weights=[3, 4, 3, 2, 2, 2])[0]
            if name == "open" and len(model) >= 6:
                name = "close"
            if name == "close" and len(model) == 1:
                name = "open"
            step(name)
            eventually(consistent)

        # A sign-in made in the first tab reaches every other tab's engine.
        first = model[0]
        history.append(f"sign in on tab 0 ({first['engine']})")
        m.js("HybridTest.navigate(0, arguments[0])", site.url("/login?u=stress"))
        site.wait_for(lambda e: e["path"] == "/" and e["query"] == "" and e["user"] == "stress",
                      what="signed-in page in the first tab")
        first["n"], first["url"] = "", site.url("/")
        time.sleep(2.5)  # an engine reports its cookies to Firefox within about a second
        for i in range(1, len(model)):
            history.append(f"reload tab {i} ({model[i]['engine']}) signed in")
            m.js("HybridTest.reload(arguments[0])", i)
            loaded(i, 0, user="stress")
    except AssertionError as e:
        raise AssertionError(f"seed {seed}, after {len(history)} steps {history}: {e}") from e


# ------------------------------------------------- camera and microphone --

@pytest.fixture
def media_browser(request, tmp_path, site):
    """A browser whose Chromium has made-up cameras and microphones, so a
    request reaches the permission question instead of failing for want of
    a device. (The flag adds devices; it doesn't answer the question.)"""
    for path in (FIREFOX, HOSTS["blink"]):
        if not os.access(path, os.X_OK):
            pytest.skip(f"not built: {path}")
    b = Browser(tmp_path, request.node.name,
                env={"HYBRID_CHROMIUM_FLAGS": "--disable-gpu --use-fake-device-for-media-stream",
                     "HYBRID_WEBKIT_MOCK_CAPTURE": "1"})
    site.reset()
    yield b
    b.quit()


SET_CAMERA_PERMISSION = """
    const p = Services.scriptSecurityManager.createContentPrincipalFromOrigin(arguments[0]);
    Services.perms.addFromPrincipal(p, 'camera', Services.perms[arguments[1]]);"""
GET_CAMERA_PERMISSION = """
    const p = Services.scriptSecurityManager.createContentPrincipalFromOrigin(arguments[0]);
    return Services.perms.testExactPermissionFromPrincipal(p, 'camera') === Services.perms.ALLOW_ACTION;"""


def camera_bar(b, i):
    t = b.wait_tab(i, lambda t: t["permissionBars"] and t["permissionBars"][0]["shown"], what="camera bar")
    return t["permissionBars"][0]


@pytest.mark.parametrize("engine", ["blink", "webkit"])
def test_camera_request_asks_in_a_bar(media_browser, site, engine):
    """A page in an engine tab asking for the camera gets nothing until the
    bar on its tab is answered. "Allow" holds for the visit (a reload isn't
    asked again) and isn't saved in Firefox; the engine button says the
    camera is on."""
    if engine == "webkit":
        needs_webkit()
    b = media_browser
    i = b.m.js("return HybridTest.openTab(arguments[0], arguments[1])", site.url("/media?want=camera"), engine)
    bar = camera_bar(b, i)
    assert bar["kinds"] == ["camera"] and bar["origin"] == site.base, bar
    assert not [e for e in site.log() if e["path"] == "/_report"], "the page got an answer before the bar did"
    assert b.m.js("return HybridTest.answerPermission(arguments[0], arguments[1], true, false)", i, bar["value"])
    assert site.report("media") == "granted"
    t = b.wait_tab(i, lambda t: t["media"] and t["media"]["camera"], what="camera reported in use")
    assert not t["permissionBars"], t
    assert "camera on" in b.m.js("return HybridTest.engineButton().label")
    assert b.m.js(GET_CAMERA_PERMISSION, site.base) is False  # not saved
    site.reset()
    b.m.js("HybridTest.reload(arguments[0])", i)
    assert site.report("media") == "granted"
    assert not b.tab(i)["permissionBars"]


def test_camera_bar_buttons_work(media_browser, site):
    """The bar's own buttons, clicked as a person would, not the test hook."""
    b = media_browser
    i = b.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/media?want=camera"))
    bar = camera_bar(b, i)
    buttons = b.m.js("return HybridTest.barButtons(arguments[0], arguments[1])", i, bar["value"])
    assert buttons["labels"] == ["Allow", "Always Allow", "Block"], buttons
    assert b.m.js("return HybridTest.clickBarButton(arguments[0], arguments[1], 'Allow')", i, bar["value"])
    assert site.report("media") == "granted"
    b.wait_tab(i, lambda t: not t["permissionBars"], what="bar gone")
    assert b.m.js("return HybridTest.barButtons(arguments[0], arguments[1])", i, bar["value"]) is None


def test_private_window_camera_bar_never_saves(media_browser, site):
    """A private window's bar has no "Always Allow", and allowing saves
    nothing in Firefox."""
    b = media_browser
    b.m.js(OPEN_PRIVATE)
    b.m.wait(IN_PRIVATE + "return P.HybridTest && P.HybridTest.isPrivate", what="private window layer")
    i = b.m.js(IN_PRIVATE + "return P.HybridTest.openTab(arguments[0], 'blink')", site.url("/media?want=camera"))
    bar = b.m.wait(IN_PRIVATE + """const t = P.HybridTest.tabs()[arguments[0]];
                                   return t && t.permissionBars.length && t.permissionBars[0].shown
                                     && t.permissionBars[0]""", i, what="camera bar in the private window")
    buttons = b.m.js(IN_PRIVATE + "return P.HybridTest.barButtons(arguments[0], arguments[1])", i, bar["value"])
    assert buttons["labels"] == ["Allow", "Block"], buttons
    assert b.m.js(IN_PRIVATE + "return P.HybridTest.clickBarButton(arguments[0], arguments[1], 'Allow')",
                  i, bar["value"])
    assert site.report("media") == "granted"
    assert b.m.js(GET_CAMERA_PERMISSION, site.base) is False


def test_camera_block_refuses_once(media_browser, site):
    b = media_browser
    i = b.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/media?want=camera"))
    bar = camera_bar(b, i)
    b.m.js("return HybridTest.answerPermission(arguments[0], arguments[1], false, false)", i, bar["value"])
    assert site.report("media").startswith("refused:")
    # Not remembered: the page may ask again, and is asked about again.
    site.reset()
    b.m.js("HybridTest.reload(arguments[0])", i)
    camera_bar(b, i)


def test_camera_always_allow_is_saved_in_firefox(media_browser, site):
    b = media_browser
    i = b.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/media?want=camera"))
    bar = camera_bar(b, i)
    b.m.js("return HybridTest.answerPermission(arguments[0], arguments[1], true, true)", i, bar["value"])
    assert site.report("media") == "granted"
    assert b.m.js(GET_CAMERA_PERMISSION, site.base) is True
    # A new tab finds the saved answer and doesn't ask.
    site.reset()
    j = b.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/media?want=camera"))
    assert site.report("media") == "granted"
    assert not b.tab(j)["permissionBars"]


def test_firefox_camera_block_applies_to_engine_tabs(media_browser, site):
    """A site blocked from the camera in Firefox's settings is refused in
    engine tabs too, without a bar."""
    b = media_browser
    b.m.js(SET_CAMERA_PERMISSION, site.base, "DENY_ACTION")
    i = b.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/media?want=camera"))
    assert site.report("media").startswith("refused:")
    assert not b.tab(i)["permissionBars"]


def test_no_chromium_profile_left_on_disk(tmp_path, site):
    """Chromium's working folder lives in $XDG_RUNTIME_DIR and is deleted on exit."""
    from browserlib import Browser as B
    runtime = tmp_path / "runtime"
    runtime.mkdir(mode=0o700)
    b = B(tmp_path, "test_no_chromium_profile_left_on_disk", env={"XDG_RUNTIME_DIR": str(runtime)})
    try:
        b.m.js("return HybridTest.openTab(arguments[0], 'blink')", site.url("/login?u=alice"))
        site.wait_for(lambda e: e["engine"] == "blink" and e["user"] == "alice")
        assert [p.name for p in runtime.iterdir() if p.name.startswith("hybrid-chromium-")]
    finally:
        b.quit()
    assert not [p.name for p in runtime.iterdir() if p.name.startswith("hybrid-chromium-")]


def test_firefox_page_opens_engine_start_page(browser, site):
    """Firefox's own pages (new tab, home) can't be shown by other engines:
    the engine shows a start page, and Gecko gets the new tab page back."""
    i = browser.m.js("return gBrowser.tabs.indexOf(gBrowser.selectedTab)")  # about:blank start tab
    browser.m.js("HybridTest.switchEngine('blink', null, arguments[0])", i)
    t = browser.wait_tab(i, lambda t: t["engine"] == "blink" and t["loads"], what="Blink start page")
    assert t["url"].endswith("/shell/start.html?engine=blink"), t
    assert browser.wait_tab(i, lambda t: t["title"] == "New Blink tab", what="start page title")
    assert browser.m.js("return gURLBar.value") == ""  # not file:///...start.html
    browser.m.js("HybridTest.switchEngine('webkit', null, arguments[0])", i)
    t = browser.wait_tab(i, lambda t: t["engine"] == "webkit" and t["loads"], what="WebKit start page")
    assert t["url"].endswith("/shell/start.html?engine=webkit"), t
    browser.m.js("HybridTest.switchEngine('gecko', null, arguments[0])", i)
    browser.wait_tab(i, lambda t: t["engine"] == "gecko" and t["url"] == "about:newtab", what="Gecko new tab")
