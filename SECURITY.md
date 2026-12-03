# Security

HybridFox is a prototype. It runs web pages in three browser engines and
keeps their sign-ins together, so a mistake in it can matter. This page says
what to expect and how to report a problem.

## Reporting a vulnerability

Please report it privately, not in a public issue: on the repository's
**Security** tab, choose **Report a vulnerability** (GitHub's private
reporting). Say what you did, what happened and which versions were involved
(`versions.json`, or the engine button's tooltip).

There is one maintainer and no fixed response time. Reports are read, and a
fix or an answer follows as soon as that allows.

## What is HybridFox's to fix

- The shell (`shell/`): what pages in engine tabs can make Firefox do, the
  cookie mirroring, site rules, separate sign-ins and container jars,
  private windows, the checks engines ask Firefox for.
- The engine hosts (`engine/`): how they handle what pages send them and
  what they pass to the shell.
- The launcher, `setup.sh`, `scripts/deps.py` and the `.deb` build: what is
  downloaded, how it is checked, and how the sandbox is set up.

Bugs in Firefox, Chromium, CEF or WebKitGTK themselves belong with those
projects. If one only matters because of how HybridFox uses the engine, it
is welcome here too.

## What to know before relying on it

These are documented limits, not reports waiting to be made. Details are in
[docs/details.md](docs/details.md).

- **Engine updates don't arrive by themselves.** The Firefox and Chromium
  builds are pinned and Firefox's updater is off (unless the install was
  set up with `./setup.sh --esr`). Security fixes reach an install when the
  pins move and `./setup.sh --update` is run; the browser says so when the
  pins are more than five weeks old. WebKitGTK is your distribution's and
  updates with it.
- **An engine's sandbox is only on where the system allows one.** The engine
  button says "no sandbox" otherwise, and the browser asks before the first
  such tab.
- **Profiles within an engine share one process.** Private windows, separate
  sign-ins and container jars are separate cookie and storage jars, not
  separate processes: an exploit that takes over an engine's main process
  can reach all of them.
- **The engine hosts run with your user's rights**, like Firefox. The
  protocol between them and Firefox is not a security boundary; what pages
  put into it (addresses, titles, messages) is treated as untrusted.
- **Scripts the shell runs in pages.** To compare layouts, keep the scroll
  position and fill a saved login, the shell runs its own scripts in engine
  pages and reads their answers. The answers are the page's to shape and
  are treated as such. A saved password goes only into a page whose origin
  is the login's, when you ask, and is never written to the debug log.
- **Only request filtering by extensions reaches Blink tabs**, and none
  reaches WebKit tabs. See [docs/extension-bridge.md](docs/extension-bridge.md).
