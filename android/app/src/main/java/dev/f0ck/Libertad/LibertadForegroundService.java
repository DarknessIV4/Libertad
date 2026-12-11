package dev.f0ck.Libertad;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.net.wifi.WifiManager;
import android.net.Uri;
import android.media.RingtoneManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.app.NotificationManagerCompat;

/**
 * Keeps the app, and with it the Node.js backend (nodejs-mobile runs inside this process), alive while a Mumble
 * server is connected. Without a foreground service Android freezes a backgrounded app within minutes, which drops the
 * TLS connection and the UDP voice.
 *
 * Started and stopped from the page through LibertadServicePlugin (src/lib/android-service.ts). While it runs:
 *  - a notification says what is connected (required for a foreground service);
 *  - a partial wake lock and a Wi-Fi lock keep the CPU and the radio awake for the keepalives and voice;
 *  - audio is in communication mode, so the microphone and the speaker are set up for voice chat.
 *
 * Also the "small background service" of Settings, System ("Keep the app online for friend discovery in the background"):
 *  - the boot receiver starts it alone after the phone starts (EXTRA_BOOT); it then tries to open the app once, out of sight,
 *    because the Node backend (friend discovery) lives inside the app's Activity setup. If Android refuses to open the app
 *    from the background the notification says "Tap to go online" instead;
 *  - while only friend discovery is running and the person turned the notification off, the notification goes to a minimal
 *    channel (no icon in the status bar, nothing on the lock screen). Android still requires one for a foreground service;
 *  - it listens on 127.0.0.1 for the backend (LibertadRingServer): a friend calling while the app is closed raises a
 *    full-screen "incoming call" notification that opens the app on the answer / decline screen.
 *
 * Type: microphone when the user granted RECORD_AUDIO (it lets the microphone work in the background), otherwise
 * specialUse (listening only). Both are declared in the manifest by mobile/android/apply.mjs.
 */
public class LibertadForegroundService extends Service {
    static final String EXTRA_TITLE = "title";
    static final String EXTRA_TEXT = "text";
    static final String EXTRA_MIC = "mic";
    static final String EXTRA_SPEAKER = "speaker";
    // Present only when the camera starts or stops; everything else keeps its last value
    static final String EXTRA_CAMERA = "camera";
    // Started by LibertadBootReceiver (or by Android restarting the service): no page is running
    static final String EXTRA_BOOT = "boot";
    // Only friend discovery is up and the person does not want to see a notification for it
    static final String EXTRA_QUIET = "quiet";
    // The app is opened with this when the service opens it by itself, and with this when a call brought the person to it
    static final String LAUNCH_BACKGROUND = "libertad.background";
    static final String LAUNCH_INCOMING = "libertad.incoming";
    static volatile boolean running;
    // A page has started the service since this process began (so the backend is up and has been given the ring address)
    static volatile boolean pageSeen;
    // Where the backend tells this service about calls (the page hands both to the backend)
    static volatile int ringPort;
    static volatile String ringToken = "";
    // The app is on screen (set by LibertadServicePlugin, which sees the activity start and stop even before this service runs)
    static volatile boolean uiVisible = false;

    private static final String CHANNEL_ID = "libertad_connection";
    // Channel importance can not be lowered once a channel exists, so the quiet notification has a channel of its own
    private static final String QUIET_CHANNEL_ID = "libertad_background";
    private static final String CALL_CHANNEL_ID = "libertad_incoming_call";
    private static final int NOTIFICATION_ID = 4101;
    static final int CALL_NOTIFICATION_ID = 4102;
    private static final long CALL_NOTIFICATION_MS = 45_000;
    // After a start without a page: how long to wait for the app to come up before asking the person to tap
    private static final long BOOT_WAIT_MS = 25_000;
    // How long the backend started here (no page) gets to go online before the app is opened the old way
    private static final long HEADLESS_WAIT_MS = 45_000;
    // The backend this service started by itself said it is online
    static volatile boolean backendOnline;

    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private boolean audioSet;
    private String lastTitle = "Libertad", lastText = "Connected";
    private boolean lastMic, camera, quiet;
    private final Handler main = new Handler(Looper.getMainLooper());
    private LibertadRingServer ringServer;

    @Override
    public void onCreate() {
        super.onCreate();
        try {
            ringServer = new LibertadRingServer(new LibertadRingServer.Listener() {
                @Override public void onRing(String name, boolean group, String from) { main.post(() -> showIncomingCall(name, group, from)); }
                @Override public void onCancel() { main.post(() -> NotificationManagerCompat.from(LibertadForegroundService.this).cancel(CALL_NOTIFICATION_ID)); }
                @Override public void onOnline() { main.post(() -> showBackendOnline()); }
            });
            ringServer.start();
            ringPort = ringServer.port();
            ringToken = ringServer.token();
        } catch (java.io.IOException e) {
            // No incoming-call notification while the app is closed; everything else works
            ringServer = null;
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && intent.hasExtra(EXTRA_TITLE)) lastTitle = intent.getStringExtra(EXTRA_TITLE);
        if (intent != null && intent.hasExtra(EXTRA_TEXT)) lastText = intent.getStringExtra(EXTRA_TEXT);
        if (intent != null && intent.hasExtra(EXTRA_MIC)) lastMic = intent.getBooleanExtra(EXTRA_MIC, false);
        if (intent != null && intent.hasExtra(EXTRA_CAMERA)) camera = intent.getBooleanExtra(EXTRA_CAMERA, false);
        if (intent != null && intent.hasExtra(EXTRA_QUIET)) quiet = intent.getBooleanExtra(EXTRA_QUIET, false);
        // Started with no page: by the boot receiver, or by Android bringing the service back after it ended the process
        boolean bootStart = intent == null ? LibertadBackgroundPrefs.keepOnline(this) : intent.getBooleanExtra(EXTRA_BOOT, false);
        if (bootStart && !pageSeen) {
            lastMic = false;
            quiet = !LibertadBackgroundPrefs.showNotification(this);
            lastText = "Starting friend discovery";
        }
        String title = lastTitle;
        String text = lastText;
        boolean mic = lastMic;
        boolean speaker = intent == null || intent.getBooleanExtra(EXTRA_SPEAKER, true);

        ensureChannel();
        Notification notification = buildNotification(title, text);
        try {
            try {
                ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, foregroundType(mic, camera));
            } catch (SecurityException e) {
                try {
                    // The camera type needs CAMERA at this very moment; without it the camera stops with the app
                    camera = false;
                    ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, foregroundType(mic, false));
                } catch (SecurityException e2) {
                    // The microphone type needs RECORD_AUDIO at this very moment (the user may have revoked it): listen only
                    ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, foregroundType(false, false));
                }
            }
            running = true;
        } catch (RuntimeException e) {
            // Android 12+ refuses to start one from the background; nothing is held, so nothing to undo. With the background
            // choice on, the watchdog tries again later (an exact alarm is allowed to start one).
            if (LibertadBackgroundPrefs.keepOnline(this)) LibertadWatchdog.schedule(this, LibertadWatchdog.WATCH_MS);
            stopSelf();
            return START_NOT_STICKY;
        }

        acquireLocks();
        if (bootStart && !pageSeen) startBackendWithoutPage();
        if (!audioSet && !bootStart) {
            audioSet = true;
            setCommunicationAudio(this, speaker);
        }
        // Without the background choice the connections go with the process and there is nothing to bring back. With it, Android
        // starts the service again after it ends the process, and startBackendWithoutPage goes online again. The
        // watchdog alarm is the second way back, for phones that do not honour START_STICKY (see LibertadWatchdog).
        if (LibertadBackgroundPrefs.keepOnline(this)) {
            LibertadWatchdog.schedule(this, LibertadWatchdog.WATCH_MS);
            return START_STICKY;
        }
        LibertadWatchdog.cancel(this);
        return START_NOT_STICKY;
    }

    // Android 11+ only lets an app use the camera or microphone in the background when a running foreground service of that
    // type was started while the app was visible; the camera type is added only while a camera is open.
    private static int foregroundType(boolean mic, boolean camera) {
        int type = 0;
        if (Build.VERSION.SDK_INT >= 30) {
            if (mic) type |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
            if (camera) type |= ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA;
        }
        if (type == 0 && Build.VERSION.SDK_INT >= 34) type = ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE;
        return type;
    }

    private void ensureChannel() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        if (manager.getNotificationChannel(CHANNEL_ID) == null) {
            NotificationChannel channel = new NotificationChannel(CHANNEL_ID, "Connection", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("Shown while Libertad is connected to a server or online for friends");
            channel.setShowBadge(false);
            manager.createNotificationChannel(channel);
        }
        if (manager.getNotificationChannel(QUIET_CHANNEL_ID) == null) {
            // Minimum importance: no icon in the status bar, no sound; it only sits at the bottom of the notification shade
            NotificationChannel channel = new NotificationChannel(QUIET_CHANNEL_ID, "Background (quiet)", NotificationManager.IMPORTANCE_MIN);
            channel.setDescription("Android requires a notification while Libertad waits for calls in the background; this one is kept out of the way");
            channel.setShowBadge(false);
            channel.setLockscreenVisibility(Notification.VISIBILITY_SECRET);
            manager.createNotificationChannel(channel);
        }
        if (manager.getNotificationChannel(CALL_CHANNEL_ID) == null) {
            NotificationChannel channel = new NotificationChannel(CALL_CHANNEL_ID, "Incoming calls", NotificationManager.IMPORTANCE_HIGH);
            channel.setDescription("A friend is calling you while Libertad is closed");
            channel.setShowBadge(false);
            channel.enableVibration(true);
            channel.setVibrationPattern(new long[] { 0, 700, 500, 700, 500 });
            Uri ring = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
            channel.setSound(ring, new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build());
            channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            manager.createNotificationChannel(channel);
        }
    }

    private PendingIntent openApp(boolean incoming) {
        Intent launch = getPackageManager().getLaunchIntentForPackage(getPackageName());
        if (launch == null) return null;
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (incoming) launch.putExtra(LAUNCH_INCOMING, true);
        return PendingIntent.getActivity(this, incoming ? 1 : 0, launch, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private Notification buildNotification(String title, String text) {
        // The page asks for quiet only when nothing but friend discovery is up and the notification is switched off: while
        // connected to a server or in a call the person gets the normal one
        boolean hide = quiet;
        NotificationCompat.Builder b = new NotificationCompat.Builder(this, quiet ? QUIET_CHANNEL_ID : CHANNEL_ID)
            // A system icon until the app has a monochrome one (res/drawable/ic_stat_libertad)
            .setSmallIcon(android.R.drawable.stat_sys_phone_call)
            .setContentTitle(hide ? "Libertad" : title)
            .setContentText(hide ? "Running in the background" : text)
            .setContentIntent(openApp(false))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(quiet ? NotificationCompat.PRIORITY_MIN : NotificationCompat.PRIORITY_LOW);
        if (quiet) b.setVisibility(NotificationCompat.VISIBILITY_SECRET).setSilent(true);
        return b.build();
    }

    // ─── Start without a page (boot, or the service coming back) ──────────────────

    // 1. Node is started right here, with no Activity and no window (the patched capacitor-nodejs plugin: startHeadless). It joins the
    //    friend network by itself and tells this service (POST /online), which then changes the notification. Nothing has to be
    //    opened from the background, so no phone setting is needed.
    // 2. If that did not work (Node did not come online in HEADLESS_WAIT_MS, or this build has no patched plugin), the app is opened
    //    the old way, see openAppAfterBoot.
    private void startBackendWithoutPage() {
        backendOnline = false;
        boolean started = false;
        try {
            java.util.Map<String, String> env = new java.util.HashMap<>();
            env.put("LIBERTAD_HEADLESS", "1");
            if (ringPort > 0 && !ringToken.isEmpty()) {
                env.put("LIBERTAD_RING_PORT", String.valueOf(ringPort));
                env.put("LIBERTAD_RING_TOKEN", ringToken);
            }
            started = net.hampoelz.capacitor.nodejs.CapacitorNodeJS.startHeadless(this, "nodejs", env);
        } catch (Throwable e) {
            // Not there (the plugin was not patched) or not able to load: the old way below
        }
        if (!started) {
            openAppAfterBoot();
            return;
        }
        main.postDelayed(() -> {
            if (!pageSeen && !backendOnline) openAppAfterBoot();
        }, HEADLESS_WAIT_MS);
    }

    // The backend started by startBackendWithoutPage is online
    private void showBackendOnline() {
        backendOnline = true;
        // A page that is open owns the notification text
        if (pageSeen) return;
        lastText = "Online for friends";
        try { NotificationManagerCompat.from(this).notify(NOTIFICATION_ID, buildNotification(lastTitle, lastText)); } catch (SecurityException ignored) { }
    }

    // Friend discovery runs in the Node backend, and that is started together with the app's Activity. So the service opens the
    // app once, out of sight of the person's attention: the page sees LAUNCH_BACKGROUND, goes online, and the app closes itself
    // a few seconds later (LibertadServicePlugin.setBackground) leaving this service.
    //
    // Android 10+ only lets an app open an Activity from the background in a few cases, and a boot is not one of them on most
    // phones. Xiaomi / HyperOS has its own switch for it: Settings > Apps > Libertad > Other permissions > "Display pop-up windows
    // while running in the background" (Settings, System has a shortcut). With it on, this opens the app by itself, which is what
    // brings friend discovery back online after the phone ended the process (clearing the recent apps); without it only the tap works. The attempt is harmless when refused, and then the notification asks for a tap, which Android always allows.
    private void openAppAfterBoot() {
        try {
            Intent launch = getPackageManager().getLaunchIntentForPackage(getPackageName());
            if (launch != null) {
                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                launch.putExtra(LAUNCH_BACKGROUND, true);
                startActivity(launch);
            }
        } catch (RuntimeException e) {
            // Refused: the tap notification below covers it
        }
        main.postDelayed(() -> {
            if (pageSeen || backendOnline) return;
            quiet = false;
            lastText = "Tap to go online for friends";
            NotificationManagerCompat manager = NotificationManagerCompat.from(this);
            try { manager.notify(NOTIFICATION_ID, buildNotification("Libertad", lastText)); } catch (SecurityException ignored) { }
        }, BOOT_WAIT_MS);
    }

    // ─── Incoming call while the app is closed ────────────────────────────────────

    private void showIncomingCall(String name, boolean group, String from) {
        // The page is on screen: it rings by itself
        if (uiVisible) return;
        ensureChannel();
        String who = name == null || name.trim().isEmpty() ? (group ? "A group call" : "A friend") : name.trim();
        if (who.length() > 60) who = who.substring(0, 60);
        String inviter = from == null ? "" : from.trim();
        if (inviter.length() > 60) inviter = inviter.substring(0, 60);
        PendingIntent open = openApp(true);
        NotificationCompat.Builder b = new NotificationCompat.Builder(this, CALL_CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_phone_call)
            .setContentTitle(group ? "Incoming group call" : "Incoming call")
            .setContentText(group ? (inviter.isEmpty() ? who : who + ", from " + inviter) : who + " is calling you")
            .setContentIntent(open)
            // Opens the answer / decline screen straight away when the phone is locked; otherwise it shows as a heads-up
            .setFullScreenIntent(open, true)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(true)
            .setTimeoutAfter(CALL_NOTIFICATION_MS);
        try {
            NotificationManagerCompat.from(this).notify(CALL_NOTIFICATION_ID, b.build());
        } catch (SecurityException e) {
            // Notifications are not allowed: the call still rings in the app when it is opened
        }
    }

    @SuppressWarnings({"deprecation", "WakelockTimeout"})
    private void acquireLocks() {
        // Held for as long as the service runs (released in onDestroy), so no timeout
        if (wakeLock == null) {
            PowerManager power = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (power != null) {
                wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Libertad:connection");
                wakeLock.setReferenceCounted(false);
            }
        }
        if (wakeLock != null && !wakeLock.isHeld()) wakeLock.acquire();

        if (wifiLock == null) {
            WifiManager wifi = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wifi != null) {
                int mode = Build.VERSION.SDK_INT >= 29 ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY : WifiManager.WIFI_MODE_FULL_HIGH_PERF;
                wifiLock = wifi.createWifiLock(mode, "Libertad:connection");
                wifiLock.setReferenceCounted(false);
            }
        }
        if (wifiLock != null && !wifiLock.isHeld()) wifiLock.acquire();
    }

    @Override
    public void onDestroy() {
        running = false;
        pageSeen = false;
        backendOnline = false;
        ringPort = 0;
        ringToken = "";
        if (ringServer != null) ringServer.stop();
        main.removeCallbacksAndMessages(null);
        NotificationManagerCompat.from(this).cancel(CALL_NOTIFICATION_ID);
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        if (audioSet) {
            audioSet = false;
            clearCommunicationAudio(this);
        }
        super.onDestroy();
    }

    // The person swiped the app away from the recent apps.
    //
    // Without "Keep the app online for friend discovery in the background" the connections go with the app, so stop cleanly.
    // With it, the whole point is to stay: the page is gone but this service (and the Node backend in this process) keeps
    // going, as it does when the app closes itself. The notification is set back to what is true now (no server, no call), and
    // an alarm is set a moment from now in case the phone ends the process anyway: Xiaomi / HyperOS, Oppo, Vivo and others do
    // that when the recent apps are cleared. The alarm then starts this service again in a new process.
    @Override
    public void onTaskRemoved(Intent rootIntent) {
        if (LibertadBackgroundPrefs.keepOnline(this)) {
            lastTitle = "Libertad";
            lastText = "Online for friends";
            lastMic = false;
            camera = false;
            quiet = !LibertadBackgroundPrefs.showNotification(this);
            uiVisible = false;
            // A call the page held is over with the page: give the audio back
            if (audioSet) {
                audioSet = false;
                clearCommunicationAudio(this);
            }
            try {
                NotificationManagerCompat.from(this).notify(NOTIFICATION_ID, buildNotification(lastTitle, lastText));
            } catch (SecurityException ignored) {
                // Notifications are not allowed: the service still runs
            }
            LibertadWatchdog.schedule(this, LibertadWatchdog.SWIPE_MS);
        } else {
            stopSelf();
        }
        super.onTaskRemoved(rootIntent);
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    // ─── Audio ───────────────────────────────────────────────────────────────

    static void setCommunicationAudio(Context context, boolean speaker) {
        AudioManager audio = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        if (audio == null) return;
        audio.setMode(AudioManager.MODE_IN_COMMUNICATION);
        routeSpeaker(context, speaker);
    }

    static void clearCommunicationAudio(Context context) {
        AudioManager audio = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        if (audio == null) return;
        routeSpeaker(context, false);
        audio.setMode(AudioManager.MODE_NORMAL);
    }

    /**
     * The loudspeaker on or off. On leaves a connected headset or Bluetooth device alone: forcing the loudspeaker
     * over what the user plugged in would be wrong. Off hands routing back to the system (headset, Bluetooth, earpiece).
     */
    @SuppressWarnings("deprecation")
    static void routeSpeaker(Context context, boolean on) {
        AudioManager audio = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        if (audio == null) return;
        try {
            boolean force = on && !hasExternalOutput(audio);
            if (Build.VERSION.SDK_INT >= 31) {
                if (force) {
                    for (AudioDeviceInfo device : audio.getAvailableCommunicationDevices()) {
                        if (device.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) {
                            audio.setCommunicationDevice(device);
                            return;
                        }
                    }
                } else {
                    audio.clearCommunicationDevice();
                }
            } else {
                audio.setSpeakerphoneOn(force);
            }
        } catch (RuntimeException ignored) {
            // Routing is a nicety; the call works without it
        }
    }

    private static boolean hasExternalOutput(AudioManager audio) {
        for (AudioDeviceInfo device : audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
            switch (device.getType()) {
                case AudioDeviceInfo.TYPE_WIRED_HEADSET:
                case AudioDeviceInfo.TYPE_WIRED_HEADPHONES:
                case AudioDeviceInfo.TYPE_USB_HEADSET:
                case AudioDeviceInfo.TYPE_USB_DEVICE:
                case AudioDeviceInfo.TYPE_BLUETOOTH_A2DP:
                case AudioDeviceInfo.TYPE_BLUETOOTH_SCO:
                    return true;
                default:
                    break;
            }
            if (Build.VERSION.SDK_INT >= 31 && (device.getType() == AudioDeviceInfo.TYPE_BLE_HEADSET)) return true;
        }
        return false;
    }
}
