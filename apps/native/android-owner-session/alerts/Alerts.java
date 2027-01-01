package dev.klaxon.v2.alerts;

import android.Manifest;
import android.app.Activity;
import android.app.ActivityManager;
import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.service.notification.StatusBarNotification;
import android.webkit.WebView;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import dev.klaxon.v2.alerts.AlertBook.Check;
import dev.klaxon.v2.alerts.AlertBook.Item;
import dev.klaxon.v2.alerts.AlertBook.Level;
import dev.klaxon.v2.alerts.AlertBook.Shown;
import dev.klaxon.v2.ownercandidate.R;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.lang.ref.WeakReference;
import java.text.DateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.UUID;

/**
 * Reminder alerts on Android.
 *
 * The planner's page hands over what is coming up. From then on Android itself wakes this app at the next reminder's
 * time, also when the app is closed or the phone has restarted: an exact alarm reaches {@link AlertReceiver}, which
 * posts the notification from the saved book and arms the alarm after it. The notification's Snooze and Done act at
 * once, without the app, and wait in the book until the planner's page is next open to pass them on.
 *
 * While the planner is closed the book can go stale: a reminder answered on the computer would still ring here. So
 * when the planner hands over a read-only key, the phone reads its plan from the server again before it rings, and
 * from time to time while it has one ({@link #ACTION_CHECK}), which takes down the alerts of reminders that no longer
 * ring and adds the ones made elsewhere. Without a connection the phone rings from the book as before.
 *
 * Titles and descriptions never go to a log.
 */
public final class Alerts {
    static final String ACTION_RING = "dev.klaxon.v2.alerts.RING";
    static final String ACTION_SNOOZE = "dev.klaxon.v2.alerts.SNOOZE";
    static final String ACTION_DONE = "dev.klaxon.v2.alerts.DONE";
    static final String ACTION_OPEN = "dev.klaxon.v2.alerts.OPEN";
    static final String ACTION_BRIEFING_CHECK = "dev.klaxon.v2.alerts.BRIEFING_CHECK";
    private static final String OPEN_BRIEFING = "dev.klaxon.v2.alerts.OPEN_BRIEFING";
    private static final String EXTRA_DAY = "dev.klaxon.v2.alerts.day";
    private static final String BRIEFING = "klaxon-planner-briefing";
    static final String ACTION_CHECK = "dev.klaxon.v2.alerts.CHECK";
    private static final String EXTRA_SCOPE = "dev.klaxon.v2.alerts.scope";
    private static final String EXTRA_REMINDER = "dev.klaxon.v2.alerts.reminder";
    private static final String EXTRA_AT = "dev.klaxon.v2.alerts.at";
    private static final String QUIET = "klaxon-planner-quiet";
    private static final String NORMAL = "klaxon-planner-normal";
    private static final String URGENT = "klaxon-planner-urgent";
    private static final String TAG = "klaxon-reminder";
    /** A test alert belongs to no account and no reminder; its buttons only take it down. */
    private static final String TEST = "test";
    private static final long SNOOZE_MS = 10 * 60_000L;
    private static final int RING_REQUEST = 1;
    private static final int CHECK_REQUEST = 2;
    private static final int BRIEFING_REQUEST = 3;
    /** How often the phone reads its plan while an alert is up, and otherwise. Android may run either later. */
    private static final long CHECK_SHOWN_MS = 15 * 60_000L;
    private static final long CHECK_IDLE_MS = 60 * 60_000L;
    /** A receiver has ten seconds; the read must leave time to ring. */
    private static final int CONNECT_TIMEOUT_MS = 4_000;
    private static final int READ_TIMEOUT_MS = 4_000;
    private static final int MAX_PLAN_BYTES = 1024 * 1024;
    private static final int PERMISSION_REQUEST = 4127;
    private static final ObjectMapper JSON = new ObjectMapper();
    private static WeakReference<WebView> planner = new WeakReference<>(null);

    private Alerts() {}

    private static AlertStore store(Context app) {
        return new AlertStore(new File(app.getNoBackupFilesDir(), "alerts"));
    }

    private record Due(String scope, List<Item> items, long next) {}

    // ---- Ringing ----

    /**
     * Posts a notification for everything that is due and has not rung, then arms the alarm for the reminder after.
     * Run by the alarm, after a restart, when the clock is changed, when the planner hands over a plan and when the
     * app comes to the front.
     */
    static void refresh(Context context) {
        Context app = context.getApplicationContext();
        long now = System.currentTimeMillis();
        // While Android does not let this app notify, nothing is marked as rung: it rings once that is allowed.
        boolean allowed = app.getSystemService(NotificationManager.class).areNotificationsEnabled();
        Due due = store(app).change(book -> new Due(book.scope, allowed ? book.takeDue(now) : List.of(), book.nextAt(now)));
        for (Item item : due.items()) post(app, due.scope(), item);
        arm(app, due.next());
        armCheck(app);
        refreshBriefing(app, now, allowed);
    }

    /**
     * What Android's wake-ups run (a reminder's time, a check, a restart, a clock change): read the plan from the
     * server when the phone can, then ring from the book. Off the main thread, within the receiver's time.
     */
    static void wake(Context context, BroadcastReceiver.PendingResult pending, boolean briefingOnly) {
        Context app = context.getApplicationContext();
        new Thread(() -> {
            try {
                pull(app, briefingOnly);
            } catch (RuntimeException unavailable) {
                // The book rings as it is.
            }
            try {
                // Do not move the reminder sync alarm forward on each morning check.
                if (briefingOnly) refreshBriefing(app, System.currentTimeMillis(),
                    app.getSystemService(NotificationManager.class).areNotificationsEnabled());
                else refresh(app);
            } catch (RuntimeException unavailable) {
                // A book that could not be read or saved: the next alarm or opening tries again.
            } finally {
                pending.finish();
            }
        }, "klaxon-alerts").start();
    }

    private record Pull(String scope, Check check, boolean briefings) {}

    /**
     * Reads the plan from the server with the planner's key and takes it into the book. A refused key is dropped, so
     * the phone stops asking until the planner hands over a new one. Any other failure leaves the book as it is.
     */
    static void pull(Context app, boolean briefingOnly) {
        Pull pull = store(app).change(book -> {
            if (!book.checking()) return null;
            boolean needsBriefing = book.needsBriefing(System.currentTimeMillis());
            if (briefingOnly && !needsBriefing) return null;
            return new Pull(book.scope, book.check, needsBriefing);
        });
        if (pull == null) return;
        String plan;
        try {
            HttpURLConnection connection = (HttpURLConnection) new URL(pull.check().url()).openConnection();
            try {
                connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
                connection.setReadTimeout(READ_TIMEOUT_MS);
                connection.setUseCaches(false);
                connection.setInstanceFollowRedirects(false);
                connection.setRequestMethod("POST");
                connection.setRequestProperty("Authorization", "Bearer " + pull.check().key());
                if (pull.briefings()) connection.setRequestProperty("X-Klaxon-Briefing", briefingOnly ? "only" : "include");
                connection.setDoOutput(true);
                connection.setFixedLengthStreamingMode(0);
                try (OutputStream out = connection.getOutputStream()) {
                    out.flush();
                }
                int status = connection.getResponseCode();
                if (status == 401) {
                    store(app).change(book -> {
                        if (pull.check().equals(book.check)) {
                            book.check = null;
                            book.briefing = null;
                        }
                        return null;
                    });
                    return;
                }
                if (status != 200) return;
                plan = read(connection.getInputStream());
            } finally {
                connection.disconnect();
            }
        } catch (Exception offline) {
            return;
        }
        if (plan == null) return;
        String body = plan;
        List<Shown> gone = store(app).change(book -> {
            if (!pull.scope().equals(book.scope) || !pull.check().equals(book.check)) return List.of();
            if (!briefingOnly) return book.pulled(body);
            book.pulledBriefing(body);
            return List.of();
        });
        // Answered or moved elsewhere while the planner was closed: its notification here comes down.
        for (Shown entry : gone) takeDown(app, entry.item().reminder());
    }

    private static String read(InputStream in) throws Exception {
        try (in) {
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            for (int count; (count = in.read(buffer)) > 0; ) {
                if (body.size() + count > MAX_PLAN_BYTES) return null;
                body.write(buffer, 0, count);
            }
            return body.toString(StandardCharsets.UTF_8.name());
        }
    }

    /**
     * Arms the next read of the plan: soon while one of this app's reminder alerts is up, rarely otherwise, and not at
     * all while the phone holds no key. Not a wake-up: an asleep phone reads it when it next wakes.
     */
    private static void armCheck(Context app) {
        AlarmManager alarms = app.getSystemService(AlarmManager.class);
        PendingIntent check = PendingIntent.getBroadcast(app, CHECK_REQUEST,
            new Intent(app, AlertReceiver.class).setAction(ACTION_CHECK), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        if (!store(app).change(AlertBook::checking)) {
            alarms.cancel(check);
            return;
        }
        boolean up = false;
        try {
            for (StatusBarNotification notification : app.getSystemService(NotificationManager.class).getActiveNotifications()) {
                up |= TAG.equals(notification.getTag());
            }
        } catch (RuntimeException unavailable) {
            up = true;
        }
        alarms.set(AlarmManager.RTC, System.currentTimeMillis() + (up ? CHECK_SHOWN_MS : CHECK_IDLE_MS), check);
    }

    private static boolean exactAllowed(AlarmManager alarms) {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.S || alarms.canScheduleExactAlarms();
    }

    private static void arm(Context app, long next) {
        AlarmManager alarms = app.getSystemService(AlarmManager.class);
        PendingIntent ring = PendingIntent.getBroadcast(app, RING_REQUEST,
            new Intent(app, AlertReceiver.class).setAction(ACTION_RING), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        if (next < 0) {
            alarms.cancel(ring);
            return;
        }
        try {
            // Exact, and allowed while the phone is idle: the reminder rings at its minute with the screen off.
            if (exactAllowed(alarms)) alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next, ring);
            else alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next, ring);
        } catch (SecurityException withdrawn) {
            // Exact alarms were turned off between the check and the call. Android may then ring some minutes late.
            alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next, ring);
        }
    }

    private static String channel(Level level) {
        return level == Level.URGENT ? URGENT : level == Level.NORMAL ? NORMAL : QUIET;
    }

    /**
     * One notification category for each kind of alert, so the owner can change each one's sound in Android's
     * settings. Creating a category that exists changes nothing the owner has set.
     */
    private static void ensureChannels(Context app) {
        NotificationChannel quiet = new NotificationChannel(QUIET, "Low priority reminders", NotificationManager.IMPORTANCE_LOW);
        quiet.setDescription("Shown in the notification shade without a sound.");
        NotificationChannel normal = new NotificationChannel(NORMAL, "Reminders", NotificationManager.IMPORTANCE_DEFAULT);
        normal.setDescription("Normal priority reminders, with the notification sound.");
        normal.enableVibration(true);
        NotificationChannel urgent = new NotificationChannel(URGENT, "High priority reminders", NotificationManager.IMPORTANCE_HIGH);
        urgent.setDescription("High and urgent reminders: shown over what you are doing, with the alarm sound.");
        urgent.enableVibration(true);
        Uri alarm = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
        if (alarm != null) {
            urgent.setSound(alarm, new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
        }
        NotificationChannel briefing = new NotificationChannel(BRIEFING, "Daily briefing", NotificationManager.IMPORTANCE_DEFAULT);
        briefing.setDescription("A single notification when Dot’s daily briefing is ready.");
        List<NotificationChannel> channels = List.of(quiet, normal, urgent, briefing);
        // On a locked screen Android shows the reminder's text only if the owner lets notifications show their content there.
        for (NotificationChannel channel : channels) channel.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
        app.getSystemService(NotificationManager.class).createNotificationChannels(channels);
    }

    private static Intent target(Context app, String action, String scope, Item item) {
        // The data makes each reminder's intents distinct, so one notification's buttons never act on another's.
        return new Intent(app, AlertReceiver.class).setAction(action)
            .setData(Uri.fromParts("klaxon-alert", item.reminder(), String.valueOf(item.at())))
            .putExtra(EXTRA_SCOPE, scope).putExtra(EXTRA_REMINDER, item.reminder()).putExtra(EXTRA_AT, item.at());
    }

    private static void post(Context app, String scope, Item item) {
        ensureChannels(app);
        Level level = Level.of(item.priority());
        int id = item.reminder().hashCode();
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        Intent open = app.getPackageManager().getLaunchIntentForPackage(app.getPackageName());
        if (open == null) return;
        Intent details = target(app, ACTION_OPEN, scope, item);
        open.setAction(ACTION_OPEN).setData(details.getData()).putExtras(details)
            .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        String time = DateFormat.getTimeInstance(DateFormat.SHORT).format(new Date(item.at()));
        String text = item.description() == null ? "Due " + time : item.description();
        Notification.Builder hidden = new Notification.Builder(app, channel(level)).setSmallIcon(R.drawable.ic_klaxon_alert)
            .setContentTitle(level == Level.URGENT ? "Urgent reminder" : "Reminder").setContentText("Unlock to see it")
            .setWhen(item.at()).setShowWhen(true);
        Notification.Builder builder = new Notification.Builder(app, channel(level)).setSmallIcon(R.drawable.ic_klaxon_alert)
            .setColor(0xFF0E6A73)
            .setContentTitle(item.title()).setContentText(text)
            .setWhen(item.at()).setShowWhen(true)
            .setCategory(level == Level.URGENT ? Notification.CATEGORY_ALARM : Notification.CATEGORY_REMINDER)
            .setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(hidden.build())
            .setAutoCancel(true)
            .setContentIntent(PendingIntent.getActivity(app, id, open, flags))
            .addAction(new Notification.Action.Builder(null, "Snooze 10 min",
                PendingIntent.getBroadcast(app, id, target(app, ACTION_SNOOZE, scope, item), flags)).build())
            .addAction(new Notification.Action.Builder(null, "Done",
                PendingIntent.getBroadcast(app, id, target(app, ACTION_DONE, scope, item), flags)).build());
        if (item.description() != null) builder.setStyle(new Notification.BigTextStyle().bigText(item.description()));
        app.getSystemService(NotificationManager.class).notify(TAG, id, builder.build());
    }

    private static void takeDown(Context app, String reminder) {
        app.getSystemService(NotificationManager.class).cancel(TAG, reminder.hashCode());
    }

    private record BriefingState(String scope, AlertBook.Briefing due, boolean keep, long next) {}

    // A distinct channel, tag and alarm keep the briefing independent of
    // reminder priorities, Snooze, Done and the next exact reminder alarm.
    private static synchronized void refreshBriefing(Context app, long now, boolean allowed) {
        NotificationManager manager = app.getSystemService(NotificationManager.class);
        NotificationChannel channel = manager.getNotificationChannel(BRIEFING);
        boolean available = allowed && (channel == null || channel.getImportance() != NotificationManager.IMPORTANCE_NONE);
        BriefingState state = store(app).change(book -> new BriefingState(book.scope,
            available ? book.takeBriefing(now) : null, available && book.hasBriefing(now),
            available ? book.nextBriefingCheck(now) : -1));
        AlarmManager alarms = app.getSystemService(AlarmManager.class);
        PendingIntent check = PendingIntent.getBroadcast(app, BRIEFING_REQUEST,
            new Intent(app, AlertReceiver.class).setAction(ACTION_BRIEFING_CHECK),
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        if (state.next() < 0) alarms.cancel(check);
        else alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, state.next(), check);
        if (!state.keep()) manager.cancel(BRIEFING, 0);
        AlertBook.Briefing brief = state.due();
        if (brief == null) return;
        try {
            ensureChannels(app);
            Intent open = app.getPackageManager().getLaunchIntentForPackage(app.getPackageName());
            if (open == null) throw new IllegalStateException("launch");
            open.setAction(OPEN_BRIEFING).setData(Uri.fromParts("klaxon-briefing", brief.day(), null))
                .putExtra(EXTRA_SCOPE, state.scope()).putExtra(EXTRA_DAY, brief.day())
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            Notification notification = new Notification.Builder(app, BRIEFING).setSmallIcon(R.drawable.ic_klaxon_alert)
                .setColor(0xFF0E6A73).setContentTitle("Your daily briefing is ready")
                .setContentText("Tap to read today’s plan from Dot.")
                .setCategory(Notification.CATEGORY_STATUS).setVisibility(Notification.VISIBILITY_PRIVATE)
                .setAutoCancel(true).setTimeoutAfter(brief.expiresAt() - now)
                .setContentIntent(PendingIntent.getActivity(app, BRIEFING_REQUEST, open,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE)).build();
            manager.notify(BRIEFING, 0, notification);
        } catch (RuntimeException unavailable) {
            store(app).change(book -> {
                if (state.scope().equals(book.scope)) book.missedBriefing(brief.day());
                return null;
            });
        }
    }

    // ---- Answers ----

    /** Snooze or Done on a notification: applied here at once and kept for the planner, with or without the app. */
    static void answer(Context context, Intent intent) {
        Context app = context.getApplicationContext();
        String scope = intent.getStringExtra(EXTRA_SCOPE);
        String reminder = intent.getStringExtra(EXTRA_REMINDER);
        long at = intent.getLongExtra(EXTRA_AT, Long.MIN_VALUE);
        if (scope == null || reminder == null || at == Long.MIN_VALUE) return;
        takeDown(app, reminder);
        boolean snooze = ACTION_SNOOZE.equals(intent.getAction());
        Long until = snooze ? Long.valueOf(System.currentTimeMillis() + SNOOZE_MS) : null;
        String kind = snooze ? "snooze" : ACTION_DONE.equals(intent.getAction()) ? "done" : "open";
        store(app).change(book -> book.answer(scope, reminder, at, kind, until, UUID.randomUUID().toString()));
        refresh(app);
        tellPlanner();
    }

    /** A notification was tapped: the planner, now opening, shows that reminder. */
    public static void opened(Activity activity, Intent intent) {
        if (intent == null) return;
        if (OPEN_BRIEFING.equals(intent.getAction())) {
            store(activity).change(book -> book.openBriefing(intent.getStringExtra(EXTRA_SCOPE), intent.getStringExtra(EXTRA_DAY),
                System.currentTimeMillis(), UUID.randomUUID().toString()));
            tellPlanner();
        } else if (ACTION_OPEN.equals(intent.getAction())) {
            answer(activity, intent);
        } else return;
        // The tap belongs to this start of the Activity. Do not replay it from the task's history.
        intent.setAction(Intent.ACTION_MAIN);
        intent.setData(null);
        intent.replaceExtras((Bundle) null);
    }

    /** The planner's page, for telling it that answers wait or the phone's settings changed. */
    public static void attach(WebView view) {
        planner = new WeakReference<>(view);
    }

    /** Back in front: what Android allows may have changed in its settings, and something may have come due. */
    public static void resumed(Activity activity) {
        refresh(activity);
        tellPlanner();
    }

    private static void tellPlanner() {
        WebView view = planner.get();
        if (view == null) return;
        view.post(() -> view.evaluateJavascript("if (window.top === window && location.origin === 'http://tauri.localhost') "
            + "window.dispatchEvent(new Event('klaxon-native-alerts'))", null));
    }

    // ---- The planner's requests ----

    private static String state(Context app) {
        NotificationManager notifications = app.getSystemService(NotificationManager.class);
        boolean granted = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
            || app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
        boolean[] saved = store(app).change(book -> new boolean[] { book.enabled, book.asked, book.briefings });
        ensureChannels(app);
        boolean categoryOff = false;
        for (String id : new String[] { QUIET, NORMAL, URGENT }) {
            NotificationChannel channel = notifications.getNotificationChannel(id);
            categoryOff |= channel != null && channel.getImportance() == NotificationManager.IMPORTANCE_NONE;
        }
        ObjectNode state = JSON.createObjectNode();
        state.put("enabled", saved[0]);
        state.put("briefings", saved[2]);
        NotificationChannel briefing = notifications.getNotificationChannel(BRIEFING);
        state.put("briefingBlocked", briefing != null && briefing.getImportance() == NotificationManager.IMPORTANCE_NONE);
        state.put("notifications", !granted && !saved[1] ? "unasked" : notifications.areNotificationsEnabled() ? "granted" : "denied");
        state.put("categoryOff", categoryOff);
        state.put("exactAlarms", exactAllowed(app.getSystemService(AlarmManager.class)));
        state.put("batteryUnrestricted", app.getSystemService(PowerManager.class).isIgnoringBatteryOptimizations(app.getPackageName()));
        state.put("backgroundRestricted", Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
            && app.getSystemService(ActivityManager.class).isBackgroundRestricted());
        return state.toString();
    }

    /** Asks Android for what blocks alerts, or opens the settings screen where the owner can allow it. */
    private static void fix(Activity activity, String what) {
        Uri app = Uri.fromParts("package", activity.getPackageName(), null);
        Intent settings;
        switch (what) {
            case "notifications" -> {
                boolean granted = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
                    || activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
                boolean asked = store(activity).change(book -> {
                    boolean before = book.asked;
                    book.asked = true;
                    return before;
                });
                // Android shows its own question the first time, and again only while it says a reason may be shown.
                if (!granted && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                        && (!asked || activity.shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS))) {
                    activity.requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, PERMISSION_REQUEST);
                    return;
                }
                settings = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, activity.getPackageName());
            }
            case "exactAlarms" -> settings = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                ? new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, app) : new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, app);
            case "battery" -> settings = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, app);
            default -> throw new IllegalArgumentException("fix");
        }
        try {
            activity.startActivity(settings);
        } catch (RuntimeException missing) {
            // Some phones lack the direct screen; the app's own settings page has every switch.
            activity.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, app));
        }
    }

    private static String text(String payload) throws Exception {
        JsonNode node = JSON.readTree(payload == null ? "null" : payload);
        if (node == null || !node.isTextual()) throw new IllegalArgumentException("text");
        return node.textValue();
    }

    /**
     * The planner's one command. Every answer is JSON: the phone's state, the waiting answers, or null.
     * Runs off the main thread; what must happen on it is posted there.
     */
    static String handle(Activity activity, String action, String payload) throws Exception {
        Context app = activity.getApplicationContext();
        switch (action) {
            case "sync" -> {
                if (payload == null) throw new IllegalArgumentException("plan");
                List<Shown> gone = store(app).change(book -> book.sync(payload));
                // A reminder answered or moved on another device: its notification here comes down.
                for (Shown entry : gone) takeDown(app, entry.item().reminder());
                refresh(app);
                return "null";
            }
            case "take" -> {
                return store(app).change(AlertBook::actionsJson);
            }
            case "settle" -> {
                List<String> keys = new ArrayList<>();
                for (JsonNode key : JSON.readTree(payload == null ? "[]" : payload)) keys.add(key.asText());
                store(app).change(book -> {
                    book.settle(keys);
                    return null;
                });
                return "null";
            }
            case "state" -> {
                return state(app);
            }
            case "set" -> {
                JsonNode change = JSON.readTree(payload == null ? "null" : payload);
                if (change != null && change.isObject() && change.size() == 1 && change.path("briefings").isBoolean()) {
                    store(app).change(book -> {
                        book.briefings = change.get("briefings").booleanValue();
                        return null;
                    });
                    refresh(app);
                    return state(app);
                }
                if (change == null || !change.isObject() || change.size() != 1 || !change.path("enabled").isBoolean()) {
                    throw new IllegalArgumentException("set");
                }
                boolean enabled = change.get("enabled").booleanValue();
                List<Shown> up = store(app).change(book -> {
                    book.enabled = enabled;
                    List<Shown> shown = new ArrayList<>(book.shown);
                    if (!enabled) book.shown.clear();
                    return shown;
                });
                if (!enabled) for (Shown entry : up) takeDown(app, entry.item().reminder());
                refresh(app);
                return state(app);
            }
            case "test" -> {
                String level = text(payload);
                String priority = switch (level) {
                    case "quiet" -> "low";
                    case "normal" -> "normal";
                    case "urgent" -> "high";
                    default -> throw new IllegalArgumentException("level");
                };
                if (!store(app).change(book -> book.enabled)) throw new IllegalStateException("off");
                post(app, TEST, new Item(TEST, TEST, 1, "Test alert", "This is how a reminder of this priority arrives on this phone.",
                    priority, System.currentTimeMillis(), false));
                return "null";
            }
            case "fix" -> {
                String what = text(payload);
                activity.runOnUiThread(() -> {
                    try {
                        fix(activity, what);
                    } catch (RuntimeException unavailable) {
                        // Nothing could be opened; the page still shows what is blocked.
                    }
                });
                return "null";
            }
            default -> throw new IllegalArgumentException("action");
        }
    }
}
