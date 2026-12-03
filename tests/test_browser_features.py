"""The real browser again (see test_browser.py), for what was added after
it: rules that work in both directions, the offer of a rule, identifying as
Chrome, the find bar, printing, HTTP sign-in, being asked before leaving a
page, layout comparison, saved logins, the status panel, the notice about
old pins, and session restore.

Each test prints what the browser actually did (pytest -rP shows it for
passing tests too).
"""
import json
import os
import time

import pytest

from browserlib import FIREFOX, Browser
from hostlib import HOSTS
from marionette import MarionetteError

ADD_COOKIE = """
const [host, name, value, oa] = arguments;
Services.cookies.add(host, '/', name, value, false, true, false, Date.now() + 3600 * 1000, oa,
  Ci.nsICookie.SAMESITE_LAX, Ci.nsICookie.SCHEME_HTTP, false);
"""


def start(request, tmp_path, site, env=None, prefs="", keep=False, name=None):
    for path in (FIREFOX, HOSTS["blink"]):
        if not os.access(path, os.X_OK):
            pytest.skip(f"not built: {path}")
    b = Browser(tmp_path, name or request.node.name, env=env, prefs=prefs, keep=keep)
    site.reset()
    return b


@pytest.fixture
def browser(request, tmp_path, site):
    b = start(request, tmp_path, site)
    yield b
    b.quit()


def open_tab(b, url, engine=None, wait=True):
    i = b.m.js("return HybridTest.openTab(arguments[0], arguments[1])", url, engine)
    if wait:
        want = engine or "gecko"
        b.wait_tab(i, lambda t: t["engine"] == want and not t["loading"] and (t["url"] or "").startswith("http"),
                   what=f"{want} tab on {url}")
    return i


def call(b, expr, *args, timeout=30):
    """A HybridTest method that returns a promise."""
    return b.m.js_async(f"Promise.resolve({expr}).then(resolve, e => resolve({{ error: String(e) }}))", *args,
                        timeout=timeout)


def wait_for(what, check, timeout=20, every=0.25):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        last = check()
        if last:
            return last
        time.sleep(every)
    raise AssertionError(f"timed out waiting for {what}; last: {last!r}")


def answer_prompt(b, accept):
    """Answer the Firefox prompt that is open, as its buttons would."""
    try:
        b.m.command("WebDriver:AcceptAlert" if accept else "WebDriver:DismissAlert")
        return "marionette"
    except MarionetteError as e:
        # Marionette didn't see it as its kind of dialog: close it directly.
        b.m.js("""const box = gBrowser.getTabDialogBox(gBrowser.selectedBrowser);
                  for (const m of [box.getTabDialogManager?.(), box.getContentDialogManager?.()])
                    try { m?.abortDialogs(); } catch (e) {}""")
        return f"aborted ({e})"


SHARE = """(() => { const max = (document.scrollingElement || document.documentElement).scrollHeight - window.innerHeight;
                   return max > 0 ? window.scrollY / max : 0; })()"""


# ------------------------------------------------------------- site rules --

def test_site_rules_work_in_both_directions(browser, site):
    """A rule sends its site to its engine; a tab that is on an engine for
    a site goes back to Gecko when another address is typed. A tab the user
    put on an engine themselves stays there."""
    b = browser
    other = "http://" + site.other + "/"
    b.m.js("HybridTest.setRule('127.0.0.1', 'blink')")
    i = b.m.js("return HybridTest.openTab(arguments[0])", site.url("/"))
    t = b.wait_tab(i, lambda t: t["engine"] == "blink" and not t["loading"], what="the rule sending the tab to Blink")
    assert t["ruleSite"] == "127.0.0.1", t
    site.reset()
    b.m.js("HybridTest.navigate(arguments[0], arguments[1])", i, other)
    b.wait_tab(i, lambda t: t["engine"] == "gecko" and (t["url"] or "").startswith(other) and not t["loading"],
               what="the tab back in Gecko for another site")
    view = site.wait_for(lambda e: e["path"] == "/" and e["host"].startswith("localhost"), what="the other site's page")
    print("typed another site in a rule's tab: loaded by", view["engine"])
    assert view["engine"] == "gecko", view
    # Typed back: the rule takes it again.
    b.m.js("HybridTest.navigate(arguments[0], arguments[1])", i, site.url("/?back=1"))
    b.wait_tab(i, lambda t: t["engine"] == "blink" and "back=1" in t["url"] and not t["loading"], what="Blink again")
    # A tab put on Blink by hand has no rule to leave with.
    j = open_tab(b, other, "blink")
    assert b.tab(j)["ruleSite"] is None
    b.m.js("HybridTest.navigate(arguments[0], arguments[1])", j, other + "?stay=1")
    site.wait_for(lambda e: e["query"] == "stay=1" and e["engine"] == "blink", what="the hand-switched tab staying in Blink")
    assert b.tab(j)["engine"] == "blink"


def test_repeated_manual_switches_offer_a_rule(browser, site):
    b = browser
    i = open_tab(b, site.url("/"))
    b.m.js("HybridTest.manualSwitch('blink', arguments[0])", i)
    b.wait_tab(i, lambda t: t["engine"] == "blink" and not t["loading"], what="first switch to Blink")
    time.sleep(2.5)
    assert "hybrid-learn" not in b.m.js("return HybridTest.bars(arguments[0])", i), "offered after one switch"
    b.m.js("HybridTest.manualSwitch('gecko', arguments[0])", i)
    b.wait_tab(i, lambda t: t["engine"] == "gecko" and not t["loading"], what="back to Gecko")
    b.m.js("HybridTest.manualSwitch('blink', arguments[0])", i)
    b.wait_tab(i, lambda t: t["engine"] == "blink" and not t["loading"], what="second switch to Blink")
    b.m.wait("return HybridTest.bars(arguments[0]).includes('hybrid-learn')", i, what="the offer of a rule")
    counts = b.m.js("return HybridTest.switchCounts()")
    buttons = b.m.js("return HybridTest.barButtons(arguments[0], 'hybrid-learn')", i)
    print("switch counts:", counts, "- offer:", buttons)
    assert counts == {"127.0.0.1": 2} and buttons["labels"][0] == "Always", (counts, buttons)
    assert b.m.js("return HybridTest.clickBarButton(arguments[0], 'hybrid-learn', 'Always')", i)
    assert b.m.js("return HybridTest.rules()") == {"127.0.0.1": "blink"}
    assert b.tab(i)["ruleSite"] == "127.0.0.1"


def test_shortcut_cycles_between_gecko_and_chromium_only(browser, site):
    b = browser
    i = open_tab(b, site.url("/"))
    seen = []
    for _ in range(3):
        before = b.tab(i)["engine"]
        b.m.js("HybridTest.cycle(arguments[0])", i)
        seen.append(b.wait_tab(i, lambda t: t["engine"] != before and not t["loading"], what="the next engine")["engine"])
    print("Ctrl+Alt+E from Gecko:", seen)
    assert seen == ["blink", "gecko", "blink"], seen


# ---------------------------------------------------- identifying as Chrome --

def test_firefox_can_identify_as_chrome_for_one_site(browser, site):
    """The first thing offered for a site that turns Firefox away: Gecko
    calls itself Chrome there, and only there. The page stays a Gecko tab."""
    b = browser
    other = "http://" + site.other + "/"
    i = b.m.js("return HybridTest.openTab(arguments[0])", site.url("/unsupported"))
    b.m.wait("return HybridTest.bars(arguments[0]).includes('hybrid-compat')", i, what="the 'may not support' bar")
    labels = b.m.js("return HybridTest.barButtons(arguments[0], 'hybrid-compat')", i)["labels"]
    print("offered:", labels)
    assert labels[:2] == ["Identify as Chrome", "Open in Chromium"], labels
    site.reset()
    assert b.m.js("return HybridTest.clickBarButton(arguments[0], 'hybrid-compat', 'Identify as Chrome')", i)
    view = site.wait_for(lambda e: e["path"] == "/unsupported" and e["engine"] == "blink",
                         what="the page asked for again, as Chrome")
    t = b.wait_tab(i, lambda t: t["asChrome"] and not t["loading"], what="the tab identifying as Chrome")
    ua = call(b, "HybridTest.eval(arguments[0], 'navigator.userAgent')", i)
    print("the site saw:", view["engine"], "- the tab is on:", t["engine"], "- the page sees:", ua)
    assert view["engine"] == "blink" and t["engine"] == "gecko", (view, t)
    assert "Chrome/" in str(ua) and "Firefox" not in str(ua), ua
    assert b.m.js("return HybridTest.uaSites()") == ["127.0.0.1"]
    assert b.m.js("return HybridTest.engineButton().label").startswith("Gecko · as Chrome")
    # Another site gets Firefox as itself.
    site.reset()
    b.m.js("HybridTest.navigate(arguments[0], arguments[1])", i, other)
    site.wait_for(lambda e: e["path"] == "/" and e["host"].startswith("localhost") and e["engine"] == "gecko",
                  what="another site's page, as Firefox")
    b.wait_tab(i, lambda t: not t["asChrome"] and not t["loading"], what="the tab as Firefox again")
    ua = call(b, "HybridTest.eval(arguments[0], 'navigator.userAgent')", i)
    assert "Firefox" in str(ua), f"Firefox still calls itself Chrome on a site it wasn't asked to: {ua}"
    # Listed in the panel, and gone when removed there.
    assert "127.0.0.1" in b.m.js("return HybridTest.statusPanel().rows")
    assert b.m.js("return HybridTest.removeInStatusPanel('127.0.0.1')")
    assert b.m.js("return HybridTest.uaSites()") == []
    site.reset()
    b.m.js("HybridTest.navigate(arguments[0], arguments[1])", i, site.url("/unsupported"))
    site.wait_for(lambda e: e["path"] == "/unsupported" and e["engine"] == "gecko", what="the page as Firefox")


def test_page_using_a_chromium_only_feature_gets_the_offer(browser, site):
    """An uncaught error naming something only Chromium has: Chromium's
    engine is offered (another name for Firefox wouldn't add the feature)."""
    b = browser
    i = b.m.js("return HybridTest.openTab(arguments[0])", site.url("/feature"))
    b.m.wait("return HybridTest.bars(arguments[0]).includes('hybrid-compat')", i, what="the offer of Chromium")
    labels = b.m.js("return HybridTest.barButtons(arguments[0], 'hybrid-compat')", i)["labels"]
    problems = [p["text"] for p in b.tab(i)["problems"]]
    print("the page's error:", problems, "- offered:", labels)
    assert labels == ["Open in Chromium", "Always for 127.0.0.1"], labels


# ------------------------------------------------------------------- find --

def test_find_bar_searches_the_engine_page(browser, site):
    b = browser
    i = open_tab(b, site.url("/tall"), "blink")
    assert b.m.js("return HybridTest.find(arguments[0], 'needle')", i)
    # Chromium says how many first ("3 matches"), then which is selected.
    st = wait_for("'1 of 3'", lambda: (lambda s: s if s and s["label"] == "1 of 3" else None)(
        b.m.js("return HybridTest.findState(arguments[0])", i)))
    print("find 'needle':", st)
    assert st["count"] == 3, st
    b.m.js("HybridTest.find(arguments[0], 'needle', true)", i)
    wait_for("the second match", lambda: b.m.js("return HybridTest.findState(arguments[0])", i)["label"] == "2 of 3")
    b.m.js("HybridTest.find(arguments[0], 'haystack')", i)
    wait_for("'No matches'", lambda: b.m.js("return HybridTest.findState(arguments[0])", i)["label"] == "No matches")
    b.m.js("HybridTest.closeFind(arguments[0])", i)
    assert b.m.js("return HybridTest.findState(arguments[0])", i) is None
    # A Gecko tab has Firefox's own find bar: ours doesn't open there.
    j = open_tab(b, site.url("/tall"))
    assert b.m.js("return HybridTest.find(arguments[0], 'needle')", j) is False


# --------------------------------------------------------------- printing --

def test_print_opens_the_page_as_a_pdf_in_firefox(browser, site):
    b = browser
    i = open_tab(b, site.url("/"), "blink")
    before = len(b.tabs())
    assert b.m.js("return HybridTest.print(arguments[0])", i)
    pdf = wait_for("the PDF's tab", lambda: next(
        (t for t in b.tabs()[before:] if (t["url"] or "").startswith("file://") and t["url"].endswith(".pdf")), None), 40)
    path = b.m.js("return gBrowser.tabs[arguments[0]]._hybridPrintFile", pdf["index"])
    print("printed to", path, "- shown in tab", pdf["index"], "as", pdf["url"])
    with open(path, "rb") as f:
        assert f.read(5) == b"%PDF-"
    time.sleep(2)  # the print dialog opens over that tab
    b.m.js("gBrowser.removeTab(gBrowser.tabs[arguments[0]])", pdf["index"])
    wait_for("the temporary PDF to be deleted", lambda: not os.path.exists(path), 10)


# ------------------------------------------- prompts over an engine's view --

def test_sign_in_prompt_hides_the_view_until_answered(browser, site):
    """A site asking for a name and password in an engine tab: Firefox's
    prompt, on the tab, with the engine's view out of its way."""
    b = browser
    i = open_tab(b, site.url("/"), "blink")
    b.wait_tab(i, lambda t: t["visible"], what="the engine view shown")
    site.reset()
    b.m.js("HybridTest.navigate(arguments[0], arguments[1])", i, site.url("/auth"))
    b.m.wait("return HybridTest.insideDialogOpen()", what="Firefox's sign-in prompt", timeout=20)
    assert b.tab(i)["visible"] is False, "the engine's view is still over the prompt"
    how = answer_prompt(b, accept=False)
    print("prompt closed by:", how)
    b.m.wait("return !HybridTest.insideDialogOpen()", what="the prompt to go")
    b.wait_tab(i, lambda t: t["visible"], what="the engine view shown again")
    time.sleep(1)
    assert not [e for e in site.log() if e["path"] == "/_report"], "the page loaded without signing in"


def test_page_is_asked_before_the_tab_leaves_its_engine(browser, site):
    """Switching engines closes the page's view. A page with unsaved work
    gets to object first, as it would to being closed; "stay" keeps the tab
    where it is."""
    b = browser
    i = open_tab(b, site.url("/unload"), "blink")
    # A page may only object once the user has acted in it.
    acted = call(b, "HybridTest.eval(arguments[0], 'true', true)", i)
    b.m.js("HybridTest.switchEngine('gecko', null, arguments[0])", i)
    try:
        b.m.wait("return HybridTest.insideDialogOpen()", what="the page's question", timeout=8)
    except AssertionError:
        pytest.skip(f"Chromium didn't let the page object (acted: {acted}, tab now: {b.tab(i)['engine']})")
    assert b.tab(i)["engine"] == "blink"
    print("stay:", answer_prompt(b, accept=False))
    time.sleep(2.5)
    t = b.tab(i)
    assert t["engine"] == "blink" and "/unload" in t["url"], f"the tab left although the user chose to stay: {t}"
    ok = call(b, "HybridTest.eval(arguments[0], 'document.title')", i)
    assert ok == "Unsaved work", ok
    b.m.js("HybridTest.switchEngine('gecko', null, arguments[0])", i)
    b.m.wait("return HybridTest.insideDialogOpen()", what="the page's question again", timeout=8)
    print("leave:", answer_prompt(b, accept=True))
    b.wait_tab(i, lambda t: t["engine"] == "gecko" and not t["loading"], what="the tab in Gecko")


# ------------------------------------------------------ comparing layouts --

def test_layout_differences_are_listed_scrolled_and_saved(request, tmp_path, site):
    """A compared page: the element that is a different size per engine is
    found (and the ones that only moved because of it aren't listed), the
    tabs scroll together, and the whole comparison can be saved."""
    folder = tmp_path / "saved"
    b = start(request, tmp_path, site,
              prefs=f'user_pref("browser.download.folderList", 2);\nuser_pref("browser.download.dir", "{folder}");\n')
    try:
        i = open_tab(b, site.url("/layout"))
        members = b.m.js("return HybridTest.compare(arguments[0])", i)
        for m in members:
            b.wait_tab(m, lambda t: "/layout" in (t["url"] or "") and not t["loading"], what=f"compared tab {m}")
        time.sleep(1)
        engines = [b.tab(m)["engine"] for m in members]
        diff = call(b, "HybridTest.layoutDiff(arguments[0])", i, timeout=40)
        print("engines:", engines, "-", json.dumps(diff)[:1500])
        assert sorted(diff["compared"]) == sorted(engines), diff
        box = next((d for d in diff["sizes"] if d["selector"] == "#box"), None)
        assert box, f"the box that differs wasn't found: {diff['sizes']}"
        want = {"gecko": 100, "blink": 140, "webkit": 180}
        assert {e: box["boxes"][e][3] for e in engines} == {e: want[e] for e in engines}, box
        listed = [d["selector"] for d in diff["sizes"]]
        assert "#head" not in listed and "#after" not in listed, f"same-size elements listed as different: {listed}"
        assert diff["moved"] >= 1, diff  # what follows the box sits lower in some engines
        rows = call(b, "HybridTest.layoutPanel(arguments[0])", i, timeout=40)
        assert any("#box" in r and "140" in r for r in rows), rows

        # Scrolled together: the tab being looked at leads.
        assert b.m.js("return HybridTest.scrollTogether(arguments[0], true)", i)
        b.m.js("HybridTest.selectTab(arguments[0])", i)
        call(b, "HybridTest.eval(arguments[0], '(window.scrollTo(0, 1e9), true)')", i)
        for m in members:
            got = wait_for(f"tab {m} to follow the scroll",
                           lambda: (lambda v: v if isinstance(v, (int, float)) and v > 0.9 else None)(
                               call(b, "HybridTest.eval(arguments[0], arguments[1])", m, SHARE)), 15, 0.5)
            print(f"tab {m} ({b.tab(m)['engine']}) scrolled to {got:.2f} of its page")

        path = call(b, "HybridTest.saveReport(arguments[0])", i, timeout=60)
        print("report:", path)
        assert isinstance(path, str) and os.path.dirname(path) == str(folder), path
        report = json.load(open(path))
        assert sorted(report["engines"]) == sorted(engines) and report["layout"]["sizeCount"] >= 1
        assert report["engines"]["gecko"]["version"].startswith("Firefox ")
        if "blink" in engines:
            assert "chromium-" in report["engines"]["blink"]["version"], report["engines"]["blink"]
    finally:
        b.quit()


def test_scroll_position_survives_a_switch_made_by_hand(browser, site):
    b = browser
    i = open_tab(b, site.url("/tall"))
    call(b, "HybridTest.eval(arguments[0], '(window.scrollTo(0, 1e9), true)')", i)
    before = call(b, "HybridTest.eval(arguments[0], arguments[1])", i, SHARE)
    b.m.js("HybridTest.manualSwitch('blink', arguments[0])", i)
    b.wait_tab(i, lambda t: t["engine"] == "blink" and not t["loading"], what="the tab in Blink")
    after = wait_for("the page scrolled to where it was",
                     lambda: (lambda v: v if isinstance(v, (int, float)) and v > 0.8 else None)(
                         call(b, "HybridTest.eval(arguments[0], arguments[1])", i, SHARE)), 15, 0.5)
    print(f"scrolled to {before} in Gecko, {after:.2f} in Blink after the switch")
    assert before > 0.95, before


# ------------------------------------------------------------ saved logins --

ADD_LOGIN = """
const li = Cc["@mozilla.org/login-manager/loginInfo;1"].createInstance(Ci.nsILoginInfo);
li.init(arguments[0], arguments[0], null, "ann", "secret", "username", "password");
Services.logins.addLoginAsync(li).then(() => resolve(true), e => resolve(String(e)));
"""


def test_saved_login_is_filled_only_into_its_own_page(browser, site):
    b = browser
    assert b.m.js_async(ADD_LOGIN, site.base) is True
    i = open_tab(b, site.url("/login-form"), "blink")
    assert call(b, "HybridTest.logins(arguments[0])", i) == ["ann"]
    result = call(b, "HybridTest.fillLogin(arguments[0], 'ann')", i)
    print("filled:", result, "- the page got:", site.report("form"))
    assert result.get("filled") == 2, result
    assert site.report("form") == "ann:secret"
    time.sleep(0.5)
    assert not [e for e in site.log() if e["path"] == "/_report" and "frame=" in e["query"]], "a frame was filled"
    # The same form on another site: Firefox has nothing saved for it, so
    # nothing is offered and nothing is filled.
    j = open_tab(b, "http://" + site.other + "/login-form", "blink")
    assert call(b, "HybridTest.logins(arguments[0])", j) == []
    result = call(b, "HybridTest.fillLogin(arguments[0], 'ann')", j)
    assert result.get("filled") == 0, result


# ------------------------------------------------------------ status panel --

def test_status_panel_lists_engines_and_what_sites_were_told(browser, site):
    b = browser
    b.m.js("HybridTest.setRule('example.org', 'blink'); HybridTest.setSeparate('example.net', true)")
    open_tab(b, site.url("/"), "blink")
    panel = b.m.js("return HybridTest.statusPanel()")
    status = b.m.js("return HybridTest.status()")
    print(json.dumps(panel, indent=1), "- pins:", status["pins"])
    assert any(e.startswith("Gecko: Firefox ") for e in panel["engines"])
    blink = next(e for e in panel["engines"] if e.startswith("Blink: "))
    assert "running" in blink and "chromium-" in blink, blink
    assert panel["rows"] == ["example.org → Chromium engine (Blink)", "example.net"], panel["rows"]
    assert status["pins"]["pinned"] and status["pins"]["ageDays"] >= 0 and not panel["stale"]
    assert b.m.js("return HybridTest.removeInStatusPanel('example.org → Chromium engine (Blink)')")
    assert b.m.js("return HybridTest.rules()") == {}
    assert b.m.js("return HybridTest.removeInStatusPanel('example.net')")
    assert b.m.js("return HybridTest.separateSites()") == []


def test_old_pins_are_said(request, tmp_path, site):
    """A pinned Chromium that hasn't moved for longer than allowed (here:
    at all) is called outdated on the button, on the first Chromium tab and
    in the panel."""
    b = start(request, tmp_path, site, env={"HYBRID_PIN_MAX_DAYS": "0"})
    try:
        status = b.m.js("return HybridTest.status()")
        if not status["pins"]["ageDays"]:
            pytest.skip(f"the pins were moved today: {status['pins']}")
        assert status["stale"], status
        i = open_tab(b, site.url("/"), "blink")
        b.m.wait("return HybridTest.bars(arguments[0]).includes('hybrid-stale')", i, what="the notice on the tab")
        label = b.m.js("return HybridTest.engineButton().label")
        print("pins:", status["pins"], "- button:", label)
        assert "outdated" in label and b.m.js("return HybridTest.statusPanel().stale")
    finally:
        b.quit()


# -------------------------------------------------------------- settings --

def test_firefoxs_privacy_signals_go_out_from_chromium_tabs(request, tmp_path, site):
    b = start(request, tmp_path, site, prefs='user_pref("privacy.globalprivacycontrol.enabled", true);\n'
                                             'user_pref("privacy.donottrackheader.enabled", true);\n')
    try:
        open_tab(b, site.url("/"), "blink")
        view = site.wait_for(lambda e: e["path"] == "/" and e["engine"] == "blink", what="Blink page view")
        print("Blink's request carried: DNT", view["dnt"], "Sec-GPC", view["gpc"])
        assert view["gpc"] == "1", view
    finally:
        b.quit()


def test_chromium_site_storage_is_kept_when_asked(request, tmp_path, site):
    b = start(request, tmp_path, site, prefs='user_pref("hybrid.keepEngineData", true);\n')
    try:
        open_tab(b, site.url("/"), "blink")
        st = b.m.js("return HybridTest.status()")
        print("keepEngineData:", st["keepEngineData"], "- Blink persistent:", st["engines"]["blink"]["persistent"])
        assert st["keepEngineData"] and st["engines"]["blink"]["persistent"] is True, st
    finally:
        b.quit()


# -------------------------------------------------------- session restore --

RESTORE = ('user_pref("browser.startup.page", 3);\n'
           'user_pref("browser.sessionstore.restore_on_demand", true);\n'
           'user_pref("browser.sessionstore.resume_from_crash", true);\n')
SAVED = "return gBrowser.tabs.map(t => { try { return SessionStore.getCustomTabValue(t, 'hybrid-engine-tab'); } catch (e) { return ''; } })"


def test_restored_engine_tabs_wait_until_looked_at(request, tmp_path, site):
    """After a restart, an engine tab that isn't the one in front costs
    nothing until it is opened: its engine isn't started and its page isn't
    loaded. Opening it brings it back on its engine."""
    b = start(request, tmp_path, site, prefs=RESTORE, keep=True)
    try:
        open_tab(b, site.url("/?restored=1"), "blink")
        open_tab(b, site.url("/?front=1"))
        time.sleep(1)
    finally:
        b.quit()
    site.reset()
    b = start(request, tmp_path, site, prefs=RESTORE, keep=True, name=request.node.name + "-again")
    try:
        time.sleep(3)
        saved = b.m.js(SAVED)
        tabs = b.tabs()
        print("after the restart:", [(t["index"], t["engine"], t["pending"], s) for t, s in zip(tabs, saved)])
        idx = next((n for n, s in enumerate(saved) if s and "restored=1" in s), None)
        if idx is None:
            pytest.skip("Firefox didn't restore the session in this run (Marionette may have turned that off)")
        if not tabs[idx]["pending"]:
            pytest.skip("Firefox loaded the restored tab at once, so there was nothing to wait for")
        time.sleep(2)
        assert b.tab(idx)["engine"] == "gecko", "the engine tab was reopened before anyone looked at it"
        assert not b.host()["engines"]["blink"]["running"], "Blink was started for a tab nobody opened"
        assert not [e for e in site.log() if e["engine"] == "blink"], "its page was loaded"
        b.m.js("HybridTest.selectTab(arguments[0])", idx)
        b.wait_tab(idx, lambda t: t["engine"] == "blink" and not t["loading"], what="the tab back on Blink")
        site.wait_for(lambda e: e["engine"] == "blink" and e["query"] == "restored=1", what="Blink loading its page")
    finally:
        b.keep = False
        b.quit()
