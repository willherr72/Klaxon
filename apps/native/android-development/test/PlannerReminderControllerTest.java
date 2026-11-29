package dev.klaxon.v2.androiddevelopment;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import static dev.klaxon.v2.androiddevelopment.ReminderSchedule.*;

public final class PlannerReminderControllerTest {
    static final Scope OWNER = new Scope("workspace", "user", "device");
    static final Grant GRANT = new Grant(true, 1, true, 1);
    static final Occurrence A = row("a", 100, 1);
    static Occurrence row(String id, long at, long revision) {
        return new Occurrence(id, revision, at, State.PENDING, false, Route.NATIVE, 1);
    }
    static ScheduleResponse snap(Occurrence... rows) {
        return new ScheduleResponse(OWNER, GRANT, true, List.of(rows));
    }
    static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }
    static final class Fixture implements AlarmSink {
        long now;
        boolean permitted = true;
        int reads, posts;
        final Map<String, Alarm> armed = new HashMap<>();
        final ReminderSchedule schedule = new ReminderSchedule(this, () -> now, () -> permitted);
        final PlannerReminderController controller = new PlannerReminderController(OWNER, GRANT, schedule, () -> permitted);
        Fixture() { schedule.bind(OWNER); }
        public void plan(Alarm alarm) { armed.put(alarm.occurrence().publicId(), alarm); }
        public void cancel(Alarm alarm) { armed.remove(alarm.occurrence().publicId(), alarm); }
        void pulse(String challenge) {
            controller.confirm(challenge);
            if (controller.beginRead()) reads++;
        }
        void alarm(Alarm alarm) {
            controller.alarm(alarm, () -> { if (schedule.claim(alarm)) posts++; });
        }
        Alarm arm() {
            controller.changed(snap(A));
            pulse(null);
            check("enabled".equals(controller.complete(snap(A))), "first authenticated read");
            return armed.get("a");
        }
    }
    static void churn() {
        Fixture f = new Fixture();
        for (int n = 0; n < 8; n++) {
            ScheduleResponse before = snap(A, row("other", 200, n + 1));
            f.controller.changed(before);
            f.pulse(null);
            f.controller.changed(snap(A, row("other", 200, n + 2)));
            f.controller.complete(before);
        }
        check(f.armed.containsKey("a"), "unrelated updates starved stable future assignment");
        f.now = 100;
        f.alarm(f.armed.get("a"));
        f.pulse(f.controller.challenge());
        f.controller.changed(snap(A, row("unrelated", 400, 1)));
        f.controller.complete(snap(A));
        check(f.posts == 1, "unrelated update starved confirmed due callback");
    }
    static void preCallbackConfirm() {
        Fixture f = new Fixture();
        Alarm alarm = f.arm();
        String inFlight = f.controller.challenge();
        f.now = 100;
        f.alarm(alarm);
        f.pulse(inFlight);
        check(f.reads == 1, "confirm initiated before OS callback released its wait");
        f.pulse(f.controller.challenge());
        check(f.reads == 2, "post-alarm challenge did not request authenticated read");
        f.controller.complete(snap(A));
        check(f.posts == 1, "confirmed occurrence did not post");

        // A pre-callback confirm may legitimately start a dirty schedule read. Its result cannot
        // deliver the callback, even when the new challenge is confirmed before that read returns.
        Fixture g = new Fixture();
        Alarm second = g.arm();
        g.controller.changed(snap(A, row("b", 200, 1)));
        String earlier = g.controller.challenge();
        g.now = 100;
        g.alarm(second);
        g.pulse(earlier);
        g.pulse(g.controller.challenge());
        g.controller.complete(snap(A));
        check(g.posts == 0 && g.reads == 2, "pre-confirmation read released due callback");
        g.pulse(null);
        g.controller.complete(snap(A));
        check(g.posts == 1 && g.reads == 3, "post-confirmation read failed to deliver");
    }

    static void overlappingCallbacks() {
        Fixture f = new Fixture();
        Occurrence b = row("b", 100, 1);
        f.controller.changed(snap(A, b));
        f.pulse(null);
        f.controller.complete(snap(A, b));
        f.now = 100;
        f.alarm(f.armed.get("a"));
        String first = f.controller.challenge();
        f.alarm(f.armed.get("b")); // This listener arrived after the challenge was observed.
        f.pulse(first);
        f.pulse(f.controller.challenge()); // Second confirmation while the first read is in flight.
        f.controller.complete(snap(A, b));
        check(f.posts == 1 && f.armed.containsKey("b"), "first read delivered a later callback");
        f.pulse(first);
        f.controller.complete(snap(A, b));
        check(f.posts == 2 && f.reads == 3, "second confirmed callback missed its own read");
    }

    static void editsAndReleaseDuringRead() {
        for (ScheduleResponse change : List.of(snap(), snap(row("a", 250, 2)),
                snap(new Occurrence("a", 1, 100, State.PENDING, false, Route.NATIVE, 2)))) {
            Fixture f = new Fixture();
            Alarm old = f.arm();
            f.now = 100;
            f.alarm(old);
            f.pulse(f.controller.challenge());
            f.controller.changed(change);
            check(f.armed.isEmpty(), "listener survived its subscription veto");
            f.controller.changed(snap(A)); // A transient veto must also fence the in-flight read.
            f.controller.complete(snap(A));
            check(f.posts == 0 && f.armed.isEmpty(), "late read revived a withdrawn token");
            f.now++;
            f.pulse(null);
            f.controller.complete(snap(A));
            check(f.armed.isEmpty(), "a later read armed a newly discovered overdue row");
        }
    }

    static void freshAuthorityAndRetention() {
        Occurrence retained = new Occurrence("a", 1, 100, State.RETAIN_ARMED, false, Route.NATIVE, 1);
        for (int late : List.of(0, 299999, 300000)) {
            Fixture f = new Fixture();
            Alarm alarm = f.arm();
            f.now = 100 + late;
            f.alarm(alarm);
            f.alarm(alarm);
            f.pulse(f.controller.challenge());
            f.controller.changed(snap(retained, row("other", 500000, 1)));
            f.controller.complete(snap(retained));
            f.alarm(alarm);
            check(f.posts == (late < 300000 ? 1 : 0), "retention cutoff or duplicate callback");
        }
        Fixture f = new Fixture();
        f.controller.changed(snap(A));
        check(f.armed.isEmpty() && f.controller.status().equals("checking"), "subscription authorized work");
        f.pulse(null);
        f.controller.complete(snap(row("native-only", 200, 1)));
        check(f.armed.isEmpty(), "disagreement between subscription and native read armed a row");
        Fixture released = new Fixture();
        Alarm old = released.arm();
        released.now = 100;
        released.alarm(old);
        released.pulse(released.controller.challenge());
        released.controller.complete(snap());
        check(released.posts == 0 && released.armed.isEmpty(), "stale subscription overrode authoritative release");
    }

    static void lostAuthority() {
        ScheduleResponse withdrawn = new ScheduleResponse(OWNER, new Grant(false, 2, false, 2), true, List.of());
        for (boolean duringRead : List.of(false, true)) {
            Fixture f = new Fixture();
            Alarm old = f.arm();
            f.now = 100;
            f.alarm(old);
            f.pulse(f.controller.challenge());
            if (duringRead) f.controller.changed(withdrawn);
            check(f.controller.complete(duringRead ? snap(A) : withdrawn).equals("pairing"), "withdrawal misclassified");
            check(f.armed.isEmpty() && f.posts == 0, "revoked callback delivered");
        }
        for (ScheduleResponse invalid : new ScheduleResponse[]{null,
                new ScheduleResponse(OWNER, GRANT, false, List.of()),
                new ScheduleResponse(new Scope("another", "user", "device"), GRANT, true, List.of(A))}) {
            Fixture f = new Fixture();
            f.controller.changed(snap(A));
            f.pulse(null);
            check(f.controller.complete(invalid).equals("unavailable") && f.armed.isEmpty(), "unavailable read enabled");
        }
        Fixture f = new Fixture();
        Alarm old = f.arm();
        f.now = 100;
        f.alarm(old);
        f.pulse(f.controller.challenge());
        f.permitted = false;
        check(f.controller.complete(snap(A)).equals("permission") && f.armed.isEmpty() && f.posts == 0,
                "permission loss delivered a callback");
    }

    static void readBudget() {
        Fixture f = new Fixture();
        f.arm();
        for (int n = 0; n < 60; n++) f.pulse(f.controller.challenge());
        check(f.reads == 1, "idle confirmations requested a schedule read");
        f.controller.changed(snap(A, row("other", 200, 1)));
        f.pulse(null);
        for (int n = 0; n < 1000; n++) {
            f.controller.changed(snap(A, row("other", 200, n + 2)));
            f.pulse(null);
        }
        check(f.reads == 2, "in-flight updates started more reads");
        f.controller.complete(snap(A));
        f.pulse(null);
        f.controller.complete(snap(A, row("other", 200, 1001)));
        f.pulse(null);
        check(f.reads == 3 && f.armed.size() == 2, "coalesced changes failed to converge in one follow-up");
    }

    public static void main(String[] args) {
        churn();
        preCallbackConfirm();
        overlappingCallbacks();
        editsAndReleaseDuringRead();
        freshAuthorityAndRetention();
        lostAuthority();
        readBudget();
        System.out.println("7 planner controller sequences passed, including 60 idle pulses and 1000 in-flight changes");
    }
}
