package local.pickcode.assistant;

import android.content.Context;
import androidx.work.Constraints;
import androidx.work.Data;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import org.json.JSONObject;
import java.util.concurrent.TimeUnit;

public final class OnlineSyncScheduler {
    private static final String PERIODIC = "pickcode-hourly-online";
    private static final String REFRESH = "pickcode-refresh-online";
    private static final String MANUAL = "pickcode-manual-online";
    private static final String PUSH = "pickcode-push-online";
    private static final String DEFERRED_MANUAL = "pickcode-retry-manual-online";
    private static final String ENHANCEMENT = "pickcode-station-enhancement";
    private static final String ENHANCEMENT_PERIODIC = "pickcode-station-periodic";
    private static final String ENHANCEMENT_FOLLOWUP = "pickcode-station-followup";
    private OnlineSyncScheduler() {}
    private static Constraints network() { return new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build(); }
    public static void configure(Context context, boolean bound) {
        WorkManager manager = WorkManager.getInstance(context);
        if (!bound) {
            for (String name : new String[]{PERIODIC, REFRESH, MANUAL, DEFERRED_MANUAL}) manager.cancelUniqueWork(name);
            manager.cancelAllWorkByTag(PUSH);
            cancelEnhancement(context);
            return;
        }
        long last = 0;
        try { last = AssistantStore.get(context).committedOnline().optLong("lastSuccessAt"); }
        catch (Exception unavailable) { /* A worker will read the committed timestamp again before the first pull. */ }
        long now = System.currentTimeMillis();
        scheduleFallback(context, OnlineSyncWindow.fallbackAt(now, last > 0 && last <= now ? last : now));
    }
    static void onPullSuccess(Context context, long now) {
        try { scheduleFallback(context, OnlineSyncWindow.fallbackAt(now, now)); }
        catch (IllegalStateException unavailable) { /* The existing worker also checks the persisted time. */ }
    }
    static void scheduleFallback(Context context, long target) {
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.UPDATE,
                new PeriodicWorkRequest.Builder(OnlineSyncWorker.class, OnlineSyncWindow.FALLBACK_MS, TimeUnit.MILLISECONDS)
                        .setInitialDelay(OnlineSyncWindow.FALLBACK_MS, TimeUnit.MILLISECONDS)
                        .setNextScheduleTimeOverride(target).setConstraints(network())
                        .setInputData(new Data.Builder().putBoolean("periodic", true).build()).build());
    }
    public static void refresh(Context context, boolean force) {
        if (!SecretStore.online(context).configured()) return;
        long now = System.currentTimeMillis();
        enqueue(context, force ? MANUAL : REFRESH, ExistingWorkPolicy.KEEP, new Data.Builder().putBoolean("force", force).build(),
                force ? 0 : OnlineSyncWindow.allowedAt(now) - now);
    }
    public static void onPush(Context context, String session) {
        if (session == null || session.isEmpty() || !SecretStore.online(context).configured()) return;
        long now = System.currentTimeMillis();
        Data input = new Data.Builder().putString("pushSession", session).build();
        enqueue(context, PUSH, ExistingWorkPolicy.KEEP, input, OnlineSyncWindow.allowedAt(now) - now);
    }
    private static void enqueue(Context context, String name, ExistingWorkPolicy policy, Data input, long delay) {
        OneTimeWorkRequest.Builder request = new OneTimeWorkRequest.Builder(OnlineSyncWorker.class)
                .setInitialDelay(delay, TimeUnit.MILLISECONDS).setConstraints(network()).setInputData(input);
        if (PUSH.equals(name)) {
            request.addTag(PUSH);
            name += "-" + input.getString("pushSession");
        }
        WorkManager.getInstance(context).enqueueUniqueWork(name, policy, request.build());
    }
    static void defer(Context context, Data input, long now) {
        String session = input.getString("stationSession");
        if (session != null && input.getBoolean("uploadCheck", false)) {
            scheduleUploadCheck(context, session, OnlineSyncWindow.allowedAt(now));
            return;
        }
        String name;
        if (session != null) name = input.getBoolean("followup", false) ? ENHANCEMENT_FOLLOWUP : ENHANCEMENT;
        else if (input.getString("pushSession") != null) name = PUSH;
        else name = input.getBoolean("force", false) ? DEFERRED_MANUAL : REFRESH;
        enqueue(context, name, ExistingWorkPolicy.APPEND_OR_REPLACE, input, OnlineSyncWindow.allowedAt(now) - now);
    }
    /** Scanning queues constrained work only; it never waits for a credential or HTTP request. */
    public static void maybeEnhance(Context context, JSONObject snapshot) {
        String session = configureEnhancement(context, snapshot);
        if (session.isEmpty()) return;
        long now = System.currentTimeMillis();
        enqueue(context, ENHANCEMENT, ExistingWorkPolicy.KEEP, stationSession(session), OnlineSyncWindow.allowedAt(now) - now);
    }
    static boolean hasUploads(JSONObject snapshot) {
        return stationPending(snapshot) || feedbackPending(snapshot) || recognitionPending(snapshot);
    }
    static boolean stationPending(JSONObject snapshot) {
        JSONObject enhancement = snapshot == null ? null : snapshot.optJSONObject("stationEnhancement");
        return OnlineSyncManager.stationCandidatesEnabled(snapshot) && enhancement != null && enhancement.optInt("pendingCount") > 0;
    }
    static boolean feedbackPending(JSONObject snapshot) {
        JSONObject feedback = snapshot == null ? null : snapshot.optJSONObject("matchingFeedback");
        if (!OnlineSyncManager.matchingFeedbackEnabled(snapshot) || feedback == null) return false;
        if (feedback.has("uploadPendingCount")) return feedback.optInt("uploadPendingCount") > 0;
        return feedback.optInt("pendingCount") > 0 || feedback.optInt("pendingWithdrawalCount") > 0 || feedback.optInt("failedCount") > 0;
    }
    static boolean recognitionPending(JSONObject snapshot) {
        JSONObject online = snapshot == null ? null : snapshot.optJSONObject("online");
        if (online == null || !OnlineSyncManager.recognitionEnabled(snapshot)) return false;
        if (online.has("recognitionPending")) return online.optBoolean("recognitionPending");
        org.json.JSONArray issues = online.optJSONArray("recognitionIssues");
        if (issues != null) for (int index = 0; index < issues.length(); index++) {
            JSONObject issue = issues.optJSONObject(index);
            if (issue != null && "queued".equals(issue.optString("status"))) return true;
        }
        return false;
    }
    static String configureEnhancement(Context context, JSONObject snapshot) {
        if (!SecretStore.online(context).configured() || !OnlineSyncManager.enhancementEnabled(snapshot)) {
            cancelEnhancement(context); return "";
        }
        if (!hasUploads(snapshot)) { cancelUploadChecks(context); return ""; }
        String session = OnlineSyncManager.get(context).scheduledSessionKey();
        if (session.isEmpty()) { cancelEnhancement(context); return ""; }
        scheduleUploadCheck(context, session, OnlineSyncWindow.allowedAt(System.currentTimeMillis() + TimeUnit.MINUTES.toMillis(15)));
        return session;
    }
    private static void scheduleUploadCheck(Context context, String session, long target) {
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(ENHANCEMENT_PERIODIC, ExistingPeriodicWorkPolicy.UPDATE,
                new PeriodicWorkRequest.Builder(OnlineSyncWorker.class, 15, TimeUnit.MINUTES)
                        .setNextScheduleTimeOverride(target).setConstraints(network())
                        .setInputData(new Data.Builder().putAll(stationSession(session)).putBoolean("uploadCheck", true).build()).build());
    }
    static void followupEnhancement(Context context, String session) {
        if (session == null || session.isEmpty()) return;
        long now = System.currentTimeMillis();
        Data followup = new Data.Builder().putAll(stationSession(session)).putBoolean("followup", true).build();
        enqueue(context, ENHANCEMENT_FOLLOWUP, ExistingWorkPolicy.REPLACE, followup,
                OnlineSyncWindow.allowedAt(now + TimeUnit.SECONDS.toMillis(30)) - now);
    }
    static void cancelUploadChecks(Context context) {
        WorkManager manager = WorkManager.getInstance(context);
        manager.cancelUniqueWork(ENHANCEMENT);
        manager.cancelUniqueWork(ENHANCEMENT_PERIODIC);
    }
    static void cancelEnhancement(Context context) {
        cancelUploadChecks(context);
        WorkManager.getInstance(context).cancelUniqueWork(ENHANCEMENT_FOLLOWUP);
    }
    private static Data stationSession(String session) { return new Data.Builder().putString("stationSession", session).build(); }
}
