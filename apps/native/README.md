# Klaxon v2 native builds

Install the Node version in the repository's [`.node-version`](../../.node-version) and put Rustup on your path. Run these commands from the repository root to build the default web app and record the assets approved for packaging. CI can stage an already verified `apps/web/dist/` and `apps/web/asset-manifest.json` instead.

```sh
npm ci --prefix apps/web
npm --prefix apps/web exec -- playwright-core install --only-shell chromium
npm --prefix apps/web run verify
npm --prefix apps/web run test:browser
node apps/native/asset-manifest.mjs record
npm ci --prefix apps/native
```

Both packaging commands verify the manifest before compiling and embed the same `apps/web/dist/` files. The [Rust toolchain](../../rust-toolchain.toml) and the native npm and Cargo lockfiles pin the build dependencies.

## Linux x86_64

[Build, install and test the Arch package or AppImage](linux/README.md).
The Arch package includes optional Omarchy bindings for tiling, floating Quick capture and a Waybar meeting time. Both formats use Secret Service for protected sign-in and the desktop notification service for reminders.

## Windows x64

Use the MSVC Rust host toolchain, Visual Studio Build Tools with the Desktop development with C++ workload, and the Evergreen WebView2 runtime.

```powershell
npm --prefix apps/native run build:windows
```

Open `apps/native/src-tauri/target/debug/klaxon-v2.exe`. The window title is **Klaxon v2**. Tauri resolves v2 app data under `%APPDATA%\dev.klaxon.v2`.

## Android x86_64

Use JDK 21, Android SDK platform 36, build-tools 36.0.0, and NDK 27.1.12297006. Set `JAVA_HOME` to the JDK 21 installation, `ANDROID_HOME` to the SDK, and `NDK_HOME` to the pinned NDK directory under the SDK. Put the JDK and npm on your path.

```sh
rustup target add x86_64-linux-android
npm --prefix apps/native run build:android
```

The command generates the Gradle project under `apps/native/src-tauri/gen/android/` on the first build. The emulator APK is `apps/native/src-tauri/gen/android/app/build/outputs/apk/x86_64/debug/app-x86_64-debug.apk`. Android installs it as `dev.klaxon.v2` with app-private storage. Gradle uses a local debug signing key.

## Local Android test build

To try a change on a phone without cutting a release, build the Planner candidate for the deployment and sign it with this machine's Android debug key. It works on Linux, macOS and Windows.

Install JDK 17, Android SDK platform 36, build-tools 36.0.0 and NDK 27.1.12297006, plus a C compiler for Rust's host build scripts. Then, from the repository root:

```sh
rustup target add aarch64-linux-android
cargo fetch --locked --manifest-path apps/native/src-tauri/Cargo.toml
npm ci --prefix apps/web && npm ci --prefix apps/native
export JAVA_HOME=<JDK 17> ANDROID_HOME=<Android SDK>
export KLAXON_PLANNER_ORIGIN=https://<deployment>.convex.cloud
npm --prefix apps/native run build:android:local
```

The APK is `apps/native/src-tauri/target/android-owner-session/for-<deployment>/klaxon-planner-local-test.apk`. It installs as **Klaxon Planner Candidate** with its own application ID, beside the released Klaxon Planner, and needs its own sign-in. Later local builds install over it because they use the same debug key. It talks to the live deployment, so it shows real data.

This build is not a release. The first build downloads Gradle and its dependencies. A shipped update still needs the versioned, production-signed artifacts from the [Planner prerelease workflow](../../.github/workflows/planner-prerelease.yml).

## Open an Obsidian note from the native planner

In the Development or owner-session planner, open Task Detail and map the reference’s vault alias to the vault name or ID used on this device. Choose **Open in Obsidian**. The native command builds the existing-note link from the vault and relative Markdown path. Windows passes that link to the registered URI handler. Android directs the intent to the Obsidian package. If dispatch fails, the same control is available to retry. [Vault mapping and note repair](../obsidian/README.md#reopen-or-repair-a-source-note)

The [Windows WebView2 smoke](smoke/windows-obsidian-dispatch.mjs) checks the URI at the shell handoff using a disposable dispatch function. The [Android emulator smoke](smoke/android-note-dispatch.mjs) uses a separate test receiver for the intent. Both read the original task and note reference back from the local backend.

To exercise the full handoff, use the Android loopback fixture prerequisites below and the cached Obsidian 1.15.1 APK at `spikes/p0/native/.run/Obsidian-1.15.1.apk`. From the repository root, run `node apps/obsidian/build.mjs` and then `node apps/native/smoke/android-note-dispatch.mjs --installed-obsidian`. The fixture checks the note title and body in installed Obsidian after a Task Detail click. It renames the file in Obsidian, retries the stale reference, edits its path in Task Detail and reopens the original body. A separate Convex session checks the task and the saved reference. [Android Obsidian fixture](../obsidian/android-notes.mjs)

## Windows loopback Development fixture

With the pinned dependencies and Windows Convex backend already cached, run from the repository root.

```powershell
$env:KLAXON_NATIVE_FIXTURE_ORIGIN = 'http://127.0.0.1:3230'
npm --prefix apps/native run build:windows:development
node --test apps/native/smoke/windows-development.mjs
node --test apps/native/smoke/windows-interactive-sign-in.mjs
node --test apps/native/smoke/windows-profile-sign-in.mjs
```

With the local Development backend running on port 3230, open `klaxon-v2-development.exe` directly and enter an account enrolled on that backend. The app gets the account ID from the authenticated session and stores its protected refresh grant under `%LOCALAPPDATA%\dev.klaxon.v2.development\`. On the next launch it resumes the same session. Sign out to revoke the session and allow another enrolled account to sign in.

If the local server goes offline during sign-out, the directly launched planner keeps the request in the protected profile. Reopen the planner when the server is available. It finishes revoking that session before accepting another sign-in. If the server is unavailable when the app opens, **Retry saved session** checks again and preserves the original task link.

Tests can also select a synthetic owner and disposable session slot through the fixture launcher. In that mode, interactive sign-in accepts only the selected owner's credentials. To test resuming the protected session, keep the owner and slot and omit both `KLAXON_P0_LOCAL_USER` and `KLAXON_P0_LOCAL_PASSWORD` from the child process environment. Empty strings count as supplied credentials and fail validation.

The Development executable and its web assets are under `apps/native/src-tauri/target/windows-development/`. The smoke test uses synthetic accounts, a disposable WebView2 profile and loopback ports 3230 and 3231. From a task link, Ctrl+K opens search. Escape returns focus to that link, and Tab then Enter opens the selected search result. Opening a task from Today and pressing Ctrl+Enter in the focused detail panel completes that task.

In this fixture, a fresh `klaxon-v2-development.exe` process accepts one command-line argument in the format `klaxon-dev://task/<workspace-public-id>/<task-public-id>`. After the saved session resumes and the planner confirms its workspace, the link can open the task. The smoke test checks the edited title, closes the detail view and reloads to check for replay. A link for another workspace and a malformed link both leave the planner on Today. After sign-out, the test checks revocation and removal of the local DPAPI record. Launching with the same link then shows Sign in, and a subsequent explicit sign-in stays on Today.

A valid link to a task that no longer exists displays “This task is no longer available.” Pressing Enter on **Close task** returns to Today.

When the Development planner is already running, a second launch with a task URI forwards it to the original window and exits. Run `node --test apps/native/smoke/windows-warm-task-link.mjs` after building the executable to check both processes. An unsaved title survives an attempted switch, and malformed or other-workspace links leave the current task open. To copy a URI in the Windows planner, open **Task details**, expand **Windows task link** and select the address.

The default Windows Development build produces an executable with `--no-bundle`. Direct launches and launches from the fixture use separate session locations. The following commands build and verify the optional current-user Development installer using cached NSIS tools. Running the planner requires an existing WebView2 runtime.

```powershell
npm --prefix apps/native run build:windows:development:installer
python -B apps/native/smoke/windows-development-installer.py
```

The unsigned debug installer lives under `apps/native/src-tauri/target/windows-development/cargo/debug/bundle/nsis/`. Its install script registers `klaxon-dev` and passes the URI as a single quoted argument. Uninstall removes the scheme only if its command still belongs to this installation. The verifier checks the archived planner and rendered NSIS script. Dispatch through an installed handler in Explorer or a browser still needs a Windows installation check.

### Quick capture on Windows

With the Windows Development planner running, choose **Quick capture** from its tray menu. In the configured Development environment, launching `klaxon-v2-development.exe --quick-capture` opens the same Capture editor. If the planner is closed, it first resumes the signed-in workspace. A signed-out launch shows Sign in and consumes the request.

To use **Ctrl+Alt+T** from another app, choose **Enable Ctrl+Alt+T for quick capture** in the Development tray menu. If another app owns the key, the menu reports the conflict. You can still choose **Quick capture**, or free the key and retry. Choose **Disable Ctrl+Alt+T for quick capture** to release it. Each new planner process starts with the shortcut off.

The command takes no capture text. Type in the editor and choose **Save capture**. Invoking Quick capture again returns focus to an existing capture draft. When another view has unsaved edits, save or discard those edits before switching. The [process activation test](smoke/windows-quick-capture.mjs) runs with a disposable profile and loopback backend.

The [Windows shortcut test](src-tauri/tests/windows_capture_hotkey.rs) checks real registration refusal on a noninteractive window station. It then uses a simulated reservation to exercise conflict recovery and matching shortcut messages on a real Windows message window. To check successful OS registration and release, run the compiled test executable inside a disposable Windows Sandbox guest with `--ignored --exact windows_sandbox_real_capture_shortcut`. Both checks use targeted messages to exercise dispatch. A physical keyboard press remains a separate acceptance check.

### Windows Inbox reconnect after revocation

With the Windows Development executable built as above, run `node --test apps/native/smoke/windows-reconnect-revocation.mjs` from the repository root. The test disconnects the planner from the loopback fixture and revokes its synthetic session. The offline Inbox retains its confirmed row and timestamp, with Save disabled. On reconnect, the planner returns to sign-in and clears the row, timestamp and editor. A separate authorized session checks that the task stayed at revision 1.

For offline Capture, run `node --test apps/native/smoke/windows-offline-capture.mjs` with the same Development build. The fixture cuts the planner connection and saves a capture to a separate current-user DPAPI record. It relaunches the app with the same profile, checks workspace isolation, withholds the first successful server acknowledgment, and checks that retrying from another process produces one capture and one Activity entry.

Run `node apps/native/smoke/windows-offline-capture.mjs --upgrade` with the same prerequisites to exercise executable replacement. The fixture withholds the response to a committed capture, closes the original host, replaces its unsigned executable and retries in the same disposable profile. It checks the operation ID, capture, Activity event and removal of the protected pending file. Both executables use the same draft and backend schema.

The Windows provider checks the access token's expiry before returning it. A valid cached read uses the protected slot locally. At expiry it uses the bound refresh grant and validates the new token before replacing the slot. The [provider tests](../../spikes/p0/native/src-tauri/src/windows_local_provider/tests.rs) exercise the exact boundary with a controlled clock and synthetic provider replies.

### Windows executable replacement

With the same cached prerequisites, run `node --test apps/native/smoke/windows-upgrade.mjs` from the repository root. The harness builds baseline commit `580aa2f390ec` and the current draft, then replaces the executable at the same path after the baseline app and WebView2 exit. Both runs use one disposable profile and one loopback backend. The replacement resumes the original session without sign-in inputs and rotates the DPAPI record. An independent client checks that the edit advanced the original task row from revision 1 to 2.

The recorded run used two unsigned x64 Development builds at version `0.1.0`. Installer replacement, updater version checks and released-schema migration require separate acceptance.

## Windows Development build for one HTTPS backend

Use `--pinned-origin` to compile the Windows debug planner for one HTTPS Convex deployment. The native sign-in client, token issuer check, planner subscription and WebView connection policy all use that build-time origin. Each origin has its own saved session, pending sign-out and pending capture.

For the offline build and launch check, use the synthetic name expected by the smoke test. It opens the packaged sign-in form with an empty profile and inspects the WebView and native settings.

```powershell
npm --prefix apps/native run build:windows:development -- --pinned-origin https://offline-proof-v2.convex.cloud
node --test apps/native/smoke/windows-pinned-development.mjs
```

For this example, the executable is `apps/native/src-tauri/target/windows-development-pinned/offline-proof-v2/cargo/debug/klaxon-v2-development.exe`. An end-to-end hosted sign-in and reconnect still require an enrolled account on the intended Development deployment.

To package the same origin for per-user Windows installation, run these commands from the repository root.

```powershell
npm --offline --prefix apps/native run build:windows:development:installer -- --pinned-origin https://offline-proof-v2.convex.cloud
python -B apps/native/smoke/windows-development-installer.py --pinned-origin https://offline-proof-v2.convex.cloud
```

The unsigned NSIS installer uses the deployment name in its product, executable, shortcut and uninstall registration. It leaves the loopback build's `klaxon-dev` protocol registration alone and requires WebView2 to be present. The verifier checks the rendered installer script and compares its archived planner with the build output. Installing, launching from the shortcut and uninstalling still need a disposable Windows user profile.

## Offline Capture in the Windows and Android owner candidates

If the connection drops while your workspace is open, choose **Capture**, enter the text, and select **Save on this device**. Each installation holds one pending capture. Windows protects it with DPAPI and Android uses Keystore. The capture belongs to the account and workspace where you saved it.

Capture uses the same text limit online and offline (32,768 UTF-16 code units). Notes that reach the limit in languages such as Chinese or Japanese can still sync in a single capture. Promoting a capture keeps the text in the task description.

After restarting the app, reconnect and open the original workspace. When the planner confirms access and shows the pending text, choose **Sync pending capture**. If the response is lost, retrying uses the original operation and capture IDs. To remove the local copy, choose **Discard pending capture** and confirm. If an earlier sync reached the server, its workspace copy still exists.

## First side-by-side rollout

The first rollout installs **Klaxon Planner** beside v1 on Windows and Android. Its package identity is `com.klaxon.planner`. Task links use `klaxon-planner-<deployment>`. Keep v1 as the source of truth until the owner has compared the imported data. The [migration runbook](../../docs/migration.md#owner-approved-cutover-and-rollback) covers reminders, rollback and the separate prerelease download.

### Reminder alerts on Windows

The planner's page hands the native side the open, activated reminders of the signed-in workspace whenever they change: one subscription to `reminders:due` asked for the far end of time, which is the earliest 100 open reminders, overdue first. The native side ([`windows_alerts.rs`](src-tauri/src/windows_alerts.rs), rules in [`alert_plan.rs`](src-tauri/src/alert_plan.rs)) keeps that plan and watches the wall clock on its own thread, at least every 5 seconds. A reminder therefore rings on time while the window is hidden and the page's timers are slowed, within 5 seconds of waking from sleep, and after a clock change. A dormant (imported, never activated) reminder is never in the plan. Only a known sign-out, or losing the workspace, clears it; a session that is still being confirmed or renewed keeps what was saved.

At a reminder's time the native side opens a second window, labelled `alert-<n>`, on the monitor of the planner's window, or the pointer's monitor when the planner is hidden. Low and no priority: a 400 by 150 card, 24px from the top right of the work area, which its page closes after 12 seconds. Normal: 480 by 260 in the same corner, until answered. High and urgent: full screen, with the keyboard. All three stay above other windows; the corner cards do not take the keyboard and have no taskbar button. Several due at once queue in the one window, most urgent first. An alert whose reminder is answered or moved on another device closes by itself.

The tones are Klaxon 1's (Chime, Klaxon, Siren), built as waveforms in [`alert_tone.rs`](src-tauri/src/alert_tone.rs) and played by Windows (`PlaySoundW`) from the native side, so no page needs permission to play audio and no audio library is added. A quiet alert plays once, a normal one 5 times 8 seconds apart, an urgent one 30 times 4 seconds apart; any answer stops it.

The alert window loads the same packaged page, which shows only the alert ([`AlertWindow.svelte`](../web/src/alerts/AlertWindow.svelte)). It has one command, `windows_alert`, to read the alert on show and to answer it. Every other command, including the session's, is refused outside the `main` window, and the owner marker is injected into `main` alone. An answer is saved with the plan and handed to the planner's page (`windows_alerts`, main window only), which applies it with the page's own mutations and then settles it. Until then it is applied locally: a snoozed alert rings again at its new time without the server. If the reminder changed elsewhere, the answer is applied to the new revision only while the reminder still rings at the same time, and otherwise dropped.

The plan with its titles, the record of what has rung and the waiting answers are in `alerts.bin` beside the session, protected with DPAPI for the Windows account and bound to this build and deployment. Nothing of a reminder is written to a log. A reminder that is overdue when the app starts waits up to 20 seconds for the planner's current plan, then rings once from the saved one.

**Start Klaxon when I sign in to Windows** (Settings, off by default) writes the app's own value under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` with `--autostart`. Started that way, the main window stays hidden and the planner waits in the tray. The uninstaller removes the value; an update keeps it.

`--alert-self-test=<quiet|normal|urgent>,<seconds>` as the only argument shows one synthetic alert that many seconds after starting, through the same path a reminder takes. It is read from the process's own command line, names no reminder and records no answer; the page cannot reach it. [A script](smoke/windows-alerts.py) uses it on a disposable Windows session, which cannot sign in, to check that each alert appears at its time, on top, in place and at its size, does not take the keyboard unless it is full screen, and closes when answered or, for a quiet one, by itself; it also checks the hidden start. It is not part of any workflow. Whether the sound is heard, and how an alert looks over a locked screen, on several monitors or at another scaling, needs a person at a real computer.

Open **Create account** on the sign-in screen, choose a username and password, and save the recovery code in your password manager. After creation, sign in on each device with the same account. **Recover account** uses your saved code to set a new password. Save the replacement code before confirming recovery, then sign in again on your devices.

On Windows, select a separate installation directory for Planner. The installer refuses a directory containing the v1 application (`klaxon.exe`), even if its uninstaller is missing. It also checks ownership before replacing an existing `uninstall.exe`. Ownership is the registry's uninstaller path, or that path as it was when the installer opened: the maintenance page's **Uninstall before installing** runs the previous uninstaller in place, which removes the registry key but cannot delete the `uninstall.exe` it runs from, and the install that follows must still be accepted in that folder. The [compiled hook test](smoke/windows-installer-version.py) exercises both cases in temporary directories.

The Windows Planner window has no title bar. The planner's top bar moves the window, a double click on it maximizes, and minimize, maximize and close are at its right end; before sign-in and in a window narrow enough for the phone layout, a 32px strip at the top does the same. Close hides the window to the tray, as before. The page marks these areas with the CSS `app-region` property, which WebView2 treats as a title bar, so the native side only removes the frame and answers the three buttons (`windows_window`). [A script](smoke/windows-window-frame.py) drives the packaged window with the mouse on a disposable Windows session and checks moving, maximizing, resizing, minimizing and closing; it is not part of any workflow.

All Planner apps open Klaxon 1 backups for **Settings → Legacy import rehearsal**. The page reads the chosen `.klaxonbak` and sends it to the native side in base64 pieces of 768 KiB (`legacy_backup_begin`, `legacy_backup_chunk`), because on Android every command argument travels as JSON text. `legacy_backup_convert` then takes the passphrases, decrypts and converts on a blocking thread, and returns the three import files or a short error code. The work is done by the [`legacy-import`](legacy-import) crate, which has no Tauri dependency and compiles SQLite, Argon2 and AES-GCM into the app. Between the calls the app holds only the encrypted bytes, in memory. Android's file chooser fails on a file extension it has no media type for, so the phone's picker shows every file. The crate's tests compare its output byte for byte with the Python exporter and run on any host with `cargo test --manifest-path apps/native/legacy-import/Cargo.toml`. The Android packager copies the crate into its build directory beside `src-tauri`. On Windows, [a smoke test](smoke/windows-legacy-backup.mjs) starts the built `klaxon-planner.exe`, sends sealed fixture backups through the three commands from its sign-in page and compares the returned files with the Python exporter's; it is not part of any workflow. [Import a Klaxon 1 backup](../../docs/v2-legacy-import.md#import-a-klaxon-1-backup-in-the-app)

The local candidate version is **2.0.39** with Android install code **2000039**. The root package declares `klaxonReleaseChannel: "planner-prerelease"`. The Planner and v1 preflights each check that field before accessing release history. A source revision prepared for the legacy stable publisher must declare `v1-stable`.

Once the owner accepts the comparison, **Use this workspace at startup** in Planner Settings makes future launches open the verified workspace. Each launch checks access for the signed-in account.

The [Windows Development startup rehearsal](smoke/windows-startup-workspace.mjs) saves a restored workspace in Settings, restarts the packaged app with its protected session and checks the workspace and task IDs. It then follows **Return to personal workspace** and checks Personal’s Inbox.

The [Android Development startup rehearsal](smoke/android-startup-workspace.mjs) starts with the app stopped while a separate client selects a restored workspace. The next Android process opens the selected public ID. After the owner resets startup in Android Settings, a third process reopens Personal using the same protected session.

To rehearse the separate identity from the repository root with a synthetic backend pin, use the same origin for both builds and inspection.

```powershell
$env:KLAXON_PLANNER_ORIGIN = 'https://offline-proof-v2.convex.cloud'
node apps/native/package-windows-planner.mjs --installer --side-by-side
node apps/native/package-android-planner.mjs --target aarch64 --side-by-side
node apps/native/inspect-candidate-pair.mjs --origin $env:KLAXON_PLANNER_ORIGIN --side-by-side
```

Use `--side-by-side` with `rehearse-candidate-commit.mjs` to build both artifacts from one local commit and retain their inspection report. Running the packagers without this option produces the deployment-specific test candidates described below. The v1 publisher remains exclusive to v1.

On Android, the inspector checks the packaged manifest for Internet access and network-state access across supported devices. It also checks the application's backup and cleartext transport flags and the phone launcher's activity and label. To exercise the launcher on an isolated API 36 emulator, set `KLAXON_ANDROID_OWNER_APK` to the unsigned side-by-side arm64 APK built for the synthetic origin above, `KLAXON_ANDROID_V1_APK` to the retained 0.10.3 release APK and `KLAXON_ANDROID_FIXTURE_JAVA` to JDK 17. Run `node apps/native/smoke/android-owner-session.mjs --side-by-side`. The fixture signs a disposable copy, selects **Klaxon Planner** beside **Klaxon** in Android’s All apps screen, then verifies that v1 can reopen its saved Thoughts after Planner is removed.

The [pre-sign check](planner-signing-inputs.mjs) takes the selected commit, version and origin, the retained `pair.json`, its sibling `android-release-lint.xml`, the original unsigned arm64 APK and the NSIS installer. It checks the XML from `:app:lintArm64Release` for errors and verifies its fingerprint. It also reads the numeric Windows FileVersion from the installer and its packaged `klaxon-planner.exe`. Both must match the selected release version in all four parts. The build report must come from the trusted build job. Independently selecting a commit string in an operator-authored JSON file cannot establish the source of a binary.

The [Planner prerelease workflow](../../.github/workflows/planner-prerelease.yml) uses manual dispatch. The release operator sets the repository variable `KLAXON_PLANNER_RELEASE_ORIGIN` to the selected public HTTPS deployment origin and the restricted `release` environment's `KLAXON_PLANNER_APPROVED_ORIGIN` to the same value. Keep the existing environment restrictions for main and release tags. On main, the default inputs build the unsigned Windows and Android pair and the two Linux packages. The [Linux workflow](../../.github/workflows/planner-linux.yml) verifies the packaged sign-in screen on both formats. It records the commit, deployment, version and file digests in `linux.json`. The signing job checks this receipt before loading the Android key. A signing rehearsal additionally requires explicit signing approval. Publication requires both signing and publication enabled on the pre-existing, version-matched `v<version>-planner.<sequence>` tag pointing to the selected commit on main. The root and native versions, Android install code and dated changelog must satisfy release preflight. When a draft fails verification, inspect it before any further release attempt.

After signing the approved input with APK Signature Schemes v2 and v3 (v1 and v4 disabled), the [final artifact check](planner-signed-artifacts.mjs) rechecks both original files. It verifies the signed APK with Android SDK Build Tools 36, checks the production certificate and ZIP alignment, and compares the contents and compression method of every entry to the unsigned APK. It stages the versioned installer, signed APK, both Linux packages and `release-manifest.json` in a new directory. The manifest binds the exact final file digests to the commit, tag, deployment origin and unsigned APK digest.

The unsigned pair and both Linux packages are retained for one day. If environment approval arrives after it expires, start a fresh build. A successful nonpublishing signing rehearsal retains the verification report with the final digests. Its signed files expire with the runner. For publication, the workflow downloads all five files from the new draft and compares them before making the prerelease visible. It then records the selected Planner release and the latest v1 release.

## Update Planner from Settings

The installed Windows, Linux and Android apps check for updates quietly when you open Planner. Returning from the tray or resuming the app checks again if the last successful check was at least four hours ago. An offline launch waits for connectivity. After a failed check, Planner retries on a later return after five minutes, or sooner when a lost connection comes back.

Select **Planner update available** to go straight to **App updates**. You can also open **Settings → General** on desktop or **More → Settings** on Android and select **Check for updates**. Only **Download update** fetches the installer. A verified download stays ready across Settings visits and app resumes.

Save any edits before installing. On Windows, choose **Install and restart** to run setup and reopen Planner. On Arch and Omarchy from 2.0.32 onward, choose **Install and restart** and approve the system prompt. For an AppImage or a manual upgrade, choose **Show download** and [follow the Linux instructions](linux/README.md#updates). On Android, choose **Install update**, allow installs from Klaxon Planner if prompted, then return to Settings and tap **Install update** again to confirm with Android. You can cancel the system prompt and retry. Keep the existing installation and its data in place.

Starting with 2.0.28, **What’s new** appears once per device when you open Board after an update. Opening a reminder, task link, quick capture or shared text takes priority. To read the installed version’s notes again, open **Settings → App updates → What’s new**. The notes are bundled with the app.

Versions through 2.0.22 need a one-time manual upgrade to a newer Planner prerelease with these controls. In 2.0.23, start the check manually in Settings. Browser, development and deployment-specific test apps and reminder alert windows skip these checks.

Automatic and manual checks use the public GitHub releases API without a GitHub token or workspace data. Planner selects a strictly newer numeric version from published Planner prereleases. It verifies the deployment, package identity, expected asset name, size and SHA-256 against GitHub and the release manifest. The Windows installer relies on the repository and GitHub's HTTPS delivery for authenticity. Android additionally checks the APK's signing identity. The downloaded file is checked again before handing it to the operating system.

## Inspect the two owner candidates together

After building the Windows owner NSIS installer and unsigned Android arm64 owner APK for the same origin, run this on the Windows builder from the repository root. It uses 7-Zip, Python and Android SDK build-tools 36.0.0.

```powershell
node apps/native/inspect-candidate-pair.mjs --origin https://offline-proof-v2.convex.cloud
```

The JSON report records both filenames, sizes and SHA-256 digests. Inspection checks the version in the native npm package, its lockfile (including the root package entry), the Rust crate and lockfile, and the Tauri configuration before reading the installers. The check extracts the Windows executable from the installer and compares it with the compiled planner. It checks the product and protocol settings in the companion rendered NSIS script. For Android it checks the application ID, version, ABI, unsigned archive and 16 KiB alignment. In the compiled manifest it checks that the exported main activity accepts browsable task links for the selected scheme and that the exported share activity accepts plain text. Both native binaries must contain the owner bridge and the selected deployment policy. The check fingerprints each package before and after inspection and rejects a package that changes. It can inspect outputs from an uncommitted worktree.

To attribute a fresh pair to a specific revision, use the full local commit SHA of a revision containing both owner packagers. Configure the cached Windows and Android build prerequisites below, including JDK 17 and the npm, Cargo, Gradle and NSIS inputs. To rehearse the current committed revision, run the following command.

```powershell
$candidateCommit = git rev-parse HEAD
node apps/native/rehearse-candidate-commit.mjs --commit $candidateCommit --origin https://offline-proof-v2.convex.cloud
```

This command builds both platforms from the same disposable Git archive, inspects them, and prints the source commit with their digests. Use `--repo <local-directory>` to select a separate local Git repository containing the revision. The temporary checkout and packages are removed after inspection.

To keep the inspected candidates for local acceptance, add `--retain-in <existing-directory>`. The command prints the new folder path. A full build runs `:app:lintArm64Release` in the generated Android project. The rehearsal checks its XML and retains `android-release-lint.xml` beside the two packages. It verifies all three files against their sizes and SHA-256 digests before writing `pair.json`. A missing report or an error in the report stops the handoff. For older packagers without report support, or an offline cache missing lint dependencies, use `--skip-release-lint` for package inspection. The report records that choice. Publishing requires the release checks and approval described in [the release requirements](../../AGENTS.md).

## Windows planner with an owner session

This opt-in build compiles the planner and its Windows session commands in Cargo's release profile. It uses a separate candidate application identifier for each deployment. The owner enters credentials in the planner. The native provider stores the refresh grant with Windows DPAPI and supplies short-lived access to the planner.

Closing the main window hides the planner in the notification area. Choose **Open Klaxon**, left-click the tray icon, or launch the same deployment again to reopen its window. Choose **Quit** from the tray menu to exit. Minimizing the window uses the Windows taskbar.

Choose **Quick capture** from the tray or launch the executable with `--quick-capture`. The planner opens Capture for the confirmed, connected workspace. Repeating the command refocuses an existing capture draft. Choose **Save capture** to write it. If a different editor has unsaved work, finish that edit first. A signed-out launch leaves the sign-in form open and consumes the request. To use the keyboard from another app, choose **Enable Ctrl+Alt+T for quick capture** from the tray. The shortcut uses the same Capture flow. Disable it from the tray or quit the planner to release it. Each launch starts with the shortcut off.

In **Task details**, expand **Windows task link** to select and copy the address. Each deployment has its own scheme, such as `klaxon-v2-offline-proof-v2://task/<workspace-public-id>/<task-public-id>`. Opening the address requires the matching signed-in workspace. A link to a different task leaves an unsaved edit in place. The per-user installer registers the deployment’s scheme. For the standalone executable, pass the entire address as one quoted argument.

```powershell
$env:KLAXON_PLANNER_ORIGIN = 'https://offline-proof-v2.convex.cloud'
npm --offline --prefix apps/native run build:windows:planner
node --test apps/native/smoke/windows-owner-session.mjs
```

The example uses a synthetic deployment name. The smoke checks the signed-out WebView2 form, the compiled backend pin and the registered session bridge with an empty profile. It closes the window with an unsubmitted edit, launches the executable again and verifies that the second process exits and the original window reopens with the edit intact. The build places an unsigned executable under `apps/native/src-tauri/target/windows-owner-session/for-offline-proof-v2/cargo/release/`. Sign-in against the intended rollout deployment remains to be verified.

The native tray regression runs with a disposable WebView2 profile and embedded HTML fixture. Set `WEBVIEW2_USER_DATA_FOLDER` to the disposable profile. In `TAURI_CONFIG`, set `identifier` to `dev.klaxon.v2.candidate.offline-proof-v2`, `build.frontendDist` to `../../../src-tauri/examples/windows_restore/page` (relative to `apps/native/src-tauri`), and `app.windows` to `[{"label":"main","title":"Klaxon","create":true}]`. With the same build origin, run `cargo test --release --manifest-path apps/native/src-tauri/Cargo.toml --locked --offline --features windows-owner-session --test windows_tray -- --ignored --exact windows_tray_lifecycle`. The test simulates the shortcut reservation, delivers Win32 messages to its own window and checks that the planner receives Quick capture.

For the per-user installer rehearsal, keep the same origin and use the cached NSIS toolchain. The package has its own product name, executable, shortcuts and uninstall key for that deployment. The verifier uses 7-Zip on `PATH`, and the launch check requires WebView2.

```powershell
npm --offline --prefix apps/native run build:windows:planner -- --installer
python -B apps/native/smoke/windows-development-installer.py --owner-origin $env:KLAXON_PLANNER_ORIGIN
python -B apps/native/smoke/windows-installer-version.py
node apps/native/smoke/windows-owner-session.mjs --installer-payload
```

The verifier reads the generated NSIS script and compares the archived executable with the optimized build, accounting for Tauri's NSIS bundle marker. Before copying the application, the installer reads its registered version and refuses an in-place downgrade. The version test runs that decision in a temporary NSIS executable. The WebView2 smoke extracts the planner from the installer and opens it with an empty profile. The installer itself stays unopened during these checks. The local package is under `cargo/release/bundle/nsis/` in the origin's build directory.

The draft v2 validation workflow builds the **side-by-side** installer for the synthetic origin. On a fresh runner it adds `--allow-nsis-download` so the pinned Tauri CLI can provision NSIS. On public-repository runs, the [installer lifecycle check](smoke/windows-owner-install.ps1) targets a disposable Windows runner. It checks the installed executable hash, version, protocol command and shortcuts, then verifies that uninstall removes Planner and preserves the neighboring v1 fixture. This lifecycle check still needs a hosted run.

The [Planner prerelease workflow](../../.github/workflows/planner-prerelease.yml) runs the same check against the versioned Windows installer staged for upload. It checks the staged copy against the build, extracts and verifies its payload, and uses the configured release origin when checking the installed protocol and uninstall record. A failed install or uninstall stops the build before the pair is uploaded for signing.

## Android loopback Development fixture

To build the planner for a fresh x86_64 test emulator, set `KLAXON_ANDROID_FIXTURE_JAVA` to a cached JDK 17 and run the following from the repository root on Windows.

```powershell
npm --prefix apps/native run build:android:development
$apk = 'apps/native/src-tauri/target/android-development/klaxon-v2-development-x86_64-debug.apk'
node apps/native/smoke/android-profile-sign-in.mjs $apk
```

This command produces one debug APK for accounts enrolled on the local Development backend. The test sets up the emulator's loopback connection, signs in through the planner and uses Android Keystore for session recovery. A fresh launch offers **Retry saved session** if the server cannot confirm the saved account. The APK uses a disposable debug signer. Independent builds can have different certificates.

For an arm64 Development APK, the builder also needs the cached `aarch64-linux-android` Rust target. The two architectures have separate output files.

```powershell
npm --prefix apps/native run build:android:development -- --target aarch64
$apk = 'apps/native/src-tauri/target/android-development/klaxon-v2-development-aarch64-debug.apk'
python -B apps/native/smoke/check_arm64_apk.py $apk
node apps/native/smoke/android-profile-sign-in.mjs $apk --expect-abi=arm64-v8a
```

On Windows, use the same cached Convex backend and a cached JDK 17. The Android SDK under `%LOCALAPPDATA%\Android\Sdk` must include the API 36 Google Play x86_64 image, emulator, platform tools, and NDK 27.1.12297006. Gradle and Cargo dependencies and the x86_64 Rust Android target must already be present. From the repository root, set the JDK path for your installation and run the smoke test.

```powershell
$env:KLAXON_ANDROID_FIXTURE_JAVA = '<absolute path to cached JDK 17>'
node --test apps/native/smoke/android-development.mjs
```

The harness builds a debug APK in a temporary directory and installs it in a new headless emulator on port 5584. The emulator has airplane mode enabled and reaches the loopback backend through a single ADB reverse mapping. A one-use input signs in the synthetic account. The test edits a task through the shared planner and checks the saved title after a fresh process resumes through Android Keystore. It signs out, verifies the server session and protected record have been removed, and checks that a third process opens at Sign in. A separate authenticated client confirms the saved title. Teardown uninstalls the APK and removes the mapping, emulator and temporary build.

To share plain text, sign in to the Android Development planner, choose **Share** in the source app and select **Klaxon v2 Android Development**. The planner opens the text in Capture after confirming the workspace. Edit it and choose **Save capture** to add it to the workspace. If another draft is open, finish or discard that draft and share the text again. The receiver accepts up to 32,768 UTF-16 code units, ignores attachments, and expires an unclaimed share after 30 seconds.

Run `node --test apps/native/smoke/android-share-chooser.mjs` with the same emulator prerequisites to exercise the Android Sharesheet. The test discards one edit and saves another, then checks the stored text and capture count through a separate backend client. [Sharesheet test](smoke/android-share-chooser.mjs)

To copy a Development task link, open **Task details**, expand **Android task link**, and select the address. The format is `klaxon-dev://task/<workspace-public-id>/<task-public-id>`. On Android the link opens the task after the planner confirms the same signed-in workspace. If a draft blocks navigation, finish or discard it and open the link again.

### Android in-place upgrade

Use the Android Development prerequisites above. From the repository root, run the following with the other native smoke tests stopped. The baseline commit must be available locally.

```powershell
$env:KLAXON_ANDROID_BASELINE_COMMIT = '580aa2f390eca10f76e3c2040e9378423ca63c5b'
node --test apps/native/smoke/android-upgrade.mjs
```

The test signs both debug APKs with the same disposable key. It installs the baseline with version code 6001, creates a task through Inbox and uses Android PackageManager to replace the app with the working draft at version code 6002. It checks the app UID and protected session before relaunch, then verifies that the same backend session refreshed and the same task accepted an edit. Both packages use the Development identifier, version name `0.1.0` and one loopback backend schema. The production updater, signing certificate, arm64 package and released-schema migrations require separate verification.

### Android reminder schedule checks

After a Tauri Android build, run `python -B apps/native/smoke/reminder_schedule_host.py` from the repository root with a JDK 17 or newer. This runs the decoder and scheduling model using the Jackson jars in Gradle's cache. A second suite launches four JVMs against a disposable receipt file and checks that a restarted scheduler rejects an already claimed occurrence. The tests use a synthetic clock and alarm sink. The Android validation job runs the same command after building its APK.

The receipt store holds up to 1,024 occurrence digests per installation across account and workspace changes. It flushes the receipt before authorizing display. A crash after that flush can suppress one notification. Missing, damaged or full storage prevents new claims. Device integration must keep the file in app-private no-backup storage and initialize it only for a known-fresh installation history.

Inspection of the API 24+ x86_64 Development APK found the scheduler, decoder and disk receipt store in its DEX class definitions. Both host test classes were absent.

To check process death on Android, set `KLAXON_ANDROID_FIXTURE_JAVA` to the cached JDK 17 and run `node apps/native/smoke/android-receipts.mjs` separately from the other emulator tests. A separate instrumentation APK runs the packaged classes inside Klaxon's app process. It records a synthetic claim in the app's no-backup directory and kills that process. Two subsequent processes verify replay suppression and refusal to use a damaged or missing ledger. This fixture uses a synthetic alarm sink.

An Android schedule consumer must request `scheduleVersion: 2` to handle a server firing that arrives before a local alarm callback. In that version, `retain_armed` keeps the matching callback eligible for its remaining delivery window. A restarted process has no armed callback to retain. The local receipt prevents a second claim when the Android callback wins the race. [Server routing contract](../backend/README.md#native-reminder-routing-draft)

With the same prerequisites, run `node apps/native/smoke/android-alarms.mjs` separately to exercise Android's AlarmManager and NotificationManager. A synthetic assignment produced one active notification and one durable claim on API 36. After dismissal, replaying the callback produced neither a notification nor another claim. Removing permission or killing the armed process suppressed delivery. The alarm is inexact and process-bound.

Run `node --test apps/native/smoke/android-planner-reminders.mjs` to check the signed-in planner. A fresh unpaired installation stays off. The fixture provisions a protected pairing and removes its setup APK. After foreground opt-in and Android permission, the planner reads its assigned schedule from local Convex and rechecks it when the alarm fires. The test found one OS notification and verified the exact 64-byte receipt file. Disconnect cancelled a pending alarm. Withdrawing Android notification permission killed the armed process and cleared the notification. After relaunch, its old deadline passed with the receipt file unchanged. Restoring permission left scheduling off until explicit opt-in. One future assignment then posted and brought the ledger to 96 bytes. Withdrawing the owner's grant cancelled the next listener and showed re-pairing guidance. The planner’s delivery history showed one Android post after a committed acknowledgment lost its reply. The app retried the signed report and cleared its pending copy. Production pairing and background delivery remain open. [Setup and timing limits](android-development/alarms.md)

To rehearse recovery across an Android guest reboot, run `node apps/native/smoke/android-planner-reminders.mjs --guest-reboot` with the same prerequisites. This test reboots the emulator with a second alarm armed and checks the kernel boot ID. The deadline passes with the app stopped, no notification, and the original receipt intact. The signed-in planner then resumes with the same protected pairing and reminders off. Enabling reminders in the foreground delivers a future assignment once. A second opt-in leaves both claims intact without repeating the notification.

### Reminder alerts on Android

The planner's page hands the phone the same plan as on Windows (`android_alerts`), and from then on Android rings without the app. [`AlertBook.java`](android-owner-session/alerts/AlertBook.java) holds the rules, the same as the Windows book: what has rung, which notifications are up, and the answers waiting for the planner, applied locally until the server has them. [`AlertStore.java`](android-owner-session/alerts/AlertStore.java) keeps it in `no_backup/alerts/alerts.json` in the app's private storage, replaced in one step; the app allows no backup. Nothing of a reminder goes to a log.

[`Alerts.java`](android-owner-session/alerts/Alerts.java) arms one exact alarm (`setExactAndAllowWhileIdle`) for the next reminder. It reaches [`AlertReceiver`](android-owner-session/alerts/AlertReceiver.java), declared in the manifest and closed to other apps, which posts every reminder that is due and arms the alarm after. The same receiver is started after a restart, an update of the app and a clock change, since Android drops alarms then. While Android does not let the app notify, nothing is marked as rung, so it rings once that is allowed.

With the planner closed, the saved plan can go stale: a reminder answered on the computer, or its task finished, would still ring on the phone. So each planner session on Android asks the server for a read-only key (`alertKeys:issue`) and hands it over with the plan as `check`. Whenever Android wakes the receiver (a reminder's time, a restart, a clock change, or a non-waking check alarm every 15 minutes while one of the app's alerts is up and every hour otherwise), it first posts the key to the deployment's `/alerts/plan`, which answers with the plan as the page would hand it over. The book takes that plan in as it takes the page's, so alerts for reminders that no longer ring come down and reminders made elsewhere ring. The read has four seconds to connect and four to answer. Without a connection the phone rings from the book. A refused key is dropped until the next session hands over a new one. A key can only read one workspace's alert plan for one owner. It lasts 30 days, at most five are kept per owner and workspace, signing out erases it from the phone, and it stops working once the owner loses access to the workspace. The session token is never used in the background, because refreshing it outside the app could sign the app out.

**Daily briefing.** The Android planner subscribes to `alertKeys:briefing` and hands the phone only the current planner day, a publication flag and the times for 7 AM, expiry and the next morning. The phone requests these fields on routine plan reads with `X-Klaxon-Briefing: include`. Older clients still receive the original reminder plan. A separate inexact wake alarm uses `X-Klaxon-Briefing: only` from 7 AM and at roughly 15-minute intervals for up to three hours while waiting for publication. Those requests skip the reminder list. Later briefs arrive through ordinary plan checks or a foreground sync. A brief already saved overnight can alert offline.

Overlapping alarm and reminder checks share one briefing read per 15-minute interval from 7 AM, even across a process restart. Reminder checks still fetch reminders. A blocked briefing channel skips the briefing read. If a new publication or planner timezone reaches the phone during a request, the older response cannot replace that window.

If the phone misses the entire next morning offline, it keeps one daily recovery alarm based on the last known planner morning. This estimate can shift relative to local time after a timezone or daylight saving change. It only requests a fresh window. Delivery always uses the planner’s returned times, and the phone never replays missed days.

The `klaxon-planner-briefing` channel has a separate switch in device settings. The phone remembers the posted day across restarts, expires the alert at the next local midnight and passes a tap to Dot only for the matching account and workspace. It stores no briefing text and creates no reminder answers. On Windows and Linux the notice appears inside the visible planner once per day. This feature does not schedule briefing generation.

There is one notification category per level, so the owner can change each one's sound in Android's settings: `klaxon-planner-quiet` (low importance, silent), `klaxon-planner-normal` (default importance) and `klaxon-planner-urgent` (high importance: heads-up, with the default alarm sound on the alarm stream). Notifications are `VISIBILITY_PRIVATE` with a public version that says only "Reminder", so a locked screen shows the title only if the owner lets notifications show their content there; Klaxon 1's are public. There is no full-screen intent: it would need its own activity drawing the title over the lock screen, and Android 14 reserves that permission for calling and alarm apps. The inspector refuses a package that requests it.

**Snooze 10 min** and **Done** are broadcasts to the receiver, so they work with the process dead: the answer is applied in the book at once (a snooze arms the alarm for its new time) and waits there for the planner. A tap opens the planner with the answer "open", which the page turns into the reminder's route.

Android may ask for the notification permission only from the app in front: the page asks once, when a reminder or a published briefing first needs permission. After that, **Reminders** and **Settings** show what Android blocks, read each time the app comes to the front: notifications never asked or denied, a category turned off, the app restricted in the background, exact alarms withdrawn (Android 12 only; from Android 13 `USE_EXACT_ALARM` comes with the app), and, as advice only, battery optimisation.

After any Android build, `python3 -B apps/native/smoke/alert_book_host.py` runs the book's tests on the computer with the Jackson jars in Gradle's cache and a JDK 17: checks of ringing once, restarts, snoozes without the server, sign-out, strict reading, plans read while closed, briefing times, tap handling and the file. `node apps/native/smoke/android-alerts.mjs --sdk <SDK> --apk <x86_64 APK> --origin <deployment>` starts a disposable emulator with a rootable AOSP image, writes a plan into the app's storage as root (an emulator cannot sign in), and checks that the alarm is exact, that a normal and an urgent reminder are posted at their times with the process dead, that Snooze and Done on the notifications are recorded and re-arm the alarm, that a third reminder is posted after a restart without the planner being opened, and that opening the planner signed out clears the plan through the page's own command. Neither is part of a required check.

**What the phone does not do.** It never uses the stored session in the background; the read-only alert key above does that work. The session is a rotating refresh grant held by the session plugin, which serializes its use on a private queue and binds each process to the stored record's digest; a second writer rotating the grant from a background job would make the open planner report "The saved session could not be confirmed", and the server revokes a session after three refreshes whose replies were lost, which a job on a poor background connection makes likely. With no key (never handed over, refused, or no connection), reminders made, changed or answered on another device reach the phone when Klaxon is next open there.

### Android offline Capture

The Android Development planner can keep one new Capture on this device after a signed-in workspace loses its connection. Choose **Save on this device** to store the text under Android Keystore protection. After a restart, reconnect to the original account and workspace to see it. Choose **Sync pending capture** to send it, or confirm discard to free the slot. Sync retries use the original operation and capture IDs.

To repeat the pending-capture upgrade check on the disposable API 36 emulator, set `KLAXON_ANDROID_FIXTURE_JAVA` to the cached JDK 17 and run `node apps/native/smoke/android-offline-capture.mjs --upgrade` from the repository root. The fixture builds the same draft twice with one temporary debug signer and increasing version codes. It checks that the encrypted capture survives replacement and that retrying a lost sync response leaves one capture and one Activity entry.

Run `node --test apps/native/smoke/android-offline-capture.mjs` with the Android Development prerequisites above. While the planner is disconnected, the test sends a plain-text Android share to the app and verifies that Capture shows editable text. Only **Save on this device** writes the protected copy. After reconnect, the test withholds the first sync reply, restarts the app and verifies that retrying creates one capture and one Activity entry. Run `node apps/native/android-development/test/pending-capture.mjs` for the storage-only emulator checks, including interrupted writes and stale clear requests.

### Android Inbox reconnect

With the Android Development prerequisites above, run `node --test apps/native/smoke/android-reconnect.mjs` from the repository root, separately from the other emulator tests. The test interrupts the ADB reverse route and the open TCP connection while Inbox is visible. Another signed-in client edits the same synthetic task. The test checks that the disconnected Inbox keeps the last confirmed row read-only and that each editable render after reconnect shows the new title and a later confirmation time. It then saves an edit from Android and verifies the final row from the host.

### Windows-to-Android task handoff

With the Windows Development executable built and the Android fixture prerequisites above available, run `node --test apps/native/smoke/windows-to-android-development.mjs` from the repository root. Run it separately from the individual native smoke tests because they use the same ports. Windows creates a task and exits. Android opens the task from Inbox and edits it while the independent loopback backend stays online. A separate client verifies the saved title, workspace, row identity and revision across the handoff.

### Obsidian-to-Android task handoff

With the same Android prerequisites, set `KLAXON_TEST_OBSIDIAN_EXE` to the installed Windows Obsidian executable. From the repository root run `node apps/obsidian/build.mjs`, then `node --test apps/native/smoke/obsidian-to-android-development.mjs` separately from the other native smoke tests. The plugin's **Complete** action runs in a disposable vault. A certificate-pinned HTTPS bridge forwards its original `app://obsidian.md` origin to the local backend. The packaged Android planner opens the completed task. A separately authorized write-only MCP client renames it. The existing Android detail view receives that change without navigation or relaunch, and Refresh displays it in the original Obsidian note. An independent owner session verifies the task identity, status, revision and attributed Activity entry.

The full Windows-to-Android run initially used a rewritten origin. A separate installed-Windows run preserved the original origin and confirmed that the same backend task advanced from Ready at revision 1 to Done at revision 2. Hosted origin handling and the Obsidian plugin running on Android require separate checks.

## Android builds for one HTTPS backend

### Android owner-session candidate

The owner-session build uses the release profile and a deployment-specific application ID. It accepts a username and password entered in the planner. The Android Keystore protects its refresh grant. The protected store requires Android 8.0 (API 26). A higher minimum in the native Tauri configuration applies to the candidate. The build honors an explicit Android `versionCode` or derives it from the app version when omitted. The candidate inspector checks the version code and minimum SDK recorded in the unsigned APK against that configuration.

To capture text from another Android app, select the text, choose **Share**, then choose **Klaxon Planner Candidate**. With a confirmed workspace, Klaxon opens the text in Capture for editing. **Save capture** writes it to that workspace. If another draft is open, Klaxon keeps the draft and asks you to share again. A cold launch can receive text after the existing session resumes. A share received while signed out is discarded. A share received in an open workspace is discarded if you switch workspaces before Capture opens.

For warm shares and task links, Android signals the open planner after queuing a delivery. The planner then reads the pending item through the native bridge. It also checks at workspace confirmation and on return to the foreground, so a missed signal can be recovered while the item is still pending. An idle planner makes no recurring checks for either kind of intent. [Renderer regression](../web/test/android-workspace-share.test.mjs)

In **Task details**, expand **Android task link** to select and copy the address. The Android and Windows candidates for the same deployment use the same `klaxon-v2-<deployment>://task/<workspace-public-id>/<task-public-id>` format. Opening a link requires the matching workspace. An unsaved edit stays in place if a different task link arrives.

On the cached Windows builder, set `JAVA_HOME` to JDK 17. Build one unsigned candidate from the repository root with the SDK, NDK, Cargo dependencies and Gradle artifacts available locally. The following origin is used for offline package verification.

```powershell
$env:KLAXON_PLANNER_ORIGIN = 'https://offline-proof-v2.convex.cloud'
npm --prefix apps/native run build:android:planner -- --target aarch64
node apps/native/inspect-candidate-pair.mjs --android-only --origin $env:KLAXON_PLANNER_ORIGIN
```

The output is `apps/native/src-tauri/target/android-owner-session/for-offline-proof-v2/klaxon-planner-aarch64-unsigned.apk`. Use `--target x86_64` for the emulator build. For this origin the package name is `dev.klaxon.v2.ownercandidate.doffline_proof_v2`. A change of deployment origin creates a separate app installation and session store. These APKs are local build candidates. Shipping a Klaxon update requires the versioned, production-signed release artifacts described in the repository release requirements.

The default arm64 command runs Gradle’s full `:app:lintArm64Release` task. To keep its report from a standalone build, pass `--release-lint-report <new-file>` in an existing directory. For an offline package inspection with missing lint dependencies, pass `--skip-release-lint`. Shipping requires the full check.

The draft v2 validation workflow builds the arm64 owner planner on Windows using the repository's Rust toolchain and NDK 27.1.12297006. It passes `--allow-gradle-downloads` so a fresh runner can resolve Gradle and its released dependencies, including lint. That mode requires release lint. The Android-only inspection checks the unsigned APK's identity, deployment policy, native libraries and 16 KiB alignment. It can run on a builder that has only the Android artifact.

After building the x86_64 APK for the example origin, run the installed-app check with the disposable API 36 emulator. It signs a temporary copy and reads the actual Android accessibility tree.

```powershell
$env:KLAXON_ANDROID_OWNER_APK = (Resolve-Path 'apps/native/src-tauri/target/android-owner-session/for-offline-proof-v2/klaxon-planner-x86_64-unsigned.apk').Path
$env:KLAXON_ANDROID_FIXTURE_JAVA = $env:JAVA_HOME
node --test apps/native/smoke/android-owner-session.mjs
```

### Pinned Development build

To build the Android planner for one HTTPS Development backend, pass its origin at build time. For the offline launch check, use this synthetic origin. It gives the APK its own application ID and storage. The test opens it on a disconnected, disposable API 36 emulator without entering credentials.

```powershell
npm --prefix apps/native run build:android:development -- --target aarch64 --pinned-origin https://offline-proof-v2.convex.cloud
node --test apps/native/smoke/android-pinned-development.mjs
```

The APK for this example is `apps/native/src-tauri/target/android-development-pinned/doffline-proof-v2/klaxon-v2-development-aarch64-debug.apk`. The pinned build uses the device’s network status for sign-in. The experimental native reminder bridge requires loopback fixture pairing.

The offline check passed across two fresh app processes and WebView reloads. It checks the visible planner because Android can keep an outgoing WebView at the same URL. Both launches showed the offline notice and a disabled Sign in button. The guest ran arm64 code through translation on x86_64 with 4 KiB pages. Physical arm64 execution, an OS using 16 KiB pages and signing in to the intended HTTPS deployment remain open.
