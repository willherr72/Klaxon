package dev.klaxon.v2.androiddevelopment;

import android.content.Context;
import android.util.Base64;
import dev.klaxon.p0session.FixtureStore;
import org.json.JSONArray;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.Signature;
import static dev.klaxon.v2.androiddevelopment.ReminderSchedule.*;

/** Main-looper access to the sealed pending reports. Only the separate fixture creates the key and slot. */
final class AndroidPostReceipts {
    static final String KEY = "klaxon.development.android-post.v1";
    static final String SLOT = "planner-post-receipts-v1";
    private final FixtureStore store;

    AndroidPostReceipts(Context host) throws Exception { store = new FixtureStore(host); }

    private JSONArray read() throws Exception {
        byte[] bytes = store.read(SLOT);
        if (bytes == null || bytes.length > 131072) throw new IllegalStateException();
        JSONArray rows = new JSONArray(new String(bytes, StandardCharsets.UTF_8));
        if (rows.length() > 64) throw new IllegalStateException();
        return rows;
    }

    private void save(JSONArray rows) throws Exception {
        store.rotate(SLOT, rows.toString().getBytes(StandardCharsets.UTF_8));
    }

    void record(Alarm alarm, String subscription, long postedAt) throws Exception {
        JSONArray rows = read();
        if (rows.length() >= 64) return;
        Scope scope = alarm.scope();
        Grant grant = alarm.grant();
        Occurrence row = alarm.occurrence();
        JSONArray message = new JSONArray().put("klaxon.android.post.v1").put(scope.workspaceId()).put(scope.userId())
                .put(scope.deviceId()).put(subscription).put(grant.grantRevision()).put(grant.deviceRevision())
                .put(row.publicId()).put(row.reminderRevision()).put(row.routeRevision()).put(postedAt);
        KeyStore keys = KeyStore.getInstance("AndroidKeyStore");
        keys.load(null);
        Signature signer = Signature.getInstance("SHA256withRSA");
        signer.initSign((PrivateKey) keys.getKey(KEY, null));
        signer.update(message.toString().getBytes(StandardCharsets.UTF_8));
        JSONObject args = new JSONObject().put("workspaceId", scope.workspaceId()).put("deviceId", scope.deviceId())
                .put("subscriptionPublicId", subscription).put("grantRevision", grant.grantRevision())
                .put("deviceRevision", grant.deviceRevision()).put("occurrencePublicId", row.publicId())
                .put("reminderRevision", row.reminderRevision()).put("routeRevision", row.routeRevision())
                .put("postedAt", postedAt).put("signature", Base64.encodeToString(signer.sign(), Base64.NO_WRAP));
        rows.put(new JSONObject().put("userId", scope.userId()).put("args", args));
        save(rows);
    }

    JSONObject next(PlannerReminderSession.Pair pair) throws Exception {
        JSONArray rows = read();
        for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.getJSONObject(i);
            JSONObject args = row.getJSONObject("args");
            if (pair.scope().userId().equals(row.getString("userId")) &&
                    pair.scope().workspaceId().equals(args.getString("workspaceId")) &&
                    pair.scope().deviceId().equals(args.getString("deviceId")) &&
                    pair.subscription().equals(args.getString("subscriptionPublicId")) &&
                    pair.grant().grantRevision() == args.getLong("grantRevision") &&
                    pair.grant().deviceRevision() == args.getLong("deviceRevision")) return args;
        }
        return null;
    }

    void remove(String signature) throws Exception {
        JSONArray rows = read();
        for (int i = 0; i < rows.length(); i++) {
            if (signature.equals(rows.getJSONObject(i).getJSONObject("args").getString("signature"))) {
                rows.remove(i);
                save(rows);
                return;
            }
        }
    }
}
