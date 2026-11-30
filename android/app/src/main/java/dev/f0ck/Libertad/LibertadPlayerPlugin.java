package dev.f0ck.Libertad;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Bundle;
import android.util.Log;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * Plays a video address in another app (see src/lib/android-player.ts), the way Stremio does on Android.
 *
 * Torrent Together downloads in the Node backend, which serves the file on http://127.0.0.1:port/... with range requests.
 * An external player (VLC, MX Player, mpv ...) opens that address with ACTION_VIEW, so it decodes whatever the file holds and
 * shows the subtitle tracks inside it. The connection service (LibertadForegroundService) keeps this app and its Node backend
 * alive while the player is in front.
 *
 * Extras that players understand (documented by VideoLAN's "Android Player Intents" and MX Player's API page):
 *   VLC       title, position (LONG, ms), subtitles_location; answers extra_position / extra_duration (ms)
 *   MX Player title, position (INT, ms), return_result, subs / subs.name / subs.enable; answers position / duration / end_by;
 *             an http address needs the activity class named, or no result comes back
 * Others get the address, the type, the title and the start position, and report nothing when closed.
 */
@CapacitorPlugin(name = "LibertadPlayer")
public class LibertadPlayerPlugin extends Plugin {

    private static final String TAG = "LibertadPlayer";
    private static final String VLC = "org.videolan.vlc";
    private static final String MX_FREE = "com.mxtech.videoplayer.ad";
    private static final String MX_PRO = "com.mxtech.videoplayer.pro";

    private Intent probe() {
        // The same shape of intent as the one that plays: an http address of a video
        return new Intent(Intent.ACTION_VIEW).setDataAndType(Uri.parse("http://127.0.0.1/video.mkv"), "video/*");
    }

    @SuppressWarnings("deprecation")
    @PluginMethod
    public void players(PluginCall call) {
        JSArray list = new JSArray();
        try {
            PackageManager pm = getContext().getPackageManager();
            List<ResolveInfo> found = pm.queryIntentActivities(probe(), 0);
            Set<String> seen = new HashSet<>();
            for (ResolveInfo ri : found) {
                String pkg = ri.activityInfo.packageName;
                if (pkg.equals(getContext().getPackageName()) || !seen.add(pkg)) continue;
                JSObject o = new JSObject();
                o.put("pkg", pkg);
                o.put("label", String.valueOf(ri.loadLabel(pm)));
                list.put(o);
            }
        } catch (Throwable t) {
            Log.w(TAG, "Could not list the players", t);
        }
        JSObject r = new JSObject();
        r.put("players", list);
        call.resolve(r);
    }

    @PluginMethod
    public void play(PluginCall call) {
        String url = call.getString("url");
        if (url == null || !url.startsWith("http://127.0.0.1:")) {
            // Only the backend's own address: this plugin never opens what a web page names
            call.reject("Not a local video address");
            return;
        }
        String mime = call.getString("mime", "video/*");
        String title = call.getString("title", "");
        // Milliseconds; an int holds 24 days
        Integer asked = call.getInt("positionMs", 0);
        long position = asked == null || asked < 0 ? 0 : asked;
        String subtitle = call.getString("subtitleUrl");
        String subtitleName = call.getString("subtitleName", "");
        if (subtitle != null && !subtitle.startsWith("http://127.0.0.1:")) subtitle = null;
        String pkg = call.getString("pkg");

        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(Uri.parse(url), mime);
        intent.putExtra("title", title);

        boolean vlc = VLC.equals(pkg) || (pkg != null && pkg.startsWith(VLC + "."));
        boolean mx = MX_FREE.equals(pkg) || MX_PRO.equals(pkg);
        if (vlc) {
            // VLC reads these as longs
            if (position > 0) intent.putExtra("position", position);
            if (subtitle != null) intent.putExtra("subtitles_location", subtitle);
        } else if (mx) {
            if (position > 0) intent.putExtra("position", (int) Math.min(position, Integer.MAX_VALUE));
            intent.putExtra("return_result", true);
            if (subtitle != null) {
                Uri sub = Uri.parse(subtitle);
                intent.putExtra("subs", new Uri[] { sub });
                intent.putExtra("subs.enable", new Uri[] { sub });
                intent.putExtra("subs.name", new String[] { subtitleName.isEmpty() ? null : subtitleName });
            }
            // An http address returns no result unless the activity is named
            intent.setClassName(pkg, MX_PRO.equals(pkg) ? "com.mxtech.videoplayer.ActivityScreen" : "com.mxtech.videoplayer.ad.ActivityScreen");
        } else if (position > 0) {
            intent.putExtra("position", (int) Math.min(position, Integer.MAX_VALUE));
        }
        if (pkg != null && !mx) intent.setPackage(pkg);

        try {
            startActivityForResult(call, intent, "onPlayed");
        } catch (ActivityNotFoundException e) {
            call.reject("No video player was found");
        } catch (Throwable t) {
            Log.w(TAG, "Could not start the player", t);
            call.reject("The player could not be started: " + t.getMessage());
        }
    }

    @ActivityCallback
    private void onPlayed(PluginCall call, ActivityResult result) {
        if (call == null) return;
        JSObject r = new JSObject();
        Intent data = result.getData();
        Bundle x = data == null ? null : data.getExtras();
        boolean ok = result.getResultCode() == Activity.RESULT_OK;
        long position = 0, duration = 0;
        boolean ended = false;
        if (x != null) {
            // VLC: extra_position / extra_duration (long, ms). MX Player: position / duration (int, ms) and end_by.
            position = number(x, "extra_position", number(x, "position", 0));
            duration = number(x, "extra_duration", number(x, "duration", 0));
            ended = "playback_completion".equals(x.getString("end_by"));
        }
        // A player that does not report back ends with RESULT_CANCELED and nothing in the data
        r.put("cancelled", !ok && x == null);
        r.put("positionMs", position);
        r.put("durationMs", duration);
        r.put("ended", ended);
        call.resolve(r);
    }

    // The same extra can be an int or a long depending on the player
    @SuppressWarnings("deprecation")
    private static long number(Bundle b, String key, long fallback) {
        Object o = b.get(key);
        return o instanceof Number ? ((Number) o).longValue() : fallback;
    }

    @PluginMethod
    public void openStore(PluginCall call) {
        String pkg = call.getString("pkg");
        if (pkg == null || !pkg.matches("[A-Za-z0-9_.]{3,100}")) {
            call.reject("Bad package");
            return;
        }
        try {
            getActivity().startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=" + pkg)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (ActivityNotFoundException e) {
            getActivity().startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/apps/details?id=" + pkg)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        }
        call.resolve();
    }
}
