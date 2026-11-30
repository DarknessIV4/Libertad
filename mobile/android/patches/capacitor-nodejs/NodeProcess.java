package net.hampoelz.capacitor.nodejs;

import android.system.ErrnoException;
import android.system.Os;
import com.getcapacitor.Logger;
import java.util.Map;
import java.util.Map.Entry;

// LIBERTAD-PATCH (mobile/android/patches/capacitor-nodejs, copied over the plugin by mobile/android/apply.mjs)
//
// nodejs-mobile can start Node only once per process, and the native side sends everything Node says to the very first
// NodeProcess object. The background service keeps the process (and Node) alive while the Activity is gone, so the next
// Activity makes a new plugin instance in a process where Node already runs: the stock plugin starts Node a second time
// and the app crashes. Here the first start is remembered for the whole process, and a later plugin instance attaches to the
// running Node instead: what Node says goes to the newest instance, and it learns at once whether Node is ready.
public class NodeProcess {
    static {
        System.loadLibrary("native-lib");
        System.loadLibrary("node");
    }

    private native int nativeStart(String[] arguments, String[][] environmentVariables, boolean redirectOutputToLogcat);

    private native void nativeSend(String channelName, String message);

    /** @noinspection unused*/
    private void nativeReceive(String channelName, String message) {
        final ReceiveCallback target = activeCallback != null ? activeCallback : receiveCallback;
        target.receive(channelName, message);
    }

    // The newest plugin instance: what Node says goes to it, whichever NodeProcess object the native side holds
    private static volatile ReceiveCallback activeCallback;
    private static volatile boolean engineStarted = false;
    private static volatile boolean engineReady = false;

    private final ReceiveCallback receiveCallback;

    protected NodeProcess(ReceiveCallback receiveCallback) {
        this.receiveCallback = receiveCallback;
        activeCallback = receiveCallback;
    }

    // Node runs in this process, or is being started (for an earlier Activity, or by the service without any Activity)
    protected static boolean isEngineStarted() {
        return engineStarted;
    }

    // The start failed before Node ran (nothing could be copied, a file is missing): the next try may go on
    protected static synchronized void releaseClaim() {
        engineStarted = false;
    }

    // Whoever gets true starts Node; everybody else attaches to it. Decided at once, before anything is copied, so two starts
    // at the same moment (the service and an Activity) can not both go on.
    protected static synchronized boolean claimStart() {
        if (engineStarted) return false;
        engineStarted = true;
        return true;
    }

    protected static boolean isEngineReady() {
        return engineReady;
    }

    protected static void markEngineReady() {
        engineReady = true;
    }

    protected void start(String modulePath, String[] parameter, Map<String, String> env, String cachePath) {
        // (the caller has claimed the start: a second node::Start in the same process crashes it)
        try {
            Os.setenv("TMPDIR", cachePath, true);
        } catch (ErrnoException e) {
            Logger.error(CapacitorNodeJSPlugin.LOGGER_TAG, "Failed to set the environment variable for the Node.js cache directory.", e);
        }

        final String[] arguments = new String[parameter.length + 2];
        System.arraycopy(parameter, 0, arguments, 2, parameter.length);
        arguments[0] = "node";
        arguments[1] = modulePath;

        final String[][] environmentVariables = new String[env.size()][2];

        int envCount = 0;
        for (Entry<String, String> entry : env.entrySet()) {
            environmentVariables[envCount][0] = entry.getKey();
            environmentVariables[envCount][1] = entry.getValue();
            envCount++;
        }

        nativeStart(arguments, environmentVariables, true);
    }

    protected interface ReceiveCallback {
        void receive(String channelName, String message);
    }

    protected void send(String channelName, String message) {
        nativeSend(channelName, message);
    }
}
