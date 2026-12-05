#!/usr/bin/env python3
"""A tiny sign-in site for testing shared logins across engines.

  python3 tests/signin_site.py [port]     (default 8765, on 127.0.0.1)

Besides the pages a person clicks through, it records every request it
serves, so tests can check what each engine really did without reading
pixels:

  /_log     JSON list of {path, query, engine, user, t}: the engine comes
            from the User-Agent, the user from the session cookie
  /_reset   clears the log

Fixture pages used by the tests:

  /                 the account page (signed in or not)
  /login?u=NAME     signs in (session cookie), redirects to /
  /logout           signs out, redirects to /
  /samesite?v=MODE  re-sets the session cookie with SameSite=MODE only
  /popup            a full-page "Sign in with popup" button
  /popup-login      the popup: signs in, tells window.opener, closes itself
  /confirm          calls confirm() on load and reports the answer to /_log
  /permissions      asks for camera, microphone, location and notifications
                    on load and reports each outcome to /_log
  /media?want=KIND  asks for the camera, the microphone or both (KIND:
                    camera, microphone, both), keeps what it gets and
                    reports granted, refused:ErrorName or unavailable
  /problems         a page with an uncaught error, a console.error and two
                    requests that fail (404): /missing.png, /missing.json
  /problems-markup  a page whose uncaught error's message is HTML markup
  /by-engine        redirects to /?e=ENGINE, a different page per engine
  /visibility       reports document.visibilityState on load and whenever
                    it changes (/_report?vis=STATE)
  /red              a red 100x100 square on white (for zoom tests)
  /third-party?via=HOST   loads an image from HOST (another origin)
  /ads-test         an ad script and a DoubleClick image (uBlock Origin)
  /unsupported      a page that says the browser isn't supported
  /tracker-test     Firefox's test tracker and a harmless third-party image

Served JavaScript avoids backslashes (e.g. /Chrome[/]/ rather than
/Chrome\\//): escaping inside Python strings went wrong before.
"""
import html
import http.server
import json
import sys
import threading
import time
import urllib.parse

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8765

LOG = []
LOG_LOCK = threading.Lock()

ENGINE_JS = """const ua = navigator.userAgent;
const engine = /Firefox[/]/.test(ua) ? 'gecko' : /Chrome[/]/.test(ua) ? 'blink'
  : /AppleWebKit[/]/.test(ua) ? 'webkit' : 'unknown';"""

PAGE = """<!doctype html><title>{title}</title>
<body style="font:22px sans-serif;margin:30px;background:{bg}">
<h1 style="margin:0 0 10px">{title}</h1>
<p id=engine></p>
<p style="font-size:30px"><b id=status>{status}</b></p>
<p><a href="/login?u=alice">Sign in as alice</a> &nbsp; <a href="/logout">Sign out</a>
 &nbsp; <button id=pop style="font:20px sans-serif">Sign in with popup</button>
 &nbsp; <button id=conf style="font:20px sans-serif">Confirm test</button></p>
<p id=msg style="color:#555"></p>
<script>
""" + ENGINE_JS + """
document.getElementById('engine').textContent = 'Engine: ' + engine;
document.getElementById('pop').onclick = () => window.open('/popup-login?u=carol', 'signin', 'width=500,height=400');
window.addEventListener('message', e => {{ if (String(e.data).startsWith('signed-in:')) {{
  document.getElementById('msg').textContent = 'Popup reported: ' + e.data + ' (reloading)';
  setTimeout(() => location.reload(), 800); }} }});
document.getElementById('conf').onclick = () => {{
  document.getElementById('msg').textContent = 'confirm() returned: ' + confirm('Proceed with test?'); }};
</script>"""


def engine_of(ua):
    # Order matters: Chromium's UA also says "AppleWebKit" and "Safari".
    if "Firefox/" in ua:
        return "gecko"
    if "Chrome/" in ua:
        return "blink"
    if "AppleWebKit/" in ua:
        return "webkit"
    return "unknown"


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def user(self):
        for part in self.headers.get("Cookie", "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == "session" and v:
                return v
        return None

    def send(self, body, ctype="text/html; charset=utf-8", cookies=(), status=200, headers=()):
        b = body if isinstance(body, bytes) else body.encode()
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        for c in cookies:
            self.send_header("Set-Cookie", c)
        for k, v in headers:
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def redirect(self, cookie, to="/"):
        self.send_response(302)
        self.send_header("Location", to)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Set-Cookie", cookie)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        q = urllib.parse.parse_qs(u.query)
        arg = lambda k, d="": q.get(k, [d])[0]
        if u.path not in ("/_log", "/_reset"):
            with LOG_LOCK:
                LOG.append({
                    "path": u.path, "query": u.query, "host": self.headers.get("Host", ""),
                    "engine": engine_of(self.headers.get("User-Agent", "")),
                    "user": self.user(), "t": time.time(),
                    # Privacy signals extensions may add to requests.
                    "dnt": self.headers.get("DNT"), "gpc": self.headers.get("Sec-GPC"),
                    "websocket": self.headers.get("Upgrade", "").lower() == "websocket",
                })

        if u.path == "/_log":
            with LOG_LOCK:
                return self.send(json.dumps(LOG), "application/json")
        if u.path == "/_reset":
            with LOG_LOCK:
                LOG.clear()
            return self.send("ok", "text/plain")
        if u.path == "/_report":  # pages report results here; the log keeps them
            return self.send("ok", "text/plain")
        if u.path in ("/favicon.ico", "/pixel.svg"):
            svg = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#d81b60"/></svg>'
            return self.send(svg, "image/svg+xml")
        if u.path == "/login":
            return self.redirect("session=%s; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax" % arg("u", "alice"))
        if u.path == "/logout":
            return self.redirect("session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax")
        if u.path == "/samesite":
            # Same name, value and attributes as /login, only SameSite differs.
            who = self.user() or "alice"
            return self.redirect("session=%s; Path=/; Max-Age=3600; HttpOnly; SameSite=%s" % (who, arg("v", "Strict")),
                                 to="/?samesite=" + arg("v", "Strict"))
        if u.path == "/popup":
            return self.send("""<!doctype html><title>Popup test</title>
<body style="margin:0"><button id=pop style="position:fixed;inset:0;width:100%;height:100%;font:40px sans-serif;background:#ffd166">
Sign in with popup</button>
<script>
document.getElementById('pop').onclick = () => window.open('/popup-login?u=carol', 'signin', 'width=500,height=400');
window.addEventListener('message', e => {
  document.title = 'got ' + e.data;
  fetch('/_report?popup=' + encodeURIComponent(e.data));
});
</script>""")
        if u.path == "/popup-login":
            name = arg("u", "carol")
            return self.send("""<!doctype html><title>Sign-in popup</title>
<body style="font:22px sans-serif;margin:30px;background:#fff3cd"><h1>Signing you in as %s</h1>
<script>
const hasOpener = !!window.opener;
fetch('/_report?opener=' + hasOpener).then(() => {
  if (hasOpener) window.opener.postMessage('signed-in:%s', '*');
  setTimeout(() => window.close(), 300);
});
</script>""" % (html.escape(name), name), cookies=["session=%s; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax" % name])
        if u.path == "/confirm":
            return self.send("""<!doctype html><title>Confirm test</title>
<body style="font:22px sans-serif;margin:30px"><p id=r>asking</p>
<script>
setTimeout(() => {
  const r = confirm('Proceed with test?');
  document.getElementById('r').textContent = 'confirm returned ' + r;
  document.title = 'confirm ' + r;
  fetch('/_report?confirm=' + r);
}, 200);
</script>""")
        if u.path == "/permissions":
            # Asks for each device permission on load and reports what came
            # of it: granted, refused, unavailable (the engine has no such
            # API here), pending (no answer within 4 s), or error-N for a
            # location error other than "permission denied".
            return self.send("""<!doctype html><title>Permissions test</title>
<body style="font:22px sans-serif;margin:30px"><p id=r>asking</p>
<script>
const out = {};
const settle = (name, p) => Promise.race([
  p.catch(() => 'refused'),
  new Promise(r => setTimeout(() => r('pending'), 4000)),
]).then(v => { out[name] = v; });
const media = want => (navigator.mediaDevices && navigator.mediaDevices.getUserMedia)
  ? navigator.mediaDevices.getUserMedia(want).then(s => { s.getTracks().forEach(t => t.stop()); return 'granted'; })
  : Promise.resolve('unavailable');
// Error code 1 is "permission denied". Any other error (reported as
// error-2, error-3) means the page was let through and only the position
// itself failed, so it doesn't count as refused.
const geo = () => navigator.geolocation
  ? new Promise(r => navigator.geolocation.getCurrentPosition(
      () => r('granted'), e => r(e.code === 1 ? 'refused' : 'error-' + e.code)))
  : Promise.resolve('unavailable');
const notify = () => window.Notification
  ? Promise.resolve(Notification.requestPermission()).then(v => v === 'granted' ? 'granted' : 'refused')
  : Promise.resolve('unavailable');
Promise.all([
  settle('camera', media({video: true})),
  settle('microphone', media({audio: true})),
  settle('geolocation', geo()),
  settle('notifications', notify()),
]).then(() => {
  document.getElementById('r').textContent = JSON.stringify(out);
  fetch('/_report?permissions=' + encodeURIComponent(JSON.stringify(out)));
});
</script>""")
        if u.path == "/problems":
            return self.send("""<!doctype html><title>Problems</title>
<body style="font:22px sans-serif;margin:30px"><h1>Problems</h1>
<img src="/missing.png" alt="">
<script>
console.error('boom-console');
fetch('/missing.json').catch(() => {});
</script>
<script>throw new Error('boom-uncaught');</script>""")
        if u.path == "/problems-markup":
            return self.send("""<!doctype html><title>Problems markup</title>
<body><h1>Markup</h1>
<script>throw new Error('<img src=x onerror=alert(1)>');</script>""")
        if u.path == "/by-engine":
            self.send_response(302)
            self.send_header("Location", "/?e=" + engine_of(self.headers.get("User-Agent", "")))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if u.path == "/media":
            return self.send("""<!doctype html><title>Media test</title>
<body style="font:22px sans-serif;margin:30px"><p id=r>asking</p>
<script>
const want = new URLSearchParams(location.search).get('want') || 'camera';
const ask = {video: want !== 'microphone', audio: want !== 'camera'};
// The stream is kept, so the page goes on using the devices.
const asked = (navigator.mediaDevices && navigator.mediaDevices.getUserMedia)
  ? navigator.mediaDevices.getUserMedia(ask).then(s => { window.stream = s; return 'granted'; },
                                                  e => 'refused:' + e.name)
  : Promise.resolve('unavailable');
asked.then(r => {
  document.getElementById('r').textContent = r;
  document.title = 'media ' + r;
  fetch('/_report?media=' + encodeURIComponent(r));
});
</script>""")
        if u.path == "/visibility":
            return self.send("""<!doctype html><title>Visibility</title>
<body style="font:22px sans-serif;margin:30px"><p id=r></p>
<script>
const tell = () => {
  document.getElementById('r').textContent = document.visibilityState;
  fetch('/_report?vis=' + document.visibilityState);
};
document.addEventListener('visibilitychange', tell);
tell();
</script>""")
        if u.path == "/red":
            return self.send("""<!doctype html><title>Red square</title>
<body style="margin:0;background:#fff"><div style="width:100px;height:100px;background:#f00"></div>""")
        if u.path == "/third-party":
            via = arg("via", "localhost:%d" % PORT)
            return self.send("""<!doctype html><title>Third-party image</title>
<body style="font:22px sans-serif;margin:30px"><h1>Third-party image</h1>
<img src="http://%s/pixel.svg?from=third-party" width=16 height=16 alt="">""" % html.escape(via))
        if u.path == "/auth":
            # HTTP sign-in: only ann with her password gets the page.
            import base64
            given = self.headers.get("Authorization", "")
            if given != "Basic " + base64.b64encode(b"ann:secret").decode():
                return self.send("sign in first", "text/plain", status=401,
                                 headers=[("WWW-Authenticate", 'Basic realm="Test Realm"')])
            return self.send("""<!doctype html><title>Signed in over HTTP</title>
<body><p>Hello ann.</p><script>fetch('/_report?auth=ann');</script>""")
        if u.path == "/tall":
            # Taller than any window, with a word to find three times.
            return self.send("""<!doctype html><title>Tall page</title>
<body style="margin:0;font:22px sans-serif"><p id=top>needle at the top</p>
<div style="height:2500px"></div><p id=middle>a needle in the middle</p>
<div style="height:2500px"></div><p id=bottom>and a needle at the bottom</p>""")
        if u.path == "/layout":
            # One box whose height depends on the engine that asked, among
            # things that are the same everywhere.
            height = {"gecko": 100, "blink": 140, "webkit": 180}.get(engine_of(self.headers.get("User-Agent", "")), 60)
            return self.send("""<!doctype html><title>Layout</title>
<body style="margin:0;font:20px/30px monospace"><h1 id=head style="margin:0;height:40px">Layout</h1>
<div id=box style="height:%dpx;width:300px;background:#cde"></div>
<p id=after style="margin:0;height:30px;width:300px">after the box</p>
<div id=tail style="height:3000px;width:50px"></div>""" % height)
        if u.path == "/login-form":
            return self.send("""<!doctype html><title>Sign in</title>
<body style="font:22px sans-serif;margin:30px"><form id=f onsubmit="return false">
<input id=u name=username type=text autocomplete=username>
<input id=p name=password type=password autocomplete=current-password>
</form><iframe src="/login-frame" width=300 height=80></iframe><script>
const u = document.getElementById('u'), p = document.getElementById('p');
let events = 0;
for (const el of [u, p]) el.addEventListener('input', () => {
  events++;
  if (u.value && p.value) fetch('/_report?form=' + encodeURIComponent(u.value + ':' + p.value) + '&events=' + events);
});
</script>""")
        if u.path == "/login-frame":
            return self.send("""<!doctype html><body><input id=fp type=password><script>
document.getElementById('fp').addEventListener('input', e => fetch('/_report?frame=' + encodeURIComponent(e.target.value)));
</script>""")
        if u.path == "/storage":
            # Site storage: ?set=x stores x; either way the page reports
            # what is stored.
            return self.send("""<!doctype html><title>Storage</title><script>
const set = new URLSearchParams(location.search).get('set');
if (set) localStorage.setItem('hybrid', set);
fetch('/_report?stored=' + encodeURIComponent(localStorage.getItem('hybrid') || 'nothing'));
</script>""")
        if u.path == "/unload":
            # Objects to being left, once something has happened in it.
            return self.send("""<!doctype html><title>Unsaved work</title>
<body style="font:22px sans-serif;margin:30px"><p>Unsaved work here.</p><script>
window.addEventListener('beforeunload', e => { e.preventDefault(); e.returnValue = 'x'; });
</script>""")
        if u.path == "/feature":
            # Uses something only Chromium has, without checking for it.
            return self.send("""<!doctype html><title>Needs WebUSB</title>
<body><p>Looking for USB devices.</p><script>
navigator.usb.getDevices().then(d => fetch('/_report?usb=' + d.length));
</script>""")
        if u.path == "/download":
            # A file sent as an attachment; says which engine fetched it.
            # |name| goes into the header as it is, so a test can ask for
            # a name that tries to leave the download folder.
            body = "downloaded by %s\n" % engine_of(self.headers.get("User-Agent", ""))
            return self.send(body, "application/octet-stream",
                             headers=[("Content-Disposition", 'attachment; filename="%s"' % arg("name", "report.txt"))])
        if u.path.startswith("/files/"):
            # Something no engine can show, and not marked as an attachment.
            return self.send(b"PK\x05\x06" + bytes(18), "application/zip")
        if u.path == "/tp-page":
            # An image from another site that sets a cookie there: a
            # third-party cookie. (SameSite=None is what lets a browser take
            # one at all, and needs Secure; browsers accept that from
            # localhost over plain http.)
            via = arg("via", "localhost:%d" % PORT)
            return self.send("""<!doctype html><title>Third-party cookie</title>
<body style="font:22px sans-serif;margin:30px"><h1>Third-party cookie</h1>
<img src="http://%s/tp-cookie" width=16 height=16 alt="">""" % html.escape(via))
        if u.path == "/tp-cookie":
            svg = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#1b60d8"/></svg>'
            return self.send(svg, "image/svg+xml",
                             cookies=["tp=1; Path=/; Max-Age=3600; SameSite=None; Secure"])
        if u.path == "/stand-in-test":
            # A third-party script; the page reports whether the copy that ran
            # was the real one or a stand-in an extension (or the engine)
            # substituted.
            via = arg("via", "localhost:%d" % PORT)
            return self.send("""<!doctype html><title>Stand-in test</title>
<body style="font:22px sans-serif;margin:30px"><p id=r>checking</p>
<script src="http://%s/thirdparty.js"></script>
<script>
const v = window.thirdPartyVersion || 'none';
document.getElementById('r').textContent = 'script: ' + v;
document.title = 'script ' + v;
fetch('/_report?script=' + v);
</script>""" % html.escape(via))
        if u.path == "/thirdparty.js":
            return self.send("window.thirdPartyVersion = 'real';", "application/javascript")
        if u.path == "/redirected.js":
            return self.send("window.thirdPartyVersion = 'redirected';", "application/javascript")
        # ---- extension-bridge coverage (docs/extension-bridge.md)
        if u.path == "/fx/clearurls":
            # Tracking parameters on a third-party image; ClearURLs strips
            # them by redirecting the request.
            via = arg("via", "localhost:%d" % PORT)
            return self.send("""<!doctype html><title>ClearURLs fixture</title>
<img src="http://%s/pixel.svg?utm_source=newsletter&utm_medium=email&id=7" width=4 height=4>""" % html.escape(via))
        if u.path == "/fx/websocket":
            via = arg("via", "localhost:%d" % PORT)
            return self.send("""<!doctype html><title>WebSocket fixture</title><script>
const ws = new WebSocket('ws://%s/ws');
ws.onerror = ws.onclose = () => fetch('/_report?ws=closed');
</script>""" % html.escape(via))
        if u.path == "/ws":
            return self.send("no websockets here", "text/plain", status=400)

        # ---- for scripts/bench.py
        if u.path == "/many":
            # N third-party images, to measure the cost of checking each one.
            n, via = int(arg("n", "50")), arg("via", "localhost:%d" % PORT)
            imgs = "".join('<img src="http://%s/pixel.svg?i=%d" width=4 height=4>' % (html.escape(via), i)
                           for i in range(n))
            return self.send("<!doctype html><title>Many</title><body>" + imgs)
        if u.path == "/setprobe":
            # Readable from page script (not HttpOnly), so another engine's
            # page can see the moment it arrives.
            return self.send("<!doctype html><title>set</title>",
                             cookies=["probe=%s; Path=/; Max-Age=3600; SameSite=Lax" % arg("v", "1")])
        if u.path == "/cookiewatch":
            want = arg("v", "1")
            return self.send("""<!doctype html><title>watching</title><script>
const want = 'probe=%s';
const t = setInterval(() => {
  if (document.cookie.split('; ').includes(want)) {
    clearInterval(t);
    fetch('/_report?seen=' + encodeURIComponent(want));
  }
}, 10);
</script>""" % html.escape(want))
        if u.path == "/tracker-test":
            return self.send("""<!doctype html><title>Tracker test</title>
<body style="font:22px sans-serif;margin:30px"><h1>Tracker test</h1>
<p>This page loads a third-party test tracker (itisatracker.org, from Firefox's built-in test list)
and a third-party image that is not a tracker.</p>
<img src="https://itisatracker.org/pixel.gif?from=tracker-test" width=1 height=1 alt="">
<img src="https://example.org/not-a-tracker.gif" width=1 height=1 alt="">
<p><a href="http://itisatrap.org/firefox/its-a-trap.html">Open Firefox's test phishing page</a></p>""")
        if u.path == "/ads-test":
            return self.send("""<!doctype html><title>Ads test</title>
<body style="font:22px sans-serif;margin:30px"><h1>Ads test</h1>
<p id=engine></p><p id=ads style="font-size:26px"><b>checking</b></p>
<script src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js"></script>
<img id=dc src="https://ad.doubleclick.net/ddm/ad/N1234.example/B5678;sz=300x250" width=1 height=1 alt="">
<script>
""" + ENGINE_JS + """
document.getElementById('engine').textContent = 'Engine: ' + engine;
const a = window.adsbygoogle;
// Google's real script leaves {loaded, pageState, push}; uBlock Origin's
// stand-in only {loaded, push} (measured 2026-11, uBlock Origin 1.75.4).
const standIn = !!(a && a.loaded === true && !('pageState' in a));
document.getElementById('ads').innerHTML = standIn
  ? '<b style="color:#1d7f4e">Ad script replaced by a stand-in</b>'
  : '<b style="color:#b4232a">No stand-in: the ad script was not intercepted</b>';
// What the ad script left behind, to tell the real one from a stand-in.
const info = a ? { isArray: Array.isArray(a), keys: Object.keys(a).sort().join(','),
  push: typeof a.push === 'function' ? a.push.toString().length : -1,
  scripts: document.scripts.length, iframes: document.querySelectorAll('iframe').length } : null;
fetch('/_report?adsinfo=' + encodeURIComponent(JSON.stringify(info)));
const img = document.getElementById('dc');
const report = loaded => fetch('/_report?standin=' + standIn + '&doubleclick=' + (loaded ? 'loaded' : 'blocked'));
if (img.complete) report(img.naturalWidth > 0);
else { img.onload = () => report(true); img.onerror = () => report(false); }
</script>""")
        if u.path == "/unsupported":
            return self.send("""<!doctype html><title>Video Calls</title>
<body style="font:22px sans-serif;margin:30px"><h1>Video Calls</h1>
<p><b>Your browser is not supported.</b> Please use Google Chrome or Microsoft Edge.</p>""")
        if u.path != "/":
            return self.send("not found", "text/plain", status=404)
        who = self.user()
        status = ("Signed in as " + html.escape(who)) if who else "Not signed in"
        self.send(PAGE.format(title="Example Account", status=status, bg="#e6f4ec" if who else "#fdeaea"))


if __name__ == "__main__":
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), H)
    print(f"serving on http://127.0.0.1:{PORT}/", flush=True)
    srv.serve_forever()
