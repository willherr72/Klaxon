package dev.klaxon.ownersessiontest;

import android.app.Activity;
import android.os.Bundle;
import android.os.SystemClock;
import org.json.JSONObject;

/** Calls the shipped Rust command via the offline, origin-checked owner renderer. */
public final class OwnerNoteCommands extends OwnerWebViewProbe {
    private String receiver;

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        receiver = args.getString("receiver");
        start();
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        String phase = "owner-form";
        try {
            boolean installed = "installed".equals(receiver);
            if (!installed && !"absent".equals(receiver)) throw new AssertionError();
            Activity activity = openOwnerForm();
            phase = "invoke";
            evaluate(activity, """
                window.__ownerNoteCheck = 'pending';
                (async () => {
                    const invoke = window.__TAURI_INTERNALS__.invoke;
                    const vault = 'Device Démo';
                    const notePath = 'Plans/Café #50%.md';
                    const address = 'obsidian://klaxon-open?vault=' + encodeURIComponent(vault)
                      + '&file=' + encodeURIComponent(notePath);
                    try {
                        await invoke('plugin:android-owner-note|openObsidianNote', {address});
                        return 'direct-command-exposed';
                    } catch (error) {
                        if (String(error) !== 'unavailable' && !String(error).includes('not allowed')) return 'direct-command-unexpected';
                    }
                    try {
                        await invoke('android_open_obsidian_note', {vault, notePath:'../Other.md'});
                        return 'invalid-path-opened';
                    } catch (error) {
                        if (String(error) !== 'invalid-note') return 'invalid-path-unexpected';
                    }
                    try {
                        const value = await invoke('android_open_obsidian_note', {vault, notePath});
                        return value === null ? 'opened' : 'unexpected-value';
                    } catch (error) { return String(error) === 'unavailable' ? 'absent' : 'unexpected-error'; }
                })().then(outcome => { window.__ownerNoteCheck = outcome; });
                null
                """);
            long end = SystemClock.elapsedRealtime() + 15000;
            String outcome;
            do {
                outcome = evaluate(activity, "window.__ownerNoteCheck");
                if (!"\"pending\"".equals(outcome)) break;
                SystemClock.sleep(75);
            } while (SystemClock.elapsedRealtime() < end);
            if (!JSONObject.quote(installed ? "opened" : "absent").equals(outcome)) {
                if (outcome != null && outcome.matches("\"[a-z-]+\"")) phase = outcome;
                throw new AssertionError();
            }
            result.putString("ownerNote", receiver);
            finish(Activity.RESULT_OK, result);
        } catch (Exception | AssertionError failure) {
            result.putString("ownerNote", "failed-" + phase);
            finish(Activity.RESULT_CANCELED, result);
        }
    }
}
