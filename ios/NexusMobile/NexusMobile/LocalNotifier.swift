import Foundation
import UserNotifications
#if canImport(UIKit)
import UIKit
#endif

/// Manages local iOS notifications (works with free Personal Team Apple IDs, no APNs server needed)
/// and short background polling windows so users get alerted when desktop NEXUS waits for approval or finishes.
@MainActor
final class LocalNotifier: NSObject, ObservableObject, UNUserNotificationCenterDelegate {
    @Published var authorizationStatus: UNAuthorizationStatus = .notDetermined
    var onOpenThread: ((String) -> Void)?

    #if canImport(UIKit)
    private var backgroundTaskId: UIBackgroundTaskIdentifier = .invalid
    #endif

    override init() {
        super.init()
        UNUserNotificationCenter.current().delegate = self
        Task { await refreshAuthorizationStatus() }
    }

    func refreshAuthorizationStatus() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        authorizationStatus = settings.authorizationStatus
    }

    func requestPermissionIfNeeded() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        authorizationStatus = settings.authorizationStatus
        guard settings.authorizationStatus == .notDetermined else { return }
        _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
        await refreshAuthorizationStatus()
    }

    func notify(id: String, title: String, body: String, threadId: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        content.userInfo = ["threadId": threadId]
        let request = UNNotificationRequest(identifier: id, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }

    func removeDelivered(ids: [String]) {
        guard !ids.isEmpty else { return }
        let center = UNUserNotificationCenter.current()
        center.removeDeliveredNotifications(withIdentifiers: ids)
        center.removePendingNotificationRequests(withIdentifiers: ids)
    }

    func updateBadge(_ count: Int) {
        UNUserNotificationCenter.current().setBadgeCount(max(0, count))
    }

    func beginBackgroundGracePeriod(onExpire: @escaping @MainActor () -> Void) {
        #if canImport(UIKit)
        endBackgroundGracePeriod()
        backgroundTaskId = UIApplication.shared.beginBackgroundTask(withName: "NexusRemotePolling") { [weak self] in
            Task { @MainActor in
                onExpire()
                self?.endBackgroundGracePeriod()
            }
        }
        #endif
    }

    func endBackgroundGracePeriod() {
        #if canImport(UIKit)
        if backgroundTaskId != .invalid {
            UIApplication.shared.endBackgroundTask(backgroundTaskId)
            backgroundTaskId = .invalid
        }
        #endif
    }

    // Show banners even if the user is on another tab in the app.
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let threadId = response.notification.request.content.userInfo["threadId"] as? String
        if let threadId {
            await MainActor.run {
                self.onOpenThread?(threadId)
            }
        }
    }
}
