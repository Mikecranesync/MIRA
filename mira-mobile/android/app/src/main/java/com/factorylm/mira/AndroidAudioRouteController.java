package com.factorylm.mira;

import android.content.Context;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.os.Build;
import android.util.Log;
import androidx.annotation.RequiresApi;
import java.util.List;

/**
 * Real Android audio route controller for active VoIP calls.
 *
 * Uses {@link AudioManager#setCommunicationDevice(AudioDeviceInfo)} on Android 12+
 * (API 31+, including Android 16 / Pixel 9a) and falls back to legacy speakerphone /
 * Bluetooth SCO APIs on API 24-30.
 */
public final class AndroidAudioRouteController implements AudioRouteController {

    private static final String TAG = "MiraAudioRoute";

    @Override
    public boolean applyRoute(Context context, String route) {
        if (context == null || !AudioRouteController.isSupportedRoute(route)) {
            return false;
        }
        AudioManager audioManager = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        if (audioManager == null) {
            return false;
        }
        try {
            audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                return applyRouteApi31(audioManager, route);
            }
            return applyRouteLegacy(audioManager, route);
        } catch (RuntimeException e) {
            // SecurityException (e.g. BLUETOOTH_CONNECT denied on Android 12+) or audio service error
            Log.w(TAG, "Failed to apply audio route " + route, e);
            return false;
        }
    }

    @Override
    public void reset(Context context) {
        if (context == null) return;
        AudioManager audioManager = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        if (audioManager == null) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                audioManager.clearCommunicationDevice();
            } else {
                clearRouteLegacy(audioManager);
            }
            audioManager.setMode(AudioManager.MODE_NORMAL);
        } catch (RuntimeException e) {
            Log.w(TAG, "Failed to reset audio route", e);
        }
    }

    @RequiresApi(api = Build.VERSION_CODES.S)
    private boolean applyRouteApi31(AudioManager audioManager, String route) {
        List<AudioDeviceInfo> devices = audioManager.getAvailableCommunicationDevices();
        AudioDeviceInfo match = findCommunicationDevice(devices, route);
        if (match == null) {
            return false;
        }
        return audioManager.setCommunicationDevice(match);
    }

    @RequiresApi(api = Build.VERSION_CODES.S)
    private AudioDeviceInfo findCommunicationDevice(List<AudioDeviceInfo> devices, String route) {
        if (devices == null) return null;
        if (ROUTE_SPEAKER.equals(route)) {
            for (AudioDeviceInfo d : devices) {
                if (d.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) {
                    return d;
                }
            }
            return null;
        }
        if (ROUTE_EARPIECE.equals(route)) {
            for (AudioDeviceInfo d : devices) {
                if (d.getType() == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE) {
                    return d;
                }
            }
            return null;
        }
        if (ROUTE_BLUETOOTH.equals(route)) {
            for (AudioDeviceInfo d : devices) {
                int type = d.getType();
                if (
                    type == AudioDeviceInfo.TYPE_BLE_HEADSET ||
                    type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
                    type == AudioDeviceInfo.TYPE_HEARING_AID
                ) {
                    return d;
                }
            }
        }
        return null;
    }

    @SuppressWarnings("deprecation")
    private boolean applyRouteLegacy(AudioManager audioManager, String route) {
        if (ROUTE_SPEAKER.equals(route)) {
            audioManager.stopBluetoothSco();
            audioManager.setBluetoothScoOn(false);
            audioManager.setSpeakerphoneOn(true);
            return true;
        }
        if (ROUTE_BLUETOOTH.equals(route)) {
            audioManager.setSpeakerphoneOn(false);
            audioManager.startBluetoothSco();
            audioManager.setBluetoothScoOn(true);
            return true;
        }
        // Earpiece
        audioManager.stopBluetoothSco();
        audioManager.setBluetoothScoOn(false);
        audioManager.setSpeakerphoneOn(false);
        return true;
    }

    @SuppressWarnings("deprecation")
    private void clearRouteLegacy(AudioManager audioManager) {
        audioManager.stopBluetoothSco();
        audioManager.setBluetoothScoOn(false);
        audioManager.setSpeakerphoneOn(false);
    }
}
