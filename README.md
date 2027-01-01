# Klaxon Planner

Plan your day on Windows or Linux and pick it up on Android. Klaxon puts tasks beside your meetings, tracks project milestones across weeks, and reminds you when something needs attention.

**[Download for Windows x64](https://github.com/willherr72/Klaxon/releases/download/v2.0.29-planner.1/Klaxon_2.0.29_x64-setup.exe)** · **[Download for Android arm64](https://github.com/willherr72/Klaxon/releases/download/v2.0.29-planner.1/klaxon-2.0.29-arm64.apk)** · [2.0.29 release notes](https://github.com/willherr72/Klaxon/releases/tag/v2.0.29-planner.1) · [All releases](https://github.com/willherr72/Klaxon/releases) · [Changelog](CHANGELOG.md)

![Klaxon Board on Windows showing three days of tasks beside today's calendar, with a morning task scheduled between meetings](docs/screenshots/planner-board-windows.png)

[Linux build and setup guide](apps/native/linux/README.md) · Arch package for Omarchy, portable AppImage and optional desktop shortcuts

## Get started

1. Run the Windows installer, follow the [Linux setup guide](apps/native/linux/README.md) or open the APK on your Android phone. Android may ask for permission to install from your browser or file manager.
2. Choose **Create account** and save the recovery code somewhere private. Sign in with the same account on your devices to share your workspace.
3. Add a task under **Today**. Drag it onto the calendar on desktop, or tap **Calendar** on Android, pick a task under **To schedule**, then tap a time.

Planner stores your workspace in [Convex](https://www.convex.dev/). Sign in and sync over the internet. Your computer can be off while you use your phone. You can start without connecting a calendar, issue tracker or agent.

> **Coming from Klaxon 1?** Planner installs alongside it. GitHub marks Planner builds as prereleases so the original app can keep using the stable channel. [How to bring your data over](#moving-from-klaxon-1)

## Plan a day

| Today | Calendar | Project Timeline |
| --- | --- | --- |
| ![Today's tasks and next meeting on Android](docs/screenshots/planner-board-android.png) | ![Android schedule with two tasks waiting for a time slot](docs/screenshots/planner-calendar-android.png) | ![Android weekly list with milestones for a trail guide](docs/screenshots/planner-timeline-android.png) |

- **Quick edit** a task by right-clicking on desktop or pressing and holding it on Android. Change its status or due date without opening the full editor.
- **Plan work around meetings.** Give a task a planned day, then reserve a block of time when you need one. Moving the block leaves the deadline alone.
- **Capture an idea** in Thoughts or keep a daily note. Turn a thought into a task when you're ready to act on it.
- **Set a reminder** and choose its priority. In **Reminders**, select **Notifications on this computer** or **Notifications on this phone** to check the device settings and send a test alert. On Windows and Linux, keep Planner running in the tray for reminders. Android can ring with the app closed once the phone has synced the reminder.

## Track a project

Open **Projects** on desktop or **More → Projects** on Android. Use **List** to review tasks, **Board** on desktop to see them side by side, or **Timeline** to follow the schedule week by week.

![A trail guide project on Windows with work grouped into Fieldwork, Design and Publication, including the first proof and launch milestones](docs/screenshots/planner-timeline-windows.png)

A single due date is enough to put a task on the timeline. Select a row to set a start, link the end to the existing due date, mark a milestone or choose dependencies by task name. The chart orders workstreams and their tasks by earliest date. Undated tasks stay under **Unscheduled**. [Date ranges, milestones and dependencies](apps/README.md#review-a-project-timeline)

Use **Project options → Workstreams** to group work by type. For example, a map can belong to **Design** while its status is **In progress**. Workstreams appear only inside Projects.

## Choose what to work on next

Open **Dot → Next up** or choose **Dot’s plan** on the Board. The first card shows why Klaxon recommends it and the first unfinished step if there is one. Select a task to see its details. Expand the list to see other choices, shared waits and blocked work. A partial list means Klaxon checked only part of the workspace.

Set a task to P1 in its details to move it to the front when it’s available. If a P1 depends on another task, its available prerequisite moves up. The suggestion updates when the underlying tasks change. It never starts work or changes your calendar.

To keep a task entirely outside Dot’s planning scope, use **Settings → Dot and agents → What Dot may do on its own → Edit → Exclude individual tasks**.

## Track work in T3

1. Copy the thread link from T3. In Klaxon open the task and go to **More options → External links**. Paste the link and choose **Add link**. If you already put the link in the task’s saved notes, choose **Add T3 link from notes**.
2. Choose **Track work** on the session you want to follow. You can track one session per task. Other links stay as references.
3. Keep Klaxon Planner open in that workspace on the Windows or Linux computer running the T3 session. While connected, Klaxon checks active sessions locally about every two minutes. It syncs the first result, status changes, loss of access and recovery. An unchanged run can go hours without a new report. A session on another computer needs Klaxon running there. You can see its updates on your phone.
4. In **Dot → Work tracking** or the Board’s Dot panel, select the task to open its details or **T3** to see the session. **Needs input** means there is a request in T3. **Ready for review** means the run finished. Review the result before marking the task done.

Once a run finishes, Klaxon stops checking it individually. Every five minutes, Klaxon checks the local T3 project list for resumed work. It resumes individual checks when it sees new activity. If a follow-up starts and finishes between checks, Klaxon can recognize a new run and update the report time. It keeps the run identifier in memory on that desktop.

**Reported** is when Klaxon last synced a change. For ongoing work, **Last known** means the last report is over five minutes old. An unchanged run can still be healthy. **Unavailable** means a direct check failed. Next up skips tracked work even if a check fails. If you see **Waiting for the desktop**, check that the workspace is open on the computer hosting the session and that the T3 CLI is installed there. **Stop tracking** makes the task eligible for recommendations again, subject to the usual priorities and holds. It leaves the T3 session running. Completing or archiving a task pauses checks until you reopen it.

## Connect your tools

In **Settings → Connections**, bring in Linear issues, GitHub pull requests or Outlook meetings. Linked Linear deadlines stay read-only. You can plan work locally without changing the source issue.

Dot shows a daily briefing and proposed time blocks for your tasks. In **Settings → Dot and agents**, choose what Dot can change and what needs your approval. A connected [MCP client](docs/api/README.md#mcp-and-optional-oauth) can work with tasks, workstreams and project schedules within the permissions you grant. With **Write tasks** access, Dot can archive and restore tasks without changing their linked Linear issues. A hosted agent may send workspace content to its model provider. [What leaves your device](apps/README.md#what-leaves-your-device)

## Update Planner

Planner checks GitHub when you open the app. When you return, it checks again if the last successful check was at least four hours ago. You choose when to download and install. To check manually, open **Settings → General** on desktop or **More → Settings** on Android and select **Check for updates**.

- **2.0.23** can download this update from Settings. Automatic checks start in 2.0.24.
- **2.0.22 and earlier Planner builds** need a one-time manual update. Use the downloads above and install over the existing Planner app.

Save your edits before installing. On Arch and Omarchy from 2.0.32 onward, choose **Install and restart** and approve the system prompt. For earlier Linux versions or an AppImage, choose **Show download** and [install manually](apps/native/linux/README.md#updates). On Android, if prompted, allow installs from Klaxon Planner, return to the app and tap **Install update** again. [How Planner verifies updates](apps/native/README.md#update-planner-from-settings)

After an update, **What’s new** shows the release notes once on each device. To read them again, open **App updates** in Settings and select **What’s new**.

## Back up your workspace

Open **Settings → Backup and restore → Export workspace**. The file contains **readable JSON**, so store it privately. A restore creates a separate workspace with reminders inactive until you enable them. [Backup and restore guide](docs/backup-restore.md)

## Moving from Klaxon 1

Keep Klaxon 1 installed while you check the import. Export an encrypted `.klaxonbak` from **Settings → System → Export backup** on each old device. In Planner, open **Settings → Backup and restore → Legacy import rehearsal**. Review the import, then create a separate workspace to compare with the original.

[Step-by-step import guide](docs/v2-legacy-import.md#import-a-klaxon-1-backup-in-the-app) · [Klaxon 1 downloads](https://github.com/willherr72/Klaxon/releases/tag/v0.11.1) · [Klaxon 1 guide and source](https://github.com/willherr72/Klaxon/tree/v0.11.1#readme)

## Develop and test

Planner uses Svelte, Convex and Tauri. The shared UI lives in [apps/web](apps/web), the backend in [apps/backend](apps/backend), and the Windows, Linux and Android packages in [apps/native](apps/native). The root `src` and `src-tauri` directories contain Klaxon 1.

Use the Node.js version in [.node-version](.node-version). From the repository root, run the web and backend checks with local test data.

```sh
npm ci --prefix apps/web
npm ci --prefix apps/backend
npm --prefix apps/web run verify
npm --prefix apps/backend run verify
```

[Browser tests and local setup](apps/README.md#build-and-run) · [Native builds](apps/native/README.md) · [Agent API](docs/api/README.md) · [Report an issue](https://github.com/willherr72/Klaxon/issues) · [MIT license](LICENSE)
