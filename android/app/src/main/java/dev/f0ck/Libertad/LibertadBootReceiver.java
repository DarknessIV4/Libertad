package dev.f0ck.Libertad;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import androidx.core.content.ContextCompat;

/**
 * Starts only the small background service after the phone boots (or after the app is updated), when the person ticked
 * "Keep the app online for friend discovery in the background" in Settings, System. The app itself is not opened by this
 * receiver: the service decides what to do (see LibertadForegroundService.openAppAfterBoot).
 *
 * It also receives the watchdog alarm (LibertadWatchdog) that restarts the service after the phone ended the app's process.
 *
 * Some makers (Xiaomi, Huawei, Oppo, Vivo, Samsung ...) deliver this broadcast only to apps the person allowed to
 * "autostart"; Settings, System has a shortcut to that page.
 */
public class LibertadBootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent == null ? null : intent.getAction();
        if (action == null) return;
        // The watchdog alarm (LibertadWatchdog): the service may have been ended with the app's process. Check, and set the next one.
        if (LibertadWatchdog.ACTION.equals(action)) {
            if (!LibertadBackgroundPrefs.keepOnline(context)) return;
            LibertadWatchdog.schedule(context, LibertadWatchdog.WATCH_MS);
            if (LibertadForegroundService.running) return;
            startService(context);
            return;
        }
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action)
            && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)
            && !"android.intent.action.QUICKBOOT_POWERON".equals(action)) return;
        if (!LibertadBackgroundPrefs.keepOnline(context)) return;
        startService(context);
    }

    private static void startService(Context context) {
        try {
            ContextCompat.startForegroundService(context, new Intent(context, LibertadForegroundService.class)
                .putExtra(LibertadForegroundService.EXTRA_BOOT, true));
        } catch (RuntimeException e) {
            // Android refused to start it from here: the next watchdog alarm tries again, and so does opening the app
        }
    }
}
