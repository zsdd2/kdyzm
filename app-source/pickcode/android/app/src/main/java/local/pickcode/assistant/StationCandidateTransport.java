package local.pickcode.assistant;

import org.json.JSONArray;
import org.json.JSONObject;
import java.text.Normalizer;
import java.util.HashSet;
import java.util.Set;
import java.util.regex.Pattern;
import static local.pickcode.assistant.OnlineSyncManager.invalidResponse;

/** The core may return a local pickup code. Only objects constructed here may cross the network. */
final class StationCandidateTransport {
    private static final String LEARNING = "station_pair_learning_v1";
    private static final Pattern PRIVATE_TEXT = Pattern.compile(
            "(?i)://|www\\.|https?:|@|[0-9]{4}(?!号(?:店|楼|柜|站|门)|栋|幢|卡|分?店)|[0-9]+[-_ ][0-9]+"
                    + "|验证码|密码|取件码|开柜码|领取码|取货码|提货码|运单|订单|手机|电话|联系|收件人|收货人|先生|女士");
    private static final Pattern PAIR_PLACE = Pattern.compile("[\\p{L}\\p{N} ()【】·_-]*");

    private StationCandidateTransport() {}

    static String policy(JSONObject state) {
        JSONObject queue = state.optJSONObject("stationEnhancement");
        JSONObject pairs = queue == null ? null : queue.optJSONObject("pairs");
        if (pairs == null || !learningEnabled(state)) return "";
        JSONObject feedback = state.optJSONObject("matchingFeedback");
        return pairs.optString("scope") + ":" + state.optLong("stationRulesVersion")
                + ":" + (feedback == null || feedback.optBoolean("enabled", true))
                + ":" + (feedback == null || feedback.optBoolean("autoApply", true));
    }

    static boolean learningEnabled(JSONObject state) {
        return OnlineSyncManager.stationCandidatesEnabled(state)
                && OnlineSyncManager.hasCapability(state.optJSONObject("online"), LEARNING);
    }

    static JSONObject request(JSONObject local, JSONObject state, long now) throws Exception {
        if (!OnlineSyncManager.stationCandidatesEnabled(state)) return null;
        JSONObject learning = learningEnabled(state) ? local.optJSONObject("learning") : null;
        JSONArray pending = learning == null ? null : learning.optJSONArray("items");
        JSONArray items;
        try {
            items = legacyBatch(local.optJSONArray("items"));
        } catch (OnlineClient.Failure invalid) {
            if (pending == null) throw invalid;
            items = new JSONArray();
        }
        JSONObject body = new JSONObject().put("items", items);
        if (pending != null) {
            JSONArray observations = new JSONArray();
            Set<String> seen = new HashSet<>();
            for (int i = 0; i < Math.min(20, pending.length()); i++) {
                try {
                    JSONObject item = learningItem(pending.optJSONObject(i), now);
                    if (seen.add(item.getString("id"))) observations.put(item);
                } catch (OnlineClient.Failure invalid) { /* Keep unsafe entries local without blocking withdrawals. */ }
            }
            // An explicitly empty batch requests a fresh rule set. Invalid data is never treated as a refresh.
            if (observations.length() > 0 || pending.length() == 0) body.put("learning", new JSONObject().put("items", observations));
            else if (items.length() == 0) throw invalidResponse();
        }
        return items.length() == 0 && !body.has("learning") ? null : body;
    }

    static JSONArray legacyBatch(JSONArray items) throws Exception {
        JSONArray safe = new JSONArray();
        if (items == null) return safe;
        for (int i = 0; i < items.length() && safe.length() < 20; i++) {
            try {
                JSONObject item = items.optJSONObject(i);
                String id = identifier(item, "id"), name = place(item, "stationName", 120, true);
                String fragment = place(item, "fragment", 400, true);
                if (!"sms".equals(item.opt("source"))) throw invalidResponse();
                JSONObject value = new JSONObject().put("id", id).put("stationName", name).put("fragment", fragment).put("source", "sms");
                if (item.has("region")) value.put("region", place(item, "region", 120, false));
                safe.put(value);
            } catch (OnlineClient.Failure invalid) { /* Omitted rows cannot be acknowledged, but safe neighbors can still progress. */ }
        }
        if (items.length() > 0 && safe.length() == 0) throw invalidResponse();
        return safe;
    }

    private static JSONObject learningItem(JSONObject item, long now) throws Exception {
        String id = identifier(item, "id");
        JSONObject safe = new JSONObject().put("id", id);
        if ("withdraw".equals(item.opt("action")) && id.startsWith("w-") && id.length() > 2) return safe.put("action", "withdraw");
        if (!"observe".equals(item.opt("action")) || id.startsWith("w-")) throw invalidResponse();
        String shipment = identifier(item, "shipmentId"), name = pairPlace(item, "stationName", true);
        long smsAt = timestamp(item, "smsAt");
        if (smsAt == 0 || smsAt > now || now - smsAt > 15 * 86_400_000L || !(item.opt("code") instanceof String)) throw invalidResponse();
        String code = item.getString("code");
        if (code.length() < 3 || code.length() > 12 || !code.matches("[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*") || !code.matches(".*[0-9].*")
                || code.matches("(?i)(?:[0-9]{9,}|(?:JT|YT|SF|JD|ZTO|STO|YTO)[0-9]{8,})") || name.contains(code)) throw invalidResponse();
        return safe.put("action", "observe").put("shipmentId", shipment).put("stationName", name).put("smsAt", smsAt)
                .put("codeProof", OnlineSyncManager.sha256("station-pair-v1\n" + shipment + "\n" + code));
    }

    static JSONObject acknowledgement(JSONObject sent, JSONObject response, long now) throws Exception {
        JSONArray accepted = acceptedIds(sent.getJSONArray("items"), response.optJSONArray("acceptedIds"));
        JSONObject ack = new JSONObject().put("acceptedIds", accepted).put("uploadedAt", now);
        if (sent.has("learning") && response.has("learning")) {
            try {
                JSONObject learning = learningAck(sent.getJSONObject("learning").getJSONArray("items"), response.optJSONObject("learning"), now);
                if (learning != null) ack.put("learning", learning);
            } catch (OnlineClient.Failure invalid) {
                if (accepted.length() == 0) throw invalid;
                // A bad rule set must not discard a valid receipt for the independent legacy queue.
            }
        }
        return accepted.length() == 0 && !ack.has("learning") ? null : ack;
    }

    private static JSONObject learningAck(JSONArray sent, JSONObject response, long now) throws Exception {
        if (response == null || response.optJSONArray("acceptedIds") == null) throw invalidResponse();
        JSONArray ids = response.getJSONArray("acceptedIds"), accepted = acceptedIds(sent, ids);
        if (accepted.length() == 0 && (sent.length() != 0 || ids.length() != 0)) return null;
        long expiry = timestamp(response, "expiresAt");
        JSONArray rules = response.optJSONArray("rules"), safe = new JSONArray();
        if (rules == null || rules.length() > 100 || expiry > now + 172_800_000L
                || (expiry == 0 ? rules.length() > 0 : expiry <= now)) throw invalidResponse();
        for (int i = 0; i < rules.length(); i++) {
            JSONObject rule = rules.optJSONObject(i);
            if (rule == null || !(rule.opt("cabinet") instanceof Boolean)) throw invalidResponse();
            String prefix = pairPlace(rule, "prefix", true), suffix = pairPlace(rule, "suffix", false);
            boolean cabinet = rule.getBoolean("cabinet");
            if (prefix.length() + suffix.length() > 120 || !cabinet && !suffix.isEmpty()) throw invalidResponse();
            safe.put(new JSONObject().put("stationId", identifier(rule, "stationId")).put("prefix", prefix).put("suffix", suffix)
                    .put("cabinet", cabinet));
        }
        return new JSONObject().put("acceptedIds", accepted).put("rules", safe).put("expiresAt", expiry);
    }

    private static JSONArray acceptedIds(JSONArray sent, JSONArray returned) throws Exception {
        JSONArray strings = new JSONArray();
        if (returned != null) for (int i = 0; i < returned.length(); i++) if (returned.opt(i) instanceof String) strings.put(returned.opt(i));
        return OnlineSyncManager.acknowledged(sent, strings);
    }

    private static long timestamp(JSONObject object, String key) throws Exception {
        Object raw = object.opt(key);
        if (!(raw instanceof Number) || object.optDouble(key) != object.optLong(key) || object.optLong(key) < 0) throw invalidResponse();
        return object.getLong(key);
    }

    private static String identifier(JSONObject object, String key) throws Exception {
        Object raw = object == null ? null : object.opt(key);
        if (!(raw instanceof String) || !((String) raw).matches("[A-Za-z0-9_-]{1,100}")) throw invalidResponse();
        return (String) raw;
    }

    private static String pairPlace(JSONObject object, String key, boolean required) throws Exception {
        String value = place(object, key, 120, required);
        String normalized = Normalizer.normalize(value, Normalizer.Form.NFKC);
        if (!PAIR_PLACE.matcher(normalized).matches() || normalized.matches(".*(?:[0-9]{4}|身份证|银行卡|包裹|已到达|短信|凭码|小姐).*"))
            throw invalidResponse();
        return value;
    }

    private static String place(JSONObject object, String key, int limit, boolean required) throws Exception {
        Object raw = object.opt(key);
        if (!(raw instanceof String)) throw invalidResponse();
        String value = (String) raw;
        if (value.length() > limit || required && value.trim().isEmpty() || value.matches("(?s).*[\\p{Cc}\\p{Cf}].*")
                || PRIVATE_TEXT.matcher(Normalizer.normalize(value, Normalizer.Form.NFKC)).find()) throw invalidResponse();
        return value;
    }
}
