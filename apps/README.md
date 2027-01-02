# Klaxon Planner guide

Sign in with the same account on Windows and Android to share your Convex workspace. You can use the planner without integrations or agent access. [Install Planner](../README.md#get-started) · [Native build and test instructions](native/README.md)

## Plan on the Board

The planner opens on the **Board**: one column per day, starting today. Each card shows its estimate, priority and any linked Linear issue or GitHub pull request; select the badge to open it in a new tab. Tick the circle to complete a task, type in **Add task** to plan one for that day, and drag a card to another day to move it. Choose **Day** to focus on a single day. Phones always show one day.

Completing a task on the Board, on Tasks or in a project shows **Completed** with **Undo** for a few seconds. Undo, or **Ctrl+Z** while the message is showing, puts the task back as it was. Only the latest completion keeps its Undo; earlier ones can be undone in **Activity**. If the task changed in the meantime, Undo leaves the newer change alone and offers **Open** instead. Completing a repeating task also adds its next occurrence, so that message has no Undo; reopen the task from its details.

On a phone the bottom bar holds **Today**, **Calendar**, **Backlog**, **PRs** and **More**. Calendar opens a week strip over the chosen day's hour grid: to give a task a time, tap it under **To schedule**, then tap the grid or type a start time; tap a time block to open its task or remove it. Backlog opens the Inbox and Waiting tasks with a button to plan each one. The Schedule card on Today still lists the day's meetings and time blocks.

Behind **More**, Tasks shows everything beyond today (Upcoming, Waiting, No date), Projects lists your projects and each one's open tasks by status, workstream or lane, Notes keeps one note per day that saves by itself, and Reminders shows what is due with **Done**, **In 1 hour**, **Tomorrow** and a custom snooze, with **History** at the foot of the page. More is a short list: search, Tasks, Projects, Notes, Reminders, Dot and Settings, with Sign out at the foot. The Inbox and Capture open from the Backlog sheet.

[Daily briefing notifications](../docs/dot-quickstart.md#publish-the-daily-briefing) open Dot directly. Android checks for publication in the background and alerts from 7 AM in the planner time zone. Windows and Linux show a notice in the open planner.

**Dot** shows today's briefing and each plan Dot wants approved, with the times it would block and anything it could not place. **Approve** or **Reject** decides in one tap. **Settings** is a short list on a phone: the theme, your Linear, GitHub and Outlook connections with their state, what Dot may do on its own, agent access, workspaces, Activity, backup and import. Tap a row to open it and **Settings** to go back; anything you were typing stays.

The panel beside the columns has five tabs. **Calendar** shows that day's Outlook meetings and time blocks. **Backlog** lists Inbox and Waiting tasks; drag one onto a day or choose **Plan for today**. **Pull requests** groups linked PRs that need attention, with **Open** going straight to GitHub. **Reminders** lists what is due, and **Dot's plan** holds Dot's proposals until you apply or dismiss them.

Mark an Inbox or Waiting task **Done** in Klaxon and it counts once on **Today**, even if you never planned it. Klaxon uses the workspace time zone and keeps the original planned day, deadline and repeat schedule.

On a computer the top bar holds Board, Projects, Calendar, Pull requests and Notes, then search (Ctrl+K), **New task** and Settings. **More** lists Inbox, Tasks, Reminders, Thoughts and Activity. Settings holds the theme, the list of keyboard shortcuts and, at the bottom, **Sign out**. Tasks, Projects, Notes and Reminders are the same pages as on a phone, in a centred column: Tasks shows everything beyond today (Upcoming, Waiting, No date), since today is the Board's first column. When Dot has plans waiting, the Board's toolbar says so and opens them in the side panel.

**Calendar** on a computer fills the window. The week strip heads the hour grid: choose **Week** for the seven days side by side or **Day** for one, and select a day in the strip to plan it. **To schedule** beside the grid lists your open tasks, those planned for that day first. Choose a task, or drag it onto the grid, and its editor opens in the same column with the time checked against your meetings and other blocks; **Save placement** saves it. With an editor open, a click on the grid sets the time. Drag a block to move it, or its lower edge to change its length. Select a block to change its title or times, lock it, remove it or open its task. Tick tasks and choose **Preview day plan** to have a plan place them, then review and apply it. The gear opens **Scheduling preferences**. On a day when the clocks change, that day is drawn with its 23 or 25 hours and names its own hours.

Open a task to see its title, four quick chips (day, estimate, priority and due date), notes and steps. Tap a chip to change it. Edits save by themselves a moment after you stop; there is no Save button, and closing the task saves first. Less used fields (status, project, repeat, a deadline with a time, who you are waiting on, links and rank) are under **More options**, which stays open or closed as you last left it.

Open a task with **Enter**, then press **Ctrl+Enter** (or **⌘+Enter** on macOS) to mark it done while Task details has focus; an unsaved edit is saved first. Text fields and links retain their usual keyboard behavior.

While a task is open, its steps and external links show changes from other clients. If another client renames the step you’re editing, your draft stays in **Step title**. When you save, choose **Review latest** to compare the saved step with your draft. Choose **Keep my edits** and **Save step** to use your title, or **Discard conflicting edits** to keep the saved title.

To repeat a task you manage, give it a **Planned date**, choose **Daily** or **Weekly** under **Repeat**, and save. Completing it creates one Ready task one or seven calendar days after that planned date, even if you complete it late. Choose **Open next occurrence** to edit it or stop the series. The original keeps its deadline, steps and reminders. You can reopen the original after it advances. The next occurrence keeps its own identity and edits.

If a calendar block has ended and its task still needs work, select the block on a computer's Calendar and choose **Schedule again**. Pick a future start, review the placement, then save. The new block has the same duration. The original block stays on its date, including when it was locked. **Activity** records the two start times.

The Windows app alerts you itself when a reminder comes due, while it is running, including from the tray. A low priority reminder shows a small card in the top right corner with one chime; it leaves after 12 seconds and stays due in **Reminders**. A normal reminder shows a card that stays until you answer it, with its sound repeated 5 times. A high or urgent reminder fills the screen, with its sound repeated 30 times. Answer with **Snooze** (5 minutes, 15 minutes, 1 hour or a custom time), **Done**, **Dismiss** or **Open**, which shows the reminder in the planner. On the keyboard, Space snoozes 5 minutes and Enter or Esc dismisses. An answer given while offline is sent when the planner reconnects. Several reminders due at once show one after another, most urgent first. A reminder that was already overdue when the app started alerts once.

The Android app notifies you when a reminder comes due, also when Klaxon is closed and after the phone restarts. Low and no priority arrive silently in the notification shade, normal with the notification sound, and high or urgent appear over what you are doing with the phone's alarm sound. **Snooze 10 min** and **Done** on the notification work without opening Klaxon and reach your other devices the next time Klaxon is open on the phone; tapping the notification opens the reminder. The phone learns of reminders while Klaxon is open: one you make or change on another device rings on the phone only after Klaxon has next been opened there, and one you answer elsewhere can still ring on the phone until then. Force-stopping Klaxon in Android's settings stops its reminders until you open it again.

The first time there is a reminder to ring for, Android asks whether Klaxon may send notifications. If Android blocks alerts (notifications denied, a reminder category turned off, Klaxon restricted in the background, or exact alarms withdrawn), **Reminders** says so with a button that asks Android or opens the right settings screen, and **Settings → Reminder alerts** lists the same with advice about battery saving. On a locked screen Android shows a reminder's text only if you let notifications show their content there.

On Windows and Android, open **Reminders → Notifications on this computer** or **Notifications on this phone** to check the device’s alert status, turn alerts on or off, or send a **Test alert**. These are the same controls you find in Settings. In a browser, this page manages Web Push.

On Windows you can also choose a sound or silence and enable **Start Klaxon when I sign in to Windows**. That switch starts off. Until you enable it, open Klaxon after signing in for alerts to work. Quitting Klaxon from the tray also stops alerts.

If your browser blocks notifications, open **Reminders** to see what is due. A reminder past its due or snooze time is marked **Overdue**. Choose **Done**, **In 1 hour** or **Tomorrow** on it, or select it for more. For another time, choose the clock on a phone or **Custom…** on a computer, then enter a number of minutes (up to a week) or a date and time; the time is read in the planner's time zone. **History**, at the foot of the page, lists each time a reminder was due, latest first, and what became of it: Done, Dismissed, Snoozed, Cancelled or not answered. Select a line to open its reminder, and **Reminders** to go back. If the planner loses its connection, it shows the last confirmed page and enables actions again after checking for changes.

Open **Search and commands** with **Ctrl+K** or **⌘+K**. You can find a task by words in its title or description, or by an exact linked issue ID. For a connected Linear issue, enter the identifier shown in Task details, such as `MAINT-42`. Searching day-note text shows an excerpt you can use to choose the right date.

To turn a saved thought into an Inbox task, choose **Promote to task** on the capture and review its title. The task keeps the capture text and tags. To reopen it later, use **Search captures** in Inbox, search for a word in the original capture, and select **Open promoted task**.

If the signed-in Windows or Android Development planner loses its connection, open **Capture**, enter your text, and choose **Save on this device**. Each installation protects one pending capture across app restarts. Once connected, open **Capture** or **Inbox** in the same account and workspace and choose **Sync pending capture**. If the save confirmation is interrupted, use the same button to retry. Choose **Discard pending capture** to remove the local copy. A capture that already reached the workspace stays there.

To move a task earlier in **Inbox** or **Waiting**, open its details, open **More options** and lower its **Rank**. The order applies across pages within the selected status.

In **Projects**, choose **Work** or **Personal** to show only that area; a new project starts in the area being shown. Projects in an area of your own, or in none, are listed under **Other**: choose **Other** when you create a project, or in **Project options**, to type the area. **Show archived** lists archived projects, which open read-only until you choose **Restore project**. The **Board** brings tasks from every area together.

Open a project to see tasks grouped by **Inbox**, **Ready**, **In progress** and **Waiting**. Change a task’s status from its three dots or tick it off. **Show finished tasks** reveals **Done** and **Archived**. On a computer, **Board** lays the groups side by side.

**Project options** (the three dots at the top) lets you rename or archive the project, change its area, add a custom lane or copy the project ID. If you have custom lanes, choose **Group by → Custom lanes** to see them and move tasks between them. Adding a lane opens that view. Planner remembers the grouping and last view (List, Board or Timeline) for each project on this device. Switching views keeps task statuses and lane assignments intact. If a change cannot be confirmed, the page keeps it and offers **Try again**, which sends the same change once more.

In **Project options → Workstreams**, add the types of work you track in that project. Inside the project, choose one in **Quick edit** or **Task details → More options → Workstream**. The workstream picker only appears in Projects. Choose **Unassigned** to clear it. Moving a task to another project clears its old assignment. Workstreams leave the task’s dates, status and custom lane alone.

Choose **Group by → Workstream** for List or Board. Timeline groups tasks by workstream automatically, falling back to the assigned lane or **Unassigned**. You can add up to 64 names per project. Remove an unused name with its × button. Reassign or clear any tasks using it first, including finished and archived ones.

In **More → Tasks → Upcoming**, use the arrows to move a week at a time and **Show more** to see the rest of a full week. Opening a task and closing its details returns you to the page you were reading. Choose **No date** to review Ready and In progress tasks that have no planned day; **Today** on one plans it for today.

Dot can list projects, edit their workstream names and update a task’s workstream, milestones, date range and dependencies through MCP. It needs task read and write access and follows your autonomy settings. Grouping and layout are preferences on this device.

## Review a project timeline

Open **Projects**, choose a project, then select **Timeline**. On desktop, scroll across weeks, use the arrows to move one week, pick a date from the calendar, or select **Today**. On a phone, dated events are listed by week. Open a row or milestone to see task details. **Show finished tasks** includes done and archived work.

**One due date is enough.** Set it once in Quick edit or open a task and choose **Due date**. The timeline follows changes to the same deadline. If Linear already supplies the deadline, there is no need to enter a local copy. Use **Planned date** only to set aside a day to work on the task.

A planned day, a local deadline and a linked Linear deadline are separate events. Linear dates come from the last authorized sync and are read-only. Date-only values stay on their recorded days. Timed deadlines use their saved time zone, falling back to the workspace zone. **Unscheduled** holds work with no dates.

The desktop chart orders workstreams by their earliest scheduled date and tasks within each group from earliest to latest. Matching dates keep the project’s existing order. List and Board keep their own order.

Open a task from Projects to edit **Timeline** under Notes. Changes save automatically.

- Choose **Start** and **End** to draw a bar. A single date shows a point.
- Choose **Use due date as end** to follow the current Planner deadline. Moving or clearing the deadline updates the bar. Unlinking the end leaves the deadline in place.
- Turn on **Milestone** to highlight the task at the top of the timeline. It uses the local deadline first, then the scheduled end or a linked Linear deadline.
- Under **Depends on**, choose **Add task** and search this project by title. The chart lists the predecessor by name on the task row. Removing a link leaves both tasks intact.

Planner still reads older schedules stored in tags. They stay out of the tag picker. Editing the schedule moves it into dedicated task fields and preserves ordinary tags.

## Keep a day note

Open **Notes** for today's note in your planner time zone, and choose another day from the week strip or the calendar button. The note saves by itself a moment after you stop typing. Search and commands also finds note text. Select the date in its results to read the full note, including notes imported from v1.

If a second planner saves while you’re editing, review its saved text alongside your draft. **Discard draft** loads the saved version. **Keep my draft** lets you review your own text and save it against the newer revision. Clearing all text and saving retains the dated note. Workspace exports include the saved body.

## What leaves your device

| When you use | Data and destination |
| --- | --- |
| The shared planner | Signing in authenticates you to the configured Convex deployment. Saving a task, capture, plan, note or reminder sends its contents to that workspace. Supported views can keep their last confirmed data on screen during a connection loss. Saving changes requires a connection. |
| Work integrations | Selected Linear issue details, Outlook calendar availability and approved GitHub PR metadata can enter the workspace. With a busy-only calendar grant, the planner shows **Busy** for a private meeting. Imported issue titles can become task titles and reach exports or authorized agents. Confirm employer approval for the fields and destinations before connecting a work account. Live tenant sign-in and acceptance are still pending. [Connection controls](../docs/v2-operations.md) |
| Daily briefing alerts | The planner and the phone’s existing read-only alert key can check whether a published briefing exists for today. The response contains the day, delivery times and a readiness flag. Neither the notification nor the readiness check contains the briefing text. The phone remembers the last day it notified locally. |
| [Automatic assignment](../README.md#assign-work-automatically) | The selected project, thread binding and guidance are saved locally for that workspace and owner. Find local Captains reads titles and links on this device. Preview checks the local thread and queries the workspace with the selected project and thread URL. Enabling sends the project name, task ID, title, priority, description, open step text and guidance through T3 to the configured provider. The workspace stores the session link, a receipt and a digest of the run ID while tracking. Captain assignments use a worker and a reviewer. The desktop checks T3’s local role, delegation metadata and structured result in read-only mode. Child IDs and results stay local to T3 and its provider. Avoid secrets in task text or guidance. |
| [Captain questions](../README.md#answer-a-captain-from-your-phone) | Optional for new automatic Captain assignments. Klaxon syncs the current marked question, choices, opaque question ID and reply state to the workspace. The owner and apps with both planning read and Captain reply access can see and answer it. The desktop uses a temporary local T3 session to return one choice. Session credentials and the raw T3 request ID stay on the desktop. |
| [T3 work tracking](../README.md#track-work-in-t3) | Adding a session link saves its address and optional label in the workspace. Tracking requests zero messages. The desktop reads the local T3 project list to detect resumed work. Project IDs, run IDs and list contents stay on the device. Ordinary tracking syncs run state, availability and timing changes. The owner and authorized planning readers can see the status. The planning API omits session URLs. Task notes, including links pasted there, are still shared under the usual task permissions. |
| Agents and Obsidian | A connected client can read the data allowed by its workspace credential. A hosted agent can send that data to its model provider. The Obsidian selection command sends the reviewed task title, vault alias and note path when you choose **Send to Klaxon**. You can revoke the credential in planner Settings. [Agent access](../docs/api/README.md) · [Obsidian setup](obsidian/README.md) |
| Web Push | Enable workspace delivery and enroll each browser in **Reminders → Delivery settings**. The backend stores the subscription encrypted. The browser’s push service carries an encrypted message with occurrence identifiers and a due time. The visible title is **Klaxon reminder**. [Delivery setup and receipt meanings](../docs/v2-operations.md#web-push-delivery) |
| Workspace backup | **Settings → Backup and restore → Export workspace** downloads readable JSON. Anyone with the file can read its planning data. Restore creates a separate workspace with dormant reminders. Accounts, sessions and provider credentials stay outside the archive. [Backup contents and restore](../docs/backup-restore.md) |

To connect Linear or GitHub, open **Settings → Connections**, choose **Connect Linear** or **Connect GitHub**, and paste a personal API key or access token. Klaxon finds your account and its teams or repositories. For Outlook, choose **Connect another way** and sign in with Microsoft. An agent or MCP credential can last from one hour to six months. [Connecting providers](../docs/v2-operations.md#provider-connections-in-the-local-draft)

Disconnecting a provider stops further imports. Purging is a separate action for cached provider data. Local task edits, manual links and copies already exported can remain.

**Klaxon Planner** installs alongside Klaxon 1 on Windows and Android. Keep using v1 while comparing the imported tasks, reminders and notes in Planner. Retain each device's encrypted `.klaxonbak` and leave Planner reminder delivery off during the comparison. [Migration and rollback](../docs/migration.md#owner-approved-cutover-and-rollback)

To bring your Klaxon 1 data into Planner, export a backup in Klaxon 1 (**Settings → System → Export backup**). In Planner on Windows or Android, open **Settings → Backup and restore → Legacy import rehearsal**, choose the `.klaxonbak` and enter its passphrase. Add the backup from each device that ran Klaxon 1. **Review rehearsal** opens the backups on the device, and **Create rehearsal** imports their tasks, reminders, thoughts and day notes into a separate workspace that you can compare before you move to it. The backup file and its passphrase stay on the device. [Import a Klaxon 1 backup](../docs/v2-legacy-import.md#import-a-klaxon-1-backup-in-the-app)

## Build and run

Run the following from the repository root with the Node version in `.node-version`. The default frontend build works offline. Its package, lockfile, and generated output live under `apps/web/`.

```sh
npm ci --prefix apps/web
npm --prefix apps/web run verify
cd apps/web
npx --no-install playwright-core install --only-shell chromium
cd ../..
npm --prefix apps/web run test:browser
node apps/native/asset-manifest.mjs record
```

The browser check opens and reloads the built frontend from a nested static mount. The manifest records the path and SHA-256 of each file in that same build. Transfer `apps/web/dist/` and `apps/web/asset-manifest.json` together between jobs. If they expire, rerun the web job and its consumers together.

### Standalone browser planner

Set `KLAXON_PUBLIC_PLANNER_ORIGIN` to the public HTTPS API origin of the intended Convex deployment and run `npm --prefix apps/web run build:planner`. The output is `apps/web/dist-planner/`. Its sign-in form and planner connect to the deployment chosen at build time. Rebuild to change deployments.

Serve these files over HTTPS on an origin or path outside any existing Development service worker's scope. The static build has no install prompt or Web Push worker. An enrolled account can sign in, open Inbox and work with the shared planner. Browser sign-in lasts until the page is reloaded. Run `npm --prefix apps/web run test:browser-planner` for the synthetic sign-in and Inbox check.

### Installable browser planner

Set the same `KLAXON_PUBLIC_PLANNER_ORIGIN` and run `npm --prefix apps/web run build:planner:pwa`. For example, a pin of `https://offline-proof-v2.convex.cloud` produces `apps/web/dist-planner-pwa/offline-proof-v2/`. Publish that folder under its original name on a dedicated HTTPS origin and open the URL ending in `/offline-proof-v2/`. Keep that origin assigned to the same backend for the lifetime of the installation. To move to another backend, revoke the old browser enrollment in its original planner and publish the new build on a fresh origin.

Use the browser's install action where supported. The worker caches the sign-in shell and static assets. On an offline cold start the shell opens with sign-in disabled. Task access after a reload requires signing in online. Reminder enrollment is a separate action in Reminders and requires an enabled delivery backend and browser permission. [Delivery setup](../docs/v2-operations.md#web-push-delivery)

Tapping a new reminder notification opens the current reminder in its workspace. Klaxon uses a matching signed-in tab when available and protects unsaved edits there. A new tab asks you to sign in. If the reminder has been deleted, the detail offers a way back to the list. Notifications created by earlier workers open the workspace's Reminders list.

### Native builds

The standalone planner candidates use a single HTTPS backend selected with `KLAXON_PLANNER_ORIGIN`. Run `build:windows:planner` or `build:android:planner` in `apps/native`. Both accept credentials entered by the owner. Windows protects the saved grant with DPAPI and Android uses its Keystore. [Windows candidate](native/README.md#windows-planner-with-an-owner-session) · [Android candidate](native/README.md#android-owner-session-candidate)

For the signed-in Development planner, use `build:windows:development` or `build:android:development` in `apps/native`. The build can target a local test backend or one HTTPS Development origin selected at build time. Android supports x86_64 and arm64 debug APKs. [Windows planner builds](native/README.md#windows-loopback-development-fixture) · [Android planner builds](native/README.md#android-loopback-development-fixture)

To build the offline foundation shell, install the repository Rust toolchain and the platform SDK, then choose the build for the target. The Android shell requires the x86_64 Rust target and the SDK/NDK from the [Android build setup](../.github/actions/android-build-setup/action.yml).

```sh
npm ci --prefix apps/native
npm --prefix apps/native run build:windows
# For the Android emulator
npm --prefix apps/native run build:android
```

Both commands verify the recorded web assets before invoking Tauri. The shell uses application identifier `dev.klaxon.v2`. The [v2 workflow](../.github/workflows/v2-validation.yml) runs the Windows WebView2 and Android WebView smoke checks against their respective debug artifacts.

### Development configuration

For a Development build, set `KLAXON_PUBLIC_DEV_ORIGIN` to the existing Development deployment’s public API origin in the form `https://<deployment-name>.convex.cloud`, then run `npm --prefix apps/web run build:development`. The origin is embedded in the frontend and must be public. Keep deployment keys and provider secrets on the backend. Serve `apps/web/dist/` from an HTTPS static host and open that host in the browser to sign in. The PWA can reopen its cached sign-in screen offline. [Free-tier deployment gate](../docs/deployment.md)

On Windows with the pinned local Convex backend and both app packages installed, run `npm --prefix apps/web run test:planner:local` for the two-browser workflow. Its disposable backend uses loopback ports 3240 and 3241 so the native fixtures can run independently. The test covers capture and draft recovery, task promotion, reconnect, revision-safe undo, and weekly reminder dismissal and completion. [Backend setup](backend/README.md) · [Delivery settings](../docs/v2-operations.md#web-push-delivery)
