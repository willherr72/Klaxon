package dev.klaxon.v2.androiddevelopment;

import android.app.Activity;
import android.app.Application;
import android.app.Instrumentation;
import android.os.Bundle;
import android.os.Process;
import android.util.Log;
import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.List;
import java.util.Set;
import static dev.klaxon.v2.androiddevelopment.ReminderSchedule.*;

/** Loaded only by the separate test-only APK into a freshly installed Development target. */
public final class ReceiptInstrumentation extends Instrumentation {
    private static final String TARGET = "dev.klaxon.v2.androiddevelopment";
    private static final Scope OWNER = new Scope("test-workspace", "test-user", "test-device");
    private static final Scope OTHER = new Scope("test-workspace", "test-user", "other-device");
    private static final Scope UNSEEN = new Scope("other-workspace", "test-user", "test-device");
    private static final Occurrence ROW = new Occurrence("fixture-occurrence", 1, 100, State.PENDING,
            false, Route.NATIVE, 1);
    private String phase;

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        phase = args.getString("phase");
        start();
    }

    private static final class Plan implements AlarmSink {
        private final ReminderSchedule model;
        private Alarm alarm;

        Plan(FireReceipts store, Scope scope) {
            model = new ReminderSchedule(this, () -> 100L, () -> true, store);
            model.bind(scope);
            model.reconcile(model.beginRead(), scope, true, new Grant(true, 1, true, 1), List.of(ROW));
        }

        public void plan(Alarm value) { alarm = value; }
        public void cancel(Alarm value) { alarm = null; }
        boolean claim() {
            check(alarm != null, "expected a due alarm");
            return model.claim(alarm);
        }
    }

    private static void check(boolean ok, String message) {
        if (!ok) throw new AssertionError(message);
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        try {
            check(TARGET.equals(Application.getProcessName()), "incorrect target process");
            File home = getTargetContext().getNoBackupFilesDir();
            check(home.equals(new File(getTargetContext().getDataDir(), "no_backup")), "incorrect no-backup path");
            File ledger = new File(home, "fixture-claims");
            File missing = new File(home, "fixture-lost-claims");
            FileFireReceipts store = new FileFireReceipts(ledger);
            FileFireReceipts lost = new FileFireReceipts(missing);
            switch (phase) {
                case "consume":
                    FileFireReceipts.initializeNew(ledger);
                    FileFireReceipts.initializeNew(missing);
                    // Simulate an ambiguous return after a real disk commit. The model must deny success.
                    FireReceipts ambiguous = new FireReceipts() {
                        public void removeRecorded(Scope scope, Set<String> ids) throws IOException {
                            lost.removeRecorded(scope, ids);
                        }
                        public boolean recordIfAbsent(Scope scope, String id) throws IOException {
                            check(lost.recordIfAbsent(scope, id), "ambiguous insert was already consumed");
                            throw new IOException("fixture failure after commit");
                        }
                    };
                    check(!new Plan(ambiguous, OWNER).claim(), "uncertain commit authorized claim");
                    check(new Plan(store, OWNER).claim(), "first durable claim denied");
                    result.putString("receipt", "committed-" + Process.myPid());
                    sendStatus(1, result);
                    Process.killProcess(Process.myPid());
                    return;
                case "replay":
                    check(new Plan(store, OWNER).alarm == null && !store.recordIfAbsent(OWNER, ROW.publicId()),
                            "replayed durable claim");
                    check(new Plan(lost, OWNER).alarm == null, "replayed ambiguous commit");
                    check(new Plan(store, OTHER).claim(), "other device lost its own claim");
                    check(new Plan(store, OTHER).alarm == null, "other device replayed claim");
                    Plan beforeDamage = new Plan(store, UNSEEN);
                    byte[] damaged = Files.readAllBytes(ledger.toPath());
                    damaged[0] ^= 1;
                    Files.write(ledger.toPath(), damaged);
                    check(!beforeDamage.claim(), "damaged checksum authorized pending callback");
                    check(Arrays.equals(damaged, Files.readAllBytes(ledger.toPath())), "claim repaired damage");
                    Plan beforeLoss = new Plan(lost, UNSEEN);
                    Files.delete(missing.toPath());
                    check(!beforeLoss.claim() && !missing.exists(), "missing ledger authorized or recreated");
                    break;
                case "unavailable":
                    byte[] before = Files.readAllBytes(ledger.toPath());
                    check(new Plan(store, UNSEEN).alarm == null, "planned from damaged ledger");
                    check(new Plan(lost, UNSEEN).alarm == null, "planned from absent ledger");
                    for (FileFireReceipts unavailable : List.of(store, lost)) {
                        try {
                            unavailable.recordIfAbsent(OTHER, ROW.publicId());
                            throw new AssertionError("unavailable ledger accepted a write");
                        } catch (IOException expected) { }
                    }
                    check(Arrays.equals(before, Files.readAllBytes(ledger.toPath())) && !missing.exists(),
                            "ordinary open repaired unavailable ledger");
                    break;
                default: throw new AssertionError("unknown fixture phase");
            }
            result.putString("receipt", phase + "-" + Process.myPid());
            finish(Activity.RESULT_OK, result);
        } catch (Throwable error) {
            result.putString("failure", Log.getStackTraceString(error));
            finish(Activity.RESULT_CANCELED, result);
        }
    }
}
