package dev.klaxon.fixture.sharesender;

import android.app.Activity;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.content.Intent;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.accessibility.AccessibilityNodeInfo;

public final class ShareChooserProbe extends Instrumentation {
    private static final String CHOOSER = "com.android.intentresolver";
    private Bundle arguments;

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        arguments = args;
        start();
    }

    private static boolean inChooser(AccessibilityNodeInfo node) {
        return node != null && CHOOSER.contentEquals(String.valueOf(node.getPackageName()));
    }

    private static boolean exact(AccessibilityNodeInfo node, String label) {
        return inChooser(node) && node.isVisibleToUser()
            && (label.contentEquals(String.valueOf(node.getText()))
            || label.contentEquals(String.valueOf(node.getContentDescription())));
    }

    private static AccessibilityNodeInfo find(AccessibilityNodeInfo node, String label) {
        if (!inChooser(node)) return null;
        if (exact(node, label)) return node;
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo match = find(node.getChild(i), label);
            if (match != null) return match;
        }
        return null;
    }

    private static boolean select(AccessibilityNodeInfo target, String label) {
        for (AccessibilityNodeInfo item = target; inChooser(item); item = item.getParent()) {
            if (item.getCollectionInfo() != null || item.isScrollable()) return false;
            if (item.isClickable() && item.isEnabled() && item.refresh() && item.isVisibleToUser()
                    && target.refresh() && exact(target, label) && find(item, label) != null) {
                return item.performAction(AccessibilityNodeInfo.ACTION_CLICK);
            }
        }
        return false;
    }

    private static boolean scroll(AccessibilityNodeInfo node, AccessibilityNodeInfo.AccessibilityAction action) {
        if (!inChooser(node)) return false;
        if (node.isVisibleToUser() && node.getActionList().contains(action) && node.performAction(action.getId())) return true;
        for (int i = 0; i < node.getChildCount(); i++) {
            if (scroll(node.getChild(i), action)) return true;
        }
        return false;
    }

    @Override public void onStart() {
        String text = arguments.getString("text");
        String label = arguments.getString("label");
        String appId = arguments.getString("appId");
        Bundle result = new Bundle();
        try {
            UiAutomation ui = getUiAutomation();
            if (ui == null) throw new IllegalStateException("The instrumentation watcher must provide UiAutomation");
            getTargetContext().startActivity(new Intent(getTargetContext(), Share.class)
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK).putExtra("fixtureText", text));
            long deadline = SystemClock.uptimeMillis() + 45_000;
            boolean previewSeen = false;
            boolean labelSeen = false;
            boolean clicked = false;
            while (SystemClock.uptimeMillis() < deadline) {
                if (Share.chosen != null) {
                    if (!clicked || !appId.equals(Share.chosen.getPackageName()))
                        throw new AssertionError("Unexpected Sharesheet result " + Share.chosen.flattenToShortString());
                    // Keep the sender and its chooser alive until Android foregrounds the recipient.
                    ui.clearCache();
                    AccessibilityNodeInfo active = ui.getRootInActiveWindow();
                    if (active != null && appId.contentEquals(String.valueOf(active.getPackageName()))) {
                        result.putString("selected", Share.chosen.flattenToShortString());
                        finish(Activity.RESULT_OK, result);
                        return;
                    }
                }
                if (!clicked) {
                    ui.clearCache();
                    AccessibilityNodeInfo root = ui.getRootInActiveWindow();
                    if (inChooser(root)) {
                        previewSeen |= find(root, text) != null;
                        if (previewSeen) {
                            AccessibilityNodeInfo target = find(root, label);
                            labelSeen |= target != null;
                            if (target != null) clicked = select(target, label);
                            if (!clicked && !scroll(root, AccessibilityNodeInfo.AccessibilityAction.ACTION_EXPAND))
                                scroll(root, AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_FORWARD);
                        }
                    }
                }
                SystemClock.sleep(250);
            }
            AccessibilityNodeInfo active = ui.getRootInActiveWindow();
            throw new AssertionError("Selection timed out, preview=" + previewSeen + ", label=" + labelSeen
                + ", clicked=" + clicked + ", chosen=" + Share.chosen
                + ", activePackage=" + (active == null ? "unknown" : active.getPackageName()));
        } catch (Throwable failure) {
            result.putString("failure", failure.toString());
            finish(Activity.RESULT_CANCELED, result);
        }
    }
}
