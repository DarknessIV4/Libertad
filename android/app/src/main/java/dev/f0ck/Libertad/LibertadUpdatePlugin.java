package dev.f0ck.Libertad;

import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Enumeration;
import java.util.HashSet;
import java.util.Set;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * App updates (see src/lib/android-update.ts), the phone side of what electron/updater.ts does on the desktop:
 *   info      which build is installed (universal, arm64-v8a or armeabi-v7a), its version and the SHA-256 of the installed file
 *   download  fetches the release's APK, checks the size and the SHA-256 GitHub published for it, reports progress
 *   install   hands the checked APK to Android's installer (asks once for "install unknown apps" if it is off)
 * Only addresses of this project's releases are fetched, and only files this plugin downloaded are installed.
 */
@CapacitorPlugin(name = "LibertadUpdate")
public class LibertadUpdatePlugin extends Plugin {

    private static final String RELEASES = "https://github.com/DarknessIV4/Libertad/releases/download/";

    private File dir() {
        File d = new File(getContext().getCacheDir(), "updates");
        d.mkdirs();
        return d;
    }

    private static String hex(MessageDigest md) {
        StringBuilder sb = new StringBuilder();
        for (byte b : md.digest()) sb.append(String.format("%02x", b));
        return sb.toString();
    }

    @PluginMethod
    public void info(PluginCall call) {
        new Thread(() -> {
            try {
                ApplicationInfo ai = getContext().getApplicationInfo();
                // Which build this is: the APK of one processor type holds one lib/<abi>/ folder, the universal one holds both
                Set<String> abis = new HashSet<>();
                try (ZipFile zip = new ZipFile(ai.sourceDir)) {
                    Enumeration<? extends ZipEntry> e = zip.entries();
                    while (e.hasMoreElements()) {
                        String n = e.nextElement().getName();
                        if (n.startsWith("lib/")) {
                            int s = n.indexOf('/', 4);
                            if (s > 4) abis.add(n.substring(4, s));
                        }
                    }
                }
                String flavor = abis.size() == 1 ? abis.iterator().next() : "universal";
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                try (FileInputStream in = new FileInputStream(ai.sourceDir)) {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
                }
                JSObject r = new JSObject();
                r.put("version", getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0).versionName);
                r.put("flavor", flavor);
                r.put("sha256", hex(md));
                call.resolve(r);
            } catch (Throwable t) {
                call.reject("Could not read the installed app: " + t.getMessage());
            }
        }).start();
    }

    @PluginMethod
    public void download(PluginCall call) {
        final String url = call.getString("url");
        final String want = call.getString("sha256", "");
        final long size = call.getLong("size", 0L);
        if (url == null || !url.startsWith(RELEASES) || !url.endsWith(".apk")) {
            call.reject("Not a Libertad release address");
            return;
        }
        new Thread(() -> {
            File[] old = dir().listFiles();
            if (old != null) for (File f : old) f.delete();
            File out = new File(dir(), "update.apk");
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
                c.setConnectTimeout(15000);
                c.setReadTimeout(30000);
                c.setRequestProperty("User-Agent", "Libertad-updater");
                if (c.getResponseCode() != 200) throw new Exception("download failed (" + c.getResponseCode() + ")");
                long total = size > 0 ? size : c.getContentLengthLong();
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                long done = 0, lastEvent = 0;
                try (InputStream in = c.getInputStream(); FileOutputStream fo = new FileOutputStream(out)) {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        fo.write(buf, 0, n);
                        md.update(buf, 0, n);
                        done += n;
                        long now = System.currentTimeMillis();
                        if (now - lastEvent > 150) {
                            lastEvent = now;
                            JSObject p = new JSObject();
                            p.put("done", done);
                            p.put("total", total);
                            notifyListeners("progress", p);
                        }
                    }
                }
                if (total > 0 && done != total) throw new Exception("the download was cut off");
                if (!want.isEmpty() && !hex(md).equalsIgnoreCase(want)) throw new Exception("the download does not match its checksum");
                JSObject r = new JSObject();
                r.put("path", out.getAbsolutePath());
                call.resolve(r);
            } catch (Throwable t) {
                out.delete();
                call.reject(t.getMessage() == null ? "download failed" : t.getMessage());
            }
        }).start();
    }

    @PluginMethod
    public void install(PluginCall call) {
        try {
            File f = new File(String.valueOf(call.getString("path", "")));
            if (!f.getCanonicalPath().equals(new File(dir(), "update.apk").getCanonicalPath()) || !f.exists()) {
                call.reject("There is no downloaded update");
                return;
            }
            if (Build.VERSION.SDK_INT >= 26 && !getContext().getPackageManager().canRequestPackageInstalls()) {
                // Android keeps this off until the person allows it for this app, on its own page
                getActivity().startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getContext().getPackageName())));
                call.reject("Allow \"Install unknown apps\" for Libertad on the page that opened, then press Update again.");
                return;
            }
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f);
            Intent i = new Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            getActivity().startActivity(i);
            call.resolve();
        } catch (Throwable t) {
            call.reject("Could not open the installer: " + t.getMessage());
        }
    }
}
