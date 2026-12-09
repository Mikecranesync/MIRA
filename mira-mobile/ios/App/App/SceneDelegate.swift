import UIKit
import Capacitor

/// Native flavor configuration plugin for iOS (mirrors Android `BuildConfigPlugin.java`).
/// Fails closed if `FLM_API_BASE` / deep-link keys are missing from Info.plist so a staging
/// build can never silently fall back to production.
@objc(BuildConfigPlugin)
public class BuildConfigPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "BuildConfigPlugin"
    public let jsName = "BuildConfig"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getApiBase", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getDeepLinkConfig", returnType: CAPPluginReturnPromise),
    ]

    @objc func getApiBase(_ call: CAPPluginCall) {
        guard let apiBase = Bundle.main.object(forInfoDictionaryKey: "FLM_API_BASE") as? String,
              !apiBase.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            call.reject("FLM_API_BASE missing from Info.plist")
            return
        }
        call.resolve(["apiBase": apiBase])
    }

    @objc func getDeepLinkConfig(_ call: CAPPluginCall) {
        guard let host = Bundle.main.object(forInfoDictionaryKey: "FLM_DEEP_LINK_HOST") as? String,
              let scheme = Bundle.main.object(forInfoDictionaryKey: "FLM_DEEP_LINK_SCHEME") as? String,
              !host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !scheme.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            call.reject("FLM_DEEP_LINK_HOST or FLM_DEEP_LINK_SCHEME missing from Info.plist")
            return
        }
        call.resolve(["host": host, "scheme": scheme])
    }
}

final class MiraBridgeViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(BuildConfigPlugin())
    }
}

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = MiraBridgeViewController()
        window?.makeKeyAndVisible()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}
