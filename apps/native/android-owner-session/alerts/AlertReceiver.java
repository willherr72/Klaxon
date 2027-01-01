package dev.klaxon.v2.alerts;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Android's way into the app while it is closed: the alarm at a reminder's time, the periodic read of the plan, the
 * buttons on a notification, and the moments after which alarms must be armed again (a restart, an update of the app,
 * a change of the clock).
 * Declared in the manifest and not exported, so only Android and this app can reach it.
 */
public final class AlertReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent == null ? null : intent.getAction();
        if (action == null) return;
        try {
            switch (action) {
                case Alerts.ACTION_SNOOZE, Alerts.ACTION_DONE -> Alerts.answer(context, intent);
                // The plan is read from the server first when the phone can, so what was answered elsewhere stays quiet.
                case Alerts.ACTION_BRIEFING_CHECK -> Alerts.wake(context, goAsync(), true);
                case Alerts.ACTION_RING, Alerts.ACTION_CHECK, Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED,
                     Intent.ACTION_TIME_CHANGED -> Alerts.wake(context, goAsync(), false);
                default -> { }
            }
        } catch (RuntimeException unavailable) {
            // A book that could not be read or saved must not crash the app's process; the next alarm or opening tries again.
        }
    }
}
