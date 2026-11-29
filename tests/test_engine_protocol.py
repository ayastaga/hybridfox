"""Engine hosts driven directly through their line protocol, without Firefox.

Each test starts a fresh host attached to a stand-in Firefox window (see
hostlib.Parent) and checks results through the test site's request log or
pixels read back from the X server, not screenshots.
"""
import json
import math
import time

import pytest

from hostlib import H, TOP, W, b64

ALICE = {"domain": "127.0.0.1", "path": "/", "name": "session", "value": "alice", "secure": False,
         "httpOnly": True, "session": False, "expires": time.time() + 3600, "sameSite": "lax"}


def close_to(rgb, want, tol=12):
    return all(abs(a - b) <= tol for a, b in zip(rgb, want))


def page_views(site, path="/", engine=None):
    return [e for e in site.log() if e["path"] == path and (engine is None or e["engine"] == engine)]


# ------------------------------------------------------------ both engines --

def test_start_and_attach(engine, start_host, parent):
    h = start_host(engine)  # waits for "ready" and "attached"
    attached = next(e for e in h.events if e["event"] == "attached")
    assert int(attached["xid"]) == parent.win.id
    # The 1x1 input-only child is GTK's focus proxy; keyboard focus must go
    # through it, not the toplevel.
    assert attached["focusProxy"] is True


def test_ready_reports_sandbox_state(engine, start_host):
    """Each host says whether its engine's sandbox is on, so the browser can
    show it. The tests start hosts with HYBRID_NO_SANDBOX=1 (hostlib.py)."""
    h = start_host(engine)
    ready = next(e for e in h.events if e["event"] == "ready")
    assert isinstance(ready["sandbox"], bool), ready
    if engine == "blink":
        assert ready["sandbox"] is False, ready


def descendants(pid):
    """(pid, name) of every process below |pid|, from /proc."""
    import os
    children = {}
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        try:
            with open(f"/proc/{entry}/stat") as f:
                stat = f.read()
        except OSError:
            continue  # it exited meanwhile
        name = stat[stat.index("(") + 1:stat.rindex(")")]
        parent_pid = int(stat[stat.rindex(")") + 2:].split()[1])
        children.setdefault(parent_pid, []).append((int(entry), name))
    found, todo = [], [pid]
    while todo:
        for child in children.get(todo.pop(), []):
            found.append(child)
            todo.append(child[0])
    return found


def webkit_host_built():
    import os
    from hostlib import HOSTS
    if not os.access(HOSTS["webkit"], os.X_OK):
        pytest.skip("webkit host isn't built")


def test_webkit_sandbox_can_be_kept_off(start_host, site):
    webkit_host_built()
    h = start_host("webkit", {"HYBRID_WEBKIT_SANDBOX": "0"})
    assert next(e for e in h.events if e["event"] == "ready")["sandbox"] is False
    h.create(1, site.url("/"))
    assert not [name for _, name in descendants(h.proc.pid) if name == "bwrap"]


def test_webkit_pages_run_in_the_sandbox(start_host, parent, site):
    """Where bubblewrap can make a sandbox, the host turns WebKit's on by
    itself: pages then run under bwrap, and still load, render, get
    Firefox's cookies and report their own."""
    webkit_host_built()
    h = start_host("webkit", {"HYBRID_WEBKIT_SANDBOX": "auto"})
    if not next(e for e in h.events if e["event"] == "ready")["sandbox"]:
        why = [e["msg"] for e in h.events if e["event"] == "log" and "sandbox" in e["msg"]]
        pytest.skip(f"bubblewrap can't make a sandbox on this machine: {why}")
    h.send(cmd="cookies-replace", jar="normal", cookies=[ALICE])
    h.wait_event("cookies-ready", jar="normal")
    h.create(1, site.url("/"))
    assert site.wait_for(lambda e: e["path"] == "/")["user"] == "alice"
    below = descendants(h.proc.pid)
    assert [name for _, name in below if name == "bwrap"], below
    # The signed-in account page is green (#e6f4ec).
    deadline = time.time() + 10
    while not close_to(parent.pixel(20, TOP + 300), (0xE6, 0xF4, 0xEC)) and time.time() < deadline:
        time.sleep(0.3)
    assert close_to(parent.pixel(20, TOP + 300), (0xE6, 0xF4, 0xEC)), parent.pixel(20, TOP + 300)
    h.mark()
    h.send(cmd="navigate", id=1, url=site.url("/login?u=bob"))
    ev = h.wait(lambda e: e["event"] == "cookie-set" and e["name"] == "session", 10, "cookie-set")
    assert ev["value"] == "bob"


def test_marker_applied_late_still_attaches(engine, parent):
    """Firefox may retitle its window while an engine looks for the marker
    (so the shell re-applies it); the host must keep looking until it shows."""
    import os
    from hostlib import Host
    from conftest import ARTIFACTS
    h = Host(engine, os.path.join(ARTIFACTS, f"test_marker_late-{engine}.log"))
    try:
        h.wait_event("ready", timeout=30)
        parent.set_title("Some page - Mozilla Firefox")
        h.send(cmd="attach", win=1, marker=parent.marker)
        time.sleep(1)
        parent.set_title(parent.marker)
        assert int(h.wait_event("attached", win=1)["xid"]) == parent.win.id
    finally:
        h.quit()


def test_unfocus_hands_keyboard_to_focus_proxy(engine, start_host, parent, site):
    """GTK only takes keys through its 1x1 focus proxy; giving focus to the
    toplevel itself delivers keys nowhere."""
    h = start_host(engine)
    h.create(1, site.url("/"))
    parent.click(W // 2, TOP + 300)  # the view takes the keyboard
    deadline = time.time() + 5
    while parent.d.get_input_focus().focus.id in (parent.proxy.id, parent.win.id) and time.time() < deadline:
        time.sleep(0.1)
    assert parent.d.get_input_focus().focus.id not in (parent.proxy.id, parent.win.id)
    h.send(cmd="unfocus", win=1)
    deadline = time.time() + 5
    while parent.d.get_input_focus().focus.id != parent.proxy.id and time.time() < deadline:
        time.sleep(0.1)
    assert parent.d.get_input_focus().focus.id == parent.proxy.id


def test_renders_non_blank(engine, start_host, parent, site):
    h = start_host(engine)
    h.create(1, site.url("/"))
    # The signed-out account page is pink (#fdeaea). A blank view would be
    # the container's white, or the stand-in window's grey.
    deadline = time.time() + 10
    while not close_to(parent.pixel(20, TOP + 300), (0xFD, 0xEA, 0xEA)) and time.time() < deadline:
        time.sleep(0.3)
    assert close_to(parent.pixel(20, TOP + 300), (0xFD, 0xEA, 0xEA)), parent.pixel(20, TOP + 300)


def test_firefox_cookies_sign_page_in(engine, start_host, site):
    h = start_host(engine)
    h.send(cmd="cookies-replace", jar="normal", cookies=[ALICE])
    h.wait_event("cookies-ready", jar="normal")
    h.create(1, site.url("/"))
    view = site.wait_for(lambda e: e["path"] == "/", what="page view")
    assert view["engine"] == engine
    assert view["user"] == "alice"


def test_sign_in_and_out_are_reported(engine, start_host, site):
    h = start_host(engine)
    h.send(cmd="cookies-replace", jar="normal", cookies=[])
    h.wait_event("cookies-ready", jar="normal")
    h.create(1, site.url("/"))
    h.mark()
    h.send(cmd="navigate", id=1, url=site.url("/login?u=bob"))
    ev = h.wait(lambda e: e["event"] == "cookie-set" and e["name"] == "session", 10, "cookie-set")
    assert ev["value"] == "bob" and ev["jar"] == "normal" and ev["httpOnly"] is True
    assert ev["domain"].lstrip(".") == "127.0.0.1"
    h.mark()
    h.send(cmd="navigate", id=1, url=site.url("/logout"))
    ev = h.wait(lambda e: e["event"] == "cookie-del" and e["name"] == "session", 10, "cookie-del")
    assert ev["jar"] == "normal"


def test_webkit_reports_cookie_changes_without_the_poll(start_host, site):
    """WebKit says when its cookies change, so the host doesn't wait for
    its once-a-second poll. With that poll a minute apart, a sign-in and a
    sign-out can only arrive this quickly through WebKit's signal."""
    import os
    from hostlib import HOSTS
    if not os.access(HOSTS["webkit"], os.X_OK):
        pytest.skip("webkit host isn't built")
    h = start_host("webkit", {"HYBRID_COOKIE_POLL_MS": "60000"})
    h.send(cmd="cookies-replace", jar="normal", cookies=[])
    h.wait_event("cookies-ready", jar="normal")
    h.create(1, site.url("/"))
    h.mark()
    h.send(cmd="navigate", id=1, url=site.url("/login?u=bob"))
    ev = h.wait(lambda e: e["event"] == "cookie-set" and e["name"] == "session", 5, "cookie-set")
    assert ev["value"] == "bob"
    h.mark()
    h.send(cmd="navigate", id=1, url=site.url("/logout"))
    h.wait(lambda e: e["event"] == "cookie-del" and e["name"] == "session", 5, "cookie-del")


def test_samesite_only_change_is_applied(engine, start_host):
    h = start_host(engine)
    h.send(cmd="cookies-replace", jar="normal", cookies=[ALICE])
    h.wait_event("cookies-ready", jar="normal")
    assert [c["sameSite"] for c in h.cookies() if c["name"] == "session"] == ["lax"]
    # Same name, value, flags and expiry; only SameSite differs.
    h.send(cmd="cookie-set", jar="normal", **{**ALICE, "sameSite": "strict"})
    deadline = time.time() + 5
    while time.time() < deadline:
        got = [c for c in h.cookies() if c["name"] == "session"]
        if got and got[0]["sameSite"] == "strict":
            break
        time.sleep(0.3)
    assert [c["sameSite"] for c in got] == ["strict"]
    assert got[0]["value"] == "alice" and got[0]["httpOnly"] is True


def test_samesite_only_change_in_engine_is_reported(engine, start_host, site):
    h = start_host(engine)
    h.send(cmd="cookies-replace", jar="normal", cookies=[])
    h.wait_event("cookies-ready", jar="normal")
    h.create(1, site.url("/login?u=alice"))
    h.wait(lambda e: e["event"] == "cookie-set" and e["name"] == "session", 10, "sign-in cookie")
    h.mark()
    # The site re-sets the same cookie, changing only SameSite.
    h.send(cmd="navigate", id=1, url=site.url("/samesite?v=Strict"))
    ev = h.wait(lambda e: e["event"] == "cookie-set" and e["name"] == "session", 10, "SameSite change")
    assert ev["sameSite"] == "strict" and ev["value"] == "alice"


def test_popup_keeps_opener_and_closes_itself(engine, start_host, parent, site):
    h = start_host(engine)
    h.create(1, site.url("/popup"))
    h.mark()
    parent.click(W // 2, TOP + (H - TOP) // 2)  # the button fills the page
    popup = h.wait_event("popup", opener=1)
    assert popup["id"] != 1
    assert site.report("opener") == "true"           # window.opener survived
    assert site.report("popup") == "signed-in:carol"  # and postMessage reached the page
    h.wait_event("closed", id=popup["id"])            # window.close() closed it


def test_dialog_round_trip(engine, start_host, site):
    h = start_host(engine)
    h.create(1, site.url("/confirm"), wait_loaded=False)
    dialog = h.wait_event("dialog", id=1)
    assert dialog["type"] == "confirm" and dialog["message"] == "Proceed with test?"
    h.send(cmd="dialog-reply", req=dialog["req"], ok=True, text="")
    assert site.report("confirm") == "true"


# Made-up cameras and microphones, so a request reaches the permission
# question instead of failing for want of a device. (Chromium's flag adds
# devices; it doesn't answer the question.)
FAKE_DEVICES = {"HYBRID_CHROMIUM_FLAGS": "--disable-gpu --use-fake-device-for-media-stream",
                "HYBRID_WEBKIT_MOCK_CAPTURE": "1"}


def test_device_permissions_are_not_granted(engine, start_host, site):
    """Unless Firefox says yes, a page in an engine tab gets nothing, and is
    told so rather than left waiting. Camera and microphone requests are
    passed to Firefox (here the test, which refuses: Host.on_permission);
    location and notifications aren't asked about at all."""
    h = start_host(engine, FAKE_DEVICES)
    h.create(1, site.url("/permissions"))
    got = json.loads(site.report("permissions", timeout=30))
    print(f"{engine} permission outcomes: {got}")  # shown with pytest -rP
    assert set(got) == {"camera", "microphone", "geolocation", "notifications"}, got
    # Refused, or no such API in this engine. Never "pending": Chromium left
    # location and notification requests unanswered until the host refused
    # them itself (OnShowPermissionPrompt).
    assert set(got.values()) <= {"refused", "unavailable"}, got


def test_camera_and_microphone_ask_firefox(engine, start_host, site):
    """The host passes a camera/microphone request on, saying who asks and
    for what; the page gets the devices only once the answer is yes, and
    the host then reports that they are in use."""
    h = start_host(engine, FAKE_DEVICES)
    h.on_permission = lambda ev: None  # answered by hand below
    h.create(1, site.url("/media?want=both"), wait_loaded=False)
    ask = h.wait_event("permission", id=1)
    assert sorted(ask["kinds"]) == ["camera", "microphone"], ask
    assert ask["origin"].startswith(site.base), ask
    time.sleep(1)
    assert not [e for e in site.log() if e["path"] == "/_report"], "the page got an answer before Firefox gave one"
    h.send(cmd="permission-reply", req=ask["req"], allow=True)
    assert site.report("media") == "granted"
    h.wait(lambda e: e.get("event") == "media" and e.get("id") == 1 and e["camera"] and e["microphone"],
           what="camera and microphone reported in use")


def test_refused_camera_request_reaches_the_page(engine, start_host, site):
    h = start_host(engine, FAKE_DEVICES)  # Host.on_permission refuses by default
    h.create(1, site.url("/media?want=camera"), wait_loaded=False)
    ask = h.wait_event("permission", id=1)
    assert ask["kinds"] == ["camera"], ask
    assert site.report("media").startswith("refused:")
    assert not [e for e in h.events if e.get("event") == "media" and (e["camera"] or e["microphone"])]


# ------------------------------------------------------------ page problems --

def problems(h, tab=1):
    return [e for e in h.events if e.get("event") == "problem" and e.get("id") == tab]


def test_page_errors_and_failed_requests_are_reported(engine, start_host, site):
    """The host reports what went wrong on a page: errors nobody caught and
    console.error calls (kind "error"), and requests that failed or came
    back with an error status (kind "request")."""
    h = start_host(engine)
    h.create(1, site.url("/problems"))

    def has(kind, **want):
        def check():
            found = [p for p in problems(h) if p["kind"] == kind and all(
                (v in p.get(k, "")) if isinstance(v, str) else p.get(k) == v for k, v in want.items())]
            assert found, f"no {kind} problem with {want}: {problems(h)}"
            return found[0]
        deadline = time.time() + 15
        while True:
            try:
                return check()
            except AssertionError:
                if time.time() > deadline:
                    raise
                time.sleep(0.2)

    has("error", text="boom-uncaught")
    has("error", text="boom-console")
    has("request", url="/missing.png", status=404)
    has("request", url="/missing.json", status=404)
    print(f"{engine} problems: {problems(h)}")  # shown with pytest -rP


def test_clean_page_reports_no_problems(engine, start_host, site):
    h = start_host(engine)
    h.create(1, site.url("/red"))
    time.sleep(1.5)
    assert not problems(h), problems(h)


def test_requests_firefox_blocked_are_not_problems(blink, start_host, site):
    """A request Firefox's protections refused is counted as blocked, not
    as something wrong with the page."""
    h = start_host(blink)
    h.on_classify = lambda ev: {"reason": "tracking"} if "pixel.svg" in ev["url"] else {}
    h.create(1, site.url(f"/third-party?via={site.other}"))
    h.wait_event("blocked", id=1)
    time.sleep(1)
    assert not [p for p in problems(h) if "pixel.svg" in p.get("url", "")], problems(h)


def test_private_end_discards_private_profile(engine, start_host, site):
    h = start_host(engine)
    secret = {**ALICE, "value": "incognito"}
    h.send(cmd="cookies-replace", jar="private", cookies=[secret])
    h.wait_event("cookies-ready", jar="private")
    h.create(5, site.url("/"), jar="private")
    assert site.wait_for(lambda e: e["path"] == "/")["user"] == "incognito"
    h.mark()
    h.send(cmd="private-end")
    h.wait_event("private-ended")
    h.wait_event("closed", id=5)  # private tabs close with the session
    # A new private session starts from nothing: no cookies, nothing left
    # in the old profile's jar.
    h.send(cmd="cookies-replace", jar="private", cookies=[])
    h.wait_event("cookies-ready", jar="private")
    assert h.cookies("private") == []
    site.reset()
    h.create(6, site.url("/"), jar="private")
    assert site.wait_for(lambda e: e["path"] == "/")["user"] is None


def test_separate_site_jars_are_apart_and_never_mirrored(engine, start_host, site):
    """A "site:" jar starts empty, isn't shared with the normal jar or with
    another site's jar, never reports cookie changes, and jar-end forgets it."""
    h = start_host(engine)
    h.send(cmd="cookies-replace", jar="normal", cookies=[ALICE])
    h.wait_event("cookies-ready", jar="normal")
    h.create(1, site.url("/"), jar="site:a")
    assert site.wait_for(lambda e: e["path"] == "/")["user"] is None  # Firefox's alice isn't there
    h.mark()
    h.send(cmd="navigate", id=1, url=site.url("/login?u=sam"))
    site.wait_for(lambda e: e["path"] == "/" and e["user"] == "sam", what="sign-in in the site jar")
    time.sleep(2.5)  # more than two cookie polls
    assert not [e for e in h.events if e["event"].startswith("cookie")], h.events
    assert [c["value"] for c in h.cookies("normal") if c["name"] == "session"] == ["alice"]
    # Another tab in the same site jar shares its sign-in; another site's jar doesn't.
    site.reset()
    h.create(2, site.url("/"), jar="site:a")
    assert site.wait_for(lambda e: e["path"] == "/")["user"] == "sam"
    site.reset()
    h.create(3, site.url("/"), jar="site:b")
    assert site.wait_for(lambda e: e["path"] == "/")["user"] is None
    # Firefox cleared all cookies: separate jars lose theirs, tabs stay open.
    h.send(cmd="navigate", id=3, url=site.url("/login?u=bea"))
    site.wait_for(lambda e: e["path"] == "/" and e["user"] == "bea", what="sign-in in site:b")
    h.send(cmd="separate-clear", private=False)
    time.sleep(0.5)
    site.reset()
    h.send(cmd="reload", id=3)
    assert site.wait_for(lambda e: e["path"] == "/")["user"] is None
    # jar-end closes the jar's tabs and forgets it; the shared jars can't be ended.
    h.mark()
    h.send(cmd="jar-end", jar="site:a")
    h.wait_event("jar-ended", jar="site:a")
    h.wait_event("closed", id=1)
    h.wait_event("closed", id=2)
    h.send(cmd="jar-end", jar="normal")
    h.wait_event("jar-ended", jar="normal")
    assert [c["value"] for c in h.cookies("normal") if c["name"] == "session"] == ["alice"]
    assert not [e for e in h.events if e["event"] == "closed" and e.get("id") == 3]
    site.reset()
    h.create(4, site.url("/"), jar="site:a")
    assert site.wait_for(lambda e: e["path"] == "/")["user"] is None


def red_width(parent):
    row = parent.row(TOP + 10, 0, W)
    return sum(1 for px in row if close_to(px, (255, 0, 0), 40))


def test_zoom_resizes_red_square(engine, start_host, parent, site):
    h = start_host(engine)
    h.create(1, site.url("/red"))
    deadline = time.time() + 10
    while red_width(parent) == 0 and time.time() < deadline:
        time.sleep(0.3)
    before = red_width(parent)
    assert 95 <= before <= 105, before
    # The shell sends Chromium-style levels: factor = 1.2 ** level.
    h.send(cmd="zoom", id=1, level=math.log(2) / math.log(1.2))
    deadline = time.time() + 10
    while red_width(parent) < 190 and time.time() < deadline:
        time.sleep(0.3)
    assert 190 <= red_width(parent) <= 210, red_width(parent)


def test_quit_exits_cleanly(engine, start_host, site):
    h = start_host(engine)
    h.create(1, site.url("/"))
    assert h.quit() == 0


# ------------------------------------------------------------- Blink only --
# Only the Chromium host checks subresources (WebKit checks page loads).

def test_resource_without_verdict_is_blocked(blink, start_host, site):
    """Fail closed: no answer for a subresource blocks it; the page still loads."""
    h = start_host(blink, {"HYBRID_CHECK_TIMEOUT_MS": "400"})
    h.on_classify = lambda ev: None  # Firefox never answers
    h.create(1, site.url(f"/third-party?via={site.other}"))
    nav = h.wait_event("check-timeout", kind="navigation")
    assert nav["allowed"] is True  # a stalled check never stops browsing
    res = h.wait_event("check-timeout", kind="resource")
    assert res["allowed"] is False and "pixel.svg" in res["url"]
    blocked = h.wait_event("blocked", id=1)
    assert blocked["reason"] == "no verdict"
    assert page_views(site, "/third-party")  # the page itself loaded
    time.sleep(1)
    assert not page_views(site, "/pixel.svg")  # the image never left the engine


def test_no_verdict_is_never_cached(blink, start_host, site):
    h = start_host(blink, {"HYBRID_CHECK_TIMEOUT_MS": "400"})
    silent = [True]
    h.on_classify = lambda ev: None if (silent[0] and ev["kind"] == "resource") else {}
    h.create(1, site.url(f"/third-party?via={site.other}"))
    h.wait_event("blocked", id=1)
    # Firefox answers again: the same request must be asked about anew.
    silent[0] = False
    h.mark()
    site.reset()
    h.send(cmd="reload", id=1)
    h.wait_event("classify", kind="resource")
    site.wait_for(lambda e: e["path"] == "/pixel.svg", what="image after reload")


def test_fail_open_env_restores_old_behaviour(blink, start_host, site):
    h = start_host(blink, {"HYBRID_CHECK_TIMEOUT_MS": "400", "HYBRID_FAIL_OPEN": "1"})
    h.on_classify = lambda ev: None
    h.create(1, site.url(f"/third-party?via={site.other}"))
    res = h.wait_event("check-timeout", kind="resource")
    assert res["allowed"] is True
    site.wait_for(lambda e: e["path"] == "/pixel.svg", what="image loaded despite no verdict")


def test_every_subresource_is_checked(blink, start_host, site):
    """A page's first subresources can be requested before the frame reports
    its new address; they used to skip the check entirely (~1 load in 10)."""
    h = start_host(blink)
    asked = []

    def answer(ev):
        if ev["kind"] == "resource":
            asked.append(ev)
        return {"cache": False}  # so every load asks again

    h.on_classify = answer
    h.create(1, site.url(f"/third-party?via={site.other}"))
    for _ in range(9):
        h.mark()
        h.send(cmd="reload", id=1, skipCache=True)
        h.wait_loaded(1)
    assert len([e for e in asked if "pixel.svg" in e["url"]]) == 10
    assert all(e["top"].startswith(site.base) for e in asked), asked


def test_subresource_of_non_web_page_is_checked(blink, start_host, site, tmp_path):
    """Pages that aren't http(s) (here a file:// page) used to skip the check.
    (A data: page can't be used: Chromium's Private Network Access rules stop
    it from loading anything from localhost at all.)"""
    h = start_host(blink, {"HYBRID_CHECK_TIMEOUT_MS": "400"})
    h.on_classify = lambda ev: None
    page = tmp_path / "page.html"
    page.write_text(f"<img src='http://{site.other}/pixel.svg'>")
    h.create(1, page.as_uri(), wait_loaded=False)
    res = h.wait_event("check-timeout", kind="resource")
    assert res["allowed"] is False
    time.sleep(0.5)
    assert not page_views(site, "/pixel.svg")


def test_substituted_body_is_served(blink, start_host, site):
    h = start_host(blink)
    stand_in = "window.thirdPartyVersion = 'stand-in';"

    def answer(ev):
        if ev["url"].endswith("/thirdparty.js"):
            return {"cache": False, "redirectBody": b64(stand_in), "redirectMime": "application/javascript"}
        return {}

    h.on_classify = answer
    h.create(1, site.url(f"/stand-in-test?via={site.other}"))
    assert site.report("script") == "stand-in"
    assert not page_views(site, "/thirdparty.js")  # the real script was never fetched


def test_redirect_verdict_is_followed(blink, start_host, site):
    h = start_host(blink)

    def answer(ev):
        if ev["url"].endswith("/thirdparty.js"):
            return {"cache": False, "redirectURL": f"http://{site.other}/redirected.js"}
        return {}

    h.on_classify = answer
    h.create(1, site.url(f"/stand-in-test?via={site.other}"))
    assert site.report("script") == "redirected"
    assert not page_views(site, "/thirdparty.js")


def test_unsafe_page_is_reported(blink, start_host, site):
    h = start_host(blink)
    # Page-load verdicts are cached per host, so the flagged page lives on
    # another host than the first page.
    h.on_classify = lambda ev: {"reason": "phishing"} if ev["kind"] == "navigation" and "/red" in ev["url"] else {}
    h.create(1, site.url("/"))
    h.send(cmd="navigate", id=1, url=f"http://{site.other}/red")
    ev = h.wait_event("unsafe", id=1)
    assert ev["reason"] == "phishing"
    time.sleep(0.5)
    assert not page_views(site, "/red")


def test_chromium_flags_keep_quoted_values(blink, start_host, site):
    """HYBRID_CHROMIUM_FLAGS: double quotes keep a value with spaces together."""
    h = start_host(blink, {"HYBRID_CHROMIUM_FLAGS": '--disable-gpu --host-resolver-rules="MAP *.test 127.0.0.1"'})
    h.create(1, f"http://fixtures.test:{site.port}/")
    view = site.wait_for(lambda e: e["path"] == "/", what="page via the resolver rule")
    assert view["host"] == f"fixtures.test:{site.port}"
