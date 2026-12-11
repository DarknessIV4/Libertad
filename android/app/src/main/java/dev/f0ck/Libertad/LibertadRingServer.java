package dev.f0ck.Libertad;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import org.json.JSONObject;

/**
 * How the Node backend tells the service that a friend is calling while no page is open.
 *
 * The backend runs inside this same process but the page may be closed, so the usual channel to the page has nobody on the
 * other end. Instead the service listens on 127.0.0.1 (this phone only) and the backend POSTs to it:
 *   POST /ring    {"name": "Ann"}   a friend is calling
 *   POST /ring    {"name": "Team", "group": true, "from": "Ann"}   a friend invites me to a group call
 *   POST /cancel                    the call ended, was answered or declined
 *   POST /online                    the backend started by the service went online without any page
 * Every request carries the secret in the x-libertad-token header. The page learns the port and the secret when it starts
 * the service (LibertadServicePlugin.start) and hands them to the backend (native.link), so no other app can fake a call.
 */
final class LibertadRingServer {
    interface Listener {
        // group: an invitation to a group call (name is the group, from the friend who invited me); otherwise a friend is calling
        void onRing(String name, boolean group, String from);
        void onCancel();
        // The backend went online by itself, with no page open (it was started by the service)
        void onOnline();
    }

    private final Listener listener;
    private final String token;
    private ServerSocket server;
    private volatile boolean stopped;

    LibertadRingServer(Listener listener) {
        this.listener = listener;
        byte[] bytes = new byte[18];
        new SecureRandom().nextBytes(bytes);
        StringBuilder sb = new StringBuilder();
        for (byte b : bytes) sb.append(String.format("%02x", b));
        this.token = sb.toString();
    }

    String token() {
        return token;
    }

    int port() {
        return server == null ? 0 : server.getLocalPort();
    }

    void start() throws IOException {
        server = new ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"));
        Thread t = new Thread(this::loop, "libertad-ring");
        t.setDaemon(true);
        t.start();
    }

    void stop() {
        stopped = true;
        try { if (server != null) server.close(); } catch (IOException ignored) { }
    }

    private void loop() {
        while (!stopped) {
            try (Socket socket = server.accept()) {
                socket.setSoTimeout(2000);
                handle(socket);
            } catch (IOException e) {
                if (stopped) return;
            } catch (RuntimeException ignored) {
                // A bad request never ends the listener
            }
        }
    }

    private void handle(Socket socket) throws IOException {
        InputStream in = new BufferedInputStream(socket.getInputStream());
        String requestLine = readLine(in);
        if (requestLine == null) return;
        int length = 0;
        String sent = "";
        for (String line; (line = readLine(in)) != null && !line.isEmpty(); ) {
            int colon = line.indexOf(':');
            if (colon < 0) continue;
            String key = line.substring(0, colon).trim().toLowerCase();
            String value = line.substring(colon + 1).trim();
            if (key.equals("content-length")) {
                try { length = Math.min(Integer.parseInt(value), 4096); } catch (NumberFormatException ignored) { }
            } else if (key.equals("x-libertad-token")) {
                sent = value;
            }
        }
        byte[] body = new byte[length];
        for (int at = 0; at < length; ) {
            int n = in.read(body, at, length - at);
            if (n < 0) break;
            at += n;
        }
        int status = 204;
        if (!token.equals(sent)) {
            status = 403;
        } else if (requestLine.startsWith("POST /ring")) {
            String name = "", from = "";
            boolean group = false;
            try {
                JSONObject json = new JSONObject(new String(body, StandardCharsets.UTF_8));
                name = json.optString("name", "");
                group = json.optBoolean("group", false);
                from = json.optString("from", "");
            } catch (Exception ignored) { }
            listener.onRing(name, group, from);
        } else if (requestLine.startsWith("POST /cancel")) {
            listener.onCancel();
        } else if (requestLine.startsWith("POST /online")) {
            listener.onOnline();
        } else {
            status = 404;
        }
        OutputStream out = socket.getOutputStream();
        out.write(("HTTP/1.1 " + status + " X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    // One line without its line break; null at the end of the stream
    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        boolean any = false;
        for (int c; (c = in.read()) >= 0 && line.size() < 4096; ) {
            any = true;
            if (c == '\n') break;
            if (c != '\r') line.write(c);
        }
        return any ? line.toString("UTF-8") : null;
    }
}
