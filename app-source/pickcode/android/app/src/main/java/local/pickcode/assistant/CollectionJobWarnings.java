package local.pickcode.assistant;

import org.json.JSONArray;
import org.json.JSONObject;
import java.util.HashSet;
import java.util.Set;

/** Terminal job warnings currently visible in one binding's snapshot. */
final class CollectionJobWarnings {
    private final Set<String> failures = new HashSet<>();
    final String message;

    CollectionJobWarnings(JSONArray jobs) {
        String firstError = "", cooldown = "";
        for (int i = 0; jobs != null && i < jobs.length(); i++) {
            JSONObject job = jobs.optJSONObject(i);
            if (job == null || OnlineSyncManager.pendingJob(job) || job.optString("error").isEmpty()) continue;
            String state = job.optString("state");
            failures.add(job.optString("accountId") + ":" + job.optString("orderId") + ":" + job.optString("id") + ":" + state);
            if ("cooldown".equals(state)) cooldown = job.optString("error");
            else if (firstError.isEmpty()) firstError = job.optString("error");
        }
        message = firstError.isEmpty() ? cooldown : firstError;
    }

    boolean hasNewFailureSince(CollectionJobWarnings before) {
        return !before.failures.containsAll(failures);
    }

    static boolean isCollectionWarning(String code) {
        return "collection_incomplete".equals(code) || "collection_retryable".equals(code);
    }
}
