package dev.klaxon.v2.androiddevelopment;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Context;
import android.os.Bundle;
import dev.klaxon.p0session.FixtureStore;
import org.json.JSONObject;
import java.nio.channels.FileChannel;
import java.nio.channels.FileLock;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.Arrays;

/** Synthetic captures only, run against a disposable Development install. */
public final class PendingCaptureInstrumentation extends Instrumentation {
    private static final String SLOT = "planner-pending-capture-v1";
    private static final String OWNER = "synthetic-owner";
    private static final String SCOPE = "{\"userId\":\"synthetic-owner\",\"workspaceId\":\"internal-one\",\"workspacePublicId\":\"public-one\"}";
    private static final String OP = "8849713c-b526-4564-8059-72bc7f33ba38";
    private static final String PUBLIC = "3de3011f-27b7-48a8-a5e1-af96609961b0";
    private static final String BODY = "  Synthetic private capture\n\u270f  ";
    private static final String ABSENT = "null", ERROR = "unavailable", CONFLICT = "pending-capture-exists";

    private static String entry(String body) throws Exception {
        return new JSONObject().put("publicId", PUBLIC).put("body", body).put("operationId", OP).toString();
    }

    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }

    private String call(String owner, String action, String scope, String entry, String operation) {
        return AndroidPendingCapture.access(getTargetContext(), SLOT, owner, action, scope, entry, operation);
    }

    private String read() { return call(OWNER, "read", SCOPE, null, null); }
    private String save(String entry) { return call(OWNER, "save", SCOPE, entry, null); }
    private String clear() { return call(OWNER, "clear", SCOPE, null, OP); }

    private void verify() throws Exception {
        Context host = getTargetContext();
        check("dev.klaxon.v2.androiddevelopment".equals(host.getPackageName()), "invalid target");
        Path file = host.getNoBackupFilesDir().toPath().resolve(SLOT + ".bin");
        Path fault = host.getCacheDir().toPath().resolve("p0-discard-synced-stage");
        String original = entry(BODY);
        check(ABSENT.equals(read()), "fresh slot");
        Path lock = file.resolveSibling(SLOT + ".lock");
        try (FileChannel channel = FileChannel.open(lock, StandardOpenOption.WRITE);
                FileLock occupied = channel.lock()) {
            check(ERROR.equals(save(original)), "busy slot accepted save");
        }
        Files.createFile(fault);
        try {
            check(ERROR.equals(save(original)), "failed seed reported success");
        } finally { Files.delete(fault); }
        check(ABSENT.equals(read()), "failed seed retained data");
        check(ABSENT.equals(save(original)), "initial save");
        byte[] protectedBytes = Files.readAllBytes(file);
        String raw = new String(protectedBytes, StandardCharsets.ISO_8859_1);
        for (String secret : new String[]{OWNER, "internal-one", "public-one", OP, PUBLIC, "Synthetic private capture"}) {
            check(!raw.contains(secret), "unsealed capture data");
        }
        JSONObject restored = new JSONObject(read());
        check(restored.length() == 3 && OP.equals(restored.getString("operationId"))
                && PUBLIC.equals(restored.getString("publicId")) && BODY.equals(restored.getString("body")), "restored entry");
        check(ABSENT.equals(save(original)) && CONFLICT.equals(save(entry("different"))), "idempotence");
        check(CONFLICT.equals(save(original.replace(OP, PUBLIC))) && CONFLICT.equals(save(original.replace(PUBLIC, OP))), "distinct IDs");
        for (String otherScope : new String[]{SCOPE.replace("internal-one", "internal-two"),
                SCOPE.replace("public-one", "public-two"), SCOPE.replace(OWNER, "synthetic-other")}) {
            String otherOwner = new JSONObject(otherScope).getString("userId");
            check(ABSENT.equals(call(otherOwner, "read", otherScope, null, null)), "scope leaked capture");
            check(CONFLICT.equals(call(otherOwner, "save", otherScope, original, null)), "scope overwrote capture");
            check(ABSENT.equals(call(otherOwner, "clear", otherScope, null, OP)), "scope clear");
        }
        check(ABSENT.equals(call("synthetic-other", "read", SCOPE, null, null)), "untrusted owner read");
        check(ERROR.equals(call("synthetic-other", "save", SCOPE, original, null)), "untrusted owner save");
        check(ABSENT.equals(call("synthetic-other", "clear", SCOPE, null, OP)), "untrusted owner clear");
        check(ABSENT.equals(call(OWNER, "clear", SCOPE, null, PUBLIC)), "stale clear");
        check(Arrays.equals(protectedBytes, Files.readAllBytes(file)), "unrelated operation changed slot");
        // AtomicFile can report publish failures only via log. A discarded stage must preserve the old capture.
        Files.createFile(fault);
        try { check(ERROR.equals(clear()), "failed clear reported success"); }
        finally { Files.delete(fault); }
        check(Arrays.equals(protectedBytes, Files.readAllBytes(file)), "failed clear changed slot");
        check(ABSENT.equals(clear()) && ABSENT.equals(read()) && ABSENT.equals(clear()), "matching clear");
        for (String invalid : new String[]{original.replace(OP, "00000000-0000-0000-0000-000000000000"),
                original.replace(PUBLIC, "1-1-1-1-1"), original.replace(OP, OP.replace("8059", "7059")),
                original.replace("}", ",\"extra\":true}"), original.replace("}", ",\"body\":\"other\"}"),
                original + " 0", entry("\t\n \ufeff"), entry("\ud83d\udcdd".repeat(16_384) + "x")}) {
            check(ERROR.equals(save(invalid)), "invalid entry accepted");
        }
        check(ERROR.equals(call(OWNER, "save", SCOPE.replace("public-one", "public one"), original, null)), "invalid scope");
        check(ERROR.equals(call(OWNER, "clear", SCOPE, null, "1-1-1-1-1")), "invalid operation");
        check(ABSENT.equals(save(entry("\ud83d\udcdd".repeat(16_384)))), "UTF-16 limit");
        FixtureStore store = new FixtureStore(host);
        store.rotate(SLOT, "{}".getBytes(StandardCharsets.UTF_8));
        assertUnchanged(file, original);
        for (byte[] damaged : new byte[][]{new byte[2], Arrays.copyOf(protectedBytes, protectedBytes.length),
                new byte[300_000]}) {
            damaged[0] ^= 1;
            Files.write(file, damaged);
            assertUnchanged(file, original);
        }
        store.forget(SLOT);
        Files.write(file, protectedBytes);
        assertUnchanged(file, original);
    }

    private void assertUnchanged(Path path, String entry) throws Exception {
        byte[] before = Files.readAllBytes(path);
        check(ERROR.equals(read()) && ERROR.equals(save(entry)) && ERROR.equals(clear()), "unavailable slot accepted");
        check(Arrays.equals(before, Files.readAllBytes(path)), "corrupt slot modified");
    }

    @Override public void onCreate(Bundle args) { super.onCreate(args); start(); }

    @Override public void onStart() {
        Bundle result = new Bundle();
        try {
            verify();
            result.putString("pendingCapture", "passed");
            finish(Activity.RESULT_OK, result);
        } catch (Throwable failure) {
            result.putString("failure", failure instanceof AssertionError ? failure.getMessage() : failure.getClass().getSimpleName());
            finish(Activity.RESULT_CANCELED, result);
        }
    }
}
