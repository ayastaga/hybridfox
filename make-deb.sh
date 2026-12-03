#!/usr/bin/env bash
# Package this folder's finished build as a .deb for this machine's CPU.
#
#   ./setup.sh        # build first
#   ./make-deb.sh     # writes hybridfox_<version>_<arch>.deb here
#   sudo apt install ./hybridfox_*.deb
#
# The package installs to /opt/hybridfox, adds a `hybridfox` command and an
# app-menu entry, and enables Chromium's sandbox (which needs a setuid helper
# on distros that restrict user namespaces).
#
# The package's maintainer comes from $MAINTAINER ("Name <email>") or, if
# that's unset, from git config user.name and user.email.
#
# Before distributing a package publicly, read THIRD_PARTY_NOTICES.md: it
# bundles an official Firefox build, and "Firefox" is a Mozilla trademark.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
say() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

command -v dpkg-deb >/dev/null || die "dpkg-deb not found (this script is for Debian and Ubuntu)."
[[ -x "$ROOT/engine/build/out/chromium-host" && -x "$ROOT/third_party/firefox/firefox" ]] ||
  die "Nothing to package yet. Run ./setup.sh first."

MAINTAINER="${MAINTAINER:-}"
if [[ -z "$MAINTAINER" ]]; then
  GIT_NAME="$(git -C "$ROOT" config user.name 2>/dev/null || true)"
  GIT_EMAIL="$(git -C "$ROOT" config user.email 2>/dev/null || true)"
  [[ -n "$GIT_NAME" && -n "$GIT_EMAIL" ]] && MAINTAINER="$GIT_NAME <$GIT_EMAIL>"
fi
[[ "$MAINTAINER" =~ ^[^\<]+\ \<[^\>]+@[^\>]+\>$ ]] ||
  die "Set the package maintainer: MAINTAINER='Your Name <you@example.com>' ./make-deb.sh (or git config user.name / user.email)."

ARCH="$(dpkg --print-architecture)"
FF_VERSION="$(sed -n 's/^Version=//p' "$ROOT/third_party/firefox/application.ini" | head -1)"
VERSION="0.1.$(date +%Y%m%d)+ff${FF_VERSION:-0}"
OUT="$ROOT/hybridfox_${VERSION}_${ARCH}.deb"

STAGE="$(mktemp -d "$ROOT/.deb-stage.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
PKG="$STAGE/pkg"
APP="$PKG/opt/hybridfox"

say "Staging files"
mkdir -p "$APP/engine/build" "$APP/third_party" "$PKG/DEBIAN" "$PKG/usr/bin" \
  "$PKG/usr/share/applications" "$PKG/usr/share/icons/hicolor/scalable/apps"
cp -a "$ROOT/hybridfox" "$ROOT/shell" "$ROOT/README.md" "$ROOT/LICENSE" "$ROOT/THIRD_PARTY_NOTICES.md" \
  "$ROOT/SECURITY.md" "$ROOT/versions.json" "$APP/"
# What lets Chromium's sandbox work where user namespaces are restricted
# (installed by the postinst below).
mkdir -p "$APP/scripts"
cp -a "$ROOT/scripts/apparmor.sh" "$APP/scripts/"
# The bundled engines' own licence texts.
mkdir -p "$APP/licenses"
cp "$ROOT/third_party/cef/LICENSE.txt" "$APP/licenses/CEF-LICENSE.txt"
[[ -f "$ROOT/third_party/cef/CREDITS.html" ]] && cp "$ROOT/third_party/cef/CREDITS.html" "$APP/licenses/Chromium-CREDITS.html"
[[ -f "$ROOT/third_party/firefox/LICENSE" ]] && cp "$ROOT/third_party/firefox/LICENSE" "$APP/licenses/Firefox-LICENSE"
# Hard links where possible: the engine and Firefox are about 2 GB.
cp -al "$ROOT/engine/build/out" "$APP/engine/build/out" 2>/dev/null ||
  cp -a "$ROOT/engine/build/out" "$APP/engine/build/out"
cp -al "$ROOT/third_party/firefox" "$APP/third_party/firefox" 2>/dev/null ||
  cp -a "$ROOT/third_party/firefox" "$APP/third_party/firefox"
if [[ -x "$ROOT/engine/build/webkit/webkit-host" ]]; then
  mkdir -p "$APP/engine/build/webkit"
  cp -a "$ROOT/engine/build/webkit/webkit-host" "$APP/engine/build/webkit/"
fi
# Copies, not hard links, for files whose mode the package changes.
rm -f "$APP/engine/build/out/chrome-sandbox"
cp "$ROOT/engine/build/out/chrome-sandbox" "$APP/engine/build/out/chrome-sandbox"
chmod 4755 "$APP/engine/build/out/chrome-sandbox"
# The package can't update itself whatever Firefox it holds: /opt isn't the
# user's to write to. Updates are a new package. (A copy, not the hard link.)
rm -f "$APP/third_party/firefox/distribution/policies.json"
install -Dm644 "$ROOT/shell/policies.json" "$APP/third_party/firefox/distribution/policies.json"
ln -s /opt/hybridfox/hybridfox "$PKG/usr/bin/hybridfox"

cat > "$PKG/usr/share/applications/hybridfox.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=HybridFox
GenericName=Web Browser
Comment=Firefox, Chromium and WebKit engines in one browser
Exec=hybridfox %u
Icon=hybridfox
Terminal=false
Categories=Network;WebBrowser;
MimeType=text/html;x-scheme-handler/http;x-scheme-handler/https;
StartupWMClass=firefox
EOF

cat > "$PKG/usr/share/icons/hicolor/scalable/apps/hybridfox.svg" <<'EOF'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <path d="M32 4a28 28 0 0 1 0 56z" fill="#1f9ec4"/>
  <path d="M32 4a28 28 0 0 0 0 56z" fill="#e8590c"/>
  <circle cx="32" cy="32" r="11" fill="#fff"/>
</svg>
EOF

INSTALLED_KB="$(du -sk --apparent-size "$PKG" | cut -f1)"
cat > "$PKG/DEBIAN/control" <<EOF
Package: hybridfox
Version: $VERSION
Architecture: $ARCH
Maintainer: $MAINTAINER
Installed-Size: $INSTALLED_KB
Section: web
Priority: optional
Depends: libgtk-3-0t64 | libgtk-3-0, libnss3, libx11-6, libx11-xcb1, libxcomposite1,
 libxdamage1, libxrandr2, libxkbcommon0, libgbm1, libdrm2, libpango-1.0-0,
 libatk-bridge2.0-0t64 | libatk-bridge2.0-0, libcups2t64 | libcups2,
 libasound2t64 | libasound2, libdbus-1-3, libdbus-glib-1-2 | libglib2.0-0
Recommends: libwebkit2gtk-4.1-0, libjson-glib-1.0-0
Description: Prototype browser with Firefox, Chromium and WebKit engines in one window
 Every tab runs on Firefox's engine (Gecko) by default and can switch to
 Chromium's engine (Blink) or WebKit and back, in the same window and tab
 strip, with one shared cookie jar so sign-ins carry over between engines.
 .
 This is a prototype. It bundles an official Firefox build and the Chromium
 Embedded Framework, and does not update itself.
EOF

cat > "$PKG/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
SANDBOX=/opt/hybridfox/engine/build/out/chrome-sandbox
if [ -f "$SANDBOX" ]; then
  chown root:root "$SANDBOX"
  chmod 4755 "$SANDBOX"
fi
# Where AppArmor restricts user namespaces (Ubuntu 23.10 and later), allow
# them for the Chromium engine host, as the distribution does for its own
# browsers. Chromium's sandbox then works without the setuid helper above.
sh /opt/hybridfox/scripts/apparmor.sh install /opt/hybridfox || true
command -v update-desktop-database >/dev/null && update-desktop-database -q /usr/share/applications || true
command -v gtk-update-icon-cache >/dev/null && gtk-update-icon-cache -q /usr/share/icons/hicolor || true
exit 0
EOF
chmod 755 "$PKG/DEBIAN/postinst"

cat > "$PKG/DEBIAN/postrm" <<'POSTRM'
#!/bin/sh
set -e
PROFILE=/etc/apparmor.d/hybridfox-chromium
if [ "$1" = remove ] || [ "$1" = purge ]; then
  if [ -f "$PROFILE" ]; then
    command -v apparmor_parser >/dev/null && apparmor_parser -R "$PROFILE" 2>/dev/null || true
    rm -f "$PROFILE"
  fi
fi
exit 0
POSTRM
chmod 755 "$PKG/DEBIAN/postrm"

say "Building $(basename "$OUT") (compressing about 2 GB, this takes a few minutes)"
if dpkg-deb --help 2>&1 | grep -q zstd; then COMP=(-Zzstd -z9); else COMP=(-Zxz -z6); fi
dpkg-deb --root-owner-group "${COMP[@]}" --build "$PKG" "$OUT" >/dev/null

say "Done: $OUT ($(du -h "$OUT" | cut -f1))"
echo "Install with:  sudo apt install '$OUT'"
echo "Run with:      hybridfox   (or HybridFox in the app menu)"
echo "Remove with:   sudo apt remove hybridfox"
