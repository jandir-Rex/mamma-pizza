import Foundation
import Observation

@MainActor @Observable
final class CarritoStore {
    static let maxPorItem = 20
    static let duracionMemoria: TimeInterval = 10 * 60 // 10 minutos
    private static let storageKey = "mamma_pizza_carrito_temporal_v1"

    private struct CarritoPersistido: Codable {
        let items: [ItemCarrito]
        let expiraEn: Date
    }

    private(set) var items: [ItemCarrito] = []
    @ObservationIgnored private var expiracionTask: Task<Void, Never>?

    var total: Double { items.reduce(0) { $0 + $1.subtotal } }
    var cantidadItems: Int { items.reduce(0) { $0 + $1.cantidad } }

    init() {
        cargarDeMemoria()
    }

    /// Agrega un item al carrito. Si ya existe una línea idéntica (mismo producto,
    /// variante, agregados y notas), suma la cantidad en lugar de crear una duplicada.
    /// Respeta el tope `maxPorItem` por línea.
    /// Devuelve `true` si la cantidad fue recortada por el tope (para que la UI avise).
    @discardableResult
    func agregar(_ nuevo: ItemCarrito) -> Bool {
        // Caso 1: ya existe una línea idéntica -> sumar cantidad respetando el tope
        if let i = items.firstIndex(where: { $0.esIdentico(a: nuevo) }) {
            let total = items[i].cantidad + nuevo.cantidad
            if total <= Self.maxPorItem {
                items[i].cantidad = total
                guardarEnMemoria()
                return false
            }
            // Se recortó: la línea queda en el tope, se avisa al llamador
            items[i].cantidad = Self.maxPorItem
            guardarEnMemoria()
            return true
        }

        // Caso 2: línea nueva -> crear con la cantidad pedida (topada al máximo)
        var item = nuevo
        let recortado = item.cantidad > Self.maxPorItem
        item.cantidad = min(item.cantidad, Self.maxPorItem)
        items.append(item)
        guardarEnMemoria()
        return recortado
    }

    func quitar(id: UUID) {
        items.removeAll { $0.id == id }
        guardarEnMemoria()
    }

    /// Suma o resta. Si baja de 1 se elimina; si supera el tope, no hace nada.
    func cambiarCantidad(id: UUID, delta: Int) {
        guard let i = items.firstIndex(where: { $0.id == id }) else { return }
        let nueva = items[i].cantidad + delta
        if nueva < 1 { items.remove(at: i) }
        else if nueva <= Self.maxPorItem { items[i].cantidad = nueva }
        guardarEnMemoria()
    }

    func vaciar() {
        items.removeAll()
        limpiarMemoria()
    }

    // MARK: - Persistencia temporal (10 minutos)

    private func guardarEnMemoria() {
        guard !items.isEmpty else {
            limpiarMemoria()
            return
        }
        let expiraEn = Date().addingTimeInterval(Self.duracionMemoria)
        let payload = CarritoPersistido(items: items, expiraEn: expiraEn)
        if let data = try? JSONEncoder().encode(payload) {
            UserDefaults.standard.set(data, forKey: Self.storageKey)
            programarExpiracion(en: Self.duracionMemoria)
        }
    }

    private func cargarDeMemoria() {
        guard let data = UserDefaults.standard.data(forKey: Self.storageKey),
              let guardado = try? JSONDecoder().decode(CarritoPersistido.self, from: data) else {
            return
        }
        let restante = guardado.expiraEn.timeIntervalSinceNow
        guard restante > 0 else {
            limpiarMemoria()
            return
        }
        items = guardado.items
        programarExpiracion(en: restante)
    }

    private func limpiarMemoria() {
        expiracionTask?.cancel()
        expiracionTask = nil
        UserDefaults.standard.removeObject(forKey: Self.storageKey)
    }

    private func programarExpiracion(en segundos: TimeInterval) {
        expiracionTask?.cancel()
        expiracionTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(segundos))
            guard !Task.isCancelled else { return }
            self?.vaciar()
        }
    }
}
