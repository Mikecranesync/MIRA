package com.factorylm.mira;

import android.content.Context;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import com.twilio.voice.Call;
import com.twilio.voice.CallException;
import com.twilio.voice.ConnectOptions;
import com.twilio.voice.Voice;
import java.util.Map;

/**
 * Production Twilio Voice Android SDK adapter wrapping
 * {@link Voice#connect(Context, ConnectOptions, Call.Listener)}.
 */
public final class RealTwilioVoiceBridge implements TwilioVoiceBridge {

    private static final class RealCallHandle implements CallHandle {

        private final Call call;

        RealCallHandle(@NonNull Call call) {
            this.call = call;
        }

        @Override
        public String getSid() {
            return call.getSid();
        }

        @Override
        public void mute(boolean muted) {
            call.mute(muted);
        }

        @Override
        public boolean isMuted() {
            return call.isMuted();
        }

        @Override
        public void disconnect() {
            call.disconnect();
        }
    }

    @Override
    public CallHandle connect(
        Context context,
        String accessToken,
        Map<String, String> params,
        CallEventListener listener
    ) {
        ConnectOptions.Builder builder = new ConnectOptions.Builder(accessToken);
        if (params != null && !params.isEmpty()) {
            builder.params(params);
        }
        ConnectOptions options = builder.build();

        Call call = Voice.connect(
            context,
            options,
            new Call.Listener() {
                @Override
                public void onConnectFailure(@NonNull Call c, @NonNull CallException error) {
                    if (listener != null) {
                        listener.onConnectFailure(
                            new RealCallHandle(c),
                            error.getErrorCode(),
                            error.getMessage()
                        );
                    }
                }

                @Override
                public void onRinging(@NonNull Call c) {
                    if (listener != null) {
                        listener.onRinging(new RealCallHandle(c));
                    }
                }

                @Override
                public void onConnected(@NonNull Call c) {
                    if (listener != null) {
                        listener.onConnected(new RealCallHandle(c));
                    }
                }

                @Override
                public void onReconnecting(@NonNull Call c, @NonNull CallException error) {
                    if (listener != null) {
                        listener.onReconnecting(
                            new RealCallHandle(c),
                            error.getErrorCode(),
                            error.getMessage()
                        );
                    }
                }

                @Override
                public void onReconnected(@NonNull Call c) {
                    if (listener != null) {
                        listener.onReconnected(new RealCallHandle(c));
                    }
                }

                @Override
                public void onDisconnected(@NonNull Call c, @Nullable CallException error) {
                    if (listener != null) {
                        int code = error != null ? error.getErrorCode() : 0;
                        String message = error != null ? error.getMessage() : null;
                        listener.onDisconnected(new RealCallHandle(c), code, message);
                    }
                }
            }
        );

        return new RealCallHandle(call);
    }
}
