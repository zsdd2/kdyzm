package local.pickcode.assistant;

import java.util.concurrent.TimeUnit;

/** Background network requests follow Beijing time, including when the phone is abroad. */
final class OnlineSyncWindow {
    static final long FALLBACK_MS = TimeUnit.HOURS.toMillis(6);
    private static final long BEIJING_OFFSET = TimeUnit.HOURS.toMillis(8);
    private static final long MORNING = TimeUnit.HOURS.toMillis(6);
    private static final long DAY = TimeUnit.DAYS.toMillis(1);

    private OnlineSyncWindow() {}

    static boolean quiet(long now) { return allowedAt(now) > now; }

    static long allowedAt(long target) {
        long timeOfDay = (target + BEIJING_OFFSET) % DAY;
        return timeOfDay < MORNING ? target + MORNING - timeOfDay : target;
    }

    static long fallbackAt(long now, long lastSuccessAt) {
        // A missing timestamp or a clock that moved backwards must not suppress a due worker.
        long due = lastSuccessAt > 0 && lastSuccessAt <= now ? lastSuccessAt + FALLBACK_MS : now;
        return allowedAt(Math.max(now, due));
    }
}
