package com.factorylm.mira;

import android.content.Context;
import java.util.Map;

/**
 * Thin seam over Twilio Voice Android SDK ({@code com.twilio.voice.Voice})
 * so call lifecycle, $0 offline grant guard, mute, and end logic are fully
 * unit-testable without placing live PSTN/VoIP calls.
 */
public interface TwilioVoiceBridge {

    interface CallHandle {
        String getSid();
        void mute(boolean muted);
        boolean isMuted();
        void disconnect();
    }

    interface CallEventListener {
        void onRinging(CallHandle call);
        void onConnected(CallHandle call);
        void onReconnecting(CallHandle call, int errorCode, String errorMessage);
        void onReconnected(CallHandle call);
        void onDisconnected(CallHandle call, int errorCode, String errorMessage);
        void onConnectFailure(CallHandle call, int errorCode, String errorMessage);
    }

    CallHandle connect(
        Context context,
        String accessToken,
        Map<String, String> params,
        CallEventListener listener
    );
}
