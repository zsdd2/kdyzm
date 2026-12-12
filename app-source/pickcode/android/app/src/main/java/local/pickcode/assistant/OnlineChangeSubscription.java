package local.pickcode.assistant;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;

/** One idle HTTP request while the process is alive. No heartbeat, retry loop, wake lock or foreground service. */
final class OnlineChangeSubscription {
    interface Clock { long now(); }
    private final Clock clock;
    private HttpURLConnection active;
    private String cursor;
    private long started;

    OnlineChangeSubscription(Clock clock) { this.clock = clock; }

    synchronized void cancel() {
        HttpURLConnection previous = active;
        active = null;
        if (previous != null) previous.disconnect();
    }

    synchronized void listen(OnlineClient client, String version, Runnable onChange) throws Exception {
        long now = clock.now();
        if (OnlineSyncWindow.quiet(now) || !version.matches("[a-f0-9]{64}")) {
            cancel();
            return;
        }
        if (active != null && version.equals(cursor) && now >= started && now - started < 60_000) return;
        cancel();
        HttpURLConnection request = client.changeRequest(version);
        cursor = version;
        active = request;
        started = now;
        Thread thread = new Thread(() -> receive(request, onChange), "pickcode-changes");
        thread.setDaemon(true);
        thread.start();
    }

    private void receive(HttpURLConnection request, Runnable onChange) {
        try {
            synchronized (this) {
                if (request != active || OnlineSyncWindow.quiet(clock.now())) return;
            }
            if (request.getResponseCode() != 200) return;
            // The signal has exactly one wire representation. Never parse an unbounded body.
            try (InputStream body = request.getInputStream()) {
                for (byte b : "{\"changed\":true}".getBytes(StandardCharsets.US_ASCII)) if (body.read() != b) return;
                if (body.read() != -1) return;
            }
            synchronized (this) {
                if (active == request && !OnlineSyncWindow.quiet(clock.now())) onChange.run();
            }
        } catch (Exception unavailable) {
            // The next foreground or fallback pull will re-establish the subscription.
        } finally {
            synchronized (this) { if (active == request) active = null; }
            request.disconnect();
        }
    }
}
