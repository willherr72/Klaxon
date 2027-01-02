# Changelog

All notable changes to Klaxon are documented in this file.

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versioning: [SemVer](https://semver.org/spec/v2.0.0.html).

## [2.0.39] — 2027-01-02

### Klaxon Planner

- **Answer Captain questions in Dot.** Enable questions when previewing a Captain route on Windows or Linux. Choose an answer in Next up on your phone or give a trusted Dot connection permission to relay your choice. Approvals and open-ended questions stay in T3.
- **Check the assignment before sending it.** Klaxon rechecks the task, open steps and permissions just before handing work to T3. If the task changed or you took over, the desktop holds the send.
- **Catch up on Android briefings.** After a long offline stretch, the phone checks again for today’s briefing. Overlapping reminder and briefing checks share a read, even after a restart.
- **Keep Dot and Relay in sync.** An opted-in Dot connection can propose work, follow it and record your answers. With Relay 0.3.2, a late receipt for an earlier question leaves your current answer intact.

## [2.0.38] — 2027-01-01

### Klaxon Planner

- **Assign work to a T3 Captain.** On Windows or Linux, open Dot → Automatic assignment and choose Find local Captains. Preview the exact instructions before enabling the queue. Ordinary T3 threads still work.
- **Wait for independent review.** A Captain sends each task to a worker and a separate reviewer. Klaxon waits for their work and the Captain’s final report before starting the next task. Open the linked Captain to answer questions and review the result.

## [2.0.37] — 2027-01-01

### Klaxon Planner

- **Read your morning briefing.** Tap the Android notification to open today’s briefing in Dot. It arrives once the briefing is published, starting at 7 AM in your planner’s time zone. Turn it off separately in Notifications on this phone. Windows and Linux show a notice in the open planner.
- **Give Dot the workflow.** Klaxon’s connected tools now explain how to queue authorized tasks, check the result in Next up and publish a briefing without a second reminder.
- **Assign work automatically.** In Dot on Windows or Linux, preview a project and a dedicated local T3 thread. Enable assignment on that computer to send Ready tasks tagged t3 with a description and open steps. Keep Klaxon and T3 running.
- **Review work as it finishes.** Next up gives P1s the next available turn. Klaxon keeps each result in Work tracking and leaves the task open. Pause anytime to handle work yourself. A failed run, a request for input or an uncertain handoff holds the queue.

## [2.0.36] — 2026-12-31

### Klaxon Planner

- **Track T3 work.** Open a task’s More options → External links, add a T3 session and choose Track work. Klaxon can also find a session link in saved task notes. Keep Klaxon and T3 running together on the Windows or Linux computer hosting the session.
- **Keep background checks local.** Klaxon syncs the initial result and changes in status or availability. Completed sessions share a local check for resumed work. Status updates leave the Next up ranking alone.
- **Review results in Dot.** The Dot page and Board’s Dot panel show which tasks are running, need input or have results ready for review. Older checks show the last known status. Next up skips tracked tasks until you stop tracking. A finished session leaves your notes and task status unchanged.

## [2.0.35] — 2026-12-31

### Klaxon Planner

- **Next up.** Open Dot or the Board’s Dot panel to see a suggested task, the first unfinished step and why it comes first. Expand the queue to see other choices and what’s on hold. When a P1 depends on other work, Klaxon can recommend an available prerequisite.
- **Ask Dot about the queue.** Connected agents with planning read access can use `get_next_up` to explain the same recommendations. Reading them leaves tasks, plans and priorities unchanged.

## [2.0.34] — 2026-12-21

### Klaxon Planner

- **Linux task dates.** The Planned and Due calendars now close as soon as you choose a day, so your next click works. Browsing months leaves the task unchanged.

## [2.0.33] — 2026-12-21

### Klaxon Planner

- **Interactive Linux reminders.** Snooze, open or finish a reminder from the same cards as on Windows. Low priority cards fade away, normal cards stay until answered, and high priority reminders fill the screen.
- **Choose a sound.** In Reminders, open Notifications on this computer to pick a tone, mute alerts or try each priority.

## [2.0.32] — 2026-12-19

### Klaxon Planner

- **Install updates on Arch and Omarchy.** After downloading a future update, choose **Install and restart** and approve the system prompt. Planner reopens when pacman finishes. You can still choose **Show download** for manual installation.
- **Desktop More menu.** The menu now lists its links vertically even when the navigation fits on one line.

## [2.0.31] — 2026-12-19

### Klaxon Planner

- **One title bar on Linux.** Drag the Planner header to move the window or double-click it to maximize and restore. Minimize, maximize and close now sit alongside the navigation. Closing still leaves Planner running in the tray.

## [2.0.30] — 2026-12-17

### Klaxon Planner

- **Planner on Linux.** Install the x86-64 Arch package on Omarchy or use the AppImage. Sign in with your existing account to see the same workspace as on Windows and Android.
- **Capture and reminders on the desktop.** Open Quick capture from the tray or a keyboard shortcut. Keep Planner running in the background for reminders, and optionally start it at login.
- **Verified Linux downloads.** Check for updates in Settings. Planner verifies your download and opens its folder so you can install it with your package manager or replace your AppImage.

## [2.0.29] — 2026-12-16

### Klaxon Planner

- **Less empty space on Timeline.** Scroll back one week before the first scheduled week. If work starts in the future, Timeline keeps last week and today in view.
- **Dot can archive and restore tasks.** Agents with Write tasks access can clear a card from Backlog without marking it Done. Restoring brings back its previous status. You can undo either change in Activity.
- **Linked Linear issues stay as they are.** Archiving, restoring or undoing either action in Klaxon leaves the Linear workflow state alone.
- **Reminders return after restore.** If you undo a restore and later bring the task back again, its reminders come back with it.
- **Unfinished tasks carry forward once.** On the Day Board, unfinished work from past days appears in Today. Completed work stays on its original day.

## [2.0.28] — 2026-12-15

### Klaxon Planner

- **What’s new.** After an update, Windows and Android show the release notes once when you open Planner normally.
- **Read them again.** Open **Settings → App updates → What’s new** to see the notes for your installed version.

## [2.0.27] — 2026-12-15

### Klaxon Planner

- **Windows title bar.** Navigation and window controls stay on one line when you dock or undock a laptop and the display scale changes.
- **Backlog completions count today.** Finish an Inbox or Waiting task and it appears once in Done on the day you finished it, using your workspace time zone. Its original plan, deadline and repeat schedule stay intact.
- **Lighter calendar sync.** Google and Outlook calendar feeds still refresh every 15 minutes. When a meeting changes, Planner checks only the affected groups of events after the first sync with the new format.
- **Fewer background reminder checks.** The phone checks the due count for More only while that menu is visible. Reminder alerts keep their own schedule.
- **Fewer background reads.** Closing Backlog on your phone stops loading its task lists. Navigation badges pause when you hide Planner and refresh when you return. The PRs tab still opens the full list.

## [2.0.26] — 2026-12-14

### Klaxon Planner

- **Projects remembers your view.** Each project opens in the last view you used on that device. From Timeline, choose **Project options → Add task to this project** to add unscheduled work without losing your week.
- **See everything waiting for your decision.** More, Board, Settings and Dot count both day plans and deadline proposals. Review moved blocks, carry dates and expiry before confirming a plan. Expired suggestions drop out of the count when you return.
- **Check what Dot can do.** Settings shows connection status, permissions, last use and an Activity link. Set recurring runs in Dot. Planning hours control when automatic changes are allowed. Dot can now check which Board tasks are in scope before proposing a plan.
- **Keep your planned day.** Moving a task to Inbox changes only its status. On the phone Board, choose **Send to backlog** to clear a one-time task’s planned day too.
- **Keep deadlines clear when traveling.** Timed deadlines use their saved time zone, with the device time shown in the editor when it differs. Today and Tomorrow follow your workspace. Projects labels planned days separately from deadlines.
- **Go straight to the right page.** More → Dot opens your briefing and suggestions. Planning settings opens Dot and agents. In search, Today takes you to Board and Tasks opens the task views.

## [2.0.25] — 2026-12-14

### Klaxon Planner

- **Edit a schedule inside Projects.** Open a task and use Timeline below Notes. Set a start and end, mark a milestone, or search for a dependency by task name. Choose **Use due date as end** to keep the bar in sync with your deadline without entering it twice.
- **Read the Gantt chart in date order.** The earliest workstream comes first, with tasks listed from earliest to latest inside each group. Undated tasks stay under **Unscheduled**.
- **Cleaner tags.** Schedule dates, workstreams and dependency IDs stay out of the tag picker. Existing schedules still work, including changes made through Dot and MCP. Linear deadlines remain read-only.

## [2.0.24] — 2026-12-14

### Klaxon Planner

- **Automatic update checks.** On 2.0.23, choose **Check for updates** in Settings to get this release. From 2.0.24 onward, Planner checks automatically when you open or return to the Windows or Android app. You choose when to download and install each update.
- **Projects use Planner statuses.** List and Board now group tasks by Inbox, Ready, In progress and Waiting. The list hides empty groups. Choose **Group by → Custom lanes** to use your existing lanes and assignments.
- **Project Timeline.** Review milestones, planned days and deadlines by week, then open a task for details. Linear dates stay read-only. On phones, Timeline shows a compact weekly list.
- **Projects in the desktop top bar.** Open Projects directly beside Board. Upcoming, Waiting and No date are under **More → Tasks**.
- **Project workstreams.** Define types of work in Project options, then assign tasks from Quick edit or task details inside Projects. Group List and Board by workstream and see those groups automatically in Timeline.
- **Dot and MCP.** Agents with task access can list projects, manage workstreams and edit individual milestones, date ranges and dependencies. Existing approval rules and deadline permissions still apply.
- **Reminder notifications.** Reminders now shows this device’s alert settings and a test alert on Windows and Android. Android also explains permission and timing restrictions.
- **Mobile Calendar.** The schedule stays within the screen when you swipe. You can still scroll through tasks in the To schedule tray.

## [2.0.23] — 2026-12-14

### Klaxon Planner

- **Update from Settings.** Open **Settings → General** on Windows or **More → Settings** on Android and select **Check for updates**. Planner shows the new version and download size, verifies the installer, and waits for you to choose when to install. Save any unfinished edits first.
- **Install 2.0.23 manually once.** Download the installer for your device from this release and install it over your existing Planner app. You can skip 2.0.22. For future updates, choose **Install and restart** on Windows or **Install update** on Android. Android may ask you to allow installs from Klaxon Planner. Return to the app and tap **Install update** again to continue.

## [2.0.22] — 2026-12-14

### Klaxon Planner

- **Quick edit for tasks.** Right-click a task, press Shift+F10, or use the three dots. On a phone, hold a task to open the same controls. Change status or set a due date and time without opening task details. The planned day stays the same. You can undo the last change unless completing a repeating task created the next occurrence.
- **Settings is organized into sections.** Open Connections to manage each provider, pause or disconnect it, or find access and sync history under Advanced. GitHub’s “Find my pull requests” switch controls whether opening Pull requests adds your open PRs to Inbox. Dot and agents brings permissions, plan reviews and agent access together.
- **Linear teams appear by name** after Klaxon checks your API key. Existing connections show team IDs until the key is checked again.
- **Faster reconnect on return.** Klaxon retries a dropped connection as soon as the app comes back into view. If it is still disconnected four seconds later, it opens a new connection on the same sign-in. The app waits three seconds before showing “Reconnecting” and reserves “Offline” for when the device reports no network.

## [2.0.21] — 2026-12-11

### Klaxon Planner

- **Dot can read your day notes and add its own section.** Dot can list, search and read the notes on the Notes page for any date. With `write_note_section` it writes one section under its own heading, such as **## Work rundown**: running it again replaces that section instead of adding a second copy, and every other line of the note stays as you wrote it. If you change the note after Dot read it, Dot's write is refused and your text is kept. These tools come with the inbox capture permissions Dot already has, so Dot needs no new approval.
- **You can drop a task anywhere in a day's column on the Board.** When a day had more tasks than fit on screen, every column stopped at the bottom of the window: its outline ended partway down the list, and a card dropped below that line, or into the empty space under a short day, did nothing. Each column now reaches the bottom of the longest day, so a card dropped anywhere in it moves to that day.
- **Gemini can connect to Klaxon the way ChatGPT does.** Adding Klaxon as a custom app in Gemini failed with "The Google redirect URL was rejected by the server": Gemini sends six Google return addresses when it registers, and Klaxon refused the whole request. Klaxon now keeps only the addresses its owner allowed, accepts the way Gemini identifies itself when it signs in, and offers every permission for you to choose from when Gemini asks for none in particular. It also accepts Gemini's long sign-in state and hands the answer back in a way Chrome lets through Google's relay. Gemini shows up under Agent credentials as its own connection.
- **Linear and Klaxon keep task status in step.** Turn on **Status sync** for a Linear connection in Settings and paste a Linear personal API key with read and write access. After that, moving an imported task to Ready, In progress, Waiting or Done moves its Linear issue to Todo, In Progress, Blocked or Done. This works from the app, Dot or Gemini. Moving the issue in Linear moves the task the same way, and In Review counts as In progress. An issue that is already in a state with the same meaning is left alone, so In Review stays In Review while the task is In progress. Inbox and archived tasks never change Linear. If Linear refuses a change, for example because the key can only read, Settings and Activity say so. Status sync is off until you turn it on, and new Linear connections still only read.
- **Pull requests are checked when you look at them, not every hour.** GitHub repositories no longer have an automatic refresh schedule. Opening Pull requests, coming back to it or pressing Refresh checks every tracked pull request in each selected repository with one request per repository, and looks for new pull requests you opened. Only pull requests that actually changed are saved, so the page no longer reloads for nothing. A task's GitHub link shows when its repository was last checked. The **Automatic refresh** choice for GitHub repositories is gone from Settings, and any schedule already set stops on its next run.
- **Calendar feeds skip the work when nothing changed.** A Google or Outlook calendar link is still read every 15 minutes, but when the calendar is the same as last time Klaxon no longer compares it against every saved event.

## [2.0.20] — 2026-12-09

### Klaxon Planner

- **Finishing a task stops its reminders.** Marking a task done, or archiving it, now completes the reminders attached to it, so they stop ringing and their alerts come down on every device that is running Klaxon. Reopening the task, restoring it or undoing the change in Activity brings the same reminders back, unless you changed one in the meantime. On a repeating task, a repeating reminder moves to the next instance instead.
- **The phone stays in step with the server while Klaxon is closed.** Before a reminder rings, and from time to time while one of its alerts is up, the Android app now checks the server for what still rings. A reminder you finished on the computer while Klaxon was closed on the phone no longer rings there, its alert comes down within about 15 minutes, and a reminder you added on the computer rings on the phone. To do this, the phone keeps a key that can only read upcoming reminders. It is replaced each time you open Klaxon, and it is erased when you sign out. Without a connection, the phone rings as before.
- **You can check off tasks while another task is open.** Opening a task disabled every page behind it, so the Board's check-off circles did nothing until you closed the task. Pages now stay usable beside an open task.
- **Clicking empty space beside an open task closes it**, the same as Escape or the back arrow. Unsaved changes still save first, or ask, as before. Clicks on buttons, cards and calendar items, and drags, leave it open.
- **Dot can read a reminder and mark it done.** `get_reminder` shows a reminder's description, where its notes and to-dos live, so Dot can move them into a task before finishing the reminder. `complete_reminder` marks it done the way **Done** does in the app: a one-time reminder is completed, and a repeating one moves to its next time and keeps repeating. Neither deletes the reminder or completes a linked task. Both come with the reminder permission Dot already has, so Dot needs no new approval.

## [2.0.19] — 2026-12-08

### Klaxon Planner

- **Tags say what a task is for.** Give a task short tags such as **code** or **hw** from the new **Tags** chip in its details: switch on tags you already have or type a new one. Each tag has a color and shows on the task's card. The Board has a row of tags at the top; pick one to see only its tasks, including in the Backlog, and **All** to see everything again. Add, rename, recolor or delete tags in **Settings › Tags**; a rename or delete changes every task that has the tag. Dot can read your tags with the new `list_tags` tool and tag tasks itself; a new name it uses joins your list.

## [2.0.18] — 2026-12-07

### Klaxon Planner

- **Dot can change deadlines, two ways.**
  - **Changes Dot suggests on its own** appear on the Dot page under **Deadline changes**, with each task's deadline before and after and why Dot suggests it. Only placeholders from the Klaxon 1 import start ticked, and a task that changed since Dot looked is skipped. **Apply selected** changes exactly what you ticked.
  - **Exact changes you ask Dot for** apply straight away, once you grant **Change deadlines directly** when connecting Dot. It is off unless you tick it. Klaxon cannot tell whether you asked for a change, so with it ticked, Dot can change any deadline it can reach; Dot is instructed to send its own ideas to you for approval instead.
  - Either way, only deadlines change. Planned dates, calendar events and Linear stay as they are, and every change can be undone in Activity.
- **"Offline" no longer sticks until you reopen the app.** After the phone sleeps, the connection to the server could stop retrying while the app still showed **Offline. Task changes are paused.** Now, if the app is on screen, the device is online and the connection stays down for 20 seconds, the app opens a new one. You stay signed in and keep anything you were typing. Returning to the app also checks the network again, in case the phone missed telling the app it was back online.
- **The Priority and Estimate lists in a task show their choices on Windows.** Opening either chip showed only the highlighted choice; the rest were drawn in invisible text.

## [2.0.17] — 2026-12-06

### Klaxon Planner

- **A busy Today no longer hides tasks.** Each Board day showed at most 30 cards, and Today also gathers overdue and carried-over work, so new tasks could fall off the end. A day now holds 100.
- **A card planned for a later day shows once.** An overdue task you put on another day stays on that day, flagged overdue there, instead of also showing in Today.
- **Pull requests no longer scroll sideways on a phone.** With a larger system font, a hidden label on a long task chip reached past the screen's edge. It now stays inside the chip, and a task chip that wraps under its title keeps a full touch target.

## [2.0.16] — 2026-12-06

### Klaxon Planner

- **Pull requests and Reminders in the Board's side panel load again.** The app already keeps both lists up to date for its badges, and the panel waited for a second copy from the server that never came until something changed. The panel now shows what the app already has.

## [2.0.15] — 2026-12-06

### Klaxon Planner

- **Drag cards between days on Windows.** The Windows app let its own file-drop handling take over every drag, so cards could not be dropped on another day or on the calendar. It no longer does; the browser and phone apps were not affected.

## [2.0.14] — 2026-12-05

### Klaxon Planner

- **Outlook calendar from a link.** In Outlook on the web, publish your calendar (Settings → Calendar → Shared calendars → Publish a calendar, with **Can view all details**) and copy its ICS link. Paste it under Settings → Connections → **Connect Outlook calendar**; on a phone it sits on the Outlook calendar row. Klaxon reads it every 15 minutes like a Google Calendar link, uses Outlook's show-as (busy, tentative, free, away) and its time zones, and never changes your calendar. No Microsoft sign-in or app registration is needed.
- Meetings on the Board's phone schedule now say whether they came from Google Calendar or Outlook, instead of "Meeting".
- **Dot can work the Day Board.** It reads the board as you see it, including why a card sits in Today. It can put an existing card on a day, or take it off, without needing an estimate or a time block. A deadline is never changed by a move; Dot reports a conflict instead. It can also check a deadline imported from Klaxon 1 against the linked Linear issue and suggest the fix. It never changes a deadline itself: you make the change in the task's details. Every change shows in Activity and can be undone. Dot also sees which calendars are connected and fresh, so it no longer treats a missing calendar as free time.

## [2.0.13] — 2026-12-04

### Klaxon Planner

- **Google Calendar.** In Settings → Connections, paste your calendar's secret address in iCal format (Google Calendar → Settings → your calendar → Integrate calendar). Klaxon reads it every 15 minutes and shows your events on Calendar and the Board, from two weeks ago to six months ahead. It never changes your Google Calendar. **Refresh now** reads it at once.
- **Phone: swipe a task on Today.** Swipe left halfway for In progress, all the way for Done. Swipe right to move it to Ready, Waiting, Inbox or tomorrow. Each change offers Undo.
- **Phone: swipe between views.** Tasks (Upcoming, Waiting, No date, and a new **Done** tab), Projects and Notes switch views with a sideways swipe as well as a tap.
- **Phone: inputs at the bottom.** Add task, Remind me to…, a project's Add task and New thought sit just above the tab bar and move up with the keyboard.
- **Phone: lists load as you scroll.** Tasks, Projects, Reminders and Pull requests load more at the bottom instead of a Show more button.
- **Phone: sheets close by dragging.** Drag the Backlog, Schedule, More and move sheets down by their bar to close them.
- **Projects use the same tabs as Tasks**, one per area, instead of chips. On a computer they sit beside the title, as on Tasks and Notes.
- **Thoughts are part of Notes.** Notes has two tabs, Notes and Thoughts. Shares from other apps and Windows quick capture still land in Thoughts. The Inbox shows only tasks.
- **Pull requests show when they were checked**: "Checking GitHub…", then when GitHub was last read.
- **Outside links open in your browser** on the phone and Windows: pull requests, task links and help links.
- **Staying signed in after the phone wakes.** If the network is still coming back, the app now waits for it instead of asking you to retry the saved session.
- **Task details.** A specific-time deadline is one field in your device's time; the UTC and time zone fields are gone. The Rank field is gone; Priority stays at the top.
- **Dot can sign in to Klaxon itself.** The service can now act as Dot's OAuth sign-in: in Settings → Agent access, choose Connect Dot, add the connector in Dot within ten minutes, sign in with your Klaxon account and choose what Dot may do. It stays off until the operator turns it on.

## Planner service update — 2026-12-04

No app update is needed; this is a change to the Planner's service.

- **All of your pull requests, and only yours.** Each repository with automatic refresh on now finds every open pull request you wrote, however long ago it was opened. It used to look only at the 50 most recently updated open pull requests in each repository. Pull requests where you were asked to review are no longer added.

## [2.0.12] — 2026-12-04

### Klaxon Planner

- **Pull requests stay current.** Opening Pull requests, or coming back to the app while it is open, asks GitHub for the latest on every tracked pull request and looks for new ones. **Refresh** at the top of the page does the same on demand. A repository is checked at most once a minute, and only while its automatic refresh is on in Settings → GitHub.
- **Every 15 minutes.** A GitHub repository's automatic refresh can now run every 15 minutes. Each run checks up to 25 tracked pull requests per repository instead of 8, and merged pull requests are no longer checked again.

## [2.0.11] — 2026-12-04

### Klaxon Planner

- **Pull requests stay on Pull requests.** The task the planner makes for a pull request you opened or were asked to review no longer shows in the Backlog, on the Inbox or Waiting pages, or in the Backlog count. Open it from **Task** on its Pull requests card to plan it like any other task.
- **Move a Klaxon 1 import into your planner.** An import still lands in a separate copy so you can check it first. That copy's Settings now has **Move into my planner**, which moves its tasks, lanes, steps, captures, reminders and notes into your planner and then deletes the copy. Anything your planner already has from an earlier move is not added twice, and a note for a day that already has one is added to its end. Reminders stay off as imported, except ones you turned on in the copy, which stay on. If the move stops partway, choose it again to continue.

## [2.0.10] — 2026-12-04

### Klaxon Planner

- **A shorter top bar.** On a computer the right of the top bar now holds three things: search, **New task** and Settings. The light/dark button, the workspace initial and **Sign out** are gone from it, and the sync dot shows only when the planner is offline or still connecting.
- **Sign out is in Settings.** It is at the bottom of the Settings page, under **Account**, with the version. A page holding unsaved work has to be saved or discarded before you can leave it for Settings. A narrow window and the phone app keep **Sign out** in the More sheet as before.
- **Theme is in Settings only.** Choose Dark, Light or Match system under **Appearance**.
- **Keyboard shortcuts are listed.** Settings has a **Keyboard shortcuts** section with every shortcut the planner handles. The Windows app also lists Ctrl+Alt+T for quick capture and how to turn it on from the tray icon.
- **Reminders ring.** The Windows and Android apps now alert you when a reminder comes due.
  - **Windows:** a small card with one chime for a low-priority reminder, a card that stays with a repeating tone for a normal one, and the whole screen with a siren for a high or urgent one. Answer with Snooze (5 minutes, 15 minutes, 1 hour or your own time), Done, Dismiss or Open. Klaxon must be running, in the tray is enough; **Start Klaxon when I sign in to Windows** in Settings is off until you turn it on.
  - **Android:** exact alarms that ring with the app closed and after a restart, with **Snooze 10 min** and **Done** on the notification. A reminder made or changed on another device reaches the phone the next time Klaxon is opened there.
  - **Settings → Alerts on this device** turns alerts on or off and sends a test alert. Windows adds the sound choice; Android lists anything the system is blocking, with a button to fix each.
- **Import a Klaxon 1 backup in one step.** In the Windows and Android apps, Settings → Legacy import rehearsal takes the `.klaxonbak` file and its passphrase, converts it on the device and shows the usual review before anything is sent. Add the backup from each device you used, up to eight, and they are reconciled together. The exported-files route is still there under **Use exported files instead**.
- **Undo after completing a task.** Completing a task on Tasks, on a Board card or in a project shows "Completed" with **Undo**; Ctrl+Z does the same while the message shows. Completing a repeating task that adds its next occurrence offers no Undo.
- **Snooze a reminder for your own time.** A due reminder has a fourth answer (**Custom…**, a clock on phones): a number of minutes, or a date and time.
- **Reminder history.** **History** on Reminders lists past reminders, latest first, with what became of each.
- **Projects and Calendar on a computer.** Both pages now use the new design. Projects is the same page as on a phone, in a centred column, and can add lanes, move a task between lanes, lay lanes side by side as a board, show and restore archived projects, and put a project in an area of your own. Calendar fills the window: the week or a single day as an hour grid, with what is still to schedule beside it. Drag a task onto the grid, drag a block to move or resize it, or choose a task and click a time. Phones gain lanes, archived projects and custom areas on Projects; the phone calendar is unchanged.

## [2.0.9] — 2026-12-04

### Klaxon Planner

- **Windows window without a title bar.** The planner's top bar is now the title bar: drag it to move the window, double-click it to maximize, and use minimize, maximize and close at its right end. The window opens larger (1280 by 800), centred and never bigger than the screen.
- **No more sliding page.** On a computer the top bar stays in place and a long page scrolls inside its panel. A touchpad scroll with nowhere to go no longer pulls the whole window's content away from its edge.
- **Board on wide monitors.** The Board shows as many days as fit, up to twelve, and the columns share the width so the last one ends at the side panel. Day columns are now the same width whether or not they have planned time.
- **Fixed.** The page panel no longer shows a ring around itself after you change page with the keyboard.

## [2.0.8] — 2026-12-03

### Klaxon Planner

- **Desktop.** The Board fills the window. Tasks, Notes and Reminders are the redesigned pages in a centred column, and Projects, Activity, Capture, Calendar, Inbox and Settings share the same frame, headings and cards. The earlier Today overview and the reminders' history tab are gone.
- **Windows installer.** Installing again after choosing **Uninstall before installing** no longer stops with "This folder does not belong to Klaxon Planner."
- **Reminders.** A reminder that was being saved when your session ended comes back after you sign in, with **Retry** to finish it.
- **Fixed.** Using a button on an error message no longer raises an error as the message goes away.

## [2.0.7] — 2026-12-03

### Klaxon Planner

- **Phone redesign.** Every phone screen follows the new design. The bottom bar is Today, Calendar, Backlog, PRs and More. Calendar, Tasks, Projects, Notes, Reminders, Dot and Settings each have a page made for a phone.
- **Simpler task screen.** A task opens to its title, four quick chips, notes and steps; the rest is under **More options**. Edits save by themselves, so there is no Save button.
- **Connect Linear and GitHub with one key.** In **Settings → Integrations**, choose **Connect Linear** or **Connect GitHub** and paste a personal API key or access token. Klaxon finds your account and its teams or repositories.
- **Longer agent access.** A credential for an agent or MCP client can now last up to six months.
- **Desktop.** A slimmer top bar with Board, Tasks, Calendar, Pull requests and Notes, the page in a rounded panel, and a full-height side panel on the Board. Inbox moved under **More**.
- **Android back button.** Back closes the open sheet or page first, instead of leaving the screen.
- **New look.** A new app icon, a restyled sign-in screen, the Inter typeface and thin scrollbars.
- **Fixed.** Card shadows are drawn. Pull requests has repository filters and compact lanes.

## [2.0.6] — 2026-12-02

### Klaxon Planner

- **Today on the Board.** The Board's today column again shows unfinished tasks from earlier days, overdue and due-today deadlines, and follow-ups, each labeled. Before this fix it said "Nothing planned".
- **Phone layout.** The phone Board follows the approved design. It has one compact day header with progress, a next-meeting card that opens your schedule, and the start time of each card's time block.
- **Phone bottom bar.** The bar is now Board, Calendar, Inbox, Pull requests and More. Capture is in More.

## [2.0.5] — 2026-12-02

### Klaxon Planner

- **Board.** A new Board opens by default. It shows five days of planned work as columns, or one day on phones and with **Day**. Each card has completion, its estimate, priority and a Linear or GitHub badge that opens the source. Drag a card to another day to plan it, or add a task inline.
- **Side panel.** The Board's side panel holds the day's Calendar, the Backlog (Inbox and Waiting), Pull requests, due Reminders and Dot's plan. Drag a card onto the panel's calendar to block out time for it. On phones the panel opens as a bottom sheet.
- **Pull requests.** Open PRs are sorted into MergeLane's lanes: In progress, In review, Approved and Merging. **Open** goes straight to the PR on GitHub.
- **Navigation.** A top bar replaces the sidebar. **More** lists one **Tasks** entry, whose tabs switch between Today, Upcoming and Waiting. Calendar hour labels read "9 AM".
- **Connections.** Linear can be connected with a personal API key, for workspaces where you are not an admin. GitHub can be connected with a personal access token instead of a GitHub App.
- **Sessions.** Sessions last up to a year on your devices and end after 90 idle days.
- **Phone scrolling.** The narrow layout no longer shows a second scrollbar.

## [2.0.4] — 2026-11-30

### Klaxon Planner

- Stay signed in: a saved session survives a phone or PC clock that runs slightly behind and reopening the app while the network is still reconnecting.
- Today on other days shows **Tomorrow**, **Yesterday** or a short date with a **Today** button to come back, and names your time zone instead of repeating the date. A workspace without saved planning preferences now uses this device's time zone instead of UTC.
- The phone header no longer sits under the Android status bar.
- Redesigned sign-in, create account and recovery screens, with a Show password option.
- The Klaxon lamp is back as the app logo, favicon and Android launcher icon.

## [2.0.3] — 2026-11-30

### Klaxon Planner

- New look throughout: a dark-first design with a teal accent, a sidebar with Inbox and Waiting counts, and a top bar with search, a light/dark toggle and **New task**. Choose Dark, Light or Match system in **Settings → Appearance**.
- **Today** shows Dot's briefing, Remaining, Completed and Waiting counts, your priorities with one-tap completion and Undo, follow-ups due, an hour-by-hour schedule and recent activity. Step to the previous or next day.
- New **Pull requests** page lists the GitHub PRs linked to your tasks by what needs attention. When GitHub refresh is on for a repository, open PRs you opened or were asked to review appear in Inbox automatically.
- **New task** dialog plans a task for Inbox, today or tomorrow with a priority and project.
- On a phone, the bottom bar holds Today, Inbox, Capture, Calendar and More; Projects and the other pages are under **More**. Task details open full screen on phones and beside the plan on wide screens.

## [2.0.2] — 2026-11-30

### Klaxon Planner

- Open **Tasks** to switch between Inbox, Ready and Done. The list uses the available width, and the quick-add field accepts a task title with Enter.
- Find Projects and other destinations under **More** on a phone. Task details use the full content area at the default Windows window size.
- Light and dark themes use teal for selected navigation, primary actions and keyboard focus.
- Windows now explains when the system clock prevents a saved session from opening and lets you retry after syncing the clock.

## [2.0.1] — 2026-11-29

### Klaxon Planner prerelease candidate

- Create a private planner account in the app with a username and password. Save the recovery code to reset a forgotten password without email.

## [2.0.0] — 2026-11-28

### Klaxon Planner prerelease candidate

- Klaxon Planner installs alongside Klaxon on Windows and Android. Keep using v1 while you compare your imported tasks, steps, reminders, captures and day notes with the original data.
- The shared planner includes Today, Inbox, Calendar and Reminders. Review a proposed schedule before applying it. Existing task deadlines and independent reminders keep their own dates.
- In Settings, export the rehearsal workspace and its download details to verify the migration. After accepting the comparison, choose **Use this workspace at startup**. **Return to personal workspace** keeps the original Personal workspace accessible.
- Imported reminders start dormant. Verify the v1 backup and stop its reminder delivery before activating the first v2 reminder. The [migration runbook](docs/migration.md#owner-approved-cutover-and-rollback) covers cutover and rollback.

## [0.11.1] — 2026-11-05

Existing data, agent connections and device pairings are preserved.
Sync remains compatible with v0.11.0.

### Fixed

- Agent access now uses the same collapsible section header, spacing, typography,
  square controls and signal colors as the rest of System Config.
- Agent configuration, permissions, connected clients and recent activity follow
  the settings layout, including narrow windows and keyboard focus indicators.
- Task steps now match the task editor, with compact reorder controls and
  wrapping titles and edit actions on smaller screens.

## [0.11.0] — 2026-11-05

Update both paired devices to v0.11.0 to sync task steps. Existing tasks,
reminders, thoughts, device identities and pairings are preserved.

### Added

- Ordered task steps with completion, editing, and move controls, synced between devices.
- Local MCP agent access from desktop Settings: planning context, task and step
  edits, reminders, thoughts, and day notes, with per-client read/write grants
  and revocation. Hosted agents may send shared content to their model provider.
- Agent writes reject stale revisions, preserve retry receipts to prevent
  duplicate creations, and appear in a recent activity list.

### Fixed

- Android lifecycle tests wait for Home to finish before clicking the app icon.

## [0.10.4] — 2026-09-13

Existing reminders and pairings are preserved. Sync remains compatible with v0.10.3.

### Fixed

- Expired pairing requests now close their approval dialog. A completed older
  request cannot dismiss a newer incoming request.

### Changed

- Automated Android coverage exercises actual pairing approval, rejection,
  expiration, and sync after approval, plus normal launcher Back, reopen, and
  Activity recreation after upgrade.
- Activity destruction diagnostics retain native crash and process-exit details.

## [0.10.3] — 2026-09-13

Update both devices to resume syncing with the new protocol. Existing data
and pairings are preserved; upgraded devices automatically reconcile their
saved changes, including changes missed by earlier timestamp tracking.

### Fixed

- Sync delivery no longer uses device clocks to decide which changes to
  send. Edits made during a push and older changes forwarded through another
  device remain eligible for delivery.
- Received batches and their delivery position commit together. A failed
  database write rolls back the batch and is retried instead of acknowledged.
- Sync success now means both receiving and sending completed. Received
  changes still refresh the UI and cancel relevant alerts if sending fails.
- Android resume notifies Iroh, and repeated foreground failures can trigger
  a bounded endpoint health check and recovery without losing pairings.
- Scheduled sync and background workers share a coordinator to avoid
  overlapping outgoing passes and competing endpoint lifetimes.

### Changed

- Each sync pass reuses one Iroh connection for version negotiation,
  receiving, and sending, with bounded request deadlines.
- Incompatible app versions receive an update message. Malformed requests
  return an error instead of silently closing the response stream; transport
  errors distinguish unavailable peers from protocol and storage failures.
- Added migration, interrupted-write, forwarding, coordination, and real
  Iroh transport regression coverage.

## [0.10.2] — 2026-09-13

Update both devices to receive recurring reminders reliably. Existing data
and pairings are preserved; no re-pairing is needed.

### Fixed

- Recurring reminders no longer break sync after pairing approval. The
  binary decoder could not read repeat rules, so a receiving device closed
  the sync stream and the sender reported `read frame length: early eof`.
  Daily, weekly, interval, and monthly rules now decode using their existing
  wire format, while the saved JSON format remains unchanged.

## [0.10.1] — 2026-08-25

A phone-only fix. Sync is unchanged, so devices can update independently.

### Fixed

- The day panel no longer opens underneath the status bar. On a phone it
  goes full-screen, and its title and close button were landing on top of
  the clock. The reminder editor had the same problem and is fixed too.
- The calendar's **Today** button no longer falls off the right edge of a
  phone screen. The month header was sized for a desktop window and never
  had phone rules of its own.

## [0.10.0] — 2026-08-25

**Update both devices together** — the sync format changed, so a 0.9.x
device and a 0.10 device cannot exchange changes until both are upgraded.
Nothing is lost while they are mismatched; syncing simply pauses.

### Added

- **Click any day in the calendar to open it.** A busy day used to say
  "+3 more" and give you no way to see what those were. The day panel
  lists everything that touched that day — reminders and tasks, including
  ones that already fired or were completed, plus any thoughts you
  captured — and lets you add a new reminder or task on that date.
- **A note on each day.** Free text for what actually happened, saved as
  you type. It syncs between your devices like everything else.
- **The calendar is readable on a phone.** A month grid cannot fit item
  titles in a phone-width cell, so it no longer tries: each day shows its
  number and small markers for how much is on it, whether it has a note,
  and whether you captured thoughts. Tap for the detail.

## [0.9.0] — 2026-08-17

Sync recovers from a failure that previously needed a restart, and the
desktop finally keeps a log of what it did. Sync-compatible with 0.8.x —
update whenever suits you.

### Fixed

- **Sync recovers on its own when the connection dies.** Klaxon could end
  up in a state where it looked completely healthy — window open, no
  errors, retrying every 20 seconds — while nothing could actually reach
  it. It stayed that way until you restarted it; one occurrence went 42
  hours. It now notices, rebuilds its connection in about six seconds, and
  carries on. Your devices keep their pairing.
- **Changes made outside the main window refresh it properly.** Snoozing
  or dismissing from the alarm popup or an Android notification no longer
  leaves the list showing the old state.

### Added

- **A log file, at `logs/klaxon.log` inside Klaxon's data folder.** The
  desktop kept no record of itself, which is why the outage above took
  hours to work out rather than minutes. Capped at 5 MB with one previous
  file kept, so it stays small enough to send along with a bug report. To
  capture more detail, put a filter such as `info,iroh=debug` in
  `logs/loglevel.txt` and restart.

### Changed

- Under the hood: frontend tests now run on every change alongside the
  existing Rust ones, and both the Windows installer and an Android build
  are produced automatically, so breakage surfaces before a release rather
  than during one.

## [0.8.2] — 2026-08-12

Sync-compatible with 0.8.0 and 0.8.1 — update whenever suits you.

### Fixed

- **Tapping the stars on a task card now visibly sets its priority.** The
  taps were always saving — the board just never redrew, so the stars
  looked like they did nothing. If you tapped stars before updating, the
  priorities you picked are already stored and will appear once you're on
  this version.
- **Changes made outside the main window show up right away.** Snoozing
  or dismissing from the alarm popup, or from an Android notification,
  used to leave the reminders list showing the old state until something
  else refreshed it.
- **The editor no longer loses what you're typing.** A sync arriving
  mid-edit — or, after the fix above, any change elsewhere in the app —
  could reset the fields you had open. Your unsaved edits now stay put
  until you save or close.

## [0.8.1] — 2026-08-11

Two follow-ups from the 0.8.0 review. Sync-compatible with 0.8.0 — no
wire-format change, so devices can update independently this time.

### Fixed

- **Dragging a lane no longer flickers** (#4). Reordering a lane let the
  board redraw from stale state before the new order was saved, so the
  lane snapped back to its old slot for an instant and then jumped
  forward. Cards got this fix in 0.8.0; lanes now behave the same way.
- **A migration interrupted part-way can no longer break the app** (#5).
  Each schema migration and the record of having applied it are now
  written together, so losing power (or having Android kill the app)
  mid-upgrade rolls the change back cleanly and the next launch retries
  it. Previously that gap could leave the database in a state the app
  refused to open, recoverable only from a backup. No release is known
  to have hit this — it's a latent hazard being closed before the next
  schema change lands.

## [0.8.0] — 2026-08-11

**Update both devices together** — the sync wire format changed; a
0.7.x peer can't decode 0.8.0 changesets (it reports a version
mismatch until upgraded). Upgrade both devices back-to-back rather
than leaving one on 0.7.x for a while. Each device works out its own
card order the moment it upgrades, and that one-time setup never
travels over sync — so if you edit tasks on a device that's still
lagging behind, its card order can end up permanently out of step
with the other device once it catches up (a re-drag, or a lane's
sort-by-stars button, fixes it).

### Added

- **Cards stay where you drag them.** The Tasks board finally persists
  manual order — within a lane and across lanes — synced between
  devices. Previously any drag silently snapped the card back to the
  top of its lane.
- **Star priority on tasks.** Every card shows ★ / ★★ / ★★★ (the
  existing low/normal/high priority — tasks just never had a control
  for it). Tap the stars on a card or use the editor's new PRIORITY
  row. Three-star tasks glow klaxon orange.
- **Sort a lane by stars.** The ★↓ button in a lane header does a
  one-shot sort — highest first, ties keep their dragged order.

## [0.7.5] — 2026-08-10

### Fixed

- **Tasks board lanes scroll again when taller than the window.** Since
  v0.4's touch-drag rework, a lane with more cards than fit on screen
  grew past the board's clipped edge — everything below the fold was
  unreachable on both platforms. Lanes now cap at the board's height
  and the card list scrolls.
- **A finger can scroll the card list.** The drag zones used to claim
  every touch instantly. Dragging a card or lane now takes a brief
  hold (200 ms); a quicker swipe scrolls. Mouse drag is unchanged.

## [0.7.4] — 2026-08-08

### Fixed

- **Sync could silently stop after a network change** (the second face
  of the v0.7.3 WMI bug). The sync loop awaited iroh's network-change
  notification inline; on networks where Windows' WMI stalls, that call
  never returned and the loop sat wedged — no syncs, no errors, until
  an app restart. The notification is now detached with a 10-second
  watchdog: a wedged scan costs one warning line, and syncing continues
  on the old paths until the network monitor recovers.

## [0.7.3] — 2026-08-04

Hotfix on top of 0.7.2 (whose desktop build could hang at launch —
install this instead).

### Fixed

- **Desktop no longer hangs at launch on unfamiliar networks.** Startup
  blocked the main thread while iroh initialized its Windows network
  monitor, whose WMI/COM calls can stall on a COM-STA thread that isn't
  pumping messages — window never appeared. Latent since v0.3; sync
  bring-up now runs fully in the background and the window shows
  immediately.

## [0.7.2] — 2026-08-04

Reliability: **sync now survives moving between networks**, release
notes render properly, and a vestigial column is gone.

### Fixed

- **Network migrations no longer strand sync** (#3). Moving to a
  different Wi-Fi used to leave the sync endpoint bound to the dead
  network until you restarted the app — on both platforms. Klaxon now
  listens for interface changes (Windows) and connectivity events
  (Android), tells iroh to re-evaluate its sockets and paths, and runs
  a sync pass. Wake-from-sleep gets the same treatment.
- **Release notes render as formatted text** in the update panel and
  the what's-new card instead of raw markdown.

### Changed

- **The `dirty` flag is retired** (#2). Sync forwarding has been carried
  entirely by per-peer time watermarks since the issue-#1 fix; the flag
  was written everywhere and read nowhere. The columns are dropped
  (migration 013) and a new three-device mesh test pins the forwarding
  semantics.

### Verification note

Live network-hop drill: with both devices running and synced, the
laptop moved to a different network mid-session — sync recovered
without a restart on either side.

## [0.7.1] — 2026-08-03

Polish: **peers now tell each other their versions**, updates announce
themselves, first launches get a welcome, and the README finally
describes the app that exists.

### Added

- **Peer version exchange.** Devices swap app versions during every sync
  pass. Settings → Sync shows each peer's version, warns when a peer
  hasn't synced in 3 days, and nags when a peer is running an older
  release. Fully compatible with 0.7.0 peers — they simply show as
  "version unknown" until upgraded.
- **What's-new card.** After an update, the next launch shows that
  release's changelog once. Works offline — the changelog ships inside
  the app.
- **First-run welcome.** A brand-new install (no reminders, thoughts, or
  peers) offers the two actions that matter: create a reminder, pair a
  device.

### Changed

- README rewritten: current feature set, Windows SmartScreen and Android
  install walkthroughs, pairing quickstart, backups, privacy model.
- Tasks board shows an empty state; accessibility and lint cleanups
  (svelte-check now fully clean).

### Verification note

0.7.1 ↔ 0.7.0 sync interop proven live before release (the trailing-RPC
design costs old peers one dropped stream, nothing more). Discovered and
filed along the way: neither platform rebinds its sync endpoint after a
network migration (#3).

## [0.7.0] — 2026-08-03

Update checking: **Klaxon now tells you when a new release exists and
installs it for you.** Plus iroh 1.0.3 — sync moves off the pre-release
relay fleet onto production infrastructure.

### Added

- **Update checking.** Klaxon quietly checks GitHub releases on launch
  and daily. When a newer version exists: a hint in the status bar and
  an update panel in Settings → System with the release notes. One
  button downloads the right artifact (NSIS installer on Windows, APK
  on Android) and hands it to the OS installer — no silent installs.
  Android asks once to allow installs from Klaxon; updates keep all
  data (same signing key). A manual "Check for updates" button lives
  in Settings; only manual checks surface errors.

### Changed

- **iroh 1.0.0-rc.0 → 1.0.3** (first stable line). Sync now rides n0's
  production relay fleet instead of the canary relays. Verified on
  hardware: warm LAN round-trip, share-triggered cold pass, and a
  relay-only sync with Wi-Fi off. As always: update both devices
  together.

### Verification note

The Android update flow was drilled end-to-end on hardware: a
0.6.9-versioned build detected the published v0.7.0 release, downloaded
it, raised the system install prompt, and upgraded itself in place with
data intact.

## [0.6.0] — 2026-07-31

Cold alarms: **a reminder that arrives while Klaxon is closed now
actually rings.** Android alarm scheduling moved from the webview into
one native reconcile owned by Rust + Kotlin, so every sync pass — cold
background, warm background, or foreground — arms the OS alarms itself.

### Added

- **Cold alarm arming.** After every Android sync pass, a Rust planner
  diffs "which OS notifications should exist" against reality and a
  Kotlin reconciler arms/cancels them through the notification plugin's
  own scheduler — identical ids, channels, and action buttons to
  foreground-scheduled ones. The webview no longer needs to run for a
  synced reminder to ring.
- **Late arrivals ring, once.** A reminder that syncs in already past
  due rings immediately if it's less than 30 minutes late, and never
  rings for the same fire time twice (device-local ring-once log,
  migration 011). Stale arrivals stay silent.
- **Unacknowledged reminders follow you.** A reminder that fired on one
  device stays ring-eligible on others until you dismiss, complete, or
  re-snooze it — the phone still rings a reminder the desktop already
  fired while the phone was asleep. Completing it on any device cancels
  the pending alarm everywhere on the next pass.

### Fixed

- **Notification receivers no longer crash on `extra` payloads.** The
  vendored plugin's fire/dismiss/boot-restore receivers re-parsed stored
  notification JSON with a strict Jackson mapper; any notification
  carrying `extra` metadata (all of Klaxon's) threw and could kill the
  ring before it showed. All receiver paths now use the same tolerant
  mapper Tauri itself parses invokes with (upstream bug in
  plugin-notification 2.3.3).
- Android release builds could package a stale native library or skip
  Kotlin compilation entirely after incremental-build corruption; the
  app module now declares its Jackson dependency explicitly and release
  builds are string-verified before install.

### Verification note

Verified on hardware end-to-end: force-stopped app, reminder created on
desktop, share-triggered cold sync over iroh, phone rang with action
buttons — plus shade-clearing (desktop completion silences the armed
phone alarm), late-arrival ring within grace, ring-once on repeat
passes, warm foreground regression, and migration 011 applied over live
0.5.2 data.

## [0.5.2] — 2026-07-30

Backups: **your data stays yours — and now you can keep it.** Plus CI and
a sync-forwarding fix.

### Added

- **Automatic local snapshots.** Once a day at launch, Klaxon copies its
  database (SQLite online-backup API, safe under WAL) into `backups/`,
  keeping the newest 7. Plain `.db` files — restorable with nothing but a
  file manager. Settings shows the last snapshot time.
- **Encrypted export.** Settings → System → Export backup produces a
  single passphrase-encrypted `.klaxonbak` (Argon2id + AES-256-GCM)
  containing the database *and* the device's sync identity — a full
  resurrection file. Desktop saves via dialog; Android hands it to the
  share sheet.
- **Restore.** Desktop picks the file; on Android, open the `.klaxonbak`
  "with Klaxon" from Files/Drive and then run Settings → Restore. Restores
  stage and apply on the next launch, with the previous files kept in
  `restore-undo/`. A restored device keeps its pairings — it *is* the old
  device. The restore flow warns, prominently: never restore onto a second
  device while the original still runs.
- **CI.** Every push runs the Rust suite, a zero-warning build, and
  svelte-check on a Windows runner.

### Fixed

- **Lanes and deletions now forward across the whole mesh** (#1). They
  previously never propagated past the peer that first received them — at
  three devices, a row deleted on one stayed alive on another forever.

### Verification note

Every backup mechanism was verified on hardware (export, encryption,
share-sheet and open-with delivery, passphrase rejection, staged
boot-swap restore, and the guardrail's deterrent value — live, on its
first real encounter). The full same-device resurrection drill was
verified by parts rather than as a single run.

## [0.5.1] — 2026-07-30

Sync reliability. Sync is now **event-driven**, dials aim at known
addresses instead of waiting on discovery, and the phone syncs **from a
cold process**. A change leaves the device within seconds of the write and
every awake-window gets used — sync no longer requires both apps to be
open at the same time.

### Added

- **Push-on-write.** Every local mutation nudges the sync loop; nudges
  within 1.5s coalesce into one pass, and a failed pass retries at
  5s/15s/45s before going quiet until the next trigger.
- **Eager launch pass** — syncing starts seconds after Klaxon starts
  (including autostart at login), covering short PC sessions.
- **Windows suspend/resume hooks.** Waking the machine triggers an
  immediate catch-up pass; suspend fires one best-effort nudge.
- **Seeded dials.** Connects carry the peer's last-known-good addresses
  (persisted per peer, migration 010) plus mDNS-fresh LAN addresses, so
  dialing skips iroh's address-lookup stage — the failure our own logs
  showed. The mDNS record now advertises the *real* iroh QUIC port; the
  old advertised port was cosmetic and undialable.
- **Dial diagnostics.** Every dial logs duration and direct-vs-relay, and
  Settings shows each peer's most recent sync outcome ("✓ synced 2m ago"
  / "✗ 5m ago · timed out").

- **Cold-capable background sync (Android).** The ~25-minute WorkManager
  job now syncs even after Android kills the app process: it opens the
  database directly, binds a short-lived iroh endpoint from the persisted
  identity, runs one pass, and tears down. Previously it silently no-oped
  unless the process happened to be warm.
- **Share-triggered sync.** Sharing to Klaxon enqueues an expedited
  one-shot of the sync worker, so a shared link reaches your other devices
  within seconds even with Klaxon fully closed — verified at ~5s in
  testing.

### Known limitations

- A reminder that arrives via cold sync doesn't arm its alarm until the
  app is next foregrounded (carried from v0.4; alarms are scheduled by the
  frontend).

### Schema / sync

- **Migration 010** — five new nullable columns on `peers` (last-known
  addresses + sync evidence). The `ChangeSet` wire format is **unchanged**:
  0.5.0 peers sync with 0.5.1 normally, but a 0.5.0 peer doesn't advertise
  its iroh port over mDNS, so the full LAN fast-dial benefit needs both
  sides on 0.5.1.

## [0.5.0] — 2026-07-28

**Thoughts** — a permanent, tagged, full-text-searchable feed for the ideas that
aren't reminders. Capture in the app, from a global hotkey without leaving what
you're doing, or from the Android share sheet without leaving the app you're
sharing from. Everything syncs peer-to-peer over the existing iroh transport;
nothing touches a server.

> **Upgrade every paired device together.** A 0.4.0 device cannot decode a
> ChangeSet from 0.5.0 — the frame fails to parse, and **all** sync between that
> pair stops, not just thoughts. The wire format is postcard, which is not
> self-describing, so an older peer has no way to skip an unknown trailing
> field. The failure is silent apart from a log line, so upgrade both sides.

### Added

- **The Thoughts feed.** Free text with no due date, no state and no lane — a
  thought is simply a thing you wanted to keep. Permanent by default, deletable
  when you want. Reverse-chronological, paged at 50.
- **Full-text search** over bodies and tags, powered by SQLite FTS5 with matched
  terms highlighted. Everything you type is treated as literal text, so `can't`,
  `foo-bar` and `cats OR dogs` search for themselves instead of erroring or
  quietly becoming query operators.
- **Inline `#tags`**, sharing one vocabulary with reminders and tasks — `#idea`
  means the same thing everywhere. Tags colour orange as you type, and the
  sidebar tag bar filters the feed; search narrows within a filter.
- **Promotion.** "Make a task" / "Make a reminder" opens the editor pre-filled
  from a thought. It's a copy — acting on an idea never puts a hole in the
  archive.
- **Desktop global hotkey** (default `Ctrl+Alt+T`, configurable in Settings)
  opens a small always-on-top capture box. Enter saves, Esc discards, clicking
  away dismisses. The main window is never touched.
- **Android share target.** Klaxon appears in the share sheet for text; sharing
  a link saves the page title and URL and shows a toast, leaving you in the app
  you shared from. Works from a cold process — it writes to the database
  directly rather than needing the app running.

### Changed

- **`EmptyState`** takes optional copy instead of being hardcoded to "No
  Reminders".
- **Sidebar channel counts** are now optional per channel; Thoughts shows no
  badge, since the other channels count items awaiting action and an archive's
  size isn't one.
- **Dev server moved to port 1430.** 1420 is Tauri's default, so every Tauri
  project on a machine claims it.

### Fixed

- **SQLite busy timeout.** Connections had none, so a concurrent write failed
  instantly with `SQLITE_BUSY` instead of waiting. Reachable now that the
  Android share activity writes the same file as the app.

### Schema / sync

- **Migration 009** adds `thoughts` plus an FTS5 external-content index kept
  current by SQL triggers, so writes applied by sync maintain it exactly as
  local edits do.
- **`ChangeSet` gains a `thoughts` field.** See the upgrade warning above.
- Thought deletes reuse the shared `tombstones` table.

### Known issues

- A thought shared on Android does not live-update a feed already open in
  another process; it appears when you next enter the Thoughts view.
- Lanes and tombstones still don't forward past the peer that received them
  ([#1](https://github.com/willherr72/Klaxon/issues/1)). Thoughts deliberately
  don't inherit this.
- **Android builds require JDK 17–21**; JDK 25 fails at Gradle configure.

## [0.4.0] — 2026-06-17

Klaxon goes **mobile**. v0.4 brings the app to Android (Tauri 2 mobile), reusing the Rust scheduler + iroh sync core under a touch-friendly Svelte UI — plus native notification action buttons, a warm-only background sync, and a batch of fixes.

> Roadmap note: mobile was originally slated for v1.0; it was pulled forward to v0.4. Calendar integrations (the previous v0.4 plan) move to a later release.

### Added

- **Android app (Tauri 2 mobile).** The full Klaxon UI runs on Android, reusing the Rust scheduler, recurrence, and iroh sync core under a touch-first Svelte UI.
- **Native notifications with action buttons.** Scheduled reminders post through per-priority OS notification channels (low / normal / high importance, heads-up for high). Each notification carries **Snooze 10m** and **Dismiss** buttons, and tapping the body deep-links into the editor for that reminder. Ships with a vendored fork of `tauri-plugin-notification` 2.3.3 that fixes an upstream bug where action-button titles rendered empty.
- **Warm-only background sync (Android).** A WorkManager job runs one iroh pull/push pass roughly every 25 minutes while the app's process is resident, so paired-device data stays fresh without the app in the foreground. A Kotlin worker calls a JNI entry point into Rust that reuses the existing sync pass. (Cold-process sync and arming alarms in the background are intentionally out of scope for this step.)
- **Sync-on-foreground.** Returning the app to the foreground triggers an immediate sync pass.
- **Touch drag-and-drop** on the Tasks board (via `svelte-dnd-action`) so cards and lanes move on mobile, not just desktop.
- **Editor lane picker** — a Klaxon-styled chip row replaces the native `<select>` for a task's lane.
- **Mobile editor sheet, Android back-button handling, klaxon-lamp app icons, and Settings polish.**

### Changed

- **Editor "Done" action.** The reminder/task editor now has a **✓ Done** button (next to Delete) to complete the item directly.
- **Per-priority notification channels** drive importance, heads-up display, vibration, and lights on Android.

### Fixed

- **Per-peer sync timeout.** Each peer's sync attempt is bounded to 10 seconds; an unreachable peer can no longer stall the whole pass (which previously hung the sync loop and, on mobile, held the background worker until the OS killed it). Shared by the desktop loop, the foreground loop, and the mobile background worker.
- **Tasks can be completed, not only deleted** — via the editor's new Done button.
- **Converting a reminder to a task no longer makes it vanish.** A silent reminder saved without an explicit lane is now assigned the default (Todo) lane, instead of becoming laneless and invisible in both the Reminders list and the Tasks board. (Root cause: a serde `Option<Option<_>>` collapse made the update path treat an explicit `null` lane as "unchanged.")
- **The Upcoming filter now shows everything still to come** — items due later today plus all future days — instead of only strictly-future days, which often looked empty.
- **Reminder-row action buttons stay visible** instead of revealing on hover, eliminating a touch misclick where an invisible-but-hit-testable button swallowed taps.

### Schema / sync

- No schema changes; the `ChangeSet` wire format is unchanged, so mobile and desktop peers sync identically.

---

## [0.3.1] — 2026-05-20

User-defined swim lanes for the Tasks panel. Same scope as rc.1 — promoted to stable after live-testing the DnD + sync paths.

### Added

- **Swim-lane Tasks board.** Replaces the flat Tasks list. Lanes are first-class rows the user can create / rename / reorder / delete.
- **`Todo` is the seed lane** (deterministic UUID so two devices upgrading to v0.3.1 converge on a single row after first sync). Cannot be deleted; surfaces a muted `DEFAULT` badge in its header. Tasks orphaned by a lane-delete cascade here.
- **Drag-and-drop** between lanes (moves the task) and on lane headers (reorders the columns). Cards within a lane sort by `updated_at desc` so a freshly-moved card pops to the top of its new column.
- **`+ Add task` per column** opens the editor pre-set to `silent: true` and the column's lane id.
- **Lane delete confirmation modal** — Klaxon-styled, replaces the native `confirm()` and explains the cascade-to-default behavior.
- **`ConfirmModal` component** for future destructive flows.

### Schema

- Migration 008 adds the `task_lanes` table and the `reminders.task_lane_id` column. Seeds the `Todo` lane and points all existing silent reminders at it.

### Sync

- `ChangeSet.lanes` flows lane creates/renames/reorders through Pull/Push, last-write-wins by `updated_at`. Lane deletes ride the shared `tombstones` table. Field is `#[serde(default)]` so v0.3.0 peers ignore it gracefully — same-version peers stay in sync; cross-version pairs sync reminders but not lane definitions until both sides upgrade.

### Fixed

- **Tauri DnD** — set `dragDropEnabled: false` on the main window so HTML5 drag events reach the webview. Without it Tauri 2's OS-level file-drop handler eats every drag before it can fire `dragstart` in the frontend.
- **Card user-select** — set `user-select: none` on cards and lane headers so Chromium starts an element drag instead of a text-selection drag.

---

## [0.3.1-rc.1] — 2026-05-20

First RC of v0.3.1. The Tasks panel is now a Kanban board with user-defined swim lanes.

### Added

- **Swim-lane Tasks board.** Replaces the flat Tasks list. Lanes are first-class rows the user can create / rename / reorder / delete.
- **`Todo` is the seed lane** (deterministic UUID so two devices upgrading to v0.3.1 converge on a single row after first sync). Cannot be deleted; surfaces a muted `DEFAULT` badge in its header. Tasks orphaned by a lane-delete cascade here.
- **Drag-and-drop** between lanes (moves the task) and on lane headers (reorders the columns). Cards within a lane sort by `updated_at desc` so a freshly-moved card pops to the top of its new column.
- **`+ Add task` per column** opens the editor pre-set to `silent: true` and the column's lane id.
- **Lane delete confirmation modal** — Klaxon-styled, replaces the native `confirm()` and explains the cascade-to-default behavior.
- **`ConfirmModal` component** for future destructive flows.

### Schema

- Migration 008 adds the `task_lanes` table and the `reminders.task_lane_id` column. Seeds the `Todo` lane and points all existing silent reminders at it.

### Sync

- `ChangeSet.lanes` flows lane creates/renames/reorders through Pull/Push, last-write-wins by `updated_at`. Lane deletes ride the shared `tombstones` table. Field is `#[serde(default)]` so v0.3.0 peers ignore it gracefully — same-version peers stay in sync; cross-version pairs sync reminders but not lane definitions until both sides upgrade.

### Fixed

- **Tauri DnD** — set `dragDropEnabled: false` on the main window so HTML5 drag events reach the webview. Without it Tauri's OS-level file-drop handler eats every drag before it can fire `dragstart` in the frontend.
- **Card user-select** — set `user-select: none` on cards and lane headers so Chromium starts an element drag instead of a text-selection drag (would otherwise show a "no drop" cursor).

---

## [0.3.0] — 2026-05-20

Klaxon syncs **across networks** — peers on different LANs, behind different NATs, even on different platforms can pair and stay in sync via iroh's QUIC + relay network.

### Added

- **iroh transport.** Each device gets a stable `NodeId` (Ed25519 pubkey, persisted in app data dir). The single iroh `Endpoint` accepts two ALPNs:
  - `klaxon/sync/0` — authenticated RPC (Ping / Pull / Push), one bidi stream per call, length-prefixed `postcard` envelope, per-pair shared secret in the envelope.
  - `klaxon/pair/0` — pre-auth pair handshake.
- **Cross-network reachability** via n0's relay network + hole punching. Same connection auto-picks direct LAN when both peers are on the same network, falls back to relays when not.
- **Pairing tickets** — a single base32 string IS the device's pairing token. Settings → Sync → 'Pairing ticket' opens a modal with the ticket as a QR code (klaxon-amber on near-black, scan-friendly for the mobile client when it lands) plus a Copy button. A 'Pair from a ticket' input in the same modal accepts a pasted ticket from the other device.
- **mDNS still works** for same-LAN tap-to-pair — TXT record carries the `NodeId` so the handshake routes through iroh from the first byte.
- **NodeId-based SAS.** The 6-digit pairing code is derived from both peers' `NodeId`s, not their `device_id`s. Lets ticket pairing work without the initiator knowing the responder's identity ahead of time.
- **Version row in System Config** now reads from `tauri.conf.json` at runtime so it can't drift away from what was actually built.

### Changed

- Sync section in Settings: "LAN Sync" → "Sync"; copy reflects iroh / direct-LAN / relay behavior. Device-identity row shows the iroh node id and a 'Pairing ticket' button next to Copy.
- "Next in" countdown now skips silent tasks and past-due reminders, so a forgotten silent task can't peg the countdown at 00:00:00.

### Removed

- HTTPS transport entirely. `sync::server`, `sync::client`, `sync::tls` deleted; `axum`, `axum-server`, `tower`, `tower-http`, `reqwest`, `rcgen`, `rustls-pemfile` deps dropped. `peers.url` and `peers.cert_fingerprint` schema columns dropped (migration 007). `DeviceInfo.sync_port` / `sync_url_hint` gone — there's no more URL.
- Manual `Add Peer` form (URL + cert fingerprint + secret) — replaced by the pairing-ticket modal.

### Migration from 0.2.x

- **Database is forward-compatible.** Migrations 001-007 run automatically on first launch under 0.3.0.
- **Existing pairs must be re-paired.** Peers paired under 0.2.x have a `NULL` `iroh_node_id` and the sync task hard-skips them. Use Sync → tap-to-pair (or paste a ticket) once on each side after both devices are on 0.3.0.

---

## [0.3.0-rc.3] — 2026-05-19

Hotfix for ticket pairing surfaced during the rc.2 cross-platform validation pass.

### Fixed

- **Ticket pairing failed with "CONNECTION LOST" before the responder's ack could be read.** `PairHandler::accept` returned as soon as it wrote the `PairAck` frame, which let iroh's router tear down the QUIC connection before the initiator's `read_frame` could drain the ack from its receive buffer. Fixed by holding the connection until the initiator gracefully closes it (matches the pattern in iroh's own `Echo` example).
- **Ticket modal stayed open on top of the SAS-confirmation modal.** Submitting a ticket now closes the ticket modal immediately so the pair-progress overlay isn't stacked on top of it.

---

## [0.3.0-rc.2] — 2026-05-19

Second release candidate. Phases 3c and 3d landed on top of rc.1.

### Removed

- **HTTPS transport entirely.** `sync::server`, `sync::client`, `sync::tls` modules deleted; `axum`, `axum-server`, `tower`, `tower-http`, `reqwest`, `rcgen`, `rustls-pemfile` Cargo deps dropped.
- `peers.url` and `peers.cert_fingerprint` schema columns dropped (migration 007).
- `DiscoveredPeer.url` / `DiscoveredPeer.cert_fingerprint`, `PeerView.url`, `DeviceInfo.{sync_port, sync_url_hint}`, `AddPeerInput.{url, cert_fingerprint}` — all gone. The UI no longer collects URLs or fingerprints anywhere.
- `ping_peer_iroh` command merged into the single `ping_peer`.

### Added

- **Pair handshake over iroh** — new `klaxon/pair/0` ALPN with `sync::pair_handler` mirroring the old HTTPS handshake (SAS code, user Approve/Decline, oneshot decision channel).
- **Pairing tickets** — replaces the manual "Add Peer" form. New `Pairing ticket` button in Sync settings opens a modal with the device's NodeId rendered as a QR code (klaxon-amber on near-black, 240px) plus the base32 string with a Copy button. A "Pair from a ticket" input in the same modal accepts a pasted ticket and starts the standard SAS handshake.
- **NodeId-based SAS.** `confirmation_code` now derives the 6-digit pairing code from both peers' NodeIds instead of their `device_id`s. Lets ticket pairing work without knowing the responder's `device_id` up front.
- `qrcode` npm dep for client-side QR generation.

### Changed

- `start_pair_with` Tauri command drops its `peer_id` argument — the peer's `device_id` is now learned from `PairAck`, not required up front.
- `klaxon://pair-progress` event payload: `peer_id` field renamed to `peer_node_id`.

---

## [0.3.0-rc.1] — 2026-05-19

First release candidate of the v0.3 iroh transport. Cross-network sync via iroh's QUIC + relay network; LAN HTTPS fallback retained for pairs that haven't re-paired since the upgrade.

### Added

- **iroh transport** for cross-network sync.
  - Each device generates and persists a 32-byte Ed25519 secret key on first run (`klaxon-iroh-secret.bin` in the app data dir). The matching public key is the device's stable `NodeId`.
  - Endpoint is bound on app start with `iroh::presets::N0` — uses n0's public relay network for hole-punching and address discovery.
  - `klaxon/sync/0` ALPN with a length-prefixed `postcard` RPC envelope: `Ping`, `Pull{since}`, `Push(ChangeSet)`. Auth is the per-pair shared secret carried inside the envelope.
- **Pair handshake carries node_id.** `PairRequest` and `PairResponse` gained optional `initiator_iroh_node_id` / `responder_iroh_node_id` fields. Both sides persist the other's NodeId on the new `peers.iroh_node_id` column (migration 006).
- **mDNS TXT records now include `nid`** (the device's iroh NodeId) so LAN-discovered peers carry their NodeId from the start.
- **Sync task auto-selects transport per peer.** If the peer has an `iroh_node_id` and our local endpoint is up, sync rides iroh; otherwise it falls back to the v0.2 HTTPS path. The per-tick debug log records which transport was used.
- **Debug `Ping (iroh)` action** in the Sync settings, next to the existing HTTPS Ping. Appears only for peers paired on v0.3+.

### Changed

- **Internal refactor:** the per-RPC logic (Ping / Pull / Push) lives in a new transport-agnostic `sync::ops` module. Both the HTTPS server and the iroh ProtocolHandler dispatch into it — single source of truth.
- **iroh log verbosity dialed down.** `env_logger` filter explicitly silences `iroh::*` and `iroh::net_report` span-entry events so the terminal stays useful for app debugging.

### Known limitations

- v0.2 peers won't sync via iroh until both sides re-pair. The HTTPS path keeps them working in the meantime.
- The end-to-end iroh RPC test is currently disabled on Windows due to a STATUS_ENTRYPOINT_NOT_FOUND when `iroh::Endpoint::bind` is reachable from `#[cfg(test)]`. Production builds are unaffected; documented at the top of `sync/iroh_handler.rs`.
- No QR-code or ticket-string pairing yet — cross-network bootstrap still requires the first pair to happen on the same LAN.

---

## [Unreleased] — 0.2.0-dev

Tagged release pending: cross-device sync needs to be validated on a second physical machine before `v0.2.0`.

### Added

- **LAN sync** between paired devices on the same network.
  - Embedded HTTPS server (axum + rustls) on port 7124 by default.
  - mDNS auto-discovery — devices announce themselves as `_klaxon._tcp.local.` and browse for others.
  - Tap-to-pair handshake with a 6-digit confirmation code shown identically on both screens.
  - TLS with self-signed certs; SHA-256 fingerprints exchanged via mDNS + the pair body and pinned per peer.
  - Per-pair shared-secret bearer auth on top of TLS.
  - Background sync task every 20 s: last-write-wins delta sync by `updated_at`, with tombstones for deletes.
  - Dismiss / snooze / complete on one paired device cancels the local alert on every other paired device once the change propagates.
- **Task reminders** — a "silent" flag turns a reminder into a to-do item that appears in the list but never rings. New `Tasks` channel in the sidebar.
- **Calendar view** — month grid with prev/next/today nav, reminder pills, today highlight, dim past/out-of-month cells.
- **Right-click on a calendar cell** opens a context menu (`Make Reminder` / `Make Task`) that pre-fills the editor's date.
- **Text search** (`Ctrl+F`) — slide-down search row filters by title and description.
- **Sort order** preference in System Config (oldest → newest, newest → oldest).
- **Per-priority tone picker** — choose between Klaxon, Chime, Siren, Pulse, with a Preview button.
- **Configurable global hotkey** with a "press to record" widget in Settings.
- **Multi-monitor aware alert positioning** — popup and fullscreen alerts appear on the monitor that contains the main window.
- **Collapsible Settings sections** — all sections start collapsed; click a header to expand the one you're editing.
- **Smooth LED animations** — brand light and scheduler-active indicator now breathe instead of stuttering.
- **Effective-time display** — snoozed reminders show their next-fire time in the list and calendar with a `⏱ snoozed` badge, so the countdown lines up with what you see.
- **Rang badge** — fired and dismissed reminders stay in the active list with a small `● rang` badge instead of vanishing.
- **Delete key on a focused reminder** removes it (no confirm, matching the row's `×` button).
- **CHANGELOG.md** (this file).

### Changed

- **Sidebar nav** condensed to four primary modes (`Reminders`, `Tasks`, `Calendar`, `Completed`). Time filters (`Today`, `Upcoming`, `Recurring`, `All`) moved into the top bar as chips that apply to the Reminders and Tasks modes.
- **State semantics clarified.** `Fired` and `Dismissed` no longer count as "done" — they stay in the active list so the user can come back to them.
- **Dismiss on recurring reminders no longer kills the series.** Previously `dismiss_reminder` set state to `Dismissed` unconditionally, which clobbered the scheduler's rescheduled `Pending` state and prevented future occurrences from firing. Now Dismiss is "stop the audio, no state change" for items the scheduler is still going to ring.
- **Editor reseeds form state every time it opens** (previously, reopening "New Reminder" twice would keep the previous title).
- **CPU-aware ticker.** The 1 Hz now-tick is paused when the window is hidden and slowed to 30 s when the soonest countdown is >1 day away. Brings the `WebView2: Klaxon` process close to zero CPU when running invisibly.
- **URL scheme** for sync changed from `http://` to `https://`; mDNS announces include a `fp` TXT record with the cert fingerprint.

### Migration

Schema migrations applied automatically on startup:

- `002` — added `peers` and `tombstones` tables, dropped placeholder `sync_state`.
- `003` — added `peers.cert_fingerprint`.
- `004` — added `reminders.silent`.

Existing peer rows from a pre-TLS DB will have `cert_fingerprint = NULL`; sync to those peers fails fast with a clear "re-pair the device" message. There are no production v0.2-dev users yet, so this is benign.

---

## [0.1.0] — 2026-05-06

### Added

- **Single-device reminder app.**
- Three priority tiers with distinct alert behaviors:
  - **Low** — native OS toast (fire-and-forget).
  - **Normal** — always-on-top corner popup with a repeating two-tone alarm.
  - **High** — fullscreen window with an urgent escalating tone, demands dismissal.
- Persistent alerts — configurable repeat count + interval per priority tier.
- Snooze presets (5 / 15 / 60 min) and a custom-duration picker in the alert.
- Recurring reminders: daily, weekdays (Mon–Fri), every-N-seconds, monthly. 9 unit tests covering `recurrence::next_after` including DST and the 28-day month clamp.
- System tray with quick-add, close-to-tray (X hides the window instead of quitting), single-instance enforcement.
- Autostart on login (toggle in Settings).
- Configurable global hotkey (default `Ctrl+Alt+N`) + in-app `Ctrl+N`.
- Settings panel: repeat count + interval per priority, autostart, hotkey, data-folder reveal.
- SQLite persistence with UUID primary keys (sync-ready from day one).
- Migration system.
- NSIS + MSI installers via `npm run tauri build`.

[Unreleased]: https://github.com/willherr72/Klaxon/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/willherr72/Klaxon/releases/tag/v0.1.0
