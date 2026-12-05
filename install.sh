#!/usr/bin/env bash
# HybridFox: install in one step.
#
#   curl -fsSL https://raw.githubusercontent.com/ayastaga/hybridfox/main/install.sh | bash
#
# or, from a checkout:  ./install.sh
#
# What it does, asking before anything that needs your password:
#   1. installs the system packages HybridFox needs (apt, dnf or pacman)
#   2. gets the source into ~/.local/share/hybridfox-src (unless run from a
#      checkout) and runs ./setup.sh there: Firefox, Chromium (CEF) and the
#      engine hosts, prebuilt where they exist for your system
#   3. offers to turn on Chromium's sandbox (two sudo commands)
#   4. adds "hybridfox" to ~/.local/bin and HybridFox to your app menu
#
# Nothing is installed system-wide except the packages in step 1 and the
# sandbox helper's owner and mode in step 3. To remove: delete the source
# folder, ~/.local/bin/hybridfox, ~/.local/share/applications/hybridfox.desktop
# and ~/.local/share/icons/hicolor/scalable/apps/hybridfox.svg.
set -euo pipefail

REPO="${HYBRIDFOX_REPO:-https://github.com/ayastaga/hybridfox.git}"
SRC="${HYBRIDFOX_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/hybridfox-src}"

say()  { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mwarning:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

# Piped from curl, stdin is the script itself: questions go to the terminal.
ask() {
  local answer=""
  if [[ "${HYBRIDFOX_YES:-}" == 1 ]]; then return 0; fi
  if [[ ! -r /dev/tty ]]; then return 1; fi
  printf '%s [y/N] ' "$1" > /dev/tty
  read -r answer < /dev/tty || true
  [[ "$answer" == [yY]* ]]
}

[[ "$(uname -s)" == Linux ]] || die "HybridFox runs on Linux only."
case "$(uname -m)" in
  x86_64|aarch64|arm64) ;;
  *) die "Unsupported CPU $(uname -m). Supported: x86_64 and aarch64 (ARM64)." ;;
esac

# ------------------------------------------------------------- packages --
# What setup.sh and the engines need at run time. No compiler: setup.sh
# downloads the engine hosts, and says what to add if it has to build them.
if command -v apt-get >/dev/null; then
  # Ubuntu 24.04+ and Debian 13+ renamed some libraries with a "t64" ending.
  t64=""; apt-cache show libgtk-3-0t64 >/dev/null 2>&1 && t64="t64"
  PKGS="git curl xz-utils bzip2 python3 libnss3 libnspr4 libatk1.0-0$t64 libatk-bridge2.0-0$t64
    libatspi2.0-0$t64 libdbus-1-3 libcups2$t64 libxcomposite1 libxdamage1 libxfixes3 libxrandr2
    libxkbcommon0 libcairo2 libpango-1.0-0 libasound2$t64 libgbm1 libdrm2 libgtk-3-0$t64
    libwebkit2gtk-4.1-0 libjson-glib-1.0-0"
  INSTALL="sudo apt-get install -y"
elif command -v dnf >/dev/null; then
  PKGS="git curl xz bzip2 python3 nss nspr atk at-spi2-atk at-spi2-core dbus-libs cups-libs
    libXcomposite libXdamage libXfixes libXrandr libxkbcommon cairo pango alsa-lib mesa-libgbm
    libdrm gtk3 webkit2gtk4.1 json-glib"
  INSTALL="sudo dnf install -y"
elif command -v pacman >/dev/null; then
  PKGS="git curl xz bzip2 python nss nspr at-spi2-core dbus libcups libxcomposite libxdamage
    libxfixes libxrandr libxkbcommon cairo pango alsa-lib mesa libdrm gtk3 webkit2gtk-4.1 json-glib"
  INSTALL="sudo pacman -S --needed --noconfirm"
else
  PKGS=""
  warn "No apt, dnf or pacman here: install the packages setup.sh asks for by hand."
fi
if [[ -n "$PKGS" ]]; then
  echo "HybridFox needs these system packages (already installed ones are skipped):"
  echo "$PKGS" | tr -s ' \n' ' ' | fold -s -w 76 | sed 's/^/  /'
  if ask "Install them now with: $INSTALL ...?"; then
    # shellcheck disable=SC2086
    $INSTALL $PKGS
  else
    warn "Skipped. setup.sh will say if something it needs is missing."
  fi
fi

# --------------------------------------------------------------- source --
HERE="$(cd "$(dirname "${BASH_SOURCE[0]:-.}")" 2>/dev/null && pwd || true)"
if [[ -n "$HERE" && -f "$HERE/setup.sh" && -d "$HERE/shell" ]]; then
  SRC="$HERE"
  say "Using the checkout in $SRC"
elif [[ -d "$SRC/.git" ]]; then
  say "Updating $SRC"
  git -C "$SRC" pull --ff-only
else
  command -v git >/dev/null || die "git is needed to download HybridFox."
  say "Downloading HybridFox into $SRC"
  git clone --depth 1 "$REPO" "$SRC"
fi

# ---------------------------------------------------------------- setup --
"$SRC/setup.sh"

# -------------------------------------------------------------- sandbox --
# Chromium's sandbox needs unprivileged user namespaces, or its helper owned
# by root with the setuid bit where the system restricts them (Ubuntu
# 23.10+). The same test the launcher makes.
SANDBOX="$SRC/engine/build/out/chrome-sandbox"
restricted=0
[[ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" == 1 ]] && restricted=1
[[ "$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null || echo 1)" == 0 ]] && restricted=1
if (( restricted )) && [[ -f "$SANDBOX" && ! -u "$SANDBOX" ]]; then
  echo
  echo "This system restricts what Chromium's sandbox needs. Without it, a page"
  echo "that takes over Chromium isn't contained. Turning it on takes:"
  echo "  sudo chown root:root '$SANDBOX'"
  echo "  sudo chmod 4755 '$SANDBOX'"
  if ask "Run these two commands now?"; then
    sudo chown root:root "$SANDBOX"
    sudo chmod 4755 "$SANDBOX"
    say "Chromium's sandbox is on"
  else
    warn "Left off. HybridFox will ask before opening a Chromium tab without it."
  fi
fi

# ------------------------------------------------- launcher and app menu --
BIN="$HOME/.local/bin"
APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
ICONS="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/scalable/apps"
mkdir -p "$BIN" "$APPS" "$ICONS"
ln -sf "$SRC/hybridfox" "$BIN/hybridfox"
cat > "$ICONS/hybridfox.svg" <<'SVG'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <path d="M32 4a28 28 0 0 1 0 56z" fill="#1f9ec4"/>
  <path d="M32 4a28 28 0 0 0 0 56z" fill="#e8590c"/>
  <circle cx="32" cy="32" r="11" fill="#fff"/>
</svg>
SVG
cat > "$APPS/hybridfox.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=HybridFox
GenericName=Web Browser
Comment=Firefox, Chromium and WebKit engines in one browser
Exec=$SRC/hybridfox %u
Icon=hybridfox
Terminal=false
Categories=Network;WebBrowser;
StartupWMClass=firefox
DESKTOP
command -v update-desktop-database >/dev/null && update-desktop-database -q "$APPS" 2>/dev/null || true

echo
say "Installed. Start it from your app menu, or with: $SRC/hybridfox"
case ":$PATH:" in
  *":$BIN:"*) ;;
  *) echo "  ($BIN isn't on your PATH; add it to start HybridFox by typing 'hybridfox'.)" ;;
esac
