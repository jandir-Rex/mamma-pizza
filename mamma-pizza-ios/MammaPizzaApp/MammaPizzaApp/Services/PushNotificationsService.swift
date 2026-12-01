import Foundation
import UIKit
import FirebaseCore
import FirebaseMessaging
import UserNotifications

final class PushNotificationsService: NSObject {
    static let shared = PushNotificationsService()

    var onTappedPedido: ((_ pedidoId: Int) -> Void)?

    override private init() {
        super.init()
    }

    func configurar() {
        if FirebaseApp.app() == nil {
            FirebaseApp.configure()
        }

        UNUserNotificationCenter.current().delegate = self
        Messaging.messaging().delegate = self

        Task {
            await solicitarPermisos()
        }
    }

    func solicitarPermisos() async {
        do {
            let center = UNUserNotificationCenter.current()
            let granted = try await center.requestAuthorization(options: [.alert, .sound, .badge])
            if granted {
                await MainActor.run {
                    UIApplication.shared.registerForRemoteNotifications()
                }
            }
        } catch {
            debugPrint("[FCM iOS] Error al solicitar permisos de notificación: \(error)")
        }
    }

    /// Sincroniza el token FCM con el backend si hay sesión iniciada
    func registrarTokenEnBackend(token: String) async {
        guard let keychainToken = KeychainStore.get("token"), !keychainToken.isEmpty else {
            return
        }

        do {
            _ = try await APIClient.request(.POST, "/notificaciones/instalacion", body: [
                "app": "cliente",
                "fid": token
            ])
            debugPrint("[FCM iOS] Token registrado exitosamente en el backend.")
        } catch {
            debugPrint("[FCM iOS] Error al registrar token en el backend: \(error)")
        }
    }

    /// Elimina el registro del token al cerrar sesión
    func desregistrarToken() async {
        guard let _ = Messaging.messaging().fcmToken else { return }
        try? await APIClient.delete("/notificaciones/instalacion")
    }
}

// MARK: - UNUserNotificationCenterDelegate & MessagingDelegate

extension PushNotificationsService: UNUserNotificationCenterDelegate, MessagingDelegate {

    func messaging(_ messaging: Messaging, didReceiveRegistrationToken fcmToken: String?) {
        guard let fcmToken else { return }
        debugPrint("[FCM iOS] FCM Token recibido: \(fcmToken)")
        Task {
            await registrarTokenEnBackend(token: fcmToken)
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound, .badge])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let userInfo = response.notification.request.content.userInfo
        
        if let pedidoIdVal = userInfo["pedidoId"] {
            let idInt: Int?
            if let num = pedidoIdVal as? Int { idInt = num }
            else if let str = pedidoIdVal as? String, let parsed = Int(str) { idInt = parsed }
            else { idInt = nil }

            if let idInt {
                DispatchQueue.main.async {
                    self.onTappedPedido?(idInt)
                }
            }
        }
        
        completionHandler()
    }
}
