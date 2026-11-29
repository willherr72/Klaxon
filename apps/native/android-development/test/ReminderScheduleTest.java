package dev.klaxon.v2.androiddevelopment;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import static dev.klaxon.v2.androiddevelopment.ReminderSchedule.*;

/** Compile both model sources and this test with Java 17 and Tauri's Jackson 2.15.3 jars. */
public final class ReminderScheduleTest {
    private static final Scope OWNER = new Scope("workspace", "account", "device");
    private static final Grant ENABLED = new Grant(true, 1, true, 2);
    private static final Occurrence A = new Occurrence("a", 1, 100, State.PENDING, false, Route.NATIVE, 1);
    private static final Occurrence B = new Occurrence("b", 1, 200, State.PENDING, false, Route.NATIVE, 1);

    private static final class Fixture implements AlarmSink {
        long now = 10;
        boolean permitted = true;
        int plans;
        final Map<String, Alarm> alarms = new HashMap<>();
        final ReminderSchedule schedule = new ReminderSchedule(this, () -> now, () -> permitted);

        Fixture() { schedule.bind(OWNER); }

        public void plan(Alarm alarm) {
            check(alarms.putIfAbsent(alarm.occurrence().publicId(), alarm) == null, "duplicate plan");
            plans++;
        }

        public void cancel(Alarm alarm) {
            check(alarms.remove(alarm.occurrence().publicId(), alarm), "wrong alarm cancelled");
        }

        void read(Occurrence... rows) { read(OWNER, true, ENABLED, rows); }

        void read(Scope scope, boolean complete, Grant grant, Occurrence... rows) {
            schedule.reconcile(schedule.beginRead(), scope, complete, grant, List.of(rows));
        }
    }

    private static void replayBeforeAndAfterFire() {
        Fixture f = new Fixture();
        f.read(A, B);
        Alarm first = f.alarms.get("a");
        f.read(B, A);
        check(f.plans == 2, "reordered replay re-armed an occurrence");
        f.now = 99;
        check(!f.schedule.claim(first), "early claim");
        f.now = 100;
        check(f.schedule.claim(first), "due callback must claim once");
        check(!f.schedule.claim(first), "duplicate callback");
        f.now = 50; // A clock rollback must not hide a lost receipt.
        f.read(A, B);
        check(f.plans == 2 && f.alarms.keySet().equals(Set.of("b")), "fired alarm reappeared");
        f.read();
        check(f.alarms.isEmpty(), "complete empty snapshot must remove remaining work");
    }

    private static void editThenSnooze() {
        Fixture f = new Fixture();
        f.read(A);
        Alarm original = f.alarms.get("a");
        f.read(new Occurrence("edit", 2, 110, State.PENDING, false, Route.NATIVE, 1));
        Alarm edit = f.alarms.get("edit");
        f.read(new Occurrence("snooze", 3, 180, State.SNOOZED, false, Route.NATIVE, 1));
        Alarm snooze = f.alarms.get("snooze");
        f.now = 179;
        check(!f.schedule.claim(original) && !f.schedule.claim(edit), "superseded alarm claimed");
        check(!f.schedule.claim(snooze), "snooze ignored effective trigger time");
        f.now++;
        check(f.schedule.claim(snooze), "snoozed occurrence missed");
    }

    private static void routesAndGrants() {
        Fixture f = new Fixture();
        for (Route route : List.of(Route.UNKNOWN, Route.WEB_PUSH)) {
            f.read(A, B);
            Alarm old = f.alarms.get("a");
            f.read(new Occurrence("a", 1, 100, State.PENDING, false, route, 2), B);
            check(f.alarms.keySet().equals(Set.of("b")), "route must be per occurrence");
            f.read(A, B);
            f.now = 100;
            check(!f.schedule.claim(old), "route round trip revived an old callback");
            f.now = 10;
        }
        for (Grant revoked : List.of(new Grant(false, 2, true, 2), new Grant(true, 1, false, 3))) {
            f.read(OWNER, true, revoked, A, B);
            check(f.alarms.isEmpty(), "revocation left planned work");
            f.read(A, B);
        }
        Alarm old = f.alarms.get("a");
        f.read(OWNER, true, new Grant(true, 2, true, 3), A);
        f.now = 100;
        check(!f.schedule.claim(old) && f.schedule.claim(f.alarms.get("a")), "grant revision ignored");
    }

    private static void permissionAndIncompleteReads() {
        Fixture f = new Fixture();
        f.read(A, B);
        Alarm old = f.alarms.get("a");
        f.read(OWNER, false, ENABLED, B);
        check(f.alarms.isEmpty(), "partial snapshot retained display authority");
        f.read(A, B);
        f.now = 100;
        check(!f.schedule.claim(old), "callback from before incomplete read revived");
        old = f.alarms.get("a");
        f.permitted = false;
        check(!f.schedule.claim(old) && f.alarms.isEmpty(), "callback ignored current OS permission");
        f.read(B);
        check(f.alarms.isEmpty(), "permission denial ignored during reconciliation");
        f.permitted = true;
        f.read(B);
        check(f.alarms.containsKey("b"), "permission recovery with fresh read");
    }

    private static void sessionAndReadOrdering() {
        Fixture f = new Fixture();
        for (Scope other : List.of(new Scope("other", "account", "device"),
                new Scope("workspace", "other", "device"), new Scope("workspace", "account", "other"))) {
            f.read(A);
            f.read(other, true, ENABLED, B);
            check(f.alarms.isEmpty(), "accepted another scope's schedule");
        }
        f.read(A);
        Alarm old = f.alarms.get("a");
        long delayed = f.schedule.beginRead();
        f.schedule.bind(null);
        check(f.alarms.isEmpty(), "logout left alarms");
        f.read(A);
        check(f.alarms.isEmpty(), "snapshot authorized a signed-out client");
        f.schedule.bind(OWNER);
        f.schedule.reconcile(delayed, OWNER, true, ENABLED, List.of(A));
        check(f.alarms.isEmpty(), "read from prior login authorized new session");
        f.read(A);
        delayed = f.schedule.beginRead();
        f.read(B);
        f.schedule.reconcile(delayed, OWNER, true, ENABLED, List.of(A));
        check(f.alarms.keySet().equals(Set.of("b")), "late read rolled back schedule");
        f.now = 100;
        check(!f.schedule.claim(old), "callback from prior login revived");
    }

    private static void scheduleEligibility() {
        for (State closed : List.of(State.FIRED, State.CANCELLED, State.COMPLETED, State.DISMISSED)) {
            Fixture f = new Fixture();
            f.read(A);
            f.read(new Occurrence("a", 1, 100, closed, false, Route.NATIVE, 1));
            check(f.alarms.isEmpty(), "terminal state left a plan");
            if (closed == State.FIRED) {
                f.read(A);
                check(f.alarms.isEmpty(), "server-fired occurrence re-armed after replay");
            }
        }
        Fixture f = new Fixture();
        f.read(A, new Occurrence("a", 1, 100, State.PENDING, false, Route.UNKNOWN, 0));
        check(f.alarms.isEmpty(), "contradictory assignments authorized a plan");
        f.read(new Occurrence("a", 1, 100, State.PENDING, true, Route.NATIVE, 1),
                new Occurrence("b", 1, 200, State.PENDING, false, Route.NATIVE, 0));
        check(f.alarms.isEmpty(), "dormant occurrence or unversioned assignment authorized a plan");
        f.now = 150;
        f.read(A, B);
        check(f.alarms.keySet().equals(Set.of("b")), "newly observed overdue occurrence replayed");
    }

    private static void changedCallbackIdentity() {
        for (Occurrence replacement : List.of(
                new Occurrence("a", 2, 100, State.PENDING, false, Route.NATIVE, 1),
                new Occurrence("a", 1, 150, State.PENDING, false, Route.NATIVE, 1),
                new Occurrence("a", 1, 100, State.PENDING, false, Route.NATIVE, 2))) {
            Fixture f = new Fixture();
            f.read(A);
            Alarm old = f.alarms.get("a");
            f.read(replacement);
            f.now = 150;
            check(!f.schedule.claim(old), "changed revision, trigger or assignment revived old callback");
            check(f.schedule.claim(f.alarms.get("a")), "current callback rejected");
        }
    }

    private static void check(boolean ok, String message) {
        if (!ok) throw new AssertionError(message);
    }

    private static final String ROW = """
            {"publicId":"a","reminderRevision":4,"triggerAt":1795712400123,
             "state":"pending","dormant":false,"route":"native","routeRevision":3}
            """.trim();
    private static final String RESPONSE = """
            {"grant":{"deviceRevision":2,"enabled":true,"grantRevision":1,"active":true},
             "rows":[%s],"complete":true,
             "scope":{"workspaceId":"workspace","deviceId":"device","userId":"account"}}
            """;

    private static void accept(Fixture f, String json) {
        f.schedule.acceptResponse(f.schedule.beginRead(), OWNER, json);
    }

    private static void wireSchedule() {
        Fixture f = new Fixture();
        accept(f, RESPONSE.formatted(ROW));
        Alarm alarm = f.alarms.get("a");
        check(alarm != null && alarm.scope().equals(OWNER) && alarm.grant().equals(ENABLED)
                && alarm.occurrence().equals(new Occurrence("a", 4, 1795712400123L,
                        State.PENDING, false, Route.NATIVE, 3)), "wire schedule lost fields");
        accept(f, RESPONSE.formatted(ROW.replace("1795712400123", "1.795712400123e12").replace(":4,", ":4.0,")));
        check(f.alarms.get("a") == alarm, "equivalent integral wire numbers changed the plan");
        accept(f, RESPONSE.formatted(ROW.replace("pending", "snoozed")));
        check(f.alarms.get("a").occurrence().state() == State.SNOOZED, "wire snooze missed");
        accept(f, RESPONSE.formatted(ROW.replace("pending", "fired")));
        accept(f, RESPONSE.formatted(ROW));
        check(f.alarms.isEmpty(), "server-fired wire occurrence rearmed");
    }

    private static void retainOnlyAnUnchangedArmedCallback() {
        String v2 = RESPONSE.replace("\"complete\":true", "\"complete\":true,\"scheduleVersion\":2");
        String pending = v2.formatted(ROW);
        String retain = pending.replace("pending", "retain_armed");
        long due = 1795712400123L;
        for (String revoked : List.of(
                RESPONSE.formatted(ROW.replace("pending", "retain_armed")), // Ambiguous unversioned row.
                retain.replace("\"scheduleVersion\":2", "\"scheduleVersion\":3"),
                retain.replace("\"scheduleVersion\":2", "\"scheduleVersion\":\"2\""),
                retain.replace("\"reminderRevision\":4", "\"reminderRevision\":5"),
                retain.replace("\"routeRevision\":3", "\"routeRevision\":4"),
                retain.replace("1795712400123", "1795712400122"),
                retain.replace("\"grantRevision\":1", "\"grantRevision\":2"),
                retain.replace("\"deviceRevision\":2", "\"deviceRevision\":3"),
                retain.replace("\"workspace\"", "\"other\""), retain.replace("\"native\"", "\"web_push\""),
                retain.replace("\"complete\":true", "\"complete\":false"), v2.formatted(""))) {
            Fixture f = new Fixture();
            accept(f, pending);
            Alarm callback = f.alarms.get("a");
            check(callback != null, "version 2 failed to arm the initial assignment");
            f.now = due;
            long late = f.schedule.beginRead();
            accept(f, revoked);
            f.schedule.acceptResponse(late, OWNER, retain);
            check(f.alarms.isEmpty() && !f.schedule.claim(callback), "revoked callback survived " + revoked);
        }
        for (long now : List.of(due - 1, due, due + 1, due + 300_000)) {
            Fixture fresh = new Fixture();
            fresh.now = now;
            accept(fresh, retain);
            check(fresh.plans == 0, "retain-only snapshot created a callback");
        }
        for (String state : List.of("pending", "snoozed")) {
            Fixture f = new Fixture();
            accept(f, pending.replace("pending", state));
            Alarm callback = f.alarms.get("a");
            f.now = due + 299_999;
            accept(f, retain);
            check(f.alarms.get("a") == callback && f.schedule.claim(callback), "last millisecond of window lost");
        }
        for (boolean reconcileAtExpiry : List.of(false, true)) {
            Fixture f = new Fixture();
            accept(f, pending);
            Alarm callback = f.alarms.get("a");
            f.now = due;
            accept(f, retain);
            f.now += 300_000;
            if (reconcileAtExpiry) accept(f, retain);
            check(!f.schedule.claim(callback) && f.alarms.isEmpty(), "expired callback survived");
        }
    }

    private static void mustClear(String json, String reason) {
        Fixture f = new Fixture();
        f.read(A);
        Alarm old = f.alarms.get("a");
        int plans = f.plans;
        accept(f, json);
        f.now = 100;
        check(f.alarms.isEmpty() && f.plans == plans && !f.schedule.claim(old), reason);
    }

    private static void wireScopeAndAuthority() {
        String empty = RESPONSE.formatted("");
        mustClear(empty, "empty result");
        mustClear(empty.replace("\"active\":true", "\"active\":false"), "installation revoked");
        mustClear(empty.replace("\"enabled\":true", "\"enabled\":false")
                .replace("\"active\":true", "\"active\":false").replace("Revision\":1", "Revision\":0")
                .replace("Revision\":2", "Revision\":0"), "never granted");
        mustClear(empty.replace("\"complete\":true", "\"complete\":false"), "server overflow");
        String valid = RESPONSE.formatted(ROW);
        mustClear(valid.replace("\"complete\":true", "\"complete\":false"), "partial rows");
        mustClear(valid.replace("\"active\":true", "\"active\":false"), "inactive grant with rows");
        mustClear(valid.replace("\"enabled\":true", "\"enabled\":false"), "disabled grant with rows");
        for (String value : List.of("workspace", "account", "device")) {
            mustClear(valid.replace("\"" + value + "\"", "\"other\""), "wrong scope " + value);
        }
        Fixture f = new Fixture();
        f.read(A);
        f.schedule.acceptResponse(f.schedule.beginRead(), new Scope("other", "account", "device"), valid);
        check(f.alarms.isEmpty(), "expected scope mismatched the binding");
    }

    private static void invalidWireIsAtomic() {
        String other = ROW.replace("\"a\"", "\"b\"");
        for (String badRow : List.of(other.replace("pending", "PENDING"), other.replace("native", "future"),
                other.replace("\"dormant\":false", "\"dormant\":\"false\""),
                other.replace("\"routeRevision\":3", "\"routeRevision\":0"), other.replace(":4,", ":4.5,"),
                other.replace(":4,", ":9007199254740992,"), other.replace(":4,", ":1e-500,"),
                other.replace(":4,", ":100e2147483647,"), other.replace(":4,", ":1e400,"),
                other.replace(":4,", ":4.00000000000000001,"), other.replace(":4,", ":\"4\","),
                other.replace(",\"reminderRevision\":4", ""), other.replace(":3}", ":3,\"routeRevision\":4}"),
                other.replace("1795712400123", "8640000000000001"), other.replace("\"b\"", "null"),
                other.replace("\"b\"", "\"b b\""), other.replace("\"b\"", "\"" + "b".repeat(129) + "\""), ROW)) {
            mustClear(RESPONSE.formatted(ROW + "," + badRow), "invalid second row " + badRow);
        }
        String valid = RESPONSE.formatted(ROW);
        mustClear(null, "absent response");
        for (String bad : List.of(valid.substring(0, valid.lastIndexOf('}')), valid + "{}",
                valid.replace("\"complete\":true", "\"complete\":1"),
                valid.replace("\"complete\":true", "\"complete\":true,\"other\":null"),
                valid.replace("\"enabled\":true,", ""), valid.replace("\"grant\":", "\"grants\":"),
                valid.replace("\"account\"", "[]"), "[".repeat(1000) + "]".repeat(1000),
                valid + " ".repeat(65536))) {
            mustClear(bad, "malformed response");
        }
    }

    private static void wireRowLimitAndTicketOrdering() {
        Fixture f = new Fixture();
        String[] rows = new String[65];
        for (int i = 0; i < rows.length; i++) rows[i] = ROW.replace("\"a\"", "\"" + i + "\"");
        String atLimit = String.join(",", java.util.Arrays.copyOf(rows, 64));
        accept(f, RESPONSE.formatted(atLimit));
        check(f.alarms.size() == 64, "complete schedule at the limit");
        accept(f, RESPONSE.formatted(String.join(",", rows)));
        check(f.alarms.isEmpty(), "oversized schedule retained a prefix");
        long late = f.schedule.beginRead();
        long current = f.schedule.beginRead();
        f.schedule.acceptResponse(current, OWNER, RESPONSE.formatted(ROW));
        Alarm newer = f.alarms.get("a");
        f.schedule.acceptResponse(late, OWNER, "{");
        f.schedule.acceptResponse(current, OWNER, null);
        check(newer != null && f.alarms.get("a") == newer, "late malformed or consumed ticket cleared new plan");
        f.schedule.acceptResponse(current + 1, OWNER, null);
        check(f.alarms.get("a") == newer, "an unissued ticket cleared the plan between reads");
        long bad = f.schedule.beginRead();
        f.schedule.acceptResponse(bad, OWNER, "{");
        f.schedule.acceptResponse(bad, OWNER, RESPONSE.formatted(ROW));
        check(f.alarms.isEmpty(), "malformed current response did not consume its ticket");
    }

    private static void plannerRequiresVersionedSuccessfulQuery() throws Exception {
        String envelope = "{\"status\":\"success\",\"value\":" + RESPONSE.formatted(ROW) + "}";
        String current = envelope.replace("\"complete\":true", "\"complete\":true,\"scheduleVersion\":2");
        check(ScheduleResponse.decodeQuery(current.getBytes(java.nio.charset.StandardCharsets.UTF_8)).scope().equals(OWNER),
                "versioned query rejected");
        for (String invalid : List.of(envelope, current.replace("success", "error"),
                current.replace("\"active\":true", "\"active\":false,\"active\":true"))) {
            try {
                ScheduleResponse.decodeQuery(invalid.getBytes(java.nio.charset.StandardCharsets.UTF_8));
                throw new AssertionError("invalid planner query accepted");
            } catch (IllegalArgumentException | java.io.IOException expected) { }
        }
    }

    public static void main(String[] args) throws Exception {
        replayBeforeAndAfterFire();
        editThenSnooze();
        routesAndGrants();
        permissionAndIncompleteReads();
        sessionAndReadOrdering();
        scheduleEligibility();
        changedCallbackIdentity();
        wireSchedule();
        retainOnlyAnUnchangedArmedCallback();
        wireScopeAndAuthority();
        invalidWireIsAtomic();
        wireRowLimitAndTicketOrdering();
        plannerRequiresVersionedSuccessfulQuery();
        System.out.println("13 synthetic reminder reconciliation and wire sequences passed");
    }
}
