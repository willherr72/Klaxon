package dev.klaxon.v2.androiddevelopment;

import android.content.Context;
import dev.klaxon.p0session.FixtureStore;
import dev.klaxon.v2.capture.ProtectedCapture;

public final class AndroidPendingCapture {
    static final String BASE_SLOT = ProtectedCapture.BASE_SLOT;

    private AndroidPendingCapture() {}

    public static String access(Context host, String name, String trustedOwner, String action, String scopeJson,
            String entryJson, String operationId) {
        return ProtectedCapture.access(host, BuildConfig.APPLICATION_ID, name, trustedOwner, action,
                scopeJson, entryJson, operationId, FixtureStore::new);
    }
}
