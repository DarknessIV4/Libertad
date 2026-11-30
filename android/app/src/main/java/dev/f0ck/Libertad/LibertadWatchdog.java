package dev.f0ck.Libertad;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

/**
 * Brings the small background service back when the phone ended it behind our back.
 *
 * Clearing the recent apps list (and the "clean memory" button of Xiaomi / HyperOS, Oppo, Vivo, Huawei and friends) ends the
 * app's process. Android's own way back, START_STICKY, is honoured late or not at all by some makers. An alarm lives in the
 * system, not in our process, so it survives the process ending: while "Keep the app online for friend discovery in the
 * background" is on there is always one pending, and when it fires LibertadBootReceiver starts the service again if it is not
 * running (and sets the next one).
 *
 * Two uses, both the same alarm (one PendingIntent, so a new one replaces the old one):
 *  - a very short one right after the task is swiped away (LibertadForegroundService.onTaskRemoved);
 *  - a slow one that keeps repeating (every WATCH_MS) for the cases where no callback reached us before the process went.
 *
 * Nothing here can beat a real "Force stop" from Settings: Android removes all alarms of a force-stopped app, by design.
 */
final class LibertadWatchdog {
    static final String ACTION = "dev.f0ck.libertad.WATCHDOG";
    // How often the service is checked while it runs
    static final long WATCH_MS = 5 * 60_000L;
    // How soon after the app is swiped away
    // (as short as it can be: the phone may end the process a moment later, and every second here is a second offline)
    static final long SWIPE_MS = 300L;
    private static final int REQUEST = 4177;

    private LibertadWatchdog() {}

    private static PendingIntent pending(Context context) {
        Intent intent = new Intent(context, LibertadBootReceiver.class).setAction(ACTION);
        return PendingIntent.getBroadcast(context, REQUEST, intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    static void schedule(Context context, long delayMs) {
        AlarmManager alarms = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (alarms == null) return;
        long at = System.currentTimeMillis() + delayMs;
        PendingIntent pi = pending(context);
        try {
            // An exact alarm (when the person's Android allows this app one) also lets the receiver start a foreground
            // service from the background on Android 12+; the inexact one fires within minutes and may be refused there
            boolean exact = Build.VERSION.SDK_INT < 31 || alarms.canScheduleExactAlarms();
            if (Build.VERSION.SDK_INT >= 23) {
                if (exact) alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
                else alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
            } else {
                alarms.set(AlarmManager.RTC_WAKEUP, at, pi);
            }
        } catch (SecurityException e) {
            try {
                if (Build.VERSION.SDK_INT >= 23) alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
                else alarms.set(AlarmManager.RTC_WAKEUP, at, pi);
            } catch (RuntimeException ignored) {
                // No alarm: START_STICKY and the boot receiver are what is left
            }
        }
    }

    static void cancel(Context context) {
        AlarmManager alarms = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (alarms == null) return;
        alarms.cancel(pending(context));
    }
}
