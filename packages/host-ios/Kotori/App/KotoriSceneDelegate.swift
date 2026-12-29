import UIKit

/// Window scene delegate for Kotori ("小鳥"), adopting the `UIScene` lifecycle required by the iOS 27
/// SDK (Xcode 27+) while remaining compatible with iOS 17+.
@MainActor
@objc(KotoriSceneDelegate)
final class KotoriSceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?
  private var controller: KotoriWebViewController?

  func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene else { return }
    VibeDiagnosticLog.shared.installCrashHandler(storageSubdir: "Kotori")
    let appInfo = AppPlugin.info()
    let version = (appInfo["version"] as? String) ?? AppPlugin.fallbackVersion
    let build = (appInfo["build"] as? String) ?? AppPlugin.fallbackBuild
    VibeDiagnosticLog.shared.log("APP", "Scene willConnect v\(version) (\(build))")
    let controller = KotoriWebViewController()
    self.controller = controller
    let window = UIWindow(windowScene: windowScene)
    window.backgroundColor = .black
    window.rootViewController = controller
    window.makeKeyAndVisible()
    self.window = window
  }

  func sceneDidBecomeActive(_ scene: UIScene) {
    controller?.syncSafeArea(force: true)
  }
}
