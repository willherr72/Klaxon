package dev.klaxon.ownersessiontest;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;

/** Runs in the disposable, same-signer candidate process through Android instrumentation. */
public final class OwnerCommands extends OwnerWebViewProbe {
    private static final String SCOPE_A = "[\"synthetic-user\",\"row-a\",\"workspace-a\"]";
    private static final String SCOPE_B = "[\"synthetic-user\",\"row-b\",\"workspace-b\"]";

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        start();
    }

    private String take(Activity activity, String command, boolean accept, String scope) throws InterruptedException {
        String scopeArg = scope == null ? "" : ",scope:" + org.json.JSONObject.quote(scope);
        evaluate(activity, "window.__intentProbe = {done:false}; void window.__TAURI_INTERNALS__.invoke('"
            + command + "', {accept:" + accept + scopeArg + "}).then(value => { window.__intentProbe = {done:true, value}; },"
            + " () => { window.__intentProbe = {done:true, value:'command-failed'}; })");
        long deadline = SystemClock.elapsedRealtime() + 5000;
        while (!"true".equals(evaluate(activity, "window.__intentProbe.done"))) {
            if (SystemClock.elapsedRealtime() >= deadline) throw new AssertionError("intent command timed out");
            SystemClock.sleep(25);
        }
        return evaluate(activity, "window.__intentProbe.value");
    }

    private void checkOneShot(Activity activity, String command, String scope, Intent delivery, String expected) throws Exception {
        if (!"null".equals(take(activity, command, true, scope))) throw new AssertionError("previous delivery survived");
        // Exercise the warm Activity callback. The host also checks OS VIEW and chooser dispatch.
        runOnMainSync(() -> callActivityOnNewIntent(activity, delivery));
        long deadline = SystemClock.elapsedRealtime() + 5000;
        String response;
        do {
            response = take(activity, command, true, scope);
            if (!"null".equals(response)) break;
            SystemClock.sleep(50);
        } while (SystemClock.elapsedRealtime() < deadline);
        if (!expected.equals(new org.json.JSONTokener(response).nextValue())) {
            throw new AssertionError("handoff did not match; empty=" + "null".equals(response)
                + ", signals=" + evaluate(activity, "window.__intentSignals"));
        }
        if (!"null".equals(take(activity, command, true, scope))) throw new AssertionError("duplicate handoff");
        if (!"null".equals(take(activity, command, false, null))) throw new AssertionError("could not disarm");
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        String phase = "launch";
        try {
            phase = "packaged-owner-form";
            Activity activity = openOwnerForm();

            getTargetContext().startActivity(new Intent(Intent.ACTION_VIEW,
                Uri.parse("klaxon-v2-offline-proof-v2://task/sample/old"))
                .setPackage(APP).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));

            phase = "dispatch";
            evaluate(activity, """
                window.__ownerCommandCheck = 'pending';
                (async () => {
                    const invoke = window.__TAURI_INTERNALS__.invoke;
                    const scope = {userId:'synthetic-user',workspaceId:'row-a',workspacePublicId:'workspace-a'};
                    const entry = {operationId:'db4217c5-3e32-4d4a-bcff-ff4abc016bb8',
                                   publicId:'ab2470c0-e4ad-42db-89bc-b22472e9661d',body:'Synthetic pending capture'};
                    const cases = [
                        ['local_resume', {}, true, 'signed-out'],
                        ['android_pending_capture_read', {scope}, false, 'signed-out'],
                        ['android_pending_capture_save', {scope,entry}, false, 'signed-out'],
                        ['android_pending_capture_clear', {scope,operationId:entry.operationId}, false, 'signed-out'],
                        ['android_session_owner', {}, false, 'signed-out'],
                        ['local_access', {forceRefresh:false}, false, 'signed-out'],
                        ['local_revoke', {}, false, 'signed-out'],
                        ['android_sign_in', {username:'', password:''}, false, 'unavailable'],
                        ['take_android_share', {accept:false}, true, null],
                        ['take_android_task_link', {accept:false}, true, null],
                        ['take_android_share', {accept:true,scope:JSON.stringify(['synthetic-user','row-a','workspace-a'])}, true, null],
                        ['take_android_task_link', {accept:true}, true, null],
                        // Only https:// links reach the system browser.
                        ['open_external', {url:'http://example.com/'}, false, 'invalid-link'],
                        ['open_external', {url:'javascript:alert(1)'}, false, 'invalid-link'],
                        ['open_external', {url:'intent://scan/#Intent;scheme=https;end'}, false, 'invalid-link'],
                        ['open_external', {url:'file:///sdcard/Download/x.html'}, false, 'invalid-link'],
                        ['open_external', {url:'https://tauri.localhost/'}, false, 'invalid-link']
                    ];
                    for (const [name, args, success, expected] of cases) {
                        let matched;
                        try { matched = (await invoke(name, args)) === expected && success; }
                        catch (error) { matched = String(error) === expected && !success; }
                        if (!matched) { window.__ownerCommandCheck = name; return; }
                    }
                    for (const [command, args] of [
                        ['plugin:android-owner-session|resume', {}],
                        ['plugin:android-owner-session|pendingCapture', {action:'read',scope:JSON.stringify(scope)}],
                        ['plugin:android-owner-intents|take', {accept:false}],
                        ['plugin:android-owner-intents|takeTaskLink', {accept:false}],
                        ['plugin:android-owner-note|openExternal', {address:'https://example.com/'}],
                    ]) {
                        try {
                            await invoke(command, args);
                            window.__ownerCommandCheck = 'direct_plugin_exposed';
                            return;
                        } catch (error) {
                            const reason = String(error);
                            if (reason !== 'unavailable' && !reason.includes('not allowed')) {
                                window.__ownerCommandCheck = 'unexpected_plugin_denial';
                                return;
                            }
                        }
                    }
                    window.__ownerCommandCheck = 'verified';
                })();
                null
                """);
            long deadline = SystemClock.elapsedRealtime() + 30000;
            while (true) {
                String status = evaluate(activity, "window.__ownerCommandCheck");
                if ("\"verified\"".equals(status)) break;
                if (!"\"pending\"".equals(status)) {
                    if (status != null && status.matches("\"[a-z_]+\"")) phase = status;
                    throw new AssertionError();
                }
                if (SystemClock.elapsedRealtime() >= deadline) throw new AssertionError();
                SystemClock.sleep(100);
            }
            // The real signed-out planner declines incoming intents. Exercise an affirmative
            // guard decision separately through its trusted WebView, without signing in.
            phase = "synthetic-accept-task-link";
            evaluate(activity, """
                // Window is the dispatch target. A listener registered now can run after
                // the signed-out consumer even when registered for the capture phase.
                (() => {
                    const previous = Object.getOwnPropertyDescriptor(window, 'dispatchEvent');
                    const dispatch = window.dispatchEvent;
                    window.__intentSignals = 0;
                    window.__restoreDispatch = () => {
                        if (previous) Object.defineProperty(window, 'dispatchEvent', previous);
                        else delete window.dispatchEvent;
                    };
                    window.dispatchEvent = function(event) {
                        if (event.type !== 'klaxon-android-intent-ready') return dispatch.call(this, event);
                        window.__intentSignals += event.constructor === Event && !('detail' in event) ? 1 : -100;
                        return true;
                    };
                })();
                """);
            try {
                String uri = "klaxon-v2-offline-proof-v2://task/sample/current";
                checkOneShot(activity, "take_android_task_link", null, new Intent(Intent.ACTION_VIEW, Uri.parse(uri)), uri);
                phase = "workspace-change-discards-share";
                if (!"null".equals(take(activity, "take_android_share", true, SCOPE_A))) throw new AssertionError();
                // Deliver on the main thread to order the old-workspace offer before the scope change.
                runOnMainSync(() -> callActivityOnNewIntent(activity, new Intent(Intent.ACTION_SEND)
                    .setType("text/plain").putExtra(Intent.EXTRA_TEXT, "For workspace A")));
                if (!"null".equals(take(activity, "take_android_share", true, SCOPE_B))) throw new AssertionError();
                phase = "synthetic-accept-share";
                String body = "Fixture plain text with spaces";
                checkOneShot(activity, "take_android_share", SCOPE_B, new Intent(Intent.ACTION_SEND).setType("text/plain")
                    .putExtra(Intent.EXTRA_TEXT, body), body);
                phase = "three-payload-free-warm-signals";
                if (!"3".equals(evaluate(activity, "window.__intentSignals"))) throw new AssertionError();
            } finally {
                evaluate(activity, "window.__restoreDispatch()");
            }
            result.putString("ownerCommands", "verified-session-capture-and-intents");
            result.putInt("targetPid", android.os.Process.myPid());
            finish(Activity.RESULT_OK, result);
        } catch (Exception | AssertionError failure) {
            result.putString("ownerCommands", "failed-" + phase);
            result.putString("ownerCommandFailure", failure instanceof AssertionError
                ? String.valueOf(failure.getMessage()) : failure.getClass().getSimpleName());
            finish(Activity.RESULT_CANCELED, result);
        }
    }
}
