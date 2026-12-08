package com.factorylm.mira;

import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** Reads the app's default network locally. The WebView can report online with no route. */
@CapacitorPlugin(name = "OfflineConnectivity")
public class OfflineConnectivityPlugin extends Plugin {
    @PluginMethod
    public void getStatus(PluginCall call) {
        ConnectivityManager manager = getContext().getSystemService(ConnectivityManager.class);
        Network network = manager == null ? null : manager.getActiveNetwork();
        NetworkCapabilities capabilities = network == null ? null : manager.getNetworkCapabilities(network);

        JSObject status = new JSObject();
        status.put("connected", capabilities != null &&
            capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET));
        call.resolve(status);
    }
}
