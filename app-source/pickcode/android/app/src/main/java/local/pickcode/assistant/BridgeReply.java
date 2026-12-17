package local.pickcode.assistant;

import org.json.JSONException;
import org.json.JSONObject;

/** All data crosses the bridge inside a quoted JSON string, including cached replies. */
final class BridgeReply {
    private static final String START = "window.dispatchEvent(new CustomEvent('pickcode-native',{detail:JSON.parse(";
    private static final String END = ")}));";
    private static final String DATA = ",\"ok\":true,\"data\":";
    private final String snapshot;
    private volatile String suffix;

    BridgeReply(String snapshot) { this.snapshot = snapshot; }

    private static String quote(String json) {
        return JSONObject.quote(json).replace("\u2028", "\\u2028").replace("\u2029", "\\u2029");
    }

    static String script(String id, JSONObject value, String error) throws JSONException {
        JSONObject detail = new JSONObject().put("id", id).put("ok", error == null);
        if (error == null) detail.put("data", value); else detail.put("error", error);
        return START + quote(detail.toString()) + END;
    }

    private String encodeTail() {
        // The two field names are only hints for choosing a repeated substring. Never interpret its contents.
        if (snapshot.length() >= 262144) {
            int start = snapshot.indexOf("\"matchCandidates\":[{");
            int end = start < 0 ? -1 : snapshot.indexOf("],\"matchConflicts\":", start);
            if (end - start >= 1024 && end - start <= 65536) {
                String part = snapshot.substring(start, end + 1);
                if (snapshot.indexOf(part, end + 1) >= 0) return packedTail(part);
            }
        }
        return quote(DATA + snapshot + "}").substring(1) + END;
    }

    private String packedTail(String part) {
        // Close the quoted header. Quote every segment independently and reconstruct the exact JSON before parsing.
        StringBuilder tail = new StringBuilder("\"+[");
        int from = 0;
        for (int pos = snapshot.indexOf(part); pos >= 0; pos = snapshot.indexOf(part, from)) {
            String chunk = snapshot.substring(from, pos);
            tail.append(quote(from == 0 ? DATA + chunk : chunk)).append(',');
            from = pos + part.length();
        }
        return tail.append(quote(snapshot.substring(from) + "}")).append("].join(").append(quote(part)).append(')').append(END).toString();
    }

    String success(String id) {
        String tail = suffix;
        if (tail == null) {
            tail = encodeTail();
            if (tail.length() <= 5_000_000) suffix = tail;
        }
        String header = quote("{\"id\":" + JSONObject.quote(id));
        return START + header.substring(0, header.length() - 1) + tail;
    }
}
