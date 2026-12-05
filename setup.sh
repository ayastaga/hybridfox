#!/usr/bin/env bash
# HybridFox: one-time setup.
#
#   ./setup.sh            download the pinned CEF + Firefox and the engine hosts
#                         built for this checkout; build them here if there
#                         are none (or they don't run on this system)
#   ./setup.sh --build    always build the engine hosts here
#   ./setup.sh --update   move the pins in versions.json to the latest releases,
#                         download those, and rebuild
#   ./setup.sh --esr      like --update, and move Firefox to its Extended
#                         Support Release, which then keeps itself up to date
#                         (security fixes only); --release goes back
#
# Needs: bash, curl, tar, xz, bzip2, python3. Building the hosts also needs
# cmake (3.21+), g++ (C++20), make and X11 development headers. Disk: about
# 4 GB.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TP="$ROOT/third_party"
UPDATE=0
BUILD=0
CHANNEL_FLAG=()
for arg in "$@"; do
  case "$arg" in
    --update) UPDATE=1 ;;
    --esr|--release) UPDATE=1; CHANNEL_FLAG=("$arg") ;;
    --build) BUILD=1 ;;
  esac
done

say()  { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mwarning:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

# --------------------------------------------------------------- checks --
missing=()
for tool in curl tar xz bzip2 python3; do
  command -v "$tool" >/dev/null || missing+=("$tool")
done
if (( ${#missing[@]} )); then
  echo "Missing: ${missing[*]}"
  echo
  echo "Install them with one of:"
  echo "  Debian/Ubuntu: sudo apt install curl xz-utils bzip2 python3"
  echo "  Fedora:        sudo dnf install curl xz bzip2 python3"
  echo "  Arch:          sudo pacman -S --needed curl xz bzip2 python"
  echo "  openSUSE:      sudo zypper install curl xz bzip2 python3"
  exit 1
fi

# Only for building the engine hosts here (see "engine" below).
need_build_tools() {
  local missing=()
  for tool in cmake g++ make; do
    command -v "$tool" >/dev/null || missing+=("$tool")
  done
  if [[ ! -f /usr/include/X11/Xlib.h ]]; then missing+=("X11 headers"); fi
  (( ${#missing[@]} )) || return 0
  echo "Building the engine hosts needs: ${missing[*]}"
  echo
  echo "Install them with one of:"
  echo "  Debian/Ubuntu: sudo apt install cmake g++ make libx11-dev"
  echo "  Fedora:        sudo dnf install cmake gcc-c++ make libX11-devel"
  echo "  Arch:          sudo pacman -S --needed cmake gcc make libx11"
  echo "  openSUSE:      sudo zypper install cmake gcc-c++ make libX11-devel"
  exit 1
}
case "$(uname -m)" in
  x86_64)        CEF_ARCH=x86_64 ;;
  aarch64|arm64) CEF_ARCH=arm64 ;;
  *) die "Unsupported CPU $(uname -m). Supported: x86_64 and aarch64 (ARM64)." ;;
esac
mkdir -p "$TP"

# ---------------------------------------------------------- downloads --
# Firefox and CEF at the exact versions pinned in versions.json, checked
# against their published checksums (see scripts/deps.py).
if (( UPDATE )); then
  python3 "$ROOT/scripts/deps.py" update ${CHANNEL_FLAG[@]+"${CHANNEL_FLAG[@]}"}
else
  python3 "$ROOT/scripts/deps.py" fetch
fi

# ---------------------------------------------------- runtime libraries --
# libcef.so needs common desktop libraries that minimal installs may lack.
missing_libs="$(ldd "$TP/cef/Release/libcef.so" 2>/dev/null | awk '/not found/ {print $1}' | sort -u)"
if [[ -n "$missing_libs" ]]; then
  echo "Chromium needs some system libraries that aren't installed:"
  echo "$missing_libs" | sed 's/^/  /'
  echo
  echo "Install them with one of:"
  echo "  Ubuntu 24.04+ / Debian 13+:"
  echo "    sudo apt install libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 \\"
  echo "      libdbus-1-3 libcups2t64 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libxkbcommon0 \\"
  echo "      libcairo2 libpango-1.0-0 libasound2t64 libgbm1 libdrm2 libgtk-3-0t64"
  echo "  Ubuntu 22.04 / Debian 12: the same, without the 't64' endings"
  echo "  Fedora: sudo dnf install nss nspr atk at-spi2-atk at-spi2-core dbus-libs cups-libs \\"
  echo "    libXcomposite libXdamage libXfixes libXrandr libxkbcommon cairo pango alsa-lib mesa-libgbm libdrm gtk3"
  echo "  Arch: sudo pacman -S --needed nss nspr at-spi2-core dbus libcups libxcomposite libxdamage \\"
  echo "    libxfixes libxrandr libxkbcommon cairo pango alsa-lib mesa libdrm gtk3"
  echo
  echo "Then run ./setup.sh again."
  exit 1
fi

# --------------------------------------------------------------- engine --
# The two engine hosts are small programs. CI builds them for every change
# to their sources or to the CEF pin and publishes them as a release named
# after exactly those inputs (scripts/deps.py hosts-key), so the ones for
# this checkout can be downloaded instead of compiled: no compiler needed,
# and minutes saved. They are built on Ubuntu 24.04; where they don't run
# (an older system), or none exist for this checkout (the sources were
# edited), the hosts are built here as before.
#
# The download is checked against the checksum published beside it, which
# catches a damaged file. Trusting it at all is trusting this project's
# GitHub releases, as running the sources is trusting its repository:
# ./setup.sh --build compiles instead.
OUT="$ROOT/engine/build/out"
WK_OUT="$ROOT/engine/build/webkit"
HOSTS_URL="${HYBRID_HOSTS_URL:-https://github.com/ayastaga/hybridfox/releases/download}"
HOSTS_KEY="$(python3 "$ROOT/scripts/deps.py" hosts-key)"
HOSTS_ARCH="$(uname -m)"; [[ "$HOSTS_ARCH" == arm64 ]] && HOSTS_ARCH=aarch64

# What CEF's own build step copies next to the host: Chromium itself and
# its data files.
install_cef_files() {
  mkdir -p "$OUT"
  cp -a "$TP/cef/Release/." "$OUT/"
  cp -a "$TP/cef/Resources/." "$OUT/"
}

runs_here() { ! ldd "$1" 2>&1 | grep -q "not found"; }

fetch_hosts() {
  local name="hybridfox-hosts-$HOSTS_ARCH.tar.xz" base="$HOSTS_URL/hosts-$HOSTS_KEY" tmp
  tmp="$(mktemp -d)"
  if ! curl -fsSL --retry 2 -o "$tmp/$name" "$base/$name" 2>/dev/null ||
     ! curl -fsSL --retry 2 -o "$tmp/$name.sha256" "$base/$name.sha256" 2>/dev/null; then
    rm -rf "$tmp"
    say "No prebuilt engine hosts for this checkout"
    return 1
  fi
  if ! (cd "$tmp" && sha256sum -c --quiet "$name.sha256") >/dev/null 2>&1; then
    rm -rf "$tmp"
    warn "The downloaded engine hosts don't match their checksum; not using them."
    return 1
  fi
  if ! tar -xJf "$tmp/$name" -C "$tmp" || [[ ! -f "$tmp/chromium-host" ]]; then
    rm -rf "$tmp"
    warn "The downloaded engine hosts couldn't be unpacked; not using them."
    return 1
  fi
  install_cef_files
  install -m755 "$tmp/chromium-host" "$OUT/chromium-host"
  if ! runs_here "$OUT/chromium-host"; then
    rm -rf "$tmp" "$OUT/chromium-host"
    say "The prebuilt engine hosts don't run on this system"
    return 1
  fi
  rm -f "$WK_OUT/webkit-host"
  if [[ -f "$tmp/webkit-host" ]]; then
    install -Dm755 "$tmp/webkit-host" "$WK_OUT/webkit-host"
    if ! runs_here "$WK_OUT/webkit-host"; then
      rm -f "$WK_OUT/webkit-host"
      warn "Skipping the WebKit engine: WebKitGTK isn't installed."
      echo "  To add it:  Debian/Ubuntu: sudo apt install libwebkit2gtk-4.1-0 libjson-glib-1.0-0"
      echo "              Fedora:        sudo dnf install webkit2gtk4.1 json-glib"
      echo "              Arch:          sudo pacman -S --needed webkit2gtk-4.1 json-glib"
      echo "  then run ./setup.sh again."
    fi
  fi
  rm -rf "$tmp"
  echo "$HOSTS_KEY" > "$ROOT/engine/build/.prebuilt"
  say "Engine hosts installed (prebuilt, $HOSTS_KEY)"
}

build_hosts() {
  need_build_tools
  rm -f "$ROOT/engine/build/.prebuilt"
  say "Building the Chromium engine host"
  mkdir -p "$ROOT/engine/build"
  # CEF's CMake files only detect ARM on macOS and Windows, so set it here.
  cmake -S "$ROOT/engine" -B "$ROOT/engine/build" -DCMAKE_BUILD_TYPE=Release \
    -DPROJECT_ARCH="$CEF_ARCH" >/dev/null
  cmake --build "$ROOT/engine/build" --target chromium-host -j"$(nproc)"

  # The WebKit engine is optional: it needs WebKitGTK (GTK 3 flavour),
  # json-glib and libsoup 3.
  local wk_pkgs="webkit2gtk-4.1 gtk+-3.0 gtk+-x11-3.0 json-glib-1.0 libsoup-3.0 x11"
  if pkg-config --exists $wk_pkgs 2>/dev/null; then
    say "Building the WebKit engine host"
    mkdir -p "$WK_OUT"
    gcc -O2 -Wall -Wno-deprecated-declarations -o "$WK_OUT/webkit-host" \
      "$ROOT/engine/webkit_host.c" $(pkg-config --cflags --libs $wk_pkgs) -lm
  else
    warn "Skipping the WebKit engine: WebKitGTK development files aren't installed."
    echo "  To add it:  Debian/Ubuntu: sudo apt install libwebkit2gtk-4.1-dev libjson-glib-dev pkg-config"
    echo "              Fedora:        sudo dnf install webkit2gtk4.1-devel json-glib-devel pkgconf"
    echo "              Arch:          sudo pacman -S --needed webkit2gtk-4.1 json-glib pkgconf"
    echo "  then run ./setup.sh again."
  fi
}

if (( BUILD )); then
  build_hosts
elif [[ -x "$OUT/chromium-host" && "$(cat "$ROOT/engine/build/.prebuilt" 2>/dev/null)" == "$HOSTS_KEY" ]]; then
  say "Engine hosts already installed (prebuilt, $HOSTS_KEY)"
else
  fetch_hosts || build_hosts
fi

say "Installing the hybrid layer into Firefox"
install -Dm644 "$ROOT/shell/autoconfig.js" "$TP/firefox/defaults/pref/autoconfig.js"
install -Dm644 "$ROOT/shell/hybrid.cfg" "$TP/firefox/hybrid.cfg"
# Firefox's own updater: off for an ordinary release, which is pinned (the
# shell is tested against that exact build, and updates come from
# `./setup.sh --update`). On for the Extended Support Release, whose updates
# are security fixes only: Mozilla ships them, signed, and this folder is
# yours to write to.
if [[ "$(python3 "$ROOT/scripts/deps.py" channel)" == "esr" ]]; then
  rm -f "$TP/firefox/distribution/policies.json"
  say "Firefox ESR: its own updater is on"
else
  install -Dm644 "$ROOT/shell/policies.json" "$TP/firefox/distribution/policies.json"
fi

chmod +x "$ROOT/hybridfox"
say "Done. Start the browser with: $ROOT/hybridfox"
