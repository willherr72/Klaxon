package dev.klaxon.talkbackprobe;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.graphics.Rect;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.Log;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityManager;
import android.view.accessibility.AccessibilityNodeInfo;

// Observes native accessibility focus while the installed TalkBack service handles the gestures.
public class TalkBackProbe extends Instrumentation {
    private static final String TASK = "Review the daily checklist";
    private static final String CLOSE = "Close task";
    private static final String TAG = "KlaxonTalkBack";
    private UiAutomation ui;
    private String target;
    private volatile boolean receivedFocus;

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        target = "open".equals(args.getString("phase")) ? TASK : CLOSE;
        start();
    }

    private static void require(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }

    private void requireTalkBack() {
        AccessibilityManager manager = getContext().getSystemService(AccessibilityManager.class);
        require(manager.isTouchExplorationEnabled(), "Touch exploration is disabled");
        require(manager.getEnabledAccessibilityServiceList(AccessibilityServiceInfo.FEEDBACK_SPOKEN)
            .stream().anyMatch(s -> "com.google.android.marvin.talkback/.TalkBackService".equals(s.getId())),
            "TalkBack is not enabled");
    }

    private static boolean matches(AccessibilityNodeInfo node, String name) {
        return node != null && "com.android.chrome".contentEquals(String.valueOf(node.getPackageName()))
            && "android.widget.Button".contentEquals(String.valueOf(node.getClassName()))
            && (name.contentEquals(String.valueOf(node.getText())) || name.contentEquals(String.valueOf(node.getContentDescription())));
    }

    private AccessibilityNodeInfo findButton(AccessibilityNodeInfo node, String name) {
        if (node == null) return null;
        if (matches(node, name) && node.isVisibleToUser() && node.isClickable()) return node;
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo found = findButton(node.getChild(i), name);
            if (found != null) return found;
        }
        return null;
    }

    @Override public void onStart() {
        try {
            ui = getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
            require(ui != null, "Android accessibility observer did not connect");
            requireTalkBack();
            ui.setOnAccessibilityEventListener(event -> {
                if (event.getEventType() != AccessibilityEvent.TYPE_VIEW_ACCESSIBILITY_FOCUSED) return;
                AccessibilityNodeInfo source = event.getSource();
                if (matches(source, target)) {
                    Log.i(TAG, "TYPE_VIEW_ACCESSIBILITY_FOCUSED " + target + " class=" + source.getClassName()
                        + " text=" + source.getText() + " description=" + source.getContentDescription());
                    receivedFocus = true;
                } else if (CLOSE.equals(target) && receivedFocus && matches(source, TASK)) {
                    Log.i(TAG, "TYPE_VIEW_ACCESSIBILITY_FOCUSED after Close: " + TASK + " class=" + source.getClassName());
                }
            });
            AccessibilityNodeInfo button = null;
            long readyDeadline = SystemClock.uptimeMillis() + 10000;
            while (button == null && SystemClock.uptimeMillis() < readyDeadline) {
                ui.clearCache();
                button = findButton(ui.getRootInActiveWindow(), target);
                if (button == null) SystemClock.sleep(250);
            }
            require(button != null, "Missing visible native button: " + target);
            Rect bounds = new Rect();
            button.getBoundsInScreen(bounds);
            require(!bounds.contains(60, 90), "Off-target double-tap would hit the tested control");
            int x = bounds.left + bounds.width() / 3;
            Log.i(TAG, "CENTER " + target + " " + x + " " + bounds.centerY());
            long deadline = SystemClock.uptimeMillis() + 60000;
            while (!receivedFocus && SystemClock.uptimeMillis() < deadline) SystemClock.sleep(100);
            AccessibilityNodeInfo current = ui.findFocus(AccessibilityNodeInfo.FOCUS_ACCESSIBILITY);
            require(receivedFocus && matches(current, target), "TalkBack did not focus " + target
                + ". Current node: " + current);
            requireTalkBack();
            Log.i(TAG, "FOCUSED " + target);
            if (TASK.equals(target)) {
                deadline = SystemClock.uptimeMillis() + 20000;
                while (findButton(ui.getRootInActiveWindow(), CLOSE) == null && SystemClock.uptimeMillis() < deadline) SystemClock.sleep(200);
                require(findButton(ui.getRootInActiveWindow(), CLOSE) != null, "Off-target double-tap did not open task details");
            } else {
                deadline = SystemClock.uptimeMillis() + 12000;
                while (SystemClock.uptimeMillis() < deadline
                        && !matches(ui.findFocus(AccessibilityNodeInfo.FOCUS_ACCESSIBILITY), TASK)) SystemClock.sleep(150);
                AccessibilityNodeInfo focused = ui.findFocus(AccessibilityNodeInfo.FOCUS_ACCESSIBILITY);
                Log.i(TAG, "RETURN_FOCUS opener=" + matches(focused, TASK));
            }
            requireTalkBack();
            Log.i(TAG, "PASS " + target);
            finish(-1, new Bundle());
        } catch (Throwable error) {
            Log.e(TAG, "FAIL " + target + " " + error);
            finish(0, new Bundle());
        }
    }
}
