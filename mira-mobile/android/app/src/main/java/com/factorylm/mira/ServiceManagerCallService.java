package com.factorylm.mira;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;

/**
 * Microphone foreground service keeping active One-Touch Service Manager VoIP
 * calls alive on Android 14-16 while displaying a persistent ongoing call
 * notification, stopping itself immediately on disconnect.
 */
public class ServiceManagerCallService extends Service {

    private static final String TAG = "ServiceManagerCallSvc";

    public static final String CHANNEL_ID = "mira_service_manager_call";
    public static final int NOTIFICATION_ID = 41001;
    public static final String ACTION_START_CALL = "com.factorylm.mira.action.START_CALL";
    public static final String ACTION_STOP_CALL = "com.factorylm.mira.action.STOP_CALL";
    public static final String EXTRA_ATTEMPT_ID = "extra_attempt_id";
    public static final String EXTRA_JOB_ID = "extra_job_id";

    public static void start(Context context, String attemptId, String jobId) {
        if (context == null) return;
        Intent intent = new Intent(context, ServiceManagerCallService.class);
        intent.setAction(ACTION_START_CALL);
        if (attemptId != null) {
            intent.putExtra(EXTRA_ATTEMPT_ID, attemptId);
        }
        if (jobId != null) {
            intent.putExtra(EXTRA_JOB_ID, jobId);
        }
        try {
            ContextCompat.startForegroundService(context, intent);
        } catch (RuntimeException e) {
            Log.w(TAG, "Unable to start microphone foreground service", e);
        }
    }

    public static void stop(Context context) {
        if (context == null) return;
        try {
            Intent intent = new Intent(context, ServiceManagerCallService.class);
            intent.setAction(ACTION_STOP_CALL);
            context.stopService(intent);
        } catch (RuntimeException e) {
            Log.w(TAG, "Unable to stop microphone foreground service", e);
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP_CALL.equals(action)) {
            stopAndClearNotification();
            return START_NOT_STICKY;
        }

        ensureNotificationChannel();
        String jobId = intent != null ? intent.getStringExtra(EXTRA_JOB_ID) : null;
        Notification notification = buildCallNotification(jobId);

        int fgsType = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
            ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            : 0;
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, fgsType);
        } catch (RuntimeException e) {
            // Android 14-16 throws SecurityException or ForegroundServiceStartNotAllowedException
            // if RECORD_AUDIO was revoked or background launch restrictions apply.
            Log.w(TAG, "Failed to enter microphone foreground state; stopping service", e);
            stopAndClearNotification();
            return START_NOT_STICKY;
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        stopAndClearNotification();
        super.onTaskRemoved(rootIntent);
    }

    private void stopAndClearNotification() {
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    private void ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID,
            "MIRA Service Manager Call",
            NotificationManager.IMPORTANCE_LOW
        );
        channel.setDescription("Active voice session with MIRA Service Manager");
        channel.setShowBadge(false);
        nm.createNotificationChannel(channel);
    }

    private Notification buildCallNotification(String jobId) {
        Intent launchIntent = new Intent(this, MainActivity.class);
        launchIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent contentIntent = PendingIntent.getActivity(this, 0, launchIntent, pendingFlags);

        String subtitle = (jobId != null && !jobId.isEmpty())
            ? "Active voice call · Job " + jobId
            : "Active voice call in progress";

        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("MIRA Service Manager")
            .setContentText(subtitle)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(contentIntent)
            .build();
    }
}
