import Foundation
import UserNotifications
import UIKit

final class NotificacionesService: NSObject, UNUserNotificationCenterDelegate {
    static let shared = NotificacionesService()

    /// Callback para cuando el usuario toca una notificación de pedido
    var onTappedPedido: ((_ pedidoId: Int) -> Void)?

    override private init() {
        super.init()
    }

    func configurar() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        Task { await solicitarPermisos() }
    }

    @discardableResult
    func solicitarPermisos() async -> Bool {
        do {
            let concedido = try await UNUserNotificationCenter.current()
                .requestAuthorization(options: [.alert, .sound, .badge])
            return concedido
        } catch {
            debugPrint("[Notificaciones] Error solicitando permisos: \(error)")
            return false
        }
    }

    // MARK: - Enviar Notificación de Pedido Creado

    func notificarPedidoCreado(pedidoId: Int, codigo: String, total: Double) {
        let contenido = UNMutableNotificationContent()
        contenido.title = "🍕 ¡Pedido recibido! (#\(codigo))"
        contenido.body = "Recibimos tu orden por \(total.soles). Te avisaremos apenas confirmemos tu pago y comience la preparación."
        contenido.sound = .default
        contenido.userInfo = [
            "pedidoId": pedidoId,
            "codigo": codigo,
            "tipo": "pedido_creado"
        ]

        let disparador = UNTimeIntervalNotificationTrigger(timeInterval: 1, repeats: false)
        let request = UNNotificationRequest(
            identifier: "pedido_creado_\(pedidoId)",
            content: contenido,
            trigger: disparador
        )

        UNUserNotificationCenter.current().add(request) { error in
            if let error {
                debugPrint("[Notificaciones] Error al programar notificación: \(error)")
            }
        }
    }

    // MARK: - Enviar Notificación de Cambio de Estado

    func notificarCambioEstado(pedidoId: Int, codigo: String, estado: String) {
        let contenido = UNMutableNotificationContent()
        contenido.title = "🍕 \(EstadoPedidoUI.titulo(estado)) (#\(codigo))"
        let sub = EstadoPedidoUI.subtitulo(estado)
        contenido.body = sub.isEmpty ? "Tu pedido ha cambiado al estado: \(EstadoPedidoUI.etiqueta(estado))" : sub
        contenido.sound = .default
        contenido.userInfo = [
            "pedidoId": pedidoId,
            "codigo": codigo,
            "estado": estado,
            "tipo": "estado_pedido"
        ]

        let disparador = UNTimeIntervalNotificationTrigger(timeInterval: 1, repeats: false)
        let request = UNNotificationRequest(
            identifier: "pedido_estado_\(pedidoId)_\(estado)",
            content: contenido,
            trigger: disparador
        )

        UNUserNotificationCenter.current().add(request) { error in
            if let error {
                debugPrint("[Notificaciones] Error al notificar cambio de estado: \(error)")
            }
        }
    }

    // MARK: - UNUserNotificationCenterDelegate

    /// Permite que la notificación se muestre en pantalla (banner + sonido + badge)
    /// incluso cuando la aplicación está abierta en primer plano (foreground).
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound, .badge])
    }

    /// Al tocar la notificación en el centro de notificaciones o en el banner
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let userInfo = response.notification.request.content.userInfo
        if let id = userInfo["pedidoId"] as? Int {
            DispatchQueue.main.async {
                self.onTappedPedido?(id)
            }
        } else if let idString = userInfo["pedidoId"] as? String, let id = Int(idString) {
            DispatchQueue.main.async {
                self.onTappedPedido?(id)
            }
        }
        completionHandler()
    }
}
