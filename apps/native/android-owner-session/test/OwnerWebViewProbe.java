package dev.klaxon.ownersessiontest;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Intent;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/** Shared origin, offline and sign-in form checks in the packaged owner WebView. */
public abstract class OwnerWebViewProbe extends Instrumentation {
    protected static final String APP = "dev.klaxon.v2.ownercandidate.doffline_proof_v2";
    private static final String ACTIVITY = "dev.klaxon.v2.ownercandidate.MainActivity";

    protected final WebView findWebView(View view) {
        if (view instanceof WebView) return (WebView) view;
        if (view instanceof ViewGroup group) {
            for (int i = 0; i < group.getChildCount(); i++) {
                WebView found = findWebView(group.getChildAt(i));
                if (found != null) return found;
            }
        }
        return null;
    }

    protected final String evaluate(Activity activity, String script) throws InterruptedException {
        CountDownLatch done = new CountDownLatch(1);
        AtomicReference<String> result = new AtomicReference<>("null");
        runOnMainSync(() -> {
            WebView webView = findWebView(activity.getWindow().getDecorView());
            if (webView == null) {
                done.countDown();
            } else {
                webView.evaluateJavascript(script, reply -> {
                    result.set(reply);
                    done.countDown();
                });
            }
        });
        if (!done.await(5, TimeUnit.SECONDS)) throw new AssertionError("WebView callback timed out");
        return result.get();
    }

    protected final Activity openOwnerForm() throws InterruptedException {
        if (!APP.equals(getTargetContext().getPackageName())) throw new AssertionError();
        Intent intent = new Intent(Intent.ACTION_MAIN).setClassName(APP, ACTIVITY)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        Activity activity = startActivitySync(intent);
        long deadline = SystemClock.elapsedRealtime() + 60000;
        while (!"true".equals(evaluate(activity, """
                location.origin === 'http://tauri.localhost' && !navigator.onLine &&
                window.__KLAXON_NATIVE_OWNER_SESSION__?.origin === 'https://offline-proof-v2.convex.cloud' &&
                window.__KLAXON_NATIVE_OWNER_SESSION__?.platform === 'android' &&
                typeof window.__TAURI_INTERNALS__?.invoke === 'function' &&
                !!document.querySelector('input[type=password]')
                """))) {
            if (SystemClock.elapsedRealtime() >= deadline) throw new AssertionError();
            SystemClock.sleep(200);
        }
        return activity;
    }
}
