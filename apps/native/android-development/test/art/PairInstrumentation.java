package dev.klaxon.v2.androiddevelopment;

import android.app.Activity;
import android.app.Instrumentation;
import android.os.Bundle;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import dev.klaxon.p0session.FixtureStore;
import org.json.JSONObject;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import static dev.klaxon.v2.androiddevelopment.ReminderSchedule.Scope;

/** Installed only by the fresh-emulator fixture. No pairing writer ships in the target's planner. */
public final class PairInstrumentation extends Instrumentation {
    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        Bundle result = new Bundle();
        try {
            FixtureStore store = new FixtureStore(getTargetContext());
            String slot = PlannerReminderSession.SLOT;
            if (!"no-key/no-file".equals(store.inventory(slot))) throw new IllegalStateException();
            JSONObject pair = new JSONObject().put("origin", "http://127.0.0.1:3230");
            for (String field : new String[]{"workspaceId", "userId", "deviceId", "subscriptionPublicId"}) {
                String id = args.getString(field);
                if (id == null || !id.matches("[a-zA-Z0-9-]{1,128}")) throw new IllegalArgumentException();
                pair.put(field, id);
            }
            for (String field : new String[]{"grantRevision", "deviceRevision"}) {
                long revision = Long.parseLong(args.getString(field));
                if (revision <= 0) throw new IllegalArgumentException();
                pair.put(field, revision);
            }
            File ledger = new File(getTargetContext().getNoBackupFilesDir(), AndroidReminderAlarms.RECEIPTS);
            FileFireReceipts.initializeNew(ledger);
            String consumed = args.getString("consumed");
            if (consumed != null) {
                if (!consumed.matches("[a-f0-9]{64}")) throw new IllegalArgumentException();
                new FileFireReceipts(ledger).recordIfAbsent(new Scope(pair.getString("workspaceId"),
                        pair.getString("userId"), pair.getString("deviceId")), consumed);
            }
            KeyStore keys = KeyStore.getInstance("AndroidKeyStore");
            keys.load(null);
            if (keys.containsAlias(AndroidPostReceipts.KEY)) throw new IllegalStateException();
            KeyPairGenerator generator = KeyPairGenerator.getInstance("RSA", "AndroidKeyStore");
            generator.initialize(new KeyGenParameterSpec.Builder(AndroidPostReceipts.KEY, KeyProperties.PURPOSE_SIGN)
                    .setKeySize(2048).setDigests(KeyProperties.DIGEST_SHA256)
                    .setSignaturePaddings(KeyProperties.SIGNATURE_PADDING_RSA_PKCS1).build());
            var publicKey = generator.generateKeyPair().getPublic();
            store.seed(AndroidPostReceipts.SLOT, "[]".getBytes(StandardCharsets.UTF_8));
            store.seed(slot, pair.toString().getBytes(StandardCharsets.UTF_8));
            result.putString("postPublicKey", Base64.encodeToString(publicKey.getEncoded(), Base64.NO_WRAP));
            result.putString("pair", "provisioned");
            finish(Activity.RESULT_OK, result);
        } catch (Exception unavailable) {
            finish(Activity.RESULT_CANCELED, result);
        }
    }
}
