package local.pickcode.assistant;

import java.io.InputStream;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;

/** One idle HTTP request while the process is alive, with one delayed recovery after a server restart. */
final class OnlineChangeSubscription {
    interface Clock { long now(); }
    interface AppUpdateListener { void onAppUpdate(long appVersionCode); }
    private static final int SIGNAL_NONE = 0;
    private static final int SIGNAL_CHANGED = 1;
    private static final int SIGNAL_RECONNECT = 2;
    private static final int SIGNAL_APP_UPDATE = 3;
    private static final long RECONNECT_DELAY_MS = 30_000;
    private final Clock clock;
    private final long reconnectDelayMs;
    private HttpURLConnection active;
    private OnlineClient client;
    private String cursor;
    private Runnable onChange;
    private AppUpdateListener onAppUpdate;
    private long started;
    private long knownAppVersion;
    private long binding;
    private boolean reconnectUsed;

    OnlineChangeSubscription(Clock clock) { this(clock, RECONNECT_DELAY_MS); }

    OnlineChangeSubscription(Clock clock, long reconnectDelayMs) {
        this.clock = clock;
        this.reconnectDelayMs = Math.max(0, reconnectDelayMs);
    }

    synchronized void cancel() { cancelLocked(); }

    void listen(OnlineClient client, String version, Runnable onChange) throws Exception {
        listen(client, version, onChange, 0, null);
    }

    void listen(OnlineClient nextClient, String version, Runnable nextOnChange, long nextKnownAppVersion,
                AppUpdateListener nextOnAppUpdate) throws Exception {
        synchronized (this) {
            long now = clock.now();
            if (OnlineSyncWindow.quiet(now) || !version.matches("[a-f0-9]{64}")) {
                cancelLocked();
                return;
            }
            if (active != null && version.equals(cursor) && nextKnownAppVersion == knownAppVersion && now >= started
                    && now - started < 60_000) return;
            cancelLocked();
            client = nextClient;
            cursor = version;
            onChange = nextOnChange;
            knownAppVersion = Math.max(0, nextKnownAppVersion);
            onAppUpdate = nextOnAppUpdate;
            started = now;
            reconnectUsed = false;
            startLocked(binding);
        }
    }

    private void cancelLocked() {
        binding++;
        HttpURLConnection previous = active;
        active = null;
        if (previous != null) previous.disconnect();
    }

    private void startLocked(long expectedBinding) throws IOException {
        if (binding != expectedBinding || client == null || cursor == null || OnlineSyncWindow.quiet(clock.now())) return;
        HttpURLConnection request = client.changeRequest(cursor, knownAppVersion);
        active = request;
        Thread thread = new Thread(() -> receive(request, expectedBinding), "pickcode-changes");
        thread.setDaemon(true);
        thread.start();
    }

    private void receive(HttpURLConnection request, long expectedBinding) {
        Runnable changeCallback = null;
        AppUpdateListener updateCallback = null;
        long updateVersion = 0;
        boolean reconnect = false;
        try {
            synchronized (this) {
                if (!currentLocked(request, expectedBinding) || OnlineSyncWindow.quiet(clock.now())) return;
            }
            int status = request.getResponseCode();
            if (status >= 502 && status <= 504) {
                reconnect = true;
                return;
            }
            long[] signal = status == 200 ? signal(request) : null;
            if (signal != null && signal[0] == SIGNAL_RECONNECT) reconnect = true;
            if (signal != null && signal[0] == SIGNAL_CHANGED) {
                synchronized (this) {
                    if (currentLocked(request, expectedBinding) && !OnlineSyncWindow.quiet(clock.now())) {
                        changeCallback = onChange;
                    }
                }
            }
            long received = status == 204 ? OnlineClient.appVersionCode(request)
                    : signal != null && signal[0] == SIGNAL_APP_UPDATE ? signal[1] : 0;
            if (received > 0) {
                synchronized (this) {
                    if (currentLocked(request, expectedBinding) && !OnlineSyncWindow.quiet(clock.now())
                            && received > knownAppVersion) {
                        updateVersion = received;
                        updateCallback = onAppUpdate;
                    }
                }
            }
        } catch (IOException unavailable) {
            reconnect = true;
        } catch (Exception ignored) {
            // A malformed or rejected response waits for the next foreground pull.
        } finally {
            synchronized (this) {
                boolean current = currentLocked(request, expectedBinding);
                if (current) active = null;
                if (reconnect && current && !reconnectUsed && !OnlineSyncWindow.quiet(clock.now())) {
                    reconnectUsed = true;
                    scheduleReconnect(expectedBinding);
                }
                if (!current || OnlineSyncWindow.quiet(clock.now())) {
                    changeCallback = null;
                    updateCallback = null;
                    updateVersion = 0;
                }
            }
            request.disconnect();
        }
        if (changeCallback != null && callbackAllowed(expectedBinding)) changeCallback.run();
        if (updateVersion > 0 && callbackAllowed(expectedBinding)) {
            if (updateCallback != null) updateCallback.onAppUpdate(updateVersion);
            restartForAppUpdate(expectedBinding, updateVersion);
        }
    }

    private long[] signal(HttpURLConnection request) throws IOException {
        try (InputStream body = request.getInputStream()) {
            byte[] bytes = new byte[64];
            int length = 0, next;
            while ((next = body.read()) != -1) {
                if (length == bytes.length) return new long[]{SIGNAL_NONE, 0};
                bytes[length++] = (byte) next;
            }
            String value = new String(bytes, 0, length, StandardCharsets.US_ASCII);
            if ("{\"changed\":true}".equals(value)) return new long[]{SIGNAL_CHANGED, 0};
            if ("{\"reconnect\":true}".equals(value)) return new long[]{SIGNAL_RECONNECT, 0};
            String prefix = "{\"appVersion\":";
            if (!value.startsWith(prefix) || !value.endsWith("}")) return new long[]{SIGNAL_NONE, 0};
            long version = OnlineClient.parseAppVersion(value.substring(prefix.length(), value.length() - 1));
            return new long[]{SIGNAL_APP_UPDATE, version};
        }
    }

    private void restartForAppUpdate(long expectedBinding, long appVersion) {
        synchronized (this) {
            if (binding != expectedBinding || active != null || OnlineSyncWindow.quiet(clock.now())) return;
            knownAppVersion = appVersion;
            started = clock.now();
            try { startLocked(expectedBinding); }
            catch (IOException ignored) { scheduleReconnectOnceLocked(expectedBinding); }
        }
    }

    private void scheduleReconnect(long expectedBinding) {
        Thread thread = new Thread(() -> {
            try { Thread.sleep(reconnectDelayMs); }
            catch (InterruptedException interrupted) { Thread.currentThread().interrupt(); return; }
            synchronized (OnlineChangeSubscription.this) {
                if (binding != expectedBinding || active != null || OnlineSyncWindow.quiet(clock.now())) return;
                started = clock.now();
                try { startLocked(expectedBinding); }
                catch (IOException ignored) { /* The one bounded recovery has been consumed. */ }
            }
        }, "pickcode-changes-reconnect");
        thread.setDaemon(true);
        thread.start();
    }

    private void scheduleReconnectOnceLocked(long expectedBinding) {
        if (!reconnectUsed && binding == expectedBinding && !OnlineSyncWindow.quiet(clock.now())) {
            reconnectUsed = true;
            scheduleReconnect(expectedBinding);
        }
    }

    private boolean currentLocked(HttpURLConnection request, long expectedBinding) {
        return binding == expectedBinding && active == request;
    }

    private synchronized boolean callbackAllowed(long expectedBinding) {
        return binding == expectedBinding && !OnlineSyncWindow.quiet(clock.now());
    }
}
