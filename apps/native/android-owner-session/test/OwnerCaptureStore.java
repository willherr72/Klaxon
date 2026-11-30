package dev.klaxon.ownersessiontest;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Context;
import android.os.Bundle;
import android.os.Process;
import dev.klaxon.v2.capture.ProtectedCapture;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.Key;
import java.security.KeyStore;
import java.security.MessageDigest;

/** Exercises the shared store with synthetic inputs under the disposable target UID. */
public final class OwnerCaptureStore extends Instrumentation {
    private static final String APP = "dev.klaxon.v2.ownercandidate.doffline_proof_v2";
    private static final String ORIGIN = "https://offline-proof-v2.convex.cloud";
    private static final String OWNER = "synthetic-user";
    private static final String SCOPE = "{\"userId\":\"synthetic-user\",\"workspaceId\":\"row-a\",\"workspacePublicId\":\"workspace-a\"}";
    private static final String OP = "db4217c5-3e32-4d4a-bcff-ff4abc016bb8";
    private static final String PUBLIC = "ab2470c0-e4ad-42db-89bc-b22472e9661d";
    private static final String BODY = "  Synthetic pending capture\n\u270f  ";
    private String phase;
    private String expectedDigest;

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        phase = args.getString("phase");
        expectedDigest = args.getString("digest");
        start();
    }

    private static String digest(byte[] bytes) throws Exception {
        return java.util.HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
    }

    private String access(String slot, String owner, String scope, String action, String entry, String op) {
        return ProtectedCapture.access(getTargetContext(), APP, slot, owner, action, scope, entry, op);
    }

    private static void check(boolean condition, String failure) {
        if (!condition) throw new AssertionError(failure);
    }

    private String verify() throws Exception {
        Context target = getTargetContext();
        check(APP.equals(target.getPackageName()) && target.getApplicationInfo().uid == Process.myUid(), "target-uid");
        String slot = "planner-pending-capture-v1-" + digest(ORIGIN.getBytes(StandardCharsets.UTF_8));
        Path file = target.getNoBackupFilesDir().toPath().resolve(slot + ".bin");
        String entry = new JSONObject().put("operationId", OP).put("publicId", PUBLIC).put("body", BODY).toString();
        if ("seed".equals(phase)) {
            check(!Files.exists(file), "previous-file");
            check("null".equals(access(slot, OWNER, SCOPE, "read", null, null)), "fresh-read");
            check("null".equals(access(slot, OWNER, SCOPE, "save", entry, null)), "save");
        } else {
            check("resume".equals(phase), "unknown-phase");
            check(expectedDigest != null && expectedDigest.equals(digest(Files.readAllBytes(file))), "persisted-ciphertext");
        }
        byte[] bytes = Files.readAllBytes(file);
        String sealedDigest = digest(bytes);
        KeyStore keys = KeyStore.getInstance("AndroidKeyStore");
        keys.load(null);
        Key key = keys.getKey(APP + ".v1." + slot, null);
        check(key != null && "AES".equals(key.getAlgorithm()) && key.getEncoded() == null, "protected-key");
        String raw = new String(bytes, StandardCharsets.ISO_8859_1);
        for (String field : new String[]{OWNER, "workspace-a", OP, PUBLIC, "Synthetic pending capture"})
            check(!raw.contains(field), "plaintext");
        JSONObject saved = new JSONObject(access(slot, OWNER, SCOPE, "read", null, null));
        check(saved.length() == 3 && OP.equals(saved.getString("operationId"))
                && PUBLIC.equals(saved.getString("publicId")) && BODY.equals(saved.getString("body")), "round-trip");
        if ("resume".equals(phase)) {
            check("null".equals(access(slot, OWNER, SCOPE, "save", entry, null)), "exact-retry");
            check("pending-capture-exists".equals(access(slot, OWNER, SCOPE, "save", entry.replace("Synthetic", "Other"), null)), "changed-entry");
            check("pending-capture-exists".equals(access(slot, OWNER, SCOPE, "save", entry.replace(OP, PUBLIC), null)), "second-capture");
            String otherScope = SCOPE.replace("workspace-a", "workspace-b");
            check("null".equals(access(slot, OWNER, otherScope, "read", null, null)), "foreign-read");
            check("null".equals(access(slot, OWNER, otherScope, "clear", null, OP)), "foreign-clear");
            String accountScope = SCOPE.replace(OWNER, "other-user");
            check("null".equals(access(slot, "other-user", accountScope, "read", null, null)), "other-account-read");
            check("pending-capture-exists".equals(access(slot, "other-user", accountScope, "save", entry, null)), "other-account-overwrite");
            check("unavailable".equals(access(slot, "other-user", SCOPE, "save", entry, null)), "wrong-owner");
            check("null".equals(access(slot, OWNER, SCOPE, "clear", null, PUBLIC)), "stale-clear");
            check(sealedDigest.equals(digest(Files.readAllBytes(file))), "replaced-original");
            check("null".equals(access(slot, OWNER, SCOPE, "clear", null, OP)), "ack-clear");
            check("null".equals(access(slot, OWNER, SCOPE, "read", null, null)), "ack-read");
        }
        return sealedDigest;
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        try {
            result.putString("sealedDigest", verify());
            result.putInt("targetPid", Process.myPid());
            result.putString("captureStore", phase);
            finish(Activity.RESULT_OK, result);
        } catch (Exception | AssertionError failure) {
            result.putString("captureStore", failure instanceof AssertionError
                    ? failure.getMessage() : failure.getClass().getSimpleName());
            finish(Activity.RESULT_CANCELED, result);
        }
    }
}
