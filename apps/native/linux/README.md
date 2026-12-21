# Klaxon Planner on Linux

Choose one x86_64 package per desktop account. Both use the launcher ID
`com.klaxon.planner`, command `klaxon-planner` and the same data locations.
Use a build for your deployment. A task link has the form
`klaxon-planner-<deployment>://task/<workspace>/<task>`.

## Arch and Omarchy

Download the matching Arch package from the trusted release and verify its
published digest if available. From the download directory, substitute the
release version for `<version>` and run
`sudo pacman -U ./klaxon-planner-<version>-1-x86_64.pkg.tar.zst`.
Run the same command with a newer package to upgrade. Launch **Klaxon Planner**
in Walker or run `klaxon-planner`. The package installs the desktop entry and
icons system-wide. It leaves your key bindings and startup settings alone.

Pacman resolves GTK 3, gtk-layer-shell, WebKitGTK 4.1, Ayatana AppIndicator,
libsecret, libpulse and xdg-utils.
In your graphical session you also need a working D-Bus session and an unlocked
Secret Service provider such as GNOME Keyring for sign-in. Enable a StatusNotifier tray such as the
Waybar tray to see the icon. If the launcher caches applications, refresh it
after installation.

## Desktop setup

Closing the window leaves Planner running in the tray. Select **Quit** from the
tray to stop it. In **Reminders → Notifications on this computer**, try a test
alert and optionally enable startup at login. This writes a per-user XDG
autostart entry. If your session does not read XDG autostart entries, configure
it to launch `klaxon-planner --background` once at login instead.

Low priority reminders show a corner card that closes after 12 seconds unless
you interact with it. Normal cards stay open. High and urgent reminders fill
the screen. Snooze, open or finish a reminder directly on the card. The last
synced schedule works offline while Planner is running. Answers stay encrypted
until Planner can sync them. Sign-out clears the local plan and pending answers.

On Hyprland the Arch package uses a Wayland overlay without changing your
window layout. Other desktops may choose the position. If the card cannot
open, Planner tries a desktop notification through Mako or another D-Bus
notification service. Choose a tone or **No sound** in the same settings.
Tones need `paplay` (Arch `libpulse`, Ubuntu `pulseaudio-utils`) and a running
PulseAudio or PipeWire Pulse server.

Planner encrypts the saved sign-in, pending capture and reminder files using a
key in Secret Service. Protect the keyring with a password and use disk
encryption, especially if the desktop unlocks automatically. If the keyring
cannot be opened, Planner cannot store a new sign-in or unlock an existing one.

### Optional Omarchy shortcuts

The Arch package includes `klaxon-omarchy`. It needs Hyprland and `jq`.
Choose unused shortcuts. On an Omarchy installation using Hyprlang, add these
lines to `~/.config/hypr/bindings.conf`.

```ini
bindd = SUPER SHIFT, K, Klaxon Planner, exec, klaxon-omarchy open
bindd = SUPER ALT, K, Klaxon Quick capture, exec, klaxon-omarchy capture
```

On a Hyprland installation configured with Lua, use these bindings instead.

```lua
hl.bind("SUPER + SHIFT + K", hl.dsp.exec_cmd("klaxon-omarchy open"))
hl.bind("SUPER + ALT + K", hl.dsp.exec_cmd("klaxon-omarchy capture"))
```

**Super + Alt + K** brings the existing Planner window forward, floats it
and focuses the capture box when the workspace is ready. **Ctrl + Enter**
saves the capture. **Super + Shift + K** focuses Planner and tiles it again.
This keeps drafts and sign-in in one window. On other desktops bind
`klaxon-planner --quick-capture` to a shortcut of your choice.

### Optional Waybar meeting time

Quit Planner and start it with `klaxon-planner --waybar`. To keep this option
at login, enable automatic startup while running with that flag. Add
`"custom/klaxon"` to your Waybar module list and include this module in
`~/.config/waybar/config.jsonc`.

```json
"custom/klaxon": {
  "exec": "klaxon-omarchy waybar",
  "interval": 30,
  "on-click": "klaxon-omarchy open",
  "tooltip": false
}
```

Open today's Board to populate the indicator. It uses the schedule already
loaded there. It displays the next busy meeting's start in the desktop's
local time and omits all-day events. Changes made elsewhere while the Board
is closed appear when you revisit it. Only the start time is shared in
`$XDG_RUNTIME_DIR/klaxon-planner-next`, with owner-only permissions.
The indicator stays blank when no future meeting is known. To disable it,
quit and relaunch without `--waybar`, then update any startup entry.

### Updates

Planner checks for newer Linux releases at startup and on return after four
hours. In **Settings → General → App updates**, choose **Download update**.
Planner verifies the file against the release manifest and GitHub digest.

**Arch and Omarchy from 2.0.32 onward** — Save your edits and choose
**Install and restart**. Approve the desktop authentication prompt. Planner
checks a sealed copy of the package before passing it to pacman through
polkit. Planner reopens under your account when installation succeeds.
Canceling leaves the verified download available for another attempt.

**Manual upgrade** — Use this for 2.0.30 and 2.0.31 or if your desktop
has no polkit authentication agent. Choose **Show download**, quit Planner
from the tray and [run pacman in the download folder](#arch-and-omarchy).

**AppImage** — Choose **Show download**, quit Planner from the tray,
replace your portable image and [mark it executable](#appimage).

## AppImage

Make the downloaded image executable with
`chmod +x Klaxon_Planner_<version>_amd64.AppImage` and run it directly.
For Walker and task links, the following optional setup puts the image on a
stable path and installs the included desktop entry and icon for your user.
Set `image` to your download first. This replaces any previous user copies
under those names. Ensure `~/.local/bin` is in the launcher session's `PATH`.

```sh
image="$HOME/Downloads/Klaxon_Planner_<version>_amd64.AppImage"
install -Dm755 "$image" "$HOME/.local/bin/klaxon-planner"
(
  set -eu
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  cd "$tmp"
  data=${XDG_DATA_HOME:-"$HOME/.local/share"}
  for file in applications/com.klaxon.planner.desktop icons/hicolor/512x512/apps/com.klaxon.planner.png; do
    "$HOME/.local/bin/klaxon-planner" --appimage-extract "usr/share/$file"
    install -Dm644 "squashfs-root/usr/share/$file" "$data/$file"
  done
  update-desktop-database "$data/applications"
)
```

Repeat for upgrades, after quitting the running app. For either package,
check the handler with `xdg-mime query default x-scheme-handler/klaxon-planner-<deployment>`.
To select it explicitly, run
`xdg-mime default com.klaxon.planner.desktop x-scheme-handler/klaxon-planner-<deployment>`
with the actual deployment slug.

The image bundles GTK, WebKitGTK and its child processes, Ayatana, gtk-layer-shell and libsecret. It still relies on desktop services described
above, host xdg-utils, desktop-file-utils for integration, compatible graphics
drivers, font and display libraries, and
glibc at least as new as the build requires (target Ubuntu 24.04 or newer).
The Tauri GTK hook selects X11, so Wayland sessions need XWayland.
Normal mounting requires FUSE access. Use `--appimage-extract-and-run`
for a temporary launch without FUSE. This costs extraction time and disk
space on each launch. Use the Arch package for system-managed WebKit updates.
AppImage users need a fresh image to get updates to bundled libraries.

## Build from source

Use an x86_64 Linux host, the repository's Node version and rustup. On Ubuntu
24.04 install the toolchain and development headers with
`sudo apt install build-essential pkg-config libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libsecret-1-dev libgtk-layer-shell-dev`.
The example uses a test deployment. Supply the correct HTTPS Convex origin
before building an app for your own account.

```sh
export KLAXON_PLANNER_ORIGIN=https://offline-proof-v2.convex.cloud
npm ci --prefix apps/web --ignore-scripts
npm ci --prefix apps/native --ignore-scripts
cargo fetch --locked --target x86_64-unknown-linux-gnu --manifest-path apps/native/src-tauri/Cargo.toml
npm --prefix apps/native run build:linux:planner
```

## Package an existing build

On x86_64 Ubuntu, use the repository's Node version, a local Docker Engine
with BuildKit and a non-root account with Docker access. The first run needs
Docker Hub and, for AppImage, Ubuntu and GitHub. No host Arch tools, FUSE
mount, desktop session or signing keys are required. From the repository root,
use the same origin and checkout as the native build.

```sh
export KLAXON_PLANNER_ORIGIN=https://offline-proof-v2.convex.cloud
node apps/native/linux/package.mjs \
  --binary apps/native/src-tauri/target/linux-planner/release/klaxon-v2 \
  --out-dir apps/native/src-tauri/target/linux-planner/release/bundle
```

The paths above are the defaults. After `npm --prefix apps/native run build:linux:planner`,
the short form is `npm --prefix apps/native run package:linux:planner`.
Use `--format arch` or `--format appimage` with the Node command to select
one. The default `--format both` builds the following files, using the version
from `apps/native/package.json`.

- `klaxon-planner-<version>-1-x86_64.pkg.tar.zst`
- `Klaxon_Planner_<version>_amd64.AppImage`

Only pass trusted binaries. The packager checks the ELF header and validates
the origin for the desktop handler. It cannot change the origin embedded by
the native build. Both containers run as your UID without network access
during packaging. The Arch builder runs makepkg on a checksummed local payload
with dependency checks skipped. Pacman checks dependencies at install time.
The Docker images are pinned by digest. The AppImage builder verifies SHA-256
for Tauri's linuxdeploy, GTK plugin and AppRun, plus appimagetool and the
Type 2 runtime. Its Ubuntu packages come from signed repositories and can
change between fresh builds. Rebuild the builder with
`docker build --no-cache - < apps/native/linux/Dockerfile` to refresh them.
Build the input ELF on the oldest supported Ubuntu release to avoid raising
the glibc requirement.

Run `node --test apps/native/linux/package.test.mjs` with GNU tar and zstd
available. The tests use a temporary copy of Ubuntu's echo executable,
inspect both artifacts and run the extracted launcher in
a clean container. They leave the desktop, keyring and package database alone.
They do not test rendering or authentication with a real Planner binary.
