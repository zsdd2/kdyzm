package local.pickcode.assistant;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;

/** A version hint can open the update sheet, but cannot supply a URL or start a download. */
final class AppUpdateNotices {
    interface Session { String current(); }
    interface Screen { boolean present(long version); }
    private static final int NOTICE = 4071;
    private static final String CHANNEL = "app_updates";
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Context context;
    private final SharedPreferences prefs;
    private final Session session;
    private Screen screen;

    AppUpdateNotices(Context context, Session session) {
        this.context = context;
        this.session = session;
        prefs = context.getSharedPreferences("app_update_notices", Context.MODE_PRIVATE);
    }

    synchronized long known(String key) {
        if (key.isEmpty() || !key.equals(prefs.getString("session", ""))) return BuildConfig.VERSION_CODE;
        return Math.max(BuildConfig.VERSION_CODE, prefs.getLong("version", 0));
    }

    synchronized void offer(String key, long version) {
        if (version > Integer.MAX_VALUE || version <= known(key) || key.isEmpty() || !key.equals(session.current())) return;
        SharedPreferences.Editor edit = prefs.edit();
        if (!key.equals(prefs.getString("session", ""))) edit.clear();
        edit.putString("session", key).putLong("version", version).putLong("minimum", version).apply();
        main.post(() -> deliver(System.currentTimeMillis()));
    }

    // A stale or withdrawn hint must not prevent subsequent manual checks indefinitely.
    synchronized long minimumForCheck() {
        long minimum = prefs.getLong("minimum", 0);
        if (minimum <= BuildConfig.VERSION_CODE || minimum != known(session.current())) return 0;
        prefs.edit().remove("minimum").apply();
        return minimum;
    }

    synchronized void reset() {
        prefs.edit().clear().apply();
        cancelNotice();
    }

    synchronized void resume(Screen target) {
        screen = target;
        deliver(System.currentTimeMillis());
    }

    synchronized void pause(Screen target) {
        if (screen == target) screen = null;
    }

    synchronized void deliver(long now) {
        long version = prefs.getLong("version", 0);
        if (version <= BuildConfig.VERSION_CODE || version <= prefs.getLong("shown", 0) || version != known(session.current())) return;
        if (screen != null) {
            if (screen.present(version)) {
                prefs.edit().putLong("shown", version).apply();
                cancelNotice();
            }
            return;
        }
        if (OnlineSyncWindow.quiet(now) || version <= prefs.getLong("notified", 0) || !enabled(context)) return;
        try {
            NotificationManager manager = manager();
            if (Build.VERSION.SDK_INT >= 26)
                manager.createNotificationChannel(new NotificationChannel(CHANNEL, "应用更新", NotificationManager.IMPORTANCE_LOW));
            Intent open = new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            PendingIntent pending = PendingIntent.getActivity(context, NOTICE, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            manager.notify(NOTICE, new NotificationCompat.Builder(context, CHANNEL)
                    .setSmallIcon(R.drawable.ic_app).setContentTitle("取件码助手有新版本")
                    .setContentText("点击查看更新内容").setContentIntent(pending).setAutoCancel(true).setSilent(true).build());
            prefs.edit().putLong("notified", version).apply();
        } catch (RuntimeException unavailable) { /* The next foreground resume still presents the pending version. */ }
    }

    private NotificationManager manager() { return context.getSystemService(NotificationManager.class); }

    private void cancelNotice() {
        try { manager().cancel(NOTICE); }
        catch (RuntimeException unavailable) { /* A notification failure cannot block a binding change. */ }
    }

    static boolean enabled(Context context) {
        try { return notificationPermission(context); }
        catch (RuntimeException unavailable) { return false; }
    }

    private static boolean notificationPermission(Context context) {
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return false;
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel channel = context.getSystemService(NotificationManager.class).getNotificationChannel(CHANNEL);
            if (channel != null && channel.getImportance() == NotificationManager.IMPORTANCE_NONE) return false;
        }
        return Build.VERSION.SDK_INT < 33 || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
    }

    static void enable(Activity activity) {
        if (activity.isFinishing() || activity.isDestroyed() || enabled(activity)) return;
        SharedPreferences choices = activity.getSharedPreferences("app_update_permissions", Context.MODE_PRIVATE);
        if (Build.VERSION.SDK_INT >= 33 && !choices.getBoolean("asked", false)
                && activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            choices.edit().putBoolean("asked", true).apply();
            activity.requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, NOTICE);
            return;
        }
        Intent settings = Build.VERSION.SDK_INT >= 26
                ? new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, activity.getPackageName())
                : new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, android.net.Uri.parse("package:" + activity.getPackageName()));
        try { activity.startActivity(settings); }
        catch (RuntimeException unavailable) {
            android.widget.Toast.makeText(activity, "请在系统设置中开启应用通知", android.widget.Toast.LENGTH_SHORT).show();
        }
    }
}
