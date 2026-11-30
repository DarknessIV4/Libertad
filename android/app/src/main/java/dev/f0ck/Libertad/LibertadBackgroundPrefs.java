package dev.f0ck.Libertad;

import android.content.Context;
import android.content.SharedPreferences;

/**
 * The two choices of Settings, System ("Keep the app online for friend discovery in the background" and "Show a
 * notification while online in the background"), kept where native code can read them without the page: the boot receiver
 * and the service need them when no page is running. The page writes them through LibertadServicePlugin.setBackground.
 */
final class LibertadBackgroundPrefs {
    private static final String FILE = "libertad_background";

    private LibertadBackgroundPrefs() {}

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(FILE, Context.MODE_PRIVATE);
    }

    static boolean keepOnline(Context context) {
        return prefs(context).getBoolean("keepOnline", false);
    }

    static boolean showNotification(Context context) {
        return prefs(context).getBoolean("showNotification", true);
    }

    static void set(Context context, boolean keepOnline, boolean showNotification) {
        prefs(context).edit().putBoolean("keepOnline", keepOnline).putBoolean("showNotification", showNotification).apply();
    }
}
