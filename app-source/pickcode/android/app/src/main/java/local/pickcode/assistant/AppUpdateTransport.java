package local.pickcode.assistant;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.InterruptedIOException;
import java.net.CookieHandler;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.LinkedHashSet;
import java.util.Set;

/** Public update assets never share the authenticated sync client; platform TLS verification stays intact. */
final class AppUpdateTransport {
    private static final int ATTEMPTS_PER_ROUTE = 3;
    interface Connections { HttpURLConnection open(URI uri) throws Exception; }
    interface Progress { void bytes(long count); }
    interface Probe { boolean matches(String origin, String serviceId) throws Exception; }
    private interface Request<T> { T run(String origin) throws Exception; }
    static final class Selection {
        final AppUpdateManifest release;
        final String backendOrigin;
        final String bindingOrigin;
        volatile String source;
        Selection(AppUpdateManifest release, String backendOrigin) {
            this(release, backendOrigin, backendOrigin);
        }
        Selection(AppUpdateManifest release, String backendOrigin, String bindingOrigin) {
            this.release = release;
            this.backendOrigin = backendOrigin;
            this.bindingOrigin = bindingOrigin;
            source = backendOrigin == null ? "github" : "backend";
        }
    }
    static final class Operation {
        private final Probe probe;
        private final String serviceId;
        private String verifiedOrigin;
        private volatile boolean cancelled;
        private HttpURLConnection connection;
        Operation() { this(null, null); }
        Operation(Probe probe, String serviceId) {
            this.probe = probe;
            this.serviceId = serviceId;
        }
        private void verifyLan(String origin) throws Exception {
            if (probe == null || origin.equals(verifiedOrigin)) return;
            if (serviceId == null || !serviceId.matches("[a-f0-9]{32}") || !probe.matches(origin, serviceId))
                throw new AppUpdateManifest.Failure("未能确认局域网服务身份，请检查网络后重试");
            check();
            verifiedOrigin = origin;
        }
        synchronized void attach(HttpURLConnection value) throws InterruptedIOException {
            check(); connection = value;
        }
        synchronized void detach(HttpURLConnection value) { if (connection == value) connection = null; }
        synchronized void cancel() { cancelled = true; if (connection != null) connection.disconnect(); }
        void check() throws InterruptedIOException {
            if (cancelled || Thread.currentThread().isInterrupted()) throw new InterruptedIOException("更新已取消");
        }
        boolean cancelled() { return cancelled; }
    }

    private final Connections connections;
    private final boolean development;
    AppUpdateTransport() { this(uri -> (HttpURLConnection) uri.toURL().openConnection(), BuildConfig.DEBUG); }
    AppUpdateTransport(Connections connections) { this(connections, false); }
    AppUpdateTransport(Connections connections, boolean development) { this.connections = connections; this.development = development; }

    Selection check(String boundOrigin, long currentVersion, int deviceSdk, Operation operation) throws Exception {
        return checkRoutes(boundOrigin == null ? new String[0] : new String[]{boundOrigin}, currentVersion, deviceSdk, operation);
    }
    Selection checkRoutes(String[] origins, long currentVersion, int deviceSdk, Operation operation) throws Exception {
        return checkRoutes(origins, currentVersion, deviceSdk, operation, 0);
    }
    Selection checkRoutes(String[] origins, long currentVersion, int deviceSdk, Operation operation, long minimumVersion) throws Exception {
        String binding = bindingOrigin(origins);
        return tryRoutes(origins, binding, operation, "检查更新", origin -> {
            AppUpdateManifest release = origin == null ? check(operation) : check(origin + "/app-updates/app-update.json", false, operation);
            if (release.versionCode < Math.max(currentVersion, minimumVersion))
                throw new AppUpdateManifest.Failure("更新信息尚未同步，请稍后重试");
            return new Selection(release, origin, binding);
        });
    }

    AppUpdateManifest check(Operation operation) throws Exception {
        return check(AppUpdateManifest.ENDPOINT, true, operation);
    }

    private AppUpdateManifest check(String endpoint, boolean github, Operation operation) throws Exception {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        fetch(endpoint, github, AppUpdateManifest.MAX_MANIFEST_BYTES, -1, null, bytes, operation, count -> {}, 10_000);
        return AppUpdateManifest.parse(bytes.toString(StandardCharsets.UTF_8.name()));
    }

    void download(AppUpdateManifest release, OutputStream destination, Operation operation, Progress progress) throws Exception {
        fetch(release.apkUrl, true, release.size, release.size, release.sha256, destination, operation, progress, 600_000);
    }

    void download(Selection selected, File destination, String currentBackendOrigin, Operation operation, Progress progress) throws Exception {
        downloadRoutes(selected, destination, currentBackendOrigin == null ? new String[0] : new String[]{currentBackendOrigin}, operation, progress);
    }
    void downloadRoutes(Selection selected, File destination, String[] currentOrigins, Operation operation, Progress progress) throws Exception {
        boolean completed = false;
        try {
            String binding = bindingOrigin(currentOrigins);
            if (binding != null && !binding.equals(selected.bindingOrigin)) binding = null;
            tryRoutes(currentOrigins, binding, operation, "下载更新", origin -> {
                boolean github = origin == null;
                selected.source = github ? "github" : "backend";
                progress.bytes(0);
                String url = github ? selected.release.apkUrl : origin + "/app-updates/PickCode-private-" + selected.release.versionName + ".apk";
                downloadFile(selected.release, url, github, destination, operation, progress);
                return destination;
            });
            completed = true;
        } finally {
            if (!completed) {
                removePartial(destination);
                progress.bytes(0);
            }
        }
    }

    private String bindingOrigin(String[] origins) {
        if (origins.length == 0) return null;
        try { return OnlineEndpoint.normalize(origins[origins.length - 1], development); }
        catch (IllegalArgumentException invalid) { return null; }
    }

    private <T> T tryRoutes(String[] origins, String binding, Operation operation, String action, Request<T> request) throws Exception {
        Set<String> routes = new LinkedHashSet<>();
        if (binding != null) for (String candidate : origins) {
            try { routes.add(OnlineEndpoint.normalize(candidate, development)); }
            catch (IllegalArgumentException invalid) { /* Skip malformed alternate routes. */ }
        }
        routes.add(null); // GitHub uses only the fixed manifest URL or its validated APK URL.
        String reason = "";
        for (String origin : routes) {
            for (int attempt = 0; attempt < ATTEMPTS_PER_ROUTE; attempt++) {
                operation.check();
                requireCredentialFreeClient();
                try {
                    if (origin != null && !origin.equals(binding)) operation.verifyLan(origin);
                    T result = request.run(origin);
                    operation.check();
                    return result;
                } catch (Exception failure) {
                    operation.check();
                    reason = failure instanceof AppUpdateManifest.Failure ? failure.getMessage() : "请检查网络后重试";
                }
            }
        }
        String names = routes.size() == 1 ? "GitHub 已" : routes.size() == 2 ? "后台和 GitHub 均已" : "局域网、外网直连和 GitHub 均已";
        throw new AppUpdateManifest.Failure(action + "失败，" + names + "尝试 " + ATTEMPTS_PER_ROUTE + " 次。" + reason);
    }

    private void downloadFile(AppUpdateManifest release, String url, boolean github, File destination,
                              Operation operation, Progress progress) throws Exception {
        // Each source starts with an empty file; bytes from different responses are never combined.
        try (FileOutputStream output = new FileOutputStream(destination, false)) {
            fetch(url, github, release.size, release.size, release.sha256, output, operation, progress, 600_000);
            output.getFD().sync();
        }
    }

    private static void removePartial(File file) throws AppUpdateManifest.Failure {
        if (file.exists() && !file.delete()) throw new AppUpdateManifest.Failure("无法清理更新缓存，请重启应用后重试");
    }

    private static void requireCredentialFreeClient() throws AppUpdateManifest.Failure {
        // A process-wide cookie handler could silently add credentials to an otherwise public request.
        if (CookieHandler.getDefault() != null) throw new AppUpdateManifest.Failure("当前网络环境无法安全检查更新，请重启应用后重试");
    }

    private void fetch(String initial, boolean github, long limit, long exactSize, String hash, OutputStream destination,
                       Operation operation, Progress progress, long budgetMillis) throws Exception {
        URI uri = github ? AppUpdateManifest.validateUrl(initial, false) : new URI(initial);
        long deadline = System.nanoTime() + budgetMillis * 1_000_000L;
        for (int redirects = 0; redirects <= 5; redirects++) {
            checkDeadline(operation, deadline);
            requireCredentialFreeClient();
            HttpURLConnection connection = connections.open(uri);
            try {
                operation.attach(connection);
                connection.setInstanceFollowRedirects(false);
                connection.setConnectTimeout(github ? 3_000 : 2_000);
                connection.setReadTimeout(exactSize < 0 ? 3_000 : 10_000);
                connection.setAllowUserInteraction(false);
                connection.setUseCaches(false);
                connection.setRequestMethod("GET");
                connection.setRequestProperty("Accept", "application/octet-stream, application/json");
                connection.setRequestProperty("Accept-Encoding", "identity");
                connection.setRequestProperty("Cookie", "");
                connection.setRequestProperty("Cookie2", "");
                connection.setRequestProperty("Authorization", "");
                connection.setRequestProperty("Proxy-Authorization", "");
                int status = connection.getResponseCode();
                checkDeadline(operation, deadline);
                if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                    if (!github) throw new AppUpdateManifest.Failure("后台更新地址发生跳转，请稍后重试");
                    if (redirects == 5) throw new AppUpdateManifest.Failure("更新下载跳转过多，请稍后重试");
                    String location = connection.getHeaderField("Location");
                    if (location == null) throw new AppUpdateManifest.Failure("更新服务暂不可用，请稍后重试");
                    // Validate the unresolved form as well so traversal is never hidden by URI.resolve().
                    String pathOnly = location.split("\\?", 2)[0];
                    if (pathOnly.contains("%") || pathOnly.contains("..") || location.matches(".*[\\x00-\\x20\\x7f\\\\].*"))
                        throw new AppUpdateManifest.Failure("更新地址未通过安全检查，请稍后重试");
                    uri = AppUpdateManifest.validateUrl(uri.resolve(location).toString(), true);
                    continue;
                }
                if (status != 200) throw new AppUpdateManifest.Failure("更新服务暂不可用，请检查网络后重试");
                String encoding = connection.getHeaderField("Content-Encoding");
                if (encoding != null && !encoding.equalsIgnoreCase("identity")) throw new AppUpdateManifest.Failure("更新下载格式无效，请重试");
                String declaredLength = connection.getHeaderField("Content-Length");
                long length = declaredLength == null ? -1 : Long.parseLong(declaredLength);
                if (length > limit || (exactSize >= 0 && length >= 0 && length != exactSize)) throw sizeError();
                try (InputStream source = connection.getInputStream()) {
                    copy(source, destination, limit, exactSize, hash, operation, progress, deadline);
                }
                return;
            } finally { operation.detach(connection); connection.disconnect(); }
        }
    }

    static void verify(InputStream source, long size, String sha256, Operation operation) throws Exception {
        copy(source, null, size, size, sha256, operation, count -> {}, System.nanoTime() + 120_000_000_000L);
    }

    static void copy(InputStream source, OutputStream destination, long limit, long exactSize, String hash,
                     Operation operation, Progress progress, long deadline) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] buffer = new byte[32 * 1024];
        long count = 0;
        for (;;) {
            checkDeadline(operation, deadline);
            int read = source.read(buffer);
            if (read == -1) break;
            if (count + read > limit) throw sizeError();
            checkDeadline(operation, deadline);
            if (destination != null) destination.write(buffer, 0, read);
            digest.update(buffer, 0, read);
            count += read;
            progress.bytes(count);
        }
        checkDeadline(operation, deadline);
        if (exactSize >= 0 && count != exactSize) throw sizeError();
        if (hash != null && !hash.equals(AppUpdateManifest.hex(digest.digest())))
            throw new AppUpdateManifest.Failure("安装包校验失败，请重新下载");
    }

    private static void checkDeadline(Operation operation, long deadline) throws Exception {
        operation.check();
        if (System.nanoTime() > deadline) throw new AppUpdateManifest.Failure("更新连接超时，请检查网络后重试");
    }
    private static AppUpdateManifest.Failure sizeError() { return new AppUpdateManifest.Failure("安装包大小不符，请重新下载"); }
}
