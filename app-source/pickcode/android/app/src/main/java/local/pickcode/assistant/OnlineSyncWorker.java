package local.pickcode.assistant;

import android.content.Context;
import androidx.annotation.NonNull;
import androidx.work.Data;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import org.json.JSONObject;

/** Online sync remains available when SMS permission or automatic SMS scanning is disabled. */
public final class OnlineSyncWorker extends Worker {
    public OnlineSyncWorker(@NonNull Context context, @NonNull WorkerParameters parameters) { super(context, parameters); }
    @NonNull @Override public Result doWork() {
        if (isStopped()) return Result.retry();
        return run(getApplicationContext(), getInputData(), getRunAttemptCount(), System.currentTimeMillis());
    }
    static Result run(Context context, Data input, int attempt, long now) {
        try {
            if (!SecretStore.online(context).configured()) return Result.success();
            String session = input.getString("stationSession");
            boolean force = input.getBoolean("force", false);
            attempt += input.getInt("priorAttempts", 0);
            if (input.getBoolean("periodic", false)) {
                long last = AssistantStore.get(context).committedOnline().optLong("lastSuccessAt");
                long due = OnlineSyncWindow.fallbackAt(now, last);
                if (due > now) {
                    OnlineSyncScheduler.scheduleFallback(context, due);
                    return Result.success();
                }
            } else if ((!force || attempt > 0) && OnlineSyncWindow.quiet(now)) {
                OnlineSyncScheduler.defer(context, new Data.Builder().putAll(input).putInt("priorAttempts", attempt).build(), now);
                return Result.success();
            }
            OnlineSyncManager manager = OnlineSyncManager.get(context);
            JSONObject snapshot;
            if (session != null) {
                if (!session.equals(manager.scheduledSessionKey())) return Result.success();
                if (!input.getBoolean("followup", false) && !OnlineSyncScheduler.hasUploads(AssistantStore.get(context).displaySnapshot())) {
                    OnlineSyncScheduler.cancelUploadChecks(context);
                    return Result.success();
                }
                snapshot = manager.syncStationEnhancement(session);
            } else if (input.getString("pushSession") != null) snapshot = manager.syncPush(input.getString("pushSession"));
            else if (force) snapshot = manager.sync(true);
            else snapshot = manager.syncPeriodic();
            JSONObject online = snapshot.optJSONObject("online");
            String code = online == null ? "" : online.optString("errorCode");
            if (("network_error".equals(code) || "server_error".equals(code) || "rate_limited".equals(code)) && attempt < 3)
                return Result.retry();
            return Result.success();
        } catch (Exception unavailable) { return attempt < 3 ? Result.retry() : Result.failure(); }
    }
}
