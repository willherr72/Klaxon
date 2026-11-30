# Klaxon Today for Obsidian

Read tasks planned for today, for the next seven days, or in a selected project. Blocks display task titles as plain text. Blocks showing the same view share a read and show the time of their last successful refresh.

## Build and install

With the repository’s locked root dependencies installed, run these commands from the repository root using Node 24.

```sh
node --test apps/obsidian/today.test.mjs apps/obsidian/status.test.mjs apps/obsidian/selection.test.mjs
node apps/obsidian/build.mjs
```

Copy `apps/obsidian/dist/main.js` and `apps/obsidian/dist/manifest.json` into the chosen vault’s `.obsidian/plugins/klaxon-today/` directory (adjust for a custom vault configuration directory). Open **Settings → Community plugins** in that vault, reload the installed plugin list and enable **Klaxon Today**. The manifest requires Obsidian 1.12.7 or newer. The bundle uses Obsidian’s plugin API and browser APIs on desktop and mobile.

To run the desktop integration check on Windows, build the bundle above, then run these commands from the repository root with the locked test dependencies installed. Adjust the executable path for your installation. The test starts Obsidian in a disposable profile with a synthetic vault. PowerShell 7 generates a short-lived TLS certificate in memory for the loopback test backend.

```powershell
$env:KLAXON_TEST_OBSIDIAN_EXE = Join-Path $env:LOCALAPPDATA 'Programs/Obsidian/Obsidian.exe'
$env:KLAXON_BROWSER_CHANNEL = 'msedge'
node apps/obsidian/host-ui.test.mjs --integration
node --test apps/obsidian/desktop-tabs.mjs
```

For the P5-07 agent check, use the same built plugin and executable with the cached Windows Convex backend and locked backend dependencies. Run `node --test apps/backend/test/obsidian-agent.session.mjs` from the repository root with loopback ports 3374 and 3375 free.

The test seeds one synthetic task. A read-only MCP agent observes the task at revision 1. Clicking **Complete** in the disposable Windows vault sends the displayed revision through the pinned HTTPS bridge. The agent reads the same task as done at revision 2 and checks its public ID and revision against the plugin's receipt.

With the note still open, a second MCP agent with only `tasks:write` calls `update_task` to rename the task using revision 2 and a reason. Replaying that exact request returns the same revision 3 receipt. Clicking **Refresh** in Obsidian shows the new title with its **Reopen** action. The read-only agent confirms the saved title and revision, and the owner's Activity history shows one rename with the editor's label, MCP origin and reason. The owner then revokes only the plugin grant. Clicking Refresh in Today returns HTTP 401 and clears task rows, timestamps and status actions from both Today and Upcoming in the open note. The independent read-only MCP grant still reads the completed task at revision 3. The fixture supplies the plugin credential from memory, retires all three grants, signs the owner out and removes the temporary vault, profile and backend.

## Connect and read

If Klaxon rate-limits a task read, Today, Upcoming and project blocks in the connected session wait one minute before sending another read. Refreshing a block or switching windows during that minute retains the last complete results and their original refresh time. A changed or missing Keychain credential clears the cached data on refresh.

1. In Klaxon **Settings → Agent credentials**, issue an expiring credential for this device with **Read tasks** (`tasks:read`). For viewing, this is the only scope needed. Add **Write tasks** (`tasks:write`) if you want to complete, reopen, or capture tasks from Obsidian. Copy the workspace public ID shown under the issued credential’s **OAuth setup identifiers**. The plugin uses the ordinary bearer credential.
2. In Obsidian **Settings → Keychain**, create a distinct named entry for this device and workspace and save the bearer there. Plugins can read Keychain. On the tested Android emulator, vaults on one installation shared entry names and values. Connect only where those vaults and their plugins may share this access.
3. Run **Klaxon Today → Connect to a workspace** from the command palette. Enter the deployment’s exact HTTPS HTTP Actions origin, such as `https://your-deployment.convex.site`, enter the workspace public ID and select the Keychain entry. Review the origin that will receive the bearer, then choose **Connect for this session**.
4. Add an empty fenced block to a note and open Reading view. For example, this block shows tasks whose planned date matches today on this device.

````markdown
```klaxon-today
```
````

Use `klaxon-upcoming` as the fence language for tasks planned from tomorrow through the seventh day after today. The heading shows the inclusive date range on this device. Planned dates appear beside task titles.

Use `klaxon-project` for a project. In Klaxon, open **Projects**, select the project and expand **Project public ID** under its heading. Copy the ID. In Obsidian Reading view, paste it into the block and choose **Show project**. Each block can select a different project. Selection lasts while the block is mounted in the connected session. Reconnecting clears project selections, including when changing workspaces.

Choose **Refresh** for an immediate read. While a note pane is visible, the plugin refreshes its task blocks about every five minutes and when the window becomes visible again. A hidden pane waits until it appears before starting a read. Switching back to it loads missing or stale results. Visible blocks showing the same filter share a request, including across split panes.

Each view displays up to four pages of 50 tasks per refresh. A message appears if more results exist. When a refresh fails, the block marks available results for its filter as stale. A date change clears old date-based results. A missing project clears that project’s results. Revocation, expiry, a rejected workspace or a missing or changed Keychain value clears all views on the next refresh. A reload, disconnect or change of workspace also clears them.

Run **Klaxon Today → Disconnect from workspace** to end local access. To invalidate that device’s bearer at Klaxon, select the matching credential in Klaxon Settings and choose **Revoke**. The operator can separately delete its Obsidian Keychain entry. Grant approval lasts only for the running plugin session. Reloading Obsidian or the plugin requires connecting again.

## Complete or reopen a task

Connections start read-only. When connecting with a credential issued both task scopes, check **Allow Complete and Reopen this session** to enable the two actions. On a freshly loaded row choose **Complete**, or **Reopen** for a completed task. Each click submits that task’s displayed revision and a new operation ID. Klaxon records the change and the block refreshes its live results. Archived tasks and stale results have no status action.

If the task changed in another client, the block reports the conflict and fetches the current revision. Review the updated task and click again to request a new change. A workspace policy can decline an action while the task remains readable.

If the response is lost, the original change may already have reached Klaxon. Choose **Retry same change** to send its exact original request and recover the result. The plugin holds one unresolved change in session memory and pauses further status actions. Refreshing a view only reads tasks. Disconnecting or unloading the plugin discards the retry information. Check the current status in Klaxon before making another change after a disconnect.

## Capture selected text as a task

When connecting with a credential that can write tasks, check **Allow selected text capture this session**. In a Markdown editor, select the text you want to use, then run **Klaxon Today → Capture selected text as a task**. Review the vault-relative note path and edit the title to 1–512 characters. For **Vault alias**, choose a name such as `Personal` and use it consistently for this vault across devices. Click **Send to Klaxon** to create the task and link it to the note. You can map the alias to each device’s local vault the first time you open the link.

If Klaxon cannot confirm the capture, **Retry same capture** sends the original title, vault alias, note path and IDs. You can close the dialog and run the command again to return to that capture. Disconnecting or unloading the plugin discards its in-memory retry information. If you disconnected while a capture was unconfirmed, check Klaxon before submitting it again.

On Windows, build the plugin and run `node apps/obsidian/android-capture.mjs` with the cached APK and emulator described below. The fixture selects the middle paragraph of a synthetic note, edits the capture draft, checks the reconnect message, then closes the dialog and verifies the note stayed intact. A Today block shows its offline status in Reading view. After an Obsidian restart, Today requires a new connection and the editor requires a fresh capture opt-in. This fixture uses an unissued Keychain value and a closed guest-loopback HTTPS endpoint. [Android capture fixture](android-capture.mjs)

To exercise a successful mobile read and capture, build the plugin, set `KLAXON_TEST_ANDROID_OBSIDIAN=1` and run `node apps/obsidian/host-ui.test.mjs --integration`. The installed Android app uses its Keychain and the fixture vault. Its WebView sees a simulated online signal, and the test routes its task requests to the in-memory Convex HTTP handlers. After dropping the first successful capture response, the test retries from the dialog and verifies one Inbox task and one note link through a separate owner query. The grant is revoked during teardown.

## Reopen or repair a source note

In the Klaxon task, expand **External links** and map the logical vault alias to the vault name or ID used on this device. Then choose **Open in Obsidian**. Enable the Klaxon plugin in that vault so it can handle the link. The device mapping stays in this browser’s storage and is scoped to the Klaxon workspace.

The Development and owner-session planners pass the mapped vault and relative Markdown path to the registered Obsidian URI handler on Windows or the Obsidian app on Android. If the planner reports **Could not open Obsidian**, check the app installation and try **Open in Obsidian** again. Once Obsidian opens, its Klaxon plugin reports a vault mismatch or missing file. Opening a note leaves the task and its saved reference unchanged.

The plugin looks up the exact Markdown path in the target vault. If the file has moved or been renamed, Obsidian reports the missing note. In Klaxon, edit the reference, enter the new relative **Note path**, save it and open the note again. Unlinking the note preserves the task. Folder renames and file moves currently require this manual repair.

To run the installed Android host check on Windows, build the plugin, place the pinned Obsidian 1.15.1 APK at `spikes/p0/native/.run/Obsidian-1.15.1.apk` and run `node apps/obsidian/android-notes.mjs`. The runner verifies the APK hash and uses the cached API 36 Google Play x86_64 image under `%LOCALAPPDATA%\Android\Sdk` with emulator ports 5584 and 5585 free. It sends Android VIEW intents to the installed Obsidian app in a new offline emulator. It checks the visible title and body, renames the file in Obsidian, verifies the stale link shows the missing-note notice over the control note and checks that the corrected link opens the original body. It removes its emulator and synthetic vault afterward.

## Request and storage behavior

The plugin reads through `POST /api/v1/tasks/list` at the explicitly approved HTTPS origin. With session opt-in, it can submit a clicked action to `POST /api/v1/tasks/complete` or `POST /api/v1/tasks/reopen`. With separate opt-in and a click, it can submit to `POST /api/v1/obsidian/capture`. The deployment must support a browser CORS preflight for these paths with `Authorization` and `Content-Type`. The browser refuses redirects and omits cookies, referrer and HTTP caching. The list request contains the workspace public ID, the planned date window or explicitly selected project public ID, the page size and an optional cursor. A status change sends the workspace and task public IDs, original task revision, operation ID and a short reason identifying the action in Obsidian. Capture sends the approved title, the alias you entered, the displayed relative path, and workspace, task and operation IDs. The plugin obtains the title from the editor selection and keeps the rest of the note body on the device.

The approved origin, workspace and selected entry name live in memory. A fingerprint binds the selection to the value approved in the connection dialog. Each page checks the Keychain value against that fingerprint. Connection settings and cached task titles are never written to the vault. A fenced block accepts no parameters.
