package local.pickcode.assistant;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.database.sqlite.SQLiteStatement;
import android.content.SharedPreferences;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

/** One transaction owns read -> core mutation -> write; UI/worker/widget never replace snapshots. */
public final class AssistantStore extends SQLiteOpenHelper {
    private static AssistantStore instance;
    private static final String UPGRADE_BACKUP_PREFS = "assistant_upgrade_backup";
    private static final String UPGRADE_BACKUP_MARKER = "assistant_state_before_3.2.0_written";
    private static final String UPGRADE_BACKUP_DIR = "upgrade-backups";
    private static final String UPGRADE_BACKUP_NAME = "assistant-state-before-3.2.0.json";
    private final Context appContext;
    private final CoreEngine engine;
    private volatile String snapshotCache;
    private volatile long snapshotCachedAt;
    private long projectionAt;
    private volatile DisplayCache displayCache;
    private String committedState;
    private String pairPolicy = "";
    private long pairEpoch;
    private ShipmentRows stateRows, displayRows;

    private static final class DisplayCache {
        final String snapshot, overview, operations, upload;
        final BridgeReply reply;
        final long revision;
        DisplayCache(String snapshot, String overview, JSONObject result) throws org.json.JSONException {
            this.snapshot = snapshot;
            this.overview = overview;
            // Only in-process commits are known to contain canonical JSON. Validate disk reads as before.
            reply = result == null ? null : new BridgeReply(snapshot);
            revision = result == null ? -1 : result.getLong("localRevision");
            operations = result != null && result.optJSONArray("operations") != null ? result.getJSONArray("operations").toString() : null;
            upload = result == null || result.optJSONObject("settings") == null ? null : uploadState(result).toString();
        }
    }

    public static synchronized AssistantStore get(Context context) {
        if (instance == null) instance = new AssistantStore(context.getApplicationContext());
        return instance;
    }

    private AssistantStore(Context context) {
        super(context, "assistant.db", null, 3);
        appContext = context.getApplicationContext();
        setWriteAheadLoggingEnabled(true);
        try (InputStream stream = appContext.getAssets().open("pickcode-core.js")) {
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int count;
            while ((count = stream.read(buffer)) != -1) bytes.write(buffer, 0, count);
            engine = new CoreEngine(bytes.toString(StandardCharsets.UTF_8.name()));
        } catch (Exception ex) { throw new IllegalStateException("本地解析引擎不可用，请重新安装应用", ex); }
    }

    @Override public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE assistant_state (id INTEGER PRIMARY KEY CHECK (id=1), payload TEXT NOT NULL)");
        createDisplayCache(db);
        ShipmentRows.create(db);
    }
    @Override public void onUpgrade(SQLiteDatabase db, int from, int to) {
        if (to != 3 || (from != 1 && from != 2)) throw new IllegalStateException("Unsupported database version");
        if (from == 1) createDisplayCache(db);
        // The first successful command splits legacy roots after the original upgrade backup.
        ShipmentRows.create(db);
    }
    private static void createDisplayCache(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE assistant_display (id INTEGER PRIMARY KEY CHECK (id=1), snapshot TEXT NOT NULL,"
                + " overview TEXT NOT NULL, revision INTEGER NOT NULL)");
    }

    // Display reads may use the last committed result while a mutation is still computing.
    public JSONObject displaySnapshot() throws Exception {
        try { return new JSONObject(display(true).snapshot); }
        catch (org.json.JSONException invalid) { return refreshSnapshot(); }
    }
    String displayScript(String id, long knownRevision) throws Exception {
        DisplayCache saved = display(true);
        if (knownRevision > 0 && saved.revision == knownRevision) {
            return BridgeReply.script(id, new JSONObject().put("unchangedRevision", knownRevision), null);
        }
        if (saved.reply != null) return saved.reply.success(id);
        return BridgeReply.script(id, displaySnapshot(), null);
    }
    String commandScript(String id, JSONObject result) throws org.json.JSONException {
        DisplayCache saved = displayCache;
        // The current display can advance between a successful local write and its reply.
        if (saved != null && saved.reply != null && saved.revision == result.optLong("localRevision", -1)) {
            return saved.reply.success(id);
        }
        return BridgeReply.script(id, result, null);
    }
    public JSONObject overview() throws Exception { return new JSONObject(display(false).overview); }
    // Unlike UI reads, a sync must wait for any current binding, authorization or operation commit.
    synchronized JSONObject committedOnline() throws Exception {
        return overview().getJSONObject("online");
    }
    private static JSONObject uploadState(JSONObject result) throws org.json.JSONException {
        JSONObject settings = result.getJSONObject("settings");
        JSONObject feedback = result.optJSONObject("matchingFeedback");
        return new JSONObject().put("online", result.getJSONObject("online"))
                .put("settings", new JSONObject().put("stationEnhancement", settings.opt("stationEnhancement"))
                        .put("manualLearning", settings.opt("manualLearning")))
                .put("matchingFeedback", new JSONObject().put("pendingWithdrawalCount", feedback == null ? 0 : feedback.optInt("pendingWithdrawalCount")));
    }
    synchronized JSONObject committedUploadState() throws Exception {
        DisplayCache saved = displayCache;
        // Batch reads invalidate the short-lived projection, but never change the consent or binding.
        // Every settings, binding or feedback mutation publishes a new display under this same lock.
        if (saved == null || saved.upload == null) return uploadState(snapshot());
        return new JSONObject(saved.upload);
    }
    synchronized long stationPairEpoch() { return pairEpoch; }
    synchronized JSONArray queuedOperations() throws Exception {
        if (committedOnline().optInt("pendingCount", -1) == 0) return new JSONArray();
        DisplayCache saved = displayCache;
        if (saved != null && saved.operations != null) return new JSONArray(saved.operations);
        return displaySnapshot().getJSONArray("operations");
    }
    boolean hasDisplaySnapshot() {
        DisplayCache saved = displayCache;
        return saved != null && saved.snapshot != null;
    }
    boolean displayNeedsRefresh() { return snapshotCache == null || android.os.SystemClock.elapsedRealtime() - snapshotCachedAt >= 1_000; }

    private DisplayCache display(boolean withSnapshot) throws Exception {
        DisplayCache saved = displayCache;
        if (saved != null && (!withSnapshot || saved.snapshot != null)) return saved;
        synchronized (this) {
            saved = displayCache;
            if (saved != null && (!withSnapshot || saved.snapshot != null)) return saved;
            SQLiteDatabase db = getReadableDatabase();
            try {
                String overview = saved == null ? scalarText(db, "SELECT COALESCE((SELECT overview FROM assistant_display WHERE id=1),'')") : saved.overview;
                JSONObject summary = new JSONObject(overview);
                if (summary.has("stats") && summary.has("online")) {
                    // Scheduling and queue checks do not need to read any shipment history.
                    if (!withSnapshot) return displayCache = new DisplayCache(null, overview, null);
                    String root = scalarText(db, "SELECT COALESCE((SELECT snapshot FROM assistant_display WHERE id=1),'')");
                    if (!root.isEmpty()) {
                        displayRows = ShipmentRows.load(db, ShipmentRows.DISPLAY);
                        String expanded = displayRows.expand(ShipmentRows.DISPLAY, root);
                        return displayCache = new DisplayCache(expanded, overview, null);
                    }
                }
            } catch (org.json.JSONException invalid) { /* Rebuild a damaged derived cache from the original state. */ }
            snapshot();
            return displayCache;
        }
    }

    private static DisplayCache displayValue(JSONObject result, long revision) throws Exception {
        if (!result.has("codes") || !result.has("packages") || !result.has("settings")) return null;
        // Local and network queues can deliver replies in a different order than their commits.
        result.put("localRevision", revision);
        long total = 0, picked = 0;
        JSONArray codes = result.getJSONArray("codes");
        for (int i = 0; i < codes.length(); i++) {
            JSONObject item = codes.getJSONObject(i);
            long count = item.optLong("totalCount", 1);
            if (count == 0) count = 1;
            total += count;
            picked += count - (item.isNull("pendingCount") ? item.optBoolean("isPicked") ? 0 : 1 : item.getLong("pendingCount"));
        }
        JSONObject overview = new JSONObject().put("localRevision", revision).put("stats", new JSONObject().put("total", total).put("picked", picked))
                .put("online", result.getJSONObject("online"));
        return new DisplayCache(result.toString(), overview.toString(), result);
    }

    public synchronized JSONObject snapshot() throws Exception { return dispatch("snapshot", new JSONObject()); }

    /** The visibility check and mutation share this monitor with every other store operation. */
    public synchronized boolean markPendingPicked(String id) throws Exception {
        JSONObject payload = WidgetModel.pickPayload(snapshot(), id);
        if (payload == null) return false;
        dispatch("update", payload);
        return true;
    }

    public JSONObject dispatch(String action, JSONObject payload) throws Exception {
        return dispatch(action, payload, null);
    }

    public JSONObject dispatch(String action, JSONObject payload, CoreEngine.PhaseObserver observer) throws Exception {
        long waitingAt = System.nanoTime();
        synchronized (this) {
            CoreEngine.phase(observer, "store_lock", waitingAt, true);
            if ("snapshot".equals(action) && snapshotCache != null
                    && android.os.SystemClock.elapsedRealtime() - snapshotCachedAt < 1_000) return new JSONObject(snapshotCache);
            return commitCommand(action, payload, null, observer);
        }
    }

    /** Confirmation commits the rule and its original SMS together, so a failed ingest is retryable. */
    public synchronized JSONObject saveRuleAndIngest(JSONObject rule, JSONObject sourceMessage) throws Exception {
        return commitCommand("saveRule", new JSONObject().put("rule", rule), sourceMessage, null);
    }

    private interface Measured<T> { T run() throws Exception; }
    // A single JSON state/display row can exceed Android's CursorWindow size.
    private static String scalarText(SQLiteDatabase db, String sql) {
        try (SQLiteStatement statement = db.compileStatement(sql)) { return statement.simpleQueryForString(); }
    }
    private String readState(SQLiteDatabase db) throws Exception {
        if (committedState == null) {
            String root = scalarText(db, "SELECT COALESCE((SELECT payload FROM assistant_state WHERE id=1),'')");
            stateRows = ShipmentRows.load(db, ShipmentRows.STATE);
            committedState = stateRows.expand(ShipmentRows.STATE, root);
        }
        return committedState;
    }
    private static <T> T measure(CoreEngine.PhaseObserver observer, String phase, Measured<T> operation) throws Exception {
        long startedAt = System.nanoTime(); boolean success = false;
        try { T value = operation.run(); success = true; return value; }
        finally { CoreEngine.phase(observer, phase, startedAt, success); }
    }

    private JSONObject commitCommand(String action, JSONObject payload, JSONObject sourceMessage, CoreEngine.PhaseObserver observer) throws Exception {
        SQLiteDatabase db = measure(observer, "database_read", () -> getWritableDatabase());
        measure(observer, "database_read", () -> { db.beginTransaction(); return null; });
        JSONObject result;
        DisplayCache nextDisplay;
        String nextStateJson;
        String nextPairPolicy;
        ShipmentRows nextStateRows = new ShipmentRows(), nextDisplayRows = new ShipmentRows();
        try {
            String state = measure(observer, "database_read", () -> readState(db));
            measure(observer, "upgrade_backup", () -> { backupBeforeUpgrade(state); return null; });
            JSONObject request = new JSONObject().put("action", action).put("payload", payload);
            String committed = snapshotCache != null && ("syncMeta".equals(action) || "syncMetadata".equals(action))
                    ? "{\"at\":" + projectionAt + ",\"snapshot\":" + snapshotCache + "}" : null;
            String raw = engine.dispatch(state, request.toString(), committed, observer);
            JSONObject output = measure(observer, "json", () -> new JSONObject(raw));
            if (sourceMessage != null) {
                JSONObject nextState = output.getJSONObject("state");
                JSONObject ingest = new JSONObject().put("action", "ingest").put("payload", new JSONObject()
                        .put("messages", new JSONArray().put(sourceMessage)).put("scannedAt", nextState.optLong("lastScanAt")));
                String ingested = engine.dispatch(nextState.toString(), ingest.toString(), null, observer);
                output = measure(observer, "json", () -> new JSONObject(ingested));
            }
            result = output.getJSONObject("result");
            long revision = 1;
            try (Cursor previous = db.rawQuery("SELECT revision FROM assistant_display WHERE id=1", null)) {
                if (previous.moveToFirst()) revision = previous.getLong(0) + 1;
            }
            final long nextRevision = revision;
            nextDisplay = measure(observer, "projection", () -> displayValue(result, nextRevision));
            JSONObject nextState = output.getJSONObject("state");
            nextPairPolicy = StationCandidateTransport.policy(nextState);
            nextStateJson = measure(observer, "persistence", () -> {
                String root = nextStateRows.compact(ShipmentRows.STATE, nextState);
                nextStateRows.persist(db, ShipmentRows.STATE, stateRows);
                if (!"snapshot".equals(action) || !root.equals(scalarText(db, "SELECT COALESCE((SELECT payload FROM assistant_state WHERE id=1),'')"))) {
                    ContentValues values = new ContentValues(); values.put("id", 1);
                    values.put("payload", root);
                    db.replaceOrThrow("assistant_state", null, values);
                }
                if (nextDisplay != null) {
                    String snapshot = nextDisplayRows.compact(ShipmentRows.DISPLAY, result);
                    nextDisplayRows.persist(db, ShipmentRows.DISPLAY, displayRows);
                    ContentValues cached = new ContentValues();
                    cached.put("id", 1); cached.put("snapshot", snapshot);
                    cached.put("overview", nextDisplay.overview); cached.put("revision", nextRevision);
                    db.replaceOrThrow("assistant_display", null, cached);
                }
                String full = nextState.toString();
                db.setTransactionSuccessful(); return full;
            });
        } finally { measure(observer, "persistence", () -> { db.endTransaction(); return null; }); }
        // Publish only committed state, and never expose a mutable shared JSONObject to callers.
        committedState = nextStateJson;
        // Re-enabling the same scope must not revive a receipt captured before consent was withdrawn.
        if (!pairPolicy.equals(nextPairPolicy)) {
            pairPolicy = nextPairPolicy;
            pairEpoch++;
        }
        stateRows = nextStateRows;
        snapshotCache = null;
        if (nextDisplay != null) {
            displayRows = nextDisplayRows;
            displayCache = nextDisplay;
            snapshotCache = nextDisplay.snapshot;
            snapshotCachedAt = android.os.SystemClock.elapsedRealtime();
            projectionAt = System.currentTimeMillis();
        }
        return result;
    }

    /**
     * Preserve the pre-upgrade state once, before any command can ask the core to mutate it.
     * The temporary file lives beside the destination so rename is atomic on the same volume.
     */
    private void backupBeforeUpgrade(String state) throws IOException {
        if (state == null || state.isEmpty()) return;
        SharedPreferences preferences = appContext.getSharedPreferences(UPGRADE_BACKUP_PREFS, Context.MODE_PRIVATE);
        if (preferences.getBoolean(UPGRADE_BACKUP_MARKER, false)) return;

        File directory = new File(appContext.getFilesDir(), UPGRADE_BACKUP_DIR);
        if (!directory.isDirectory() && !directory.mkdirs() && !directory.isDirectory()) {
            throw new IOException("无法创建升级备份目录");
        }
        File destination = new File(directory, UPGRADE_BACKUP_NAME);
        if (destination.exists()) {
            validateBackup(destination, state);
            markUpgradeBackupWritten(preferences);
            return;
        }

        File temporary = File.createTempFile(UPGRADE_BACKUP_NAME, ".tmp", directory);
        boolean renamed = false;
        try {
            byte[] bytes = state.getBytes(StandardCharsets.UTF_8);
            try (FileOutputStream output = new FileOutputStream(temporary)) {
                output.write(bytes);
                output.flush();
                output.getFD().sync();
            }
            if (!temporary.renameTo(destination)) throw new IOException("无法提交升级备份");
            validateBackup(destination, state);
            renamed = true;
            markUpgradeBackupWritten(preferences);
        } finally {
            if (!renamed && temporary.exists() && !temporary.delete()) {
                // A failed command must leave the original database state untouched; a stale
                // temporary file is harmless and will never be used as the backup.
            }
        }
    }

    private static void validateBackup(File file, String original) throws IOException {
        if (!file.isFile() || file.length() == 0) throw new IOException("已有升级备份无效，请保留原数据后检查存储空间");
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try (InputStream input = new FileInputStream(file)) {
            byte[] buffer = new byte[8192]; int count;
            while ((count = input.read(buffer)) != -1) bytes.write(buffer, 0, count);
        }
        String saved = new String(bytes.toByteArray(), StandardCharsets.UTF_8);
        // A malformed original is recoverable byte-for-byte; later restarts may have a newer state.
        if (saved.equals(original)) return;
        try {
            JSONObject data = new JSONObject(saved);
            if (data.optJSONArray("orders") == null || data.optJSONArray("operations") == null)
                throw new org.json.JSONException("incomplete state");
        } catch (org.json.JSONException invalid) { throw new IOException("已有升级备份不完整，已停止修改原数据"); }
    }

    private static void markUpgradeBackupWritten(SharedPreferences preferences) throws IOException {
        if (!preferences.edit().putBoolean(UPGRADE_BACKUP_MARKER, true).commit()) {
            throw new IOException("无法记录升级备份状态");
        }
    }

    public synchronized JSONObject refreshSnapshot() throws Exception {
        snapshotCache = null;
        return snapshot();
    }

    public JSONObject validateCandidate(JSONObject candidate, String sample, String expected) throws Exception {
        return new JSONObject(engine.validateCandidate(candidate.toString(), sample, expected));
    }
}
