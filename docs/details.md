# HybridFox in detail

The short version is in the [README](../README.md). This page has the rest:
requirements for other distributions, the `.deb` package, the engines'
sandboxes, each feature with the tests behind it, how it works, the tests,
troubleshooting and the full list of known limits.

HybridFox runs an unmodified, official Firefox build, Chromium 156 through
CEF (the Chromium Embedded Framework) and WebKit through WebKitGTK. Nothing
is compiled from Firefox's, Chromium's or WebKit's source. The exact builds
are pinned, with checksums, in [`versions.json`](../versions.json).

What the claims below rest on: each names the automated tests that check it
(in [`tests/`](../tests/), run in CI and under `xvfb-run`), or says it is
untested. See [What's tested](#whats-tested) for the full list, and
[benchmarks.md](benchmarks.md) for measured costs.

![One tab through Gecko, Blink and WebKit, signed in throughout](screenshots/demo.gif)

| Gecko | Blink | WebKit |
| --- | --- | --- |
| ![The test site in a Gecko tab](screenshots/engine-gecko.png) | ![The same tab in Blink, still signed in](screenshots/engine-blink.png) | ![The same tab in WebKit, still signed in](screenshots/engine-webkit.png) |

| uBlock Origin in a Blink tab | A private window |
| --- | --- |
| ![uBlock Origin's stand-in served to a Blink tab; the engine button counts 3 blocked requests](screenshots/ublock-blink.png) | ![A Blink tab in a private window, not signed in](screenshots/private-window.png) |

These come from a scripted run under Xvfb
([`scripts/screenshots.py`](../scripts/screenshots.py)); the striped address
bar is Firefox's sign that a script is driving it.

## Requirements

- x86_64 or ARM64 (aarch64) Linux, any desktop. On Wayland (GNOME, KDE) it
  runs through XWayland, which those desktops start automatically.
- About 4 GB of disk.
- Build tools: `curl xz bzip2 python3 cmake g++ make` and the X11 headers.
- Optional, for the WebKit engine: WebKitGTK's development files. Setup
  builds the WebKit engine when they're present and says how to add them
  otherwise.

```bash
# Debian/Ubuntu
sudo apt install curl xz-utils bzip2 python3 cmake g++ make libx11-dev
sudo apt install libwebkit2gtk-4.1-dev libjson-glib-dev libsoup-3.0-dev pkg-config  # WebKit
# Fedora
sudo dnf install curl xz bzip2 python3 cmake gcc-c++ make libX11-devel
# Arch
sudo pacman -S --needed curl xz bzip2 python cmake gcc make libx11
```

Tested on Ubuntu 26.04 (aarch64) and, in CI, Ubuntu 24.04 (x86_64). Fedora
and Arch package names are given but those systems are untested.

## Build and run

```bash
./setup.sh          # downloads the pinned Firefox + CEF and the engine hosts
./hybridfox         # starts the browser
```

**The engine hosts are downloaded when they can be.** They are two small
programs (`chromium-host`, `webkit-host`). CI builds them for every change
to their sources or to the CEF pin, on Ubuntu 24.04 for x86_64 and ARM64,
and publishes them as a GitHub release named after exactly those inputs
(`scripts/deps.py hosts-key`). `./setup.sh` asks for the release with its
own checkout's key, so what it downloads is never a host built from other
code; then no compiler is needed and setup takes as long as the downloads.
It builds them itself, as it always did, when there is no such release (the
host sources were edited), when the download doesn't run here (a system
older than the one they were built on), or with `./setup.sh --build`, which
needs `cmake g++ make` and the X11 headers (and WebKitGTK's development
files for the WebKit host).

The download is checked against the checksum published beside it, which
catches a damaged file, not a dishonest one: using it is trusting this
project's GitHub releases, as running the sources is trusting its
repository. `--build` doesn't.
*Test:* `test_prebuilt_hosts_are_named_the_same_everywhere` (the names
agree). Untested: the download path itself, and the workflow that
publishes.

**`install.sh` does all of it in one step** (see the README): it asks, then
installs the system packages with `apt`, `dnf` or `pacman`; puts the source
in `~/.local/share/hybridfox-src` (or uses the checkout it is run from);
runs `./setup.sh`; offers the two `sudo` commands that turn on Chromium's
sandbox where the system needs them; and adds a `hybridfox` command to
`~/.local/bin` and HybridFox to the app menu. Untested.

`./hybridfox --debug` also prints every message between Firefox and the
engines to the terminal. `./setup.sh --update` moves the pins in
`versions.json` to the latest Firefox and CEF releases, downloads and checks
them, and rebuilds. `./setup.sh --esr` does the same with Firefox's Extended
Support Release and leaves Firefox's own updater on: ESR updates are
security fixes only, come from Mozilla, and don't move the internals the
shell depends on (`--release` goes back). Untested: HybridFox on an ESR
build, and that Firefox's updater leaves the files `setup.sh` adds in
place; run the tests after switching.

Your profile lives in `~/.local/share/hybridfox/`, separate from your normal
Firefox and Chrome profiles. (Earlier versions, called "Hybrid Browser", used
`~/.local/share/hybrid-browser/`; the launcher moves it the first time.
Test: `test_old_profile_folder_is_migrated`.)

### Installing as a .deb (Debian, Ubuntu)

After `./setup.sh`, you can package your build and install it like any app:

```bash
./make-deb.sh                     # maintainer: $MAINTAINER, or your git name and email
sudo apt install ./hybridfox_*.deb
hybridfox
```

The package installs to `/opt/hybridfox`, adds a *HybridFox* entry to your
app menu and turns on Chromium's sandbox during installation. It's built for
your machine's processor and is about 400 MB. Remove it with
`sudo apt remove hybridfox`. It bundles an official, Firefox-branded build,
so it is for your own machines: read
[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) before sharing it.

### Sandboxes

Each engine can run its pages in a sandbox of its own, which keeps a page
that takes over the engine away from your files and other programs. Both
depend on what the system allows.

**Chromium's sandbox** needs unprivileged user namespaces. Ubuntu 23.10 and later
restrict them, and the launcher then warns that Chromium tabs run without the
sandbox. To enable it, run once:

```bash
sudo scripts/apparmor.sh install
```

That installs an AppArmor profile for the engine host that asks for user
namespaces and confines nothing, which is how those systems allow their own
browsers (`scripts/apparmor.sh print` shows it, `remove` takes it out). The
`.deb` installs it for you. On a system that restricts user namespaces
without AppArmor 4, the older way still works (paths are printed in the
warning):

```bash
sudo chown root:root engine/build/out/chrome-sandbox
sudo chmod 4755 engine/build/out/chrome-sandbox
```

Untested: the profile (the tests run where it isn't installed).

**WebKit's sandbox** runs each page's process inside bubblewrap (`bwrap`,
installed with WebKitGTK). WebKitGTK leaves it off unless asked, and once
asked a page that can't be sandboxed doesn't load at all, so the WebKit host
tries `bwrap` when it starts and turns the sandbox on only where that
works. Where it doesn't (user namespaces restricted, and no exemption for
`bwrap`), WebKit tabs run without it, and the reason is in the terminal
output (`[hybrid] webkit: sandbox off: ...`). `HYBRID_WEBKIT_SANDBOX=0`
keeps it off; `=1` turns it on without trying first.
*Tests:* `test_webkit_pages_run_in_the_sandbox` (skipped where `bwrap`
can't make a sandbox), `test_webkit_sandbox_can_be_kept_off`. Untested with
the sandbox on: everything else, including a real camera or microphone.

**The browser says which it is**, since a terminal warning is easy to miss
(and never seen when starting from the app menu): each engine reports
whether its sandbox is on when it starts, and while it's off the engine
button reads "Blink · no sandbox" or "WebKit · no sandbox", with the reason
in its tooltip.
*Tests:* `test_ready_reports_sandbox_state`,
`test_engine_button_says_sandbox_is_off`,
`test_sandboxed_webkit_tab_opens_without_asking` (the button with WebKit's
sandbox on; skipped where `bwrap` can't make one). Untested: WebKit's
"no sandbox" label.

**And asks first.** The first tab that would move to an engine without its
sandbox doesn't, until you agree: a bar on the tab says the sandbox is off,
with *Open Anyway*. Agreeing holds for that engine in every window until the
browser closes, and opens every tab waiting behind the bar; closing the bar
leaves the tab where it was. Site rules, links, menus and restored sessions
all wait the same way. `HYBRID_ALLOW_NO_SANDBOX=1` agrees in advance.
*Tests:* `test_first_unsandboxed_tab_asks_once`,
`test_site_rule_waits_for_the_sandbox_answer`. Untested: clicking the bar's
button (the tests use the test hook), and restored sessions.

The automated tests run both engines without their sandboxes
(`HYBRID_NO_SANDBOX=1`, `HYBRID_WEBKIT_SANDBOX=0`), apart from the WebKit
sandbox tests above: CI runners restrict user namespaces. They also agree
to that in advance (`HYBRID_ALLOW_NO_SANDBOX=1`), apart from the tests of
the bar. To run the whole
suite with WebKit's sandbox where it works, set
`HYBRID_WEBKIT_SANDBOX=auto` before `pytest`.

## Using it

- **Switch the current tab's engine:** click the engine button next to the
  address bar (**Gecko**, **Blink** or **WebKit**) and pick an engine, or press
  **Ctrl+Alt+E** to go between Gecko and Blink (WebKit, which is for
  comparing, is chosen from the menu). The page reloads in the chosen
  engine, scrolled to where it was.
- **Switch any tab:** right-click it and use *Tab Engine*.
- **Open a link with another engine:** right-click the link and choose *Open
  Link in New Blink Tab* or *Open Link in New WebKit Tab*.
- Blink tabs have a blue underline in the tab strip, WebKit tabs a purple one.

Switching itself is tested (`test_one_tab_through_three_engines_stays_signed_in`);
the menus, context-menu items and the Ctrl+Alt+E shortcut are not.

**You stay signed in across engines.** All engines share one cookie jar:
sign in on any engine and the others are signed in too, even tabs that are
already open, and signing out works the same way.
*Tests:* `test_one_tab_through_three_engines_stays_signed_in`,
`test_webkit_sign_in_reaches_new_blink_tab`,
`test_live_sign_out_relays_from_blink_to_webkit`,
`test_samesite_only_change_*`, `test_engine_cookie_expiry_units`.

**Popups and dialogs.** Sign-in popups keep their connection to the page
that opened them, and alert, confirm and prompt dialogs work in engine tabs
(they appear as Firefox's own prompts).
*Tests:* `test_popup_keeps_opener_and_closes_itself`, `test_dialog_round_trip`
(engine side, both engines). Untested: the Firefox prompt itself.

**Every window, including private windows.** Engine tabs work in all
windows. In a private window they use a separate in-memory profile that
shares sign-ins only with that private session and is discarded, together
with Firefox's private data, when the last private window closes.
*Tests:* `test_private_window_isolation_and_discard`,
`test_private_end_discards_private_profile`.

**Your Firefox extensions filter Chromium tabs' requests.** Extensions that
block or redirect requests decide the requests a Chromium tab's pages make,
with their own lists and your settings: blocked requests are cancelled, and
stand-ins an extension substitutes (uBlock Origin's harmless replacement
scripts) are served to the page. This works because the blank Gecko page
under each Chromium tab takes on the site's identity and asks for each
request from there, so extensions see an ordinary Firefox request; nothing
is downloaded twice. What is and isn't covered, measured with uBlock Origin,
ClearURLs and Privacy Badger, is in
[extension-bridge.md](extension-bridge.md).
*Tests:* `test_ublock_origin_filters_blink_tab`,
`test_placeholder_takes_site_identity`, `test_substituted_body_is_served`,
`test_redirect_verdict_is_followed`. WebKit tabs aren't filtered by
extensions (see Known limits).

**Firefox's protections apply to Chromium tabs.** Before a Chromium tab
loads a page, Firefox checks it with Safe Browsing; a phishing or malware
page opens in Gecko instead, showing Firefox's own warning. Third-party
requests from Chromium pages are checked against Firefox's Enhanced Tracking
Protection lists, following your protection level, its private-window
setting and your per-site exceptions. The engine button shows how many
requests were blocked ("Blink · 3 blocked"). If Firefox doesn't answer a
check within 1.5 s, the request is blocked ("fail closed"), except page
loads, which go ahead so a stall can't stop browsing; `HYBRID_FAIL_OPEN=1`
allows both.
*Tests:* `test_safe_browsing_sends_unsafe_page_to_gecko`,
`test_tracking_protection_blocks_trackers_in_blink`,
`test_resource_without_verdict_is_blocked`, `test_no_verdict_is_never_cached`,
`test_fail_open_env_restores_old_behaviour`,
`test_every_subresource_is_checked`,
`test_subresource_of_non_web_page_is_checked`. Untested: protection levels
other than the tracking-protection pref, private-window settings and
per-site exceptions.

**No Chromium traces on disk.** Chromium's working folder lives in a
temporary folder in memory (`$XDG_RUNTIME_DIR`) and is deleted when the
browser closes. Sign-ins come from Firefox's cookie jar, and pages you visit
in engine tabs are recorded in Firefox's history (except in private
windows). Set `HYBRID_CHROMIUM_PERSIST=1` to keep a Chromium profile instead.
*Tests:* `test_no_chromium_profile_left_on_disk`,
`test_engine_visits_go_to_firefox_history`.

**Per-site rules.** Right-click a tab and choose *Always Open example.com
with…*; visits to that site then open with that engine. When a page in a
Gecko tab says it doesn't support your browser, a bar offers to open it in
Chromium, once or always. Rules can't be created from private windows,
since that would record a site you visited privately.
*Tests:* `test_site_rule_opens_site_in_its_engine`,
`test_refusal_bar_offers_chromium`, `test_private_window_isolation_and_discard`.

**Separate sign-ins for chosen sites.** Right-click a tab and choose *Keep
example.com Sign-ins Separate from Firefox*. Engine tabs for that site then
use a profile of their own, in memory, that starts signed out: Firefox's
cookies for the site never reach Blink or WebKit, and cookies those engines
set for it never come back to Firefox, in either kind of tab. Tabs already
open reopen in the right profile when you turn it on or off, and typing
another site's address in such a tab moves it to the shared profile.
Separate sign-ins last until the browser closes (or the engine crashes), are
shared between that site's tabs in one engine but not between engines, and
are cleared when you clear all cookies in Firefox. The setting can't be
changed from private windows, but it applies there, with private profiles
of their own that end with the private session. Use it for a site you want
an engine to treat as a stranger: a second account, or a page you don't
trust with your Firefox sign-in.
*Tests:* `test_separate_site_keeps_sign_ins_apart`,
`test_separate_site_setting_is_not_recorded_from_private_windows`,
`test_separate_site_jars_are_apart_and_never_mirrored` (both engines).
Untested: the tab menu item.

What it doesn't do: the separate profile is a separate cookie and storage
jar, not a separate process. The engine's main process still holds every
profile, so an exploit that takes over that process can reach your shared
sign-ins too. Links followed inside a separate site's page stay in its
profile (so sign-in redirects through other sites keep working), and
removing just that site's data in Firefox ("Forget About This Site") doesn't
reach the separate profile; clearing all cookies does.

**Downloads.** A file downloaded in a Blink or WebKit tab is fetched by
that engine (it has the page's cookies) and saved into the folder Firefox
saves its own downloads to. A bar on the tab says it is downloading, with
*Cancel*, and then that it is there, with *Show in Folder*; the finished
file is also listed among Firefox's downloads (the toolbar panel and the
Library). A file with the same name is never replaced (`report (1).txt`),
and a name a site sends can't put the file outside the folder or hide it.
What an engine can't show is downloaded, whether or not the site marked it
as an attachment.
*Tests:* `test_downloads_are_saved_and_reported` (both engine hosts),
`test_engine_download_lands_in_firefoxs_folder_and_list` (Blink). Untested:
*Cancel*, a failed download, WebKit in the whole browser, a download begun
in a popup, private windows.

What it doesn't do: Firefox's "always ask where to save" isn't followed (the
engines always save to the folder), downloads aren't checked by Safe
Browsing as Firefox's own are, there is no progress in the bar, and a
download isn't listed until it has finished. A link that opens a new tab
only to download leaves that tab open and blank.

**The engine's own developer tools.** Firefox's tools would inspect the
blank page underneath an engine tab. *Open Chromium DevTools* / *Open WebKit
Inspector* in the engine button's menu, or F12 or Ctrl+Shift+I on an engine
tab, opens the engine's own for the page: Chromium's in a window of their
own, WebKit's in a window or docked in the page.
*Test:* `test_engine_tools_open_and_close_with_the_host` (both engine
hosts: the host keeps working and exits cleanly with them open; for
Chromium, that a window appears). Untested: the menu item and the keys, and
anything inside the tools.

**An engine nobody uses is stopped.** Each engine costs a few hundred MB
while it runs (see [benchmarks.md](benchmarks.md)). Five minutes after its
last tab has closed or moved to another engine, its process is stopped; the
next tab that wants it starts it again, with Firefox's sign-ins, as on first
use. It is kept running while it holds sign-ins that exist nowhere else: a
separate site's, or a container's. `HYBRID_ENGINE_IDLE_SECS` sets the time
in seconds; `0` never stops an engine.
*Test:* `test_idle_engine_is_stopped_and_starts_again` (Blink). Untested:
WebKit, and a tab opened in the moment the engine is stopping.

**Tabs you aren't looking at rest.** An engine tab that isn't the selected
one is a background tab to its engine, as in any browser: the page sees
itself hidden, and the engine stops drawing it and slows its timers. Sound
keeps playing.
*Test:* `test_hidden_tab_is_a_background_tab_to_its_page` (both engines).

**Addresses a page chooses stay web addresses.** A page decides its icon's
address, what a popup opens and, through the engine, the address its tab
reports. Firefox's side acts on those with the browser's own authority, so
it takes only `http`/`https` from them: an icon is never fetched from a
local file or one of Firefox's own pages, a popup asking for anything else
gets a blank tab, and switching a tab to Gecko opens a local file only if
Firefox itself gave the tab that address (the address bar, a bookmark).
*Tests:* `test_page_cannot_make_firefox_fetch_a_local_file_as_its_icon`,
`test_popup_asking_for_a_local_file_gets_a_blank_tab`,
`test_engine_reported_local_file_is_not_opened_in_gecko`. This is not a
defence against an engine that has been taken over without its sandbox:
that already has everything your account can reach.

**Crash recovery.** If an engine's process crashes, it is restarted and its
tabs reopen where they were, still signed in. After 3 crashes in 2 minutes
it is left stopped, and the engine button says so ("Blink · stopped").
*Tests:* `test_engine_crash_reopens_tabs`,
`test_engine_gives_up_after_three_crashes`.

**Rules in both directions.** A site's rule also applies to a tab that is
already on another engine: typing (or opening a bookmark for) a site whose
rule names another engine moves the tab there. And a tab that is on an
engine *because of* a site's rule goes back to Gecko when another site's
address is typed in it, so one site that needs Chromium doesn't leave the
tab in Chromium for everything after. A tab you put on an engine yourself
stays there, links followed inside a page stay with the page (sign-in
redirects depend on it), and compared tabs never move.
*Test:* `test_site_rules_work_in_both_directions`.

**The offer of a rule.** The second time you switch the same site to
Chromium by hand, a bar offers to always open it that way (*Always*, or
*Don't Ask for This Site*). The counts live in a pref (`hybrid.switchCounts`,
the 50 most recent sites) and are never kept for private windows.
*Test:* `test_repeated_manual_switches_offer_a_rule`.

**Identifying as Chrome.** Many sites that turn Firefox away only look at
its name. For those there is something cheaper than another engine: the
bar that offers Chromium offers *Identify as Chrome* first, and Firefox
then tells that site (and only that site) that it is Chrome. The page stays
a Gecko tab, with your extensions, containers and saved logins. The engine
button reads "Gecko · as Chrome"; the tab's menu has *Identify as Chrome on
example.com* to turn it off, and the sites are listed in *Engines and Site
Rules…*. In a private window the choice lasts for the tab and isn't
recorded. It changes what Firefox calls itself, not what it can do: a site
that really needs something only Chromium has still needs Chromium.
*Test:* `test_firefox_can_identify_as_chrome_for_one_site`. Untested: the
tab menu item, private windows.

**"This page needs something only Chromium has."** A page in a Gecko tab
that fails with an error naming an API only Chromium has (WebUSB, Web
Serial, WebHID, Web Bluetooth, the file-system pickers, EyeDropper,
Document Picture-in-Picture, local fonts) gets the offer of Chromium's
engine, without *Identify as Chrome*, which wouldn't add the API. Whether
each of those works in an engine tab is a separate question: see
`tests/test_spikes.py`.
*Test:* `test_page_using_a_chromium_only_feature_gets_the_offer`.

**Find in page.** Ctrl+F on an engine tab (or *Find in Page…* in the engine
button's menu) opens a small find bar under the page; the engine does the
finding and the bar says how many matches there are (Chromium also says
which one is selected). Enter and Shift+Enter, F3 and Ctrl+G move between
them; Esc closes it.
*Tests:* `test_find_counts_matches` (both engine hosts),
`test_find_bar_searches_the_engine_page` (Blink). Untested: the keys, and
WebKit in the whole browser.

**Printing.** Ctrl+P on an engine tab (or *Print…* in the menu) has the
engine write the page out as a PDF, which Firefox opens in a tab beside it
with its print dialog: Firefox's printers and settings. The PDF is a
temporary file, deleted when that tab closes.
*Tests:* `test_page_is_written_as_a_pdf` (both engine hosts; skipped for
WebKit where GTK can't print to a file),
`test_print_opens_the_page_as_a_pdf_in_firefox` (Blink). Untested: the
print dialog itself.

**HTTP sign-in.** A site or proxy that asks for a name and password (HTTP
authentication) in an engine tab is answered through Firefox's own prompt on
the tab. What the site says about itself is shown as text and cut short.
*Tests:* `test_http_sign_in_is_asked_and_answered`,
`test_http_sign_in_can_be_declined` (both engine hosts),
`test_sign_in_prompt_hides_the_view_until_answered` (Blink). Untested:
typing into the prompt, proxies. Not done: offering a saved login in the
prompt, client certificates.

**A page is asked before it is left.** Switching a tab's engine closes the
page's view. The view is now closed the way a person closes a page: a page
with unsaved work that asks "leave this page?" gets to ask, in Firefox's
prompt, and choosing to stay leaves the tab where it was. (As in any
browser, a page may only ask once you have done something in it.) Closing
the tab itself still doesn't ask.
*Tests:* `test_page_without_objection_closes_when_asked`,
`test_page_is_asked_before_its_view_closes` (both engine hosts),
`test_page_is_asked_before_the_tab_leaves_its_engine` (Blink).

**The scroll position is kept** when you switch a tab's engine yourself: the
page reloads in the new engine and scrolls to the same share of its height.
*Test:* `test_scroll_position_survives_a_switch_made_by_hand`.

**Saved logins.** Firefox's password manager can't reach into an engine's
page. *Fill Saved Login* in the engine button's menu lists the logins
Firefox has saved for exactly the page's origin and fills the one you pick:
into the page itself, never a frame, and only if the page is still on that
origin when the filling runs. Nothing is filled without being asked for.
*Test:* `test_saved_login_is_filled_only_into_its_own_page` (Blink).
Untested: the menu, WebKit. Not done: saving a new login from an engine tab.

**Engines and Site Rules….** One panel (engine button's menu) for what is
otherwise only reachable a tab at a time: each engine's version, whether it
is running and sandboxed, how long ago this install's builds were pinned,
and the lists of sites with an engine rule, with separate sign-ins and
where Firefox identifies as Chrome, each with *Remove*.
*Test:* `test_status_panel_lists_engines_and_what_sites_were_told`.

**Old pins are said.** A pinned Chromium gets no security fixes until the
pins move. `versions.json` records the day they last did; after 35 days
(`HYBRID_PIN_MAX_DAYS`) the engine button reads "Blink · outdated", the
first Chromium tab of a window gets a bar saying so, and the panel says how
to update. Nothing is fetched to find this out.
*Test:* `test_old_pins_are_said`.

**Firefox's privacy signals.** If Firefox is set to send Do Not Track or
Global Privacy Control, Chromium tabs' requests carry them too.
*Tests:* `test_privacy_headers_go_on_every_request` (Blink host),
`test_firefoxs_privacy_signals_go_out_from_chromium_tabs`. WebKitGTK has no
way to add a header to every request, so WebKit tabs don't.

**Keeping Chromium's site storage.** By default nothing Chromium stores for
a site outlives the browser (see "No Chromium traces on disk"), so a site
that keeps its sign-in in site storage, not cookies, asks again every
session. *Keep Chromium's site storage between sessions* in the panel
(pref `hybrid.keepEngineData`) keeps Chromium's shared profile in
`~/.local/share/hybridfox/chromium` from the next time the engine starts.
Clearing cookies and site data in Firefox clears it too (open pages at
once, the rest when the engine next starts), and the setting is ignored
while Firefox is set to clear site data when it closes. Cookies are still
Firefox's; separate sites', containers' and private windows' profiles stay
in memory.
*Tests:* `test_site_storage_is_kept_only_when_asked_and_can_be_cleared`
(Blink host), `test_chromium_site_storage_is_kept_when_asked`. Untested:
clearing from Firefox's own dialog, the checkbox.

**Restored tabs wait.** After a restart, an engine tab that isn't the one in
front is restored like Firefox's own: when you first open it. Its engine
isn't started, and its page isn't loaded, for a tab you may never look at.
*Test:* `test_restored_engine_tabs_wait_until_looked_at` (skipped where
Firefox doesn't restore the session under test).

**Firefox's dialogs come to the front.** A dialog Firefox draws inside the
window (a tab's prompt, a dialog over the whole window) would be behind an
engine's view, which is a window of its own on top of the page area. The
view now hides while one is open.
*Test:* `test_sign_in_prompt_hides_the_view_until_answered`.

**Same size as Gecko tabs.** Engines render at Firefox's scale, and
Ctrl+Plus, Ctrl+Minus and Ctrl+0 zoom engine pages using Firefox's zoom
steps (the engine button shows the level, e.g. "Blink 110%").
*Tests:* `test_engine_zoom_uses_firefox_steps`,
`test_zoom_resizes_red_square`. Untested: HiDPI and fractional scales (the
tests run at scale 1).

**A start page instead of a blank one.** Other engines can't show
Firefox's own pages (the new tab page, the home page). Switching such a tab
to Blink or WebKit opens a small start page in that engine, with the address
bar empty and ready for typing; switching back to Gecko returns to Firefox's
new tab page.
*Test:* `test_firefox_page_opens_engine_start_page`.

**Camera and microphone ask Firefox.** When a page in a Blink or WebKit tab
asks for the camera or microphone, the engine passes the question to
Firefox. If Firefox already has an answer for the site (from its own
prompt, or Settings > Privacy & Security > Permissions) that answer is
used; otherwise a bar on the tab asks, and the page waits. *Allow* holds
for that site until the tab leaves it, changes engine or closes; *Always
Allow* saves the answer in Firefox, so it applies to Gecko tabs too;
*Block* refuses that one request. Nothing is saved from a private window.
While a page is using a device the engine button says so ("Blink · camera
on").
*Tests:* `test_camera_and_microphone_ask_firefox`,
`test_refused_camera_request_reaches_the_page` (both engines),
`test_camera_request_asks_in_a_bar` (both engines),
`test_camera_bar_buttons_work`, `test_private_window_camera_bar_never_saves`,
`test_camera_block_refuses_once`, `test_camera_always_allow_is_saved_in_firefox`,
`test_firefox_camera_block_applies_to_engine_tabs` (Blink). The tests use
made-up devices. Untested: a real camera or microphone, and the mark on the
tab itself.

**Other permissions are refused.** Location, notifications and screen
sharing aren't asked about: a page in an engine tab is told "no" straight
away.
*Test:* `test_device_permissions_are_not_granted` (both engines).

### Comparing engines

For checking one page in every engine, with the same sign-in, in one
window.

**Compare in All Engines** (engine button menu, or the tab's menu) opens the
tab's page in each other engine, in background tabs beside it. The tabs
form a group, marked with a dotted edge. On a member the item reads *Stop
Comparing*; closing members shrinks the group, and a group of one is no
group.

**The tab you are looking at leads.** When the selected member goes to a
new address or reloads, the others do too. They are sent the address that
was asked for, so each engine follows its own redirects. Members you aren't
looking at never lead: a page that redirects differently per engine, or
moves on by itself, stays in its tab, and the engines can't send each other
back and forth.
*Tests:* `test_compare_opens_the_page_in_every_engine`,
`test_selected_compare_tab_leads_the_others`,
`test_background_compare_tab_does_not_lead`,
`test_reload_in_a_compare_tab_reloads_the_others`,
`test_engines_redirected_apart_do_not_chase_each_other`,
`test_closing_compare_tabs_dissolves_the_group`,
`test_stop_comparing_unlinks_the_tabs`. Untested: the menu items, following
a link clicked in a page, back and forward.

**Page problems, by engine.** Every tab lists what went wrong on its page:
errors nobody caught, and requests that failed or came back with an error
status (400 and up), and `console.error` calls. The engine button counts them ("Blink · 3 problems"),
and *Page Problems…* in its menu lists them, for a compared tab with a
section per engine. Requests Firefox's protections blocked aren't problems.
The list empties when the tab loads another page. What a page puts in an
error message is shown as text, never as markup.
*Tests:* `test_page_errors_and_failed_requests_are_reported`,
`test_clean_page_reports_no_problems` (both engine hosts),
`test_requests_firefox_blocked_are_not_problems` (Blink),
`test_gecko_tab_collects_page_problems`, `test_problems_clear_on_navigation`,
`test_compare_group_shows_problems_by_engine`,
`test_problem_text_is_never_markup`. Untested: opening the panel from the
menu, and how it looks.

**Compare Layout….** For a compared page, the same script measures every
element's box in each engine and the panel lists the elements whose size
differs, largest difference first, each with its box per engine and a
*Show* button that scrolls to the element in every compared tab and
outlines it for a moment. Elements that are the same size but sit somewhere
else (pushed down by a box that grew) are counted, not listed, or the whole
page after the first difference would be. Widths that differ only by the
engines' scrollbars don't count. Up to 1500 elements are measured.

**Scroll Compared Tabs Together.** The compared tab you are looking at
leads; the others follow to the same share of their page's height.

**Save Comparison Report.** Writes what the comparison found to a JSON file
in Firefox's download folder: each engine's version and address, its page
problems, and the layout differences. Meant for attaching to a bug report.

*Test:* `test_layout_differences_are_listed_scrolled_and_saved` (all
engines that are built). Untested: the menu items, *Show*.

Limits:

- **WebKitGTK is not Safari.** Same engine family, another build on another
  platform: it finds WebKit engine differences, not Safari's own.
- Only loading a new page leads. A page that changes its own address
  without loading (single-page sites moving between views, addresses that
  update while scrolling or playing) doesn't take the others along;
  following those would reload the page in every other engine each time.
- A link clicked inside a Blink or WebKit page leads with the first address
  that load reports, which may be after a redirect.
- Three engines load every page you visit. In a VM without a GPU, where
  Chromium and WebKit draw in software, that is slow.
- Back and forward in the leading tab reach the others as a new visit to
  that address.
- Scrolling, form input and anything else inside the page isn't mirrored.
- Groups aren't kept across a restart.
- A popup's errors in WebKit are listed under the tab that opened it.
- A failed address is listed once per page, however often it was asked for.
- At most 200 problems per page are kept, 50 shown per engine.

### What each engine gets

What the sections above say, side by side. "Untested" means it is built
but no test covers it for that engine.

| | Gecko | Blink | WebKit |
| --- | --- | --- | --- |
| Shared sign-ins (cookies) | Firefox's own jar | yes | yes |
| Its cookie changes reach Firefox | (is Firefox) | within about 1 s (poll) | at once (WebKit's signal) |
| Visits in Firefox's history | yes | yes | untested |
| Safe Browsing | yes | yes | page loads only |
| Tracking protection | yes | yes | no |
| Extension request filtering | yes | partly ([measured](extension-bridge.md)) | no |
| Private windows | yes | yes | yes |
| Separate sign-ins per site | (the shared jar) | yes | yes |
| Container tabs | Firefox's containers | the container's own jar | the container's own jar (untested) |
| Third-party cookies | kept apart per site | refused | refused |
| Camera and microphone | Firefox's prompt | bar on the tab | bar on the tab |
| Location, notifications, screen sharing | Firefox's prompt | refused | refused |
| Crash recovery | (Firefox's) | yes | untested |
| Downloads | Firefox's | into Firefox's folder and list | into Firefox's folder and list (list untested) |
| Developer tools | Firefox's | Chromium DevTools | WebKit Inspector |
| Stopped when no tab uses it | (never) | after 5 minutes | after 5 minutes (untested) |
| Find in page | Firefox's | its own bar | its own bar (no "n of m") |
| Printing | Firefox's | through a PDF | through a PDF (where GTK can print to a file) |
| HTTP sign-in | Firefox's | Firefox's prompt | Firefox's prompt (untested in the browser) |
| Asked before being left | yes | yes | yes |
| Saved logins | Firefox's | on request | on request (untested) |
| Do Not Track / Global Privacy Control | yes | yes | no |
| Site storage kept between sessions | yes | if asked | no |
| Compared layouts | yes | yes | yes |
| Sandbox | Firefox's own | needs user namespaces or the setuid helper | where bubblewrap works |
| Compared with the others | yes | yes | yes |
| Uncaught errors listed | yes | yes | yes |
| `console.error` listed | yes | yes | yes |
| Failed requests listed | yes | yes | yes |

Inside an engine tab, the address bar, bookmarks, search, back, forward and
reload (including F5 and Ctrl+R) act on the engine's page. Ctrl+T, Ctrl+W,
Ctrl+L, Ctrl+N, Ctrl+Tab, Ctrl+Shift+Tab, Ctrl+PageUp/PageDown, Ctrl+Shift+T
and F6 work while an engine page has the keyboard. Engine tabs reopen in
their engine after a restart. *Untested* (only keyboard focus handover is:
`test_unfocus_hands_keyboard_to_focus_proxy`).

## How it works

```
 Firefox (official build)                      chromium-host (CEF 156)
 ┌───────────────────────────────────┐ stdin   ┌──────────────────────────┐
 │ hybrid.cfg   loads ──► hybrid-    │ ──────► │ one CEF browser per      │
 │ (autoconfig)          browser.js  │ JSON    │ Chromium tab             │
 │                                   │ ◄────── │ title/url/loading/keys   │
 │ tab strip, address bar, menus     │ stdout  │                          │
 └──────────────┬────────────────────┘         └────────────┬─────────────┘
                │ X11 window                                │ X11 child windows
                └──────────── Chromium views are placed over the tab's content area
```

- **Shell (`shell/`).** Firefox runs `hybrid.cfg` at startup through its
  built-in autoconfig mechanism. That loads `hybrid-browser.js` into each
  browser window. A Chromium tab is a normal Firefox tab whose Gecko page
  sits on `about:blank` while a Chromium view covers its content area. The
  script maps Firefox's tab strip, address bar, navigation buttons, menus,
  keyboard shortcuts and session restore onto Chromium.
- **Engine (`engine/chromium_host.cc`).** A C++ program on CEF. Firefox
  starts it as a helper process and sends it one JSON command per line
  (create, show, hide, move, navigate, back, forward, reload, focus, close).
  It answers with events (title, URL, loading state, favicons, popups and
  browser shortcuts pressed inside a Chromium page).
- **Embedding.** Each Chromium tab is an X11 child window inside Firefox's
  window, so it moves, resizes and stacks with Firefox natively. Each one
  lives in a small container window with the default X11 visual, because
  Firefox's window uses a different visual that Chromium's window can't
  inherit.
- **Shared cookie jar.** Firefox's cookie jar is the master copy. At startup
  Chromium's jar is replaced with it; after that every cookie Firefox adds,
  changes or deletes is pushed to Chromium immediately, and the engine
  compares Chromium's jar with Firefox's every second and sends back any
  differences (CEF has no change notification; WebKit has one, so its
  host also compares the moment WebKit reports a change). Switching a tab from Chromium
  to Gecko syncs first, so the page reloads already signed in. Each side
  ignores changes it just received, so nothing bounces back and forth.
- **What "the same cookie" means.** A cookie is mirrored again whenever
  its value, Secure, HttpOnly, session/expiry or SameSite attribute
  changes, so a site that only tightens a cookie to `SameSite=Strict` is
  seen by every engine.
- **Popups.** A popup opened by a Chromium page stays a real Chromium popup,
  so it can still talk to the page that opened it (sign-in popups depend on
  this), and it appears as a new tab. When it closes itself, its tab closes.
- **Keyboard focus.** The window manager only sees Firefox's window, so the
  host watches mouse clicks. A click on a Chromium view gives it the
  keyboard, and a click anywhere else hands it back to Firefox through GTK's
  focus window.
- **WebKit** (`engine/webkit_host.c`) speaks the same protocol, with a
  WebKitGTK web view in a GtkPlug per tab.
- **Crashes.** HybridHost tells an engine exit it asked for (quitting) from
  a crash, restarts a crashed engine and has each window reopen that
  engine's tabs with the same ids.

### Cookies that stay in Firefox

Firefox keeps some cookies apart on purpose, and the engines have only one
plain jar per profile ("normal" or "private"), with no way to keep them
apart. Mirroring them would undo the isolation, so they stay in Gecko:

- **Container tabs** (Multi-Account Containers, `userContextId`): each
  container is a separate identity. Mirroring would merge every container
  into one engine jar, so a site would see your work and personal accounts
  as the same person.
- **Partitioned third-party cookies** (Total Cookie Protection, CHIPS;
  `partitionKey`): a tracker's cookie set under `news.example` is stored
  separately from the same tracker's cookie under `shop.example`, so it
  can't follow you between sites. The engines' jars aren't partitioned by
  top-level site, so a mirrored copy would be readable everywhere.
- **First-party isolation** (`privacy.firstparty.isolate`,
  `firstPartyDomain`): the older form of the same idea, with the same
  problem.

The cost: a sign-in that lives only in a container, or a third-party
embed's partitioned cookie, isn't carried into engine tabs. Sign-ins made
in normal (and private) tabs are.

**A container tab keeps to its container in the engines too.** Switching a
container tab to Blink or WebKit doesn't hand its page the shared jar (it
would then show the site as whoever is signed in outside the container).
Its engine pages use a jar of that container's own, named `container:<id>`:
in memory, starting signed out, shared by that container's tabs in one
engine, never mirrored with Firefox in either direction, and emptied when
you clear all cookies in Firefox. A popup opened from a container tab, and
the tabs *Compare in All Engines* opens beside one, stay in the container.
The container's own Firefox sign-ins aren't carried over (see above), so
such a tab asks you to sign in once per engine and browser run.
*Test:* `test_container_tab_keeps_to_its_container_in_engines` (Blink).
Untested: WebKit, popups and compared tabs from a container tab.

**Third-party cookies are refused in both engines.** Firefox keeps a third
party's cookies apart for each site it is embedded in. Chromium and WebKit
would keep one set for all sites, and the mirroring would carry those into
Firefox's jar, so both hosts refuse them: WebKit through its cookie policy,
Chromium through its own "block third-party cookies" setting, set on every
profile. A site whose sign-in runs in a frame of another site may need them:
`HYBRID_THIRD_PARTY_COOKIES=1` leaves them allowed in Chromium.
*Test:* `test_third_party_cookies_are_refused` (both engine hosts).

Sites you choose to keep separate (pref `hybrid.separateSites`, a JSON
list of sites) are left out of the mirroring in both directions, by
registrable domain, so `www.example.com` and `.example.com` cookies count
as `example.com`'s. Their engine tabs use a jar named `site:example.com`
(`private-site:example.com` in private windows): each is its own in-memory
profile, which Firefox never sends a `cookies-replace` to, so the engine
never mirrors it. `jar-end` forgets one when the site is shared again;
`separate-clear` empties them all when Firefox clears its cookies.

## Running the tests

The tests need an X server; `xvfb-run` provides a virtual one.

```bash
sudo apt install xvfb python3-xlib python3-pytest   # Debian/Ubuntu
./setup.sh                                          # build first
python3 scripts/deps.py fetch-test-addons           # uBlock Origin, for one test
xvfb-run -a -s "-screen 0 1280x1024x24" python3 -m pytest -v tests/
```

- `tests/test_engine_protocol.py` drives each engine host directly
  through its line protocol, with a stand-in for Firefox's window (an X11
  window with Firefox's non-default visual), synthetic clicks (XTEST) and
  pixels read back from the X server.
- `tests/test_browser.py` drives the real browser through Marionette
  (Firefox's remote-control protocol). It starts `./hybridfox` with a
  temporary profile and `HYBRID_TEST=1`, which adds a small
  `window.HybridTest` hook for the tests.
- `tests/test_engine_features.py` and `tests/test_browser_features.py` are
  the same two kinds of test for what came later (find, printing, HTTP
  sign-in, layout comparison, saved logins and so on).
- `tests/test_spikes.py` asks the engines questions that decide what is
  worth building (which Chromium-only APIs an engine tab has; whether
  Firefox would do a passkey ceremony for an engine page). It prints the
  answers and skips on "no".
- `tests/test_deps.py` checks the pinned downloads offline;
  `tests/test_repo.py` checks for mistakes that were made once.

Results are checked through `tests/signin_site.py`, a small local site
that records every request it serves (`/_log`): which engine asked (from
the User-Agent) and who was signed in. Logs of each test's engine and
browser output land in `tests/artifacts/`.

To try sign-ins by hand:

```bash
python3 tests/signin_site.py &      # http://127.0.0.1:8765
./hybridfox http://127.0.0.1:8765/
```

`tests/chromium-only-test.html` shows features that work in Chromium but
not in Firefox.

## What's tested

CI also runs the suite every Monday against the latest Firefox and CEF
releases instead of the pinned ones (`./setup.sh --update` first; nothing
is committed), so an engine update that breaks HybridFox shows up within a
week. A passing run attaches the updated `versions.json`, ready to commit.

Every run of the suite (CI on each push, Ubuntu 24.04 x86_64; and Ubuntu
26.04 aarch64 under `xvfb-run`) covers:

- **Each engine host on its own** (`tests/test_engine_protocol.py`, Blink
  and WebKit): attaching to a window with Firefox's non-default visual,
  rendering, zoom, cookies in and out (including SameSite-only changes),
  popups that keep `window.opener`, dialogs, private-profile discard, focus
  handover, clean exit, the sandbox state each host reports (and for
  WebKit, pages running under its sandbox where `bwrap` works), camera and
  microphone requests passed on and answered, and other device permissions
  refused; for WebKit also cookie changes arriving without the poll; for Blink also fail-closed checks, substituted and
  redirected responses, and that every subresource is checked. Third-party
  cookies refused (`test_third_party_cookies_are_refused`), and commands
  with fields missing or of the wrong kind dropped without the host
  stopping (`test_hosts_survive_unusable_commands`: a fixed list, then 150
  mutated ones from a seed that is printed; `HYBRID_FUZZ_SEED` repeats a
  run).
- **The whole browser** (`tests/test_browser.py`, through Marionette):
  sign-ins across all three engines and between open tabs, private
  windows, site rules, the refusal bar, crash recovery, Safe Browsing and
  tracking protection in Blink tabs, uBlock Origin filtering a Blink tab,
  history, zoom, the placeholder page's identity, profile migration, the
  engine start page, the engine button's "no sandbox" label, the camera
  bar in Blink tabs (allow, always allow, block, and Firefox's own block),
  that no Chromium folder is left on disk, container tabs keeping to their
  container, private windows' separate sites following the private-window
  tracking-protection setting
  (`test_private_jars_follow_the_private_window_setting`), and engine events
  the shell can't use being dropped without ending the reading
  (`test_unusable_engine_events_are_dropped`).
- **A random sequence** (`test_random_tab_operations_keep_the_browser_consistent`):
  40 steps of opening, closing, selecting, navigating, reloading and
  switching the engine of tabs, with one Blink crash, checking after each
  step that every tab is on the engine and address it should be, that the
  engine really loaded the page, and that nothing is leaked, dead or stuck;
  then that a sign-in reaches every tab. Steps run one after another, so it
  doesn't cover operations that overlap. Each run draws a new sequence and
  prints its seed; `HYBRID_STRESS_SEED` repeats one, and
  `HYBRID_STRESS_STEPS` sets its length.
- **Values a page chooses** (`tests/test_browser.py`): icon, popup and
  reported addresses that aren't web addresses are refused.
- **Comparing engines** (`tests/test_browser.py`): a page opened in every
  engine, the selected tab leading the others through navigation and
  reload, engines redirected apart not chasing each other, and each
  engine's page problems collected and shown as text.
- **Overlapping operations** (`test_overlapping_tab_operations_leave_the_browser_whole`):
  15 bursts of 3 to 5 tab operations started at once, checking after each
  that the browser is still whole (tab count, engine tab ids unique and
  tracked, nothing dead, failed or queued, only the selected tab's engine
  view shown) and, every fifth burst, that each tab still loads pages in its
  engine. It doesn't check which engine or address a tab ends on: an
  overlapping switch is dropped on purpose. A new sequence each run, as
  above; `HYBRID_RACE_ROUNDS` sets its length.
- **Downloads** (`tests/test_deps.py`): checksums enforced, pins respected.
- **Past mistakes** (`tests/test_repo.py`), such as the engine's library
  search path.

**With the sandboxes on.** `HYBRID_TEST_SANDBOX=1` starts the engine hosts
in `tests/test_engine_protocol.py` with Chromium's sandbox on (and WebKit's
where `bwrap` works), on a machine that allows user namespaces. CI runs that
file once more this way after lifting the restriction on its runner; that
step's result is shown but doesn't yet fail a run.

Not tested automatically: HiDPI and fractional scaling, Wayland/XWayland
on a real desktop, a window manager (the tests run without one), keyboard
shortcuts inside engine tabs, the engine menus and context menus, session
restore, dragging tabs between windows, Firefox's prompt for engine
dialogs, the `.deb` package, the browser as a whole with either engine's
sandbox on (only the hosts on their own are), an engine crashing while one
of its dialogs is open or a request of its is being checked (answers for
the process that went are dropped),
WebKit crash recovery, a real camera or microphone, and Fedora or Arch.

## Troubleshooting

- **"No X11 display found":** on Wayland, XWayland must be enabled.
- **The Chromium view is offset from the content area:** set
  `HYBRID_OFFSET_X` / `HYBRID_OFFSET_Y` (device pixels) before `./hybridfox`.
  Please report your desktop and scaling setting.
- **Blurry on a HiDPI or fractionally scaled screen:** both engines run on X11,
  so the desktop's XWayland scaling applies. On KDE, set *Legacy applications
  (X11): Apply scaling themselves*.
- **Chromium tabs feel slower than Gecko tabs:** open `chrome://gpu` in a
  Chromium tab. In a VM without GPU passthrough, Chromium falls back to slow
  software rendering. Give the VM a GPU (in UTM: Display → the card marked
  "GPU Supported"), or try forcing plain software mode, which avoids GPU
  process crashes:
  `HYBRID_CHROMIUM_FLAGS="--disable-gpu" ./hybridfox`. Any Chromium switches can
  be passed this way.
- **WebKit tabs stay blank, or the button says "WebKit · stopped":** if
  that started with the sandbox on (no "no sandbox" on the button), try
  `HYBRID_WEBKIT_SANDBOX=0 ./hybridfox` and please report your
  distribution.
- **Nothing happens when switching engines:** run `./hybridfox --debug` and look
  for lines starting with `[hybrid]`.

## Known limits

- Only cookies are shared. Site storage (localStorage, sessionStorage,
  IndexedDB) is still separate per engine, so a site that keeps its login
  token there may sign you in again silently or ask once.
- Container tabs, partitioned third-party cookies and first-party-isolated
  cookies are deliberately not shared with the other engines; see
  [Cookies that stay in Firefox](#cookies-that-stay-in-firefox). A
  container tab's engine pages start signed out, in a jar of the
  container's own.
- Third-party cookies are refused in Blink and WebKit tabs. A site that
  signs you in through a frame of another site may not work there;
  `HYBRID_THIRD_PARTY_COOKIES=1` allows them in Blink.
- Extensions that work inside pages (password-manager autofill, Dark Reader,
  userscripts, uBlock Origin's element hiding) don't reach engine tabs yet;
  only request filtering does, and not all of it: header changes (Privacy
  Badger's DNT and Global Privacy Control signals), WebSockets and
  extensions that track tabs by their page loads (Privacy Badger's
  blocking) aren't bridged. Measured in
  [extension-bridge.md](extension-bridge.md).
- An extension's own toolbar popup (for example uBlock Origin's per-site
  switch and its counter) sees a blank page for engine tabs, because Firefox
  doesn't let the placeholder take on the page's address.
- WebKit tabs get Safe Browsing on page loads, but not yet tracking
  protection or extension filtering of the requests inside pages.
- An engine's sandbox is only on where the system lets it be made; see
  [Sandboxes](#sandboxes). The engine button shows "no sandbox" otherwise.
- WebKit matches Firefox's scale with zoom on fractional display scales, so
  images can look slightly soft there.
- Sites stored in Chromium (localStorage, IndexedDB) are forgotten when the
  browser closes; sign-ins survive because cookies come from Firefox.
- Touchpad scrolling has no momentum ("kinetic" scrolling), in Gecko and
  Chromium tabs alike, because both engines run through X11.
- The Chromium scale is fixed when the browser starts; after changing your
  display scaling, restart the browser.
- Dragging a Chromium tab to another window reloads it there.
- Passkeys and security keys don't work in Chromium tabs yet.
- Comparing engines has limits of its own; see
  [Comparing engines](#comparing-engines). WebKitGTK is not Safari.
- No location, notifications or screen sharing in Blink and WebKit tabs:
  nothing asks you, so the engines refuse. (Camera and microphone do ask.)
- An *Allow* for the camera or microphone lasts until the tab leaves the
  site, changes engine or closes; reloading the page doesn't end it.
- Google blocks signing in from embedded Chromium. Sign in to Google in a
  Gecko tab instead; the shared cookies should then carry over.
- Switching engines reloads the page. Unsaved form input doesn't carry
  over (a page that asks before being left gets to ask; the scroll position
  is kept).
- The address bar's suggestion list hides the Chromium view while it's open.
- No Chromium extensions and no Widevine DRM in Chromium tabs. File
  pickers use Chromium's defaults. Downloads in engine tabs have limits of
  their own; see "Downloads" above. Printing goes through a PDF.
- Engine tabs can't be reached by screen readers through Firefox: an
  engine's view is another program's window inside Firefox's, with an
  accessibility tree of its own.
- The engines render at the scale of the window that started them. A
  window on a screen with another scale gets engine views at the first
  one's until the engine next starts.
- Firefox self-updates are disabled for this install (unless it was set up
  with `./setup.sh --esr`). Use `./setup.sh --update` instead; the browser
  says when the pinned builds are old.
- Opening a link from another program while HybridFox is running may not
  reach it: the launcher starts Firefox with `--no-remote`, so that it
  never hands the link to another Firefox you have open. Not yet resolved.
- A cookie set inside a Blink tab reaches Firefox (and the other engines)
  after up to about a second: CEF has no cookie-change notification, so the
  host polls (see [benchmarks.md](benchmarks.md)). Switching
  engines doesn't wait for the poll. WebKit reports changes itself
  (`test_webkit_reports_cookie_changes_without_the_poll`); how long that
  hop takes hasn't been measured.
- On ARM64, a Chromium renderer process that is thrown away after a
  cancelled page load (for example one Safe Browsing stopped) aborts with
  "stack smashing detected" in the terminal output. It happens inside
  Chromium's renderer, which runs none of HybridFox's code, and no test
  has seen an effect on the browser. Not investigated further.

## Layout

```
hybridfox           launcher
setup.sh            downloads, build, install
make-deb.sh         package a finished build as a .deb
shell/
  hybrid.cfg        Firefox autoconfig bootstrap
  autoconfig.js     tells Firefox to run hybrid.cfg
  policies.json     disables Firefox's self-updater for this install
  hybrid-browser.js the per-window layer (Chromium tabs, UI, routing)
  start.html        the start page engines show in place of Firefox's own pages
  HybridHost.sys.mjs the shared engine connection and cookie mirroring
  HybridPrivacy.sys.mjs Firefox's Safe Browsing and tracking protection verdicts
engine/
  chromium_host.cc  the Chromium engine host
  webkit_host.c     the WebKit engine host (built when WebKitGTK is installed)
  CMakeLists.txt
scripts/
  deps.py           pinned downloads (fetch, update, fetch-test-addons)
  apparmor.sh       the AppArmor profile Chromium's sandbox needs on Ubuntu
  bench.py          benchmarks (docs/benchmarks.md)
  bridge_matrix.py  extension coverage in Gecko vs Blink (docs/extension-bridge.md)
docs/               this page, benchmarks, extension-bridge report, screenshots
versions.json       the pinned Firefox, CEF and test add-on builds, with checksums
tests/
  test_engine_protocol.py  engine hosts through their line protocol
  test_browser.py   the real browser through Marionette
  test_engine_features.py, test_browser_features.py  the same, for later features
  test_spikes.py    questions asked of the engines; answers printed
  test_deps.py, test_repo.py  downloads, and checks for past mistakes
  hostlib.py, browserlib.py, marionette.py, conftest.py  test helpers
  signin_site.py    local sign-in site that records each request
  chromium-only-test.html  page that works in Chromium but not Firefox
third_party/        Firefox, CEF and test add-ons (created by scripts/deps.py)
SECURITY.md         how to report a vulnerability, and what to know before relying on it
LICENSE             MPL-2.0
THIRD_PARTY_NOTICES.md  licences and trademarks of what HybridFox uses
```

## Next steps

1. Share the whole network layer (cache, site storage, HTTP auth), not just
   cookies, by giving Chromium a network layer backed by Firefox's.
2. Render Chromium off-screen into Firefox's compositor, which allows native
   Wayland, correct stacking of in-window dialogs and no XWayland.
3. Passkeys in engine tabs, with Firefox doing the ceremony on the engine
   page's behalf (`tests/test_spikes.py` asks whether Firefox allows it),
   and device choosers for the Chromium-only APIs.

Not planned: loading an engine into Firefox's own process. Separate
processes are what keep an engine crash from taking the browser down
(`test_engine_crash_reopens_tabs`).
