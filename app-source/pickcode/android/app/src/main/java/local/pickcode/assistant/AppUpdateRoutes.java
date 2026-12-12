package local.pickcode.assistant;

import java.util.Map;

/** Capture the two origins and LAN identity atomically, independently of the order sync monitor. */
final class AppUpdateRoutes {
    final String[] origins;
    private final String serviceId;

    AppUpdateRoutes(Map<String, ?> binding) {
        BackendRoutes routes = new BackendRoutes(BuildConfig.DEBUG);
        serviceId = string(binding, "serviceId");
        try {
            routes.configure(string(binding, "baseUrl"), string(binding, "lanBaseUrl"), serviceId);
        } catch (IllegalArgumentException invalid) { /* No valid binding: only the fixed public release is eligible. */ }
        origins = routes.configuredOrigins();
    }

    AppUpdateTransport.Operation operation() {
        return new AppUpdateTransport.Operation(BackendRoutes::probe, serviceId);
    }

    private static String string(Map<String, ?> values, String key) {
        Object value = values == null ? null : values.get(key);
        return value instanceof String ? (String) value : "";
    }
}
