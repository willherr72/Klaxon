package dev.klaxon.v2.androiddevelopment;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import java.util.function.BooleanSupplier;
import static dev.klaxon.v2.androiddevelopment.ReminderSchedule.*;

/** Main-looper state for one foreground lease. Subscription rows can veto, only a native read can arm. */
final class PlannerReminderController {
    private final Scope scope;
    private final Grant grant;
    private final ReminderSchedule schedule;
    private final BooleanSupplier permitted;
    private Map<String, Occurrence> observed;
    private Map<String, Occurrence> readRows;
    private long ticket;
    private boolean dirty;
    private String status = "checking";

    private record Pending(long sequence, Runnable deliver) {}
    private final Map<Alarm, Pending> due = new LinkedHashMap<>();
    // A challenge covers only callbacks already observed when it was issued. A native read
    // covers only confirmations already received when the request began.
    private long lastAlarm, offeredThrough, confirmedThrough, readThrough;
    private String challenge;

    PlannerReminderController(Scope scope, Grant grant, ReminderSchedule schedule, BooleanSupplier permitted) {
        this.scope = scope;
        this.grant = grant;
        this.schedule = schedule;
        this.permitted = permitted;
    }

    private boolean valid(ScheduleResponse value) {
        if (!active()) return false;
        if (value == null || !scope.equals(value.scope()) || !value.complete()) stop("unavailable");
        else if (!grant.equals(value.grant())) stop("pairing");
        else if (!permitted.getAsBoolean()) stop("permission");
        return active();
    }

    private void stop(String reason) {
        status = reason;
        schedule.invalidate();
        due.clear();
        challenge = null;
        readRows = observed = null;
    }

    private boolean active() { return status.equals("checking") || status.equals("enabled"); }
    String status() { return status; }

    void changed(ScheduleResponse observation) {
        if (!valid(observation)) return;
        Map<String, Occurrence> rows = new HashMap<>();
        for (Occurrence row : observation.rows()) {
            if (rows.put(row.publicId(), row) != null) { stop("unavailable"); return; }
        }
        if (rows.equals(observed)) return;
        observed = rows;
        dirty = true;
        schedule.restrictTo(rows);
        due.keySet().removeIf(alarm -> !schedule.armed(alarm));
        if (readRows != null) {
            readRows.replaceAll((id, before) -> common(before, rows.get(id)));
            readRows.values().removeIf(java.util.Objects::isNull);
        }
    }

    // RETAIN_ARMED may only preserve the same previously planned token, even if the other source
    // still calls the row pending/snoozed. A different route, time or revision needs a new read.
    private static Occurrence common(Occurrence a, Occurrence b) {
        if (b == null) return null;
        if (a.equals(b)) return a;
        if (a.state() == State.RETAIN_ARMED && b.eligible() && a.sameAssignment(b)) return a;
        if (b.state() == State.RETAIN_ARMED && a.eligible() && b.sameAssignment(a)) return b;
        return null;
    }

    void alarm(Alarm alarm, Runnable delivery) {
        if (active() && schedule.armed(alarm) && !due.containsKey(alarm)) {
            due.put(alarm, new Pending(++lastAlarm, delivery));
        }
    }

    String challenge() {
        if (challenge == null && lastAlarm > confirmedThrough && !due.isEmpty()) {
            challenge = UUID.randomUUID().toString();
            offeredThrough = lastAlarm;
        }
        return challenge;
    }

    void confirm(String echoed) {
        if (challenge != null && challenge.equals(echoed)) {
            confirmedThrough = offeredThrough;
            challenge = null;
            dirty = true;
        }
    }

    // Called by the protected foreground pulse. Updates and read completion never start I/O.
    boolean beginRead() {
        if (!active() || !dirty || observed == null || readRows != null) return false;
        dirty = false;
        readRows = new HashMap<>(observed);
        readThrough = confirmedThrough;
        ticket = schedule.beginRead();
        return true;
    }

    String complete(ScheduleResponse snapshot) {
        if (readRows == null || !valid(snapshot)) return status;
        var rows = new ArrayList<Occurrence>();
        for (Occurrence fresh : snapshot.rows()) {
            Occurrence accepted = common(fresh, readRows.get(fresh.publicId()));
            // A definitive fire from native authority always consumes its installation receipt.
            if (fresh.state() == State.FIRED) rows.add(fresh);
            else if (accepted != null) rows.add(accepted);
        }
        readRows = null;
        schedule.reconcile(ticket, scope, true, grant, rows);
        status = "enabled";
        due.entrySet().removeIf(entry -> {
            if (!schedule.armed(entry.getKey())) return true;
            if (entry.getValue().sequence() > readThrough) return false;
            entry.getValue().deliver().run();
            return true;
        });
        return status;
    }
}
