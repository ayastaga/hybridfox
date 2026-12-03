#!/bin/sh
# Lets Chromium's sandbox work where AppArmor restricts unprivileged user
# namespaces (Ubuntu 23.10 and later).
#
#   scripts/apparmor.sh print [ROOT]          show the profile for the HybridFox in ROOT
#   sudo scripts/apparmor.sh install [ROOT]   write it to /etc/apparmor.d and load it
#   sudo scripts/apparmor.sh remove [ROOT]    unload it and delete it
#
# ROOT is this source tree unless given (the .deb passes /opt/hybridfox).
#
# Chromium's sandbox is built from user namespaces. Those systems refuse them
# to programs without an AppArmor profile that asks for them, which is how
# they allow their own browsers. The profile below asks for that one thing,
# for the engine host's exact path, and confines nothing: the host runs as
# before, and can now sandbox the pages it shows. Without it the choice is
# the old setuid helper (chrome-sandbox) or no sandbox at all.
set -eu

here="$(cd "$(dirname "$0")" && pwd)"
action="${1:-}"
root="${2:-$(dirname "$here")}"
host="$root/engine/build/out/chromium-host"
# One file per install: the package's, or a source tree's.
if [ "$root" = /opt/hybridfox ]; then name=hybridfox-chromium; else name=hybridfox-chromium-local; fi
file="/etc/apparmor.d/$name"

profile() {
  cat <<PROFILE
# HybridFox: user namespaces for the Chromium engine host, so that
# Chromium's sandbox works. Written by scripts/apparmor.sh.
abi <abi/4.0>,
include <tunables/global>

profile $name "$host" flags=(unconfined) {
  userns,

  include if exists <local/$name>
}
PROFILE
}

case "$action" in
  print)
    profile
    ;;
  install)
    # Only AppArmor 4 knows the "userns" rule, and only it restricts them.
    if [ ! -e /etc/apparmor.d/abi/4.0 ]; then
      echo "apparmor.sh: this system has no AppArmor 4 (no /etc/apparmor.d/abi/4.0): nothing to install." >&2
      echo "If Chromium's sandbox is off here, the setuid helper is the way (see docs/details.md)." >&2
      exit 0
    fi
    profile > "$file"
    if command -v apparmor_parser >/dev/null 2>&1; then
      apparmor_parser -r "$file"
      echo "apparmor.sh: $file installed and loaded for $host"
    else
      echo "apparmor.sh: $file written; it takes effect when AppArmor next loads its profiles" >&2
    fi
    ;;
  remove)
    if [ -f "$file" ]; then
      command -v apparmor_parser >/dev/null 2>&1 && apparmor_parser -R "$file" 2>/dev/null || true
      rm -f "$file"
      echo "apparmor.sh: $file removed"
    fi
    ;;
  *)
    sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
