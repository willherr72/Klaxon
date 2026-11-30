package dev.klaxon.v2.androiddevelopment;

import com.fasterxml.jackson.core.JsonProcessingException;
import java.io.IOException;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.function.BooleanSupplier;
import java.util.function.LongSupplier;

/** All reads, permission changes and callbacks for a schedule use one serialized owner. */
final class ReminderSchedule {
    private static final long DELIVERY_WINDOW_MS = 5 * 60_000L; // deliveryWindowMs in deliveryStore.ts
    record Scope(String workspaceId, String userId, String deviceId) {
        Scope {
            if (blank(workspaceId) || blank(userId) || blank(deviceId)) throw new IllegalArgumentException("scope");
        }
    }

    // Native grant evidence for the snapshot scope. P2's active Web Push registration cannot supply it.
    record Grant(boolean enabled, long grantRevision, boolean active, long deviceRevision) {
        boolean permitsPlanning() { return enabled && active && grantRevision > 0 && deviceRevision > 0; }
    }

    enum State { PENDING, SNOOZED, RETAIN_ARMED, FIRED, DISMISSED, COMPLETED, CANCELLED }
    enum Route { UNKNOWN, WEB_PUSH, NATIVE }

    // P2 occurrence fields, the parent reminder's dormant flag, and the server's exclusive device route.
    record Occurrence(String publicId, long reminderRevision, long triggerAt, State state, boolean dormant,
                      Route route, long routeRevision) {
        boolean eligible() {
            return !dormant && (state == State.PENDING || state == State.SNOOZED)
                    && route == Route.NATIVE && routeRevision > 0;
        }

        boolean withinDeliveryWindow(long now) {
            return now >= triggerAt && now - triggerAt < DELIVERY_WINDOW_MS;
        }

        boolean retains(Occurrence armed, long now) {
            return state == State.RETAIN_ARMED && withinDeliveryWindow(now) && sameAssignment(armed);
        }

        boolean sameAssignment(Occurrence armed) {
            return armed.equals(new Occurrence(publicId, reminderRevision, triggerAt, armed.state(),
                    dormant, route, routeRevision));
        }
    }

    record Alarm(Scope scope, Grant grant, Occurrence occurrence, UUID token) {}
    interface FireReceipts {
        // No proven safe expiry for an occurrence, even after logout or a clock rollback.
        int MAX_RECEIPTS = 1024;
        void removeRecorded(Scope scope, Set<String> candidates) throws IOException;
        // True only for the first committed insert. I/O failure or exhaustion denies the claim.
        boolean recordIfAbsent(Scope scope, String occurrenceId) throws IOException;
    }

    private static final class MemoryFireReceipts implements FireReceipts {
        private record Receipt(Scope scope, String occurrenceId) {}
        private final Set<Receipt> recorded = new HashSet<>();

        public void removeRecorded(Scope scope, Set<String> candidates) {
            if (recorded.size() >= MAX_RECEIPTS) candidates.clear();
            else candidates.removeIf(id -> recorded.contains(new Receipt(scope, id)));
        }

        public boolean recordIfAbsent(Scope scope, String id) throws IOException {
            Receipt receipt = new Receipt(scope, id);
            if (recorded.contains(receipt)) return false;
            if (recorded.size() >= MAX_RECEIPTS) throw new IOException("Receipt capacity reached");
            return recorded.add(receipt);
        }
    }

    // Synchronous, non-throwing in-process plan changes. OS scheduling needs durable storage and recovery.
    interface AlarmSink {
        void plan(Alarm alarm);
        void cancel(Alarm alarm);
    }

    private final AlarmSink sink;
    private final LongSupplier nowMs;
    private final BooleanSupplier localPermission;
    private final Map<String, Alarm> planned = new HashMap<>();
    private final FireReceipts receipts;
    private Scope scope;
    private long readSequence;
    private boolean awaitingResponse;

    ReminderSchedule(AlarmSink sink, LongSupplier nowMs, BooleanSupplier localPermission) {
        this(sink, nowMs, localPermission, new MemoryFireReceipts()); // In-process harness only.
    }

    ReminderSchedule(AlarmSink sink, LongSupplier nowMs, BooleanSupplier localPermission, FireReceipts receipts) {
        this.sink = sink;
        this.nowMs = nowMs;
        this.localPermission = localPermission;
        this.receipts = java.util.Objects.requireNonNull(receipts);
    }

    // Call on session replacement (even for the same principal) and with null on logout.
    void bind(Scope scope) {
        invalidate();
        this.scope = scope;
    }

    // Call immediately when authority or local permission is lost.
    void invalidate() {
        awaitingResponse = false;
        planned.values().forEach(sink::cancel);
        planned.clear();
    }

    long beginRead() {
        awaitingResponse = true;
        return ++readSequence;
    }

    boolean armed(Alarm alarm) {
        return alarm != null && alarm.equals(planned.get(alarm.occurrence().publicId()));
    }

    // A subscription update can immediately cancel stale listeners but never plan a new one.
    void restrictTo(Map<String, Occurrence> observed) {
        long now = nowMs.getAsLong();
        planned.values().removeIf(alarm -> {
            Occurrence row = observed.get(alarm.occurrence().publicId());
            if (row != null && (row.equals(alarm.occurrence()) || row.retains(alarm.occurrence(), now))) return false;
            sink.cancel(alarm);
            return true;
        });
    }

    // Accept the query result value on the serialized owner that issued this read.
    void acceptResponse(long ticket, Scope expected, String json) {
        if (!awaitingResponse || ticket != readSequence) return;
        if (scope == null || !scope.equals(expected)) {
            invalidate();
            return;
        }
        ScheduleResponse response;
        try {
            response = ScheduleResponse.decode(json);
        } catch (JsonProcessingException | IllegalArgumentException invalid) {
            invalidate();
            return;
        }
        reconcile(ticket, response.scope(), response.complete(), response.grant(), response.rows());
    }

    // One ticket per fresh read. Rows and grant must come from the same scoped, consistent snapshot.
    void reconcile(long ticket, Scope source, boolean complete, Grant grant, List<Occurrence> rows) {
        if (!awaitingResponse || ticket != readSequence) return;
        awaitingResponse = false;
        if (scope == null || !scope.equals(source) || !complete || grant == null || !grant.permitsPlanning()
                || !localPermission.getAsBoolean() || rows == null) {
            invalidate();
            return;
        }
        Map<String, Occurrence> desired = new HashMap<>();
        for (Occurrence row : rows) {
            if (row == null || blank(row.publicId()) || row.reminderRevision() <= 0
                    || desired.put(row.publicId(), row) != null) {
                invalidate();
                return;
            }
        }
        try {
            for (Occurrence row : desired.values()) {
                if (row.state() == State.FIRED) receipts.recordIfAbsent(scope, row.publicId());
            }
            desired.values().removeIf(row -> !row.eligible() && row.state() != State.RETAIN_ARMED);
            if (!desired.isEmpty()) receipts.removeRecorded(scope, desired.keySet());
        } catch (IOException | SecurityException unavailable) {
            invalidate();
            return;
        }

        long now = nowMs.getAsLong();
        Iterator<Alarm> existing = planned.values().iterator();
        while (existing.hasNext()) {
            Alarm alarm = existing.next();
            String id = alarm.occurrence().publicId();
            Occurrence row = desired.get(id);
            if (row != null && grant.equals(alarm.grant()) &&
                    (row.equals(alarm.occurrence()) || row.retains(alarm.occurrence(), now))) {
                desired.remove(id);
            } else {
                existing.remove();
                sink.cancel(alarm);
            }
        }
        for (Occurrence row : desired.values()) {
            if (!row.eligible() || row.triggerAt() < now) continue;
            Alarm alarm = new Alarm(scope, grant, row, UUID.randomUUID());
            planned.put(row.publicId(), alarm);
            sink.plan(alarm);
        }
    }

    // Like P0's receipt-before-display check, consume the current token before reporting a due claim.
    boolean claim(Alarm callback) {
        if (!localPermission.getAsBoolean()) {
            invalidate();
            return false;
        }
        if (callback == null) return false;
        Occurrence row = callback.occurrence();
        long now = nowMs.getAsLong();
        if (!callback.equals(planned.get(row.publicId())) || now < row.triggerAt()) return false;
        planned.remove(row.publicId());
        sink.cancel(callback);
        if (!row.withinDeliveryWindow(now)) return false;
        try {
            return receipts.recordIfAbsent(callback.scope(), row.publicId());
        } catch (IOException | SecurityException unavailable) {
            invalidate();
            return false;
        }
    }

    private static boolean blank(String value) { return value == null || value.trim().isEmpty(); }
}
