"""Questions about what is possible, asked of the real engines.

These aren't tests of things HybridFox does. Each answers a question that
decides whether something is worth building, prints the answer (run with
-rP) and skips instead of failing when the answer is "no": a "no" here is a
finding, not a regression.

  xvfb-run -a -s "-screen 0 1280x1024x24" python3 -m pytest -v -rP -rs tests/test_spikes.py
"""
import os

import pytest

from browserlib import FIREFOX, Browser
from hostlib import HOSTS
from marionette import MarionetteError


@pytest.fixture
def browser(request, tmp_path, site):
    for path in (FIREFOX, HOSTS["blink"]):
        if not os.access(path, os.X_OK):
            pytest.skip(f"not built: {path}")
    b = Browser(tmp_path, request.node.name)
    site.reset()
    yield b
    b.quit()


def blink_tab(b, url):
    i = b.m.js("return HybridTest.openTab(arguments[0], 'blink')", url)
    b.wait_tab(i, lambda t: t["engine"] == "blink" and not t["loading"], what="Blink tab")
    return i


# What sends people to Chromium for a site is often one of these. Embedded
# Chromium (CEF's "Alloy" style, which engine tabs use) has no browser UI of
# its own, and several of them need a device chooser. Are they there at all?
CHROMIUM_ONLY = """(async () => {
  const has = {
    usb: 'usb' in navigator, serial: 'serial' in navigator, hid: 'hid' in navigator,
    bluetooth: 'bluetooth' in navigator,
    showOpenFilePicker: typeof window.showOpenFilePicker === 'function',
    eyeDropper: typeof window.EyeDropper === 'function',
    documentPictureInPicture: 'documentPictureInPicture' in window,
    localFonts: typeof window.queryLocalFonts === 'function',
  };
  // Asking for devices already granted needs no chooser: does the API answer?
  const tried = {};
  for (const api of ['usb', 'hid']) {
    try { tried[api] = 'getDevices: ' + (await navigator[api].getDevices()).length; }
    catch (e) { tried[api] = 'getDevices failed: ' + e.name; }
  }
  try { tried.serial = 'getPorts: ' + (await navigator.serial.getPorts()).length; }
  catch (e) { tried.serial = 'getPorts failed: ' + e.name; }
  // Choosing a device needs the user to have acted, then a chooser.
  try { await navigator.usb.requestDevice({ filters: [] }); tried.requestDevice = 'a device was chosen'; }
  catch (e) { tried.requestDevice = e.name + ': ' + e.message; }
  return { has, tried };
})()"""


def test_which_chromium_only_features_an_engine_tab_has(browser, site):
    """Prints which Chromium-only APIs exist in a Blink tab and what happens
    when a page asks to choose a USB device. With no chooser, requestDevice
    fails at once (NotFoundError, or a security error without a click);
    whether a chooser would appear on a real click needs a person and a
    device: open tests/chromium-only-test.html in a Blink tab for that."""
    b = browser
    i = blink_tab(b, "http://" + site.other + "/")  # localhost: a secure context
    result = b.m.js_async("HybridTest.eval(arguments[0], arguments[1], true).then(resolve)", i, CHROMIUM_ONLY)
    print("in a Blink tab:")
    if not isinstance(result, dict):
        pytest.skip(f"the page gave no answer: {result!r}")
    for name, there in result["has"].items():
        print(f"  {name}: {'present' if there else 'ABSENT'}")
    for name, what in result["tried"].items():
        print(f"  {name}: {what}")
    absent = [n for n, there in result["has"].items() if not there]
    if absent:
        pytest.skip(f"absent in engine tabs: {', '.join(absent)}")


WEBAUTHN = """
const resolve = arguments[arguments.length - 1];
(async () => {
  try {
    const cred = await navigator.credentials.create({ publicKey: {
      rp: { name: 'Spike', id: location.hostname },
      user: { id: new Uint8Array([1, 2, 3, 4]), name: 'ann', displayName: 'Ann' },
      challenge: new Uint8Array(32),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      authenticatorSelection: { userVerification: 'discouraged' },
      timeout: 15000,
    } });
    const data = JSON.parse(new TextDecoder().decode(cred.response.clientDataJSON));
    resolve({ ok: true, origin: data.origin, type: data.type, secure: window.isSecureContext, href: location.href });
  } catch (e) {
    resolve({ ok: false, error: e.name + ': ' + e.message, secure: window.isSecureContext, href: location.href,
              origin: window.origin });
  }
})();
"""


def test_can_firefox_do_a_passkey_ceremony_for_an_engine_page(browser, site):
    """Passkeys don't work in engine tabs. One way they could: the blank
    Gecko page under an engine tab already carries the site's identity, so
    Firefox could run the ceremony there, on the engine page's behalf, and
    hand the result over. This asks whether Firefox lets that page do one
    at all (with Firefox's test authenticator standing in for a key). The
    answer to look for: ok, with the site's origin in what was signed."""
    b = browser
    origin = "http://" + site.other  # localhost: where WebAuthn is allowed without https
    i = blink_tab(b, origin + "/")
    b.wait_tab(i, lambda t: t["identity"] == origin, what="the placeholder carrying the site's identity")
    try:
        added = b.m.command("WebAuthn:AddVirtualAuthenticator", {
            "protocol": "ctap2", "transport": "internal", "hasResidentKey": True,
            "hasUserVerification": True, "isUserConsenting": True, "isUserVerified": True,
        })
    except MarionetteError as e:
        pytest.skip(f"this Firefox has no test authenticator to try with: {e}")
    print("test authenticator:", added)
    b.m.command("Marionette:SetContext", {"value": "content"})
    try:
        b.m.command("WebDriver:SetTimeouts", {"script": 30000})
        result = b.m.command("WebDriver:ExecuteAsyncScript", {"script": WEBAUTHN, "args": []}).get("value")
    except MarionetteError as e:
        result = {"ok": False, "error": f"the script couldn't run in the placeholder: {e}"}
    finally:
        b.m.command("Marionette:SetContext", {"value": "chrome"})
    print("in the placeholder under the Blink tab:", result)
    if not result.get("ok"):
        pytest.skip(f"Firefox refused: {result}")
    assert result["origin"] == origin, f"the ceremony was for another origin than the engine's page: {result}"
