package local.pickcode.assistant;

import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteStatement;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;

/** A compact root keeps order and package membership. Only the core's scoped local ID identifies a row. */
final class ShipmentRows {
    static final String STATE = "state";
    static final String DISPLAY = "display";
    private static final String IDS = "$shipmentIds";
    private final Map<String, String> rows = new HashMap<>();
    private final Map<String, byte[]> hashes = new HashMap<>();

    // Keep only fingerprints beside the store's immutable full snapshots after loading or committing.
    private void indexRows() {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            for (Map.Entry<String, String> row : rows.entrySet()) {
                hashes.put(row.getKey(), digest.digest(row.getValue().getBytes(StandardCharsets.UTF_8)));
            }
        } catch (NoSuchAlgorithmException unavailable) {
            throw new IllegalStateException(unavailable);
        }
    }

    static void create(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE assistant_shipments (kind TEXT NOT NULL, shipment_id TEXT NOT NULL, payload TEXT NOT NULL,"
                + " PRIMARY KEY(kind, shipment_id))");
    }

    static ShipmentRows load(SQLiteDatabase db, String kind) {
        ShipmentRows result = new ShipmentRows();
        // Keep normal reads batched. A single exceptionally large history must never fill a CursorWindow.
        String sql = "SELECT shipment_id, CASE WHEN length(CAST(payload AS BLOB)) <= 262144 THEN payload END"
                + " FROM assistant_shipments WHERE kind=?";
        try (Cursor cursor = db.rawQuery(sql, new String[]{kind});
             SQLiteStatement large = db.compileStatement("SELECT payload FROM assistant_shipments WHERE kind=? AND shipment_id=?")) {
            large.bindString(1, kind);
            while (cursor.moveToNext()) {
                String id = cursor.getString(0);
                if (cursor.isNull(1)) {
                    large.bindString(2, id);
                    result.rows.put(id, large.simpleQueryForString());
                } else result.rows.put(id, cursor.getString(1));
            }
        }
        result.indexRows();
        return result;
    }

    String expand(String kind, String root) throws JSONException {
        try { return expandRoot(kind, root); }
        finally { rows.clear(); }
    }

    private String expandRoot(String kind, String root) throws JSONException {
        // Legacy roots (including the original pre-upgrade backup) stay byte-for-byte intact.
        if (!root.contains("\"" + IDS + "\"")) return root;
        JSONObject value = new JSONObject(root);
        if (STATE.equals(kind)) expandShipments(value);
        else {
            JSONArray packages = value.getJSONArray("packages");
            for (int i = 0; i < packages.length(); i++) expandShipments(packages.getJSONObject(i));
        }
        return value.toString();
    }

    private void expandShipments(JSONObject owner) throws JSONException {
        JSONObject ref = owner.optJSONObject("shipments");
        if (ref == null) return;
        JSONArray ids = ref.getJSONArray(IDS), shipments = new JSONArray();
        for (int i = 0; i < ids.length(); i++) {
            String id = ids.getString(i), row = rows.get(id);
            if (row == null) throw new JSONException("Missing stored shipment");
            JSONObject shipment = new JSONObject(row);
            if (!id.equals(shipment.getString("id"))) throw new JSONException("Mismatched stored shipment");
            shipments.put(shipment);
        }
        owner.put("shipments", shipments);
    }

    private static JSONObject shallowCopy(JSONObject source) throws JSONException {
        JSONObject copy = new JSONObject();
        for (Iterator<String> keys = source.keys(); keys.hasNext();) {
            String key = keys.next();
            copy.put(key, source.get(key));
        }
        return copy;
    }

    private JSONObject compactShipments(JSONObject owner) throws JSONException {
        JSONArray shipments = owner.optJSONArray("shipments");
        if (shipments == null || shipments.length() == 0) return owner;
        JSONArray ids = new JSONArray();
        for (int i = 0; i < shipments.length(); i++) {
            JSONObject shipment = shipments.getJSONObject(i);
            String id = shipment.getString("id");
            if (rows.put(id, shipment.toString()) != null) throw new JSONException("Duplicate shipment ID");
            ids.put(id);
        }
        return shallowCopy(owner).put("shipments", new JSONObject().put(IDS, ids));
    }

    String compact(String kind, JSONObject value) throws JSONException {
        if (STATE.equals(kind)) return compactShipments(value).toString();
        JSONArray packages = value.getJSONArray("packages"), compact = new JSONArray();
        for (int i = 0; i < packages.length(); i++) compact.put(compactShipments(packages.getJSONObject(i)));
        return shallowCopy(value).put("packages", compact).toString();
    }

    void persist(SQLiteDatabase db, String kind, ShipmentRows previous) {
        if (previous == null) previous = load(db, kind);
        indexRows();
        for (Map.Entry<String, String> entry : rows.entrySet()) {
            String id = entry.getKey(), payload = entry.getValue();
            if (Arrays.equals(hashes.get(id), previous.hashes.get(id))) continue;
            db.execSQL("INSERT OR REPLACE INTO assistant_shipments(kind, shipment_id, payload) VALUES (?,?,?)",
                    new Object[]{kind, id, payload});
        }
        for (String id : previous.hashes.keySet()) {
            if (!hashes.containsKey(id)) db.delete("assistant_shipments", "kind=? AND shipment_id=?", new String[]{kind, id});
        }
        rows.clear();
    }
}
