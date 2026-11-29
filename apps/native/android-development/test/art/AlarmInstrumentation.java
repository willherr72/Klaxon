package dev.klaxon.v2.androiddevelopment;

import android.app.Activity;
import android.app.AlarmManager.OnAlarmListener;
import android.app.Application;
import android.app.Instrumentation;
import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Process;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.service.notification.StatusBarNotification;
import android.util.Log;
import java.io.File;
import java.lang.reflect.Field;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.FutureTask;
import static dev.klaxon.v2.androiddevelopment.ReminderSchedule.*;

/** Loaded from the separate, disposable instrumentation APK. */
public final class AlarmInstrumentation extends Instrumentation {
    private static final Scope OWNER = new Scope("workspace", "user", "device");
    private String phase;
    private long deadDue;
    private Context context;
    private NotificationManager notifications;
    private File ledger;
    private Scope authority = OWNER;
    private AndroidReminderAlarms adapter;
    private record Armed(long due, OnAlarmListener listener) {}

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        phase = args.getString("phase");
        deadDue = Long.parseLong(args.getString("deadDue", "0"));
        start();
    }

    private <T> T main(Callable<T> action) throws Exception {
        FutureTask<T> result = new FutureTask<>(action);
        new Handler(Looper.getMainLooper()).post(result);
        return result.get();
    }

    private static void check(boolean ok, String message) {
        if (!ok) throw new AssertionError(message);
    }

    // Capture the real installed listener for a delivery already queued before cancellation.
    // Keep this probe in the test APK so the app exposes no callback/assignment input.
    private Map<?, ?> listeners() throws ReflectiveOperationException {
        Field field = AndroidReminderAlarms.class.getDeclaredField("listeners");
        field.setAccessible(true);
        return (Map<?, ?>) field.get(adapter);
    }

    private void snapshot(String id, int revision, long due) {
        String row = id == null ? "" : "{\"publicId\":\"" + id + "\",\"reminderRevision\":" + revision
                + ",\"triggerAt\":" + due + ",\"state\":\"pending\",\"dormant\":false,\"route\":\"native\",\"routeRevision\":1}";
        String json = "{\"scope\":{\"workspaceId\":\"workspace\",\"userId\":\"user\",\"deviceId\":\"device\"},"
                + "\"grant\":{\"enabled\":true,\"grantRevision\":1,\"active\":true,\"deviceRevision\":1},"
                + "\"complete\":true,\"rows\":[" + row + "]}";
        adapter.acceptResponse(adapter.beginRead(), json);
    }

    private void waitUntil(Callable<Boolean> condition, String failure) throws Exception {
        long end = SystemClock.elapsedRealtime() + 20_000;
        while (!condition.call()) {
            check(SystemClock.elapsedRealtime() < end, failure);
            SystemClock.sleep(50);
        }
    }

    private void noPost(long priorBytes) {
        SystemClock.sleep(500); // Let notification service process any queued notify().
        check(notifications.getActiveNotifications().length == 0, "unexpected active notification");
        check(ledger.length() == priorBytes, "unexpected durable claim");
    }

    private String exercise() throws Exception {
        long before = ledger.length();
        if ("restart".equals(phase)) {
            // No adapter or authority in this process. Wait past the dead process's due time.
            check(deadDue > 0, "missing due time");
            waitUntil(() -> System.currentTimeMillis() >= deadDue + 5000, "old alarm is not due yet");
            noPost(before);
            check(before == 64, "unexpected receipt history after death");
            return "restart active=0 receipts=1";
        }
        main(() -> {
            adapter = new AndroidReminderAlarms(context, OWNER, () -> authority);
            return null;
        });
        if ("permission-denied".equals(phase)) {
            check(deadDue > 0 && !notifications.areNotificationsEnabled(), "expected OS permission denial");
            waitUntil(() -> System.currentTimeMillis() >= deadDue + 5000, "revoked alarm is not due yet");
            main(() -> {
                snapshot(null, 1, 0);
                snapshot(phase, 1, System.currentTimeMillis() + 60_000);
                check(listeners().isEmpty(), "armed without OS permission");
                return null;
            });
            noPost(before);
            return phase + " active=0 new-receipts=0";
        }
        if ("current".equals(phase)) {
            FileFireReceipts.initializeNew(ledger); // This fixture owns a verified fresh target install.
            before = ledger.length();
        }
        Armed armed = main(() -> {
            // Cold ART/Jackson initialization can take longer than a short fixture alarm.
            snapshot(null, 1, 0);
            long trigger = System.currentTimeMillis() + 3000;
            snapshot(phase, 1, trigger);
            check(listeners().size() == 1, "expected one OS listener, time until due=" + (trigger - System.currentTimeMillis()));
            return new Armed(trigger, (OnAlarmListener) listeners().values().iterator().next());
        });
        final long due = armed.due();
        OnAlarmListener original = armed.listener();
        if ("death".equals(phase)) {
            check(System.currentTimeMillis() < due, "target missed pre-delivery death window");
            Bundle result = new Bundle();
            result.putString("armed", Process.myPid() + "-" + due);
            sendStatus(1, result);
            Process.killProcess(Process.myPid());
            throw new AssertionError("process survived");
        }
        if ("current".equals(phase)) {
            waitUntil(() -> notifications.getActiveNotifications().length == 1, "missing OS post");
            StatusBarNotification post = notifications.getActiveNotifications()[0];
            check(post.getPackageName().equals(context.getPackageName()), "wrong package");
            check("Klaxon reminder".contentEquals(post.getNotification().extras.getCharSequence(Notification.EXTRA_TITLE)),
                    "unexpected notification title");
            check(ledger.length() == before + 32, "missing durable claim");
            notifications.cancel(post.getTag(), post.getId());
            waitUntil(() -> notifications.getActiveNotifications().length == 0, "dismissal failed");
            main(() -> {
                original.onAlarm();
                snapshot(phase, 2, System.currentTimeMillis() + 1500);
                check(listeners().isEmpty(), "already claimed occurrence rearmed");
                return null;
            });
            noPost(before + 32);
            return "current active=1 duplicate-after-dismissal=0 receipts=1";
        }
        if ("edited".equals(phase) || "released".equals(phase)) {
            main(() -> {
                snapshot("edited".equals(phase) ? phase : null, 2, due + 60_000);
                return null;
            });
            waitUntil(() -> System.currentTimeMillis() >= due, "old callback not due");
            main(() -> { original.onAlarm(); return null; });
        } else {
            switch (phase) {
                case "scope": main(() -> { authority = new Scope("workspace", "user", "other"); return null; }); break;
                case "revoked": main(() -> { authority = null; return null; }); break;
                case "denied":
                    Bundle status = new Bundle();
                    status.putString("revoking", Process.myPid() + "-" + due);
                    sendStatus(1, status);
                    try (var input = new ParcelFileDescriptor.AutoCloseInputStream(getUiAutomation()
                            .executeShellCommand("pm revoke " + context.getPackageName()
                                    + " android.permission.POST_NOTIFICATIONS"))) {
                        while (input.read() != -1) { }
                    }
                    check(!notifications.areNotificationsEnabled(), "notification permission still enabled");
                    break;
                case "channel":
                    notifications.deleteNotificationChannel(AndroidReminderAlarms.CHANNEL);
                    break;
                case "lost-ledger": check(ledger.delete(), "could not simulate loss"); before = 0; break;
                default: throw new AssertionError("unknown phase");
            }
            waitUntil(() -> main(() -> listeners().isEmpty()), "OS callback did not run");
        }
        noPost(before);
        if ("lost-ledger".equals(phase)) check(!ledger.exists(), "lost ledger recreated");
        main(() -> { adapter.close(); return null; });
        return phase + " active=0 new-receipts=0";
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        try {
            context = getTargetContext();
            check(Application.getProcessName().equals("dev.klaxon.v2.androiddevelopment"), "wrong process");
            notifications = context.getSystemService(NotificationManager.class);
            ledger = new File(context.getNoBackupFilesDir(), AndroidReminderAlarms.RECEIPTS);
            result.putString("alarm", exercise());
            result.putInt("pid", Process.myPid());
            finish(Activity.RESULT_OK, result);
        } catch (Throwable error) {
            result.putString("failure", Log.getStackTraceString(error));
            finish(Activity.RESULT_CANCELED, result);
        }
    }
}
