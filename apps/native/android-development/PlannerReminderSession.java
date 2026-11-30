package dev.klaxon.v2.androiddevelopment;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;
import dev.klaxon.p0session.FixtureStore;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import static dev.klaxon.v2.androiddevelopment.ReminderSchedule.*;

/** Activity-owned, foreground-only Development session. All state transitions run on the main looper. */
final class PlannerReminderSession {
    static final String SLOT = "planner-reminder-pair-v1";
    private static final long LEASE_MS = 6000;
    private static final String ORIGIN = "http://127.0.0.1:3230";
    private final Activity host;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final ExecutorService reporter = Executors.newSingleThreadExecutor();
    private final LinkedHashMap<String, Pair> candidates = new LinkedHashMap<>();
    private final Runnable timeout = this::close;
    private boolean foreground;
    private Pair pair;
    private String lease;
    private String access;
    private String subject;
    private PlannerReminderController controller;
    private long observationSequence;
    private String stoppedLease;
    private String stoppedReason;
    private long nextRead;
    private long expires;
    private boolean reading;
    private AndroidReminderAlarms alarms;
    private AndroidPostReceipts receipts;
    private boolean pendingReports, reporting;
    private long nextReport, retryDelay;

    record Pair(Scope scope, String subscription, Grant grant) {}

    PlannerReminderSession(Activity host) { this.host = host; }

    void resume() { foreground = true; }
    void pause() { foreground = false; close(); }
    void destroy() { pause(); worker.shutdownNow(); reporter.shutdownNow(); }

    private Pair stored() throws Exception {
        byte[] bytes = new FixtureStore(host).read(SLOT);
        if (bytes == null || bytes.length > 2048) return null;
        JSONObject value = new JSONObject(new String(bytes, StandardCharsets.UTF_8));
        if (value.length() != 7 || !ORIGIN.equals(value.getString("origin"))) return null;
        return new Pair(new Scope(value.getString("workspaceId"), value.getString("userId"), value.getString("deviceId")),
            value.getString("subscriptionPublicId"), new Grant(true, value.getLong("grantRevision"), true,
            value.getLong("deviceRevision")));
    }

    void close() {
        main.removeCallbacks(timeout);
        if (alarms != null) alarms.close();
        alarms = null;
        pair = null;
        lease = null;
        access = null;
        subject = null;
        controller = null;
        receipts = null;
        observationSequence = 0;
        candidates.clear();
    }

    private String[] stop(String reason) {
        stoppedLease = lease;
        stoppedReason = reason;
        close();
        return new String[]{reason};
    }

    private void renew() {
        expires = SystemClock.elapsedRealtime() + LEASE_MS;
        main.removeCallbacks(timeout);
        main.postDelayed(timeout, LEASE_MS);
    }

    String[] control(String action, String id, String workspace, String user, String token,
                     String challenge, String observation, long sequence) throws Exception {
        if (Looper.myLooper() != Looper.getMainLooper()) throw new IllegalStateException();
        if ("inspect".equals(action)) {
            if (!foreground) return new String[]{"paused"};
            Pair current = stored();
            if (current == null || !current.scope.workspaceId().equals(workspace) ||
                    !current.scope.userId().equals(user) || !current.grant.permitsPlanning()) return new String[0];
            // Android can retain a detached WebView. Its probe must never replace a live session.
            if (candidates.size() >= 8) candidates.remove(candidates.keySet().iterator().next());
            String candidate = UUID.randomUUID().toString();
            candidates.put(candidate, current);
            return new String[]{candidate, current.scope.deviceId(), current.subscription};
        }
        if (id != null && id.equals(stoppedLease)) return new String[]{stoppedReason};
        Pair candidate = candidates.get(id);
        if (candidate != null) {
            if ("heartbeat".equals(action)) return new String[]{"off"};
            candidates.remove(id);
            if (!"enable".equals(action) || !foreground || !host.hasWindowFocus() ||
                    token == null || token.isEmpty() || !candidate.scope.userId().equals(user)) return new String[0];
            if (!candidate.equals(stored())) return new String[]{"pairing"};
            close();
            pair = candidate;
            lease = id;
            renew();
        } else if (lease == null || !lease.equals(id) || "enable".equals(action)) {
            return new String[0];
        }
        if ("close".equals(action) || !foreground || !pair.scope.userId().equals(user) ||
                SystemClock.elapsedRealtime() >= expires) {
            close();
            return new String[0];
        }
        switch (action) {
            case "enable" -> {
                if (Build.VERSION.SDK_INT >= 33 && host.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED) {
                    close();
                    host.requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 9173);
                    return new String[]{"permission"};
                }
                if (alarms == null) {
                    access = token;
                    subject = subjectOf(token);
                    alarms = new AndroidReminderAlarms(host, pair.scope, this::authorized, (alarm, deliver) -> {
                        if (controller != null) controller.alarm(alarm, deliver);
                    }, this::recordPost);
                    receipts = new AndroidPostReceipts(host);
                    pendingReports = true;
                    nextReport = 0;
                    retryDelay = 2000;
                    controller = new PlannerReminderController(pair.scope, pair.grant, alarms.schedule, alarms::permitted);
                }
            }
            case "changed" -> {
                if (controller != null && sequence > observationSequence) {
                    // A gap in IPC ordering must not hide an intervening cancellation.
                    if (sequence != observationSequence + 1) controller.changed(
                            new ScheduleResponse(pair.scope, pair.grant, true, Collections.emptyList()));
                    observationSequence = sequence;
                    try {
                        controller.changed(ScheduleResponse.decodeObservation(observation));
                    } catch (Exception invalid) { return stop("unavailable"); }
                }
            }
            case "confirm" -> {
                if (controller == null || !subject.equals(subjectOf(token))) return stop("unavailable");
                access = token;
                controller.confirm(challenge);
                readIfNeeded();
                reportIfNeeded();
            }
            case "heartbeat" -> { }
            default -> throw new IllegalArgumentException();
        }
        if (controller == null) return new String[]{"off"};
        if (!alarms.permitted()) return stop("permission");
        String status = controller.status();
        if (!status.equals("checking") && !status.equals("enabled")) return stop(status);
        renew();
        String offered = "confirm".equals(action) ? controller.challenge() : null;
        return offered == null ? new String[]{status} : new String[]{status, offered};
    }

    private static String subjectOf(String token) throws Exception {
        // The protected local provider parsed these claims at sign-in and requires the same subject on refresh.
        String claims = token.split("\\.")[1];
        return new JSONObject(new String(Base64.decode(claims, Base64.URL_SAFE), StandardCharsets.UTF_8)).getString("sub");
    }

    private Scope authorized() {
        return foreground && pair != null && access != null && SystemClock.elapsedRealtime() < expires ? pair.scope : null;
    }

    private void readIfNeeded() {
        long now = SystemClock.elapsedRealtime();
        if (reading || now < nextRead || !controller.beginRead()) return;
        nextRead = now + 1000;
        reading = true;
        PlannerReminderController owner = controller;
        Pair current = pair;
        String bearer = access;
        worker.execute(() -> {
            ScheduleResponse snapshot = null;
            boolean replaced = false;
            try {
                replaced = !current.equals(stored());
                if (!replaced) {
                    snapshot = fetch(current, bearer);
                    replaced = !current.equals(stored());
                }
            } catch (Exception unavailable) { snapshot = null; }
            ScheduleResponse result = snapshot;
            boolean pairingChanged = replaced;
            main.post(() -> {
                reading = false;
                if (owner != controller) return;
                if (authorized() == null) { stop("unavailable"); return; }
                if (pairingChanged) { stop("pairing"); return; }
                try {
                    String status = owner.complete(result);
                    if (!status.equals("enabled")) stop(status);
                } catch (RuntimeException unavailable) { stop("unavailable"); }
            });
        });
    }

    private static ScheduleResponse fetch(Pair pair, String bearer) throws Exception {
        JSONObject args = new JSONObject().put("workspaceId", pair.scope.workspaceId())
                .put("deviceId", pair.scope.deviceId()).put("subscriptionPublicId", pair.subscription)
                .put("scheduleVersion", 2);
        byte[] body = request("query", "nativeReminders:schedule", args, bearer);
        return body == null ? null : ScheduleResponse.decodeQuery(body);
    }

    private void recordPost(Alarm alarm, long postedAt) {
        if (receipts == null || !alarm.scope().equals(authorized()) || !alarm.grant().equals(pair.grant)) return;
        try {
            receipts.record(alarm, pair.subscription, postedAt);
            pendingReports = true;
        } catch (Exception unavailable) { /* A lost observation cannot be reconstructed from the claim. */ }
    }

    private void reportIfNeeded() {
        if (!pendingReports || reporting || SystemClock.elapsedRealtime() < nextReport || authorized() == null ||
                !"enabled".equals(controller.status()) || !alarms.permitted()) return;
        Pair current = pair;
        AndroidPostReceipts outbox = receipts;
        JSONObject args;
        try { args = outbox.next(current); }
        catch (Exception unavailable) { nextReport = SystemClock.elapsedRealtime() + 60000; return; }
        if (args == null) { pendingReports = false; return; }
        String bearer = access;
        reporting = true;
        reporter.execute(() -> {
            boolean finished = false;
            try {
                if (current.equals(stored())) {
                    byte[] body = request("mutation", "nativeReminders:reportPost", args, bearer);
                    if (body != null) {
                        JSONObject response = new JSONObject(new String(body, StandardCharsets.UTF_8));
                        JSONObject value = response.optJSONObject("value");
                        JSONObject error = response.optJSONObject("errorData");
                        finished = ("success".equals(response.optString("status")) && value != null &&
                                value.optLong("acknowledgedAt", -1) >= 0) ||
                                ("error".equals(response.optString("status")) && error != null &&
                                ("ATTEMPT_UNAVAILABLE".equals(error.optString("code")) ||
                                 "DEVICE_UNAVAILABLE".equals(error.optString("code"))));
                    }
                }
            } catch (Exception unavailable) { /* Keep the exact signed report for a later confirmed session. */ }
            boolean terminal = finished;
            main.post(() -> {
                reporting = false;
                if (outbox != receipts) return;
                if (terminal) {
                    try { outbox.remove(args.getString("signature")); retryDelay = 2000; return; }
                    catch (Exception unavailable) { /* Replaying a committed receipt is safe. */ }
                }
                nextReport = SystemClock.elapsedRealtime() + retryDelay;
                retryDelay = Math.min(60000, retryDelay * 2);
            });
        });
    }

    private static byte[] request(String kind, String path, JSONObject args, String bearer) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(ORIGIN + "/api/" + kind).openConnection(Proxy.NO_PROXY);
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(2500);
            connection.setReadTimeout(2500);
            connection.setRequestMethod("POST");
            connection.setRequestProperty("Authorization", "Bearer " + bearer);
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setRequestProperty("Connection", "close");
            connection.setDoOutput(true);
            byte[] request = new JSONObject().put("path", path)
                    .put("format", "json").put("args", args).toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream out = connection.getOutputStream()) { out.write(request); }
            int status = connection.getResponseCode();
            // Convex returns 560 for a function error (including a definitively revoked assignment).
            if (status != 200 && (status != 560 || !kind.equals("mutation"))) return null;
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            try (InputStream input = status == 200 ? connection.getInputStream() : connection.getErrorStream()) {
                byte[] chunk = new byte[4096];
                int count;
                while ((count = input.read(chunk)) != -1) {
                    if (body.size() + count > 131072) return null;
                    body.write(chunk, 0, count);
                }
            }
            return body.toByteArray();
        } finally { connection.disconnect(); }
    }
}
