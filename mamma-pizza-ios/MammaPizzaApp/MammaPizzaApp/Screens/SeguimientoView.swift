import SwiftUI
import SocketIO

@MainActor @Observable
final class SeguimientoViewModel {
    let pedidoId: Int
    var pedido: Pedido?
    var cargando = true
    var fallo = false

    private var idConnect: UUID?
    private var idActualizado: UUID?
    private var debounce: Task<Void, Never>?

    init(pedidoId: Int) { self.pedidoId = pedidoId }

    func cargar(silencioso: Bool = false) async {
        if !silencioso && pedido == nil { cargando = true }
        defer { cargando = false }
        do {
            let anterior = pedido
            let nuevo = try await PedidosService.obtenerPorId(pedidoId)
            pedido = nuevo
            fallo = false

            if let anterior, anterior.estado != nuevo.estado {
                NotificacionesService.shared.notificarCambioEstado(
                    pedidoId: nuevo.id,
                    codigo: nuevo.codigo,
                    estado: nuevo.estado
                )
            }
        } catch {
            if pedido == nil && !Task.isCancelled { fallo = true }
        }
    }

    var cancelando = false
    var errorCancelacion: String?

    func cancelar() async {
        guard let p = pedido, !cancelando else { return }
        cancelando = true
        errorCancelacion = nil
        do {
            self.pedido = try await PedidosService.cancelar(p.id)
        } catch {
            errorCancelacion = "No se pudo cancelar. Es posible que la cocina ya haya empezado a preparar tu pedido."
        }
        cancelando = false
    }

    /// Vive mientras la vista esté en pantalla (se lanza con .task).
    /// Si el pedido ya no está activo (ENTREGADO o CANCELADO), no se conecta al socket
    /// ni hace polling: ahorra batería y datos cuando ya no hay nada que escuchar.
    func correr() async {
        await cargar()

        // Si el pedido ya está cerrado, no hay nada que escuchar.
        if pedido?.activo == false { return }

        escuchar()
        defer { dejarDeEscuchar() }

        // Red de seguridad: si el socket falla, refresca cada 30 s mientras el pedido siga activo.
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(30))
            if Task.isCancelled { break }
            if pedido?.activo == false { break }   // detener polling al cerrarse
            await cargar(silencioso: true)
        }
    }

    private func escuchar() {
        guard pedido?.activo != false else { return }
        guard let socket = SocketService.shared.conectar() else { return }

        idConnect = socket.on(clientEvent: .connect) { [weak self] _, _ in
            Task { @MainActor in self?.alConectar() }
        }
        idActualizado = socket.on("pedido:actualizado") { [weak self] data, _ in
            let id = ((data.first as? [String: Any])?["id"] as? NSNumber)?.intValue
            Task { @MainActor in self?.alActualizar(id) }
        }
        if socket.status == .connected { alConectar() }   // si ya estaba conectado, 'connect' no se repite
    }

    private func dejarDeEscuchar() {
        debounce?.cancel()
        let socket = SocketService.shared.socket
        if let idConnect { socket?.off(id: idConnect) }
        if let idActualizado { socket?.off(id: idActualizado) }
    }

    /// Al conectar y reconectar: volver a unirse a la sala del pedido y traer lo que se perdió.
    private func alConectar() {
        SocketService.shared.socket?.emit("pedido:seguir", pedidoId)
        Task { await cargar(silencioso: true) }
    }

    private func alActualizar(_ id: Int?) {
        guard id == pedidoId else { return }
        debounce?.cancel()   // varios eventos seguidos => una sola recarga
        debounce = Task {
            try? await Task.sleep(for: .milliseconds(300))
            if !Task.isCancelled { await cargar(silencioso: true) }
        }
    }
}

struct SeguimientoView: View {
    @State private var vm: SeguimientoViewModel
    @State private var mostrarConfirmacion = false
    @Environment(\.scenePhase) private var scenePhase

    init(pedidoId: Int) {
        _vm = State(initialValue: SeguimientoViewModel(pedidoId: pedidoId))
    }

    var body: some View {
        Group {
            if vm.cargando && vm.pedido == nil {
                PizzaLoadingView(mensaje: "Cargando tu pedido...")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let pedido = vm.pedido {
                ScrollView {
                    VStack(spacing: 16) {
                        // Pedido sin respuesta por mucho tiempo
                        if pedido.demorado {
                            AvisoDemora(enRevision: pedido.comprobanteEstado == "EN_REVISION")
                        }

                        // Yape: subir captura / en revisión / rechazado
                        if pedido.yapePendiente {
                            ComprobanteYapeCard(pedido: pedido) {
                                await vm.cargar(silencioso: true)
                            }
                        }

                        SeguimientoPedidoView(pedido: pedido)

                        // Botón de cancelación solo si el pedido no ha entrado a cocina
                        if pedido.estado == "CONFIRMADO" || pedido.estado == "PENDIENTE_PAGO" {
                            Button(role: .destructive) {
                                mostrarConfirmacion = true
                            } label: {
                                if vm.cancelando {
                                    ProgressView().tint(.white)
                                } else {
                                    Text("Cancelar pedido")
                                }
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(AppColors.danger)
                            .disabled(vm.cancelando)
                            .padding(.top, 10)
                        }
                    }
                    .padding(.horizontal, 20).padding(.vertical, 12)
                }
                .scrollDismissesKeyboard(.interactively)
                .refreshable { await vm.cargar(silencioso: true) }
                .alert("¿Cancelar pedido?", isPresented: $mostrarConfirmacion) {
                    Button("No, mantener pedido", role: .cancel) { }
                    Button("Sí, cancelar", role: .destructive) {
                        Task { await vm.cancelar() }
                    }
                } message: {
                    Text("¿Estás seguro de que deseas cancelar este pedido? Esta acción no se puede deshacer.")
                }
                .alert("Error", isPresented: .init(get: { vm.errorCancelacion != nil }, set: { if !$0 { vm.errorCancelacion = nil } })) {
                    Button("Entendido", role: .cancel) { }
                } message: {
                    Text(vm.errorCancelacion ?? "")
                }
            } else {
                ContentUnavailableView {
                    Label(vm.fallo ? "No se pudo cargar el pedido" : "Pedido no encontrado",
                          systemImage: "exclamationmark.triangle")
                } actions: {
                    Button("Reintentar") { Task { await vm.cargar() } }
                }
            }
        }
        .background(AppColors.bg)
        .navigationTitle("Mi pedido")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let p = vm.pedido {
                ToolbarItem(placement: .topBarTrailing) {
                    Text("#\(p.codigo)")
                        .font(.caption.weight(.semibold)).foregroundStyle(AppColors.gris)
                        .padding(.horizontal, 12).padding(.vertical, 5)
                        .background(.thinMaterial, in: Capsule())
                }
            }
        }
        .task { await vm.correr() }
        .onChange(of: scenePhase) { _, fase in
            if fase == .active { Task { await vm.cargar(silencioso: true) } }
        }
    }
}
