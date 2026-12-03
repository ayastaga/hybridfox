# HybridFox

Several engines, one browser. Firefox on the outside, with Gecko, Blink and WebKit available per tab.

![One tab through Gecko, Blink and WebKit, signed in throughout](docs/screenshots/demo.gif)

## Why

Some sites break in Firefox, or just refuse to load in it. The usual fix is to open Chrome and sign in all over again.

HybridFox lets you switch the engine of the tab you're already on. Same window, same tab strip, and on most sites still signed in. It's a Firefox with two extra engines, not a new browser built from scratch.

- **Three engines per tab**: Gecko by default, Blink (Chromium 156 via CEF) when a site needs it, and WebKit (WebKitGTK) as an experimental third, with fewer protections than the other two
- **Sign-ins carry over**: cookies are shared, so signing in or out on one engine applies to all of them, including tabs that are already open. Best effort: a site that keeps its sign-in outside cookies will ask again
- **Your Firefox extensions still filter**: request blockers like uBlock Origin decide what a Blink tab is allowed to load. Request blocking only, and not all of it: what is and isn't covered is measured in [docs/extension-bridge.md](docs/extension-bridge.md)
- **Firefox's protections follow you**: Safe Browsing and Enhanced Tracking Protection apply to Blink tabs
- **Private windows work**: other engines get an in-memory profile that's thrown away with the private session
- **Site rules**: "always open this site in Chromium", which the tab leaves again when you go elsewhere, plus an offer to switch when a page says your browser isn't supported or uses something only Chromium has
- **Or just the name**: for a site that turns Firefox away by name, Firefox can identify as Chrome there and the page stays in Gecko
- **The basics work in engine tabs**: find in page, printing (through a PDF), HTTP sign-in, Firefox's saved logins on request, and a page with unsaved work is asked before you leave it
- **Separate sign-ins per site**: mark a site (tab menu) so Blink/WebKit never share its cookies with Firefox
- **Camera and microphone ask Firefox**: a Blink or WebKit page that wants them gets Firefox's saved answer for the site, or a bar on the tab asks you
- **Compare a page across engines**: one command opens it in all three, as linked tabs; navigate or reload the one you're looking at and the others follow. _Compare Layout…_ lists the elements whose size differs between engines, the tabs can scroll together, and the comparison can be saved as a report
- **See what breaks where**: each tab lists its page's uncaught errors and failed requests, side by side per engine for a compared page
- **Sandbox state shown**: the engine button says "no sandbox" while an engine runs without one, and the browser asks before the first tab that would run that way
- **Downloads go where Firefox's go**: a file downloaded in a Blink or WebKit tab lands in Firefox's download folder and its downloads list
- **Each engine's own developer tools**: F12 on a Blink or WebKit tab opens Chromium DevTools or the WebKit Inspector for that page
- **Engines you aren't using are stopped**: an engine's process ends five minutes after its last tab, and starts again when a tab needs it
- **Nothing left behind**: other engines keep no history or cache on disk; visits go into Firefox's history

## Status

A working prototype, Linux only. It runs an official, unmodified Firefox and drives the other engines as helper processes drawn inside Firefox's window (X11, so XWayland on Wayland desktops). Expect rough edges.

The Firefox and Chromium builds are pinned, and Firefox's own updater is off, so engine security updates arrive when the pins move (`./setup.sh --update`), not by themselves. The browser says when the pins are old. CI tests the latest Firefox and CEF releases every week and, when they pass, offers the moved pins as a pull request. `./setup.sh --esr` puts Firefox on its Extended Support Release with its own updater on.

## Install

Dependencies (Debian/Ubuntu):

```bash
sudo apt install curl xz-utils bzip2 python3 cmake g++                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              make libx11-dev
sudo apt install libwebkit2gtk-4.1-dev libjson-glib-dev   # optional, for WebKit
```

Build and run:

```bash
git clone https://github.com/ayastaga/hybridfox
cd hybridfox
chmod +x setup.sh hybridfox make-deb.sh
./setup.sh    # downloads Firefox and CEF, builds the engine hosts (~10 min, ~4 GB)
./hybridfox
```

Fedora and Arch package names, the `.deb` build, and the sandbox setup are in [docs/details.md](docs/details.md).

## Usage

|                                 |                                                                           |
| ------------------------------- | ------------------------------------------------------------------------- |
| Switch the current tab's engine | Click the engine button next to the address bar, or `Ctrl+Alt+E` for Gecko ↔ Blink |
| Find, print, inspect in an engine tab | `Ctrl+F`, `Ctrl+P`, `F12`, or the engine button's menu |
| See engines, versions and site rules | Engine button → _Engines and Site Rules…_ |
| Switch any tab                  | Right-click the tab → _Tab Engine_                                        |
| Open a link in another engine   | Right-click the link → _Open Link in New Blink / WebKit Tab_              |
| Always use an engine for a site | Right-click the tab → _Always Open … with …_                              |

Blink tabs get a blue underline, WebKit tabs a purple one. Switching engines reloads the page.

## How it works

A non-Gecko tab is a normal Firefox tab with a blank page in it. The engine's view sits on top of that tab's content area as a child window. Firefox stays in charge of tabs, the address bar, history and cookies, and talks to each engine over a small JSON protocol.

The blank page underneath is also what makes extensions work: it takes on the identity of the site the engine is showing and re-asks each request from there, so an extension sees an ordinary Firefox request and can block it.

More in [docs/details.md](docs/details.md).

## Known limits

- Only cookies are shared, not localStorage or IndexedDB
- Extensions that change pages (password managers, Dark Reader, element hiding) don't reach other engines yet, only request filtering does
- WebKit tabs get Safe Browsing but not tracker or extension filtering yet
- No touchpad momentum scrolling, and blur at fractional display scales, because everything runs through X11
- Google blocks sign-in inside embedded Chromium; sign in on a Gecko tab first
- No location, notifications or screen sharing in Blink and WebKit tabs (camera and microphone do work)
- WebKitGTK is not Safari: comparing finds WebKit engine differences, not Safari-specific ones

Full list in [docs/details.md](docs/details.md), and what each engine gets, side by side, in [its table](docs/details.md#what-each-engine-gets).

## Acknowledgements

- [Firefox](https://www.mozilla.org/firefox/), the browser this is built around
- [CEF](https://bitbucket.org/chromiumembedded/cef), which makes Chromium embeddable
- [WebKitGTK](https://webkitgtk.org/), WebKit for Linux
- [uBlock Origin](https://github.com/gorhill/uBlock), used to test the extension bridge
