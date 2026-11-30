package dev.klaxon.v2.androiddevelopment;

import java.io.IOException;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import static dev.klaxon.v2.androiddevelopment.ReminderSchedule.*;

/** Offline host test. Each child runs the same Java model and disk store in its own JVM. */
public final class FileFireReceiptsTest {
    private static final Scope OWNER = new Scope("workspace:private", "account:private", "device:private");
    private static final Grant GRANT = new Grant(true, 1, true, 1);
    private static final Occurrence ROW = new Occurrence("occurrence:private", 1, 100, State.PENDING,
            false, Route.NATIVE, 1);

    private static final class Fixture implements AlarmSink {
        long now = 100;
        Alarm alarm;
        final ReminderSchedule schedule;

        Fixture(Path ledger) {
            this(new FileFireReceipts(ledger.toFile()));
        }

        Fixture(FireReceipts receipts) { schedule = new ReminderSchedule(this, () -> now, () -> true, receipts); }

        void read(Scope scope, Occurrence row) {
            schedule.reconcile(schedule.beginRead(), scope, true, GRANT, List.of(row));
        }

        void login(Scope scope) {
            schedule.bind(scope);
            read(scope, ROW);
        }

        public void plan(Alarm planned) { alarm = planned; }
        public void cancel(Alarm cancelled) { alarm = null; }
    }

    private static void check(boolean ok, String message) {
        if (!ok) throw new AssertionError(message);
    }

    private static Process child(Path ledger, Path ready, Path start) throws IOException {
        return new ProcessBuilder(ProcessHandle.current().info().command().orElseThrow(), "-cp",
                System.getProperty("java.class.path"), FileFireReceiptsTest.class.getName(),
                ledger.toString(), ready.toString(), start.toString()).inheritIO().start();
    }

    private static void awaitFile(Path file) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
        while (!Files.exists(file)) {
            if (System.nanoTime() >= deadline) throw new AssertionError("timed out waiting for " + file);
            Thread.sleep(10);
        }
    }

    private static void processRaceAndRestart(Path dir) throws Exception {
        Path ledger = dir.resolve("race"), start = dir.resolve("start");
        FileFireReceipts.initializeNew(ledger.toFile());
        List<Process> children = new ArrayList<>();
        try {
            for (int i = 0; i < 4; i++) children.add(child(ledger, dir.resolve("ready" + i), start));
            for (int i = 0; i < children.size(); i++) awaitFile(dir.resolve("ready" + i));
            Files.createFile(start);
            int claimed = 0;
            for (Process child : children) {
                check(child.waitFor(20, TimeUnit.SECONDS), "claim worker timed out");
                int exit = child.exitValue();
                check(exit == 10 || exit == 11, "unexpected worker exit " + exit);
                if (exit == 10) claimed++;
            }
            check(claimed == 1, "expected exactly one durable claim, got " + claimed);
        } finally {
            for (Process child : children) if (child.isAlive()) child.destroyForcibly().waitFor();
        }

        Fixture reopened = new Fixture(ledger);
        reopened.login(OWNER);
        check(reopened.alarm == null, "restart replayed a claim at the exact due time");
        Occurrence revised = new Occurrence(ROW.publicId(), 2, 110, State.SNOOZED, false, Route.NATIVE, 2);
        reopened.read(OWNER, revised);
        check(reopened.alarm == null, "revision or trigger change revived a consumed occurrence ID");
        for (Scope other : List.of(new Scope("other", OWNER.userId(), OWNER.deviceId()),
                new Scope(OWNER.workspaceId(), "other", OWNER.deviceId()),
                new Scope(OWNER.workspaceId(), OWNER.userId(), "other"))) {
            reopened.login(other);
            check(reopened.schedule.claim(reopened.alarm), "independent scope lost its first claim");
            reopened.schedule.bind(null);
            reopened.login(OWNER);
            check(reopened.alarm == null, "reauthentication revived a claim");
        }
        byte[] data = Files.readAllBytes(ledger);
        check(data.length == 32 * (4 + 1), "expected four receipt digests and one ledger checksum");
        for (String field : List.of(OWNER.workspaceId(), OWNER.userId(), OWNER.deviceId(), ROW.publicId())) {
            check(!new String(data, StandardCharsets.ISO_8859_1).contains(field), "raw ID retained");
        }
        try {
            FileFireReceipts.initializeNew(ledger.toFile());
            throw new AssertionError("reinitialized existing receipt ledger");
        } catch (IOException expected) {
            check(Arrays.equals(data, Files.readAllBytes(ledger)), "reinitialization changed ledger");
        }
    }

    private static void opaqueFields(Path dir) throws Exception {
        Path ledger = dir.resolve("opaque");
        FileFireReceipts.initializeNew(ledger.toFile());
        FileFireReceipts receipts = new FileFireReceipts(ledger.toFile());
        check(receipts.recordIfAbsent(new Scope("a:b", "c", "d"), "e"), "first opaque key");
        check(receipts.recordIfAbsent(new Scope("a", "b:c", "d"), "e"), "scope field boundaries lost");
        check(receipts.recordIfAbsent(new Scope("a", "b", "c"), "d:e"), "occurrence field boundary lost");
        check(receipts.recordIfAbsent(new Scope("a", "b", "c:d"), "e"), "device field boundary lost");
    }

    private static void dispatchAndLocalClaim(Path dir) throws Exception {
        String armed = """
                {"scope":{"workspaceId":"workspace:private","userId":"account:private","deviceId":"device:private"},
                 "scheduleVersion":2,"complete":true,"grant":{"enabled":true,"active":true,"grantRevision":1,"deviceRevision":1},
                 "rows":[{"publicId":"occurrence:private","reminderRevision":1,"triggerAt":100,"state":"pending",
                          "dormant":false,"route":"native","routeRevision":1}]}
                """;
        String dispatched = armed.replace("pending", "retain_armed");
        for (boolean clientFirst : List.of(false, true)) {
            Path ledger = dir.resolve("dispatch-" + clientFirst);
            FileFireReceipts.initializeNew(ledger.toFile());
            long empty = Files.size(ledger);
            Fixture f = new Fixture(ledger);
            f.now = 99;
            f.schedule.bind(OWNER);
            f.schedule.acceptResponse(f.schedule.beginRead(), OWNER, armed);
            Alarm callback = f.alarm;
            check(callback != null, "missing initial callback");
            f.now = 100;
            if (clientFirst) check(f.schedule.claim(callback), "client-first claim");
            for (int i = 0; i < 2; i++) f.schedule.acceptResponse(f.schedule.beginRead(), OWNER, dispatched);
            if (!clientFirst) {
                check(Files.size(ledger) == empty, "dispatch wrote a local fire receipt");
                check(f.alarm == callback && f.schedule.claim(callback), "dispatch cancelled the armed callback");
            }
            f.schedule.acceptResponse(f.schedule.beginRead(), OWNER, dispatched);
            check(f.alarm == null && !f.schedule.claim(callback), "dispatch replay authorized another claim");
            Fixture reopened = new Fixture(ledger);
            reopened.login(OWNER);
            check(reopened.alarm == null && Files.size(ledger) == empty + 32, "stale pending replayed after restart");
        }
    }

    private static void storageFailures(Path dir) throws Exception {
        Path ledger = dir.resolve("damaged");
        Fixture f = new Fixture(ledger);
        f.login(OWNER);
        check(f.alarm == null && !Files.exists(ledger), "missing ledger was trusted or recreated");
        FileFireReceipts.initializeNew(ledger.toFile());
        Scope second = new Scope("other", OWNER.userId(), OWNER.deviceId());
        f.login(OWNER);
        check(f.schedule.claim(f.alarm), "first receipt");
        byte[] original = Files.readAllBytes(ledger);
        byte[] corrupt = original.clone();
        corrupt[corrupt.length - 1] ^= 1;
        for (byte[] damaged : List.of(corrupt, Arrays.copyOf(original, original.length - 1),
                Arrays.copyOf(original, original.length - 32), new byte[0])) {
            f.login(second);
            Alarm beforeDamage = f.alarm;
            check(beforeDamage != null, "unseen occurrence missing");
            Files.write(ledger, damaged);
            check(!f.schedule.claim(beforeDamage) && f.alarm == null, "damaged ledger allowed claim");
            f.login(OWNER);
            check(f.alarm == null && Arrays.equals(damaged, Files.readAllBytes(ledger)),
                    "damaged ledger was trusted or repaired");
            Files.write(ledger, original);
        }
        f.login(second);
        Alarm beforeLoss = f.alarm;
        Files.delete(ledger);
        check(!f.schedule.claim(beforeLoss) && !Files.exists(ledger), "claim recreated missing ledger");
    }

    private static void ambiguousClaim(Path dir) throws Exception {
        Path ledger = dir.resolve("uncertain");
        FileFireReceipts.initializeNew(ledger.toFile());
        FileFireReceipts disk = new FileFireReceipts(ledger.toFile());
        Fixture f = new Fixture(new FireReceipts() {
            public void removeRecorded(Scope scope, Set<String> ids) throws IOException {
                disk.removeRecorded(scope, ids);
            }
            public boolean recordIfAbsent(Scope scope, String id) throws IOException {
                check(disk.recordIfAbsent(scope, id), "expected first insert");
                throw new IOException("simulated error after commit");
            }
        });
        f.login(OWNER);
        check(f.alarm != null && !f.schedule.claim(f.alarm), "uncertain commit authorized a claim");
        Fixture reopened = new Fixture(ledger);
        reopened.login(OWNER);
        check(reopened.alarm == null, "uncertain commit replayed after restart");

        reopened.login(new Scope("other", OWNER.userId(), OWNER.deviceId()));
        try (FileChannel channel = FileChannel.open(ledger, StandardOpenOption.WRITE)) {
            channel.lock();
            check(reopened.alarm != null && !reopened.schedule.claim(reopened.alarm),
                    "could not safely acquire file lock");
        }
    }

    private static void exhaustionAndServerFired(Path dir) throws Exception {
        Path ledger = dir.resolve("full");
        FileFireReceipts.initializeNew(ledger.toFile());
        FileFireReceipts receipts = new FileFireReceipts(ledger.toFile());
        Fixture f = new Fixture(ledger);
        f.login(OWNER);
        f.read(OWNER, new Occurrence(ROW.publicId(), 1, 100, State.FIRED, false, Route.NATIVE, 1));
        Fixture reopened = new Fixture(ledger);
        reopened.login(OWNER);
        check(reopened.alarm == null, "server-fired receipt lost on restart");
        Scope second = new Scope("other", OWNER.userId(), OWNER.deviceId());
        reopened.login(second);
        check(reopened.alarm != null, "could not plan before capacity race");
        for (int i = 1; i < FileFireReceipts.MAX_RECEIPTS; i++) {
            check(receipts.recordIfAbsent(OWNER, "fixture-" + i), "capacity reached early");
        }
        long fullSize = Files.size(ledger);
        check(!reopened.schedule.claim(reopened.alarm), "receipt exhaustion authorized a new claim");
        check(Files.size(ledger) == fullSize, "exhausted ledger grew");
        reopened.login(second);
        check(reopened.alarm == null, "exhausted ledger kept planning new claims");
        reopened.login(OWNER);
        check(reopened.alarm == null, "receipt evicted on exhaustion");
    }

    public static void main(String[] args) throws Exception {
        if (args.length == 3) {
            Fixture f = new Fixture(Path.of(args[0]));
            f.login(OWNER);
            check(f.alarm != null, "worker failed to plan before race");
            Files.writeString(Path.of(args[1]), "", StandardOpenOption.CREATE_NEW);
            awaitFile(Path.of(args[2]));
            // Simulate abrupt process death immediately after the claim decision.
            Runtime.getRuntime().halt(f.schedule.claim(f.alarm) ? 10 : 11);
        }
        Path dir = Files.createTempDirectory("android-development-fire-receipts");
        try {
            processRaceAndRestart(dir);
            dispatchAndLocalClaim(dir);
            opaqueFields(dir);
            storageFailures(dir);
            ambiguousClaim(dir);
            exhaustionAndServerFired(dir);
            System.out.println("Disk receipt restart, concurrent claim, scope, storage failure and capacity tests passed");
        } finally {
            try (var entries = Files.list(dir)) {
                for (Path child : entries.toList()) Files.delete(child);
            }
            Files.delete(dir);
        }
    }
}
