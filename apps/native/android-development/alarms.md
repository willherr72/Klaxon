# Android Development reminder alarms

The Android Development planner offers **Enable Android reminders** after native sign-in, workspace confirmation and a matching installation binding. The disposable emulator fixture provisions the sealed binding and claim ledger on a fresh installation. It creates a non-exportable RSA signing key in Android Keystore and registers the public key with the existing trusted pairing mutation. Production pairing remains open.

Enable reminders in the foreground and allow Android notifications if prompted. Each foreground session starts with reminders off. The control shows that it is checking access until Android confirms the current grant and permission. If owner approval changes, the planner tells the owner to re-pair the installation.

The planner subscribes to the version-2 schedule for the sealed device and subscription. Subscription updates can withdraw an assignment. A protected native read authorizes arming it. When an alarm fires, the controller issues a new challenge. The connected planner must return that challenge, and a native read started after confirmation must still authorize the occurrence before the callback can claim it. Edits to other occurrences can be combined into a later read without postponing this callback. Pausing the Activity, losing the planner connection, or signing out discards the session and its alarms.

The adapter uses a process-bound, inexact `AlarmManager.set` listener. Android can batch or drop it when the app is idle, cached, killed or restarted. There is no exact-time or reboot guarantee. Callbacks arriving five minutes or more after the trigger are discarded, matching the server delivery window. A callback within the window rechecks its live scope, OS notification settings and current schedule token. Posting follows a successful durable file claim. A crash or permission change between claim and display can therefore lose a reminder.

## Delivery history

Delivery history shows **Android reported a posted notification** when the app finds the exact tag and ID in Android's active notifications after posting. The receipt carries Android's post time. It says nothing about whether a person saw or opened the notification. A crash, immediate dismissal or permission change can leave a genuine post without a report. The scheduling ledger alone cannot establish a post.

The planner stores up to 64 signed pending reports in a separate Keystore-sealed no-backup slot. A full or unavailable slot can lose new reports. An opted-in, connected foreground session retries one report at a time with a delay of two seconds up to one minute on transport failure. The backend checks the signed-in owner, current installation approval, exact assignment and signature before storing the acknowledgment. A repeated report returns the original sync time.

## Offline emulator check

On the API 36 emulator, withdrawing Android notification permission killed the armed app process and cleared its notification. Restoring permission left scheduling off until the user enabled reminders again. On the passing run, Android posted the next assigned reminder 33.190 seconds after the requested trigger. The smoke checks the five-minute eligibility window. This observation illustrates Android's inexact scheduling and supplies no upper bound on OS latency.

With the cached Android Development prerequisites, run `node apps/native/smoke/android-planner-reminders.mjs` for the packaged planner test. It uses a disposable loopback Convex backend, a synthetic owner, and an isolated emulator. The fixture signs a separate test APK to provision the sealed binding, then removes that APK before testing foreground permission and delivery.

Set `KLAXON_ANDROID_FIXTURE_JAVA` to a cached JDK 17 on the Windows Android builder and run `node apps/native/smoke/android-alarms.mjs` from the repository root. Run it separately from the other Android smoke drivers, which use the same emulator port. The driver builds and signs disposable copies, installs the target and test APKs in a new offline API 36 x86_64 AVD, and reads `NotificationManager.getActiveNotifications()` inside the target process. The normal app has no reminder test intent or command.

The positive case waits for an OS alarm, dismisses its one generic notification, then replays the same listener. Edit and release cases replay the previously registered listener after its due time. Scope loss, consent loss, deletion of the channel and receipt-file loss let the actual alarm run. Another case revokes Android's notification permission after arming. The next process checks past the due time and attempts a fresh assignment while permission is denied. The death case kills an armed process, starts a fresh process without any adapter and checks past the old due time. The host checks the receipt length between phases.
