#!/usr/bin/env bash
set -euo pipefail
app="$PWD/Planner.AppDir"
lib=/usr/lib/x86_64-linux-gnu
webkit="$lib/webkit2gtk-4.1"
desktop=com.klaxon.planner
mkdir -p "$app"
cp -a /input/usr "$app/"
cp /usr/bin/{bwrap,xdg-dbus-proxy} "$app/usr/bin/"
desktop-file-validate "$app/usr/share/applications/$desktop.desktop"
# Mirror Tauri's WebKit process layout. The GTK plugin relocates WebKit's
# built-in /usr paths, and AppRun starts the app in the bundled usr directory.
cp --parents "$webkit"/{WebKitNetworkProcess,WebKitWebProcess,WebKitGPUProcess,injected-bundle/libwebkit2gtkinjectedbundle.so} "$app/"
cp /opt/tools/AppRun "$app/"
cp "$app/usr/share/icons/hicolor/512x512/apps/$desktop.png" "$app/"
ln -s "$desktop.png" "$app/.DirIcon"
ln -s "usr/share/applications/$desktop.desktop" "$app/$desktop.desktop"

# Include libraries loaded dynamically, even when absent from the ELF's NEEDED list.
export NO_STRIP=1 PATH="$lib/libgtk-3-0t64:$PATH"
linuxdeploy.AppImage --appimage-extract-and-run --verbosity 2 --appdir "$app" \
  --library "$lib/libwebkit2gtk-4.1.so.0" --library "$lib/libayatana-appindicator3.so.1" \
  --library "$lib/libgtk-layer-shell.so.0" --library "$lib/libsecret-1.so.0" --plugin gtk >linuxdeploy.log 2>&1 || {
  cat linuxdeploy.log >&2
  exit 1
}
appimagetool.AppImage --appimage-extract-and-run --runtime-file /opt/tools/runtime-x86_64 \
  "$app" "/output/Klaxon_Planner_${KLAXON_VERSION}_amd64.AppImage"
