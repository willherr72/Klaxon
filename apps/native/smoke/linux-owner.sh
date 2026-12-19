#!/usr/bin/env bash
# The caller supplies one staged executable. Never use the login desktop or a real account.
set -euo pipefail
profile=$(mktemp -d)
trap 'rm -rf -- "$profile"' EXIT
env -i PATH=/usr/bin:/bin HOME="$profile" XDG_RUNTIME_DIR="$profile" KLAXON_TEST_HOME="$profile" \
  LANG=C.UTF-8 GTK_MODULES=atk-bridge NO_AT_BRIDGE=0 WEBKIT_DISABLE_DMABUF_RENDERER=1 LIBGL_ALWAYS_SOFTWARE=1 \
  dbus-run-session -- xvfb-run -a bash -ec '
    gsettings set org.gnome.desktop.interface toolkit-accessibility true
    python3 "$1" "$2"
  ' smoke "$(dirname "$0")/linux-owner.py" "$(realpath "$1")"
