import AVFoundation
import Foundation
import UIKit
import WebKit

/// Full-screen `WKWebView` running the exact `@kotori/ui` + `@kotori/core` +
/// `CapacitorPlatformHost` bundle (`Resources/www` or verified OTA directory) on the Capacitor 8
/// iOS bridge.
@MainActor
public final class KotoriWebViewController: UIViewController, KotoriScreenController {
  public let bridge: CapacitorBridge
  public let schemeHandler: CapacitorSchemeHandler
  public let filesystem: CapacitorFilesystem
  public let bundledAssets: CapacitorWebAssetResolver
  public let otaManager: VibeOtaManager
  public let otaLaunch: VibeOtaLaunchDecision
  public let otaWatchdog: VibeOtaWatchdog
  public let ota: KotoriOtaPlugin
  public private(set) var webView: WKWebView!
  private var immersive = false
  private var orientationMask: UIInterfaceOrientationMask = .all
  private var unlockObserver: NSObjectProtocol?
  private var unlockWorkItem: DispatchWorkItem?
  private var observers: [NSObjectProtocol] = []

  /// Builds the bridge with every plugin the web bundle uses.
  public init(bundles: [Bundle]? = nil, dataRoot: URL? = nil, otaManager: VibeOtaManager? = nil) {
    var searchBundles = bundles ?? [Bundle.main, Bundle(for: CapacitorBridge.self)]
    if searchBundles.isEmpty { searchBundles = [Bundle.main] }
    let bundled = CapacitorWebAssetResolver(bundles: searchBundles)
    let filesystem: CapacitorFilesystem
    if let fs = try? CapacitorFilesystem(dataRoot: dataRoot) {
      filesystem = fs
    } else {
      // Application Support unavailable (should not happen): fall back to tmp so the UI still loads.
      filesystem = try! CapacitorFilesystem(
        dataRoot: FileManager.default.temporaryDirectory.appendingPathComponent("KotoriData"))
    }
    let resolvedOtaManager =
      otaManager
      ?? KotoriOtaConfig.makeManager(otaRoot: KotoriOtaConfig.defaultOtaRoot(dataRoot: dataRoot))
    let launchDecision = resolvedOtaManager.prepareLaunch()
    // Keep `native-bridge.js` strictly on the signed App Bundle (`bundled`), while isolating OTA
    // web assets to the verified OTA directory (never mixing new/old Vite chunks).
    let schemeAssets: CapacitorWebAssetResolver =
      launchDecision.otaDirectory.map {
        CapacitorWebAssetResolver(roots: [$0], flatFallbackBundles: [])
      } ?? bundled

    self.filesystem = filesystem
    self.bundledAssets = bundled
    self.otaManager = resolvedOtaManager
    self.otaLaunch = launchDecision
    self.otaWatchdog = VibeOtaWatchdog(
      needsConfirmation: launchDecision.needsConfirmation,
      timeoutSeconds: resolvedOtaManager.config.watchdogTimeoutSeconds)
    self.bridge = CapacitorBridge(assets: bundled)
    self.schemeHandler = CapacitorSchemeHandler(
      assets: schemeAssets, dataRoot: filesystem.dataRoot)
    self.ota = KotoriOtaPlugin(manager: resolvedOtaManager)
    super.init(nibName: nil, bundle: nil)

    self.ota.onDisarmWatchdog = { [weak self] in
      self?.otaWatchdog.disarm()
    }
    self.otaWatchdog.bindRollback(manager: resolvedOtaManager) { [weak self] rb in
      self?.applyOtaRollback(rb)
    }
    // `<video>` plays local media (and remuxed `.mkv`) over loopback HTTP; the
    // `capacitor://` scheme handler stays the fallback when the socket cannot be opened.
    LocalMediaServer.shared.configureSandboxRoots(dataRoot: filesystem.dataRoot)
    bridge.mediaServerURL = LocalMediaServer.shared.startIfNeeded()
    KotoriWebViewController.registerPlugins(
      on: bridge, filesystem: filesystem, screen: self, ota: ota)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  isolated deinit {
    otaWatchdog.disarm()
    observers.forEach { NotificationCenter.default.removeObserver($0) }
  }

  public func invalidate() {
    otaWatchdog.disarm()
    cancelPortraitUnlock()
    observers.forEach { NotificationCenter.default.removeObserver($0) }
    observers.removeAll()
  }

  private func applyOtaRollback(_ rb: VibeOtaRollbackResult) {
    bridge.clearAllPluginListeners()
    schemeHandler.assets =
      rb.targetDirectory.map {
        CapacitorWebAssetResolver(roots: [$0], flatFallbackBundles: [])
      } ?? bundledAssets
    if let url = URL(string: CapacitorServer.serverURL + "/") {
      webView?.load(VibeOtaHostHelpers.makeNoCacheReloadRequest(url: url))
    }
  }

  /// `Filesystem`, `App`, `Preferences`, `CapacitorHttp`, `CapacitorCookies`, `FilePicker`,
  /// `KotoriTorrent`, `KotoriOta`.
  public static func registerPlugins(
    on bridge: CapacitorBridge,
    filesystem: CapacitorFilesystem,
    screen: KotoriScreenController?,
    ota: KotoriOtaPlugin? = nil
  ) {
    bridge.register(FilesystemPlugin(filesystem: filesystem))
    bridge.register(AppPlugin())
    bridge.register(PreferencesPlugin())
    bridge.register(CapacitorHttpPlugin())
    bridge.register(CapacitorCookiesPlugin())
    bridge.register(FilePickerPlugin(dataRoot: filesystem.dataRoot))
    let torrent = KotoriTorrentPlugin(
      engine: BitTorrentEngine(allowedRoot: filesystem.dataRoot.path),
      filesystem: filesystem)
    torrent.screen = screen
    bridge.register(torrent)
    if let ota { bridge.register(ota) }
  }

  public override func loadView() {
    let config = bridge.makeConfiguration(schemeHandler: schemeHandler)
    let webView = WKWebView(frame: UIScreen.main.bounds, configuration: config)
    webView.isOpaque = false
    webView.backgroundColor = .black
    webView.scrollView.backgroundColor = .black
    webView.scrollView.contentInsetAdjustmentBehavior = .never
    webView.scrollView.bounces = false
    webView.scrollView.alwaysBounceVertical = false
    webView.allowsBackForwardNavigationGestures = false
    webView.allowsLinkPreview = false
    if #available(iOS 16.4, *) { webView.isInspectable = true }
    webView.uiDelegate = bridge
    webView.navigationDelegate = bridge
    bridge.webView = webView
    bridge.viewController = self
    self.webView = webView
    view = webView
  }

  public override func viewDidLoad() {
    super.viewDidLoad()
    try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
    let center = NotificationCenter.default
    for name in [
      UIResponder.keyboardDidShowNotification, UIResponder.keyboardDidChangeFrameNotification,
    ] {
      observers.append(
        center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
          MainActor.assumeIsolated { self?.syncSafeArea() }
        })
    }
    observers.append(
      center.addObserver(
        forName: UIResponder.keyboardDidHideNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.keyboardDidHide() }
      })
    observers.append(
      center.addObserver(
        forName: UIApplication.willResignActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.otaWatchdog.pause() }
      })
    observers.append(
      center.addObserver(
        forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.otaWatchdog.pause() }
      })
    observers.append(
      center.addObserver(
        forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated {
          self?.syncSafeArea(force: true)
          self?.otaWatchdog.armIfNeeded()
        }
      })

    otaWatchdog.armIfNeeded()
    webView.load(URLRequest(url: URL(string: CapacitorServer.serverURL + "/")!))
  }

  public override func viewSafeAreaInsetsDidChange() {
    super.viewSafeAreaInsetsDidChange()
    syncSafeArea()
  }

  public override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    syncSafeArea()
  }

  public override func viewWillTransition(
    to size: CGSize, with coordinator: any UIViewControllerTransitionCoordinator
  ) {
    super.viewWillTransition(to: size, with: coordinator)
    coordinator.animate(alongsideTransition: nil) { [weak self] _ in self?.syncSafeArea() }
  }

  private var lastInsets: UIEdgeInsets?

  /// Hardware-only safe-area insets: read from the window (the web view's own insets can
  /// include the software keyboard / input accessory) and clamped to notch / home-indicator
  /// sizes so `--k-safe-bottom` never turns into a blank band under bottom sheets.
  public var hardwareSafeAreaInsets: UIEdgeInsets {
    guard let webView else { return .zero }
    let raw = webView.window?.safeAreaInsets ?? webView.safeAreaInsets
    let c = CapacitorBridgeScript.clampedSafeArea(
      top: Double(raw.top), right: Double(raw.right), bottom: Double(raw.bottom),
      left: Double(raw.left))
    return UIEdgeInsets(
      top: CGFloat(c.top), left: CGFloat(c.left), bottom: CGFloat(c.bottom),
      right: CGFloat(c.right))
  }

  /// Pushes the current (hardware, clamped) safe-area insets into `--k-safe-*` /
  /// `--safe-area-inset-*`.
  public func syncSafeArea(force: Bool = false) {
    guard isViewLoaded, let webView else { return }
    let insets = hardwareSafeAreaInsets
    if !force, insets == lastInsets, !webView.isLoading { return }
    lastInsets = insets
    webView.evaluateJavaScript(
      CapacitorBridgeScript.safeAreaJS(
        top: Double(insets.top), right: Double(insets.right), bottom: Double(insets.bottom),
        left: Double(insets.left)),
      completionHandler: nil)
  }

  /// WebKit can leave the outer scroll view offset after the keyboard (which scrolled the page
  /// to reveal the focused input) hides, shifting the whole UI and its bottom sheet up.
  public func keyboardDidHide() {
    guard isViewLoaded, let webView else { return }
    if webView.scrollView.contentOffset != .zero {
      webView.scrollView.setContentOffset(.zero, animated: false)
    }
    syncSafeArea(force: true)
  }

  // MARK: - Immersive mode / orientation (KotoriTorrent.setImmersive)

  public override var prefersStatusBarHidden: Bool { immersive }
  public override var prefersHomeIndicatorAutoHidden: Bool { immersive }
  public override var preferredScreenEdgesDeferringSystemGestures: UIRectEdge {
    immersive ? .all : []
  }
  public override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }
  public override var supportedInterfaceOrientations: UIInterfaceOrientationMask { orientationMask }

  public func setImmersive(_ on: Bool, orientation: String) {
    immersive = on
    UIApplication.shared.isIdleTimerDisabled = on
    setNeedsStatusBarAppearanceUpdate()
    setNeedsUpdateOfHomeIndicatorAutoHidden()
    setNeedsUpdateOfScreenEdgesDeferringSystemGestures()
    cancelPortraitUnlock()
    switch orientation {
    case "landscape":
      applyOrientation(.landscape)
    case "portrait-then-unlock":
      // Like Android: lock portrait now, unlock once the device is physically upright (or after 3 s).
      applyOrientation(.portrait)
      UIDevice.current.beginGeneratingDeviceOrientationNotifications()
      unlockObserver = NotificationCenter.default.addObserver(
        forName: UIDevice.orientationDidChangeNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated {
          if UIDevice.current.orientation.isPortrait { self?.unlockOrientation() }
        }
      }
      let work = DispatchWorkItem { [weak self] in self?.unlockOrientation() }
      unlockWorkItem = work
      DispatchQueue.main.asyncAfter(deadline: .now() + 3, execute: work)
    default:
      if !on { unlockOrientation() }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
      self?.syncSafeArea(force: true)
    }
  }

  private func applyOrientation(_ mask: UIInterfaceOrientationMask) {
    orientationMask = mask
    setNeedsUpdateOfSupportedInterfaceOrientations()
    if let scene = view.window?.windowScene {
      scene.requestGeometryUpdate(.iOS(interfaceOrientations: mask)) { _ in }
    }
  }

  private func unlockOrientation() {
    cancelPortraitUnlock()
    orientationMask = .all
    setNeedsUpdateOfSupportedInterfaceOrientations()
  }

  private func cancelPortraitUnlock() {
    unlockWorkItem?.cancel()
    unlockWorkItem = nil
    if let unlockObserver {
      NotificationCenter.default.removeObserver(unlockObserver)
      UIDevice.current.endGeneratingDeviceOrientationNotifications()
    }
    unlockObserver = nil
  }
}
