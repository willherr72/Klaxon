package dev.klaxon.v2.androiddevelopment;

import android.Manifest;
import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import java.io.File;
import java.util.HashMap;
import java.util.Map;
import java.util.Objects;
import java.util.function.Supplier;
import java.util.function.BiConsumer;
import java.util.function.ObjLongConsumer;
import static dev.klaxon.v2.androiddevelopment.ReminderSchedule.*;

/** One live session, serialized on the main looper. A listener alarm cannot restart the process. */
final class AndroidReminderAlarms implements AutoCloseable {
    static final String CHANNEL = "klaxon-development-reminders";
    static final String RECEIPTS = "native-reminder-fire-receipts-v1";
    private final Context context;
    private final AlarmManager alarms;
    private final NotificationManager notifications;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Map<Alarm, AlarmManager.OnAlarmListener> listeners = new HashMap<>();
    private final Scope scope;
    private final Supplier<Scope> authorizedScope;
    private final ObjLongConsumer<Alarm> posted;
    final ReminderSchedule schedule;
    private boolean closed;

    // The session owner supplies its current authenticated, opted-in, foreground-consented scope.
    // It must return null after disconnection/loss of authority and close on session replacement.
    AndroidReminderAlarms(Context context, Scope scope, Supplier<Scope> authorizedScope) {
        this(context, scope, authorizedScope, (alarm, deliver) -> deliver.run(), (alarm, postedAt) -> {});
    }

    AndroidReminderAlarms(Context context, Scope scope, Supplier<Scope> authorizedScope,
                         BiConsumer<Alarm, Runnable> confirmDelivery, ObjLongConsumer<Alarm> posted) {
        requireMain();
        this.context = context.getApplicationContext();
        this.scope = Objects.requireNonNull(scope);
        this.authorizedScope = Objects.requireNonNull(authorizedScope);
        this.posted = posted;
        alarms = context.getSystemService(AlarmManager.class);
        notifications = context.getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26 && scope.equals(authorizedScope.get())) {
            notifications.createNotificationChannel(new NotificationChannel(CHANNEL, "Klaxon reminders",
                    NotificationManager.IMPORTANCE_DEFAULT));
        }
        File home = Objects.requireNonNull(context.getNoBackupFilesDir());
        schedule = new ReminderSchedule(new AlarmSink() {
            public void plan(Alarm alarm) {
                AlarmManager.OnAlarmListener listener = () -> confirmDelivery.accept(alarm, () -> deliver(alarm));
                listeners.put(alarm, listener);
                alarms.set(AlarmManager.RTC_WAKEUP, alarm.occurrence().triggerAt(), CHANNEL, listener, main);
            }

            public void cancel(Alarm alarm) {
                AlarmManager.OnAlarmListener listener = listeners.remove(alarm);
                if (listener != null) {
                    try {
                        alarms.cancel(listener);
                    } catch (RuntimeException unavailable) {
                        // Local removal already revokes a queued delivery.
                    }
                }
            }
        }, System::currentTimeMillis, this::permitted, new FileFireReceipts(new File(home, RECEIPTS)));
        schedule.bind(scope);
    }

    long beginRead() {
        requireMain();
        return schedule.beginRead();
    }

    void acceptResponse(long ticket, String authenticatedScheduleJson) {
        requireMain();
        if (closed) return;
        try {
            schedule.acceptResponse(ticket, scope, authenticatedScheduleJson);
        } catch (RuntimeException unavailable) {
            // A partially installed batch must lose authority even if the OS rejected registration.
            close();
            throw unavailable;
        }
    }

    boolean permitted() {
        try {
            if (closed || !scope.equals(authorizedScope.get()) || !notifications.areNotificationsEnabled()) return false;
            if (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) return false;
            if (Build.VERSION.SDK_INT < 26) return true;
            NotificationChannel channel = notifications.getNotificationChannel(CHANNEL);
            return channel != null && channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
        } catch (RuntimeException unavailable) {
            return false;
        }
    }

    @SuppressWarnings("deprecation") // Channel-less builder for the Development APK's API 24-25 targets.
    private void deliver(Alarm alarm) {
        requireMain();
        if (listeners.remove(alarm) == null || closed) return;
        // claim checks live scope/permission and the model's exact token and writes the receipt to disk.
        if (!schedule.claim(alarm) || !permitted()) return;
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(context, CHANNEL) : new Notification.Builder(context);
        Notification notification = builder.setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle("Klaxon reminder").setVisibility(Notification.VISIBILITY_PRIVATE)
                .setCategory(Notification.CATEGORY_REMINDER).setAutoCancel(true).build();
        try {
            notifications.notify(alarm.token().toString(), 1, notification);
            observePost(alarm, 10);
        } catch (SecurityException permissionChanged) {
            // Permission can change across the OS call. The durable receipt stays consumed.
        }
    }

    private void observePost(Alarm alarm, int remainingChecks) {
        if (!permitted()) return;
        try {
            for (var active : notifications.getActiveNotifications()) {
                if (active.getId() == 1 && alarm.token().toString().equals(active.getTag()) &&
                        context.getPackageName().equals(active.getPackageName())) {
                    posted.accept(alarm, active.getPostTime());
                    return;
                }
            }
        } catch (RuntimeException unavailable) { return; }
        if (remainingChecks > 1) main.postDelayed(() -> observePost(alarm, remainingChecks - 1), 100);
    }

    @Override public void close() {
        requireMain();
        closed = true;
        schedule.bind(null);
    }

    private static void requireMain() {
        if (Looper.myLooper() != Looper.getMainLooper()) throw new IllegalStateException("Main looper required");
    }
}
