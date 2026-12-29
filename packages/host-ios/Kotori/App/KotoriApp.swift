import UIKit

/// Kotori iOS: a Capacitor 8 shell around the shared `@kotori/ui` web app (same bundle as the
/// Android APK and the Web build), so resource search, downloads, manga catalog, dictionaries,
/// AI breakdowns and every other feature match the other platforms.
@main
final class KotoriAppDelegate: UIResponder, UIApplicationDelegate {
  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    return true
  }

  func application(
    _ application: UIApplication,
    configurationForConnecting connectingSceneSession: UISceneSession,
    options: UIScene.ConnectionOptions
  ) -> UISceneConfiguration {
    let config = UISceneConfiguration(
      name: "Default Configuration", sessionRole: connectingSceneSession.role)
    config.delegateClass = KotoriSceneDelegate.self
    return config
  }
}
