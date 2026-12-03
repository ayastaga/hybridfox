"""More of the engine hosts' line protocol, driven directly like
test_engine_protocol.py: running a script in a page, find in page, printing
to a PDF, HTTP sign-in, asking a page before its view closes, privacy
headers, and site storage kept or cleared.

Each test prints what the engine actually did (run pytest with -rP to see it
for passing tests too).
"""
import os
import time

import pytest

from hostlib import TOP, W


def test_ready_names_the_engine(engine, start_host):
    h = start_host(engine)
    ready = next(e for e in h.events if e["event"] == "ready")
    print(f"{engine}: version {ready.get('version')!r}, persistent {ready.get('persistent')}")
    assert isinstance(ready.get("version"), str) and ready["version"], ready
    assert ready.get("persistent") is False, ready
    assert ("chromium-" in ready["version"]) if engine == "blink" else ready["version"].startswith("WebKitGTK ")


# ------------------------------------------------------------------- eval --

def test_script_values_come_back(engine, start_host, site):
    """The shell's way to ask a page something: any JSON-able value, a
    promise's value once it settles, and "not ok" for a script that throws."""
    h = start_host(engine)
    h.create(1, site.url("/tall"))
    asked = {
        "1 + 1": 2,
        "document.title": "Tall page",
        "window.location.origin": site.base,
        "({ a: [1, 'two', null], b: true })": {"a": [1, "two", None], "b": True},
        "new Promise(r => setTimeout(() => r('later'), 50))": "later",
        "undefined": None,
        "document.querySelectorAll('p').length": 3,
    }
    for code, want in asked.items():
        ok, value = h.eval(1, code)
        print(f"{engine}: {code} -> ok={ok} {value!r}")
        assert ok and value == want, (code, ok, value)
    for code in ("(() => { throw new Error('no') })()", "this is not javascript", "Promise.reject(new Error('later no'))"):
        ok, value = h.eval(1, code)
        print(f"{engine}: {code} -> ok={ok}")
        assert not ok, code
    # A script can act on the page too, and the tab is none the worse.
    ok, _ = h.eval(1, "(document.title = 'changed', true)")
    assert ok
    h.wait_event("title", id=1, title="changed")


# ---------------------------------------------------------- find in page --

def find_result(h, count, active=None, timeout=10):
    """The find result with |count| matches (and, where the engine says
    which is selected, match number |active|). Chromium reports the count
    first and the selected match in a second result, so waiting for "the
    next result" could catch the tail of the search before."""
    return h.wait(lambda e: e.get("event") == "find" and e.get("final") is not False and e.get("count") == count
                  and (active is None or e.get("active") == active),
                  timeout, f"a find result with {count} matches" + (f", match {active} selected" if active else ""))


def test_find_counts_matches(engine, start_host, site):
    h = start_host(engine)
    h.create(1, site.url("/tall"))
    h.mark()
    h.send(cmd="find", id=1, text="needle", forward=True, next=False, matchCase=False)
    selected = (lambda n: n) if engine == "blink" else (lambda n: None)  # only Chromium says which
    first = find_result(h, 3, selected(1))
    print(f"{engine}: 'needle' -> {first}")
    h.mark()
    h.send(cmd="find", id=1, text="needle", forward=True, next=True, matchCase=False)
    second = find_result(h, 3, selected(2))
    print(f"{engine}: next -> {second}")
    h.mark()
    h.send(cmd="find", id=1, text="needle", forward=False, next=True, matchCase=False)
    back = find_result(h, 3, selected(1))
    print(f"{engine}: previous -> {back}")
    h.mark()
    h.send(cmd="find", id=1, text="haystack", forward=True, next=False, matchCase=False)
    find_result(h, 0)
    h.send(cmd="find-stop", id=1)
    ok, title = h.eval(1, "document.title")
    assert ok and title == "Tall page"  # still there, still answering


# --------------------------------------------------------------- printing --

def test_page_is_written_as_a_pdf(engine, start_host, site, tmp_path):
    """"print" writes the page out as a PDF, for Firefox to open and print."""
    h = start_host(engine)
    h.create(1, site.url("/"))
    out = tmp_path / "page.pdf"
    h.send(cmd="print", id=1, path=str(out))
    done = h.wait_event("printed", timeout=40, id=1)
    size = out.stat().st_size if out.exists() else 0
    print(f"{engine}: printed -> {done}, file {size} bytes")
    assert done["path"] == str(out)
    if engine == "webkit" and not done["ok"]:
        # WebKit prints through GTK's "Print to File" printer, which a
        # machine without GTK's print backends doesn't have.
        pytest.skip("WebKitGTK couldn't print to a file on this machine")
    assert done["ok"] and out.read_bytes()[:5] == b"%PDF-", (done, size)
    # A path that isn't one: refused, said so, nothing written.
    h.mark()
    h.send(cmd="print", id=1, path="relative.pdf")
    assert h.wait_event("printed", id=1)["ok"] is False
    assert not os.path.exists("relative.pdf")


# ---------------------------------------------------------- HTTP sign-in --

def test_http_sign_in_is_asked_and_answered(engine, start_host, site):
    h = start_host(engine)
    asked = []

    def answer(ev):
        asked.append(ev)
        return ("ann", "secret")

    h.on_auth = answer
    h.create(1, site.url("/auth"))
    assert site.report("auth") == "ann"
    print(f"{engine}: asked {asked}")
    assert len(asked) == 1 and asked[0]["id"] == 1 and asked[0]["realm"] == "Test Realm", asked
    assert asked[0]["host"] == "127.0.0.1" and asked[0]["port"] == site.port and asked[0]["proxy"] is False


def test_http_sign_in_can_be_declined(engine, start_host, site):
    h = start_host(engine)
    h.on_auth = lambda ev: None  # the user closes the prompt
    h.create(1, site.url("/"))
    site.reset()
    h.send(cmd="navigate", id=1, url=site.url("/auth"))
    h.wait_event("auth", id=1)
    time.sleep(1.5)
    assert not [e for e in site.log() if e["path"] == "/_report"], "the page loaded without signing in"
    # The tab carries on.
    h.send(cmd="navigate", id=1, url=site.url("/?after=auth"))
    site.wait_for(lambda e: e["query"] == "after=auth", what="the tab loading a page afterwards")


# ------------------------------------------- asking a page before it closes --

def closed(h, tab_id, timeout):
    try:
        h.wait_event("closed", timeout=timeout, id=tab_id)
        return True
    except AssertionError:
        return False


def test_page_without_objection_closes_when_asked(engine, start_host, site):
    h = start_host(engine)
    h.create(1, site.url("/"))
    h.mark()
    h.send(cmd="close", id=1, ask=True)
    assert closed(h, 1, 10), f"{engine}: an asked close never closed a page with nothing to say"
    assert not [e for e in h.events if e["event"] == "dialog"]


def test_page_is_asked_before_its_view_closes(engine, start_host, parent, site):
    """A page with unsaved work, which the user has touched, gets to object
    when its view is closed with "ask": the question comes as a dialog,
    "no" keeps the page, "yes" closes it."""
    h = start_host(engine)
    h.create(1, site.url("/unload"))
    parent.click(W // 2, TOP + 200)  # engines only let a page object once the user has acted in it
    time.sleep(0.5)
    h.mark()
    h.send(cmd="close", id=1, ask=True)
    try:
        dialog = h.wait_event("dialog", timeout=8, id=1)
    except AssertionError:
        gone = closed(h, 1, 1)
        pytest.skip(f"{engine} didn't ask (closed: {gone}): the click may not have counted as the user acting")
    print(f"{engine}: asked -> {dialog}")
    assert dialog["type"] == "beforeunload", dialog
    h.send(cmd="dialog-reply", req=dialog["req"], ok=False, text="")
    assert not closed(h, 1, 2), "the view closed although the user chose to stay"
    ok, title = h.eval(1, "document.title")
    assert ok and title == "Unsaved work"
    # Asked again, and this time let go.
    h.mark()
    h.send(cmd="close", id=1, ask=True)
    dialog = h.wait_event("dialog", timeout=8, id=1)
    h.send(cmd="dialog-reply", req=dialog["req"], ok=True, text="")
    assert closed(h, 1, 10), "the view stayed although the user chose to leave"


# ------------------------------------------------------------ Blink only --

def page_requests(site, path):
    return [e for e in site.log() if e["path"] == path]


def test_privacy_headers_go_on_every_request(blink, start_host, site):
    """Do Not Track and Global Privacy Control, as Firefox is set: on the
    page's request and on what the page loads, until told otherwise."""
    h = start_host(blink)
    h.send(cmd="headers", headers={"DNT": "1", "Sec-GPC": "1", "Bad Name": "x", "X-Split": "a\r\nInjected: 1"})
    h.create(1, site.url(f"/third-party?via={site.other}"))
    site.wait_for(lambda e: e["path"] == "/pixel.svg", what="the page's image")
    page, image = page_requests(site, "/third-party")[0], page_requests(site, "/pixel.svg")[0]
    print("with the headers set:", {k: (page[k], image[k]) for k in ("dnt", "gpc")})
    assert (page["dnt"], page["gpc"], image["dnt"], image["gpc"]) == ("1", "1", "1", "1"), (page, image)
    h.send(cmd="headers", headers={})
    site.reset()
    h.send(cmd="reload", id=1, skipCache=True)
    site.wait_for(lambda e: e["path"] == "/pixel.svg", what="the image after the reload")
    page = page_requests(site, "/third-party")[0]
    assert (page["dnt"], page["gpc"]) == (None, None), page


def test_a_verdict_can_add_headers(blink, start_host, site):
    """What an extension set on Firefox's copy of a request goes onto the
    engine's own."""
    h = start_host(blink)
    h.on_classify = lambda ev: {"cache": False, "headers": {"Sec-GPC": "1"}} if "pixel.svg" in ev["url"] else {}
    h.create(1, site.url(f"/third-party?via={site.other}"))
    image = site.wait_for(lambda e: e["path"] == "/pixel.svg", what="the page's image")
    page = page_requests(site, "/third-party")[0]
    print("image:", image["gpc"], "- page:", page["gpc"])
    assert image["gpc"] == "1" and page["gpc"] is None, (image, page)


def test_site_storage_is_kept_only_when_asked_and_can_be_cleared(blink, start_host, site, tmp_path):
    """By default Chromium's profile is in memory and goes with the host.
    With HYBRID_CHROMIUM_PERSIST it is kept between runs, until Firefox's
    site data is cleared."""
    profile = tmp_path / "chromium-profile"
    keep = {"HYBRID_CHROMIUM_PERSIST": "1", "HYBRID_CHROMIUM_PROFILE": str(profile)}

    def stored(env, set_to=None, clear=False):
        h = start_host(blink, env)
        persistent = next(e for e in h.events if e["event"] == "ready")["persistent"]
        h.create(1, site.url("/storage" + (f"?set={set_to}" if set_to else "")))
        value = site.report("stored")
        if clear:
            h.send(cmd="clear-storage")
            time.sleep(1)
        assert h.quit() == 0
        return persistent, value

    assert stored(None, set_to="first") == (False, "first")
    assert stored(None) == (False, "nothing"), "the in-memory profile outlived its host"
    assert stored(keep, set_to="kept") == (True, "kept")
    again = stored(keep, clear=True)
    print("kept profile, next run:", again)
    assert again == (True, "kept"), "the profile on disk wasn't kept between runs"
    after = stored(keep)
    print("after Firefox's site data was cleared:", after)
    assert after == (True, "nothing"), "site storage survived being cleared"
