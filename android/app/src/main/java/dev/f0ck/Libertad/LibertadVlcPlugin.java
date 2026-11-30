package dev.f0ck.Libertad;

import android.content.ContentValues;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Log;
import android.view.Gravity;
import android.view.PixelCopy;
import android.view.SurfaceView;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import androidx.coordinatorlayout.widget.CoordinatorLayout;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.Locale;
import org.videolan.libvlc.LibVLC;
import org.videolan.libvlc.Media;
import org.videolan.libvlc.MediaPlayer;
import org.videolan.libvlc.interfaces.IMedia;
import org.videolan.libvlc.util.VLCVideoLayout;

/**
 * The in-app video player of Torrent Together (see src/lib/android-vlc.ts): libVLC, which decodes what a phone's WebView
 * can not (HEVC and AV1 without hardware, DTS, AC3, TrueHD, any container, subtitle tracks in the file).
 *
 * The page keeps the party's clock and drives this player through a small adapter that looks like a video element: play,
 * pause, seek and speed come in as calls, and the state goes back as "state" events. The picture is a native view UNDER the
 * WebView at the rectangle the page reports (setRect): the page cuts a transparent hole there (lib/native-hole.ts), so its own
 * controls are drawn over the picture and every touch goes to the page.
 * Only the backend's own address (http://127.0.0.1:...) is played.
 */
@CapacitorPlugin(name = "LibertadVlc")
public class LibertadVlcPlugin extends Plugin {

    private static final String TAG = "LibertadVlc";
    private static final String LOCAL = "http://127.0.0.1:";
    // A time update is sent at most this often (libVLC reports many times a second)
    private static final long TIME_EVERY_MS = 150;

    private LibVLC libVlc;
    private MediaPlayer player;
    private VLCVideoLayout layout;
    private long lastTime = 0;
    private long lastLength = -1;

    private void ui(Runnable r) { getActivity().runOnUiThread(r); }

    private float density() { return getContext().getResources().getDisplayMetrics().density; }

    // The rectangle in the page's CSS pixels, inside the WebView, as layout params in the WebView's parent.
    // Capacitor puts the WebView in a CoordinatorLayout, which crashes (ClassCastException while measuring) on any other
    // kind of params; a plain FrameLayout parent takes FrameLayout's.
    private ViewGroup.MarginLayoutParams params(PluginCall call) {
        View web = getBridge().getWebView();
        float d = density();
        int w = Math.max(1, (int) Math.round(num(call, "w") * d)), h = Math.max(1, (int) Math.round(num(call, "h") * d));
        ViewGroup.MarginLayoutParams lp;
        if (web.getParent() instanceof CoordinatorLayout) {
            CoordinatorLayout.LayoutParams c = new CoordinatorLayout.LayoutParams(w, h);
            c.gravity = Gravity.TOP | Gravity.START;
            lp = c;
        } else {
            lp = new FrameLayout.LayoutParams(w, h, Gravity.TOP | Gravity.START);
        }
        lp.leftMargin = web.getLeft() + (int) Math.round(num(call, "x") * d);
        lp.topMargin = web.getTop() + (int) Math.round(num(call, "y") * d);
        return lp;
    }

    private static double num(PluginCall call, String key) {
        Double v = call.getDouble(key, 0.0);
        return v == null ? 0 : v;
    }

    private void emit(String type, JSObject extra) {
        JSObject o = extra == null ? new JSObject() : extra;
        o.put("type", type);
        notifyListeners("state", o);
    }

    private final MediaPlayer.EventListener listener = new MediaPlayer.EventListener() {
        @Override
        public void onEvent(MediaPlayer.Event e) {
            switch (e.type) {
                case MediaPlayer.Event.Opening: emit("opening", null); break;
                case MediaPlayer.Event.Buffering: emit("buffering", new JSObject().put("percent", (double) e.getBuffering())); break;
                case MediaPlayer.Event.Playing: emit("playing", null); break;
                case MediaPlayer.Event.Paused: emit("paused", null); break;
                case MediaPlayer.Event.Stopped: emit("stopped", null); break;
                case MediaPlayer.Event.EndReached: emit("ended", null); break;
                case MediaPlayer.Event.EncounteredError: emit("error", new JSObject().put("message", "The player could not play this file")); break;
                case MediaPlayer.Event.LengthChanged:
                    lastLength = e.getLengthChanged();
                    emit("length", new JSObject().put("lengthMs", lastLength));
                    break;
                case MediaPlayer.Event.SeekableChanged: emit("seekable", new JSObject().put("seekable", e.getSeekable())); break;
                case MediaPlayer.Event.TimeChanged: {
                    long now = System.currentTimeMillis();
                    if (now - lastTime >= TIME_EVERY_MS) {
                        lastTime = now;
                        emit("time", new JSObject().put("timeMs", e.getTimeChanged()));
                    }
                    break;
                }
                case MediaPlayer.Event.ESAdded:
                case MediaPlayer.Event.ESDeleted:
                case MediaPlayer.Event.ESSelected:
                    emit("tracks", null);
                    break;
                default: break;
            }
        }
    };

    @PluginMethod
    public void open(PluginCall call) {
        String url = call.getString("url");
        if (url == null || !url.startsWith(LOCAL)) {
            call.reject("Not a local video address");
            return;
        }
        ui(() -> {
            try {
                release();
                ArrayList<String> options = new ArrayList<>();
                // Hardware decoding where there is, software where not; a cache that rides out a torrent that is still arriving
                options.add("--avcodec-hw=any");
                options.add("--network-caching=2500");
                options.add("--http-reconnect");
                libVlc = new LibVLC(getContext(), options);
                player = new MediaPlayer(libVlc);
                layout = new VLCVideoLayout(getContext());
                layout.setClickable(false);
                layout.setFocusable(false);
                // Under the WebView (index 0), which is made see-through: the page's hole shows the picture, its controls cover it
                View web = getBridge().getWebView();
                web.setBackgroundColor(Color.TRANSPARENT);
                ((ViewGroup) web.getParent()).addView(layout, 0, params(call));
                player.attachViews(layout, null, true, false);
                // Silent until the page has put the player where the party is
                player.setVolume(0);
                Media media = new Media(libVlc, Uri.parse(url));
                player.setMedia(media);
                media.release();
                player.setEventListener(listener);
                player.play();
                call.resolve();
            } catch (Throwable t) {
                Log.w(TAG, "Could not start the player", t);
                release();
                call.reject("The player could not be started: " + t.getMessage());
            }
        });
    }

    @PluginMethod
    public void play(PluginCall call) { run(call, () -> { if (!player.isPlaying()) player.play(); }); }

    @PluginMethod
    public void pause(PluginCall call) { run(call, () -> { if (player.isPlaying()) player.pause(); }); }

    @PluginMethod
    public void seek(PluginCall call) {
        run(call, () -> {
            long ms = Math.max(0, Math.round(num(call, "ms")));
            if (lastLength > 0 && ms > lastLength) ms = lastLength;
            player.setTime(ms);
        });
    }

    @PluginMethod
    public void setRate(PluginCall call) { run(call, () -> player.setRate((float) Math.max(0.25, Math.min(4.0, num(call, "rate"))))); }

    @PluginMethod
    public void setMuted(PluginCall call) { run(call, () -> player.setVolume(Boolean.TRUE.equals(call.getBoolean("muted", false)) ? 0 : 100)); }

    @PluginMethod
    public void setRect(PluginCall call) {
        run(call, () -> { if (layout != null) layout.setLayoutParams(params(call)); });
    }

    @PluginMethod
    public void setVisible(PluginCall call) {
        run(call, () -> { if (layout != null) layout.setVisibility(Boolean.TRUE.equals(call.getBoolean("visible", true)) ? View.VISIBLE : View.INVISIBLE); });
    }

    // The picture on screen as a PNG in the phone's Pictures (Pictures/Libertad). The black bars of a video that does not
    // fill its view are cut off. Nothing is sent to the others.
    @PluginMethod
    public void saveFrame(PluginCall call) {
        ui(() -> {
            try {
                SurfaceView surface = layout == null ? null : findSurface(layout);
                if (surface == null || surface.getWidth() <= 0 || surface.getHeight() <= 0) {
                    call.reject("There is no picture to save yet");
                    return;
                }
                final Bitmap shot = Bitmap.createBitmap(surface.getWidth(), surface.getHeight(), Bitmap.Config.ARGB_8888);
                PixelCopy.request(surface, shot, result -> {
                    if (result != PixelCopy.SUCCESS) {
                        shot.recycle();
                        call.reject("The phone could not copy the picture");
                        return;
                    }
                    new Thread(() -> writeFrame(shot, call)).start();
                }, new Handler(Looper.getMainLooper()));
            } catch (Throwable t) {
                Log.w(TAG, "Could not save the frame", t);
                call.reject("The picture could not be saved: " + t.getMessage());
            }
        });
    }

    // The video's own surface: the layout holds that one and another for subtitles
    private static SurfaceView findSurface(ViewGroup group) {
        SurfaceView first = null;
        for (int i = 0; i < group.getChildCount(); i++) {
            View child = group.getChildAt(i);
            if (child instanceof SurfaceView) {
                if (first == null) first = (SurfaceView) child;
                try {
                    String name = child.getResources().getResourceEntryName(child.getId());
                    if (name != null && name.contains("video")) return (SurfaceView) child;
                } catch (Throwable ignored) { /* no name: the first one is the picture */ }
            } else if (child instanceof ViewGroup) {
                SurfaceView inner = findSurface((ViewGroup) child);
                if (inner != null) return inner;
            }
        }
        return first;
    }

    // Cuts the rows and columns at the edges that are pure black (the bars around a video), unless that leaves nothing
    private static Bitmap withoutBars(Bitmap b) {
        int w = b.getWidth(), h = b.getHeight();
        int[] row = new int[w];
        int top = 0, bottom = h - 1, left = w, right = -1;
        boolean found = false;
        for (int y = 0; y < h; y++) {
            b.getPixels(row, 0, w, 0, y, w, 1);
            int first = -1, last = -1;
            for (int x = 0; x < w; x++) {
                if ((row[x] & 0x00FFFFFF) != 0) { if (first < 0) first = x; last = x; }
            }
            if (first >= 0) {
                if (!found) { top = y; found = true; }
                bottom = y;
                if (first < left) left = first;
                if (last > right) right = last;
            }
        }
        if (!found || right - left < w / 10 || bottom - top < h / 10) return b;
        return Bitmap.createBitmap(b, left, top, right - left + 1, bottom - top + 1);
    }

    private void writeFrame(Bitmap shot, PluginCall call) {
        try {
            Bitmap picture = withoutBars(shot);
            String name = "Libertad-" + new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(new Date()) + ".png";
            String where;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.Images.Media.DISPLAY_NAME, name);
                values.put(MediaStore.Images.Media.MIME_TYPE, "image/png");
                values.put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/Libertad");
                Uri uri = getContext().getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
                if (uri == null) throw new IllegalStateException("The gallery refused the file");
                try (OutputStream out = getContext().getContentResolver().openOutputStream(uri)) {
                    if (out == null || !picture.compress(Bitmap.CompressFormat.PNG, 100, out)) throw new IllegalStateException("The picture could not be written");
                }
                where = "Pictures/Libertad/" + name;
            } else {
                // Before Android 10 the gallery needs a permission the app does not ask for: the app's own Pictures folder
                File dir = getContext().getExternalFilesDir(Environment.DIRECTORY_PICTURES);
                if (dir == null) throw new IllegalStateException("There is no place to save to");
                File file = new File(dir, name);
                try (FileOutputStream out = new FileOutputStream(file)) {
                    if (!picture.compress(Bitmap.CompressFormat.PNG, 100, out)) throw new IllegalStateException("The picture could not be written");
                }
                where = file.getAbsolutePath();
            }
            JSObject r = new JSObject();
            r.put("name", where);
            call.resolve(r);
        } catch (Throwable t) {
            Log.w(TAG, "Could not write the frame", t);
            call.reject("The picture could not be saved: " + t.getMessage());
        }
    }

    @PluginMethod
    public void tracks(PluginCall call) {
        ui(() -> {
            JSObject r = new JSObject();
            if (player != null) {
                r.put("audio", describe(player.getAudioTracks()));
                r.put("audioId", player.getAudioTrack());
                r.put("subtitles", describe(player.getSpuTracks()));
                r.put("subtitleId", player.getSpuTrack());
            } else {
                r.put("audio", new JSArray());
                r.put("subtitles", new JSArray());
            }
            call.resolve(r);
        });
    }

    private static JSArray describe(MediaPlayer.TrackDescription[] list) {
        JSArray a = new JSArray();
        if (list != null) {
            for (MediaPlayer.TrackDescription t : list) a.put(new JSObject().put("id", t.id).put("name", t.name));
        }
        return a;
    }

    @PluginMethod
    public void setAudioTrack(PluginCall call) { run(call, () -> player.setAudioTrack((int) Math.round(num(call, "id")))); }

    @PluginMethod
    public void setSubtitleTrack(PluginCall call) { run(call, () -> player.setSpuTrack((int) Math.round(num(call, "id")))); }

    // A subtitle file served by the backend (.srt on 127.0.0.1), shown at once
    @PluginMethod
    public void addSubtitle(PluginCall call) {
        String url = call.getString("url");
        if (url == null || !url.startsWith(LOCAL)) {
            call.reject("Not a local subtitle address");
            return;
        }
        run(call, () -> player.addSlave(IMedia.Slave.Type.Subtitle, Uri.parse(url), true));
    }

    @PluginMethod
    public void close(PluginCall call) {
        ui(() -> {
            release();
            call.resolve();
        });
    }

    // Runs on the main thread when there is a player; the page is told when there is none
    private void run(PluginCall call, Runnable work) {
        ui(() -> {
            if (player == null) {
                call.reject("No player");
                return;
            }
            try {
                work.run();
                call.resolve();
            } catch (Throwable t) {
                Log.w(TAG, "Player call failed", t);
                call.reject(String.valueOf(t.getMessage()));
            }
        });
    }

    private void release() {
        try {
            if (player != null) {
                player.setEventListener(null);
                player.stop();
                player.detachViews();
                player.release();
            }
            if (libVlc != null) libVlc.release();
            if (layout != null && layout.getParent() instanceof ViewGroup) ((ViewGroup) layout.getParent()).removeView(layout);
        } catch (Throwable t) {
            Log.w(TAG, "Release failed", t);
        }
        player = null;
        libVlc = null;
        layout = null;
        lastLength = -1;
    }

    @Override
    protected void handleOnDestroy() {
        ui(this::release);
    }
}
